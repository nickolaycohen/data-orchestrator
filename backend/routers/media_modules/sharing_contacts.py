"""Moment Sharing, Anti-Spam Cooldown & People Directory / Contacts endpoints (extracted from publishing.py)."""

import contextlib
import json
import math
import re
import sqlite3
import subprocess
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter

router = APIRouter()

from pydantic import BaseModel

from backend.routers.media_modules.media_core import (
    MEDIA_DB_PATH,
    _commit_with_retry,
    _open_rw_media_db,
    _planner_db_lock,
)
from backend.routers.media_modules.v4_publishing import _ensure_v4_pipeline_schema


class SaveMomentShareRequest(BaseModel):
    moment_name: str
    shared_with: list[str] = []
    send_notification: bool = False
    force_send: bool = False
    message: str = ""


def _ensure_moment_shares_table(cur: sqlite3.Cursor) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS moment_shares (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            moment_name TEXT NOT NULL,
            album_url TEXT DEFAULT '',
            recipients_json TEXT DEFAULT '[]',
            notified_emails_json TEXT DEFAULT '[]',
            channel TEXT DEFAULT 'email',
            message TEXT DEFAULT '',
            sent_at_utc TEXT DEFAULT (datetime('now'))
        )
        """
    )
    cur.execute(
        "CREATE INDEX IF NOT EXISTS idx_moment_shares_name_dt ON moment_shares(LOWER(TRIM(moment_name)), sent_at_utc)"
    )


def _check_recent_moment_share(cur: sqlite3.Cursor, m_name: str, album_url: str = "") -> dict:
    """Check if a share notification was sent for this Moment or album URL within the last 30 days."""
    _ensure_moment_shares_table(cur)
    row = cur.execute(
        """
        SELECT sent_at_utc, COALESCE(notified_emails_json, '[]'), COALESCE(album_url, ''),
               CAST(julianday('now') - julianday(sent_at_utc) AS REAL) AS days_elapsed
        FROM moment_shares
        WHERE (
            TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
            OR (TRIM(?) != '' AND TRIM(LOWER(COALESCE(album_url, ''))) = TRIM(LOWER(?)))
        )
          AND datetime(sent_at_utc) >= datetime('now', '-30 days')
        ORDER BY id DESC
        LIMIT 1
        """,
        (m_name, album_url, album_url),
    ).fetchone()
    if not row:
        return {"blocked": False, "last_shared_at_utc": "", "days_remaining": 0, "notified_emails": []}
    days_el = float(row[3] or 0.0)
    days_rem = max(1, int(math.ceil(30.0 - days_el)))
    try:
        emails = json.loads(row[1]) if row[1] else []
    except Exception:
        emails = []
    return {
        "blocked": True,
        "last_shared_at_utc": str(row[0] or ""),
        "days_remaining": days_rem,
        "notified_emails": [str(x) for x in emails if str(x).strip()],
    }


@router.get("/memories/share-suggestions")
def get_moment_share_suggestions(moment_name: str):
    """Return primary participant suggestions from the Moment and optional other subjects to share with."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    try:
        with contextlib.closing(sqlite3.connect(str(MEDIA_DB_PATH), timeout=15)) as conn:
            cur = conn.cursor()
            participants: list[str] = []
            seen_p_lc: set[str] = set()

            def _add_part(val: str) -> None:
                clean = re.sub(r"\s+", " ", (val or "").strip())
                if clean and clean.lower() not in seen_p_lc:
                    seen_p_lc.add(clean.lower())
                    participants.append(clean)

            # 1. Moment & asset People / Family Member tags
            for (tv,) in cur.execute(
                """
                SELECT DISTINCT TRIM(tag_value)
                FROM moment_tags
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                  AND LOWER(COALESCE(category, '')) IN ('people', 'family_member')
                  AND TRIM(COALESCE(tag_value, '')) != ''
                ORDER BY id ASC
                """,
                (m_name,),
            ).fetchall():
                _add_part(str(tv or ""))

            # 2. Recognized people on assets in this Moment
            for (rp,) in cur.execute(
                """
                SELECT DISTINCT TRIM(recognized_people)
                FROM assets
                WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))
                  AND TRIM(COALESCE(recognized_people, '')) != ''
                """,
                (m_name,),
            ).fetchall():
                for part in str(rp or "").split(","):
                    _add_part(part)

            other_subjects: list[str] = []
            seen_o_lc: set[str] = set(seen_p_lc)

            def _add_other(val: str) -> None:
                clean = re.sub(r"\s+", " ", (val or "").strip())
                if clean and clean.lower() not in seen_o_lc:
                    seen_o_lc.add(clean.lower())
                    other_subjects.append(clean)

            for (tv,) in cur.execute(
                """
                SELECT DISTINCT TRIM(tag_value)
                FROM moment_tags
                WHERE LOWER(COALESCE(category, '')) IN ('family_member', 'people')
                  AND TRIM(COALESCE(tag_value, '')) != ''
                ORDER BY CASE WHEN LOWER(category) = 'family_member' THEN 0 ELSE 1 END, LOWER(tag_value) ASC
                LIMIT 60
                """
            ).fetchall():
                _add_other(str(tv or ""))

            cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
            sw_expr = "COALESCE(shared_with_json, '')" if "shared_with_json" in cm_cols else "''"
            cm_row = cur.execute(
                f"SELECT COALESCE(shutterfly_url, ''), COALESCE(youtube_url, ''), {sw_expr} FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                (m_name,),
            ).fetchone()
            sf_url = str(cm_row[0] or "").strip() if cm_row else ""
            yt_url = str(cm_row[1] or "").strip() if cm_row else ""
            shared_with: list[str] = []
            if cm_row and cm_row[2]:
                try:
                    parsed_sw = json.loads(cm_row[2])
                    if isinstance(parsed_sw, list):
                        shared_with = [str(x).strip() for x in parsed_sw if str(x).strip()]
                except Exception:
                    pass

            contact_channels: dict[str, dict] = {}
            try:
                for p_nm, em, ph, wa, oth in cur.execute(
                    """
                    SELECT person_name, COALESCE(email, ''), COALESCE(phone, ''), COALESCE(whatsapp, ''), COALESCE(other_channel, '')
                    FROM people_channels
                    """
                ).fetchall():
                    clean_p = str(p_nm or "").strip()
                    if clean_p:
                        contact_channels[clean_p.lower()] = {
                            "person_name": clean_p,
                            "email": str(em or "").strip(),
                            "phone": str(ph or "").strip(),
                            "whatsapp": str(wa or "").strip(),
                            "other_channel": str(oth or "").strip(),
                        }
            except sqlite3.OperationalError:
                pass

            album_url_ref = sf_url or yt_url
            recent_share = _check_recent_moment_share(cur, m_name, album_url_ref)

            return {
                "ok": True,
                "moment_name": m_name,
                "participants": participants,
                "other_subjects": other_subjects,
                "shared_with": shared_with,
                "contact_channels": contact_channels,
                "shutterfly_url": sf_url,
                "youtube_url": yt_url,
                "recent_share_blocked": recent_share["blocked"],
                "last_shared_at_utc": recent_share["last_shared_at_utc"],
                "days_until_next_share": recent_share["days_remaining"],
                "recent_share_emails": recent_share["notified_emails"],
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/share")
def save_moment_share(req: SaveMomentShareRequest):
    """Save shared recipients for a Moment."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    clean_recips: list[str] = []
    seen: set[str] = set()
    for raw in req.shared_with or []:
        s = re.sub(r"\s+", " ", (raw or "").strip())
        if s and s.lower() not in seen:
            seen.add(s.lower())
            clean_recips.append(s)

    try:
        with _planner_db_lock(f"Share Moment: {m_name}"), contextlib.closing(
            _open_rw_media_db(30.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            _ensure_people_channels_table(cur)
            sw_json = json.dumps(clean_recips)
            cur.execute(
                """
                INSERT INTO curated_moments (moment_name, shared_with_json)
                VALUES (?, ?)
                ON CONFLICT(moment_name) DO UPDATE SET
                    shared_with_json = excluded.shared_with_json
                """,
                (m_name, sw_json),
            )

            notified_emails: list[str] = []
            missing_channels: list[str] = []
            mail_error: Optional[str] = None
            if req.send_notification and clean_recips:
                cm_row = cur.execute(
                    "SELECT COALESCE(shutterfly_url, ''), COALESCE(youtube_url, '') FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (m_name,),
                ).fetchone()
                sf_u = str(cm_row[0] or "").strip() if cm_row else ""
                yt_u = str(cm_row[1] or "").strip() if cm_row else ""
                album_url_ref = sf_u or yt_u
                recent_share = _check_recent_moment_share(cur, m_name, album_url_ref)
                if recent_share["blocked"] and not req.force_send:
                    return {
                        "ok": False,
                        "recent_share_blocked": True,
                        "error": (
                            f"Already shared on {recent_share['last_shared_at_utc'][:10]} — "
                            f"wait {recent_share['days_remaining']} day(s) before sending again (30-day cooldown)."
                        ),
                    }

                ch_by_lc: dict[str, str] = {}
                for p_nm, em in cur.execute(
                    "SELECT person_name, COALESCE(email, '') FROM people_channels"
                ).fetchall():
                    if p_nm and em and str(em).strip():
                        ch_by_lc[str(p_nm).strip().lower()] = str(em).strip()

                for recip in clean_recips:
                    if "@" in recip and "." in recip:
                        if recip not in notified_emails:
                            notified_emails.append(recip)
                    elif recip.lower() in ch_by_lc:
                        em_val = ch_by_lc[recip.lower()]
                        if em_val not in notified_emails:
                            notified_emails.append(em_val)
                    else:
                        missing_channels.append(recip)

                if notified_emails:
                    msg_body = (req.message or "").strip()
                    if not msg_body:
                        lines = [f"Sharing Moment: {m_name}"]
                        if sf_u:
                            lines.append(f"Shutterfly Album: {sf_u}")
                        if yt_u:
                            lines.append(f"YouTube: {yt_u}")
                        msg_body = "\n".join(lines)

                    esc_subj = f"Photos: {m_name}".replace("\\", "\\\\").replace('"', '\\"')
                    esc_body = msg_body.replace("\\", "\\\\").replace('"', '\\"')
                    recip_cmds = "\n".join(
                        f'make new to recipient at end of to recipients with properties {{address:"{em.replace(chr(34), "")}"}}'
                        for em in notified_emails
                    )
                    mail_script = (
                        'tell application "Mail"\n'
                        f'set newMessage to make new outgoing message with properties {{subject:"{esc_subj}", content:"{esc_body}", visible:true}}\n'
                        'tell newMessage\n'
                        f'{recip_cmds}\n'
                        'end tell\n'
                        'activate\n'
                        'end tell'
                    )
                    try:
                        res_mail = subprocess.run(["osascript", "-e", mail_script], capture_output=True, text=True, timeout=15)
                        if res_mail.returncode != 0:
                            mail_error = res_mail.stderr.strip() or f"Mail.app exited {res_mail.returncode}"
                        else:
                            _ensure_moment_shares_table(cur)
                            cur.execute(
                                """
                                INSERT INTO moment_shares (moment_name, album_url, recipients_json, notified_emails_json, channel, message, sent_at_utc)
                                VALUES (?, ?, ?, ?, 'email', ?, datetime('now'))
                                """,
                                (m_name, album_url_ref, json.dumps(clean_recips), json.dumps(notified_emails), msg_body),
                            )
                    except Exception as me:
                        mail_error = str(me)

            _commit_with_retry(conn)
            return {
                "ok": True,
                "moment_name": m_name,
                "shared_with": clean_recips,
                "notified_emails": notified_emails,
                "missing_channels": missing_channels,
                "mail_error": mail_error,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class SavePersonChannelRequest(BaseModel):
    person_name: str
    email: str = ""
    phone: str = ""
    whatsapp: str = ""
    other_channel: str = ""
    notes: str = ""


def _ensure_people_channels_table(cur: sqlite3.Cursor) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS people_channels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            person_name TEXT NOT NULL,
            email TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            whatsapp TEXT DEFAULT '',
            other_channel TEXT DEFAULT '',
            notes TEXT DEFAULT '',
            updated_at_utc TEXT DEFAULT (datetime('now'))
        )
        """
    )
    cur.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_people_channels_name_lc ON people_channels(LOWER(TRIM(person_name)))"
    )


@router.get("/people/directory")
def get_people_directory():
    """List all People/Family Member tags matched with their communication channels (email first)."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    try:
        with contextlib.closing(_open_rw_media_db(30.0)) as conn:
            cur = conn.cursor()
            _ensure_people_channels_table(cur)
            conn.commit()

            people_map: dict[str, dict] = {}

            def _ensure_entry(raw_name: str) -> dict | None:
                clean = re.sub(r"\s+", " ", (raw_name or "").strip())
                if not clean:
                    return None
                k = clean.lower()
                if k not in people_map:
                    people_map[k] = {
                        "person_name": clean,
                        "source_categories": [],
                        "_moments": set(),
                        "_assets": set(),
                        "email": "",
                        "phone": "",
                        "whatsapp": "",
                        "other_channel": "",
                        "notes": "",
                        "updated_at_utc": "",
                    }
                return people_map[k]

            for cat, tv, mn, aid in cur.execute(
                """
                SELECT LOWER(COALESCE(category, '')), TRIM(tag_value), COALESCE(moment_name, ''), COALESCE(asset_id, '')
                FROM moment_tags
                WHERE LOWER(COALESCE(category, '')) IN ('people', 'family_member')
                  AND TRIM(COALESCE(tag_value, '')) != ''
                """
            ).fetchall():
                ent = _ensure_entry(str(tv or ""))
                if not ent:
                    continue
                if cat and cat not in ent["source_categories"]:
                    ent["source_categories"].append(cat)
                if mn:
                    ent["_moments"].add(str(mn).strip().lower())
                if aid:
                    ent["_assets"].add(str(aid).strip())

            for rp, mn, aid in cur.execute(
                """
                SELECT TRIM(recognized_people), COALESCE(MomentsAlbumName, ''), COALESCE(asset_id, '')
                FROM assets
                WHERE TRIM(COALESCE(recognized_people, '')) != ''
                """
            ).fetchall():
                for part in str(rp or "").split(","):
                    ent = _ensure_entry(part)
                    if not ent:
                        continue
                    if "recognized" not in ent["source_categories"]:
                        ent["source_categories"].append("recognized")
                    if mn:
                        ent["_moments"].add(str(mn).strip().lower())
                    if aid:
                        ent["_assets"].add(str(aid).strip())

            for p_nm, em, ph, wa, oth, nts, upd in cur.execute(
                """
                SELECT person_name, COALESCE(email, ''), COALESCE(phone, ''), COALESCE(whatsapp, ''),
                       COALESCE(other_channel, ''), COALESCE(notes, ''), COALESCE(updated_at_utc, '')
                FROM people_channels
                """
            ).fetchall():
                ent = _ensure_entry(str(p_nm or ""))
                if not ent:
                    continue
                ent["email"] = str(em or "").strip()
                ent["phone"] = str(ph or "").strip()
                ent["whatsapp"] = str(wa or "").strip()
                ent["other_channel"] = str(oth or "").strip()
                ent["notes"] = str(nts or "").strip()
                ent["updated_at_utc"] = str(upd or "").strip()

            out: list[dict] = []
            for ent in people_map.values():
                out.append(
                    {
                        "person_name": ent["person_name"],
                        "source_categories": ent["source_categories"],
                        "moment_count": len(ent["_moments"]),
                        "asset_count": len(ent["_assets"]),
                        "email": ent["email"],
                        "phone": ent["phone"],
                        "whatsapp": ent["whatsapp"],
                        "other_channel": ent["other_channel"],
                        "notes": ent["notes"],
                        "updated_at_utc": ent["updated_at_utc"],
                    }
                )
            out.sort(key=lambda x: (0 if x["email"] else 1, -x["moment_count"], -x["asset_count"], x["person_name"].lower()))
            return {"ok": True, "people": out}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/people/channel")
def save_person_channel(req: SavePersonChannelRequest):
    """Create or update communication channels (email first) for a Person."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    p_name = re.sub(r"\s+", " ", (req.person_name or "").strip())
    if not p_name:
        return {"ok": False, "error": "person_name is required"}

    em = (req.email or "").strip()
    ph = (req.phone or "").strip()
    wa = (req.whatsapp or "").strip()
    oth = (req.other_channel or "").strip()
    nts = (req.notes or "").strip()

    try:
        with _planner_db_lock(f"Save Person Channel: {p_name}"), contextlib.closing(
            _open_rw_media_db(30.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_people_channels_table(cur)
            existing = cur.execute(
                "SELECT id FROM people_channels WHERE LOWER(TRIM(person_name)) = LOWER(?) LIMIT 1",
                (p_name,),
            ).fetchone()
            if existing:
                cur.execute(
                    """
                    UPDATE people_channels
                    SET person_name = ?, email = ?, phone = ?, whatsapp = ?, other_channel = ?, notes = ?, updated_at_utc = datetime('now')
                    WHERE id = ?
                    """,
                    (p_name, em, ph, wa, oth, nts, existing[0]),
                )
            else:
                cur.execute(
                    """
                    INSERT INTO people_channels (person_name, email, phone, whatsapp, other_channel, notes, updated_at_utc)
                    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                    """,
                    (p_name, em, ph, wa, oth, nts),
                )
            _commit_with_retry(conn)
            return {
                "ok": True,
                "person": {
                    "person_name": p_name,
                    "email": em,
                    "phone": ph,
                    "whatsapp": wa,
                    "other_channel": oth,
                    "notes": nts,
                },
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


