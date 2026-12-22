"""v5 Timeline Stories, Events, Themes, Milestones & Asset Bindings (DB-only, zero Apple Photos sync)."""

from __future__ import annotations

import json
import math
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field

router = APIRouter()

VALID_STORY_KINDS = ("theme", "milestone", "umbrella", "event")
VALID_SIGNIFICANCE = ("low", "medium", "high")
VALID_BINDING_ROLES = ("example", "featured", "curated", "include", "exclude")
VALID_DATE_PRECISION = ("exact", "day", "month", "season", "year")

_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_UTC_FULL_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?")


def _now_utc_str() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def normalize_utc_timestamp(val: Optional[str], end_of_day: bool = False) -> Optional[str]:
    """Normalize a date/datetime string into canonical UTC `YYYY-MM-DD HH:MM:SS`."""
    raw = (val or "").strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1].strip()
    # Strip trailing +00:00 if present
    if raw.endswith("+00:00"):
        raw = raw[:-6].strip()
    if _DAY_RE.match(raw):
        try:
            datetime.strptime(raw, "%Y-%m-%d")
        except ValueError:
            return None
        return f"{raw} {'23:59:59' if end_of_day else '00:00:00'}"
    m = _UTC_FULL_RE.match(raw)
    if m:
        date_p, hm_p, sec_p = m.group(1), m.group(2), m.group(3) or ("59" if end_of_day else "00")
        cand = f"{date_p} {hm_p}:{sec_p}"
        try:
            datetime.strptime(cand, "%Y-%m-%d %H:%M:%S")
        except ValueError:
            return None
        return cand
    return None


def compute_season_label(dt_utc: Optional[str]) -> str:
    """Return e.g. `'Summer 2026'` from a UTC timestamp string."""
    raw = (dt_utc or "").strip()
    if len(raw) < 7:
        return ""
    try:
        year = int(raw[:4])
        month = int(raw[5:7])
    except ValueError:
        return ""
    if month in (3, 4, 5):
        return f"Spring {year}"
    if month in (6, 7, 8):
        return f"Summer {year}"
    if month in (9, 10, 11):
        return f"Fall {year}"
    if month in (12, 1, 2):
        return f"Winter {year}"
    return f"{year}"


def _safe_json_loads(raw: Any, default: Any) -> Any:
    if raw is None:
        return default
    if isinstance(raw, (list, dict)):
        return raw
    txt = str(raw).strip()
    if not txt:
        return default
    try:
        return json.loads(txt)
    except Exception:
        return default


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1",
        (table_name,),
    ).fetchone()
    return bool(row)


def ensure_v5_story_tables(conn: sqlite3.Connection) -> None:
    """Create fresh v5 story tables & indexes if missing (does not touch v1-v4 tables)."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS v5_stories (
            story_id INTEGER PRIMARY KEY AUTOINCREMENT,
            parent_story_id INTEGER NULL REFERENCES v5_stories(story_id) ON DELETE SET NULL,
            since_milestone_id INTEGER NULL REFERENCES v5_stories(story_id) ON DELETE SET NULL,
            story_kind TEXT NOT NULL DEFAULT 'event',
            timeline_significance TEXT NOT NULL DEFAULT 'high',
            title TEXT NOT NULL,
            narrative_template TEXT NOT NULL DEFAULT '',
            story_prose TEXT NOT NULL DEFAULT '',
            start_utc TEXT NULL,
            end_utc TEXT NULL,
            anchor_utc TEXT NULL,
            date_precision TEXT NOT NULL DEFAULT 'day',
            device_filter_json TEXT NOT NULL DEFAULT '[]',
            curation_rules_json TEXT NOT NULL DEFAULT '{}',
            created_at_utc TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at_utc TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS v5_story_slots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            story_id INTEGER NOT NULL REFERENCES v5_stories(story_id) ON DELETE CASCADE,
            slot_type TEXT NOT NULL,
            slot_value TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS v5_story_assets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            story_id INTEGER NOT NULL REFERENCES v5_stories(story_id) ON DELETE CASCADE,
            asset_id TEXT NOT NULL,
            binding_role TEXT NOT NULL DEFAULT 'featured',
            asset_when_label TEXT NOT NULL DEFAULT '',
            asset_detail TEXT NOT NULL DEFAULT '',
            rendered_story_override TEXT NOT NULL DEFAULT '',
            selection_provenance_json TEXT NOT NULL DEFAULT '{}',
            bound_at_utc TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at_utc TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(story_id, asset_id)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_stories_range ON v5_stories(start_utc, end_utc)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_stories_kind ON v5_stories(story_kind, timeline_significance)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_slots_sid ON v5_story_slots(story_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_slots_val ON v5_story_slots(slot_type, slot_value)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_assets_sid ON v5_story_assets(story_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_assets_aid ON v5_story_assets(asset_id)")
    if _table_exists(conn, "assets"):
        try:
            conn.execute("CREATE INDEX IF NOT EXISTS idx_assets_date_created_utc ON assets(date_created_utc)")
        except sqlite3.OperationalError:
            pass


def _strip_slot_brackets(text: str) -> str:
    return re.sub(r"\[([^\[\]]+)\]", r"\1", text).strip()


def render_v5_story_text(
    story: dict,
    binding: Optional[dict] = None,
    asset_filename: str = "",
    parent_story: Optional[dict] = None,
    since_milestone: Optional[dict] = None,
) -> tuple[str, str]:
    """Render `(plain_text, marked_text)` for a v5 Story (optionally bound to an asset)."""
    b = binding or {}
    override = str(b.get("rendered_story_override") or "").strip()
    when_lbl = str(b.get("asset_when_label") or "").strip()
    detail = str(b.get("asset_detail") or "").strip()
    fn = (asset_filename or "").strip()
    since_title = str((since_milestone or {}).get("title") or "").strip()
    parent_title = str((parent_story or {}).get("title") or "").strip()

    if override:
        marked = override
        plain = _strip_slot_brackets(marked)
        return plain, marked

    base = str(story.get("story_prose") or story.get("narrative_template") or "").strip()
    if not base:
        base = str(story.get("title") or "").strip()

    replacements = {
        "{filename}": fn,
        "{when}": f"[{when_lbl}]" if when_lbl else "",
        "{detail}": f"[{detail}]" if detail else "",
        "{since}": f"[{since_title}]" if since_title else "",
        "{parent}": f"[{parent_title}]" if parent_title else "",
    }
    for tok, val in replacements.items():
        if tok in base:
            base = base.replace(tok, val)
    base = re.sub(r"\s{2,}", " ", base).strip()

    if fn and fn not in base:
        if base and not base.endswith((".", "!", "?")):
            base += "."
        is_low = (
            str(story.get("timeline_significance") or "").lower() == "low"
            or str(story.get("story_kind") or "").lower() == "theme"
        )
        if is_low:
            if when_lbl and detail:
                tail = f"{fn} is an example from [{when_lbl}] of [{detail}]."
            elif when_lbl:
                tail = f"{fn} is an example from [{when_lbl}]."
            elif detail:
                tail = f"{fn} is an example of [{detail}]."
            else:
                tail = f"{fn} is an example of this story."
        else:
            if detail and when_lbl:
                tail = f"{fn} captures [{detail}] from [{when_lbl}]."
            elif detail:
                tail = f"{fn} captures [{detail}]."
            elif when_lbl:
                tail = f"{fn} from [{when_lbl}]."
            else:
                tail = ""
        marked = f"{base} {tail}".strip() if tail else base
    else:
        marked = base

    plain = _strip_slot_brackets(marked)
    return plain, marked


def _load_device_owner_lookup(conn: sqlite3.Connection) -> dict[str, list[tuple[str, str, str]]]:
    """Return `camera_model_lc -> [(owner_name, start_date, end_date), ...]` from `device_owners`."""
    if not _table_exists(conn, "device_owners"):
        return {}
    out: dict[str, list[tuple[str, str, str]]] = {}
    try:
        rows = conn.execute(
            """
            SELECT COALESCE(camera_model, ''), COALESCE(owner_name, ''),
                   COALESCE(start_date, ''), COALESCE(end_date, '')
            FROM device_owners
            """
        ).fetchall()
    except sqlite3.OperationalError:
        return {}
    for cam, owner, sd, ed in rows:
        cam_lc = str(cam or "").strip().lower()
        own_s = str(owner or "").strip()
        if cam_lc and own_s:
            out.setdefault(cam_lc, []).append((own_s, str(sd or "").strip(), str(ed or "").strip()))
    return out


def _resolve_owner_for_asset(
    owner_lookup: dict[str, list[tuple[str, str, str]]],
    camera_model: str,
    dt_utc: str,
) -> str:
    cam_lc = (camera_model or "").strip().lower()
    if not cam_lc or cam_lc not in owner_lookup:
        return "Shared/Unknown"
    day_s = (dt_utc or "")[:10]
    entries = owner_lookup[cam_lc]
    if day_s:
        for own_s, sd, ed in entries:
            if (not sd or day_s >= sd) and (not ed or day_s <= ed):
                return own_s
    return entries[0][0]


def _normalize_device_filter(raw_filter: Any) -> list[dict[str, str]]:
    parsed = _safe_json_loads(raw_filter, [])
    if not isinstance(parsed, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for ent in parsed:
        if not isinstance(ent, dict):
            continue
        own = str(ent.get("owner_name") or "").strip()
        cam = str(ent.get("camera_model") or "").strip()
        if not own and not cam:
            continue
        key = (own.lower(), cam.lower())
        if key not in seen:
            seen.add(key)
            out.append({"owner_name": own, "camera_model": cam})
    return out


def _story_row_to_dict(row: tuple, slots: Optional[list[dict]] = None) -> dict:
    (
        sid,
        parent_id,
        since_id,
        kind,
        sig,
        title,
        tmpl,
        prose,
        start_utc,
        end_utc,
        anchor_utc,
        precision,
        dev_json,
        rules_json,
        created_utc,
        updated_utc,
    ) = row
    d = {
        "story_id": int(sid),
        "parent_story_id": int(parent_id) if parent_id is not None else None,
        "since_milestone_id": int(since_id) if since_id is not None else None,
        "story_kind": str(kind or "event"),
        "timeline_significance": str(sig or "high"),
        "title": str(title or ""),
        "narrative_template": str(tmpl or ""),
        "story_prose": str(prose or ""),
        "start_utc": start_utc or None,
        "end_utc": end_utc or None,
        "anchor_utc": anchor_utc or None,
        "date_precision": str(precision or "day"),
        "device_filter": _normalize_device_filter(dev_json),
        "curation_rules": _safe_json_loads(rules_json, {}),
        "created_at_utc": str(created_utc or ""),
        "updated_at_utc": str(updated_utc or ""),
    }
    if slots is not None:
        d["slots"] = slots
    plain, marked = render_v5_story_text(d)
    d["rendered_story"] = plain
    d["rendered_story_marked"] = marked
    return d


_STORY_SELECT_COLS = """
    story_id, parent_story_id, since_milestone_id, story_kind, timeline_significance,
    title, narrative_template, story_prose, start_utc, end_utc, anchor_utc,
    date_precision, device_filter_json, curation_rules_json, created_at_utc, updated_at_utc
"""


def _load_slots_by_story(conn: sqlite3.Connection, story_ids: list[int]) -> dict[int, list[dict]]:
    if not story_ids:
        return {}
    ph = ",".join("?" for _ in story_ids)
    out: dict[int, list[dict]] = {}
    for sid, stype, sval, sorder in conn.execute(
        f"""
        SELECT story_id, slot_type, slot_value, sort_order
        FROM v5_story_slots
        WHERE story_id IN ({ph})
        ORDER BY story_id ASC, sort_order ASC, id ASC
        """,
        story_ids,
    ).fetchall():
        out.setdefault(int(sid), []).append(
            {"slot_type": str(stype or ""), "slot_value": str(sval or ""), "sort_order": int(sorder or 0)}
        )
    return out


def _replace_story_slots(conn: sqlite3.Connection, story_id: int, slots: list[dict]) -> None:
    conn.execute("DELETE FROM v5_story_slots WHERE story_id = ?", (story_id,))
    rows_to_insert = []
    for idx, sl in enumerate(slots):
        stype = str((sl.get("slot_type") if isinstance(sl, dict) else getattr(sl, "slot_type", "")) or "").strip().lower()
        sval = str((sl.get("slot_value") if isinstance(sl, dict) else getattr(sl, "slot_value", "")) or "").strip()
        if not stype or not sval:
            continue
        rows_to_insert.append((story_id, stype, sval, idx))
    if rows_to_insert:
        conn.executemany(
            "INSERT INTO v5_story_slots (story_id, slot_type, slot_value, sort_order) VALUES (?, ?, ?, ?)",
            rows_to_insert,
        )


def load_v5_bound_asset_ids(conn: sqlite3.Connection) -> set[str]:
    """Return the set of `asset_id`s bound (non-excluded) to at least one v5 Story."""
    if not _table_exists(conn, "v5_story_assets"):
        return set()
    return {
        str(r[0])
        for r in conn.execute(
            "SELECT DISTINCT asset_id FROM v5_story_assets WHERE binding_role != 'exclude' AND asset_id IS NOT NULL"
        ).fetchall()
        if r[0]
    }


def load_v5_story_badges_for_assets(
    conn: sqlite3.Connection, asset_ids: list[str]
) -> dict[str, list[dict]]:
    """Safe read-only lookup returning compact v5 story badges keyed by `asset_id`."""
    clean_ids = [str(a).strip() for a in asset_ids if a and str(a).strip()]
    if not clean_ids:
        return {}
    if not (_table_exists(conn, "v5_stories") and _table_exists(conn, "v5_story_assets")):
        return {}
    out: dict[str, list[dict]] = {}
    # Chunk to stay safely below SQLite parameter limits
    for i in range(0, len(clean_ids), 400):
        chunk = clean_ids[i : i + 400]
        ph = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"""
            SELECT sa.asset_id, s.story_id, s.title, s.story_kind, s.timeline_significance,
                   sa.binding_role, sa.asset_when_label, sa.asset_detail
            FROM v5_story_assets sa
            JOIN v5_stories s ON s.story_id = sa.story_id
            WHERE sa.asset_id IN ({ph})
            ORDER BY sa.updated_at_utc DESC, s.story_id DESC
            """,
            chunk,
        ).fetchall()
        for aid, sid, title, kind, sig, role, when_lbl, detail in rows:
            out.setdefault(str(aid), []).append(
                {
                    "story_id": int(sid),
                    "title": str(title or ""),
                    "story_kind": str(kind or "event"),
                    "timeline_significance": str(sig or "high"),
                    "binding_role": str(role or "featured"),
                    "asset_when_label": str(when_lbl or ""),
                    "asset_detail": str(detail or ""),
                }
            )
    return out


def load_v5_stories_for_period(
    conn: sqlite3.Connection, d_start: str, d_end: str
) -> list[dict]:
    """Safe read-only lookup of v5 stories overlapping `[d_start, d_end]` or bound to period assets."""
    if not _table_exists(conn, "v5_stories"):
        return []
    start_ts = normalize_utc_timestamp(d_start, end_of_day=False)
    end_ts = normalize_utc_timestamp(d_end, end_of_day=True)
    if not start_ts or not end_ts:
        return []

    has_sa = _table_exists(conn, "v5_story_assets")
    has_assets = _table_exists(conn, "assets")

    overlap_rows = conn.execute(
        f"""
        SELECT {_STORY_SELECT_COLS}
        FROM v5_stories
        WHERE (start_utc IS NOT NULL AND end_utc IS NOT NULL AND start_utc <= ? AND end_utc >= ?)
           OR (start_utc IS NOT NULL AND end_utc IS NULL AND start_utc BETWEEN ? AND ?)
           OR (anchor_utc IS NOT NULL AND anchor_utc BETWEEN ? AND ?)
        ORDER BY COALESCE(start_utc, anchor_utc, '9999') ASC, story_id ASC
        """,
        (end_ts, start_ts, start_ts, end_ts, start_ts, end_ts),
    ).fetchall()

    stories_by_id: dict[int, tuple] = {int(r[0]): r for r in overlap_rows}

    in_period_assets_by_sid: dict[int, list[dict]] = {}
    if has_sa and has_assets:
        for sid, aid, fn, dt_u, role, when_lbl, detail in conn.execute(
            """
            SELECT sa.story_id, sa.asset_id, COALESCE(a.original_filename, ''),
                   COALESCE(a.date_created_utc, ''), sa.binding_role,
                   sa.asset_when_label, sa.asset_detail
            FROM v5_story_assets sa
            JOIN assets a ON a.asset_id = sa.asset_id
            WHERE a.date_created_utc BETWEEN ? AND ?
              AND COALESCE(a.removed_from_source, 0) = 0
              AND sa.binding_role != 'exclude'
            ORDER BY a.date_created_utc ASC
            """,
            (start_ts, end_ts),
        ).fetchall():
            sid_i = int(sid)
            in_period_assets_by_sid.setdefault(sid_i, []).append(
                {
                    "asset_id": str(aid),
                    "original_filename": str(fn or ""),
                    "date_created_utc": str(dt_u or "")[:19],
                    "binding_role": str(role or "featured"),
                    "asset_when_label": str(when_lbl or ""),
                    "asset_detail": str(detail or ""),
                }
            )
        missing_sids = [sid for sid in in_period_assets_by_sid if sid not in stories_by_id]
        if missing_sids:
            ph = ",".join("?" for _ in missing_sids)
            for r in conn.execute(
                f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id IN ({ph})",
                missing_sids,
            ).fetchall():
                stories_by_id[int(r[0])] = r

    if not stories_by_id:
        return []

    sids = sorted(stories_by_id.keys())
    slots_map = _load_slots_by_story(conn, sids)

    # Fetch titles for parent & since_milestone references
    ref_ids = set()
    for r in stories_by_id.values():
        if r[1] is not None:
            ref_ids.add(int(r[1]))
        if r[2] is not None:
            ref_ids.add(int(r[2]))
    title_map: dict[int, str] = {}
    if ref_ids:
        ph = ",".join("?" for _ in ref_ids)
        for rid, rtitle in conn.execute(
            f"SELECT story_id, title FROM v5_stories WHERE story_id IN ({ph})",
            list(ref_ids),
        ).fetchall():
            title_map[int(rid)] = str(rtitle or "")

    # Aggregate bound asset counts & cover asset per story
    bound_stats: dict[int, dict] = {}
    if has_sa:
        ph = ",".join("?" for _ in sids)
        for sid, aid, role in conn.execute(
            f"""
            SELECT story_id, asset_id, binding_role
            FROM v5_story_assets
            WHERE story_id IN ({ph}) AND binding_role != 'exclude'
            ORDER BY CASE binding_role WHEN 'featured' THEN 0 WHEN 'curated' THEN 1 WHEN 'example' THEN 2 ELSE 3 END, id ASC
            """,
            sids,
        ).fetchall():
            st = bound_stats.setdefault(int(sid), {"total": 0, "featured": 0, "cover_asset_id": ""})
            st["total"] += 1
            if str(role) in ("featured", "example"):
                st["featured"] += 1
            if not st["cover_asset_id"]:
                st["cover_asset_id"] = str(aid)

    out: list[dict] = []
    for sid in sids:
        d = _story_row_to_dict(stories_by_id[sid], slots=slots_map.get(sid, []))
        st = bound_stats.get(sid, {"total": 0, "featured": 0, "cover_asset_id": ""})
        in_p = in_period_assets_by_sid.get(sid, [])
        d["bound_assets_count"] = st["total"]
        d["featured_count"] = st["featured"]
        d["cover_asset_id"] = (in_p[0]["asset_id"] if in_p else st["cover_asset_id"]) or ""
        d["in_period_assets"] = in_p[:12]
        d["parent_title"] = title_map.get(d["parent_story_id"], "") if d["parent_story_id"] else ""
        d["since_milestone_title"] = title_map.get(d["since_milestone_id"], "") if d["since_milestone_id"] else ""
        d_min = (d["start_utc"] or d["anchor_utc"] or (in_p[0]["date_created_utc"] if in_p else ""))[:10]
        d_max = (d["end_utc"] or d["start_utc"] or d["anchor_utc"] or (in_p[-1]["date_created_utc"] if in_p else ""))[:10]
        d["date_min"] = d_min
        d["date_max"] = d_max or d_min
        out.append(d)

    out.sort(
        key=lambda x: (
            0 if x["timeline_significance"] == "high" else (1 if x["timeline_significance"] == "medium" else 2),
            x["date_min"] or "9999",
            x["title"].lower(),
        )
    )
    return out


def load_v5_monthly_event_counts(conn: sqlite3.Connection) -> dict[str, dict]:
    """Return `YYYY-MM -> {v5_events, v5_assets, v5_titles, v5_event_ids}` for temporal v5 Events/Milestones."""
    if not _table_exists(conn, "v5_stories"):
        return {}

    buckets: dict[str, dict] = {}
    rows = conn.execute(
        """
        SELECT story_id, title, story_kind, timeline_significance, start_utc, end_utc, anchor_utc
        FROM v5_stories
        WHERE story_kind != 'theme'
          AND timeline_significance != 'low'
          AND (start_utc IS NOT NULL OR anchor_utc IS NOT NULL)
        ORDER BY COALESCE(start_utc, anchor_utc) ASC, story_id ASC
        """
    ).fetchall()

    for sid, title, _kind, _sig, start_u, end_u, anchor_u in rows:
        s_ym = str(start_u or anchor_u or "")[:7]
        e_ym = str(end_u or start_u or anchor_u or "")[:7]
        if len(s_ym) != 7 or s_ym[4] != "-":
            continue
        if len(e_ym) != 7 or e_ym[4] != "-" or e_ym < s_ym:
            e_ym = s_ym
        try:
            sy, sm = int(s_ym[:4]), int(s_ym[5:7])
            ey, em = int(e_ym[:4]), int(e_ym[5:7])
        except ValueError:
            continue
        if not (1 <= sm <= 12 and 1 <= em <= 12):
            continue
        y, m_num = sy, sm
        steps = 0
        sid_i = int(sid)
        t_clean = str(title or f"Story #{sid_i}").strip()
        while (y < ey or (y == ey and m_num <= em)) and steps < 120:
            mk = f"{y:04d}-{m_num:02d}"
            b = buckets.setdefault(mk, {"event_ids": [], "titles": [], "v5_assets": 0})
            if sid_i not in b["event_ids"]:
                b["event_ids"].append(sid_i)
                if t_clean and t_clean not in b["titles"]:
                    b["titles"].append(t_clean)
            m_num += 1
            if m_num > 12:
                m_num = 1
                y += 1
            steps += 1

    if _table_exists(conn, "v5_story_assets") and _table_exists(conn, "assets"):
        try:
            for mo, cnt in conn.execute(
                """
                SELECT a.month, COUNT(DISTINCT sa.asset_id)
                FROM v5_story_assets sa
                JOIN v5_stories s ON s.story_id = sa.story_id
                JOIN assets a ON a.asset_id = sa.asset_id
                WHERE s.story_kind != 'theme'
                  AND s.timeline_significance != 'low'
                  AND sa.binding_role != 'exclude'
                  AND COALESCE(a.removed_from_source, 0) = 0
                  AND a.month IS NOT NULL AND TRIM(a.month) != ''
                GROUP BY a.month
                """
            ).fetchall():
                mk = str(mo or "").strip()
                if mk:
                    b = buckets.setdefault(mk, {"event_ids": [], "titles": [], "v5_assets": 0})
                    b["v5_assets"] = int(cnt or 0)
        except sqlite3.OperationalError:
            pass

    return {
        mk: {
            "v5_events": len(b["event_ids"]),
            "v5_assets": int(b["v5_assets"]),
            "v5_titles": b["titles"][:6],
            "v5_event_ids": b["event_ids"],
        }
        for mk, b in buckets.items()
    }


def load_v5_ongoing_stories(conn: sqlite3.Connection) -> list[dict]:
    """Return ongoing v5 stories (themes, low-sig stories, or open-ended milestone-bound events)."""
    if not _table_exists(conn, "v5_stories"):
        return []

    rows = conn.execute(
        f"""
        SELECT {_STORY_SELECT_COLS}
        FROM v5_stories
        WHERE story_kind = 'theme'
           OR timeline_significance = 'low'
           OR (story_kind IN ('event', 'umbrella') AND since_milestone_id IS NOT NULL AND end_utc IS NULL)
        ORDER BY story_id ASC
        """
    ).fetchall()
    if not rows:
        return []

    ref_ids: set[int] = set()
    story_ids: list[int] = []
    for r in rows:
        story_ids.append(int(r[0]))
        if r[1] is not None:
            ref_ids.add(int(r[1]))
        if r[2] is not None:
            ref_ids.add(int(r[2]))

    ref_map: dict[int, dict] = {}
    if ref_ids:
        ph = ",".join("?" for _ in ref_ids)
        for rid, r_title, r_anchor, r_start in conn.execute(
            f"SELECT story_id, title, anchor_utc, start_utc FROM v5_stories WHERE story_id IN ({ph})",
            list(ref_ids),
        ).fetchall():
            ref_map[int(rid)] = {
                "story_id": int(rid),
                "title": str(r_title or ""),
                "anchor_utc": r_anchor or None,
                "start_utc": r_start or None,
            }

    stats_by_sid: dict[int, dict] = {}
    has_sa = _table_exists(conn, "v5_story_assets")
    has_assets = _table_exists(conn, "assets")
    if has_sa and story_ids:
        ph = ",".join("?" for _ in story_ids)
        if has_assets:
            sa_rows = conn.execute(
                f"""
                SELECT sa.story_id, sa.binding_role, COALESCE(a.date_created_utc, ''), COALESCE(a.month, ''),
                       COALESCE(a.removed_from_source, 0)
                FROM v5_story_assets sa
                LEFT JOIN assets a ON a.asset_id = sa.asset_id
                WHERE sa.story_id IN ({ph})
                  AND sa.binding_role != 'exclude'
                """,
                story_ids,
            ).fetchall()
            for sid, role, dt_u, mo, removed in sa_rows:
                if int(removed or 0) != 0:
                    continue
                st = stats_by_sid.setdefault(
                    int(sid),
                    {"bound": 0, "featured": 0, "earliest": None, "months": set()},
                )
                st["bound"] += 1
                if str(role or "").lower() in ("featured", "example"):
                    st["featured"] += 1
                dt_s = str(dt_u or "").strip()[:19]
                if dt_s and (st["earliest"] is None or dt_s < st["earliest"]):
                    st["earliest"] = dt_s
                mo_s = str(mo or "").strip()
                if not mo_s and len(dt_s) >= 7:
                    mo_s = dt_s[:7]
                if len(mo_s) == 7 and mo_s[4] == "-":
                    st["months"].add(mo_s)
        else:
            for sid, role in conn.execute(
                f"""
                SELECT story_id, binding_role
                FROM v5_story_assets
                WHERE story_id IN ({ph})
                  AND binding_role != 'exclude'
                """,
                story_ids,
            ).fetchall():
                st = stats_by_sid.setdefault(
                    int(sid),
                    {"bound": 0, "featured": 0, "earliest": None, "months": set()},
                )
                st["bound"] += 1
                if str(role or "").lower() in ("featured", "example"):
                    st["featured"] += 1

    out: list[dict] = []
    for r in rows:
        d = _story_row_to_dict(r)
        sid = d["story_id"]
        st = stats_by_sid.get(sid, {"bound": 0, "featured": 0, "earliest": None, "months": set()})
        parent_s = ref_map.get(d["parent_story_id"]) if d["parent_story_id"] else None
        since_s = ref_map.get(d["since_milestone_id"]) if d["since_milestone_id"] else None

        eff_start = (
            (since_s.get("anchor_utc") or since_s.get("start_utc") if since_s else None)
            or d.get("start_utc")
            or d.get("anchor_utc")
            or st["earliest"]
            or None
        )
        start_month = str(eff_start)[:7] if eff_start and len(str(eff_start)) >= 7 and str(eff_start)[4] == "-" else ""
        eff_end = d.get("end_utc") or None
        end_month = str(eff_end)[:7] if eff_end and len(str(eff_end)) >= 7 and str(eff_end)[4] == "-" else ""
        plain, marked = render_v5_story_text(d, parent_story=parent_s, since_milestone=since_s)

        out.append(
            {
                "story_id": sid,
                "title": d["title"],
                "story_kind": d["story_kind"],
                "timeline_significance": d["timeline_significance"],
                "since_milestone_id": d["since_milestone_id"],
                "since_milestone_title": str(since_s["title"]) if since_s else "",
                "start_utc": eff_start,
                "start_month": start_month,
                "end_utc": eff_end,
                "end_month": end_month,
                "bound_assets_count": int(st["bound"]),
                "featured_count": int(st["featured"]),
                "asset_months": sorted(st["months"]),
                "rendered_story": plain,
                "rendered_story_marked": marked,
            }
        )

    out.sort(key=lambda x: (x["start_utc"] or "0000", x["story_id"]))
    return out


def load_v5_timeline_events(conn: sqlite3.Connection) -> list[dict]:
    """Return temporal v5 Events/Milestones/Umbrellas with cover thumbnail, narrative, and spanned months."""
    if not _table_exists(conn, "v5_stories"):
        return []

    rows = conn.execute(
        f"""
        SELECT {_STORY_SELECT_COLS}
        FROM v5_stories
        WHERE story_kind != 'theme'
          AND timeline_significance != 'low'
          AND (start_utc IS NOT NULL OR anchor_utc IS NOT NULL)
        ORDER BY COALESCE(start_utc, anchor_utc) ASC, story_id ASC
        """
    ).fetchall()
    if not rows:
        return []

    story_ids: list[int] = []
    ref_ids: set[int] = set()
    for r in rows:
        story_ids.append(int(r[0]))
        if r[1] is not None:
            ref_ids.add(int(r[1]))
        if r[2] is not None:
            ref_ids.add(int(r[2]))

    ref_map: dict[int, dict] = {}
    if ref_ids:
        ph = ",".join("?" for _ in ref_ids)
        for rid, r_title, r_anchor, r_start in conn.execute(
            f"SELECT story_id, title, anchor_utc, start_utc FROM v5_stories WHERE story_id IN ({ph})",
            list(ref_ids),
        ).fetchall():
            ref_map[int(rid)] = {
                "story_id": int(rid),
                "title": str(r_title or ""),
                "anchor_utc": r_anchor or None,
                "start_utc": r_start or None,
            }

    bound_stats: dict[int, dict] = {}
    if _table_exists(conn, "v5_story_assets") and story_ids:
        ph = ",".join("?" for _ in story_ids)
        for sid, aid, role in conn.execute(
            f"""
            SELECT story_id, asset_id, binding_role
            FROM v5_story_assets
            WHERE story_id IN ({ph}) AND binding_role != 'exclude'
            ORDER BY CASE binding_role WHEN 'featured' THEN 0 WHEN 'curated' THEN 1 WHEN 'example' THEN 2 ELSE 3 END, id ASC
            """,
            story_ids,
        ).fetchall():
            st = bound_stats.setdefault(int(sid), {"total": 0, "featured": 0, "cover_asset_id": ""})
            st["total"] += 1
            if str(role or "").lower() in ("featured", "example"):
                st["featured"] += 1
            if not st["cover_asset_id"] and aid:
                st["cover_asset_id"] = str(aid)

    out: list[dict] = []
    for r in rows:
        d = _story_row_to_dict(r)
        sid = d["story_id"]
        parent_s = ref_map.get(d["parent_story_id"]) if d["parent_story_id"] else None
        since_s = ref_map.get(d["since_milestone_id"]) if d["since_milestone_id"] else None
        st = bound_stats.get(sid, {"total": 0, "featured": 0, "cover_asset_id": ""})

        date_min = str(d.get("start_utc") or d.get("anchor_utc") or "")[:10]
        date_max = str(d.get("end_utc") or d.get("start_utc") or d.get("anchor_utc") or "")[:10] or date_min

        months: list[str] = []
        s_ym = date_min[:7]
        e_ym = date_max[:7] if len(date_max) >= 7 else s_ym
        if len(s_ym) == 7 and s_ym[4] == "-":
            if len(e_ym) != 7 or e_ym[4] != "-" or e_ym < s_ym:
                e_ym = s_ym
            try:
                sy, sm = int(s_ym[:4]), int(s_ym[5:7])
                ey, em = int(e_ym[:4]), int(e_ym[5:7])
                if 1 <= sm <= 12 and 1 <= em <= 12:
                    y, m_num, steps = sy, sm, 0
                    while (y < ey or (y == ey and m_num <= em)) and steps < 120:
                        months.append(f"{y:04d}-{m_num:02d}")
                        m_num += 1
                        if m_num > 12:
                            m_num = 1
                            y += 1
                        steps += 1
            except ValueError:
                pass

        plain, _ = render_v5_story_text(d, parent_story=parent_s, since_milestone=since_s)
        out.append(
            {
                "story_id": sid,
                "title": d["title"],
                "story_kind": d["story_kind"],
                "timeline_significance": d["timeline_significance"],
                "parent_story_id": d["parent_story_id"],
                "parent_title": str(parent_s["title"]) if parent_s else "",
                "start_utc": d["start_utc"],
                "end_utc": d["end_utc"],
                "anchor_utc": d["anchor_utc"],
                "date_min": date_min,
                "date_max": date_max,
                "months": months,
                "bound_assets_count": int(st["total"]),
                "featured_count": int(st["featured"]),
                "cover_asset_id": st["cover_asset_id"],
                "device_filter": d["device_filter"],
                "rendered_story": plain,
            }
        )

    return out


_VIDEO_EXTS = (".mov", ".mp4", ".m4v", ".avi", ".mkv", ".3gp")


def _compute_local_people_rank(score_norm: float, face_cnt: int, named_cnt: int, avg_qual: float) -> float:
    base = float(score_norm or 0.0)
    if face_cnt <= 0 and named_cnt <= 0:
        return round(base, 4)
    eff_fc = max(face_cnt, named_cnt)
    named_bonus = 0.12 * min(1.0, math.log1p(named_cnt) / math.log1p(4))
    face_bonus = 0.08 * min(1.0, math.log1p(eff_fc) / math.log1p(6))
    qual_bonus = 0.05 * max(0.0, min(1.0, avg_qual))
    return round(base + named_bonus + face_bonus + qual_bonus, 4)


def _media_type_for_filename(fn: str) -> str:
    low = (fn or "").lower()
    return "video" if low.endswith(_VIDEO_EXTS) else "photo"


def _load_candidate_face_metrics(conn: sqlite3.Connection, asset_ids: list[str]) -> dict[str, dict]:
    """Self-contained face recognition lookup for candidate assets (safe on minimal schemas)."""
    clean_ids = [str(a).strip() for a in asset_ids if a and str(a).strip()]
    if not clean_ids:
        return {}
    has_faces = _table_exists(conn, "asset_faces")
    has_scan = _table_exists(conn, "asset_face_scan_status")
    has_people = _table_exists(conn, "asset_people")
    if not (has_faces or has_scan or has_people):
        return {}

    metrics: dict[str, dict] = {}

    def _bucket(aid_s: str) -> dict:
        return metrics.setdefault(
            aid_s,
            {"face_count": 0, "named_map": {}, "qual_sum": 0.0, "qual_n": 0},
        )

    for i in range(0, len(clean_ids), 400):
        chunk = clean_ids[i : i + 400]
        ph = ",".join("?" for _ in chunk)
        if has_scan:
            try:
                for aid, fc in conn.execute(
                    f"SELECT asset_id, COALESCE(face_count, 0) FROM asset_face_scan_status WHERE asset_id IN ({ph})",
                    chunk,
                ).fetchall():
                    if aid:
                        b = _bucket(str(aid).strip())
                        b["face_count"] = max(b["face_count"], int(fc or 0))
            except sqlite3.OperationalError:
                pass
        if has_faces:
            try:
                for aid, pname, fqual in conn.execute(
                    f"SELECT asset_id, COALESCE(person_name, ''), COALESCE(face_quality, 0.0) FROM asset_faces WHERE asset_id IN ({ph})",
                    chunk,
                ).fetchall():
                    if not aid:
                        continue
                    b = _bucket(str(aid).strip())
                    b["face_count"] = max(b["face_count"], 1)
                    qv = float(fqual or 0.0)
                    if qv > 0.0:
                        b["qual_sum"] += qv
                        b["qual_n"] += 1
                    p_clean = re.sub(r"\s+", " ", str(pname or "").strip())
                    if p_clean:
                        b["named_map"].setdefault(p_clean.lower(), p_clean)
            except sqlite3.OperationalError:
                pass
        if has_people:
            try:
                for aid, pname in conn.execute(
                    f"SELECT asset_id, COALESCE(person_name, '') FROM asset_people WHERE asset_id IN ({ph}) AND TRIM(COALESCE(person_name, '')) != ''",
                    chunk,
                ).fetchall():
                    if not aid or not pname:
                        continue
                    p_clean = re.sub(r"\s+", " ", str(pname).strip())
                    if p_clean:
                        _bucket(str(aid).strip())["named_map"].setdefault(p_clean.lower(), p_clean)
            except sqlite3.OperationalError:
                pass

    out: dict[str, dict] = {}
    for aid_s, b in metrics.items():
        people = sorted(b["named_map"].values(), key=str.lower)
        named_cnt = len(people)
        fc = max(int(b["face_count"]), named_cnt)
        avg_q = round(b["qual_sum"] / b["qual_n"], 4) if b["qual_n"] > 0 else 0.0
        out[aid_s] = {
            "face_count": fc,
            "named_face_count": named_cnt,
            "recognized_people": people,
            "avg_face_quality": avg_q,
        }
    return out


def resolve_v5_story_candidates(
    conn: sqlite3.Connection,
    story_id: int,
    limit: int = 200,
    offset: int = 0,
    sort_by: str = "score",
    filter_mode: str = "all",
    device_key: str = "",
) -> dict:
    """Resolve dynamic candidate assets for a v5 Story applying `device_filter_json`, face metrics, and explicit overrides."""
    ensure_v5_story_tables(conn)
    row = conn.execute(
        f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
        (story_id,),
    ).fetchone()
    if not row:
        return {"ok": False, "error": f"Story #{story_id} not found"}

    slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
    story = _story_row_to_dict(row, slots=slots)
    dev_filter = story["device_filter"]
    dev_filter_keys = {
        (e["owner_name"].lower(), e["camera_model"].lower()) for e in dev_filter
    }

    owner_lookup = _load_device_owner_lookup(conn)
    has_assets = _table_exists(conn, "assets")
    asset_cols: set[str] = set()
    if has_assets:
        try:
            asset_cols = {r[1] for r in conn.execute("PRAGMA table_info(assets)").fetchall()}
        except sqlite3.OperationalError:
            asset_cols = set()

    has_full_score = {
        "aesthetic_score",
        "google_favorite",
        "apple_photos_monthly_selection",
        "mobile_apple_photos_featured_photos",
        "ignore_continuity_check",
    }.issubset(asset_cols)
    score_sql_expr = (
        """CASE WHEN COALESCE(ignore_continuity_check, 0) = 0 THEN
            (COALESCE(aesthetic_score, 0) * 0.875)
            + (COALESCE(google_favorite, 0) * 0.125)
            + (COALESCE(apple_photos_monthly_selection, 0) * 0.15)
            + (COALESCE(mobile_apple_photos_featured_photos, 0) * 0.15)
           ELSE 0.0 END"""
        if has_full_score
        else "COALESCE(aesthetic_score, 0.0)"
    )

    # Explicit bindings
    bindings_by_aid: dict[str, dict] = {}
    for aid, role, when_lbl, detail, ovr, prov_json, b_at, u_at in conn.execute(
        """
        SELECT asset_id, binding_role, asset_when_label, asset_detail,
               rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
        FROM v5_story_assets
        WHERE story_id = ?
        """,
        (story_id,),
    ).fetchall():
        bindings_by_aid[str(aid)] = {
            "asset_id": str(aid),
            "binding_role": str(role or "featured"),
            "asset_when_label": str(when_lbl or ""),
            "asset_detail": str(detail or ""),
            "rendered_story_override": str(ovr or ""),
            "selection_provenance": _safe_json_loads(prov_json, {}),
            "bound_at_utc": str(b_at or ""),
            "updated_at_utc": str(u_at or ""),
        }

    window_rows_by_aid: dict[str, dict] = {}
    start_ts = story["start_utc"]
    end_ts = story["end_utc"] or story["start_utc"]
    use_time_window = (story["story_kind"] != "theme") or bool(story["start_utc"] and story["end_utc"])
    if has_assets and use_time_window and start_ts and end_ts:
        for aid, fn, dt_u, cam, score in conn.execute(
            f"""
            SELECT asset_id, COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                   COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                   {score_sql_expr}
            FROM assets
            WHERE date_created_utc BETWEEN ? AND ?
              AND COALESCE(removed_from_source, 0) = 0
            ORDER BY date_created_utc ASC
            """,
            (start_ts, end_ts),
        ).fetchall():
            aid_s = str(aid)
            fn_s = str(fn or "")
            cam_s = str(cam or "Unknown").strip() or "Unknown"
            dt_s = str(dt_u or "")[:19]
            own_s = _resolve_owner_for_asset(owner_lookup, cam_s, dt_s)
            window_rows_by_aid[aid_s] = {
                "asset_id": aid_s,
                "original_filename": fn_s,
                "date_created_utc": dt_s,
                "camera_model": cam_s,
                "owner_name": own_s,
                "score_normalized": round(float(score or 0.0), 4),
                "media_type": _media_type_for_filename(fn_s),
                "source": "window",
            }

    # Load metadata for explicit bindings outside the time window
    extra_aids = [aid for aid in bindings_by_aid if aid not in window_rows_by_aid]
    extra_rows_by_aid: dict[str, dict] = {}
    if has_assets and extra_aids:
        for i in range(0, len(extra_aids), 400):
            chunk = extra_aids[i : i + 400]
            ph = ",".join("?" for _ in chunk)
            for aid, fn, dt_u, cam, score in conn.execute(
                f"""
                SELECT asset_id, COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                       {score_sql_expr}
                FROM assets
                WHERE asset_id IN ({ph})
                """,
                chunk,
            ).fetchall():
                aid_s = str(aid)
                fn_s = str(fn or "")
                cam_s = str(cam or "Unknown").strip() or "Unknown"
                dt_s = str(dt_u or "")[:19]
                own_s = _resolve_owner_for_asset(owner_lookup, cam_s, dt_s)
                extra_rows_by_aid[aid_s] = {
                    "asset_id": aid_s,
                    "original_filename": fn_s,
                    "date_created_utc": dt_s,
                    "camera_model": cam_s,
                    "owner_name": own_s,
                    "score_normalized": round(float(score or 0.0), 4),
                    "media_type": _media_type_for_filename(fn_s),
                    "source": "explicit",
                }

    def _matches_device_filter(item: dict) -> bool:
        if not dev_filter_keys:
            return True
        own_lc = item["owner_name"].lower()
        cam_lc = item["camera_model"].lower()
        for f_own, f_cam in dev_filter_keys:
            if (not f_own or f_own == own_lc) and (not f_cam or f_cam == cam_lc):
                return True
        return False

    # Build device breakdown across ALL in-window assets (before applying device filter)
    dev_counts: dict[tuple[str, str], int] = {}
    for w_it in window_rows_by_aid.values():
        key = (w_it["owner_name"], w_it["camera_model"])
        dev_counts[key] = dev_counts.get(key, 0) + 1

    devices_in_window: list[dict] = []
    for (own_s, cam_s), cnt in sorted(dev_counts.items(), key=lambda x: (-x[1], x[0][0].lower(), x[0][1].lower())):
        sample = {"owner_name": own_s, "camera_model": cam_s}
        devices_in_window.append(
            {
                "owner_name": own_s,
                "camera_model": cam_s,
                "device_key": f"{own_s}||{cam_s}",
                "asset_count": cnt,
                "selected": _matches_device_filter(sample),
            }
        )

    all_ids = list(dict.fromkeys([*window_rows_by_aid.keys(), *bindings_by_aid.keys()]))
    face_metrics = _load_candidate_face_metrics(conn, all_ids)

    def _attach_face_fields(item: dict) -> None:
        fm = face_metrics.get(item["asset_id"])
        fc = int(fm["face_count"]) if fm else 0
        nc = int(fm["named_face_count"]) if fm else 0
        aq = float(fm["avg_face_quality"]) if fm else 0.0
        item["face_count"] = fc
        item["named_face_count"] = nc
        item["recognized_people"] = list(fm["recognized_people"]) if fm else []
        item["avg_face_quality"] = aq
        item["people_rank_score"] = _compute_local_people_rank(item["score_normalized"], fc, nc, aq)

    effective_candidates: list[dict] = []
    excluded_assets: list[dict] = []
    filtered_out_by_device = 0
    parent_s, since_s = _load_parent_and_since(conn, story)

    for aid, b in bindings_by_aid.items():
        base = dict(window_rows_by_aid.get(aid) or extra_rows_by_aid.get(aid) or {
            "asset_id": aid,
            "original_filename": aid,
            "date_created_utc": "",
            "camera_model": "Unknown",
            "owner_name": "Shared/Unknown",
            "score_normalized": 0.0,
            "media_type": "photo",
            "source": "explicit",
        })
        base["binding_role"] = b["binding_role"]
        base["asset_when_label"] = b["asset_when_label"]
        base["asset_detail"] = b["asset_detail"]
        base["selection_provenance"] = b["selection_provenance"]
        base["rendered_story"] = render_v5_story_text(
            story, b, base["original_filename"], parent_s, since_s
        )[0]
        _attach_face_fields(base)
        if b["binding_role"] == "exclude":
            excluded_assets.append(base)
        else:
            effective_candidates.append(base)

    for aid, w_it in window_rows_by_aid.items():
        if aid in bindings_by_aid:
            continue
        if not _matches_device_filter(w_it):
            filtered_out_by_device += 1
            continue
        cand = dict(w_it)
        cand["binding_role"] = None
        cand["asset_when_label"] = compute_season_label(w_it["date_created_utc"])
        cand["asset_detail"] = ""
        cand["selection_provenance"] = {}
        _attach_face_fields(cand)
        effective_candidates.append(cand)

    bound_count = sum(1 for x in effective_candidates if x["binding_role"])
    featured_count = sum(1 for x in effective_candidates if x["binding_role"] in ("featured", "example"))
    faces_count = sum(1 for x in effective_candidates if (x["face_count"] > 0 or x["named_face_count"] > 0))
    named_count = sum(1 for x in effective_candidates if x["named_face_count"] > 0)
    eff_total = len(effective_candidates)
    recommended_count = min(eff_total, max(1, int(round(math.log(eff_total))))) if eff_total > 0 else 0

    sort_mode = (sort_by or "score").strip().lower()
    if sort_mode not in ("score", "people", "date"):
        sort_mode = "score"
    f_mode = (filter_mode or "all").strip().lower()
    if f_mode not in ("all", "bound", "featured", "faces", "named", "excluded"):
        f_mode = "all"
    dk_clean = (device_key or "").strip()

    pool = excluded_assets if f_mode == "excluded" else effective_candidates
    filtered_pool: list[dict] = []
    for x in pool:
        if dk_clean and f"{x['owner_name']}||{x['camera_model']}" != dk_clean:
            continue
        if f_mode == "bound" and not x["binding_role"]:
            continue
        elif f_mode == "featured" and x["binding_role"] not in ("featured", "example"):
            continue
        elif f_mode == "faces" and not (x["face_count"] > 0 or x["named_face_count"] > 0):
            continue
        elif f_mode == "named" and x["named_face_count"] <= 0:
            continue
        filtered_pool.append(x)

    if sort_mode == "people":
        filtered_pool.sort(
            key=lambda x: (
                -(1 if (x["face_count"] > 0 or x["named_face_count"] > 0) else 0),
                -float(x["people_rank_score"]),
                -float(x["score_normalized"]),
                x["date_created_utc"],
            )
        )
    elif sort_mode == "date":
        filtered_pool.sort(key=lambda x: (x["date_created_utc"], x["asset_id"]))
    else:
        filtered_pool.sort(
            key=lambda x: (0 if x["binding_role"] else 1, -float(x["score_normalized"]), x["date_created_utc"])
        )

    safe_limit = max(1, min(1000, int(limit or 200)))
    safe_offset = max(0, int(offset or 0))
    page_items = filtered_pool[safe_offset : safe_offset + safe_limit]

    page_badges = load_v5_story_badges_for_assets(conn, [p["asset_id"] for p in page_items])
    for p_item in page_items:
        p_item["v5_stories"] = [
            b for b in page_badges.get(p_item["asset_id"], []) if b.get("binding_role") != "exclude"
        ]

    return {
        "ok": True,
        "story": story,
        "window_total": len(window_rows_by_aid),
        "filtered_out_by_device": filtered_out_by_device,
        "effective_total": eff_total,
        "excluded_count": len(excluded_assets),
        "bound_count": bound_count,
        "featured_count": featured_count,
        "faces_count": faces_count,
        "named_count": named_count,
        "recommended_count": recommended_count,
        "filtered_total": len(filtered_pool),
        "limit": safe_limit,
        "offset": safe_offset,
        "sort_by": sort_mode,
        "filter_mode": f_mode,
        "devices_in_window": devices_in_window,
        "candidates": page_items,
        "excluded_assets": excluded_assets[:safe_limit],
    }


def _load_parent_and_since(conn: sqlite3.Connection, story: dict) -> tuple[Optional[dict], Optional[dict]]:
    parent_s = None
    since_s = None
    if story.get("parent_story_id"):
        r = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story["parent_story_id"],),
        ).fetchone()
        if r:
            parent_s = _story_row_to_dict(r)
    if story.get("since_milestone_id"):
        r = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story["since_milestone_id"],),
        ).fetchone()
        if r:
            since_s = _story_row_to_dict(r)
    return parent_s, since_s


# ---------------------------------------------------------------------------
# Pydantic Models
# ---------------------------------------------------------------------------


class V5StorySlotInput(BaseModel):
    slot_type: str
    slot_value: str


class V5DeviceFilterItem(BaseModel):
    owner_name: str = ""
    camera_model: str = ""


class V5StoryCreateRequest(BaseModel):
    title: str
    story_kind: str = "event"
    timeline_significance: str = "high"
    parent_story_id: Optional[int] = None
    since_milestone_id: Optional[int] = None
    narrative_template: str = ""
    story_prose: str = ""
    start_utc: Optional[str] = None
    end_utc: Optional[str] = None
    anchor_utc: Optional[str] = None
    date_precision: str = "day"
    device_filter: list[V5DeviceFilterItem] = Field(default_factory=list)
    curation_rules: dict[str, Any] = Field(default_factory=dict)
    slots: list[V5StorySlotInput] = Field(default_factory=list)
    # Optional initial asset binding when creating straight from Top Assets or Cluster
    initial_asset_id: Optional[str] = None
    initial_binding_role: str = "featured"
    initial_asset_when_label: str = ""
    initial_asset_detail: str = ""
    initial_rendered_story_override: str = ""
    initial_provenance: dict[str, Any] = Field(default_factory=dict)


class V5StoryUpdateRequest(BaseModel):
    title: Optional[str] = None
    story_kind: Optional[str] = None
    timeline_significance: Optional[str] = None
    parent_story_id: Optional[int] = None
    since_milestone_id: Optional[int] = None
    narrative_template: Optional[str] = None
    story_prose: Optional[str] = None
    start_utc: Optional[str] = None
    end_utc: Optional[str] = None
    anchor_utc: Optional[str] = None
    date_precision: Optional[str] = None
    device_filter: Optional[list[V5DeviceFilterItem]] = None
    curation_rules: Optional[dict[str, Any]] = None
    slots: Optional[list[V5StorySlotInput]] = None


class V5BindAssetRequest(BaseModel):
    asset_id: str
    binding_role: str = "featured"
    asset_when_label: str = ""
    asset_detail: str = ""
    rendered_story_override: str = ""
    selection_provenance: dict[str, Any] = Field(default_factory=dict)


def _open_rw_conn() -> tuple[Optional[sqlite3.Connection], Optional[str]]:
    from backend.routers import media as _media_mod

    db_path = _media_mod.MEDIA_DB_PATH
    if not db_path or not db_path.exists():
        return None, "Media database unavailable"
    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn, None


def _list_compact_stories(conn: sqlite3.Connection) -> tuple[list[dict], list[dict]]:
    rows = conn.execute(
        f"""
        SELECT {_STORY_SELECT_COLS}
        FROM v5_stories
        ORDER BY story_kind ASC, COALESCE(start_utc, anchor_utc, '9999') DESC, title ASC
        """
    ).fetchall()
    sids = [int(r[0]) for r in rows]
    slots_map = _load_slots_by_story(conn, sids)
    all_s = [_story_row_to_dict(r, slots=slots_map.get(int(r[0]), [])) for r in rows]
    milestones = [s for s in all_s if s["story_kind"] == "milestone"]
    return all_s, milestones


# ---------------------------------------------------------------------------
# FastAPI Routes
# ---------------------------------------------------------------------------


@router.get("/v5/stories")
def list_v5_stories(
    start_utc: str = "",
    end_utc: str = "",
    story_kind: str = "",
    significance: str = "",
    slot_value: str = "",
    q: str = "",
):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        conn.commit()
        where: list[str] = []
        params: list[Any] = []
        s_norm = normalize_utc_timestamp(start_utc, end_of_day=False) if start_utc else None
        e_norm = normalize_utc_timestamp(end_utc, end_of_day=True) if end_utc else None
        if s_norm and e_norm:
            where.append(
                "((start_utc IS NOT NULL AND COALESCE(end_utc, start_utc) >= ? AND start_utc <= ?) "
                "OR (anchor_utc IS NOT NULL AND anchor_utc BETWEEN ? AND ?))"
            )
            params.extend([s_norm, e_norm, s_norm, e_norm])
        if story_kind and story_kind.strip().lower() in VALID_STORY_KINDS:
            where.append("story_kind = ?")
            params.append(story_kind.strip().lower())
        if significance and significance.strip().lower() in VALID_SIGNIFICANCE:
            where.append("timeline_significance = ?")
            params.append(significance.strip().lower())
        if slot_value.strip():
            where.append(
                "EXISTS (SELECT 1 FROM v5_story_slots sl WHERE sl.story_id = v5_stories.story_id AND LOWER(sl.slot_value) LIKE ?)"
            )
            params.append(f"%{slot_value.strip().lower()}%")
        if q.strip():
            ql = f"%{q.strip().lower()}%"
            where.append(
                "(LOWER(title) LIKE ? OR LOWER(narrative_template) LIKE ? OR LOWER(story_prose) LIKE ?)"
            )
            params.extend([ql, ql, ql])

        sql = f"SELECT {_STORY_SELECT_COLS} FROM v5_stories"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY COALESCE(start_utc, anchor_utc, '9999') DESC, story_id DESC"

        rows = conn.execute(sql, params).fetchall()
        sids = [int(r[0]) for r in rows]
        slots_map = _load_slots_by_story(conn, sids)
        bound_counts: dict[int, int] = {}
        if sids:
            ph = ",".join("?" for _ in sids)
            for sid, cnt in conn.execute(
                f"SELECT story_id, COUNT(*) FROM v5_story_assets WHERE story_id IN ({ph}) AND binding_role != 'exclude' GROUP BY story_id",
                sids,
            ).fetchall():
                bound_counts[int(sid)] = int(cnt)

        stories_out = []
        for r in rows:
            d = _story_row_to_dict(r, slots=slots_map.get(int(r[0]), []))
            d["bound_assets_count"] = bound_counts.get(d["story_id"], 0)
            stories_out.append(d)

        known_slots: dict[str, list[str]] = {}
        for stype, sval in conn.execute(
            "SELECT DISTINCT slot_type, slot_value FROM v5_story_slots ORDER BY slot_type ASC, slot_value ASC LIMIT 300"
        ).fetchall():
            known_slots.setdefault(str(stype), []).append(str(sval))

        all_s, milestones = _list_compact_stories(conn)
        themes = [s for s in all_s if s["story_kind"] == "theme" or s["timeline_significance"] == "low"]
        return {
            "ok": True,
            "stories": stories_out,
            "all_stories": all_s,
            "milestones": milestones,
            "themes": themes,
            "known_slots": known_slots,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/stories/{story_id}")
def get_v5_story_detail(story_id: int):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        row = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story_id,),
        ).fetchone()
        if not row:
            return {"ok": False, "error": f"Story #{story_id} not found"}
        slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
        story = _story_row_to_dict(row, slots=slots)
        parent_s, since_s = _load_parent_and_since(conn, story)

        bound_assets = []
        if _table_exists(conn, "assets"):
            b_rows = conn.execute(
                """
                SELECT sa.asset_id, sa.binding_role, sa.asset_when_label, sa.asset_detail,
                       sa.rendered_story_override, sa.selection_provenance_json,
                       sa.bound_at_utc, sa.updated_at_utc,
                       COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, '')
                FROM v5_story_assets sa
                LEFT JOIN assets a ON a.asset_id = sa.asset_id
                WHERE sa.story_id = ?
                ORDER BY sa.updated_at_utc DESC, sa.id DESC
                """,
                (story_id,),
            ).fetchall()
        else:
            b_rows = []
        for aid, role, when_lbl, detail, ovr, prov_json, b_at, u_at, fn, dt_u in b_rows:
            b_obj = {
                "asset_id": str(aid),
                "original_filename": str(fn or aid),
                "date_created_utc": str(dt_u or "")[:19],
                "binding_role": str(role or "featured"),
                "asset_when_label": str(when_lbl or ""),
                "asset_detail": str(detail or ""),
                "rendered_story_override": str(ovr or ""),
                "selection_provenance": _safe_json_loads(prov_json, {}),
                "bound_at_utc": str(b_at or ""),
                "updated_at_utc": str(u_at or ""),
            }
            plain, marked = render_v5_story_text(
                story, b_obj, b_obj["original_filename"], parent_s, since_s
            )
            b_obj["rendered_story"] = plain
            b_obj["rendered_story_marked"] = marked
            bound_assets.append(b_obj)

        all_s, milestones = _list_compact_stories(conn)
        return {
            "ok": True,
            "story": story,
            "slots": slots,
            "bound_assets": bound_assets,
            "all_stories": all_s,
            "all_milestones": milestones,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/stories")
def create_v5_story(req: V5StoryCreateRequest):
    title = (req.title or "").strip()
    if not title:
        return {"ok": False, "error": "Story title is required"}
    kind = (req.story_kind or "event").strip().lower()
    if kind not in VALID_STORY_KINDS:
        return {"ok": False, "error": f"Invalid story_kind: {kind}"}
    sig = (req.timeline_significance or ("low" if kind == "theme" else "high")).strip().lower()
    if sig not in VALID_SIGNIFICANCE:
        return {"ok": False, "error": f"Invalid timeline_significance: {sig}"}
    prec = (req.date_precision or "day").strip().lower()
    if prec not in VALID_DATE_PRECISION:
        prec = "day"

    start_utc = normalize_utc_timestamp(req.start_utc, end_of_day=False)
    end_utc = normalize_utc_timestamp(req.end_utc, end_of_day=True)
    anchor_utc = normalize_utc_timestamp(req.anchor_utc, end_of_day=False)
    if start_utc and end_utc and start_utc > end_utc:
        start_utc, end_utc = end_utc, start_utc

    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        now_s = _now_utc_str()
        dev_filter = [e.model_dump() for e in req.device_filter if (e.owner_name or e.camera_model)]
        cur = conn.execute(
            """
            INSERT INTO v5_stories (
                parent_story_id, since_milestone_id, story_kind, timeline_significance,
                title, narrative_template, story_prose, start_utc, end_utc, anchor_utc,
                date_precision, device_filter_json, curation_rules_json,
                created_at_utc, updated_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                req.parent_story_id,
                req.since_milestone_id,
                kind,
                sig,
                title,
                req.narrative_template or "",
                req.story_prose or "",
                start_utc,
                end_utc,
                anchor_utc,
                prec,
                json.dumps(dev_filter),
                json.dumps(req.curation_rules or {}),
                now_s,
                now_s,
            ),
        )
        story_id = int(cur.lastrowid)
        _replace_story_slots(conn, story_id, [s.model_dump() for s in req.slots])

        initial_binding = None
        if req.initial_asset_id and req.initial_asset_id.strip():
            aid_s = req.initial_asset_id.strip()
            role = (req.initial_binding_role or "featured").strip().lower()
            if role not in VALID_BINDING_ROLES:
                role = "featured"
            when_lbl = (req.initial_asset_when_label or "").strip()
            if not when_lbl and _table_exists(conn, "assets"):
                ar = conn.execute("SELECT date_created_utc FROM assets WHERE asset_id = ? LIMIT 1", (aid_s,)).fetchone()
                if ar and ar[0]:
                    when_lbl = compute_season_label(str(ar[0]))
            conn.execute(
                """
                INSERT INTO v5_story_assets (
                    story_id, asset_id, binding_role, asset_when_label, asset_detail,
                    rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(story_id, asset_id) DO UPDATE SET
                    binding_role = excluded.binding_role,
                    asset_when_label = excluded.asset_when_label,
                    asset_detail = excluded.asset_detail,
                    rendered_story_override = excluded.rendered_story_override,
                    selection_provenance_json = excluded.selection_provenance_json,
                    updated_at_utc = excluded.updated_at_utc
                """,
                (
                    story_id,
                    aid_s,
                    role,
                    when_lbl,
                    req.initial_asset_detail or "",
                    req.initial_rendered_story_override or "",
                    json.dumps(req.initial_provenance or {}),
                    now_s,
                    now_s,
                ),
            )
            initial_binding = {"asset_id": aid_s, "binding_role": role, "asset_when_label": when_lbl}

        conn.commit()
        row = conn.execute(f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?", (story_id,)).fetchone()
        slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
        return {
            "ok": True,
            "story": _story_row_to_dict(row, slots=slots),
            "initial_binding": initial_binding,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.put("/v5/stories/{story_id}")
def update_v5_story(story_id: int, req: V5StoryUpdateRequest):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        existing = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story_id,),
        ).fetchone()
        if not existing:
            return {"ok": False, "error": f"Story #{story_id} not found"}

        fields_set = req.model_fields_set
        updates: dict[str, Any] = {"updated_at_utc": _now_utc_str()}

        if "title" in fields_set and req.title is not None:
            t_clean = req.title.strip()
            if not t_clean:
                return {"ok": False, "error": "Title cannot be empty"}
            updates["title"] = t_clean
        if "story_kind" in fields_set and req.story_kind is not None:
            k = req.story_kind.strip().lower()
            if k not in VALID_STORY_KINDS:
                return {"ok": False, "error": f"Invalid story_kind: {k}"}
            updates["story_kind"] = k
        if "timeline_significance" in fields_set and req.timeline_significance is not None:
            sig = req.timeline_significance.strip().lower()
            if sig not in VALID_SIGNIFICANCE:
                return {"ok": False, "error": f"Invalid timeline_significance: {sig}"}
            updates["timeline_significance"] = sig
        if "parent_story_id" in fields_set:
            if req.parent_story_id == story_id:
                return {"ok": False, "error": "A story cannot be its own parent"}
            updates["parent_story_id"] = req.parent_story_id
        if "since_milestone_id" in fields_set:
            if req.since_milestone_id == story_id:
                return {"ok": False, "error": "A story cannot reference itself as since_milestone"}
            updates["since_milestone_id"] = req.since_milestone_id
        if "narrative_template" in fields_set and req.narrative_template is not None:
            updates["narrative_template"] = req.narrative_template
        if "story_prose" in fields_set and req.story_prose is not None:
            updates["story_prose"] = req.story_prose
        if "start_utc" in fields_set:
            updates["start_utc"] = normalize_utc_timestamp(req.start_utc, end_of_day=False)
        if "end_utc" in fields_set:
            updates["end_utc"] = normalize_utc_timestamp(req.end_utc, end_of_day=True)
        if "anchor_utc" in fields_set:
            updates["anchor_utc"] = normalize_utc_timestamp(req.anchor_utc, end_of_day=False)
        if "date_precision" in fields_set and req.date_precision is not None:
            p = req.date_precision.strip().lower()
            updates["date_precision"] = p if p in VALID_DATE_PRECISION else "day"
        if "device_filter" in fields_set and req.device_filter is not None:
            updates["device_filter_json"] = json.dumps(
                [e.model_dump() for e in req.device_filter if (e.owner_name or e.camera_model)]
            )
        if "curation_rules" in fields_set and req.curation_rules is not None:
            updates["curation_rules_json"] = json.dumps(req.curation_rules)

        # Ensure start <= end when both exist
        eff_start = updates.get("start_utc", existing[8])
        eff_end = updates.get("end_utc", existing[9])
        if eff_start and eff_end and eff_start > eff_end:
            updates["start_utc"], updates["end_utc"] = eff_end, eff_start

        set_clause = ", ".join(f"{col} = ?" for col in updates)
        conn.execute(
            f"UPDATE v5_stories SET {set_clause} WHERE story_id = ?",
            [*updates.values(), story_id],
        )
        if "slots" in fields_set and req.slots is not None:
            _replace_story_slots(conn, story_id, [s.model_dump() for s in req.slots])
        conn.commit()

        row = conn.execute(f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?", (story_id,)).fetchone()
        slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
        return {"ok": True, "story": _story_row_to_dict(row, slots=slots)}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.delete("/v5/stories/{story_id}")
def delete_v5_story(story_id: int):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        conn.execute("UPDATE v5_stories SET parent_story_id = NULL WHERE parent_story_id = ?", (story_id,))
        conn.execute("UPDATE v5_stories SET since_milestone_id = NULL WHERE since_milestone_id = ?", (story_id,))
        conn.execute("DELETE FROM v5_story_slots WHERE story_id = ?", (story_id,))
        conn.execute("DELETE FROM v5_story_assets WHERE story_id = ?", (story_id,))
        cur = conn.execute("DELETE FROM v5_stories WHERE story_id = ?", (story_id,))
        conn.commit()
        if cur.rowcount == 0:
            return {"ok": False, "error": f"Story #{story_id} not found"}
        return {"ok": True, "deleted_story_id": story_id}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/stories/{story_id}/candidates")
def get_v5_story_candidates(
    story_id: int,
    limit: int = 60,
    offset: int = 0,
    sort_by: str = "score",
    filter_mode: str = "all",
    device_key: str = "",
):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        return resolve_v5_story_candidates(
            conn,
            story_id,
            limit=limit,
            offset=offset,
            sort_by=sort_by,
            filter_mode=filter_mode,
            device_key=device_key,
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/stories/{story_id}/bind-asset")
def bind_asset_to_v5_story(story_id: int, req: V5BindAssetRequest):
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    role = (req.binding_role or "featured").strip().lower()
    if role not in VALID_BINDING_ROLES:
        return {"ok": False, "error": f"Invalid binding_role: {role}"}

    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        row = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story_id,),
        ).fetchone()
        if not row:
            return {"ok": False, "error": f"Story #{story_id} not found"}

        fn = ""
        dt_u = ""
        if _table_exists(conn, "assets"):
            ar = conn.execute(
                "SELECT COALESCE(original_filename, ''), COALESCE(date_created_utc, '') FROM assets WHERE asset_id = ? LIMIT 1",
                (aid,),
            ).fetchone()
            if ar:
                fn, dt_u = str(ar[0] or ""), str(ar[1] or "")

        when_lbl = (req.asset_when_label or "").strip() or compute_season_label(dt_u)
        now_s = _now_utc_str()
        conn.execute(
            """
            INSERT INTO v5_story_assets (
                story_id, asset_id, binding_role, asset_when_label, asset_detail,
                rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(story_id, asset_id) DO UPDATE SET
                binding_role = excluded.binding_role,
                asset_when_label = excluded.asset_when_label,
                asset_detail = excluded.asset_detail,
                rendered_story_override = excluded.rendered_story_override,
                selection_provenance_json = CASE
                    WHEN excluded.selection_provenance_json != '{}' THEN excluded.selection_provenance_json
                    ELSE v5_story_assets.selection_provenance_json
                END,
                updated_at_utc = excluded.updated_at_utc
            """,
            (
                story_id,
                aid,
                role,
                when_lbl,
                req.asset_detail or "",
                req.rendered_story_override or "",
                json.dumps(req.selection_provenance or {}),
                now_s,
                now_s,
            ),
        )
        conn.commit()

        story = _story_row_to_dict(row)
        parent_s, since_s = _load_parent_and_since(conn, story)
        binding = {
            "story_id": story_id,
            "asset_id": aid,
            "binding_role": role,
            "asset_when_label": when_lbl,
            "asset_detail": req.asset_detail or "",
            "rendered_story_override": req.rendered_story_override or "",
            "selection_provenance": req.selection_provenance or {},
            "updated_at_utc": now_s,
        }
        plain, marked = render_v5_story_text(story, binding, fn or aid, parent_s, since_s)
        binding["rendered_story"] = plain
        binding["rendered_story_marked"] = marked
        return {
            "ok": True,
            "binding": binding,
            "rendered_story": plain,
            "rendered_story_marked": marked,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.delete("/v5/stories/{story_id}/assets/{asset_id}")
def unbind_asset_from_v5_story(story_id: int, asset_id: str):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        cur = conn.execute(
            "DELETE FROM v5_story_assets WHERE story_id = ? AND asset_id = ?",
            (story_id, asset_id.strip()),
        )
        conn.commit()
        return {"ok": True, "removed": cur.rowcount > 0, "story_id": story_id, "asset_id": asset_id.strip()}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/asset/{asset_id}/stories")
def get_v5_stories_for_asset(asset_id: str):
    aid = (asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        conn.commit()

        fn = aid
        dt_u = ""
        cam = ""
        score = 0.0
        if _table_exists(conn, "assets"):
            ar = conn.execute(
                """
                SELECT COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                       COALESCE(aesthetic_score, 0.0)
                FROM assets WHERE asset_id = ? LIMIT 1
                """,
                (aid,),
            ).fetchone()
            if ar:
                fn, dt_u, cam, score = str(ar[0] or aid), str(ar[1] or "")[:19], str(ar[2] or ""), float(ar[3] or 0.0)

        owner_lookup = _load_device_owner_lookup(conn)
        owner = _resolve_owner_for_asset(owner_lookup, cam, dt_u)
        default_when = compute_season_label(dt_u)

        # Detected people from InsightFace + Apple Photos
        people_set: dict[str, str] = {}
        if _table_exists(conn, "asset_faces"):
            for (pn,) in conn.execute(
                "SELECT DISTINCT TRIM(person_name) FROM asset_faces WHERE asset_id = ? AND TRIM(COALESCE(person_name, '')) != ''",
                (aid,),
            ).fetchall():
                if pn:
                    people_set[str(pn).lower()] = str(pn)
        if _table_exists(conn, "asset_people"):
            for (pn,) in conn.execute(
                "SELECT DISTINCT TRIM(person_name) FROM asset_people WHERE asset_id = ? AND TRIM(COALESCE(person_name, '')) != ''",
                (aid,),
            ).fetchall():
                if pn:
                    people_set.setdefault(str(pn).lower(), str(pn))
        detected_people = sorted(people_set.values())

        all_s, milestones = _list_compact_stories(conn)
        stories_by_id = {s["story_id"]: s for s in all_s}

        bindings = []
        bound_sids: set[int] = set()
        for sid, role, when_lbl, detail, ovr, prov_json, b_at, u_at in conn.execute(
            """
            SELECT story_id, binding_role, asset_when_label, asset_detail,
                   rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
            FROM v5_story_assets
            WHERE asset_id = ?
            ORDER BY updated_at_utc DESC, id DESC
            """,
            (aid,),
        ).fetchall():
            sid_i = int(sid)
            s_obj = stories_by_id.get(sid_i)
            if not s_obj:
                continue
            bound_sids.add(sid_i)
            parent_s = stories_by_id.get(s_obj["parent_story_id"]) if s_obj.get("parent_story_id") else None
            since_s = stories_by_id.get(s_obj["since_milestone_id"]) if s_obj.get("since_milestone_id") else None
            b_obj = {
                "story_id": sid_i,
                "story_title": s_obj["title"],
                "story_kind": s_obj["story_kind"],
                "timeline_significance": s_obj["timeline_significance"],
                "narrative_template": s_obj["narrative_template"],
                "story_prose": s_obj["story_prose"],
                "start_utc": s_obj["start_utc"],
                "end_utc": s_obj["end_utc"],
                "binding_role": str(role or "featured"),
                "asset_when_label": str(when_lbl or ""),
                "asset_detail": str(detail or ""),
                "rendered_story_override": str(ovr or ""),
                "selection_provenance": _safe_json_loads(prov_json, {}),
                "bound_at_utc": str(b_at or ""),
                "updated_at_utc": str(u_at or ""),
            }
            plain, marked = render_v5_story_text(s_obj, b_obj, fn, parent_s, since_s)
            b_obj["rendered_story"] = plain
            b_obj["rendered_story_marked"] = marked
            bindings.append(b_obj)

        # Suggestions: overlapping Events (+-1 day) and face-matched Ongoing Themes
        suggested_events = []
        suggested_themes = []
        dt_day = dt_u[:10] if len(dt_u) >= 10 else ""
        win_lo = None
        win_hi = None
        if dt_day:
            try:
                d_obj = datetime.strptime(dt_day, "%Y-%m-%d").date()
                win_lo = f"{(d_obj - timedelta(days=1)).isoformat()} 00:00:00"
                win_hi = f"{(d_obj + timedelta(days=1)).isoformat()} 23:59:59"
            except ValueError:
                pass

        people_lc = set(people_set.keys())
        for s in all_s:
            if s["story_id"] in bound_sids:
                continue
            if s["story_kind"] in ("event", "umbrella") and win_lo and win_hi:
                su = s["start_utc"]
                eu = s["end_utc"] or s["start_utc"]
                if su and eu and su <= win_hi and eu >= win_lo:
                    suggested_events.append(s)
            elif s["story_kind"] == "theme" or s["timeline_significance"] == "low":
                if people_lc:
                    slot_who = {
                        sl["slot_value"].lower()
                        for sl in (s.get("slots") or [])
                        if sl["slot_type"] == "who"
                    }
                    title_lc = s["title"].lower()
                    if (slot_who & people_lc) or any(p in title_lc for p in people_lc):
                        suggested_themes.append(s)
                else:
                    suggested_themes.append(s)

        return {
            "ok": True,
            "asset": {
                "asset_id": aid,
                "original_filename": fn,
                "date_created_utc": dt_u,
                "camera_model": cam,
                "owner_name": owner,
                "aesthetic_score": round(score, 4),
                "default_when_label": default_when,
                "detected_people": detected_people,
            },
            "bindings": bindings,
            "suggested_events": suggested_events[:8],
            "suggested_themes": suggested_themes[:8],
            "all_stories": all_s,
            "all_milestones": milestones,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()
