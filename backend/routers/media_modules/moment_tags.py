"""Moment Tags, Tag Catalog, Asset Tags & Disjoint Detail endpoints."""

import contextlib
import json
import os
import re
import sqlite3
from datetime import datetime
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()

from pydantic import BaseModel

from backend.routers.media_modules.media_core import (
    DisjointDetailPostRequest,
    SaveMomentTagItem,
    media_facade as _media_mod,
)


@router.get("/asset-tags/{asset_id}")
def get_single_asset_tags(asset_id: str):
    """Return individual saved DB tags for a single asset (used when previewing assets in lightbox)."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "asset_id": asset_id, "tags": []}
    aid = (asset_id or "").strip()
    if not aid:
        return {"ok": False, "asset_id": aid, "tags": []}
    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=15)
        try:
            cur = conn.cursor()
            _ensure_moment_tag_tables(cur)
            tags_map = _media_mod._load_per_asset_tags_map(cur, [aid])
            asset_tags = tags_map.get(aid, [])
            row = cur.execute("SELECT MomentsAlbumName FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            mom_name = str(row[0] or "").strip() if row else ""

            last_tag_session = None
            merged_tags = list(asset_tags)
            if mom_name:
                row_saved_tags = _fetch_moment_summary_tag_rows(cur, mom_name)
                cur.execute(
                    """
                    SELECT session_id, moment_name, apply_to_folder_name, composed_name, selected_tags_json, asset_count, created_at_utc
                    FROM moment_tag_sessions
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    ORDER BY session_id DESC
                    LIMIT 1
                    """,
                    (mom_name,),
                )
                sess_row = cur.fetchone()
                sess_inc_by_val: dict[str, bool] = {}
                parsed_sess_tags: list[dict] = []
                if sess_row and sess_row[4]:
                    try:
                        parsed = json.loads(sess_row[4])
                        if isinstance(parsed, list) and parsed:
                            parsed_sess_tags = parsed
                            for st in parsed:
                                if isinstance(st, dict) and st.get("tag_value"):
                                    sess_inc_by_val[str(st["tag_value"]).strip().lower()] = bool(st.get("include_in_name", True))
                    except Exception:
                        pass

                merged_raw, _ = _merge_tag_lists(asset_tags, row_saved_tags, set())
                cnt_by_val = {t["tag_value"].lower(): t["tagged_asset_count"] for t in row_saved_tags}
                row_inc_by_val = {t["tag_value"].lower(): bool(t.get("include_in_name", True)) for t in row_saved_tags}
                merged_tags = [
                    {
                        "category": t["category"],
                        "tag_value": t["tag_value"],
                        "include_in_name": row_inc_by_val.get(
                            t["tag_value"].lower(),
                            sess_inc_by_val.get(t["tag_value"].lower(), bool(t.get("include_in_name", True))),
                        ),
                        "tagged_asset_count": cnt_by_val.get(t["tag_value"].lower(), 1 if asset_tags else 0),
                    }
                    for t in merged_raw
                ]
                has_named_session = bool(sess_row and bool(sess_row[2]))
                folder_ref = (sess_row[3] or "").strip() if (sess_row and sess_row[2] and (sess_row[3] or "").strip()) else mom_name
                merged_tags = _reconcile_include_in_name_with_folder(
                    merged_tags,
                    folder_ref or mom_name,
                    has_named_session=has_named_session,
                )
                sess_tags_for_summary: list[dict] = parsed_sess_tags or merged_tags
                metadata_summary = _media_mod._format_metadata_summary_str(merged_tags)
                if sess_row:
                    last_tag_session = {
                        "session_id": int(sess_row[0]),
                        "moment_name": sess_row[1],
                        "apply_to_folder_name": bool(sess_row[2]),
                        "composed_name": sess_row[3] or "",
                        "asset_count": int(sess_row[5] or 0),
                        "created_at_utc": sess_row[6] or "",
                        "metadata_summary": _media_mod._format_metadata_summary_str(sess_tags_for_summary) or metadata_summary,
                    }

            moment_is_tagged = _is_moment_tagged(cur, mom_name)
            has_people_tags = any(
                str(t.get("category") or "").strip().lower() in ("people", "family_member")
                for t in merged_tags
            )
            if not has_people_tags:
                try:
                    from .publishing import _asset_has_people_recognized
                    has_people_tags = _asset_has_people_recognized(cur, aid, mom_name)
                except Exception:
                    pass
            return {
                "ok": True,
                "asset_id": aid,
                "moment_name": mom_name,
                "moment_is_tagged": moment_is_tagged,
                "asset_has_people": has_people_tags,
                "tags": merged_tags,
                "last_tag_session": last_tag_session,
                "tag_db_counts": _compute_tag_db_counts(cur),
                "tag_catalog_by_category": _compute_tag_catalog_by_category(cur),
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "asset_id": aid, "tags": [], "error": str(e)}


class SingleAssetTagUpdateRequest(BaseModel):
    action: str = "add"  # "add" | "remove"
    category: str = "activity"
    tag_value: str


@router.post("/asset-tags/{asset_id}")
def update_single_asset_tag(asset_id: str, req: SingleAssetTagUpdateRequest):
    """Add or remove a single DB tag on an individual asset (updating moment_tags and assets.tags_metadata_json)."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    aid = (asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}

    action = (req.action or "add").strip().lower()
    cat = (req.category or "activity").strip().lower()
    if cat not in _media_mod._TAG_CAT_DISPLAY:
        cat = "activity"
    val = re.sub(r"\s+", " ", (req.tag_value or "").strip())
    if not val:
        return {"ok": False, "error": "tag_value is required"}

    try:
        with _media_mod._planner_db_lock(f"Asset Tag ({action}): {val}"), contextlib.closing(
            _media_mod._open_rw_media_db(30.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_moment_tag_tables(cur)
            row = cur.execute("SELECT MomentsAlbumName FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            mom_name = str(row[0] or "").strip()

            if cat != "featured" and _is_moment_tagged(cur, mom_name):
                return {
                    "ok": False,
                    "error": f"Moment '{mom_name}' is already tagged. Tags applied to Moments can only be changed at the Moment level.",
                }

            if action == "remove":
                cur.execute(
                    "DELETE FROM moment_tags WHERE asset_id = ? AND LOWER(TRIM(tag_value)) = LOWER(?)",
                    (aid, val),
                )
            else:
                exists = cur.execute(
                    "SELECT 1 FROM moment_tags WHERE asset_id = ? AND LOWER(TRIM(tag_value)) = LOWER(?) LIMIT 1",
                    (aid, val),
                ).fetchone()
                if not exists:
                    cur.execute(
                        """
                        INSERT INTO moment_tags (moment_name, category, tag_value, include_in_name, source, asset_id, created_at_utc)
                        VALUES (?, ?, ?, 1, 'asset_preview', ?, datetime('now'))
                        """,
                        (mom_name, cat, val, aid),
                    )

            existing_tags = _media_mod._load_per_asset_tags_map(cur, [aid]).get(aid, [])
            if action == "remove":
                active_tags = [
                    t for t in existing_tags
                    if str(t.get("tag_value") or "").strip().lower() != val.lower()
                ]
            else:
                active_tags = list(existing_tags)
                if not any(str(t.get("tag_value") or "").strip().lower() == val.lower() for t in active_tags):
                    active_tags.append({"category": cat, "tag_value": val, "include_in_name": True})

            _media_mod._persist_single_asset_tags_metadata(cur, aid, mom_name, active_tags, session_id=None)
            _media_mod._commit_with_retry(conn)
            updated_tags = _media_mod._load_per_asset_tags_map(cur, [aid]).get(aid, [])
            return {
                "ok": True,
                "asset_id": aid,
                "action": action,
                "tags": updated_tags,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _backfill_assets_tags_metadata(cur: sqlite3.Cursor) -> int:
    """Populate assets.tags_metadata_json from active moment_tags for assets not yet initialized."""
    rows = cur.execute(
        """
        SELECT DISTINCT mt.asset_id, mt.moment_name, COALESCE(mt.session_id, 0)
        FROM moment_tags mt
        JOIN assets a ON a.asset_id = mt.asset_id
        WHERE mt.asset_id != ''
          AND (a.tags_metadata_json IS NULL OR TRIM(a.tags_metadata_json) = '')
        """
    ).fetchall()
    updated = 0
    for aid, m_name, sess_id in rows:
        tag_rows = cur.execute(
            """
            SELECT category, tag_value, include_in_name
            FROM moment_tags
            WHERE asset_id = ? AND TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
            ORDER BY id ASC
            """,
            (aid, m_name),
        ).fetchall()
        active_tags = [
            {
                "category": (c or "").strip().lower(),
                "tag_value": re.sub(r"\s+", " ", (v or "").strip()),
                "include_in_name": bool(inc),
            }
            for c, v, inc in tag_rows
            if (v or "").strip()
        ]
        _media_mod._sync_asset_metadata_json(cur, aid, m_name, active_tags, int(sess_id) if sess_id else None)
        updated += 1
    return updated


def _ensure_subevent_schema(cur: sqlite3.Cursor) -> set[str]:
    """Ensure curated_moments has has_subevents and parent_moment_name columns."""
    existing_tables = {
        r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }
    if "curated_moments" not in existing_tables:
        return set()
    cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
    for col_nm, col_def in (
        ("manually_curated", "INTEGER DEFAULT 0"),
        ("event_total_assets", "INTEGER DEFAULT 0"),
        ("has_subevents", "INTEGER DEFAULT 0"),
        ("parent_moment_name", "TEXT DEFAULT NULL"),
    ):
        if col_nm not in cm_cols:
            try:
                cur.execute(f"ALTER TABLE curated_moments ADD COLUMN {col_nm} {col_def}")
                cm_cols.add(col_nm)
            except sqlite3.OperationalError:
                pass
    return cm_cols


def _moment_is_umbrella_with_subevents(cur: sqlite3.Cursor, moment_name: str) -> bool:
    """Return True if moment_name is marked as an Umbrella Major Event containing Subevents."""
    m_clean = (moment_name or "").strip()
    if not m_clean:
        return False
    try:
        cm_cols = _ensure_subevent_schema(cur)
        if "has_subevents" not in cm_cols:
            return False
        row = cur.execute(
            "SELECT COALESCE(has_subevents, 0) FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
            (m_clean,),
        ).fetchone()
        return bool(row and int(row[0] or 0) > 0)
    except sqlite3.OperationalError:
        return False


def _set_moment_has_subevents(
    cur: sqlite3.Cursor,
    moment_name: str,
    has_subevents: bool,
    event_total_assets: int = 0,
) -> None:
    """Persist has_subevents flag on curated_moments (ensuring row exists at M100)."""
    m_clean = (moment_name or "").strip()
    if not m_clean:
        return
    cm_cols = _ensure_subevent_schema(cur)
    if "has_subevents" not in cm_cols:
        return
    flag_val = 1 if has_subevents else 0
    _media_mod._execute_with_retry(
        cur,
        """
        INSERT INTO curated_moments (
            moment_name, to_be_curated_count, curated_count, memory_stage,
            last_pipeline_sync, photos_to_be_curated_exists, photos_curated_exists,
            manually_curated, event_total_assets, has_subevents
        ) VALUES (?, 0, 0, 'M100', datetime('now'), 0, 0, 0, ?, ?)
        ON CONFLICT(moment_name) DO UPDATE SET
            has_subevents = excluded.has_subevents,
            memory_stage = CASE WHEN excluded.has_subevents = 1 THEN 'M100' ELSE curated_moments.memory_stage END,
            event_total_assets = CASE WHEN excluded.event_total_assets > 0 THEN excluded.event_total_assets ELSE curated_moments.event_total_assets END,
            last_pipeline_sync = datetime('now')
        """,
        (m_clean, max(0, int(event_total_assets or 0)), flag_val),
    )


def _ensure_moment_tag_tables(cur: sqlite3.Cursor) -> int:
    """Create Moment/Asset tagging and session history tables if not yet present; return duplicates removed if upgraded."""
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS moment_tag_sessions (
            session_id INTEGER PRIMARY KEY AUTOINCREMENT,
            moment_name TEXT NOT NULL,
            apply_to_folder_name INTEGER NOT NULL DEFAULT 0,
            composed_name TEXT,
            selected_tags_json TEXT,
            asset_count INTEGER NOT NULL DEFAULT 0,
            notes TEXT,
            created_at_utc TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS moment_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            moment_name TEXT NOT NULL,
            asset_id TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL,
            tag_value TEXT NOT NULL,
            include_in_name INTEGER NOT NULL DEFAULT 1,
            session_id INTEGER,
            updated_at_utc TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    removed_on_upgrade = 0
    idx_row = cur.execute(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_moment_tags_unique_val'"
    ).fetchone()
    idx_sql_lc = str(idx_row[0] or "").lower() if idx_row else ""
    if not idx_row or "lower(category)" not in idx_sql_lc:
        removed_on_upgrade = _media_mod._dedup_moment_tags_table(cur)
        cur.execute("DROP INDEX IF EXISTS idx_moment_tags_unique_val")
        cur.execute("DROP INDEX IF EXISTS idx_moment_tags_unique")
    cur.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_moment_tags_unique_val
        ON moment_tags(LOWER(moment_name), asset_id, LOWER(category), LOWER(tag_value))
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_moment_tags_tagval
        ON moment_tags(LOWER(tag_value), LOWER(category))
        """
    )
    asset_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
    if "tags_metadata_json" not in asset_cols:
        cur.execute("ALTER TABLE assets ADD COLUMN tags_metadata_json TEXT")
    for tbl in ("moments", "media_organizer_albums"):
        tbl_cols = {r[1] for r in cur.execute(f"PRAGMA table_info({tbl})").fetchall()}
        if "tags_metadata_json" not in tbl_cols:
            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN tags_metadata_json TEXT")
        if "tagging_paradigm" not in tbl_cols:
            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN tagging_paradigm TEXT")
        if "tagged_at_utc" not in tbl_cols:
            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN tagged_at_utc TEXT")
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS moment_exports (
            asset_id TEXT,
            album_name TEXT,
            exported_filename TEXT,
            exported_at_utc TEXT,
            curation_stage TEXT DEFAULT 'curated',
            PRIMARY KEY (asset_id, album_name)
        )
        """
    )
    _ensure_subevent_schema(cur)
    _backfill_assets_tags_metadata(cur)
    return removed_on_upgrade


class SaveMomentTagsRequest(BaseModel):
    moment_name: str
    tags: list[SaveMomentTagItem] = []
    asset_ids: list[str] = []
    apply_to_folder_name: bool = False
    composed_name: Optional[str] = None
    notes: Optional[str] = None
    merge_existing: bool = True
    removed_tags: list[str] = []
    include_all_moment_assets: bool = False
    reset_pipeline: bool = False
    has_subevents: Optional[bool] = None
    is_asset_level: bool = False


def _is_moment_tagged(cur: sqlite3.Cursor, m_name: str) -> bool:
    """Return True if the given Moment has been tagged at the Moment level (session or summary rows)."""
    clean_m = (m_name or "").strip()
    if not clean_m:
        return False
    if cur.execute(
        "SELECT 1 FROM moment_tag_sessions WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
        (clean_m,),
    ).fetchone():
        return True
    if cur.execute(
        """
        SELECT 1 FROM moment_tags
        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
          AND asset_id = ''
          AND LOWER(COALESCE(category, '')) != 'featured'
        LIMIT 1
        """,
        (clean_m,),
    ).fetchone():
        return True
    return False


def _moment_membership_where_sql(m_name: str) -> tuple[str, tuple[str, str, str, str, str]]:
    """Return shared SQL predicate and params matching active assets of a Moment across assets, albums, tags, publications, and exports."""
    predicate = """(
        TRIM(LOWER(COALESCE(a.MomentsAlbumName, ''))) = TRIM(LOWER(?))
        OR a.asset_id IN (
            SELECT moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE moa.is_folder = 0
              AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
        )
        OR a.asset_id IN (
            SELECT mt.asset_id FROM moment_tags mt
            WHERE mt.asset_id != '' AND TRIM(LOWER(mt.moment_name)) = TRIM(LOWER(?))
        )
        OR a.asset_id IN (
            SELECT asset_uuid FROM publications WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
        )
        OR a.asset_id IN (
            SELECT asset_id FROM moment_exports WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?))
        )
    )"""
    return predicate, (m_name, m_name, m_name, m_name, m_name)


def _collect_moment_asset_ids(cur: sqlite3.Cursor, m_name: str) -> list[str]:
    """Return all distinct active asset IDs belonging to a Moment across assets, albums, publications, and exports."""
    where_clause, query_params = _moment_membership_where_sql(m_name)
    cur.execute(
        f"""
        SELECT DISTINCT a.asset_id
        FROM assets a
        LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
        WHERE COALESCE(za.ZTRASHEDSTATE, 0) = 0
          AND COALESCE(a.removed_from_source, 0) = 0
          AND {where_clause}
        """,
        query_params,
    )
    return [r[0] for r in cur.fetchall() if r[0]]


def _tag_value_in_folder_name(tag_value: str, folder_name: str) -> bool:
    """Return True when tag_value appears as a distinct phrase/token inside folder_name."""
    val_clean = re.sub(r"\s+", " ", (tag_value or "").strip()).lower()
    folder_clean = re.sub(r"\s+", " ", (folder_name or "").strip()).lower()
    if not val_clean or not folder_clean:
        return False
    return re.search(rf"(?<!\w){re.escape(val_clean)}(?!\w)", folder_clean) is not None


def _reconcile_include_in_name_with_folder(
    tags: list[dict],
    folder_name: str,
    *,
    has_named_session: bool = False,
) -> list[dict]:
    """Align tag include_in_name flags with folder_name once a Moment has been named from its tags."""
    if not tags or not folder_name:
        return tags
    is_dated_legacy = bool(re.match(r"^\d{4}-\d{2}", folder_name.strip()))
    any_match = any(_tag_value_in_folder_name(t.get("tag_value") or "", folder_name) for t in tags)
    if not (has_named_session or (not is_dated_legacy and any_match)):
        return tags
    reconciled: list[dict] = []
    for t in tags:
        copy_t = dict(t)
        copy_t["include_in_name"] = _tag_value_in_folder_name(copy_t.get("tag_value") or "", folder_name)
        reconciled.append(copy_t)
    return reconciled


def _fetch_moment_summary_tag_rows(cur: sqlite3.Cursor, m_name: str) -> list[dict]:
    """Fetch per-tag summary rows for a Moment, preferring Moment-level summary (asset_id='') include_in_name flags."""
    cur.execute(
        """
        SELECT
            category,
            tag_value,
            COALESCE(
                MAX(CASE WHEN asset_id = '' THEN include_in_name ELSE NULL END),
                MAX(include_in_name)
            ) AS inc,
            COUNT(DISTINCT CASE WHEN asset_id != '' THEN asset_id END) AS asset_cnt
        FROM moment_tags
        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
          AND LOWER(COALESCE(category, '')) != 'featured'
        GROUP BY LOWER(tag_value)
        ORDER BY MIN(id) ASC
        """,
        (m_name,),
    )
    return [
        {
            "category": r[0],
            "tag_value": r[1],
            "include_in_name": bool(r[2]),
            "tagged_asset_count": int(r[3] or 0),
        }
        for r in cur.fetchall()
    ]


def _load_moment_detail_core(
    cur: sqlite3.Cursor,
    m_name: str,
    limit_assets: Optional[int] = None,
    explicit_asset_ids: Optional[list[str]] = None,
) -> dict:
    """Shared loader for Moment assets, Apple Photos metadata, name suggestions, saved DB tags, and session history."""
    _ensure_moment_tag_tables(cur)
    cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
    min_row = cur.fetchone()
    hist_min_raw = float(min_row[0]) if min_row and min_row[0] else 0.5315

    cur.execute(
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE LOWER(moa.album_name) IN ('ignore', 'skippublishing', 'topscore excluded')
        """
    )
    excluded_aids = {r[0] for r in cur.fetchall()}

    clean_explicit_ids: list[str] = []
    seen_exp: set[str] = set()
    for raw_aid in explicit_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_exp:
            seen_exp.add(s)
            clean_explicit_ids.append(s)

    limit_sql = f"LIMIT {int(limit_assets)}" if limit_assets else ""
    if clean_explicit_ids:
        ph_exp = ",".join("?" for _ in clean_explicit_ids)
        where_clause = f"a.asset_id IN ({ph_exp})"
        query_params: tuple = tuple(clean_explicit_ids)
    else:
        where_clause, query_params = _moment_membership_where_sql(m_name)

    cur.execute(
        f"""
        SELECT DISTINCT
            a.asset_id,
            COALESCE(v.original_filename, a.original_filename, ''),
            COALESCE(v.score_normalized, 0.0),
            COALESCE(v.date_created_utc, a.date_created_utc, ''),
            a.month,
            COALESCE(za.ZKIND, 0),
            ROUND(COALESCE(za.ZDURATION, ze.ZDURATION, 0.0), 2),
            COALESCE(aaa.ZORIGINALWIDTH, za.ZWIDTH, 0),
            COALESCE(aaa.ZORIGINALHEIGHT, za.ZHEIGHT, 0),
            COALESCE(aaa.ZORIGINALFILESIZE, 0),
            COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device, 'Unknown'),
            COALESCE(do.owner_name, 'Shared/Other')
        FROM assets a
        LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
        LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
        LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
        LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
        LEFT JOIN device_owners do ON do.camera_model = COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device)
            AND (do.start_date IS NULL OR do.start_date <= date(za.ZDATECREATED + 978307200, 'unixepoch'))
            AND (do.end_date IS NULL OR do.end_date >= date(za.ZDATECREATED + 978307200, 'unixepoch'))
        WHERE {where_clause}
          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
          AND COALESCE(a.removed_from_source, 0) = 0
        ORDER BY COALESCE(v.score_normalized, 0.0) DESC, a.date_created_utc ASC
        {limit_sql}
        """,
        query_params,
    )
    raw_assets = cur.fetchall()
    org_curated_aids: set[str] = set()
    try:
        for (c_aid,) in cur.execute(
            """
            SELECT DISTINCT moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE moa.is_folder = 0
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND LOWER(COALESCE(moa.parent_folder_name, '')) IN ('curated', 'published')
              AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
            """,
            (m_name,),
        ).fetchall():
            if c_aid:
                org_curated_aids.add(c_aid)
    except sqlite3.OperationalError:
        pass
    assets_out = []
    qual_dates: list[datetime] = []
    for r in raw_assets:
        aid, fn, sc, dt_s, mo, zkind, dur, w, h, fbytes, cam, owner = r
        if aid in excluded_aids:
            continue
        is_qual = float(sc or 0.0) > hist_min_raw
        dt_obj = _media_mod._parse_utc_dt(dt_s)
        if is_qual and dt_obj:
            qual_dates.append(dt_obj)
        assets_out.append(
            {
                "asset_id": aid,
                "original_filename": fn,
                "score_normalized": round(float(sc or 0.0), 4),
                "date_created_utc": (dt_s or "")[:19],
                "month": mo or "",
                "media_type": "video" if int(zkind or 0) == 1 else "photo",
                "duration": float(dur or 0.0),
                "width": int(w or 0),
                "height": int(h or 0),
                "file_size_bytes": int(fbytes or 0),
                "camera_model": cam or "Unknown",
                "primary_owner": owner or "Shared/Other",
                "qualified": is_qual,
                "in_organizer_curated": aid in org_curated_aids,
            }
        )

    dup_map = _media_mod._detect_duplicates_for_asset_list(
        cur.connection,
        cur,
        [a["asset_id"] for a in assets_out],
        hist_min_raw,
        excluded_aids,
    )
    for a_obj in assets_out:
        d_info = dup_map.get(a_obj["asset_id"])
        a_obj["is_duplicate_copy"] = bool(d_info)
        if d_info:
            a_obj["duplicate_keeper_id"] = d_info["duplicate_keeper_id"]
            a_obj["duplicate_keeper_filename"] = d_info["duplicate_keeper_filename"]
            a_obj["duplicate_keeper_moment"] = d_info["duplicate_keeper_moment"]
            a_obj["duplicate_match_tier"] = d_info["duplicate_match_tier"]
            a_obj["duplicate_similarity_pct"] = d_info["duplicate_similarity_pct"]
            a_obj["duplicate_enrichment_flags"] = d_info.get("duplicate_enrichment_flags", [])

    per_asset_tags = _media_mod._load_per_asset_tags_map(cur, [a["asset_id"] for a in assets_out])
    from .tag_helpers import _compute_people_rank_score, _load_per_asset_face_metrics

    face_metrics_map = _load_per_asset_face_metrics(cur, [a["asset_id"] for a in assets_out])
    for a_obj in assets_out:
        a_obj["asset_tags"] = per_asset_tags.get(a_obj["asset_id"], [])
        fm = face_metrics_map.get(a_obj["asset_id"])
        a_obj["face_count"] = int(fm["face_count"]) if fm else 0
        a_obj["named_face_count"] = int(fm["named_face_count"]) if fm else 0
        a_obj["recognized_people"] = fm["recognized_people"] if fm else []
        a_obj["avg_face_quality"] = float(fm["avg_face_quality"]) if fm else 0.0
        a_obj["smiling_face_count"] = int(fm.get("smiling_face_count", 0)) if fm else 0
        a_obj["closed_eyes_count"] = int(fm.get("closed_eyes_count", 0)) if fm else 0
        a_obj["people_rank_score"] = _compute_people_rank_score(a_obj.get("score_normalized") or 0.0, fm)

    cur.execute(
        """
        SELECT parent_folder_name, asset_count, full_path
        FROM media_organizer_albums
        WHERE is_folder = 0 AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
          AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'curated', 'published', 'tobecurated', 'generic moments')
        """,
        (m_name,),
    )
    albums_present = [
        {"parent": r[0], "asset_count": int(r[1] or 0), "full_path": r[2]}
        for r in cur.fetchall()
    ]

    photos_meta = _media_mod._load_photos_moment_metadata([a["asset_id"] for a in assets_out])
    name_suggestion = _media_mod._build_moment_name_suggestion(m_name, assets_out, qual_dates, photos_meta)

    row_saved_tags = _fetch_moment_summary_tag_rows(cur, m_name)

    cur.execute(
        """
        SELECT session_id, moment_name, apply_to_folder_name, composed_name, selected_tags_json, asset_count, created_at_utc
        FROM moment_tag_sessions
        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
        ORDER BY session_id DESC
        LIMIT 1
        """,
        (m_name,),
    )
    sess_row = cur.fetchone()
    sess_inc_by_val: dict[str, bool] = {}
    parsed_sess_tags: list[dict] = []
    if sess_row and sess_row[4]:
        try:
            parsed = json.loads(sess_row[4])
            if isinstance(parsed, list) and parsed:
                parsed_sess_tags = parsed
                for st in parsed:
                    if isinstance(st, dict) and st.get("tag_value"):
                        sess_inc_by_val[str(st["tag_value"]).strip().lower()] = bool(st.get("include_in_name", True))
        except Exception:
            pass

    # Merge any active flags persisted in assets.tags_metadata_json or per-asset moment_tags rows with active moment_tags rows
    asset_meta_tags: list[dict] = []
    for a_obj in assets_out:
        asset_meta_tags.extend(_media_mod._read_asset_metadata_tags(cur, a_obj.get("asset_id") or ""))
        for pt in a_obj.get("asset_tags") or []:
            if isinstance(pt, dict) and pt.get("category") and pt.get("tag_value"):
                asset_meta_tags.append(
                    {
                        "category": pt["category"],
                        "tag_value": pt["tag_value"],
                        "include_in_name": bool(pt.get("include_in_name", True)),
                    }
                )
    merged_tags, _ = _merge_tag_lists(asset_meta_tags, row_saved_tags, set())
    cnt_by_val = {t["tag_value"].lower(): t["tagged_asset_count"] for t in row_saved_tags}
    row_inc_by_val = {t["tag_value"].lower(): bool(t.get("include_in_name", True)) for t in row_saved_tags}
    saved_tags = [
        {
            "category": t["category"],
            "tag_value": t["tag_value"],
            "include_in_name": row_inc_by_val.get(
                t["tag_value"].lower(),
                sess_inc_by_val.get(t["tag_value"].lower(), bool(t.get("include_in_name", True))),
            ),
            "tagged_asset_count": cnt_by_val.get(t["tag_value"].lower(), 1 if asset_meta_tags else 0),
        }
        for t in merged_tags
    ]
    has_named_session = bool(sess_row and bool(sess_row[2]))
    folder_ref = (sess_row[3] or "").strip() if (sess_row and sess_row[2] and (sess_row[3] or "").strip()) else m_name
    saved_tags = _reconcile_include_in_name_with_folder(
        saved_tags,
        folder_ref or m_name,
        has_named_session=has_named_session,
    )
    sess_tags_for_summary: list[dict] = parsed_sess_tags or saved_tags
    metadata_struct = _media_mod._build_tag_metadata_struct(
        saved_tags,
        session_id=int(sess_row[0]) if sess_row else None,
        moment_name=m_name,
    )
    metadata_summary = _media_mod._format_metadata_summary_str(saved_tags)
    last_tag_session = (
        {
            "session_id": int(sess_row[0]),
            "moment_name": sess_row[1],
            "apply_to_folder_name": bool(sess_row[2]),
            "composed_name": sess_row[3] or "",
            "asset_count": int(sess_row[5] or 0),
            "created_at_utc": sess_row[6] or "",
            "metadata_summary": _media_mod._format_metadata_summary_str(sess_tags_for_summary) or metadata_summary,
        }
        if sess_row
        else None
    )

    tag_db_counts = _compute_tag_db_counts(cur)
    tag_catalog_by_category = _compute_tag_catalog_by_category(cur)
    return {
        "historical_min": hist_min_raw,
        "assets_out": assets_out,
        "qual_dates": qual_dates,
        "albums_present": albums_present,
        "name_suggestion": name_suggestion,
        "saved_tags": saved_tags,
        "last_tag_session": last_tag_session,
        "tag_db_counts": tag_db_counts,
        "tag_catalog_by_category": tag_catalog_by_category,
        "metadata_summary": metadata_summary,
        "metadata_struct": metadata_struct,
    }


def _get_disjoint_moment_detail_impl(
    moment_name: str,
    suggested_target: str = "",
    explicit_asset_ids: Optional[list[str]] = None,
) -> dict:
    """Return full asset metadata, album locations, DB tags, and chronological merge candidates for a Moment or unassigned group."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=15)
        try:
            cur = conn.cursor()
            core = _load_moment_detail_core(cur, m_name, explicit_asset_ids=explicit_asset_ids)
            hist_min_raw = core["historical_min"]
            assets_out = core["assets_out"]
            qual_dates = core["qual_dates"]
            albums_present = core["albums_present"]
            name_suggestion = core["name_suggestion"]
            saved_tags = core["saved_tags"]
            last_tag_session = core["last_tag_session"]
            tag_db_counts = core["tag_db_counts"]
            conn.commit()

            # Build nearby multi-asset merge candidates
            cur.execute(
                """
                SELECT
                    TRIM(v.MomentsAlbumName) as m_alb,
                    COUNT(*) as qual_cnt,
                    MIN(v.date_created_utc) as min_dt,
                    MAX(v.date_created_utc) as max_dt
                FROM ranked_assets_view v
                JOIN month_batches mb ON v.month = mb.month
                WHERE mb.status_code >= '600'
                  AND v.MomentsAlbumName IS NOT NULL AND TRIM(v.MomentsAlbumName) != ''
                  AND TRIM(v.MomentsAlbumName) != TRIM(?)
                  AND LOWER(v.MomentsAlbumName) NOT IN ('ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
                  AND v.score_normalized > ?
                GROUP BY TRIM(v.MomentsAlbumName)
                HAVING COUNT(*) >= 2
                """,
                (m_name, hist_min_raw),
            )
            anchor_dt = qual_dates[0] if qual_dates else (_media_mod._parse_utc_dt(assets_out[0]["date_created_utc"]) if assets_out else None)
            nearby_candidates = []
            for cand_name, qual_cnt, min_dt_s, max_dt_s in cur.fetchall():
                d_min = _media_mod._parse_utc_dt(min_dt_s)
                d_max = _media_mod._parse_utc_dt(max_dt_s)
                days_diff = None
                rel_label = ""
                if anchor_dt and d_min and d_max:
                    mid_ts = (d_min.timestamp() + d_max.timestamp()) / 2.0
                    diff_d = (mid_ts - anchor_dt.timestamp()) / 86400.0
                    days_diff = abs(diff_d)
                    d_int = round(abs(diff_d))
                    rel_label = f"+{d_int}d" if diff_d > 0 else (f"-{d_int}d" if diff_d < 0 else "0d")
                nearby_candidates.append(
                    {
                        "moment_name": cand_name,
                        "qualified_count": int(qual_cnt or 0),
                        "rel_label": rel_label,
                        "is_suggested": bool(suggested_target and cand_name.lower() == suggested_target.lower()),
                        "_sort_diff": days_diff if days_diff is not None else 999999.0,
                    }
                )
            nearby_candidates.sort(key=lambda x: (0 if x["is_suggested"] else 1, x["_sort_diff"], -x["qualified_count"]))
            for x in nearby_candidates:
                x.pop("_sort_diff", None)

            existing_album_rows = cur.execute(
                """
                SELECT TRIM(album_name), TRIM(COALESCE(parent_folder_name, 'Moments')), COALESCE(asset_count, 0)
                FROM media_organizer_albums
                WHERE is_folder = 0
                  AND TRIM(COALESCE(album_name, '')) != ''
                  AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'generic moments', 'curated', 'published', 'tobecurated')
                """
            ).fetchall()
            existing_albums = [
                {
                    "album_name": r[0],
                    "parent_folder_name": r[1],
                    "asset_count": int(r[2] or 0),
                }
                for r in existing_album_rows
            ]

            has_subevents_flag = False
            parent_moment_val = ""
            try:
                cm_cols_d = _ensure_subevent_schema(cur)
                if cm_cols_d:
                    cand_names = [m_name]
                    if suggested_target and suggested_target.strip().lower() != m_name.strip().lower():
                        cand_names.append(suggested_target.strip())
                    ph_c = ",".join("?" for _ in cand_names)
                    cm_cols_sub = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                    byp_expr = "COALESCE(bypass_log_rule, 0)" if "bypass_log_rule" in cm_cols_sub else "0"
                    bypass_log_rule_flag = False
                    r_sub = cur.execute(
                        f"""
                        SELECT COALESCE(has_subevents, 0), COALESCE(parent_moment_name, ''), {byp_expr}
                        FROM curated_moments
                        WHERE TRIM(LOWER(moment_name)) IN ({ph_c})
                        ORDER BY has_subevents DESC
                        LIMIT 1
                        """,
                        [n.strip().lower() for n in cand_names],
                    ).fetchone()
                    if r_sub:
                        has_subevents_flag = bool(r_sub[0])
                        parent_moment_val = (r_sub[1] or "").strip()
                        bypass_log_rule_flag = bool(r_sub[2])
                    if not has_subevents_flag:
                        child_chk = cur.execute(
                            f"""
                            SELECT 1 FROM curated_moments
                            WHERE TRIM(LOWER(COALESCE(parent_moment_name, ''))) IN ({ph_c})
                            LIMIT 1
                            """,
                            [n.strip().lower() for n in cand_names],
                        ).fetchone()
                        if child_chk:
                            has_subevents_flag = True
            except sqlite3.OperationalError:
                bypass_log_rule_flag = False

            return {
                "ok": True,
                "moment_name": m_name,
                "historical_min": round(hist_min_raw, 4),
                "suggested_target": suggested_target,
                "has_subevents": has_subevents_flag,
                "bypass_log_rule": bypass_log_rule_flag,
                "parent_moment_name": parent_moment_val,
                "assets": assets_out,
                "albums_present": albums_present,
                "name_suggestion": name_suggestion,
                "saved_tags": saved_tags,
                "last_tag_session": last_tag_session,
                "tag_db_counts": tag_db_counts,
                "tag_catalog_by_category": core["tag_catalog_by_category"],
                "metadata_summary": core["metadata_summary"],
                "metadata_struct": core["metadata_struct"],
                "existing_albums": existing_albums,
                "nearby_candidates": nearby_candidates[:10],
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/memories/disjoint-detail")
def get_disjoint_moment_detail(moment_name: str, suggested_target: str = ""):
    """Return full asset metadata, album locations, DB tags, and chronological merge candidates for a Moment."""
    return _get_disjoint_moment_detail_impl(moment_name, suggested_target)


@router.post("/memories/disjoint-detail")
def get_disjoint_moment_detail_post(req: DisjointDetailPostRequest):
    """Return tagging/consolidation metadata for an explicit list of unassigned cluster assets."""
    return _get_disjoint_moment_detail_impl(req.moment_name, req.suggested_target, req.asset_ids)


_VALID_MOMENT_TAG_CATS = {"activity", "location", "people", "when", "family_member", "featured"}


def _normalize_unique_moment_tags(items: list) -> list[dict]:
    """Deduplicate tags by (is_featured, normalized value) so Featured tags can reuse Moment tag names."""
    by_val_lc: dict[tuple[bool, str], dict] = {}
    ordered_keys: list[tuple[bool, str]] = []
    for t in items or []:
        if isinstance(t, dict):
            raw_cat = t.get("category")
            raw_val = t.get("tag_value")
            inc = bool(t.get("include_in_name", True))
        else:
            raw_cat = t.category
            raw_val = t.tag_value
            inc = bool(t.include_in_name)
        cat = (raw_cat or "").strip().lower()
        val = re.sub(r"\s+", " ", (raw_val or "").strip())
        if cat not in _VALID_MOMENT_TAG_CATS or not val:
            continue
        k = (cat == "featured", val.lower())
        if k not in by_val_lc:
            by_val_lc[k] = {"category": cat, "tag_value": val, "include_in_name": inc}
            ordered_keys.append(k)
        else:
            existing = by_val_lc[k]
            # Prefer family_member over people if same name was provided in both; keep include_in_name if either is checked
            if cat == "family_member" and existing["category"] == "people":
                existing["category"] = "family_member"
            existing["include_in_name"] = existing["include_in_name"] or inc
    return [by_val_lc[k] for k in ordered_keys]


def _compute_tag_db_counts(cur: sqlite3.Cursor) -> dict:
    """Return exact distinct tagged asset & moment counts per lowercase tag value."""
    cur.execute(
        """
        SELECT
            LOWER(tag_value) AS tv,
            COUNT(DISTINCT CASE WHEN asset_id != '' THEN asset_id END) AS assets_cnt,
            COUNT(DISTINCT LOWER(moment_name)) AS moments_cnt
        FROM moment_tags
        GROUP BY LOWER(tag_value)
        """
    )
    return {
        r[0]: {"assets": int(r[1] or 0), "moments": int(r[2] or 0)}
        for r in cur.fetchall()
        if r[0]
    }


def _compute_tag_catalog_by_category(cur: sqlite3.Cursor) -> dict[str, list[dict]]:
    """Return all applied DB tags grouped by category, ordered by Moment & asset frequency."""
    by_cat_lc: dict[str, dict[str, dict]] = {}
    cur.execute(
        """
        SELECT
            LOWER(TRIM(category)) AS cat,
            MIN(TRIM(tag_value)) AS tag_val,
            COUNT(DISTINCT CASE WHEN asset_id != '' THEN asset_id END) AS assets_cnt,
            COUNT(DISTINCT LOWER(moment_name)) AS moments_cnt
        FROM moment_tags
        WHERE TRIM(COALESCE(category, '')) != ''
          AND TRIM(COALESCE(tag_value, '')) != ''
        GROUP BY LOWER(TRIM(category)), LOWER(TRIM(tag_value))
        ORDER BY moments_cnt DESC, assets_cnt DESC, LOWER(TRIM(tag_value)) ASC
        """
    )
    for cat, val, acnt, mcnt in cur.fetchall():
        c_key = cat or "activity"
        bucket = by_cat_lc.setdefault(c_key, {})
        bucket[val.lower()] = {
            "tag_value": val,
            "assets": int(acnt or 0),
            "moments": int(mcnt or 0),
        }
    return {c_key: list(items.values()) for c_key, items in by_cat_lc.items()}


def _merge_tag_lists(existing_tags: list[dict], incoming_tags: list[dict], removed_lc: set[str]) -> tuple[list[dict], int]:
    """Merge existing DB tags with incoming UI tags, keeping featured orthogonal to descriptive tags."""
    merged_by_val: dict[tuple[bool, str], dict] = {}
    ordered_keys: list[tuple[bool, str]] = []
    preserved_existing = 0
    incoming_keys = {(t["category"] == "featured", t["tag_value"].lower()) for t in incoming_tags}

    for et in existing_tags:
        val_clean = (et.get("tag_value") or "").strip()
        val_lc = val_clean.lower()
        cat_lc = str(et.get("category") or "").strip().lower()
        is_feat = cat_lc == "featured"
        if not val_lc or (not is_feat and val_lc in removed_lc):
            continue
        k = (is_feat, val_lc)
        if k not in merged_by_val:
            merged_by_val[k] = {
                "category": et["category"],
                "tag_value": et["tag_value"],
                "include_in_name": bool(et.get("include_in_name", True)),
            }
            ordered_keys.append(k)
            if k not in incoming_keys:
                preserved_existing += 1

    for nt in incoming_tags:
        k = (nt["category"] == "featured", nt["tag_value"].lower())
        merged_by_val[k] = {
            "category": nt["category"],
            "tag_value": nt["tag_value"],
            "include_in_name": bool(nt.get("include_in_name", True)),
        }
        if k not in ordered_keys:
            ordered_keys.append(k)

    return [merged_by_val[k] for k in ordered_keys], preserved_existing


@router.post("/memories/tags/dedup")
def dedup_moment_tags_endpoint():
    """Deduplicate moment_tags rows across categories and enforce unique tag values per Moment/asset."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            removed_schema = _ensure_moment_tag_tables(cur)
            removed = removed_schema + _media_mod._dedup_moment_tags_table(cur)
            remaining = cur.execute("SELECT COUNT(*) FROM moment_tags").fetchone()[0]
            conn.commit()
            return {"ok": True, "removed_duplicates": int(removed), "remaining_rows": int(remaining or 0)}
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/tags/save")
def save_moment_tags(req: SaveMomentTagsRequest):
    """Record Moment/asset tags & tagging session in media_organizer.db, merging existing + new DB tags."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    m_name = (req.moment_name or "").strip()
    if not m_name and not (req.asset_ids or []):
        return {"ok": False, "error": "moment_name or asset_ids is required"}


    clean_tags = _normalize_unique_moment_tags(req.tags or [])
    raw_removed_lc = {
        re.sub(r"\s+", " ", (rt or "").strip()).lower()
        for rt in (req.removed_tags or [])
        if (rt or "").strip()
    }
    incoming_lc = {t["tag_value"].lower() for t in clean_tags if t["category"] != "featured"}
    incoming_feat_lc = {t["tag_value"].lower() for t in clean_tags if t["category"] == "featured"}
    incoming_any_lc = incoming_lc | incoming_feat_lc
    removed_lc = raw_removed_lc - incoming_lc

    clean_aids: list[str] = []
    seen_aids: set[str] = set()
    for raw_id in req.asset_ids or []:
        s = (raw_id or "").strip()
        if s and s not in seen_aids:
            seen_aids.add(s)
            clean_aids.append(s)

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            _ensure_moment_tag_tables(cur)

            if req.is_asset_level:
                moment_is_tagged = _is_moment_tagged(cur, m_name)
                if not clean_aids:
                    return {"ok": False, "error": "asset_ids is required for asset-level tagging"}
                feat_removed_lc = (
                    (raw_removed_lc - incoming_feat_lc)
                    if moment_is_tagged
                    else (raw_removed_lc - incoming_any_lc)
                )
                removed_lc_for_asset = (
                    (raw_removed_lc - incoming_feat_lc)
                    if moment_is_tagged
                    else (raw_removed_lc - incoming_any_lc)
                )
                for off in range(0, len(clean_aids), 400):
                    chunk_ids = clean_aids[off : off + 400]
                    ph_ids = ",".join("?" for _ in chunk_ids)
                    if feat_removed_lc:
                        ph_rem = ",".join("?" for _ in feat_removed_lc)
                        sorted_rem = sorted(feat_removed_lc)
                        if moment_is_tagged:
                            cur.execute(
                                f"""
                                DELETE FROM moment_tags
                                WHERE asset_id IN ({ph_ids})
                                  AND LOWER(COALESCE(category, '')) = 'featured'
                                  AND LOWER(tag_value) IN ({ph_rem})
                                """,
                                [*chunk_ids, *sorted_rem],
                            )
                        else:
                            cur.execute(
                                f"""
                                DELETE FROM moment_tags
                                WHERE asset_id IN ({ph_ids})
                                  AND LOWER(tag_value) IN ({ph_rem})
                                """,
                                [*chunk_ids, *sorted_rem],
                            )

                existing_map = _media_mod._load_per_asset_tags_map(cur, clean_aids)
                for aid in clean_aids:
                    existing_aid_tags = existing_map.get(aid, [])
                    if moment_is_tagged:
                        kept_non_feat = [
                            t for t in existing_aid_tags
                            if str(t.get("category") or "").lower() != "featured"
                        ]
                        existing_feat = [
                            t for t in existing_aid_tags
                            if str(t.get("category") or "").lower() == "featured"
                            and str(t.get("tag_value") or "").lower() not in removed_lc
                        ]
                        incoming_feat = [t for t in clean_tags if t["category"] == "featured"]
                        final_feat = (
                            _merge_tag_lists(existing_feat, incoming_feat, set())[0]
                            if req.merge_existing
                            else incoming_feat
                        )
                        aid_tags = kept_non_feat + final_feat
                        cur.execute(
                            "DELETE FROM moment_tags WHERE asset_id = ? AND LOWER(COALESCE(category, '')) = 'featured'",
                            (aid,),
                        )
                        for t in final_feat:
                            cur.execute(
                                """
                                INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                                VALUES (?, ?, 'featured', ?, ?, NULL, datetime('now'))
                                """,
                                (m_name, aid, t["tag_value"], 1 if t.get("include_in_name") else 0),
                            )
                    else:
                        aid_tags = (
                            _merge_tag_lists(existing_aid_tags, clean_tags, removed_lc_for_asset)[0]
                            if req.merge_existing
                            else clean_tags
                        )
                        cur.execute("DELETE FROM moment_tags WHERE asset_id = ?", (aid,))
                        for t in aid_tags:
                            cur.execute(
                                """
                                INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                                VALUES (?, ?, ?, ?, ?, NULL, datetime('now'))
                                """,
                                (
                                    m_name,
                                    aid,
                                    t["category"],
                                    t["tag_value"],
                                    1 if t["include_in_name"] else 0,
                                ),
                            )
                    _media_mod._sync_asset_metadata_json(cur, aid, m_name, aid_tags, session_id=None)

                tag_db_counts = _compute_tag_db_counts(cur)
                tag_catalog = _compute_tag_catalog_by_category(cur)
                conn.commit()
                first_aid = clean_aids[0]
                first_tags = _media_mod._load_per_asset_tags_map(cur, [first_aid]).get(first_aid, [])
                saved_asset_feat_cnt = sum(1 for t in first_tags if str(t.get("category") or "").lower() == "featured")
                if m_name:
                    row_saved = _fetch_moment_summary_tag_rows(cur, m_name)
                    first_tags = _merge_tag_lists(first_tags, row_saved, set())[0]
                return {
                    "ok": True,
                    "moment_name": m_name,
                    "session_id": 0,
                    "apply_to_folder_name": False,
                    "composed_name": "",
                    "tags_saved": saved_asset_feat_cnt if moment_is_tagged else len(first_tags),
                    "assets_tagged": len(clean_aids),
                    "removed_count": len(removed_lc),
                    "saved_tags": first_tags,
                    "tag_db_counts": tag_db_counts,
                    "tag_catalog_by_category": tag_catalog,
                    "metadata_summary": _media_mod._format_metadata_summary_str(first_tags),
                }

            # Moment-level save: 'featured' category applies ONLY to assets, never to Moment-level tags
            clean_tags = [t for t in clean_tags if t["category"] != "featured"]
            incoming_lc = {t["tag_value"].lower() for t in clean_tags}

            if (not clean_aids or req.include_all_moment_assets) and m_name:
                for aid in _collect_moment_asset_ids(cur, m_name):
                    if aid and aid not in seen_aids:
                        seen_aids.add(aid)
                        clean_aids.append(aid)

            target_ids_for_rows = ["", *clean_aids] if m_name else list(clean_aids)
            removed_count = 0
            if removed_lc and target_ids_for_rows:
                ph_rem = ",".join("?" for _ in removed_lc)
                sorted_rem = sorted(removed_lc)
                for off in range(0, len(target_ids_for_rows), 400):
                    chunk_ids = target_ids_for_rows[off : off + 400]
                    ph_ids = ",".join("?" for _ in chunk_ids)
                    if m_name:
                        cur.execute(
                            f"""
                            DELETE FROM moment_tags
                            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                              AND asset_id IN ({ph_ids})
                              AND LOWER(COALESCE(category, '')) != 'featured'
                              AND LOWER(tag_value) IN ({ph_rem})
                            """,
                            [m_name, *chunk_ids, *sorted_rem],
                        )
                    else:
                        cur.execute(
                            f"""
                            DELETE FROM moment_tags
                            WHERE asset_id IN ({ph_ids})
                              AND LOWER(COALESCE(category, '')) != 'featured'
                              AND LOWER(tag_value) IN ({ph_rem})
                            """,
                            [*chunk_ids, *sorted_rem],
                        )
                    removed_count += cur.rowcount or 0

            existing_by_aid: dict[str, list[dict]] = {}
            all_target_existing: list[dict] = []
            if req.merge_existing and target_ids_for_rows:
                for off in range(0, len(target_ids_for_rows), 400):
                    chunk_ids = target_ids_for_rows[off : off + 400]
                    ph_ids = ",".join("?" for _ in chunk_ids)
                    if m_name:
                        cur.execute(
                            f"""
                            SELECT asset_id, category, tag_value, include_in_name
                            FROM moment_tags
                            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                              AND asset_id IN ({ph_ids})
                            ORDER BY id ASC
                            """,
                            [m_name, *chunk_ids],
                        )
                    else:
                        cur.execute(
                            f"""
                            SELECT asset_id, category, tag_value, include_in_name
                            FROM moment_tags
                            WHERE asset_id IN ({ph_ids})
                            ORDER BY id ASC
                            """,
                            chunk_ids,
                        )
                    for row_aid, cat, val, inc in cur.fetchall():
                        item = {
                            "category": (cat or "").strip().lower(),
                            "tag_value": re.sub(r"\s+", " ", (val or "").strip()),
                            "include_in_name": bool(inc),
                        }
                        if not item["tag_value"] or (item["category"] != "featured" and item["tag_value"].lower() in removed_lc):
                            continue
                        existing_by_aid.setdefault(row_aid or "", []).append(item)
                        all_target_existing.append(item)

                # Also fold in active flags stored in each asset's unified JSON metadata construct
                for aid in clean_aids:
                    meta_items = _media_mod._read_asset_metadata_tags(cur, aid)
                    for m_item in meta_items:
                        if m_item["category"] != "featured" and m_item["tag_value"].lower() in removed_lc:
                            continue
                        existing_by_aid.setdefault(aid, []).append(m_item)
                        all_target_existing.append(m_item)

                session_tags, merged_existing_count = _merge_tag_lists(all_target_existing, clean_tags, removed_lc)
            else:
                session_tags = clean_tags
                merged_existing_count = 0

            composed = (req.composed_name or "").strip()
            if req.apply_to_folder_name:
                target_ref = composed or m_name
                session_tags = _reconcile_include_in_name_with_folder(session_tags, target_ref, has_named_session=True)
                clean_tags = _reconcile_include_in_name_with_folder(clean_tags, target_ref, has_named_session=True)

            cur.execute(
                """
                INSERT INTO moment_tag_sessions
                    (moment_name, apply_to_folder_name, composed_name, selected_tags_json, asset_count, notes)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    m_name,
                    1 if req.apply_to_folder_name else 0,
                    composed if req.apply_to_folder_name else None,
                    json.dumps(session_tags),
                    len(clean_aids),
                    (req.notes or "").strip() or None,
                ),
            )
            session_id = int(cur.lastrowid)

            # Update selected asset rows (merging per-asset existing DB tags when merge_existing=True)
            for aid in clean_aids:
                aid_tags = (
                    _merge_tag_lists(existing_by_aid.get(aid, []), clean_tags, removed_lc)[0]
                    if req.merge_existing
                    else clean_tags
                )
                if req.apply_to_folder_name:
                    aid_tags = _reconcile_include_in_name_with_folder(aid_tags, composed or m_name, has_named_session=True)
                cur.execute(
                    "DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) AND asset_id = ? AND LOWER(COALESCE(category, '')) != 'featured'",
                    (m_name, aid),
                )
                for t in aid_tags:
                    if t["category"] == "featured":
                        continue
                    cur.execute(
                        """
                        INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                        """,
                        (
                            m_name,
                            aid,
                            t["category"],
                            t["tag_value"],
                            1 if t["include_in_name"] else 0,
                            session_id,
                        ),
                    )
                _media_mod._sync_asset_metadata_json(cur, aid, m_name, aid_tags, session_id)

            # Recompute Moment-level summary rows (asset_id = '') honoring latest checked flags & folder name
            cur.execute(
                """
                SELECT category, tag_value, include_in_name
                FROM moment_tags
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                  AND asset_id != ''
                  AND LOWER(COALESCE(category, '')) != 'featured'
                ORDER BY id ASC
                """,
                (m_name,),
            )
            remaining_asset_tags = [
                {
                    "category": (r[0] or "").strip().lower(),
                    "tag_value": re.sub(r"\s+", " ", (r[1] or "").strip()),
                    "include_in_name": bool(r[2]),
                }
                for r in cur.fetchall()
                if (r[1] or "").strip()
            ]
            if req.merge_existing:
                moment_summary_tags, _ = _merge_tag_lists(
                    existing_by_aid.get("", []) + remaining_asset_tags,
                    clean_tags,
                    removed_lc,
                )
            else:
                moment_summary_tags, _ = _merge_tag_lists(remaining_asset_tags, clean_tags, removed_lc)
            if req.apply_to_folder_name:
                moment_summary_tags = _reconcile_include_in_name_with_folder(
                    moment_summary_tags, composed or m_name, has_named_session=True
                )

            cur.execute(
                "DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) AND asset_id = ''",
                (m_name,),
            )
            for t in moment_summary_tags:
                cur.execute(
                    """
                    INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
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
            moment_union_tags = _media_mod._sync_moment_folder_metadata_json(
                cur,
                m_name,
                session_id,
                asset_ids_hint=clean_aids,
                extra_union_tags=moment_summary_tags,
            )

            saved_tags_out = _fetch_moment_summary_tag_rows(cur, m_name)
            saved_tags_out = _reconcile_include_in_name_with_folder(
                saved_tags_out,
                composed or m_name if req.apply_to_folder_name else m_name,
                has_named_session=bool(req.apply_to_folder_name),
            )

            row_ts = cur.execute(
                "SELECT created_at_utc FROM moment_tag_sessions WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            tag_db_counts = _compute_tag_db_counts(cur)
            tag_catalog_by_category = _compute_tag_catalog_by_category(cur)
            metadata_struct = _media_mod._build_tag_metadata_struct(saved_tags_out, session_id=session_id, moment_name=m_name)
            metadata_summary = _media_mod._format_metadata_summary_str(session_tags or saved_tags_out)
            pipeline_reset_info = None
            if req.reset_pipeline:
                pipeline_reset_info = _media_mod._reset_moment_pipeline_to_m100(
                    cur,
                    [m_name],
                    m_name,
                    event_asset_ids=clean_aids,
                )
            if req.has_subevents is not None:
                eff_nm = composed or m_name if req.apply_to_folder_name else m_name
                _set_moment_has_subevents(cur, eff_nm, bool(req.has_subevents), event_total_assets=len(clean_aids))
            conn.commit()
            return {
                "ok": True,
                "session_id": session_id,
                "moment_name": m_name,
                "apply_to_folder_name": bool(req.apply_to_folder_name),
                "composed_name": composed if req.apply_to_folder_name else "",
                "tags_saved": len(saved_tags_out),
                "assets_tagged": len(clean_aids),
                "merged_existing_count": merged_existing_count,
                "removed_count": removed_count,
                "saved_tags": saved_tags_out,
                "metadata_summary": metadata_summary,
                "metadata_struct": metadata_struct,
                "created_at_utc": row_ts[0] if row_ts else "",
                "tag_db_counts": tag_db_counts,
                "tag_catalog_by_category": tag_catalog_by_category,
                "moment_tags_union": moment_union_tags,
                "moment_paradigm_confirmed": bool(moment_union_tags),
                "pipeline_reset": pipeline_reset_info,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


