"""Top Rated Assets, Unassigned Nearby & Historical Featured Assets endpoints (extracted from all_groupings.py)."""

import sqlite3
import time
from datetime import datetime

from fastapi import APIRouter

router = APIRouter()

from backend.routers.media_modules.media_core import MEDIA_DB_PATH


_TOP_RATED_CACHE_TTL = 300.0
_top_rated_assets_cache: dict = {
    "ts": 0.0,
    "rows": None,
    "people_rows": None,
    "face_stats": None,
    "people_counts": None,
}


def _is_personal_asset(item: dict) -> bool:
    return item.get("pipeline_version") == "personal" or bool(item.get("personal_album"))


def _exact_dup_key(item: dict) -> tuple[str, int, int, float] | None:
    """Return exact-duplicate key `(YYYY-MM-DD HH:MM:SS, width, height, score_4dp)` or None if incomplete."""
    dt = str(item.get("date_created_utc") or "").strip()[:19]
    try:
        w = int(item.get("width") or 0)
        h = int(item.get("height") or 0)
    except (TypeError, ValueError):
        return None
    if len(dt) < 19 or w <= 0 or h <= 0:
        return None
    try:
        sc = round(float(item.get("score_normalized") or 0.0), 4)
    except (TypeError, ValueError):
        sc = 0.0
    return (dt, w, h, sc)


def _collapse_exact_duplicates(
    rows: list[dict],
    v5_bound_aids: set[str] | None = None,
) -> tuple[list[dict], int]:
    """Collapse exact-duplicate rows preserving rank order and preferring v5-bound representatives."""
    bound_set = v5_bound_aids or set()
    groups: dict[tuple[str, int, int, float], list[dict]] = {}
    order: list[tuple[str, int, int, float] | dict] = []
    for it in rows:
        k = _exact_dup_key(it)
        if k is None:
            order.append(it)
            continue
        if k not in groups:
            groups[k] = [it]
            order.append(k)
        else:
            groups[k].append(it)

    out: list[dict] = []
    for entry in order:
        if isinstance(entry, dict):
            out.append(entry)
            continue
        grp = groups[entry]
        if len(grp) == 1:
            out.append(grp[0])
            continue
        rep = next((g for g in grp if g.get("asset_id") in bound_set), grp[0])
        out.append(
            {
                **rep,
                "duplicate_count": len(grp),
                "duplicate_asset_ids": [str(g.get("asset_id") or "") for g in grp],
                "duplicate_filenames": [str(g.get("original_filename") or "") for g in grp[:8]],
            }
        )
    return out, max(0, len(rows) - len(out))


def _find_next_unfeatured_from_rows(
    rows: list[dict],
    sort_by: str = "score",
    hide_personal: bool = True,
) -> dict | None:
    """Return the first ranked asset not yet in v4 Featured (and not Personal when `hide_personal` is True)."""
    use_people = (sort_by or "").strip().lower() == "people"
    for item in rows:
        if item.get("pipeline_version") == "v4":
            continue
        if hide_personal and _is_personal_asset(item):
            continue
        return {
            "rank": item.get("people_rank", item["rank"]) if use_people else item["rank"],
            "asset_id": item["asset_id"],
            "original_filename": item["original_filename"],
            "score_normalized": item["score_normalized"],
            "people_rank_score": item.get("people_rank_score"),
            "has_faces": bool(item.get("has_faces")),
            "recognized_people": item.get("recognized_people") or [],
            "moment_name": item.get("subevent") or item.get("organizer_moment_name") or item.get("moment_name"),
            "pipeline_version": item.get("pipeline_version"),
            "pipeline_label": item.get("pipeline_label"),
        }
    return None


def _find_next_unpublished_hfp_from_rows(hfp_rows: list[dict]) -> dict | None:
    """Return the first Historical Featured Photos / People Selection asset not yet published or v4/Personal."""
    for item in hfp_rows:
        if item.get("pipeline_version") in ("v4", "personal"):
            continue
        if str(item.get("organizer_moment_status") or "").strip().upper().startswith("M500"):
            continue
        return {
            "rank": item["rank"],
            "asset_id": item["asset_id"],
            "original_filename": item["original_filename"],
            "score_normalized": item["score_normalized"],
            "moment_name": item.get("subevent") or item.get("organizer_moment_name") or item.get("moment_name"),
            "pipeline_version": item.get("pipeline_version"),
            "pipeline_label": item.get("pipeline_label"),
            "featured_folders": item.get("featured_folders") or [],
        }
    return None


@router.get("/planner/top-rated-next-unfeatured")
def get_top_rated_next_unfeatured(refresh: bool = False, sort_by: str = "score", hide_personal: bool = True):
    """Lightweight check for the first ranked asset not yet Featured (v4), optionally skipping Personal."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    sort_mode = "people" if (sort_by or "").strip().lower() == "people" else "score"
    now_ts = time.time()
    cached_rows = (
        _top_rated_assets_cache.get("people_rows")
        if sort_mode == "people"
        else _top_rated_assets_cache.get("rows")
    )
    if not refresh and cached_rows is not None and (now_ts - float(_top_rated_assets_cache.get("ts") or 0.0) <= _TOP_RATED_CACHE_TTL):
        return {
            "ok": True,
            "sort_by": sort_mode,
            "next_unfeatured_asset": _find_next_unfeatured_from_rows(
                cached_rows, sort_by=sort_mode, hide_personal=hide_personal
            ),
        }

    # If People sort is requested on cold cache, warm the unified cache once so People ranking is exact
    if sort_mode == "people":
        warm = get_top_rated_assets_status(
            limit=1, sort_by="people", hide_personal=hide_personal, refresh=refresh
        )
        if not warm.get("ok"):
            return {"ok": False, "error": warm.get("error") or "Failed to load people ranking"}
        return {
            "ok": True,
            "sort_by": "people",
            "next_unfeatured_asset": (warm.get("summary") or {}).get("next_unfeatured_asset"),
        }

    try:
        conn = sqlite3.connect(str(MEDIA_DB_PATH), timeout=30)
        try:
            cur = conn.cursor()
            from backend.routers.media_modules.photos_library import _ensure_organizer_library_tables

            _ensure_organizer_library_tables(cur)
            has_zasset = bool(
                cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ZASSET' LIMIT 1").fetchone()
            )
            zasset_join = "LEFT JOIN ZASSET z ON z.ZUUID = v.asset_id" if has_zasset else ""
            zasset_where = "COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND " if has_zasset else ""

            feat_ids = {
                str(r[0]).strip()
                for r in cur.execute(
                    """
                    SELECT DISTINCT moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND moa.is_folder = 0
                      AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'
                      AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN (
                          '', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets'
                      )
                      AND (moa.parent_folder_name = 'Featured' OR moa.parent_folder_name LIKE 'Featured/%')
                    """
                ).fetchall()
                if r[0]
            }
            try:
                pers_ids = {
                    str(r[0]).strip()
                    for r in cur.execute(
                        "SELECT asset_id FROM personal_library_routing WHERE TRIM(COALESCE(asset_id, '')) != ''"
                    ).fetchall()
                    if r[0]
                }
            except sqlite3.OperationalError:
                pers_ids = set()
            ig_ids = {
                str(r[0]).strip()
                for r in cur.execute(
                    """
                    SELECT DISTINCT moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE COALESCE(moa.is_folder, 0) = 0
                      AND LOWER(TRIM(COALESCE(moa.album_name, ''))) = 'ignore'
                    """
                ).fetchall()
                if r[0]
            }

            cur.execute(
                f"""
                SELECT v.asset_id, v.original_filename, ROUND(v.score_normalized, 4), a.MomentsAlbumName
                FROM ranked_assets_view v
                LEFT JOIN assets a ON a.asset_id = v.asset_id
                {zasset_join}
                WHERE {zasset_where}COALESCE(a.removed_from_source, 0) = 0
                ORDER BY v.score_normalized DESC, v.date_created_utc ASC
                """
            )
            rank = 0
            next_asset = None
            for aid, fn, sc, mom in cur:
                aid_str = str(aid or "").strip()
                if aid_str in ig_ids:
                    continue
                rank += 1
                if aid_str not in feat_ids and (not hide_personal or aid_str not in pers_ids):
                    next_asset = {
                        "rank": rank,
                        "asset_id": aid_str,
                        "original_filename": str(fn or ""),
                        "score_normalized": float(sc or 0.0),
                        "moment_name": str(mom).strip() if mom else None,
                        "pipeline_version": None,
                        "pipeline_label": None,
                    }
                    break
            return {"ok": True, "next_unfeatured_asset": next_asset}
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/planner/top-rated-assets")
def get_top_rated_assets_status(
    limit: int = 100,
    offset: int = 0,
    filter_status: str = "all",
    pipeline_filter: str = "all",
    stage_filter: str = "all",
    search: str = "",
    sort_by: str = "score",
    face_filter: str = "all",
    person: str = "",
    orientation: str = "all",
    hide_personal: bool = True,
    collapse_duplicates: bool = True,
    refresh: bool = False,
):
    """Return top-rated assets ordered by score_normalized or People Rank with Event, Face, and Shutterfly status."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    now_ts = time.time()
    cached_rows = _top_rated_assets_cache.get("rows")
    cached_people_rows = _top_rated_assets_cache.get("people_rows")
    if (
        refresh
        or cached_rows is None
        or cached_people_rows is None
        or (now_ts - float(_top_rated_assets_cache.get("ts") or 0.0) > _TOP_RATED_CACHE_TTL)
    ):
        try:
            conn = sqlite3.connect(str(MEDIA_DB_PATH), timeout=30)
            try:
                cur = conn.cursor()
                from backend.routers.media_modules.moment_tags import _ensure_subevent_schema
                from backend.routers.media_modules.photos_library import _ensure_organizer_library_tables

                _ensure_organizer_library_tables(cur)
                _ensure_subevent_schema(cur)
                cm_cols_tr = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                cm_pv_expr = "COALESCE(cm.pipeline_version, '')" if "pipeline_version" in cm_cols_tr else "''"
                cm_a_pv_expr = "COALESCE(cm_a.pipeline_version, '')" if "pipeline_version" in cm_cols_tr else "''"
                has_zasset = bool(
                    cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ZASSET' LIMIT 1").fetchone()
                )
                zasset_join = "LEFT JOIN ZASSET z ON z.ZUUID = v.asset_id" if has_zasset else ""
                zasset_where = "COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND " if has_zasset else ""
                zasset_dim_expr = (
                    "COALESCE(z.ZWIDTH, 0) AS z_width, COALESCE(z.ZHEIGHT, 0) AS z_height"
                    if has_zasset
                    else "0 AS z_width, 0 AS z_height"
                )

                sql = f"""
                WITH org_moments AS (
                    SELECT
                        LOWER(TRIM(moa.album_name)) AS moment_key,
                        COALESCE(cm.moment_name, MAX(TRIM(moa.album_name))) AS organizer_moment_name,
                        MAX(COALESCE(cm.has_subevents, 0)) AS is_umbrella,
                        MAX(NULLIF(TRIM(cm.parent_moment_name), '')) AS parent_moment_name,
                        MAX(COALESCE(cm.manually_curated, 0)) AS manually_curated,
                        MAX(COALESCE(cm.photos_curated_exists, 0)) AS photos_curated_exists,
                        MAX({cm_pv_expr}) AS cm_pipeline_version,
                        MAX(CASE WHEN moa.parent_folder_name = 'Featured' OR moa.parent_folder_name LIKE 'Featured/%' THEN 1 ELSE 0 END) AS in_featured,
                        MAX(CASE WHEN moa.parent_folder_name = 'Published' THEN 1 ELSE 0 END) AS in_published,
                        MAX(CASE WHEN moa.parent_folder_name = 'Curated' THEN 1 ELSE 0 END) AS in_curated,
                        CASE
                            WHEN MAX(COALESCE(cm.has_subevents, 0)) = 1 THEN
                                COALESCE(NULLIF(TRIM(MAX(cm.memory_stage)), ''), 'M100') || ' (Umbrella)'
                            WHEN NULLIF(TRIM(MAX(cm.memory_stage)), '') IS NOT NULL THEN
                                TRIM(MAX(cm.memory_stage))
                            WHEN MAX(CASE WHEN moa.parent_folder_name = 'Published' THEN 1 ELSE 0 END) = 1 THEN 'M500'
                            WHEN MAX(CASE WHEN moa.parent_folder_name = 'Curated' THEN 1 ELSE 0 END) = 1 THEN 'M400'
                            WHEN MAX(CASE WHEN moa.parent_folder_name = 'ToBeCurated' THEN 1 ELSE 0 END) = 1 THEN 'M200'
                            ELSE 'M100'
                        END AS organizer_moment_status
                    FROM media_organizer_albums moa
                    LEFT JOIN curated_moments cm
                        ON LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(moa.album_name))
                    WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND moa.is_folder = 0
                      AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'
                      AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN (
                          '', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets'
                      )
                    GROUP BY LOWER(TRIM(moa.album_name))
                ),
                org_asset_folders AS (
                    SELECT
                        moaa.asset_id,
                        GROUP_CONCAT(moa.full_path, ' | ') AS media_organizer_folders
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND moa.is_folder = 0
                      AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'
                    GROUP BY moaa.asset_id
                ),
                org_asset_candidates AS (
                    SELECT
                        moaa.asset_id,
                        om.organizer_moment_name,
                        om.organizer_moment_status,
                        om.moment_key,
                        om.is_umbrella,
                        om.parent_moment_name,
                        om.manually_curated,
                        om.photos_curated_exists,
                        om.cm_pipeline_version,
                        om.in_featured,
                        CASE
                            WHEN moa.parent_folder_name = 'Featured' OR moa.parent_folder_name LIKE 'Featured/%' THEN 0
                            WHEN moa.parent_folder_name = 'Published' THEN 1
                            WHEN moa.parent_folder_name = 'Curated' THEN 2
                            WHEN moa.parent_folder_name = 'ToBeCurated' THEN 3
                            WHEN moa.parent_folder_name = 'Moments' THEN 4
                            WHEN moa.parent_folder_name = 'Highrated assets' THEN 5
                            ELSE 6
                        END AS folder_rank
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    JOIN org_moments om ON om.moment_key = LOWER(TRIM(moa.album_name))
                    WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND moa.is_folder = 0
                      AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'

                    UNION ALL

                    SELECT
                        a.asset_id,
                        om.organizer_moment_name,
                        om.organizer_moment_status,
                        om.moment_key,
                        om.is_umbrella,
                        om.parent_moment_name,
                        om.manually_curated,
                        om.photos_curated_exists,
                        om.cm_pipeline_version,
                        om.in_featured,
                        7 AS folder_rank
                    FROM assets a
                    JOIN org_moments om ON om.moment_key = LOWER(TRIM(a.MomentsAlbumName))
                    LEFT JOIN organizer_asset_map oam ON oam.source_asset_id = a.asset_id
                    WHERE COALESCE(a.removed_from_source, 0) = 0
                      AND (
                          oam.organizer_asset_uuid IS NOT NULL
                          OR om.manually_curated = 1
                          OR om.in_curated = 1
                          OR om.in_published = 1
                      )
                ),
                org_asset_best_moment AS (
                    SELECT
                        asset_id,
                        organizer_moment_name,
                        CASE
                            WHEN any_m500_status = 1 THEN 'M500'
                            ELSE organizer_moment_status
                        END AS organizer_moment_status,
                        umbrella_event,
                        subevent,
                        manually_curated,
                        photos_curated_exists,
                        cm_pipeline_version,
                        in_featured
                    FROM (
                        SELECT
                            c.asset_id,
                            c.organizer_moment_name,
                            c.organizer_moment_status,
                            c.manually_curated,
                            c.photos_curated_exists,
                            c.cm_pipeline_version,
                            c.in_featured,
                            MAX(
                                CASE
                                    WHEN UPPER(TRIM(COALESCE(c.organizer_moment_status, ''))) LIKE 'M500%' THEN 1
                                    ELSE 0
                                END
                            ) OVER (PARTITION BY c.asset_id) AS any_m500_status,
                            MAX(
                                CASE
                                    WHEN c.is_umbrella = 1 THEN c.organizer_moment_name
                                    ELSE c.parent_moment_name
                                END
                            ) OVER (PARTITION BY c.asset_id) AS umbrella_event,
                            MAX(
                                CASE
                                    WHEN c.parent_moment_name IS NOT NULL THEN c.organizer_moment_name
                                    ELSE NULL
                                END
                            ) OVER (PARTITION BY c.asset_id) AS subevent,
                            ROW_NUMBER() OVER (
                                PARTITION BY c.asset_id
                                ORDER BY
                                    c.is_umbrella ASC,
                                    CASE WHEN LOWER(TRIM(COALESCE(a.MomentsAlbumName, ''))) = c.moment_key THEN 0 ELSE 1 END ASC,
                                    c.folder_rank ASC,
                                    c.organizer_moment_name ASC
                            ) AS rn
                        FROM org_asset_candidates c
                        LEFT JOIN assets a ON a.asset_id = c.asset_id
                    )
                    WHERE rn = 1
                )
                SELECT
                    v.asset_id,
                    COALESCE(
                        obm.umbrella_event,
                        CASE
                            WHEN cm_a.has_subevents = 1 THEN a.MomentsAlbumName
                            ELSE NULLIF(TRIM(cm_a.parent_moment_name), '')
                        END
                    ) AS umbrella_event,
                    oaf.media_organizer_folders,
                    obm.organizer_moment_status,
                    v.original_filename,
                    ROUND(v.score_normalized, 4) AS score_normalized,
                    v.date_created_utc,
                    v.month,
                    COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device) AS device,
                    a.MomentsAlbumName AS moment_name,
                    COALESCE(
                        obm.subevent,
                        CASE
                            WHEN NULLIF(TRIM(cm_a.parent_moment_name), '') IS NOT NULL THEN a.MomentsAlbumName
                            ELSE NULL
                        END
                    ) AS subevent,
                    a.curated_album,
                    obm.organizer_moment_name,
                    oam.organizer_asset_uuid,
                    COALESCE(obm.photos_curated_exists, cm_a.photos_curated_exists, 0) AS cm_photos_cur_exists,
                    COALESCE(obm.manually_curated, cm_a.manually_curated, 0) AS cm_manually_curated,
                    COALESCE(NULLIF(TRIM(obm.cm_pipeline_version), ''), NULLIF(TRIM({cm_a_pv_expr}), ''), '') AS cm_pipeline_version,
                    COALESCE(obm.in_featured, 0) AS in_featured,
                    {zasset_dim_expr}
                FROM ranked_assets_view v
                LEFT JOIN assets a ON a.asset_id = v.asset_id
                {zasset_join}
                LEFT JOIN organizer_asset_map oam ON oam.source_asset_id = v.asset_id
                LEFT JOIN org_asset_folders oaf ON oaf.asset_id = v.asset_id
                LEFT JOIN org_asset_best_moment obm ON obm.asset_id = v.asset_id
                LEFT JOIN curated_moments cm_a ON LOWER(TRIM(cm_a.moment_name)) = LOWER(TRIM(a.MomentsAlbumName))
                WHERE {zasset_where}COALESCE(a.removed_from_source, 0) = 0
                  AND NOT EXISTS (
                      SELECT 1
                      FROM media_organizer_album_assets moaa_ig
                      JOIN media_organizer_albums moa_ig ON moa_ig.album_pk = moaa_ig.album_pk
                      WHERE moaa_ig.asset_id = v.asset_id
                        AND COALESCE(moa_ig.is_folder, 0) = 0
                        AND LOWER(TRIM(COALESCE(moa_ig.album_name, ''))) = 'ignore'
                  )
                ORDER BY v.score_normalized DESC, v.date_created_utc ASC
                """
                raw = cur.execute(sql).fetchall()
                tr_feat_cat_lc: set[str] = set()
                asset_feat_tags_by_aid: dict[str, list[str]] = {}
                try:
                    for ft_aid, ft_val in cur.execute(
                        "SELECT TRIM(COALESCE(asset_id, '')), TRIM(tag_value) FROM moment_tags WHERE LOWER(COALESCE(category, '')) = 'featured' AND TRIM(COALESCE(tag_value, '')) != ''"
                    ).fetchall():
                        if ft_val:
                            tr_feat_cat_lc.add(str(ft_val).strip().lower())
                            if ft_aid:
                                lst = asset_feat_tags_by_aid.setdefault(str(ft_aid), [])
                                if str(ft_val) not in lst:
                                    lst.append(str(ft_val))
                except sqlite3.OperationalError:
                    pass
                published_asset_ids: set[str] = set()
                try:
                    for (p_aid,) in cur.execute(
                        "SELECT DISTINCT asset_uuid FROM publications WHERE TRIM(COALESCE(asset_uuid, '')) != ''"
                    ).fetchall():
                        if p_aid:
                            published_asset_ids.add(str(p_aid).strip())
                except sqlite3.OperationalError:
                    pass
                personal_by_aid: dict[str, tuple[str, str]] = {}
                try:
                    for pr_aid, pr_alb, pr_st in cur.execute(
                        "SELECT asset_id, album_name, status FROM personal_library_routing WHERE TRIM(COALESCE(asset_id, '')) != ''"
                    ).fetchall():
                        if pr_aid and pr_alb:
                            personal_by_aid[str(pr_aid).strip()] = (str(pr_alb).strip(), str(pr_st or "queued").strip())
                except sqlite3.OperationalError:
                    pass
                from .db_helpers import load_asset_face_maps, load_shutterfly_url_maps
                from .tag_helpers import _compute_people_rank_score

                scanned_map, faces_by_aid = load_asset_face_maps(conn, db_path=MEDIA_DB_PATH)
                moment_sf_url_by_lc, asset_sf_url_by_aid = load_shutterfly_url_maps(
                    conn, db_path=MEDIA_DB_PATH
                )

                scanned_total = 0
                with_faces_total = 0
                named_total = 0
                unnamed_total = 0
                people_counts_map: dict[str, dict] = {}
                parsed: list[dict] = []
                for idx_r, r in enumerate(raw, 1):
                    aid, umb, folders, org_stat, fn, sc, dt_s, mo, dev, mom, sub, cur_alb, org_mom, org_uuid, cm_pce, cm_mc, cm_pv, in_feat, zw, zh = r
                    aid_str = str(aid or "").strip()
                    sc_f = float(sc or 0.0)
                    eff_org_stat = "M500" if (aid_str and aid_str in published_asset_ids) else (str(org_stat).strip() if org_stat else None)
                    has_any_moment = bool(mom or org_mom or umb or sub)
                    feat_parts = [
                        part.strip()
                        for part in str(folders or "").split("|")
                        if part.strip().startswith("Featured/") or part.strip() == "Featured"
                    ]
                    asset_in_featured = bool(feat_parts)
                    p_alb_info = personal_by_aid.get(aid_str)
                    p_alb = p_alb_info[0] if p_alb_info else None
                    p_st = p_alb_info[1] if p_alb_info else None
                    has_asset_feat = False
                    has_moment_feat = False
                    for fp_part in feat_parts:
                        if fp_part.startswith("Featured/"):
                            sub_alb = fp_part[len("Featured/"):].strip().lower()
                            if sub_alb in tr_feat_cat_lc:
                                has_asset_feat = True
                            else:
                                has_moment_feat = True
                        else:
                            has_moment_feat = True
                    f_kind = (
                        "both"
                        if (has_asset_feat and has_moment_feat)
                        else ("asset" if has_asset_feat else ("moment" if has_moment_feat else None))
                    )
                    if p_alb and not asset_in_featured:
                        p_ver, p_lbl = "personal", "🔒 Personal"
                    elif not has_any_moment:
                        p_ver, p_lbl = None, None
                    elif asset_in_featured:
                        p_ver, p_lbl = "v4", "v4 · Featured DB"
                    elif not org_mom and not int(cm_mc or 0):
                        p_ver, p_lbl = "v1", "v1 · All-Media"
                    elif int(cm_pce or 0) == 1:
                        p_ver, p_lbl = "v2", "v2 · Media Organizer Lib"
                    else:
                        p_ver, p_lbl = "v3", "v3 · Media Organizer DB"

                    w_int = int(zw or 0)
                    h_int = int(zh or 0)
                    if w_int > 0 and h_int > 0:
                        if h_int > w_int:
                            item_orient = "portrait"
                        elif w_int > h_int:
                            item_orient = "landscape"
                        else:
                            item_orient = "square"
                    else:
                        item_orient = "unknown"

                    scan_info = scanned_map.get(aid_str)
                    face_scanned = scan_info is not None
                    ss_fc = scan_info[0] if scan_info else 0
                    fb = faces_by_aid.get(aid_str)
                    fc = max(ss_fc, int(fb["face_count"]) if fb else 0)
                    named_objs = (
                        sorted(fb["named_map"].values(), key=lambda x: x["name"].lower())
                        if fb
                        else []
                    )
                    rec_people = [x["name"] for x in named_objs]
                    named_cnt = len(rec_people)
                    has_faces = fc > 0 or named_cnt > 0
                    avg_qual = (
                        round(fb["qual_sum"] / fb["qual_n"], 4)
                        if (fb and fb["qual_n"] > 0)
                        else 0.0
                    )
                    pr_score = _compute_people_rank_score(
                        sc_f,
                        {
                            "face_count": fc,
                            "named_face_count": named_cnt,
                            "avg_face_quality": avg_qual,
                            "smiling_face_count": 0,
                            "closed_eyes_count": 0,
                        },
                    )

                    if face_scanned:
                        scanned_total += 1
                    if has_faces:
                        with_faces_total += 1
                        if named_cnt > 0:
                            named_total += 1
                            for p_nm in rec_people:
                                p_lc = p_nm.lower()
                                ent = people_counts_map.setdefault(p_lc, {"name": p_nm, "count": 0})
                                ent["count"] += 1
                        else:
                            unnamed_total += 1

                    sf_url = ""
                    sf_scope = ""
                    sf_label = ""
                    a_sf_hit = asset_sf_url_by_aid.get(aid_str)
                    if a_sf_hit:
                        sf_url, sf_label = a_sf_hit
                        sf_scope = "asset"
                    else:
                        for cand_mom in (sub, org_mom, mom):
                            cand_s = str(cand_mom or "").strip()
                            if cand_s:
                                m_sf_hit = moment_sf_url_by_lc.get(cand_s.lower())
                                if m_sf_hit:
                                    sf_url, sf_label = m_sf_hit
                                    sf_scope = "moment"
                                    break

                    parsed.append(
                        {
                            "rank": idx_r,
                            "score_rank": idx_r,
                            "people_rank": idx_r,
                            "asset_id": aid_str,
                            "umbrella_event": str(umb).strip() if umb else None,
                            "media_organizer_folders": str(folders).strip() if folders else None,
                            "organizer_moment_status": eff_org_stat,
                            "original_filename": str(fn or ""),
                            "score_normalized": sc_f,
                            "people_rank_score": pr_score,
                            "date_created_utc": str(dt_s or "")[:19],
                            "month": str(mo or ""),
                            "device": str(dev or ""),
                            "moment_name": str(mom).strip() if mom else None,
                            "subevent": str(sub).strip() if sub else None,
                            "curated_album": str(cur_alb).strip() if cur_alb else None,
                            "organizer_moment_name": str(org_mom).strip() if org_mom else None,
                            "organizer_asset_uuid": str(org_uuid).strip() if org_uuid else None,
                            "pipeline_version": p_ver,
                            "pipeline_label": p_lbl,
                            "featured_kind": f_kind,
                            "asset_featured_tags": asset_feat_tags_by_aid.get(aid_str, []),
                            "personal_album": p_alb,
                            "personal_status": p_st,
                            "face_scanned": face_scanned,
                            "face_count": fc,
                            "named_face_count": named_cnt,
                            "recognized_people": rec_people,
                            "matched_people_details": named_objs,
                            "avg_face_quality": avg_qual,
                            "has_faces": has_faces,
                            "width": w_int,
                            "height": h_int,
                            "orientation": item_orient,
                            "shutterfly_url": sf_url,
                            "shutterfly_scope": sf_scope,
                            "shutterfly_label": sf_label,
                        }
                    )

                people_rows = sorted(
                    parsed,
                    key=lambda x: (
                        -(1 if x["has_faces"] else 0),
                        -float(x["people_rank_score"]),
                        -float(x["score_normalized"]),
                        str(x["date_created_utc"] or "9999"),
                    ),
                )
                for p_idx, p_item in enumerate(people_rows, 1):
                    p_item["people_rank"] = p_idx

                people_counts_sorted = sorted(
                    people_counts_map.values(),
                    key=lambda x: (-int(x["count"]), x["name"].lower()),
                )

                cached_rows = parsed
                cached_people_rows = people_rows
                _top_rated_assets_cache["ts"] = now_ts
                _top_rated_assets_cache["rows"] = cached_rows
                _top_rated_assets_cache["people_rows"] = cached_people_rows
                _top_rated_assets_cache["face_stats"] = {
                    "scanned_total": scanned_total,
                    "with_faces_total": with_faces_total,
                    "named_total": named_total,
                    "unnamed_total": unnamed_total,
                }
                _top_rated_assets_cache["people_counts"] = people_counts_sorted
            finally:
                conn.close()
        except Exception as e:
            return {"ok": False, "error": str(e)}

    face_stats = _top_rated_assets_cache.get("face_stats") or {
        "scanned_total": 0,
        "with_faces_total": 0,
        "named_total": 0,
        "unnamed_total": 0,
    }
    people_counts_out = _top_rated_assets_cache.get("people_counts") or []

    sort_mode = "people" if (sort_by or "").strip().lower() == "people" else "score"
    source_rows = cached_people_rows if sort_mode == "people" else cached_rows

    bad_date_map: dict[str, dict] = {}
    try:
        from .v5_date_overrides import load_bad_date_overrides_map

        bd_conn = sqlite3.connect(f"file:{MEDIA_DB_PATH}?mode=ro", uri=True, timeout=10)
        try:
            bad_date_map = load_bad_date_overrides_map(bd_conn)
        finally:
            bd_conn.close()
    except Exception:
        bad_date_map = {}

    f_mode = (filter_status or "all").strip().lower()
    p_mode = (pipeline_filter or "all").strip().lower()
    s_mode = (stage_filter or "all").strip().lower()
    face_mode = (face_filter or "all").strip().lower()
    person_lc = (person or "").strip().lower()
    orient_clean = (orientation or "all").strip().lower()
    if orient_clean not in ("all", "portrait", "landscape", "square"):
        orient_clean = "all"
    q_lc = (search or "").strip().lower()

    active_rows = [it for it in source_rows if it["asset_id"] not in bad_date_map]
    bad_date_ranked_count = len(source_rows) - len(active_rows)
    total_ranked = len(active_rows)
    assigned_cnt = 0
    subevent_cnt = 0
    umbrella_only_cnt = 0
    unassigned_cnt = 0
    personal_cnt = 0
    for item in active_rows:
        has_sub = bool(item["subevent"])
        has_umb = bool(item["umbrella_event"])
        has_ev = bool(item["organizer_moment_name"] or item["moment_name"])
        if has_sub:
            subevent_cnt += 1
        if has_umb and not has_sub:
            umbrella_only_cnt += 1
        if has_ev or has_sub or has_umb:
            assigned_cnt += 1
        else:
            unassigned_cnt += 1
        if item.get("pipeline_version") == "personal" or item.get("personal_album"):
            personal_cnt += 1

    v5_bound_aids: set[str] = set()
    if p_mode in ("v5", "non_v5"):
        try:
            from .v5_stories import load_v5_bound_asset_ids

            v5_fconn = sqlite3.connect(f"file:{MEDIA_DB_PATH}?mode=ro", uri=True, timeout=10)
            try:
                v5_bound_aids = load_v5_bound_asset_ids(v5_fconn)
            finally:
                v5_fconn.close()
        except Exception:
            v5_bound_aids = set()
    v5_bound_dup_keys: set[tuple[str, int, int, float]] = set()
    if collapse_duplicates and p_mode == "non_v5" and v5_bound_aids:
        for it in active_rows:
            if it["asset_id"] in v5_bound_aids:
                dk = _exact_dup_key(it)
                if dk is not None:
                    v5_bound_dup_keys.add(dk)
    filtered: list[dict] = []
    scan_pool = source_rows if p_mode == "bad_date" else active_rows
    for item in scan_pool:
        has_sub = bool(item["subevent"])
        has_umb = bool(item["umbrella_event"])
        has_ev = bool(item["organizer_moment_name"] or item["moment_name"])
        is_assigned = has_ev or has_sub or has_umb
        if f_mode == "assigned" and not is_assigned:
            continue
        elif f_mode == "unassigned" and is_assigned:
            continue
        elif f_mode == "subevent" and not has_sub:
            continue
        elif f_mode == "umbrella_only" and not (has_umb and not has_sub):
            continue
        p_ver = item.get("pipeline_version")
        if hide_personal and p_mode != "personal" and _is_personal_asset(item):
            continue
        if p_mode == "bad_date":
            if item["asset_id"] not in bad_date_map:
                continue
        elif p_mode == "v5" and item["asset_id"] not in v5_bound_aids:
            continue
        elif p_mode == "non_v5":
            if item["asset_id"] in v5_bound_aids:
                continue
            if collapse_duplicates and v5_bound_dup_keys and _exact_dup_key(item) in v5_bound_dup_keys:
                continue
        elif p_mode == "v4" and p_ver != "v4":
            continue
        elif p_mode == "personal" and p_ver != "personal":
            continue
        elif p_mode == "non_v4" and p_ver in ("v4", "personal"):
            continue
        elif p_mode == "v3" and p_ver != "v3":
            continue
        elif p_mode == "non_v3" and p_ver == "v3":
            continue
        org_st_up = str(item.get("organizer_moment_status") or "").strip().upper()
        if s_mode == "m500" and not org_st_up.startswith("M500"):
            continue
        elif s_mode == "non_m500" and org_st_up.startswith("M500"):
            continue
        if face_mode == "with_faces" and not item.get("has_faces"):
            continue
        elif face_mode == "named" and int(item.get("named_face_count") or 0) <= 0:
            continue
        elif face_mode == "unnamed" and not (item.get("has_faces") and int(item.get("named_face_count") or 0) == 0):
            continue
        elif face_mode == "no_faces" and (not item.get("face_scanned") or item.get("has_faces")):
            continue
        elif face_mode == "scanned" and not item.get("face_scanned"):
            continue
        if person_lc and not any(p.lower() == person_lc for p in (item.get("recognized_people") or [])):
            continue
        if orient_clean != "all" and item.get("orientation") != orient_clean:
            continue
        if q_lc:
            hay = " ".join(
                [
                    item["original_filename"],
                    item["asset_id"],
                    item["umbrella_event"] or "",
                    item["subevent"] or "",
                    item["organizer_moment_name"] or "",
                    item["moment_name"] or "",
                    item["device"],
                    item["month"],
                    item["media_organizer_folders"] or "",
                    item.get("pipeline_label") or "",
                    item.get("personal_album") or "",
                    " ".join(item.get("recognized_people") or []),
                ]
            ).lower()
            if q_lc not in hay:
                continue
        filtered.append(item)

    collapsed_dups_count = 0
    if collapse_duplicates and p_mode != "bad_date":
        filtered, collapsed_dups_count = _collapse_exact_duplicates(filtered, v5_bound_aids=v5_bound_aids)

    safe_limit = max(1, min(1000, int(limit or 100)))
    safe_offset = max(0, int(offset or 0))
    page_slice = filtered[safe_offset : safe_offset + safe_limit]
    v5_map: dict[str, list[dict]] = {}
    v5_matching_map: dict[str, list[dict]] = {}
    if page_slice:
        try:
            from .v5_stories import load_v5_matching_events_for_assets, load_v5_story_badges_for_assets

            v5_conn = sqlite3.connect(f"file:{MEDIA_DB_PATH}?mode=ro", uri=True, timeout=10)
            try:
                v5_map = load_v5_story_badges_for_assets(
                    v5_conn, [it["asset_id"] for it in page_slice if it.get("asset_id")]
                )
                v5_matching_map = load_v5_matching_events_for_assets(
                    v5_conn,
                    [
                        (it["asset_id"], str(it.get("date_created_utc") or ""))
                        for it in page_slice
                        if it.get("asset_id")
                    ],
                    bound_badges_by_aid=v5_map,
                )
            finally:
                v5_conn.close()
        except Exception:
            v5_map = {}
            v5_matching_map = {}
    def _decorate_item(it: dict, rank_override: int | None = None) -> dict:
        bd_info = bad_date_map.get(it["asset_id"])
        out = {
            **it,
            "v5_stories": v5_map.get(it["asset_id"], []),
            "v5_matching_events": v5_matching_map.get(it["asset_id"], []),
            "bad_date_status": bd_info["date_status"] if bd_info else None,
            "bad_date_reason": bd_info["reason"] if bd_info else None,
        }
        if rank_override is not None:
            out["rank"] = rank_override
        return out

    if sort_mode == "people":
        assets_out = [_decorate_item(it, it["people_rank"]) for it in page_slice]
    else:
        assets_out = [_decorate_item(it) for it in page_slice]
    return {
        "ok": True,
        "sort_by": sort_mode,
        "people_counts": people_counts_out,
        "summary": {
            "total_ranked": total_ranked,
            "assigned_count": assigned_cnt,
            "unassigned_count": unassigned_cnt,
            "subevent_count": subevent_cnt,
            "umbrella_only_count": umbrella_only_cnt,
            "personal_count": personal_cnt,
            "bad_date_count": bad_date_ranked_count,
            "total_bad_date_count": len(bad_date_map),
            "collapsed_duplicates_count": collapsed_dups_count,
            "scanned_total": face_stats["scanned_total"],
            "with_faces_total": face_stats["with_faces_total"],
            "named_total": face_stats["named_total"],
            "unnamed_total": face_stats["unnamed_total"],
            "filtered_total": len(filtered),
            "next_unfeatured_asset": _find_next_unfeatured_from_rows(
                active_rows, sort_by=sort_mode, hide_personal=hide_personal
            ),
        },
        "limit": safe_limit,
        "offset": safe_offset,
        "assets": assets_out,
    }


@router.get("/planner/unassigned-nearby")
def get_unassigned_nearby_assets(asset_id: str, hours: int = 24):
    """Find unassigned assets captured within +/- `hours` of a seed asset so they can be tagged together as a Moment."""
    seed_id = (asset_id or "").strip()
    if not seed_id:
        return {"ok": False, "error": "asset_id is required"}
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    safe_hours = max(1, min(168, int(hours or 24)))
    conn = sqlite3.connect(f"file:{MEDIA_DB_PATH}?mode=ro", uri=True, timeout=15)
    try:
        cur = conn.cursor()
        seed_row = cur.execute(
            "SELECT asset_id, date_created_utc, COALESCE(original_filename, '') FROM assets WHERE asset_id = ? LIMIT 1",
            (seed_id,),
        ).fetchone()
        if not seed_row:
            return {"ok": False, "error": f"Asset '{seed_id}' not found"}

        seed_dt = str(seed_row[1] or "").strip()
        seed_fn = str(seed_row[2] or "").strip()
        asset_ids = [seed_id]

        if seed_dt:
            nearby_rows = cur.execute(
                """
                SELECT a.asset_id
                FROM assets a
                WHERE a.asset_id != ?
                  AND COALESCE(a.removed_from_source, 0) = 0
                  AND COALESCE(a.ignore_continuity_check, 0) = 0
                  AND a.date_created_utc IS NOT NULL
                  AND ABS(julianday(a.date_created_utc) - julianday(?)) <= (? / 24.0)
                  AND (COALESCE(TRIM(a.MomentsAlbumName), '') = '' OR LOWER(TRIM(a.MomentsAlbumName)) = 'highrated assets')
                  AND NOT EXISTS (
                      SELECT 1 FROM curated_moments cm
                      WHERE LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(COALESCE(a.MomentsAlbumName, '')))
                        AND COALESCE(TRIM(a.MomentsAlbumName), '') != ''
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM media_organizer_album_assets moaa_ig
                      JOIN media_organizer_albums moa_ig ON moa_ig.album_pk = moaa_ig.album_pk
                      WHERE moaa_ig.asset_id = a.asset_id
                        AND COALESCE(moa_ig.is_folder, 0) = 0
                        AND LOWER(TRIM(COALESCE(moa_ig.album_name, ''))) = 'ignore'
                  )
                ORDER BY ABS(julianday(a.date_created_utc) - julianday(?)) ASC
                LIMIT 120
                """,
                (seed_id, seed_dt, float(safe_hours), seed_dt),
            ).fetchall()
            for (nid,) in nearby_rows:
                if nid and nid not in asset_ids:
                    asset_ids.append(str(nid))

        date_label = seed_dt[:10] if seed_dt else "Event"
        suggested_title = f"Unassigned {date_label} ({seed_fn or seed_id[:8]})"
        return {
            "ok": True,
            "seed_asset_id": seed_id,
            "seed_date": date_label,
            "suggested_title": suggested_title,
            "asset_ids": asset_ids,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        conn.close()


@router.get("/planner/historical-featured-assets")
def get_historical_featured_assets(
    filter_status: str = "all",
    folder_filter: str = "all",
    search: str = "",
    refresh: bool = False,
):
    """Return assets in 'Historical Featured Photos' and 'People Selection' with unified scoring and Event/Moment status."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    conn = sqlite3.connect(f"file:{MEDIA_DB_PATH}?mode=ro", uri=True, timeout=20)
    try:
        folders_by_aid: dict[str, set[str]] = {}
        for aid, alb_nm in conn.execute(
            """
            SELECT DISTINCT moaa.asset_id, TRIM(moa.album_name)
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE LOWER(TRIM(COALESCE(moa.album_name, ''))) IN ('historical featured photos', 'people selection')
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND COALESCE(moa.is_folder, 0) = 0
              AND moaa.asset_id IS NOT NULL
            """
        ).fetchall():
            if aid and alb_nm:
                folders_by_aid.setdefault(str(aid), set()).add(str(alb_nm))
    finally:
        conn.close()

    base_res = get_top_rated_assets_status(
        limit=1000,
        offset=0,
        filter_status="all",
        pipeline_filter="all",
        stage_filter="all",
        search="",
        refresh=refresh,
    )
    if not base_res.get("ok"):
        return base_res

    all_rows = _top_rated_assets_cache.get("rows") or []
    hfp_rows: list[dict] = []
    for r in all_rows:
        aid = r.get("asset_id")
        if aid in folders_by_aid:
            item = dict(r)
            item["featured_folders"] = sorted(folders_by_aid[aid])
            hfp_rows.append(item)

    assigned_cnt = 0
    subevent_cnt = 0
    umbrella_only_cnt = 0
    unassigned_cnt = 0
    for idx_h, item in enumerate(hfp_rows, 1):
        item["rank"] = idx_h
        has_sub = bool(item.get("subevent"))
        has_umb = bool(item.get("umbrella_event"))
        has_ev = bool(item.get("organizer_moment_name") or item.get("moment_name"))
        if has_sub:
            subevent_cnt += 1
        if has_umb and not has_sub:
            umbrella_only_cnt += 1
        if has_ev or has_sub or has_umb:
            assigned_cnt += 1
        else:
            unassigned_cnt += 1

    f_mode = (filter_status or "all").strip().lower()
    fld_mode = (folder_filter or "all").strip().lower()
    q_lc = (search or "").strip().lower()
    filtered: list[dict] = []
    for item in hfp_rows:
        has_sub = bool(item.get("subevent"))
        has_umb = bool(item.get("umbrella_event"))
        has_ev = bool(item.get("organizer_moment_name") or item.get("moment_name"))
        is_assigned = has_ev or has_sub or has_umb
        if f_mode == "assigned" and not is_assigned:
            continue
        elif f_mode == "unassigned" and is_assigned:
            continue
        elif f_mode == "subevent" and not has_sub:
            continue
        elif f_mode == "umbrella_only" and not (has_umb and not has_sub):
            continue
        f_list_lc = [x.lower() for x in (item.get("featured_folders") or [])]
        if fld_mode == "historical_featured" and "historical featured photos" not in f_list_lc:
            continue
        elif fld_mode == "people_selection" and "people selection" not in f_list_lc:
            continue
        if q_lc:
            hay = " ".join(
                [
                    str(item.get("original_filename") or ""),
                    str(item.get("asset_id") or ""),
                    str(item.get("umbrella_event") or ""),
                    str(item.get("subevent") or ""),
                    str(item.get("organizer_moment_name") or ""),
                    str(item.get("moment_name") or ""),
                    str(item.get("device") or ""),
                    str(item.get("month") or ""),
                    str(item.get("media_organizer_folders") or ""),
                    str(item.get("pipeline_label") or ""),
                    " ".join(item.get("featured_folders") or []),
                ]
            ).lower()
            if q_lc not in hay:
                continue
        filtered.append(item)

    return {
        "ok": True,
        "summary": {
            "total_ranked": len(hfp_rows),
            "assigned_count": assigned_cnt,
            "unassigned_count": unassigned_cnt,
            "subevent_count": subevent_cnt,
            "umbrella_only_count": umbrella_only_cnt,
            "filtered_total": len(filtered),
            "next_unfeatured_asset": _find_next_unpublished_hfp_from_rows(hfp_rows),
        },
        "limit": len(filtered),
        "offset": 0,
        "assets": filtered,
    }


@router.get("/planner/historical-featured-next-unpublished")
def get_historical_featured_next_unpublished(refresh: bool = False):
    """Lightweight check for the first unpublished asset in Historical Featured Photos or People Selection."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    now_ts = time.time()
    cached_rows = _top_rated_assets_cache.get("rows")

    conn = sqlite3.connect(f"file:{MEDIA_DB_PATH}?mode=ro", uri=True, timeout=20)
    try:
        cur = conn.cursor()
        folders_by_aid: dict[str, set[str]] = {}
        for aid, alb_nm in cur.execute(
            """
            SELECT DISTINCT moaa.asset_id, TRIM(moa.album_name)
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE LOWER(TRIM(COALESCE(moa.album_name, ''))) IN ('historical featured photos', 'people selection')
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND COALESCE(moa.is_folder, 0) = 0
              AND moaa.asset_id IS NOT NULL
            """
        ).fetchall():
            if aid and alb_nm:
                folders_by_aid.setdefault(str(aid).strip(), set()).add(str(alb_nm))

        if not folders_by_aid:
            return {"ok": True, "next_unfeatured_asset": None}

        if not refresh and cached_rows is not None and (now_ts - float(_top_rated_assets_cache.get("ts") or 0.0) <= _TOP_RATED_CACHE_TTL):
            hfp_rows: list[dict] = []
            for r in cached_rows:
                aid = r.get("asset_id")
                if aid in folders_by_aid:
                    item = dict(r)
                    item["featured_folders"] = sorted(folders_by_aid[aid])
                    hfp_rows.append(item)
            for idx_h, item in enumerate(hfp_rows, 1):
                item["rank"] = idx_h
            return {"ok": True, "next_unfeatured_asset": _find_next_unpublished_hfp_from_rows(hfp_rows)}

        has_zasset = bool(
            cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ZASSET' LIMIT 1").fetchone()
        )
        zasset_join = "LEFT JOIN ZASSET z ON z.ZUUID = v.asset_id" if has_zasset else ""
        zasset_where = "COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND " if has_zasset else ""

        feat_ids = {
            str(r[0]).strip()
            for r in cur.execute(
                """
                SELECT DISTINCT moaa.asset_id
                FROM media_organizer_album_assets moaa
                JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                  AND moa.is_folder = 0
                  AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'
                  AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN (
                      '', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets'
                  )
                  AND (moa.parent_folder_name = 'Featured' OR moa.parent_folder_name LIKE 'Featured/%')
                """
            ).fetchall()
            if r[0]
        }
        try:
            pers_ids = {
                str(r[0]).strip()
                for r in cur.execute(
                    "SELECT asset_id FROM personal_library_routing WHERE TRIM(COALESCE(asset_id, '')) != ''"
                ).fetchall()
                if r[0]
            }
        except sqlite3.OperationalError:
            pers_ids = set()
        try:
            pub_ids = {
                str(r[0]).strip()
                for r in cur.execute(
                    "SELECT DISTINCT TRIM(asset_uuid) FROM publications WHERE TRIM(COALESCE(asset_uuid, '')) != ''"
                ).fetchall()
                if r[0]
            }
        except sqlite3.OperationalError:
            pub_ids = set()
        ig_ids = {
            str(r[0]).strip()
            for r in cur.execute(
                """
                SELECT DISTINCT moaa.asset_id
                FROM media_organizer_album_assets moaa
                JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                WHERE COALESCE(moa.is_folder, 0) = 0
                  AND LOWER(TRIM(COALESCE(moa.album_name, ''))) = 'ignore'
                """
            ).fetchall()
            if r[0]
        }

        hfp_ids = list(folders_by_aid.keys())
        placeholders = ",".join("?" for _ in hfp_ids)

        # Direct or MomentsAlbumName membership in an M500 organizer moment
        m500_aids: set[str] = set()
        for (mid_aid,) in cur.execute(
            f"""
            SELECT DISTINCT moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            LEFT JOIN curated_moments cm ON LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(moa.album_name))
            WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND moa.is_folder = 0
              AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'
              AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN (
                  '', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets'
              )
              AND moaa.asset_id IN ({placeholders})
              AND (
                  moa.parent_folder_name = 'Published'
                  OR UPPER(TRIM(COALESCE(cm.memory_stage, ''))) LIKE 'M500%'
              )
            """,
            hfp_ids,
        ).fetchall():
            if mid_aid:
                m500_aids.add(str(mid_aid).strip())

        for (mid_aid,) in cur.execute(
            f"""
            SELECT DISTINCT a.asset_id
            FROM assets a
            JOIN media_organizer_albums moa
              ON LOWER(TRIM(moa.album_name)) = LOWER(TRIM(a.MomentsAlbumName))
            LEFT JOIN curated_moments cm
              ON LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(moa.album_name))
            LEFT JOIN organizer_asset_map oam
              ON oam.source_asset_id = a.asset_id
            WHERE a.asset_id IN ({placeholders})
              AND COALESCE(a.removed_from_source, 0) = 0
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND moa.is_folder = 0
              AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) != 'printout'
              AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN (
                  '', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets'
              )
              AND (
                  moa.parent_folder_name = 'Published'
                  OR UPPER(TRIM(COALESCE(cm.memory_stage, ''))) LIKE 'M500%'
              )
              AND (
                  oam.organizer_asset_uuid IS NOT NULL
                  OR COALESCE(cm.manually_curated, 0) = 1
                  OR moa.parent_folder_name IN ('Curated', 'Published')
              )
            """,
            hfp_ids,
        ).fetchall():
            if mid_aid:
                m500_aids.add(str(mid_aid).strip())

        rows = cur.execute(
            f"""
            SELECT v.asset_id, v.original_filename, ROUND(v.score_normalized, 4), a.MomentsAlbumName
            FROM ranked_assets_view v
            LEFT JOIN assets a ON a.asset_id = v.asset_id
            {zasset_join}
            WHERE {zasset_where}COALESCE(a.removed_from_source, 0) = 0
              AND v.asset_id IN ({placeholders})
            ORDER BY v.score_normalized DESC, v.date_created_utc ASC
            """,
            hfp_ids,
        ).fetchall()

        rank = 0
        next_asset = None
        for aid, fn, sc, mom in rows:
            aid_str = str(aid or "").strip()
            if aid_str in ig_ids:
                continue
            rank += 1
            if (
                aid_str not in feat_ids
                and aid_str not in pers_ids
                and aid_str not in pub_ids
                and aid_str not in m500_aids
            ):
                next_asset = {
                    "rank": rank,
                    "asset_id": aid_str,
                    "original_filename": str(fn or ""),
                    "score_normalized": float(sc or 0.0),
                    "moment_name": str(mom).strip() if mom else None,
                    "pipeline_version": None,
                    "pipeline_label": None,
                    "featured_folders": sorted(folders_by_aid[aid_str]),
                }
                break
        return {"ok": True, "next_unfeatured_asset": next_asset}
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        conn.close()




