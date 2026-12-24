"""v5 Timeline Stories schema, UTC/narrative helpers, read-only loaders & candidate resolution.

Cycle-free: safe to import standalone without FastAPI or backend.routers.media.
"""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import datetime, timezone
from typing import Any, Optional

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
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS v5_asset_date_overrides (
            asset_id TEXT PRIMARY KEY,
            date_status TEXT NOT NULL DEFAULT 'incorrect_unknown',
            corrected_utc TEXT,
            corrected_precision TEXT DEFAULT 'unknown',
            reason TEXT DEFAULT '',
            marked_at_utc TEXT NOT NULL,
            updated_at_utc TEXT NOT NULL
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_stories_range ON v5_stories(start_utc, end_utc)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_stories_kind ON v5_stories(story_kind, timeline_significance)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_slots_sid ON v5_story_slots(story_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_slots_val ON v5_story_slots(slot_type, slot_value)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_assets_sid ON v5_story_assets(story_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_story_assets_aid ON v5_story_assets(asset_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_v5_date_overrides_status ON v5_asset_date_overrides(date_status)")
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
        ORDER BY COALESCE(start_utc, anchor_utc) ASC, story_id ASC
        """
    ).fetchall()

    undated_ids = [int(r[0]) for r in rows if not (r[4] or r[6])]
    undated_ym_map: dict[int, tuple[str, str]] = {}
    if undated_ids and _table_exists(conn, "v5_story_assets") and _table_exists(conn, "assets"):
        try:
            asset_cols = {str(c[1]) for c in conn.execute("PRAGMA table_info(assets)").fetchall()}
            has_month = "month" in asset_cols
            has_dt = "date_created_utc" in asset_cols
            if has_month and has_dt:
                ym_expr = "COALESCE(NULLIF(TRIM(a.month), ''), SUBSTR(a.date_created_utc, 1, 7))"
            elif has_month:
                ym_expr = "NULLIF(TRIM(a.month), '')"
            elif has_dt:
                ym_expr = "SUBSTR(a.date_created_utc, 1, 7)"
            else:
                ym_expr = ""
            if ym_expr:
                rem_clause = "AND COALESCE(a.removed_from_source, 0) = 0" if "removed_from_source" in asset_cols else ""
                ph = ",".join("?" for _ in undated_ids)
                for sid_u, min_ym, max_ym in conn.execute(
                    f"""
                    SELECT sa.story_id, MIN(ym), MAX(ym)
                    FROM (
                        SELECT sa.story_id, {ym_expr} AS ym
                        FROM v5_story_assets sa
                        JOIN assets a ON a.asset_id = sa.asset_id
                        WHERE sa.story_id IN ({ph})
                          AND sa.binding_role != 'exclude'
                          {rem_clause}
                    ) sa
                    WHERE ym IS NOT NULL AND LENGTH(ym) = 7 AND SUBSTR(ym, 5, 1) = '-'
                    GROUP BY sa.story_id
                    """,
                    undated_ids,
                ).fetchall():
                    if min_ym:
                        undated_ym_map[int(sid_u)] = (str(min_ym), str(max_ym or min_ym))
        except sqlite3.OperationalError:
            pass

    for sid, title, _kind, _sig, start_u, end_u, anchor_u in rows:
        sid_i = int(sid)
        if start_u or anchor_u:
            s_ym = str(start_u or anchor_u or "")[:7]
            e_ym = str(end_u or start_u or anchor_u or "")[:7]
        elif sid_i in undated_ym_map:
            s_ym, e_ym = undated_ym_map[sid_i]
        else:
            continue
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


def _expand_months(date_min: str, date_max: str, max_steps: int = 240) -> list[str]:
    """Expand inclusive `YYYY-MM-DD` (or `YYYY-MM`) range into sorted `YYYY-MM` keys."""
    months: list[str] = []
    s_ym = (date_min or "")[:7]
    e_ym = (date_max or "")[:7] if len(date_max or "") >= 7 else s_ym
    if len(s_ym) != 7 or s_ym[4] != "-":
        return months
    if len(e_ym) != 7 or e_ym[4] != "-" or e_ym < s_ym:
        e_ym = s_ym
    try:
        sy, sm = int(s_ym[:4]), int(s_ym[5:7])
        ey, em = int(e_ym[:4]), int(e_ym[5:7])
        if 1 <= sm <= 12 and 1 <= em <= 12:
            y, m_num, steps = sy, sm, 0
            while (y < ey or (y == ey and m_num <= em)) and steps < max_steps:
                months.append(f"{y:04d}-{m_num:02d}")
                m_num += 1
                if m_num > 12:
                    m_num = 1
                    y += 1
                steps += 1
    except ValueError:
        pass
    return months


def load_v5_timeline_events(conn: sqlite3.Connection) -> list[dict]:
    """Return temporal v5 Events/Milestones/Umbrellas with cover thumbnail, narrative, child rollup, and spanned months."""
    if not _table_exists(conn, "v5_stories"):
        return []

    rows = conn.execute(
        f"""
        SELECT {_STORY_SELECT_COLS}
        FROM v5_stories
        WHERE story_kind != 'theme'
          AND timeline_significance != 'low'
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
        asset_cols: set[str] = set()
        if _table_exists(conn, "assets"):
            try:
                asset_cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(assets)").fetchall()}
            except sqlite3.OperationalError:
                asset_cols = set()
        ph = ",".join("?" for _ in story_ids)
        if "date_created_utc" in asset_cols:
            rem_expr = "COALESCE(a.removed_from_source, 0)" if "removed_from_source" in asset_cols else "0"
            sa_rows = conn.execute(
                f"""
                SELECT sa.story_id, sa.asset_id, sa.binding_role,
                       COALESCE(a.date_created_utc, ''), {rem_expr}
                FROM v5_story_assets sa
                LEFT JOIN assets a ON a.asset_id = sa.asset_id
                WHERE sa.story_id IN ({ph}) AND sa.binding_role != 'exclude'
                ORDER BY CASE sa.binding_role WHEN 'featured' THEN 0 WHEN 'curated' THEN 1 WHEN 'example' THEN 2 ELSE 3 END, sa.id ASC
                """,
                story_ids,
            ).fetchall()
            for sid, aid, role, dt_u, removed in sa_rows:
                if int(removed or 0) != 0:
                    continue
                st = bound_stats.setdefault(
                    int(sid),
                    {"total": 0, "featured": 0, "cover_asset_id": "", "min_date": "", "max_date": ""},
                )
                st["total"] += 1
                if str(role or "").lower() in ("featured", "example"):
                    st["featured"] += 1
                if not st["cover_asset_id"] and aid:
                    st["cover_asset_id"] = str(aid)
                d10 = str(dt_u or "")[:10]
                if len(d10) == 10 and d10[4] == "-" and d10[7] == "-":
                    if not st["min_date"] or d10 < st["min_date"]:
                        st["min_date"] = d10
                    if not st["max_date"] or d10 > st["max_date"]:
                        st["max_date"] = d10
        else:
            for sid, aid, role in conn.execute(
                f"""
                SELECT story_id, asset_id, binding_role
                FROM v5_story_assets
                WHERE story_id IN ({ph}) AND binding_role != 'exclude'
                ORDER BY CASE binding_role WHEN 'featured' THEN 0 WHEN 'curated' THEN 1 WHEN 'example' THEN 2 ELSE 3 END, id ASC
                """,
                story_ids,
            ).fetchall():
                st = bound_stats.setdefault(
                    int(sid),
                    {"total": 0, "featured": 0, "cover_asset_id": "", "min_date": "", "max_date": ""},
                )
                st["total"] += 1
                if str(role or "").lower() in ("featured", "example"):
                    st["featured"] += 1
                if not st["cover_asset_id"] and aid:
                    st["cover_asset_id"] = str(aid)

    # Pass 1: parse rows & compute direct dates/months
    pass1: list[dict] = []
    for r in rows:
        d = _story_row_to_dict(r)
        sid = d["story_id"]
        parent_s = ref_map.get(d["parent_story_id"]) if d["parent_story_id"] else None
        since_s = ref_map.get(d["since_milestone_id"]) if d["since_milestone_id"] else None
        st = bound_stats.get(
            sid,
            {"total": 0, "featured": 0, "cover_asset_id": "", "min_date": "", "max_date": ""},
        )
        has_explicit_dates = bool(d.get("start_utc") or d.get("anchor_utc"))
        direct_min = str(d.get("start_utc") or d.get("anchor_utc") or "")[:10] if has_explicit_dates else ""
        direct_max = (
            (str(d.get("end_utc") or d.get("start_utc") or d.get("anchor_utc") or "")[:10] or direct_min)
            if has_explicit_dates
            else ""
        )
        direct_months = _expand_months(direct_min, direct_max, max_steps=240) if direct_min else []
        pass1.append(
            {
                "d": d,
                "parent_s": parent_s,
                "since_s": since_s,
                "st": st,
                "has_explicit_dates": has_explicit_dates,
                "direct_min": direct_min,
                "direct_max": direct_max,
                "direct_months": direct_months,
            }
        )

    # Index items and direct child adjacency for recursive descendant resolution
    item_by_sid: dict[int, dict] = {int(it["d"]["story_id"]): it for it in pass1}
    direct_children_by_pid: dict[int, list[int]] = {}
    for item in pass1:
        pid = item["d"]["parent_story_id"]
        if pid:
            direct_children_by_pid.setdefault(int(pid), []).append(int(item["d"]["story_id"]))

    desc_cache: dict[int, dict] = {}

    def _resolve_descendants(sid_cur: int, visiting: set[int]) -> dict:
        if sid_cur in desc_cache:
            return desc_cache[sid_cur]
        direct_ids = sorted(direct_children_by_pid.get(sid_cur, []))
        direct_titles: list[str] = []
        windows_by_sid: dict[int, dict] = {}
        months_set: set[str] = set()
        bound_by_sid: dict[int, int] = {}
        date_min_acc = ""
        date_max_acc = ""
        cover_acc = ""

        next_visiting = visiting | {sid_cur}
        for cid in direct_ids:
            if cid in next_visiting:
                continue
            c_item = item_by_sid.get(cid)
            if not c_item:
                continue
            c_d = c_item["d"]
            c_st = c_item["st"]
            c_title = str(c_d.get("title") or "").strip()
            if c_title and len(direct_titles) < 10:
                direct_titles.append(c_title)
            bound_by_sid[cid] = int(c_st["total"])
            if not cover_acc and c_st["cover_asset_id"]:
                cover_acc = c_st["cover_asset_id"]

            if c_d["story_kind"] == "umbrella":
                sub = _resolve_descendants(cid, next_visiting)
                for w_sid, w_obj in sub["windows_by_sid"].items():
                    windows_by_sid[w_sid] = w_obj
                months_set.update(sub["months_set"])
                for b_sid, b_cnt in sub["bound_by_sid"].items():
                    bound_by_sid[b_sid] = b_cnt
                if sub["date_min"] and (not date_min_acc or sub["date_min"] < date_min_acc):
                    date_min_acc = sub["date_min"]
                if sub["date_max"] and (not date_max_acc or sub["date_max"] > date_max_acc):
                    date_max_acc = sub["date_max"]
                if not cover_acc and sub["cover_asset_id"]:
                    cover_acc = sub["cover_asset_id"]
            else:
                c_min = c_item["direct_min"] or c_st["min_date"]
                c_max = c_item["direct_max"] or c_st["max_date"] or c_min
                c_months = c_item["direct_months"] or (_expand_months(c_min, c_max, max_steps=240) if c_min else [])
                months_set.update(c_months)
                if c_min:
                    windows_by_sid[cid] = {
                        "story_id": cid,
                        "title": c_title or f"Story #{cid}",
                        "date_min": c_min,
                        "date_max": c_max or c_min,
                    }
                    if not date_min_acc or c_min < date_min_acc:
                        date_min_acc = c_min
                    if not date_max_acc or (c_max or c_min) > date_max_acc:
                        date_max_acc = c_max or c_min
                # Also fold nested child events under a parent event
                if cid in direct_children_by_pid:
                    sub = _resolve_descendants(cid, next_visiting)
                    for b_sid, b_cnt in sub["bound_by_sid"].items():
                        bound_by_sid[b_sid] = b_cnt
                    if not cover_acc and sub["cover_asset_id"]:
                        cover_acc = sub["cover_asset_id"]

        res = {
            "direct_child_ids": direct_ids,
            "direct_titles": direct_titles,
            "windows_by_sid": windows_by_sid,
            "months_set": months_set,
            "bound_by_sid": bound_by_sid,
            "date_min": date_min_acc,
            "date_max": date_max_acc,
            "cover_asset_id": cover_acc,
        }
        desc_cache[sid_cur] = res
        return res

    # Pass 2: finalize entries — Umbrellas keep discrete descendant months only; Parent Events keep continuous span
    out: list[dict] = []
    for item in pass1:
        d = item["d"]
        sid = d["story_id"]
        parent_s = item["parent_s"]
        since_s = item["since_s"]
        st = item["st"]
        has_explicit_dates = item["has_explicit_dates"]
        desc_info = _resolve_descendants(int(sid), set())

        if d["story_kind"] == "umbrella":
            if desc_info["date_min"]:
                date_min = desc_info["date_min"]
                date_max = desc_info["date_max"] or date_min
                months_set = set(desc_info["months_set"])
                if st["min_date"]:
                    months_set.update(_expand_months(st["min_date"], st["max_date"] or st["min_date"], max_steps=240))
                months = sorted(months_set)
            elif has_explicit_dates:
                date_min = item["direct_min"]
                date_max = item["direct_max"] or date_min
                months = _expand_months(date_min, date_max, max_steps=240)
            else:
                date_min = st["min_date"]
                date_max = st["max_date"] or date_min
                months = _expand_months(date_min, date_max, max_steps=240) if date_min else []
        else:
            if has_explicit_dates:
                date_min = item["direct_min"]
                date_max = item["direct_max"] or date_min
            elif desc_info["date_min"]:
                date_min = desc_info["date_min"]
                date_max = desc_info["date_max"] or date_min
            else:
                date_min = st["min_date"]
                date_max = st["max_date"] or date_min
            months = _expand_months(date_min, date_max, max_steps=240) if date_min else []

        if not date_min:
            continue

        cover_asset_id = st["cover_asset_id"] or desc_info["cover_asset_id"]
        child_story_ids = desc_info["direct_child_ids"]
        child_titles = desc_info["direct_titles"]
        child_months = sorted(desc_info["months_set"])
        child_bound_assets_count = sum(desc_info["bound_by_sid"].values())
        included_windows = sorted(
            desc_info["windows_by_sid"].values(),
            key=lambda w: (w["date_min"] or "9999", w["story_id"]),
        )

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
                "cover_asset_id": cover_asset_id,
                "device_filter": d["device_filter"],
                "rendered_story": plain,
                "child_story_ids": child_story_ids,
                "child_count": len(child_story_ids),
                "child_titles": child_titles,
                "child_months": child_months,
                "child_bound_assets_count": child_bound_assets_count,
                "included_event_count": len(included_windows),
                "included_windows": included_windows[:24],
                "has_explicit_dates": has_explicit_dates,
            }
        )

    out.sort(key=lambda x: (x["date_min"] or "9999", x["story_id"]))
    return out


_VIDEO_EXTS = (".mov", ".mp4", ".m4v", ".avi", ".mkv", ".3gp")


def _media_type_for_filename(fn: str) -> str:
    low = (fn or "").lower()
    return "video" if low.endswith(_VIDEO_EXTS) else "photo"


def find_duplicate_v5_story(
    conn: sqlite3.Connection,
    title: str,
    story_kind: str,
    start_utc: Optional[str] = None,
    end_utc: Optional[str] = None,
    anchor_utc: Optional[str] = None,
    exclude_story_id: Optional[int] = None,
) -> Optional[dict]:
    """Return an existing v5 story conflicting on `(title, story_kind)` and overlapping timeframe, or None."""
    t_lc = (title or "").strip().lower()
    k_lc = (story_kind or "event").strip().lower()
    if not t_lc:
        return None

    sql = """
        SELECT story_id, title, story_kind, start_utc, end_utc, anchor_utc
        FROM v5_stories
        WHERE LOWER(TRIM(title)) = ?
          AND LOWER(TRIM(story_kind)) = ?
    """
    params: list[Any] = [t_lc, k_lc]
    if exclude_story_id is not None:
        sql += " AND story_id != ?"
        params.append(int(exclude_story_id))

    def _day_span(s_val: Optional[str], e_val: Optional[str], a_val: Optional[str]) -> tuple[str, str]:
        d_s = (s_val or "").strip()[:10]
        d_e = (e_val or "").strip()[:10]
        d_a = (a_val or "").strip()[:10]
        if d_s and d_e:
            return (d_s, d_e) if d_s <= d_e else (d_e, d_s)
        if d_s:
            return (d_s, d_s)
        if d_e:
            return (d_e, d_e)
        if d_a:
            return (d_a, d_a)
        return ("", "")

    new_d0, new_d1 = _day_span(start_utc, end_utc, anchor_utc)
    for sid, ex_title, ex_kind, ex_start, ex_end, ex_anchor in conn.execute(sql, params).fetchall():
        hit = {
            "story_id": int(sid),
            "title": str(ex_title or ""),
            "story_kind": str(ex_kind or k_lc),
            "start_utc": ex_start,
            "end_utc": ex_end,
            "anchor_utc": ex_anchor,
        }
        if k_lc == "theme":
            return hit
        ex_d0, ex_d1 = _day_span(ex_start, ex_end, ex_anchor)
        if (not new_d0 and not ex_d0) or (new_d0 and ex_d0 and new_d0 <= ex_d1 and ex_d0 <= new_d1):
            return hit

    return None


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


def load_v5_matching_events_for_assets(
    conn: sqlite3.Connection,
    asset_dates: list[tuple[str, str]],
    bound_badges_by_aid: dict[str, list[dict]] | None = None,
) -> dict[str, list[dict]]:
    """Find unbound v5 Events whose UTC timeframe contains each asset's capture timestamp.

    Prioritizes specific child events (non-parent) and shorter spans first so a 2-day
    sub-event ranks ahead of a 35-day parent trip.
    """
    if not asset_dates or not _table_exists(conn, "v5_stories"):
        return {}

    rows = conn.execute(
        """
        SELECT story_id, title, start_utc, end_utc, parent_story_id
        FROM v5_stories
        WHERE story_kind = 'event'
          AND start_utc IS NOT NULL
        """
    ).fetchall()
    if not rows:
        return {}

    parent_ids = {int(r[4]) for r in rows if r[4] is not None}
    events: list[tuple[int, str, str, str, bool, float, str, str]] = []
    for sid, title, start_u, end_u, _pid in rows:
        s_ts = normalize_utc_timestamp(start_u, end_of_day=False)
        if not s_ts:
            continue
        e_ts = (
            normalize_utc_timestamp(end_u, end_of_day=True)
            if end_u
            else (normalize_utc_timestamp(s_ts[:10], end_of_day=True) or s_ts)
        )
        if not e_ts or e_ts < s_ts:
            e_ts = s_ts
        try:
            span_secs = (
                datetime.strptime(e_ts, "%Y-%m-%d %H:%M:%S")
                - datetime.strptime(s_ts, "%Y-%m-%d %H:%M:%S")
            ).total_seconds()
        except ValueError:
            span_secs = 0.0
        sid_i = int(sid)
        is_parent = sid_i in parent_ids
        events.append((sid_i, str(title or f"Event #{sid_i}"), s_ts, e_ts, is_parent, span_secs, s_ts[:10], e_ts[:10]))

    if not events:
        return {}

    out: dict[str, list[dict]] = {}
    badges_map = bound_badges_by_aid or {}
    for aid_raw, dt_raw in asset_dates:
        aid = str(aid_raw or "").strip()
        if not aid:
            continue
        dt = str(dt_raw or "").strip()[:19]
        if len(dt) < 10:
            continue
        if len(dt) == 10:
            dt = f"{dt} 12:00:00"
        active_bound = {
            int(b["story_id"])
            for b in badges_map.get(aid, [])
            if b.get("story_id") is not None and b.get("binding_role") != "exclude"
        }
        matches = [
            ev for ev in events
            if ev[2] <= dt <= ev[3] and ev[0] not in active_bound
        ]
        if not matches:
            continue
        matches.sort(key=lambda ev: (ev[4], ev[5], ev[0]))
        out[aid] = [
            {
                "story_id": ev[0],
                "title": ev[1],
                "story_kind": "event",
                "date_min": ev[6],
                "date_max": ev[7],
            }
            for ev in matches[:3]
        ]
    return out


_DATE_OVERRIDE_EXPORTS = frozenset({
    "VALID_DATE_OVERRIDE_STATUSES",
    "clear_assets_date_override",
    "detect_timestamp_spikes_in_range",
    "load_bad_date_overrides_map",
    "load_v5_range_preview_assets",
    "mark_assets_date_override",
})
_CANDIDATE_EXPORTS = frozenset({
    "_load_candidate_face_metrics",
    "resolve_v5_story_candidates",
})


def __getattr__(name: str) -> Any:
    if name in _DATE_OVERRIDE_EXPORTS:
        from backend.routers.media_modules import v5_date_overrides
        return getattr(v5_date_overrides, name)
    if name in _CANDIDATE_EXPORTS:
        from backend.routers.media_modules import v5_candidates
        return getattr(v5_candidates, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
