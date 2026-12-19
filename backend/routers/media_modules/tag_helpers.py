"""Tagging, Naming Suggestion, and Asset/Moment Tag Metadata Helpers (extracted from media.py)."""

import json
import math
import re
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Optional

from backend.routers import media as _m


def _execute_with_retry(*args, **kwargs):
    return _m._execute_with_retry(*args, **kwargs)


def _iter_id_chunks(*args, **kwargs):
    return _m._iter_id_chunks(*args, **kwargs)


def _parse_utc_dt(*args, **kwargs):
    return _m._parse_utc_dt(*args, **kwargs)


def _load_photos_moment_metadata(asset_ids: list[str]) -> dict:
    """Load ZMOMENT locations and ZPERSON named faces from the unlocked Photos.sqlite replica."""
    info: dict = {"moments": [], "people": []}
    if not asset_ids:
        return info
    replica_candidates = [
        Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary/database/Photos.sqlite"),
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
    ]
    replica_path = None
    for p in replica_candidates:
        try:
            if p.exists():
                replica_path = p
                break
        except OSError:
            continue
    if not replica_path:
        return info

    moment_counts: dict[str, int] = {}
    people_counts: dict[str, int] = {}
    try:
        try:
            rconn = sqlite3.connect(f"file:{replica_path}?mode=ro", uri=True, timeout=3)
        except sqlite3.OperationalError:
            rconn = sqlite3.connect(f"file:{replica_path}?mode=ro&immutable=1", uri=True, timeout=3)
        try:
            rcur = rconn.cursor()
            chunk_size = 450
            for i in range(0, len(asset_ids), chunk_size):
                chunk = asset_ids[i:i + chunk_size]
                ph = ",".join("?" for _ in chunk)
                rcur.execute(
                    f"""
                    SELECT m.ZTITLE, m.ZSUBTITLE, COUNT(*)
                    FROM ZASSET a
                    JOIN ZMOMENT m ON a.ZMOMENT = m.Z_PK
                    WHERE a.ZUUID IN ({ph})
                    GROUP BY m.ZTITLE, m.ZSUBTITLE
                    """,
                    chunk,
                )
                for title, subtitle, cnt in rcur.fetchall():
                    parts = [p.replace("\xa0", " ").strip() for p in (title, subtitle) if p and p.replace("\xa0", " ").strip()]
                    if parts:
                        label = " - ".join(parts)
                        moment_counts[label] = moment_counts.get(label, 0) + int(cnt or 1)

                rcur.execute(
                    f"""
                    SELECT
                        COALESCE(NULLIF(TRIM(p.ZFULLNAME), ''), NULLIF(TRIM(p.ZDISPLAYNAME), '')) AS pname,
                        COUNT(DISTINCT a.ZUUID) AS hits
                    FROM ZASSET a
                    JOIN ZDETECTEDFACE df ON df.ZASSETFORFACE = a.Z_PK
                    JOIN ZPERSON p ON COALESCE(df.ZPERSONFORFACE, df.ZPERSONFORTORSO, df.ZPERSONFORTEMPORALDETECTEDFACES) = p.Z_PK
                    WHERE a.ZUUID IN ({ph})
                      AND COALESCE(df.ZHIDDEN, 0) = 0
                      AND COALESCE(df.ZISINTRASH, 0) = 0
                    GROUP BY pname
                    HAVING pname IS NOT NULL AND pname != ''
                    """,
                    chunk,
                )
                for pname, hits in rcur.fetchall():
                    clean_name = re.sub(r"\s+", " ", (pname or "").strip())
                    if clean_name:
                        people_counts[clean_name] = people_counts.get(clean_name, 0) + int(hits or 1)
        finally:
            rconn.close()
    except Exception:
        pass

    info["moments"] = [
        {"label": k, "count": v}
        for k, v in sorted(moment_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    raw_people = [
        {"name": k, "count": v}
        for k, v in sorted(people_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    first_names: dict[str, int] = {}
    for p in raw_people:
        fn = p["name"].split()[0]
        first_names[fn.lower()] = first_names.get(fn.lower(), 0) + 1
    for p in raw_people:
        fn = p["name"].split()[0]
        p["short_name"] = fn if first_names.get(fn.lower(), 0) == 1 else p["name"]
    info["people"] = raw_people
    return info


def _compute_people_rank_score(score_normalized: float, fm: Optional[dict]) -> float:
    """Boost AI score using human face recognition metrics (named people, face count, quality, smiles)."""
    base = float(score_normalized or 0.0)
    if not fm:
        return round(base, 4)
    face_cnt = max(int(fm.get("face_count", 0) or 0), int(fm.get("named_face_count", 0) or 0))
    named_cnt = int(fm.get("named_face_count", 0) or 0)
    if face_cnt <= 0 and named_cnt <= 0:
        return round(base, 4)
    avg_qual = float(fm.get("avg_face_quality", 0.0) or 0.0)
    smile_cnt = int(fm.get("smiling_face_count", 0) or 0)
    closed_cnt = int(fm.get("closed_eyes_count", 0) or 0)
    named_bonus = 0.12 * min(1.0, math.log1p(named_cnt) / math.log1p(4))
    face_bonus = 0.08 * min(1.0, math.log1p(face_cnt) / math.log1p(6))
    qual_bonus = 0.05 * max(0.0, min(1.0, avg_qual))
    smile_bonus = 0.03 * (smile_cnt / max(1, face_cnt))
    closed_penalty = 0.04 * (closed_cnt / max(1, face_cnt))
    return round(base + named_bonus + face_bonus + qual_bonus + smile_bonus - closed_penalty, 4)


def _load_per_asset_face_metrics(cur: sqlite3.Cursor, asset_ids: list[str]) -> dict[str, dict]:
    """Load per-asset human face recognition metrics by merging media_organizer.db and unlocked Photos.sqlite replica."""
    clean_ids = list(dict.fromkeys([str(a).strip() for a in (asset_ids or []) if a and str(a).strip()]))
    if not clean_ids:
        return {}

    buckets: dict[str, dict] = {}

    def _get_bucket(aid: str) -> dict:
        b = buckets.get(aid)
        if b is None:
            b = {
                "raw_face_count": 0,
                "named_set": set(),
                "qual_sum": 0.0,
                "qual_n": 0,
                "smiling_face_count": 0,
                "closed_eyes_count": 0,
            }
            buckets[aid] = b
        return b

    # 0) Local InsightFace table (asset_faces in media_organizer.db — fast indexed lookup)
    local_scanned_counts: dict[str, int] = {}
    for chunk in _iter_id_chunks(clean_ids, 450):
        ph = ",".join("?" for _ in chunk)
        try:
            for aid, fc in cur.execute(
                f"SELECT asset_id, COALESCE(face_count, 0) FROM asset_face_scan_status WHERE asset_id IN ({ph}) AND status = 'ok'",
                chunk,
            ).fetchall():
                if aid:
                    aid_s = str(aid).strip()
                    local_scanned_counts[aid_s] = int(fc or 0)
                    b = _get_bucket(aid_s)
                    if int(fc or 0) > b["raw_face_count"]:
                        b["raw_face_count"] = int(fc or 0)
        except sqlite3.OperationalError:
            break
        try:
            for aid, pname, fqual in cur.execute(
                f"SELECT asset_id, COALESCE(person_name, ''), COALESCE(face_quality, 0.0) FROM asset_faces WHERE asset_id IN ({ph})",
                chunk,
            ).fetchall():
                if not aid:
                    continue
                b = _get_bucket(str(aid).strip())
                if pname:
                    nm = re.sub(r"\s+", " ", str(pname).strip())
                    if nm:
                        b["named_set"].add(nm)
                try:
                    qv = float(fqual or 0.0)
                except (TypeError, ValueError):
                    qv = 0.0
                if qv > 0.0:
                    b["qual_sum"] += qv
                    b["qual_n"] += 1
        except sqlite3.OperationalError:
            break

    # 1) media_organizer.db: assets.recognized_people and asset_people
    for chunk in _iter_id_chunks(clean_ids, 450):
        ph = ",".join("?" for _ in chunk)
        try:
            for aid, rec_ppl in cur.execute(
                f"SELECT asset_id, COALESCE(recognized_people, '') FROM assets WHERE asset_id IN ({ph})",
                chunk,
            ).fetchall():
                if not aid or not rec_ppl:
                    continue
                b = _get_bucket(str(aid).strip())
                for part in str(rec_ppl).split(","):
                    nm = re.sub(r"\s+", " ", part.strip())
                    if nm:
                        b["named_set"].add(nm)
        except sqlite3.OperationalError:
            pass
        try:
            for aid, pname in cur.execute(
                f"SELECT asset_id, COALESCE(person_name, '') FROM asset_people WHERE asset_id IN ({ph})",
                chunk,
            ).fetchall():
                if not aid or not pname:
                    continue
                nm = re.sub(r"\s+", " ", str(pname).strip())
                if nm:
                    _get_bucket(str(aid).strip())["named_set"].add(nm)
        except sqlite3.OperationalError:
            pass

    # 2) All-Media LIVE Photos.sqlite (falling back to legacy replica): ZDETECTEDFACE + ZPERSON (human only)
    replica_candidates = [
        Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary/database/Photos.sqlite"),
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
    ]
    replica_path = None
    for p in replica_candidates:
        try:
            if p.exists():
                replica_path = p
                break
        except OSError:
            continue
    if replica_path:
        try:
            try:
                rconn = sqlite3.connect(f"file:{replica_path}?mode=ro", uri=True, timeout=3)
            except sqlite3.OperationalError:
                rconn = sqlite3.connect(f"file:{replica_path}?mode=ro&immutable=1", uri=True, timeout=3)
            try:
                rcur = rconn.cursor()
                df_cols = {r[1] for r in rcur.execute("PRAGMA table_info(ZDETECTEDFACE)").fetchall()}
                p_cols = {r[1] for r in rcur.execute("PRAGMA table_info(ZPERSON)").fetchall()}
                if df_cols and "ZASSETFORFACE" in df_cols:
                    person_ref_cols = [
                        c for c in ("ZPERSONFORFACE", "ZPERSONFORTORSO", "ZPERSONFORTEMPORALDETECTEDFACES") if c in df_cols
                    ]
                    if person_ref_cols and p_cols:
                        p_ref_expr = (
                            f"COALESCE({', '.join(f'df.{c}' for c in person_ref_cols)})"
                            if len(person_ref_cols) > 1
                            else f"df.{person_ref_cols[0]}"
                        )
                        p_join = f"LEFT JOIN ZPERSON p ON {p_ref_expr} = p.Z_PK"
                        name_parts = [c for c in ("ZFULLNAME", "ZDISPLAYNAME") if c in p_cols]
                        raw_name_expr = (
                            f"COALESCE({', '.join(f'NULLIF(TRIM(p.{c}), \'\')' for c in name_parts)})"
                            if name_parts
                            else "NULL"
                        )
                        p_name_expr = (
                            f"CASE WHEN COALESCE(p.ZDETECTIONTYPE, 1) = 1 THEN {raw_name_expr} ELSE NULL END"
                            if "ZDETECTIONTYPE" in p_cols
                            else raw_name_expr
                        )
                    else:
                        p_join = ""
                        p_name_expr = "NULL"

                    qual_expr = "df.ZQUALITY" if "ZQUALITY" in df_cols else "0.0"
                    smile_expr = "COALESCE(df.ZHASMILE, 0)" if "ZHASMILE" in df_cols else "0"
                    eye_parts = [c for c in ("ZISLEFTEYECLOSED", "ZISRIGHTEYECLOSED") if c in df_cols]
                    closed_expr = (
                        f"CASE WHEN {' OR '.join(f'COALESCE(df.{c}, 0) = 1' for c in eye_parts)} THEN 1 ELSE 0 END"
                        if eye_parts
                        else "0"
                    )
                    df_where_extra = " AND COALESCE(df.ZDETECTIONTYPE, 1) = 1" if "ZDETECTIONTYPE" in df_cols else ""
                    if "ZHIDDEN" in df_cols:
                        df_where_extra += " AND COALESCE(df.ZHIDDEN, 0) = 0"
                    if "ZISINTRASH" in df_cols:
                        df_where_extra += " AND COALESCE(df.ZISINTRASH, 0) = 0"

                    for chunk in _iter_id_chunks(clean_ids, 450):
                        ph = ",".join("?" for _ in chunk)
                        sql = f"""
                            SELECT a.ZUUID, {p_name_expr} AS pname, {qual_expr} AS zqual,
                                   {smile_expr} AS has_smile, {closed_expr} AS eyes_closed
                            FROM ZASSET a
                            JOIN ZDETECTEDFACE df ON df.ZASSETFORFACE = a.Z_PK
                            {p_join}
                            WHERE a.ZUUID IN ({ph}){df_where_extra}
                        """
                        apple_face_counts: dict[str, int] = {}
                        for z_uuid, pname, zqual, has_smile, eyes_closed in rcur.execute(sql, chunk).fetchall():
                            if not z_uuid:
                                continue
                            aid_k = str(z_uuid).strip()
                            b = _get_bucket(aid_k)
                            apple_face_counts[aid_k] = apple_face_counts.get(aid_k, 0) + 1
                            if pname:
                                clean_nm = re.sub(r"\s+", " ", str(pname).strip())
                                if clean_nm:
                                    b["named_set"].add(clean_nm)
                            if aid_k not in local_scanned_counts:
                                try:
                                    q_val = float(zqual or 0.0)
                                except (TypeError, ValueError):
                                    q_val = 0.0
                                if q_val > 0.0:
                                    b["qual_sum"] += q_val
                                    b["qual_n"] += 1
                            if int(has_smile or 0) == 1:
                                b["smiling_face_count"] += 1
                            if int(eyes_closed or 0) == 1:
                                b["closed_eyes_count"] += 1
                        for aid_k, a_fc in apple_face_counts.items():
                            b = _get_bucket(aid_k)
                            if aid_k in local_scanned_counts:
                                b["raw_face_count"] = max(local_scanned_counts[aid_k], a_fc)
                            else:
                                b["raw_face_count"] += a_fc
            finally:
                rconn.close()
        except Exception:
            pass

    out: dict[str, dict] = {}
    for aid, b in buckets.items():
        names_sorted = sorted(b["named_set"], key=lambda s: s.lower())
        raw_fc = int(b["raw_face_count"] or 0)
        qn = int(b["qual_n"] or 0)
        out[aid] = {
            "face_count": max(raw_fc, len(names_sorted)),
            "named_face_count": len(names_sorted),
            "recognized_people": names_sorted,
            "avg_face_quality": round(b["qual_sum"] / qn, 4) if qn > 0 else 0.0,
            "smiling_face_count": int(b["smiling_face_count"] or 0),
            "closed_eyes_count": int(b["closed_eyes_count"] or 0),
        }
    return out


_ACTIVITY_RULES: list[tuple[tuple[str, ...], str, str]] = [
    (("camelback", "blue mountain", "pico", "hunter", "killington", "stowe", "okemo", "ski", "snowboard", "snow"), "Skiing", "Skiing & Snow"),
    (("fishing", "manasquan outlet", "inlet", "charter boat"), "Ocean Fishing", "Fishing"),
    (("manasquan", "spring lake", "point pleasant", "asbury", "boardwalk", "jenkinson", "beach", "shore", "primorsko", "sozopol", "chanioti", "ocean grove"), "Beach & Coast", "Beach & Coast"),
    (("soccer", "futbol"), "Soccer", "Sports"),
    (("basketball",), "Basketball", "Sports"),
    (("karting", "go-kart"), "Go-Karting", "Activities"),
    (("waterfall", "rila", "lakes", "vitosha", "trigrad", "meteora", "trail", "hike", "hiking", "niagara"), "Hiking & Sightseeing", "Travel & Outdoors"),
    (("six flags",), "Amusement Park", "Trips & Parks"),
    (("lion king", "broadway", "concert", "show", "theater"), "Show & Outing", "Events & Shows"),
    (("bday", "birthday",), "Birthday Celebration", "Family & Celebrations"),
    (("shower",), "Baby Shower", "Family & Celebrations"),
    (("new year", "newyear", "christmas", "thanksgiving"), "Holiday Celebration", "Family & Celebrations"),
    (("nyc", "manhattan", "thessaloniki"), "City Exploration", "Travel & Outdoors"),
]


def _compose_moment_name_from_tags(tags: list[dict], fallback_name: str = "") -> str:
    """Compose canonical Moment folder name from structured tags (matching UI composeMomentNameFromTags)."""
    def _picked(cat: str) -> list[str]:
        return [
            str(t.get("tag_value") or "").strip()
            for t in (tags or [])
            if (t.get("category") or "").strip().lower() == cat and bool(t.get("include_in_name", True))
            and str(t.get("tag_value") or "").strip()
        ]

    feat = " & ".join(_picked("featured"))
    fam = " & ".join(_picked("family_member"))
    act = " & ".join(_picked("activity"))
    loc_parts = [re.sub(r"\s+", " ", v.replace(",", " ")).strip() for v in _picked("location")]
    loc = " ".join(p for p in loc_parts if p)
    ppl = ", ".join(_picked("people"))
    when = " / ".join(_picked("when"))

    parts: list[str] = []
    if act:
        parts.append(act)
    if loc:
        if not act or re.search(r"\s+(?:to|at)$", act, re.IGNORECASE):
            parts.append(loc)
        else:
            prep = "to" if re.search(r"\btrips?\b", act, re.IGNORECASE) else "at"
            parts.append(f"{prep} {loc}")
    if ppl:
        parts.append(f"with {ppl}")
    body = " ".join(parts).strip()
    head = f"{fam} — {body}" if (fam and body) else (fam or body)
    base_name = when if not head else (f"{head} - {when}" if when else head)
    if feat:
        return f"{feat} — {base_name}" if base_name else feat
    return base_name or fallback_name


def _build_moment_name_suggestion(
    moment_name: str,
    assets_out: list[dict],
    qual_dates: list[datetime],
    photos_meta: dict,
) -> dict:
    """Synthesize a structured [Activity] [Location] [People] [When] suggestion and subfolder hint."""
    # Strip YYYY-MM-DD / YYYY-MM / YYYY prefix from legacy album or cluster name
    suffix = re.sub(r"^\d{4}(?:[-/\s]+(?:[A-Za-z]+|\d{2})(?:[-/\s]+\d{2})?)?\s*(?:[-–]\s*)?", "", moment_name).strip()
    if suffix.endswith(")") and "(" not in suffix:
        suffix = suffix[:-1].strip()
    if re.match(r"^uncategorized\b", suffix, re.IGNORECASE) or re.match(r"^\(\d{4}-\d{2}\)$", suffix):
        suffix = ""

    anchor_dt = qual_dates[len(qual_dates) // 2] if qual_dates else (_parse_utc_dt(assets_out[0]["date_created_utc"]) if assets_out else None)
    when_str = ""
    season_name = ""
    if anchor_dt:
        m = anchor_dt.month
        season_name = "Winter" if m in (12, 1, 2) else ("Spring" if m in (3, 4, 5) else ("Summer" if m in (6, 7, 8) else "Fall"))
        when_str = f"{season_name} {anchor_dt.year}"
    elif assets_out and assets_out[0].get("month"):
        when_str = str(assets_out[0]["month"])

    # Determine Activity cue from moment title & location keywords
    effective_name_for_search = "" if re.search(r"\buncategorized\b", moment_name, re.IGNORECASE) else moment_name
    search_blob = " ".join(
        [effective_name_for_search, suffix] + [str(pm.get("label") or "") for pm in (photos_meta.get("moments") or [])[:3]]
    ).lower()
    activity = ""
    for keywords, act_label, _sf_label in _ACTIVITY_RULES:
        if any(kw in search_blob for kw in keywords):
            activity = act_label
            break

    # Optional Family Member cues (computed before People so family names are not double-tagged in both)
    family_pool = ["Niki", "Milena", "Roberto", "Eva", "Benny"]
    family_map = {
        "niki": "Niki",
        "nickolay": "Niki",
        "nickolay c.": "Niki",
        "milena": "Milena",
        "roberto": "Roberto",
        "eva": "Eva",
        "benny": "Benny",
    }
    people_objs = photos_meta.get("people") or []
    detected_family: list[str] = []
    seen_fam: set[str] = set()
    for src_val in [
        *(p.get("short_name", "") for p in people_objs),
        *(p.get("name", "") for p in people_objs),
        *(a.get("primary_owner", "") for a in assets_out),
    ]:
        tok = (src_val or "").strip().lower()
        first_tok = tok.split()[0] if tok else ""
        mapped = family_map.get(tok) or family_map.get(first_tok)
        if mapped and mapped.lower() not in seen_fam:
            seen_fam.add(mapped.lower())
            detected_family.append(mapped)
    for k, canonical in family_map.items():
        if k in moment_name.lower() and canonical.lower() not in seen_fam:
            seen_fam.add(canonical.lower())
            detected_family.append(canonical)

    # People: non-family detected faces / companions (avoid duplicating Family Member pills)
    fam_tokens_lc = seen_fam | set(family_map.keys())
    non_family_people_objs = [
        p
        for p in people_objs
        if (p.get("short_name") or "").strip().lower() not in fam_tokens_lc
        and (p.get("name") or "").split()[0].strip().lower() not in fam_tokens_lc
    ]
    people_names = [p["short_name"] for p in non_family_people_objs if p.get("short_name")]
    if not people_names:
        owner_counts: dict[str, int] = {}
        for a in assets_out:
            own = (a.get("primary_owner") or "").strip()
            if own and own != "Shared/Other":
                short_own = own.split()[0]
                if short_own.lower() not in fam_tokens_lc:
                    owner_counts[short_own] = owner_counts.get(short_own, 0) + 1
        people_names = [k for k, _ in sorted(owner_counts.items(), key=lambda kv: -kv[1])]
    people_str = ", ".join(people_names[:3])

    # Location: prefer suffix if it looks like a venue/place rather than purely an event/person description
    zmoment_labels = [pm["label"] for pm in (photos_meta.get("moments") or []) if pm.get("label")]
    non_place_suffix = any(tok in suffix.lower() for tok in ("soccer player", "birthday", "bday", "baby shower", "graduation", "new year", "newyear"))
    location = ""
    if suffix and not non_place_suffix:
        location = suffix
    elif zmoment_labels:
        location = zmoment_labels[0]
    elif suffix:
        location = suffix

    if not activity:
        if assets_out and all(a.get("media_type") == "video" for a in assets_out):
            activity = "Video Clips"
        elif people_names:
            activity = "Family Outing"
        elif location:
            activity = "Day Trip"
        else:
            activity = "Moment"

    location_candidates: list[str] = []
    for cand in [suffix, *zmoment_labels]:
        c = (cand or "").strip()
        if c and c.lower() not in {x.lower() for x in location_candidates}:
            location_candidates.append(c)

    # Compose canonical readable label: [Activity] to/at [Location] with [People] - [When]
    clean_location = re.sub(r"\s+", " ", location.replace(",", " ")).strip() if location else ""
    parts: list[str] = []
    if activity:
        parts.append(activity)
    if clean_location:
        if not activity or re.search(r"\s+(?:to|at)$", activity, re.IGNORECASE):
            parts.append(clean_location)
        else:
            prep = "to" if re.search(r"\btrips?\b", activity, re.IGNORECASE) else "at"
            parts.append(f"{prep} {clean_location}")
    if people_str:
        parts.append(f"with {people_str}")
    head = " ".join(parts).strip() or moment_name
    suggested_name = f"{head} - {when_str}" if when_str else head

    return {
        "activity": activity,
        "location": location,
        "people": people_str,
        "when": when_str,
        "family_members": detected_family,
        "family_member_pool": family_pool,
        "suggested_name": suggested_name,
        "location_candidates": location_candidates[:6],
        "people_candidates": non_family_people_objs[:8],
    }


def _dedup_moment_tags_table(cur: sqlite3.Cursor) -> int:
    """Remove duplicate (moment_name, asset_id, tag_value) rows across categories, preferring family_member over people."""
    rows = cur.execute(
        """
        SELECT id, TRIM(moment_name), COALESCE(asset_id, ''), LOWER(TRIM(category)), TRIM(tag_value), COALESCE(include_in_name, 0)
        FROM moment_tags
        ORDER BY id ASC
        """
    ).fetchall()
    groups: dict[tuple[str, str, bool, str], list[tuple[int, str, int]]] = {}
    for row_id, m_name, aid, cat, _val, inc in rows:
        val_clean = re.sub(r"\s+", " ", _val or "").strip()
        cat_clean = cat or ""
        key = ((m_name or "").lower(), aid or "", cat_clean == "featured", val_clean.lower())
        groups.setdefault(key, []).append((int(row_id), cat_clean, int(inc or 0)))

    delete_ids: list[int] = []
    for _key, items in groups.items():
        if len(items) <= 1:
            continue
        # Prefer family_member > other specific categories > people, then higher id
        def _rank(item: tuple[int, str, int]) -> tuple[int, int]:
            rid, cat, _inc = item
            cat_score = 2 if cat == "family_member" else (0 if cat == "people" else 1)
            return (cat_score, rid)

        winner = max(items, key=_rank)
        for rid, _cat, _inc in items:
            if rid != winner[0]:
                delete_ids.append(rid)

    if delete_ids:
        ph = ",".join("?" for _ in delete_ids)
        cur.execute(f"DELETE FROM moment_tags WHERE id IN ({ph})", delete_ids)
    return len(delete_ids)


_TAG_CAT_DISPLAY = {
    "featured": "Featured",
    "activity": "Activity",
    "location": "Location",
    "people": "People",
    "when": "When",
    "family_member": "Family Member",
}
_TAG_CAT_ORDER = ("featured", "activity", "location", "people", "when", "family_member")


def _build_tag_metadata_struct(
    tag_list: list[dict],
    session_id: Optional[int] = None,
    moment_name: str = "",
) -> dict:
    """Build canonical unified active metadata struct (only current active flags) for asset JSON storage & UI."""
    by_cat: dict[str, list[str]] = {}
    active_flags: list[dict] = []
    seen_vals: set[tuple[bool, str]] = set()
    for t in tag_list or []:
        cat = (t.get("category") or "").strip().lower()
        val = re.sub(r"\s+", " ", (t.get("tag_value") or "").strip())
        if cat not in _TAG_CAT_DISPLAY or not val:
            continue
        k = (cat == "featured", val.lower())
        if k in seen_vals:
            continue
        seen_vals.add(k)
        by_cat.setdefault(cat, []).append(val)
        active_flags.append(
            {
                "category": cat,
                "tag_value": val,
                "include_in_name": bool(t.get("include_in_name", True)),
            }
        )
    metadata: dict[str, object] = {}
    for cat in _TAG_CAT_ORDER:
        vals = by_cat.get(cat, [])
        if vals:
            disp = _TAG_CAT_DISPLAY[cat]
            metadata[disp] = vals[0] if len(vals) == 1 else vals
    return {
        "metadata": metadata,
        "active_tags": active_flags,
        "moment_name": moment_name,
        "session_id": session_id,
    }


def _format_metadata_summary_str(tag_list: list[dict]) -> str:
    """Format unified active metadata as {Activity: Skiing, Location: CamelBack, When: Winter 2020}."""
    struct = _build_tag_metadata_struct(tag_list)
    meta = struct.get("metadata") or {}
    parts: list[str] = []
    for k, v in meta.items():
        if isinstance(v, list):
            parts.append(f"{k}: [{', '.join(str(x) for x in v)}]")
        else:
            parts.append(f"{k}: {v}")
    return "{" + ", ".join(parts) + "}"


def _sync_asset_metadata_json(
    cur: sqlite3.Cursor,
    asset_id: str,
    moment_name: str,
    active_tags: list[dict],
    session_id: Optional[int],
) -> None:
    """Persist only current active tag flags into assets.tags_metadata_json for one asset."""
    if not asset_id:
        return
    payload = _build_tag_metadata_struct(active_tags, session_id=session_id, moment_name=moment_name)
    cur.execute(
        """
        UPDATE assets
        SET tags_metadata_json = ?, updated_at_utc = datetime('now')
        WHERE asset_id = ?
        """,
        (json.dumps(payload), asset_id),
    )


def _parse_tags_from_raw_json(raw_json: Optional[str]) -> list[dict]:
    """Parse active_tags list stored inside assets.tags_metadata_json string."""
    if not raw_json:
        return []
    try:
        parsed = json.loads(raw_json)
        raw_tags = parsed.get("active_tags") or []
        out: list[dict] = []
        for t in raw_tags:
            if not isinstance(t, dict):
                continue
            cat = (t.get("category") or "").strip().lower()
            val = re.sub(r"\s+", " ", (t.get("tag_value") or "").strip())
            if cat in _TAG_CAT_DISPLAY and val:
                out.append(
                    {
                        "category": cat,
                        "tag_value": val,
                        "include_in_name": bool(t.get("include_in_name", True)),
                    }
                )
        return out
    except Exception:
        return []


def _sync_moment_folder_metadata_json(
    cur: sqlite3.Cursor,
    moment_name: str,
    session_id: Optional[int],
    asset_ids_hint: Optional[list[str]] = None,
    extra_union_tags: Optional[list[dict]] = None,
    paradigm: str = "new_paradigm_v1",
) -> list[dict]:
    """Compute union of asset tags and persist Moment-level metadata + tagging_paradigm confirmation onto moments & media_organizer_albums."""
    m_name = (moment_name or "").strip()
    if not m_name:
        return []

    collected: list[dict] = []
    # 1. Active per-asset rows in moment_tags for this Moment
    cur.execute(
        """
        SELECT category, tag_value, include_in_name
        FROM moment_tags
        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
          AND asset_id != ''
        ORDER BY id ASC
        """,
        (m_name,),
    )
    for cat, val, inc in cur.fetchall():
        clean_v = re.sub(r"\s+", " ", (val or "").strip())
        clean_c = (cat or "").strip().lower()
        if clean_c in _TAG_CAT_DISPLAY and clean_v:
            collected.append({"category": clean_c, "tag_value": clean_v, "include_in_name": bool(inc)})

    # 2. Active tags inside assets.tags_metadata_json for assets in this Moment
    hint_ids = [s.strip() for s in (asset_ids_hint or []) if s and s.strip()]
    if hint_ids:
        for chunk_h in _iter_id_chunks(hint_ids, 500):
            ph = ",".join("?" for _ in chunk_h)
            for (raw_json,) in cur.execute(
                f"""
                SELECT tags_metadata_json FROM assets
                WHERE TRIM(COALESCE(tags_metadata_json, '')) != ''
                  AND (TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?)) OR asset_id IN ({ph}))
                """,
                [m_name, *chunk_h],
            ).fetchall():
                if raw_json:
                    collected.extend(_parse_tags_from_raw_json(raw_json))
    else:
        for (raw_json,) in cur.execute(
            """
            SELECT tags_metadata_json FROM assets
            WHERE TRIM(COALESCE(tags_metadata_json, '')) != ''
              AND TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))
            """,
            (m_name,),
        ).fetchall():
            if raw_json:
                collected.extend(_parse_tags_from_raw_json(raw_json))

    # 3. Any additional incoming tags passed for this confirmation
    for t in extra_union_tags or []:
        clean_v = re.sub(r"\s+", " ", (t.get("tag_value") or "").strip())
        clean_c = (t.get("category") or "").strip().lower()
        if clean_c in _TAG_CAT_DISPLAY and clean_v:
            collected.append(
                {
                    "category": clean_c,
                    "tag_value": clean_v,
                    "include_in_name": bool(t.get("include_in_name", True)),
                }
            )

    # Fallback: include existing Moment-level moment_tags rows if no asset rows exist yet
    if not collected:
        cur.execute(
            """
            SELECT category, tag_value, include_in_name
            FROM moment_tags
            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
              AND asset_id = ''
            ORDER BY id ASC
            """,
            (m_name,),
        )
        for cat, val, inc in cur.fetchall():
            clean_v = re.sub(r"\s+", " ", (val or "").strip())
            clean_c = (cat or "").strip().lower()
            if clean_c in _TAG_CAT_DISPLAY and clean_v:
                collected.append({"category": clean_c, "tag_value": clean_v, "include_in_name": bool(inc)})

    from backend.routers.media_modules.moment_tags import _normalize_unique_moment_tags
    union_tags = _normalize_unique_moment_tags(collected)
    if not union_tags:
        return []

    # Refresh Moment-level summary rows (asset_id = '') cleanly with the exact asset union
    _execute_with_retry(
        cur,
        "DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) AND asset_id = ''",
        (m_name,),
    )
    for t in union_tags:
        _execute_with_retry(
            cur,
            """
            INSERT OR IGNORE INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
            VALUES (?, '', ?, ?, ?, ?, datetime('now'))
            """,
            (
                m_name,
                t["category"],
                t["tag_value"],
                1 if t["include_in_name"] else 0,
                session_id,
            ),
        )

    payload = _build_tag_metadata_struct(union_tags, session_id=session_id, moment_name=m_name)
    payload["scope"] = "moment"
    payload["tagging_paradigm"] = paradigm
    payload["asset_tag_union_count"] = len(union_tags)
    payload_json = json.dumps(payload)

    _execute_with_retry(
        cur,
        """
        UPDATE moments
        SET tags_metadata_json = ?,
            tagging_paradigm = ?,
            tagged_at_utc = datetime('now')
        WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?))
        """,
        (payload_json, paradigm, m_name),
    )
    _execute_with_retry(
        cur,
        """
        UPDATE media_organizer_albums
        SET tags_metadata_json = ?,
            tagging_paradigm = ?,
            tagged_at_utc = datetime('now')
        WHERE is_folder = 0
          AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
          AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'memories', 'curated', 'published', 'tobecurated', 'generic moments')
        """,
        (payload_json, paradigm, m_name),
    )
    return union_tags


def _load_moment_tagging_status_map(cur: sqlite3.Cursor) -> tuple[dict[str, dict], set[str]]:
    """Load per-Moment DB tagging & paradigm confirmation status plus tagged asset IDs."""
    status_by_lc: dict[str, dict] = {}
    tagged_aids: set[str] = set()
    existing_tables = {
        r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }

    def _entry(m_lc: str) -> dict:
        return status_by_lc.setdefault(
            m_lc,
            {
                "is_tagged": True,
                "paradigm_confirmed": False,
                "tags": [],
                "tag_summary": "",
            },
        )

    if "moment_tags" in existing_tables:
        seen_vals: dict[str, set[str]] = {}
        for m_lc, aid, cat, val, inc in cur.execute(
            """
            SELECT
                TRIM(LOWER(moment_name)),
                COALESCE(asset_id, ''),
                LOWER(TRIM(COALESCE(category, ''))),
                TRIM(COALESCE(tag_value, '')),
                COALESCE(include_in_name, 1)
            FROM moment_tags
            WHERE TRIM(COALESCE(moment_name, '')) != ''
            ORDER BY id ASC
            """
        ).fetchall():
            if m_lc:
                ent = _entry(m_lc)
                v_lc = val.lower()
                if val and cat in _TAG_CAT_DISPLAY and v_lc not in seen_vals.setdefault(m_lc, set()):
                    seen_vals[m_lc].add(v_lc)
                    ent["tags"].append({"category": cat, "tag_value": val, "include_in_name": bool(inc)})
            if aid:
                tagged_aids.add(aid)

    if "moment_tag_sessions" in existing_tables:
        for (m_lc,) in cur.execute(
            "SELECT DISTINCT TRIM(LOWER(moment_name)) FROM moment_tag_sessions WHERE TRIM(COALESCE(moment_name, '')) != ''"
        ).fetchall():
            if m_lc:
                _entry(m_lc)

    for tbl in ("moments", "media_organizer_albums"):
        if tbl in existing_tables:
            t_cols = {r[1] for r in cur.execute(f"PRAGMA table_info({tbl})").fetchall()}
            if "tagging_paradigm" in t_cols:
                for m_lc, par, raw_json in cur.execute(
                    f"""
                    SELECT DISTINCT
                        TRIM(LOWER(album_name)),
                        TRIM(COALESCE(tagging_paradigm, '')),
                        COALESCE(tags_metadata_json, '')
                    FROM {tbl}
                    WHERE TRIM(COALESCE(tagging_paradigm, '')) != ''
                       OR TRIM(COALESCE(tags_metadata_json, '')) != ''
                    """
                ).fetchall():
                    if m_lc:
                        ent = _entry(m_lc)
                        if par:
                            ent["paradigm_confirmed"] = True
                        if raw_json and not ent["tags"]:
                            try:
                                parsed = json.loads(raw_json)
                                for t in parsed.get("active_tags") or []:
                                    c = (t.get("category") or "").strip().lower()
                                    v = (t.get("tag_value") or "").strip()
                                    if c in _TAG_CAT_DISPLAY and v:
                                        ent["tags"].append(
                                            {"category": c, "tag_value": v, "include_in_name": bool(t.get("include_in_name", True))}
                                        )
                            except Exception:
                                pass

    a_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
    if "tags_metadata_json" in a_cols:
        for (aid,) in cur.execute(
            "SELECT asset_id FROM assets WHERE TRIM(COALESCE(tags_metadata_json, '')) != ''"
        ).fetchall():
            if aid:
                tagged_aids.add(aid)

    for ent in status_by_lc.values():
        if ent["tags"]:
            ent["tag_summary"] = _format_metadata_summary_str(ent["tags"])
    return status_by_lc, tagged_aids


def _read_asset_metadata_tags(cur: sqlite3.Cursor, asset_id: str) -> list[dict]:
    """Read active_tags list stored inside assets.tags_metadata_json for one asset."""
    if not asset_id:
        return []
    row = cur.execute("SELECT tags_metadata_json FROM assets WHERE asset_id = ?", (asset_id,)).fetchone()
    if not row or not row[0]:
        return []
    return _parse_tags_from_raw_json(row[0])


def _load_per_asset_tags_map(cur: sqlite3.Cursor, asset_ids: list[str]) -> dict[str, list[dict]]:
    """Return deduplicated individual DB tags mapped by asset_id (combining moment_tags rows and assets.tags_metadata_json)."""
    clean_ids = [s.strip() for s in asset_ids if s and s.strip()]
    if not clean_ids:
        return {}
    by_aid: dict[str, list[dict]] = {aid: [] for aid in clean_ids}
    seen_by_aid: dict[str, set[tuple[bool, str]]] = {aid: set() for aid in clean_ids}

    for off in range(0, len(clean_ids), 400):
        chunk = clean_ids[off : off + 400]
        ph = ",".join("?" for _ in chunk)
        for aid, cat, val, inc in cur.execute(
            f"""
            SELECT asset_id, category, tag_value, include_in_name
            FROM moment_tags
            WHERE asset_id IN ({ph})
            ORDER BY id ASC
            """,
            chunk,
        ).fetchall():
            c_norm = (cat or "").strip().lower()
            v_norm = re.sub(r"\s+", " ", (val or "").strip())
            if not aid or c_norm not in _TAG_CAT_DISPLAY or not v_norm:
                continue
            v_key = (c_norm == "featured", v_norm.lower())
            if v_key not in seen_by_aid[aid]:
                seen_by_aid[aid].add(v_key)
                by_aid[aid].append({"category": c_norm, "tag_value": v_norm, "include_in_name": bool(inc)})

        for aid, raw_json in cur.execute(
            f"SELECT asset_id, tags_metadata_json FROM assets WHERE asset_id IN ({ph}) AND tags_metadata_json IS NOT NULL",
            chunk,
        ).fetchall():
            if not aid or not raw_json:
                continue
            try:
                parsed = json.loads(raw_json)
                for t in parsed.get("active_tags") or []:
                    if not isinstance(t, dict):
                        continue
                    c_norm = (t.get("category") or "").strip().lower()
                    v_norm = re.sub(r"\s+", " ", (t.get("tag_value") or "").strip())
                    if c_norm not in _TAG_CAT_DISPLAY or not v_norm:
                        continue
                    v_key = (c_norm == "featured", v_norm.lower())
                    if v_key not in seen_by_aid[aid]:
                        seen_by_aid[aid].add(v_key)
                        by_aid[aid].append(
                            {
                                "category": c_norm,
                                "tag_value": v_norm,
                                "include_in_name": bool(t.get("include_in_name", True)),
                            }
                        )
            except Exception:
                pass
    return by_aid

