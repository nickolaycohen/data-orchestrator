"""Unified All Groupings [G] & Moment Dedup endpoints."""

import json
import math
import os
import sqlite3
import subprocess
import time
from datetime import datetime
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()

from backend.routers import media as m


@router.post("/memories/dismiss-deduped-grouping")
def dismiss_deduped_moment_grouping(req: m.DismissDedupedGroupingRequest):
    """Hide an already-deduplicated legacy Moment row once the user confirms it was deleted from All-Media."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    dup_moment = (req.duplicate_moment or "").strip()
    if not dup_moment:
        return {"ok": False, "error": "duplicate_moment is required"}
    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=20)
        try:
            cur = conn.cursor()
            m._ensure_deduped_moment_groups_table(cur)
            cur.execute(
                "UPDATE deduped_moment_groups SET dismissed = 1 WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                (dup_moment,),
            )
            conn.commit()
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}
    return {"ok": True, "duplicate_moment": dup_moment}


@router.post("/memories/dedup-grouping")
def dedup_moment_grouping(req: m.DedupMomentGroupingRequest):
    """Mark a duplicate All-Media Moment group as deduplicated into its canonical Moment in SQLite,
    merging its DB tags and publications onto the canonical Moment while leaving All-Media.photoslibrary 100% read-only
    so the UI switches the duplicate row's button to 'Remove' (linking to All-Media in Photos).
    """
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    dup_moment = (req.duplicate_moment or "").strip()
    can_moment = (req.canonical_moment or "").strip()
    if not dup_moment or not can_moment:
        return {"ok": False, "error": "Both duplicate_moment and canonical_moment are required"}
    if dup_moment.lower() == can_moment.lower():
        return {"ok": False, "error": "duplicate_moment and canonical_moment must be distinct"}

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=25)
        conn.execute("PRAGMA busy_timeout = 25000")
        try:
            cur = conn.cursor()
            m._ensure_moment_tag_tables(cur)
            m._ensure_deduped_moment_groups_table(cur)

            dup_aid_set: set[str] = set()
            for q_sql in (
                "SELECT asset_id FROM assets WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?)) AND COALESCE(removed_from_source, 0) = 0",
                "SELECT moaa.asset_id FROM media_organizer_album_assets moaa JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk WHERE moa.is_folder = 0 AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))",
                "SELECT asset_uuid FROM publications WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                "SELECT asset_id FROM moment_exports WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?))",
            ):
                try:
                    for (r_aid,) in cur.execute(q_sql, (dup_moment,)).fetchall():
                        if r_aid:
                            dup_aid_set.add(str(r_aid).strip())
                except sqlite3.OperationalError:
                    pass
            dup_aids = sorted(dup_aid_set)
            am_rows = cur.execute(
                """
                SELECT album_name, COALESCE(parent_folder_name, 'Moments'), COALESCE(full_path, '')
                FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') != 'organizer'
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                ORDER BY full_path ASC
                """,
                (dup_moment,),
            ).fetchall()

            cur.execute(
                """
                INSERT INTO deduped_moment_groups
                    (moment_name, canonical_moment_name, deduped_at_utc, asset_ids_json, had_all_media_album, dismissed)
                VALUES (?, ?, datetime('now'), ?, ?, 0)
                ON CONFLICT(moment_name) DO UPDATE SET
                    canonical_moment_name = excluded.canonical_moment_name,
                    deduped_at_utc = datetime('now'),
                    asset_ids_json = CASE WHEN excluded.asset_ids_json != '[]' THEN excluded.asset_ids_json ELSE deduped_moment_groups.asset_ids_json END,
                    had_all_media_album = excluded.had_all_media_album,
                    dismissed = 0
                """,
                (dup_moment, can_moment, json.dumps(dup_aids), 1 if am_rows else 0),
            )

            # Copy any DB tags from duplicate_moment onto canonical_moment so nothing is lost
            cur.execute(
                """
                INSERT OR IGNORE INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                SELECT ?, asset_id, category, tag_value, include_in_name, session_id, datetime('now')
                FROM moment_tags
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                """,
                (can_moment, dup_moment),
            )
            m._sync_moment_folder_metadata_json(cur, can_moment, None)

            # Reassign assets.MomentsAlbumName and publications from duplicate_moment to canonical_moment in local SQLite
            cur.execute(
                """
                UPDATE assets
                SET MomentsAlbumName = ?, updated_at_utc = datetime('now')
                WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))
                """,
                (can_moment, dup_moment),
            )
            # Only merge legacy publications onto canonical_moment if canonical_moment has NOT been reset/curated in an unpublished Media Organizer stage
            can_stage_row = None
            try:
                cm_c_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                mc_c_expr = "COALESCE(manually_curated, 0)" if "manually_curated" in cm_c_cols else "0"
                can_stage_row = cur.execute(
                    f"SELECT COALESCE(memory_stage, ''), {mc_c_expr} FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (can_moment,),
                ).fetchone()
            except sqlite3.OperationalError:
                pass
            can_is_unpub_org = bool(
                can_stage_row
                and bool(can_stage_row[1])
                and str(can_stage_row[0] or "").strip().upper() in ("M100", "M200", "M300", "M400")
            )
            try:
                if can_is_unpub_org:
                    cur.execute(
                        "DELETE FROM publications WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                        (dup_moment,),
                    )
                else:
                    cur.execute(
                        """
                        UPDATE publications
                        SET moment_name = ?
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                        """,
                        (can_moment, dup_moment),
                    )
            except sqlite3.OperationalError:
                pass

            conn.commit()
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}

    return {
        "ok": True,
        "duplicate_moment": dup_moment,
        "canonical_moment": can_moment,
        "has_all_media_album": bool(am_rows),
        "all_media_folders": [
            {"album_name": r[0], "parent_folder": r[1], "full_path": r[2]}
            for r in am_rows
        ],
    }


@router.get("/planner/all-groupings")
def get_all_unified_groupings():
    """Return a unified view of ALL Groupings (Assigned Moments M100-M500 + Unassigned Clusters) ordered by average score."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=25)
        conn.execute("PRAGMA busy_timeout = 25000")
        try:
            cur = conn.cursor()
            cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
            min_row = cur.fetchone()
            hist_min = float(min_row[0]) if min_row and min_row[0] else 0.5315

            # 1. Batch status map
            batch_status_by_month: dict[str, str] = {}
            try:
                for m_str, st_code in cur.execute("SELECT month, COALESCE(status_code, '') FROM month_batches").fetchall():
                    if m_str:
                        batch_status_by_month[str(m_str).strip()] = str(st_code or "—")
            except sqlite3.OperationalError:
                pass

            # 2. Excluded assets (Ignore / SkipPublishing / TopScore Excluded)
            excluded_aids: set[str] = set()
            try:
                for (aid_ex,) in cur.execute(
                    """
                    SELECT DISTINCT moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE LOWER(moa.album_name) IN ('ignore', 'skippublishing', 'topscore excluded')
                    """
                ).fetchall():
                    if aid_ex:
                        excluded_aids.add(aid_ex)
            except sqlite3.OperationalError:
                pass

            # 3. Album memberships across Apple Photos (Media Organizer target library + All-Media source library)
            mapped_src_aids, org_folders_by_src_aid = m._reconcile_organizer_albums_from_photos_db(cur)
            migrated_aids: set[str] = set(mapped_src_aids) | set(org_folders_by_src_aid.keys())
            migrated_moment_lcs_by_aid: dict[str, set[str]] = {
                aid_k: {x["album_name"].lower() for x in refs if x.get("album_name")}
                for aid_k, refs in org_folders_by_src_aid.items()
            }
            album_parents_by_lc: dict[str, set[str]] = {}
            photos_folders_by_lc: dict[str, dict[str, dict]] = {}
            canonical_name_by_lc: dict[str, str] = {}
            tbc_aids_by_lc: dict[str, set[str]] = {}
            cur_aids_by_lc: dict[str, set[str]] = {}
            org_cur_aids_by_lc: dict[str, set[str]] = {}
            org_pub_folder_aids_by_lc: dict[str, set[str]] = {}
            org_tbc_aids_by_lc: dict[str, set[str]] = {}
            org_hr_aids_by_lc: dict[str, set[str]] = {}
            all_media_cur_aids_by_lc: dict[str, set[str]] = {}
            raw_all_media_moment_aids_by_lc: dict[str, set[str]] = {}
            album_aids_by_lc: dict[str, set[str]] = {}
            org_album_aids_by_lc: dict[str, set[str]] = {}
            all_media_folders_by_aid: dict[str, list[dict]] = {}
            all_media_album_aids_by_fp: dict[str, set[str]] = {}
            _non_moment_src_parents = {"apple photos month selection", "mobileapplephotosfeaturedphotos", "managed imports"}
            try:
                moa_cols = {r[1] for r in cur.execute("PRAGMA table_info(media_organizer_albums)").fetchall()}
                fp_expr = "COALESCE(moa.full_path, '')" if "full_path" in moa_cols else "''"
                ac_expr = "COALESCE(moa.asset_count, 0)" if "asset_count" in moa_cols else "0"
                scope_expr = "COALESCE(moa.library_scope, 'all_media')" if "library_scope" in moa_cols else "'all_media'"
                for alb_name, par_name, full_p, ac_cnt, lib_scope, aid in cur.execute(
                    f"""
                    SELECT moa.album_name, COALESCE(moa.parent_folder_name, ''), {fp_expr}, {ac_expr}, {scope_expr}, moaa.asset_id
                    FROM media_organizer_albums moa
                    LEFT JOIN media_organizer_album_assets moaa ON moaa.album_pk = moa.album_pk
                    WHERE moa.is_folder = 0
                      AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN ('', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
                    """
                ).fetchall():
                    nm = (alb_name or "").strip()
                    if not nm:
                        continue
                    lc = nm.lower()
                    canonical_name_by_lc.setdefault(lc, nm)
                    par_clean = (par_name or "").strip()
                    if not par_clean and full_p and "/" in full_p:
                        parts_fp = [p.strip() for p in str(full_p).split("/") if p.strip()]
                        if len(parts_fp) >= 2:
                            par_clean = parts_fp[-2]
                    if not par_clean:
                        par_clean = "Photos"
                    fp_clean = (full_p or "").strip() or f"{par_clean}/{nm}"
                    scope_clean = "organizer" if str(lib_scope or "").strip().lower() == "organizer" else "all_media"
                    album_parents_by_lc.setdefault(lc, set()).add(par_clean)
                    f_bucket = photos_folders_by_lc.setdefault(lc, {})
                    entry = f_bucket.setdefault(
                        f"{scope_clean}::{fp_clean.lower()}",
                        {
                            "album_name": nm,
                            "parent_folder": par_clean,
                            "full_path": fp_clean,
                            "asset_count": int(ac_cnt or 0),
                            "library_scope": scope_clean,
                            "_aids": set(),
                        },
                    )
                    par_lc = par_clean.lower()
                    if aid and scope_clean == "all_media" and par_lc not in _non_moment_src_parents:
                        # Record pre-curation raw All-Media Moment pool (excluding items migrated to a DIFFERENT organizer moment)
                        aid_org_lcs = migrated_moment_lcs_by_aid.get(aid, set())
                        if not aid_org_lcs or lc in aid_org_lcs:
                            raw_all_media_moment_aids_by_lc.setdefault(lc, set()).add(aid)
                    if aid and aid not in excluded_aids:
                        entry["_aids"].add(aid)
                        album_aids_by_lc.setdefault(lc, set()).add(aid)
                        if scope_clean == "organizer":
                            org_album_aids_by_lc.setdefault(lc, set()).add(aid)
                            if par_lc == "curated":
                                org_cur_aids_by_lc.setdefault(lc, set()).add(aid)
                            elif par_lc == "published":
                                org_pub_folder_aids_by_lc.setdefault(lc, set()).add(aid)
                            elif par_lc == "tobecurated":
                                org_tbc_aids_by_lc.setdefault(lc, set()).add(aid)
                            elif par_lc == "highrated assets":
                                org_hr_aids_by_lc.setdefault(lc, set()).add(aid)
                        else:
                            fp_lc = fp_clean.lower()
                            all_media_album_aids_by_fp.setdefault(fp_lc, set()).add(aid)
                            if par_lc in ("curated", "published"):
                                all_media_cur_aids_by_lc.setdefault(lc, set()).add(aid)
                            if par_lc not in _non_moment_src_parents:
                                am_bucket = all_media_folders_by_aid.setdefault(aid, [])
                                if not any(x["full_path"].lower() == fp_lc for x in am_bucket):
                                    am_bucket.append(
                                        {
                                            "album_name": nm,
                                            "parent_folder": par_clean,
                                            "full_path": fp_clean,
                                        }
                                    )
                        if par_lc == "tobecurated":
                            tbc_aids_by_lc.setdefault(lc, set()).add(aid)
                        elif par_lc in ("curated", "published"):
                            cur_aids_by_lc.setdefault(lc, set()).add(aid)
            except sqlite3.OperationalError:
                pass

            # Also check synced Apple Photos albums/moments tables for linked folders outside media_organizer_albums
            for aux_tbl in ("moments", "albums"):
                try:
                    aux_cols = {r[1] for r in cur.execute(f"PRAGMA table_info({aux_tbl})").fetchall()}
                    if "album_name" in aux_cols and "parent_folder_name" in aux_cols:
                        for alb_nm, par_nm in cur.execute(
                            f"SELECT album_name, COALESCE(parent_folder_name, '') FROM {aux_tbl} WHERE TRIM(COALESCE(album_name, '')) != ''"
                        ).fetchall():
                            nm = (alb_nm or "").strip()
                            par_clean = (par_nm or "").strip()
                            if not nm or not par_clean or nm.lower() in ("ignore", "skippublishing", "topscore excluded", "highrated assets"):
                                continue
                            lc = nm.lower()
                            if lc not in photos_folders_by_lc:
                                fp_clean = f"{par_clean}/{nm}"
                                album_parents_by_lc.setdefault(lc, set()).add(par_clean)
                                photos_folders_by_lc.setdefault(lc, {})[fp_clean.lower()] = {
                                    "parent_folder": par_clean,
                                    "full_path": fp_clean,
                                    "asset_count": 0,
                                    "_aids": set(),
                                }
                except sqlite3.OperationalError:
                    pass

            # 4. Curated moments stage, URLs, Subevent hierarchy & Publications
            featured_cat_names_lc: set[str] = set()
            try:
                for (ft_val,) in cur.execute(
                    "SELECT DISTINCT LOWER(TRIM(tag_value)) FROM moment_tags WHERE LOWER(COALESCE(category, '')) = 'featured' AND TRIM(COALESCE(tag_value, '')) != ''"
                ).fetchall():
                    if ft_val:
                        featured_cat_names_lc.add(str(ft_val).strip().lower())
            except sqlite3.OperationalError:
                pass
            cm_by_lc: dict[str, dict] = {}
            deleted_lc: set[str] = set()
            child_subevent_lcs_by_parent_lc: dict[str, list[str]] = {}
            try:
                cm_cols = m._ensure_subevent_schema(cur)
                if not cm_cols:
                    cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                sf_col_expr = "COALESCE(shutterfly_url, '')" if "shutterfly_url" in cm_cols else "''"
                yt_col_expr = "COALESCE(youtube_url, '')" if "youtube_url" in cm_cols else "''"
                mc_col_expr = "COALESCE(manually_curated, 0)" if "manually_curated" in cm_cols else "0"
                ev_col_expr = "COALESCE(event_total_assets, 0)" if "event_total_assets" in cm_cols else "0"
                hs_col_expr = "COALESCE(has_subevents, 0)" if "has_subevents" in cm_cols else "0"
                pm_col_expr = "COALESCE(parent_moment_name, '')" if "parent_moment_name" in cm_cols else "''"
                pv_col_expr = "COALESCE(pipeline_version, '')" if "pipeline_version" in cm_cols else "''"
                sw_col_expr = "COALESCE(shared_with_json, '')" if "shared_with_json" in cm_cols else "''"
                for m_nm, stg, cur_cnt, tbc_ex, cur_ex, sf_u, yt_u, man_cur, ev_tot, has_sub, par_mom, pipe_ver, sw_json in cur.execute(
                    f"""
                    SELECT moment_name, COALESCE(memory_stage, ''), COALESCE(curated_count, 0),
                           COALESCE(photos_to_be_curated_exists, 0), COALESCE(photos_curated_exists, 0),
                           {sf_col_expr}, {yt_col_expr}, {mc_col_expr}, {ev_col_expr}, {hs_col_expr}, {pm_col_expr}, {pv_col_expr}, {sw_col_expr}
                    FROM curated_moments
                    """
                ).fetchall():
                    nm = (m_nm or "").strip()
                    if not nm:
                        continue
                    lc = nm.lower()
                    if str(stg).strip().lower() == "deleted":
                        deleted_lc.add(lc)
                        continue
                    canonical_name_by_lc.setdefault(lc, nm)
                    par_mom_clean = (par_mom or "").strip()
                    if par_mom_clean:
                        par_lc_ref = par_mom_clean.lower()
                        canonical_name_by_lc.setdefault(par_lc_ref, par_mom_clean)
                        child_subevent_lcs_by_parent_lc.setdefault(par_lc_ref, []).append(lc)
                    cm_by_lc[lc] = {
                        "stage": stg or "M100",
                        "curated_count": int(cur_cnt or 0),
                        "tbc_exists": bool(tbc_ex),
                        "curated_exists": bool(cur_ex),
                        "shutterfly_url": (sf_u or "").strip(),
                        "youtube_url": (yt_u or "").strip(),
                        "manually_curated": bool(man_cur),
                        "event_total_assets": int(ev_tot or 0),
                        "has_subevents": bool(has_sub),
                        "parent_moment_name": par_mom_clean,
                        "pipeline_version": str(pipe_ver or "").strip(),
                        "shared_with": [str(x).strip() for x in (json.loads(sw_json) if sw_json else []) if str(x).strip()],
                    }
            except sqlite3.OperationalError:
                pass
            for par_lc_k in list(child_subevent_lcs_by_parent_lc.keys()):
                if par_lc_k in cm_by_lc:
                    cm_by_lc[par_lc_k]["has_subevents"] = True

            pub_aids_by_lc: dict[str, set[str]] = {}
            pub_sf_aids_by_lc: dict[str, set[str]] = {}
            pub_yt_aids_by_lc: dict[str, set[str]] = {}
            pub_sf_url_by_lc: dict[str, str] = {}
            pub_yt_url_by_lc: dict[str, str] = {}
            last_pub_by_lc: dict[str, str] = {}
            try:
                pub_cols = {r[1] for r in cur.execute("PRAGMA table_info(publications)").fetchall()}
                plat_expr = "COALESCE(platform, '')" if "platform" in pub_cols else "''"
                fn_expr = "COALESCE(filename, '')" if "filename" in pub_cols else "''"
                purl_expr = "COALESCE(published_url, '')" if "published_url" in pub_cols else "''"
                for aid_p, m_nm, pub_utc, plat_raw, fn_raw, purl_raw in cur.execute(
                    f"SELECT asset_uuid, moment_name, COALESCE(published_at_utc, ''), {plat_expr}, {fn_expr}, {purl_expr} FROM publications"
                ).fetchall():
                    nm = (m_nm or "").strip()
                    if not nm:
                        continue
                    lc = nm.lower()
                    if lc in deleted_lc:
                        continue
                    canonical_name_by_lc.setdefault(lc, nm)
                    plat_lc = (plat_raw or "").strip().lower()
                    fn_lc = (fn_raw or "").strip().lower()
                    purl_clean = (purl_raw or "").strip()
                    is_yt = "youtube" in plat_lc or fn_lc.endswith((".mov", ".mp4", ".m4v"))
                    is_sf = "shutterfly" in plat_lc or (not is_yt)
                    if aid_p:
                        pub_aids_by_lc.setdefault(lc, set()).add(aid_p)
                        if is_yt:
                            pub_yt_aids_by_lc.setdefault(lc, set()).add(aid_p)
                        elif is_sf:
                            pub_sf_aids_by_lc.setdefault(lc, set()).add(aid_p)
                    if purl_clean:
                        if is_yt and not pub_yt_url_by_lc.get(lc):
                            pub_yt_url_by_lc[lc] = purl_clean
                        elif is_sf and not pub_sf_url_by_lc.get(lc):
                            pub_sf_url_by_lc[lc] = purl_clean
                    if pub_utc and pub_utc > last_pub_by_lc.get(lc, ""):
                        last_pub_by_lc[lc] = pub_utc
            except sqlite3.OperationalError:
                pass

            # 5. Load device_owners lookup and all non-trashed asset metadata in one pass
            device_owner_rules: dict[str, list[tuple[str, str, str]]] = {}
            try:
                for cm_val, own_val, s_dt, e_dt in cur.execute(
                    """
                    SELECT TRIM(COALESCE(camera_model, '')),
                           TRIM(COALESCE(owner_name, '')),
                           TRIM(COALESCE(start_date, '')),
                           TRIM(COALESCE(end_date, ''))
                    FROM device_owners
                    WHERE TRIM(COALESCE(camera_model, '')) != ''
                      AND TRIM(COALESCE(owner_name, '')) != ''
                    ORDER BY id ASC
                    """
                ).fetchall():
                    device_owner_rules.setdefault(cm_val, []).append((s_dt, e_dt, own_val))
            except sqlite3.OperationalError:
                pass

            def _resolve_creator_from_cam(cam_val: str, dt_iso: str) -> str:
                cam_clean = (cam_val or "").strip()
                if not cam_clean:
                    return "Shared/Other"
                rules = device_owner_rules.get(cam_clean)
                if not rules:
                    return "Shared/Other"
                if len(rules) == 1:
                    return rules[0][2]
                day_str = (dt_iso or "")[:10]
                if day_str:
                    for s_dt, e_dt, own_val in rules:
                        if (not s_dt or day_str >= s_dt) and (not e_dt or day_str <= e_dt):
                            return own_val
                return rules[-1][2]

            asset_info_map: dict[str, tuple[str, float, str, str, str, str]] = {}
            asset_creator_map: dict[str, str] = {}
            moments_col_aids_by_lc: dict[str, set[str]] = {}
            try:
                rows_all = cur.execute(
                    """
                    SELECT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.score_normalized, 0.0),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
                        COALESCE(a.MomentsAlbumName, ''),
                        COALESCE(za.ZKIND, 0),
                        COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device, '')
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                    LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.ZASSET = za.Z_PK
                    WHERE COALESCE(za.ZTRASHEDSTATE, 0) = 0
                      AND COALESCE(a.removed_from_source, 0) = 0
                    """
                ).fetchall()
            except sqlite3.OperationalError:
                rows_all = cur.execute(
                    """
                    SELECT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.score_normalized, 0.0),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
                        COALESCE(a.MomentsAlbumName, ''),
                        0,
                        COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, '')
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    """
                ).fetchall()

            for aid, fn, sc, dt_utc, mo, mom_col, zkind, cam_val in rows_all:
                if not aid or aid in excluded_aids:
                    continue
                ext = os.path.splitext(fn or "")[1].lower()
                m_type = "video" if (zkind == 1 or ext in m.VIDEO_EXTENSIONS) else "photo"
                asset_info_map[aid] = (fn or "", float(sc or 0.0), dt_utc or "", mo or "", mom_col or "", m_type)
                asset_creator_map[aid] = _resolve_creator_from_cam(cam_val, dt_utc or "")
                mc = (mom_col or "").strip()
                if mc and mc.lower() not in ("ignore", "skippublishing", "topscore excluded", "highrated assets") and mc.lower() not in deleted_lc:
                    lc = mc.lower()
                    canonical_name_by_lc.setdefault(lc, mc)
                    moments_col_aids_by_lc.setdefault(lc, set()).add(aid)

            tag_status_by_lc, tagged_aids = m._load_moment_tagging_status_map(cur)
            lacie_mounted = m._safe_is_dir(m.CURATED_LACIE_DIR)
            pub_lacie_root = m._get_published_lacie_dir()
            pub_lacie_mounted = m._safe_is_dir(pub_lacie_root)
            now_local = datetime.now()

            m._ensure_deduped_moment_groups_table(cur)
            deduped_map: dict[str, dict] = {}
            try:
                for dm_nm, can_nm, aids_js, had_am, dism in cur.execute(
                    "SELECT moment_name, canonical_moment_name, COALESCE(asset_ids_json, '[]'), COALESCE(had_all_media_album, 1), COALESCE(dismissed, 0) FROM deduped_moment_groups"
                ).fetchall():
                    if dm_nm and can_nm:
                        dm_clean = str(dm_nm).strip()
                        dm_lc = dm_clean.lower()
                        canonical_name_by_lc.setdefault(dm_lc, dm_clean)
                        try:
                            parsed_aids = json.loads(aids_js or "[]")
                            saved_aids = {str(x).strip() for x in parsed_aids if x and str(x).strip()}
                        except Exception:
                            saved_aids = set()
                        deduped_map[dm_lc] = {
                            "canonical": str(can_nm).strip(),
                            "saved_aids": saved_aids,
                            "had_all_media": bool(had_am),
                            "dismissed": bool(dism),
                        }
            except sqlite3.OperationalError:
                pass

            moment_tag_aids_by_lc: dict[str, set[str]] = {}
            try:
                for mt_nm, mt_aid in cur.execute(
                    "SELECT TRIM(moment_name), asset_id FROM moment_tags WHERE asset_id != '' AND TRIM(COALESCE(moment_name, '')) != ''"
                ).fetchall():
                    if mt_nm and mt_aid and mt_aid in asset_info_map:
                        mt_lc = mt_nm.lower()
                        if mt_lc not in deleted_lc:
                            canonical_name_by_lc.setdefault(mt_lc, mt_nm)
                            moment_tag_aids_by_lc.setdefault(mt_lc, set()).add(mt_aid)
            except sqlite3.OperationalError:
                pass

            umbrella_parent_lcs: set[str] = {
                k_lc
                for k_lc, v_cm in cm_by_lc.items()
                if v_cm.get("has_subevents") or child_subevent_lcs_by_parent_lc.get(k_lc)
            } | set(child_subevent_lcs_by_parent_lc.keys())

            all_moment_lcs = (
                set(moments_col_aids_by_lc.keys())
                | set(album_aids_by_lc.keys())
                | set(pub_aids_by_lc.keys())
                | set(deduped_map.keys())
                | (set(moment_tag_aids_by_lc.keys()) & set(cm_by_lc.keys()))
            ) - deleted_lc

            unified_groupings: list[dict] = []
            by_status_counts: dict[str, int] = {}
            valid_members_by_lc: dict[str, set[str]] = {}
            is_true_moment_by_lc: dict[str, bool] = {}

            for lc in all_moment_lcs:
                name = canonical_name_by_lc.get(lc, lc)
                raw_f_bucket = photos_folders_by_lc.get(lc, {})
                in_org_lib = any(fv.get("library_scope") == "organizer" for fv in raw_f_bucket.values())
                has_all_media_folder = any(fv.get("library_scope") != "organizer" for fv in raw_f_bucket.values())
                dedup_entry = deduped_map.get(lc) if not in_org_lib else None
                if dedup_entry and dedup_entry.get("dismissed"):
                    continue
                if dedup_entry and dedup_entry.get("had_all_media") and not has_all_media_folder:
                    # Had an All-Media album when deduped and user has now deleted it from All-Media
                    continue
                dedup_canonical_target = dedup_entry["canonical"] if dedup_entry else ""
                is_deduped_grp = bool(dedup_canonical_target)

                cm = cm_by_lc.get(lc, {})
                raw_stage = cm.get("stage", "M100")
                has_subevents_grp = bool(cm.get("has_subevents") or child_subevent_lcs_by_parent_lc.get(lc))
                parent_moment_grp = (cm.get("parent_moment_name") or "").strip()
                parent_lc_grp = parent_moment_grp.lower()
                child_lcs_for_grp = child_subevent_lcs_by_parent_lc.get(lc, [])

                member_aids = (
                    moments_col_aids_by_lc.get(lc, set())
                    | album_aids_by_lc.get(lc, set())
                    | pub_aids_by_lc.get(lc, set())
                    | (moment_tag_aids_by_lc.get(lc, set()) if (in_org_lib or lc in cm_by_lc) else set())
                    | (dedup_entry["saved_aids"] if dedup_entry else set())
                )
                # Include all active assets belonging to THIS Moment (including unmigrated All-Media assets of a same-named prior Moment
                # and unselected Subevent assets whose Media Organizer album is the Parent Umbrella Event), while omitting assets
                # migrated away into a DIFFERENT non-parent Media Organizer Moment.
                if is_deduped_grp:
                    own_active_aids = [aid for aid in member_aids if aid in asset_info_map]
                else:
                    own_active_aids = []
                    for aid in member_aids:
                        if aid not in asset_info_map:
                            continue
                        aid_mig_lcs = migrated_moment_lcs_by_aid.get(aid, set())
                        non_umbrella_mig = aid_mig_lcs - umbrella_parent_lcs if not has_subevents_grp else aid_mig_lcs
                        if (
                            aid not in migrated_aids
                            or not non_umbrella_mig
                            or lc in aid_mig_lcs
                            or (parent_lc_grp and parent_lc_grp in aid_mig_lcs and not (non_umbrella_mig - {lc}))
                        ):
                            own_active_aids.append(aid)
                if not own_active_aids:
                    continue

                subevent_assigned_aids: set[str] = set()
                if has_subevents_grp and child_lcs_for_grp:
                    for ch_lc in child_lcs_for_grp:
                        subevent_assigned_aids.update(moments_col_aids_by_lc.get(ch_lc, set()))
                        subevent_assigned_aids.update(album_aids_by_lc.get(ch_lc, set()))
                        subevent_assigned_aids.update(pub_aids_by_lc.get(ch_lc, set()))
                        subevent_assigned_aids.update(moment_tag_aids_by_lc.get(ch_lc, set()))
                # If a Moment was manually curated / reset in Media Organizer and is at stage M100..M400 (not yet M450/M500),
                # ignore any stale legacy All-Media publications so it accurately shows 0 published!
                is_new_pipeline_unpub = bool(
                    (in_org_lib or cm.get("manually_curated"))
                    and str(raw_stage or "").upper() in ("M100", "M200", "M300", "M400")
                    and cm.get("manually_curated")
                )
                pub_set = set() if is_new_pipeline_unpub else pub_aids_by_lc.get(lc, set())
                pub_cnt = len(pub_set)
                org_cur_set = {
                    aid
                    for aid in (org_cur_aids_by_lc.get(lc, set()) | org_pub_folder_aids_by_lc.get(lc, set()))
                    if aid in asset_info_map
                }
                legacy_cur_set = {aid for aid in all_media_cur_aids_by_lc.get(lc, set()) if aid in asset_info_map}
                tbc_cnt = len(org_tbc_aids_by_lc.get(lc, set())) if in_org_lib else len(tbc_aids_by_lc.get(lc, set()))
                tbc_exists = bool(tbc_cnt > 0 or (not in_org_lib and cm.get("tbc_exists")))
                fs_curated_exists = bool(lacie_mounted and (m.CURATED_LACIE_DIR / name).is_dir())
                fs_published_exists = bool(pub_lacie_mounted and (pub_lacie_root / name).is_dir())
                fs_pub_rec_exists = bool(lacie_mounted and (m.PUBLISHING_RECOMMENDATION_DIR / name).is_dir())

                src_am_agg: dict[str, dict] = {}
                if in_org_lib:
                    for aid in own_active_aids:
                        for am_ref in all_media_folders_by_aid.get(aid, []):
                            k_am = am_ref["full_path"].lower()
                            am_set = all_media_album_aids_by_fp.get(k_am, set())
                            am_active = [x for x in am_set if x in asset_info_map]
                            am_unmigrated = sum(1 for x in am_active if x not in migrated_aids)
                            s_ent = src_am_agg.setdefault(
                                k_am,
                                {
                                    "album_name": am_ref["album_name"],
                                    "parent_folder": am_ref["parent_folder"],
                                    "full_path": am_ref["full_path"],
                                    "matched_count": 0,
                                    "source_total_count": max(1, len(am_active)),
                                    "all_migrated": am_unmigrated == 0,
                                },
                            )
                            s_ent["matched_count"] += 1
                source_all_media_list = sorted(
                    src_am_agg.values(),
                    key=lambda x: (0 if x["all_migrated"] else 1, -x["matched_count"], x["full_path"].lower()),
                )

                parents_sorted = sorted(album_parents_by_lc.get(lc, set()))
                in_featured_parent = any(
                    str(p or "").strip().lower() == "featured" or str(p or "").strip().lower().startswith("featured/")
                    for p in parents_sorted
                )
                is_asset_featured_cat = bool(in_featured_parent and lc in featured_cat_names_lc)

                # Never inflate a Child Subevent's pool (or a Moment with an explicit event_total_assets) with its Parent Event's
                # All-Media folders (nor double-count overlapping All-Media Moments/Curated/ToBeCurated albums).
                cm_ev_tot = int(cm.get("event_total_assets") or 0)
                if parent_moment_grp or cm_ev_tot > 0 or is_asset_featured_cat:
                    inferred_src_tot = 0
                else:
                    inferred_distinct_aids: set[str] = set()
                    for s_ent in source_all_media_list:
                        if not s_ent.get("all_migrated"):
                            continue
                        am_alb_lc = str(s_ent.get("album_name") or "").strip().lower()
                        if am_alb_lc in umbrella_parent_lcs:
                            continue
                        k_am_fp = str(s_ent.get("full_path") or "").lower()
                        am_aids_set = {x for x in all_media_album_aids_by_fp.get(k_am_fp, set()) if x in asset_info_map}
                        # Only infer full All-Media album size when its migrated assets were not split into other non-umbrella organizer Moments
                        if am_aids_set and all(
                            not ((migrated_moment_lcs_by_aid.get(x, set()) - umbrella_parent_lcs) - {lc})
                            for x in am_aids_set
                        ):
                            inferred_distinct_aids.update(am_aids_set)
                    inferred_src_tot = len(inferred_distinct_aids)
                raw_am_tot = 0 if (parent_moment_grp or is_asset_featured_cat) else len(raw_all_media_moment_aids_by_lc.get(lc, set()))
                event_total_cnt = (
                    len(own_active_aids)
                    if is_asset_featured_cat
                    else max(
                        len(own_active_aids),
                        cm_ev_tot,
                        inferred_src_tot,
                        raw_am_tot,
                    )
                )
                if is_asset_featured_cat:
                    # Asset Featured categories bypass the Logarithmic Curation Rule
                    exp_cur_cnt, exp_cur_ln = len(own_active_aids), 0.0
                    candidate_cur_set = set(own_active_aids)
                    has_uncurated_active = False
                else:
                    exp_cur_cnt, exp_cur_ln = m._compute_expected_curated_stats(event_total_cnt)

                    # Evaluate whether curated items strictly match logarithmic expectation ln(N)
                    if in_org_lib:
                        candidate_cur_set = org_cur_set
                        org_non_cur_set = {
                            aid
                            for aid in (
                                org_album_aids_by_lc.get(lc, set())
                                - org_cur_set
                                - org_hr_aids_by_lc.get(lc, set())
                            )
                            if aid in asset_info_map
                        }
                        has_uncurated_active = bool(org_non_cur_set)
                    else:
                        candidate_cur_set = legacy_cur_set if raw_stage not in ("M100", "M200") else set()
                        has_uncurated_active = False

                candidate_cur_cnt = len(candidate_cur_set)
                prior_cur_cnt = max(
                    len(org_cur_set),
                    len(legacy_cur_set),
                    int(cm.get("curated_count") or 0),
                )
                curation_matches_log = (
                    True
                    if is_asset_featured_cat
                    else (
                        not has_subevents_grp
                        and candidate_cur_cnt > 0
                        and candidate_cur_cnt == exp_cur_cnt
                        and not has_uncurated_active
                    )
                )

                # Keep ALL active assets belonging to this Moment in valid_members so total_assets, score range,
                # and preview thumbnails show the full Moment pool (with curated keeper(s) ordered first & flagged)!
                valid_members = list(own_active_aids)
                if not valid_members:
                    continue

                unsplit_members = (
                    [aid for aid in valid_members if aid not in subevent_assigned_aids]
                    if has_subevents_grp
                    else list(valid_members)
                )
                unsplit_cnt = len(unsplit_members)

                curated_flag_set = candidate_cur_set if curation_matches_log else set()
                valid_members.sort(
                    key=lambda x: (
                        0 if x in curated_flag_set else (1 if x not in subevent_assigned_aids else 2),
                        -asset_info_map[x][1],
                        asset_info_map[x][2],
                        x,
                    )
                )
                # For Umbrella Events that already have split Subevents, score by remaining unsplit pool so extracted peak assets
                # elevate their Subevent rather than keeping the Umbrella container artificially at #1!
                score_basis_members = (
                    unsplit_members
                    if (has_subevents_grp and child_lcs_for_grp and unsplit_members)
                    else valid_members
                )
                scores_all = [asset_info_map[aid][1] for aid in score_basis_members]
                qual_scores = [s for s in scores_all if s > hist_min]
                total_cnt = len(valid_members)
                qual_cnt = sum(1 for aid in valid_members if asset_info_map[aid][1] > hist_min)
                basis_cnt = len(scores_all)
                basis_qual_cnt = len(qual_scores)
                avg_sc = sum(scores_all) / basis_cnt if basis_cnt else 0.0
                qual_avg_sc = sum(qual_scores) / basis_qual_cnt if basis_qual_cnt else avg_sc
                min_sc = min(scores_all) if scores_all else 0.0
                max_sc = max(scores_all) if scores_all else 0.0
                rank_sc = (
                    0.0
                    if (has_subevents_grp and child_lcs_for_grp and not unsplit_members)
                    else qual_avg_sc * math.log(max(1, basis_qual_cnt) + 1)
                )
                cur_scores = [asset_info_map[aid][1] for aid in curated_flag_set if aid in asset_info_map]
                curated_avg_sc = sum(cur_scores) / len(cur_scores) if cur_scores else 0.0

                if pub_set:
                    featured_stats_aids = [aid for aid in valid_members if aid in pub_set]
                    if not featured_stats_aids:
                        featured_stats_aids = [aid for aid in pub_set if aid in asset_info_map]
                elif in_featured_parent and curated_flag_set:
                    featured_stats_aids = [aid for aid in curated_flag_set if aid in asset_info_map]
                elif in_featured_parent:
                    org_alb_aids = org_album_aids_by_lc.get(lc, set())
                    featured_stats_aids = [aid for aid in valid_members if aid in org_alb_aids]
                else:
                    featured_stats_aids = []

                feat_scores = [asset_info_map[aid][1] for aid in featured_stats_aids if aid in asset_info_map]
                feat_stats_cnt = len(feat_scores)
                feat_avg_sc = sum(feat_scores) / feat_stats_cnt if feat_stats_cnt else 0.0
                feat_min_sc = min(feat_scores) if feat_scores else 0.0
                feat_max_sc = max(feat_scores) if feat_scores else 0.0

                photos_folders_list = [
                    {
                        "album_name": fv.get("album_name") or name,
                        "parent_folder": fv["parent_folder"],
                        "full_path": fv["full_path"],
                        "asset_count": max(int(fv["asset_count"] or 0), len(fv["_aids"])),
                        "library_scope": fv.get("library_scope", "all_media"),
                    }
                    for fv in sorted(
                        raw_f_bucket.values(),
                        key=lambda x: (
                            0 if x.get("library_scope") == "organizer" else 1,
                            0
                            if str(x.get("parent_folder") or "").lower() in ("published", "curated")
                            else (2 if str(x.get("parent_folder") or "").lower() == "highrated assets" else 1),
                            x["full_path"].lower(),
                        ),
                    )
                ]
                org_mapped_cnt = sum(1 for aid in valid_members if aid in mapped_src_aids)
                org_targets_agg: dict[str, dict] = {}
                for aid in valid_members:
                    for oref in org_folders_by_src_aid.get(aid, []):
                        k_fp = oref["full_path"].lower()
                        t_ent = org_targets_agg.setdefault(
                            k_fp,
                            {
                                "album_name": oref["album_name"],
                                "parent_folder": oref["parent_folder"],
                                "full_path": oref["full_path"],
                                "matched_count": 0,
                            },
                        )
                        t_ent["matched_count"] += 1
                org_target_folders_list = sorted(
                    org_targets_agg.values(),
                    key=lambda x: (-x["matched_count"], x["full_path"].lower()),
                )
                parents_sorted = sorted(album_parents_by_lc.get(lc, set()))

                sf_url_final = "" if is_new_pipeline_unpub else (cm.get("shutterfly_url") or pub_sf_url_by_lc.get(lc, ""))
                yt_url_final = "" if is_new_pipeline_unpub else (cm.get("youtube_url") or pub_yt_url_by_lc.get(lc, ""))
                sf_cnt = 0 if is_new_pipeline_unpub else len(pub_sf_aids_by_lc.get(lc, set()))
                yt_cnt = 0 if is_new_pipeline_unpub else len(pub_yt_aids_by_lc.get(lc, set()))
                last_pub_raw = "" if is_new_pipeline_unpub else last_pub_by_lc.get(lc, "")
                pub_local_str = last_pub_raw[:10] if last_pub_raw else ""

                is_historical_m500 = (
                    raw_stage == "M500"
                    and pub_cnt > 0
                    and not has_uncurated_active
                )

                if is_deduped_grp:
                    cur_cnt = 0
                    curation_mismatch_cnt = 0
                    m_status = "M100"
                    st_detail = f"Deduped → {dedup_canonical_target} (Remove in All-Media)"
                elif has_subevents_grp:
                    cur_cnt = 0
                    curation_mismatch_cnt = 0
                    m_status = "M100"
                    st_detail = (
                        f"Umbrella Event · {len(child_lcs_for_grp)} Subevent(s) · {unsplit_cnt}/{total_cnt} unsplit"
                        if child_lcs_for_grp
                        else "Contains Subevents (Split Before Curating)"
                    )
                elif is_historical_m500 or (in_featured_parent and not is_asset_featured_cat and pub_cnt > 0) or (curation_matches_log and pub_cnt >= candidate_cur_cnt and pub_cnt > 0):
                    cur_cnt = max(candidate_cur_cnt, pub_cnt)
                    curation_mismatch_cnt = 0
                    m_status = "M500"
                    st_detail = "Published Complete"
                elif curation_matches_log:
                    cur_cnt = candidate_cur_cnt
                    curation_mismatch_cnt = 0
                    if raw_stage == "M450" or pub_cnt > 0:
                        m_status = "M450"
                        st_detail = f"Partially Published ({pub_cnt})"
                    elif raw_stage == "M400" or fs_curated_exists:
                        m_status = "M400"
                        st_detail = "Curated & Exported"
                    elif is_asset_featured_cat:
                        m_status = "M400"
                        st_detail = "Featured Asset (Ready to Publish)"
                    else:
                        m_status = "M300"
                        st_detail = "Curated (Needs Export)"
                else:
                    # Curated items do NOT match ln(N) expectation -> treat Moment as UNCURATED and disallow Publish!
                    cur_cnt = 0
                    curation_mismatch_cnt = prior_cur_cnt if (prior_cur_cnt > 0 and prior_cur_cnt != exp_cur_cnt) else 0
                    if tbc_exists:
                        m_status = "M200"
                        st_detail = f"ToBeCurated ({tbc_cnt})"
                    elif parents_sorted == ["Generic Moments"]:
                        m_status = "Generic"
                        st_detail = "Generic Moment"
                    else:
                        m_status = "M100"
                        st_detail = (
                            f"Uncurated ({curation_mismatch_cnt} prior cur ≠ ln target {exp_cur_cnt})"
                            if curation_mismatch_cnt > 0
                            else "In Moments"
                        )

                too_recent = False
                days_rem = 0
                if last_pub_raw:
                    p_dt = m._parse_utc_dt(last_pub_raw)
                    if p_dt and (now_local - p_dt).days < 30:
                        too_recent = True
                        days_rem = max(1, 30 - (now_local - p_dt).days)

                has_unpub_cur = (not has_subevents_grp) and curation_matches_log and cur_cnt > pub_cnt and cur_cnt > 0
                if has_subevents_grp:
                    can_pub_str, can_pub_ok = "🔒 Subevents", False
                elif not has_unpub_cur:
                    can_pub_str, can_pub_ok = ("✅ Complete" if m_status == "M500" else "—"), False
                elif too_recent:
                    can_pub_str, can_pub_ok = f"⏳ {days_rem}d", False
                else:
                    can_pub_str, can_pub_ok = "✅ Yes", True

                # Step 2B pending publishing breakdown (ONLY allowed when curation_matches_log is True!)
                cur_candidate_aids = (
                    [aid for aid in valid_members if aid in candidate_cur_set and aid not in pub_set]
                    if curation_matches_log
                    else []
                )
                pending_pub_cnt = len(cur_candidate_aids) if curation_matches_log else 0
                if curation_matches_log and pending_pub_cnt > 0 and m_status in ("M300", "M400", "M450"):
                    propose_next_cnt = pending_pub_cnt if pending_pub_cnt < 9 else min(9, math.ceil(pending_pub_cnt / 4))
                    propose_next_str = (
                        f"All ({pending_pub_cnt})"
                        if pending_pub_cnt < 9
                        else f"Top {propose_next_cnt} (1/4 of {pending_pub_cnt})"
                    )
                    proposed_pub_preview = [
                        {"filename": asset_info_map[aid][0], "score": round(asset_info_map[aid][1], 4)}
                        for aid in cur_candidate_aids[:propose_next_cnt]
                    ]
                    by_status_counts["ReadyToPublish"] = by_status_counts.get("ReadyToPublish", 0) + 1
                else:
                    propose_next_cnt = 0
                    propose_next_str = "—"
                    proposed_pub_preview = []

                man_cur_flag = bool(curation_matches_log and (cm.get("manually_curated") or (in_org_lib and cur_cnt > 0)))
                photos_cur_exists = bool(cm.get("curated_exists") or 0)
                explicit_pv = str(cm.get("pipeline_version") or "").strip().lower()
                if explicit_pv == "v4" or in_featured_parent:
                    pipeline_ver = "v4"
                    pipeline_lbl = "v4 · Featured DB"
                    featured_kind = (
                        "asset"
                        if (in_featured_parent and lc in featured_cat_names_lc)
                        else ("moment" if in_featured_parent else None)
                    )
                elif not in_org_lib and not bool(cm.get("manually_curated")):
                    pipeline_ver = "v1"
                    pipeline_lbl = "v1 · All-Media"
                    featured_kind = None
                elif photos_cur_exists:
                    pipeline_ver = "v2"
                    pipeline_lbl = "v2 · Media Organizer Lib"
                    featured_kind = None
                else:
                    pipeline_ver = "v3"
                    pipeline_lbl = "v3 · Media Organizer DB"
                    featured_kind = None
                if m_status == "M500" and pipeline_ver == "v1":
                    by_status_counts["M500_v1"] = by_status_counts.get("M500_v1", 0) + 1

                dates_clean = sorted(
                    asset_info_map[aid][2][:10]
                    for aid in valid_members
                    if asset_info_map[aid][2] and len(asset_info_map[aid][2]) >= 10
                )
                earliest_dt = dates_clean[0] if dates_clean else ""
                date_range_str = (
                    f"{dates_clean[0]} .. {dates_clean[-1]}"
                    if len(dates_clean) > 1 and dates_clean[0] != dates_clean[-1]
                    else (dates_clean[0] if dates_clean else "—")
                )

                batch_counts: dict[str, int] = {}
                for aid in valid_members:
                    mo = asset_info_map[aid][3]
                    if mo:
                        batch_counts[mo] = batch_counts.get(mo, 0) + 1
                batches_list = [
                    {
                        "month": mo_k,
                        "status_code": batch_status_by_month.get(mo_k, "—"),
                        "count": batch_counts[mo_k],
                    }
                    for mo_k in sorted(batch_counts.keys())
                ]

                t_info = tag_status_by_lc.get(lc)
                is_tagged = bool(t_info) or any(aid in tagged_aids for aid in valid_members)
                is_disj = qual_cnt < 2 and pub_cnt == 0

                by_status_counts[m_status] = by_status_counts.get(m_status, 0) + 1
                if has_subevents_grp or parent_moment_grp:
                    by_status_counts["Subevents"] = by_status_counts.get("Subevents", 0) + 1
                if is_disj and not has_subevents_grp:
                    by_status_counts["Disjoint"] = by_status_counts.get("Disjoint", 0) + 1

                preview_assets = [
                    {
                        "asset_id": aid,
                        "filename": asset_info_map[aid][0],
                        "score": round(asset_info_map[aid][1], 4),
                        "media_type": asset_info_map[aid][5],
                        "is_curated": bool(aid in curated_flag_set),
                        "is_published": bool(aid in pub_set),
                    }
                    for aid in valid_members[:6]
                ]

                valid_members_by_lc[lc] = set(valid_members)
                is_true_moment_by_lc[lc] = bool(
                    in_org_lib
                    or pub_cnt > 0
                    or bool(moments_col_aids_by_lc.get(lc))
                    or any(
                        p.lower() in ("moments", "memories", "curated", "published", "tobecurated", "generic moments", "yyyy-mm-dd")
                        for p in parents_sorted
                    )
                )

                valid_set = set(valid_members)
                searchable_aids = [
                    *valid_members,
                    *[aid for aid in sorted(own_active_aids) if aid not in valid_set and aid in asset_info_map],
                ]

                creator_basis_aids = valid_members if valid_members else searchable_aids
                mom_creator_counts: dict[str, int] = {}
                for _caid in creator_basis_aids:
                    c_nm = asset_creator_map.get(_caid, "Shared/Other")
                    mom_creator_counts[c_nm] = mom_creator_counts.get(c_nm, 0) + 1
                mom_creators_sorted = sorted(
                    mom_creator_counts.keys(),
                    key=lambda c: (1 if c == "Shared/Other" else 0, -mom_creator_counts[c], c.lower()),
                )

                unified_groupings.append(
                    {
                        "grouping_id": f"moment::{name}",
                        "kind": "moment",
                        "name": name,
                        "moment_status": m_status,
                        "status_detail": st_detail,
                        "is_disjoint": is_disj,
                        "is_duplicate_group": False,
                        "is_deduped_group": is_deduped_grp,
                        "duplicate_of_moment": dedup_canonical_target,
                        "has_subevents": has_subevents_grp,
                        "parent_moment_name": parent_moment_grp,
                        "unsplit_assets_count": unsplit_cnt,
                        "subevents": [],
                        "manually_curated": man_cur_flag,
                        "pipeline_version": pipeline_ver,
                        "pipeline_label": pipeline_lbl,
                        "featured_kind": featured_kind,
                        "creators": mom_creators_sorted,
                        "creator_counts": mom_creator_counts,
                        "shared_with": cm.get("shared_with") or [],
                        "curation_matches_log": curation_matches_log,
                        "curation_mismatch_count": curation_mismatch_cnt,
                        "can_publish_str": can_pub_str,
                        "can_publish_ok": can_pub_ok,
                        "pending_publish_count": pending_pub_cnt,
                        "propose_next_count": propose_next_cnt,
                        "propose_next_str": propose_next_str,
                        "proposed_publish_preview": proposed_pub_preview,
                        "parent_folders": parents_sorted,
                        "photos_folders": photos_folders_list,
                        "organizer_target_folders": org_target_folders_list,
                        "source_all_media_folders": source_all_media_list,
                        "in_organizer_library": in_org_lib,
                        "organizer_mapped_count": org_mapped_cnt,
                        "curated_folder_exists": fs_curated_exists,
                        "published_folder_exists": fs_published_exists,
                        "pub_rec_folder_exists": fs_pub_rec_exists,
                        "total_assets": total_cnt,
                        "event_total_assets": event_total_cnt,
                        "expected_curated_count": exp_cur_cnt,
                        "expected_curated_ln": exp_cur_ln,
                        "qualified_assets": qual_cnt,
                        "unique_count": total_cnt,
                        "curated_count": cur_cnt,
                        "to_be_curated_count": tbc_cnt,
                        "published_count": pub_cnt,
                        "shutterfly_count": sf_cnt,
                        "youtube_count": yt_cnt,
                        "shutterfly_url": sf_url_final,
                        "youtube_url": yt_url_final,
                        "published_at_local": pub_local_str,
                        "duplicate_count": 0,
                        "avg_score": round(avg_sc, 4),
                        "curated_avg_score": round(curated_avg_sc, 4),
                        "featured_count": feat_stats_cnt,
                        "featured_avg_score": round(feat_avg_sc, 4),
                        "featured_min_score": round(feat_min_sc, 4),
                        "featured_max_score": round(feat_max_sc, 4),
                        "qualified_avg_score": round(qual_avg_sc, 4),
                        "min_score": round(min_sc, 4),
                        "max_score": round(max_sc, 4),
                        "rank_score": round(rank_sc, 4),
                        "earliest_date": earliest_dt,
                        "date_range": date_range_str,
                        "batches": batches_list,
                        "is_tagged": is_tagged,
                        "paradigm_confirmed": bool(t_info and t_info.get("paradigm_confirmed")),
                        "tag_summary": (t_info or {}).get("tag_summary", ""),
                        "asset_filenames": [asset_info_map[aid][0] for aid in searchable_aids if asset_info_map[aid][0]],
                        "asset_ids": searchable_aids,
                        "preview_assets": preview_assets,
                    }
                )

            # 6. Add Unassigned Groupings from Mode [M] clustering engine (excluding any asset already in a Moment grouping)
            moment_grouped_aids: set[str] = set()
            for lc_m, s_m in valid_members_by_lc.items():
                if is_true_moment_by_lc.get(lc_m):
                    moment_grouped_aids.update(s_m)
                    moment_grouped_aids.update(moments_col_aids_by_lc.get(lc_m, set()))
                    moment_grouped_aids.update(pub_aids_by_lc.get(lc_m, set()))

            try:
                mode_m_data = m._compute_mode_m_from_db(cur, hist_min, None)
            except sqlite3.OperationalError:
                mode_m_data = {}
            unassigned_clusters = mode_m_data.get("unassigned_clusters", [])
            for grp in unassigned_clusters:
                c_assets = [
                    a
                    for a in (grp.get("assets") or [])
                    if (a.get("asset_id") or "") not in migrated_aids
                    and (a.get("asset_id") or "") not in moment_grouped_aids
                ]
                if not c_assets:
                    continue
                c_scores = [float(a.get("score_normalized") or 0.0) for a in c_assets]
                non_dup_scores = [
                    float(a.get("score_normalized") or 0.0)
                    for a in c_assets
                    if not a.get("is_duplicate_copy")
                ]
                total_c = len(c_assets)
                qual_c = sum(1 for s in c_scores if s > hist_min)
                uniq_c = int(grp.get("unique_count") if grp.get("unique_count") is not None else len(non_dup_scores))
                dup_c = int(grp.get("duplicate_copy_count") or 0)
                avg_c = sum(c_scores) / total_c if total_c else 0.0
                qual_avg_c = sum(non_dup_scores) / len(non_dup_scores) if non_dup_scores else avg_c
                min_c = min(c_scores) if c_scores else 0.0
                max_c = max(c_scores) if c_scores else 0.0
                rank_c = qual_avg_c * math.log(max(1, uniq_c) + 1)

                c_dates = sorted(
                    str(a.get("capture_timestamp") or "")[:10]
                    for a in c_assets
                    if a.get("capture_timestamp") and len(str(a.get("capture_timestamp"))) >= 10
                )
                earliest_c = c_dates[0] if c_dates else ""
                date_range_c = (
                    f"{c_dates[0]} .. {c_dates[-1]}"
                    if len(c_dates) > 1 and c_dates[0] != c_dates[-1]
                    else (c_dates[0] if c_dates else "—")
                )

                b_counts: dict[str, int] = {}
                inline_assets: list[dict] = []
                unass_org_targets_agg: dict[str, dict] = {}
                unass_org_mapped_cnt = 0
                for a in c_assets:
                    mo_a = str(a.get("month") or "").strip()
                    b_st = batch_status_by_month.get(mo_a, "—")
                    if mo_a:
                        b_counts[mo_a] = b_counts.get(mo_a, 0) + 1
                    aid_a = a.get("asset_id") or ""
                    m_type_a = asset_info_map.get(aid_a, ("", 0.0, "", "", "", "photo"))[5]
                    a_in_org = aid_a in mapped_src_aids
                    if a_in_org:
                        unass_org_mapped_cnt += 1
                    a_org_refs = org_folders_by_src_aid.get(aid_a, [])
                    for oref in a_org_refs:
                        k_fp = oref["full_path"].lower()
                        t_ent = unass_org_targets_agg.setdefault(
                            k_fp,
                            {
                                "album_name": oref["album_name"],
                                "parent_folder": oref["parent_folder"],
                                "full_path": oref["full_path"],
                                "matched_count": 0,
                            },
                        )
                        t_ent["matched_count"] += 1
                    inline_assets.append(
                        {
                            "asset_id": aid_a,
                            "original_filename": a.get("original_filename") or "",
                            "score_normalized": round(float(a.get("score_normalized") or 0.0), 4),
                            "qualified": float(a.get("score_normalized") or 0.0) > hist_min,
                            "date_created_utc": a.get("capture_timestamp") or "",
                            "month": mo_a,
                            "batch_status": b_st,
                            "media_type": m_type_a,
                            "primary_owner": asset_creator_map.get(aid_a, "Shared/Other"),
                            "is_duplicate_copy": bool(a.get("is_duplicate_copy")),
                            "duplicate_keeper_filename": a.get("duplicate_keeper_filename") or "",
                            "duplicate_keeper_moment": a.get("duplicate_keeper_moment") or "",
                            "in_moments": False,
                            "in_to_be_curated": False,
                            "in_curated": False,
                            "is_published": False,
                            "in_organizer_library": a_in_org,
                            "organizer_folders": [x["full_path"] for x in a_org_refs],
                            "asset_tags": [],
                        }
                    )

                batches_c = [
                    {
                        "month": mo_k,
                        "status_code": batch_status_by_month.get(mo_k, "—"),
                        "count": b_counts[mo_k],
                    }
                    for mo_k in sorted(b_counts.keys())
                ]

                folder_nm = grp.get("folder") or "Unassigned Group"
                by_status_counts["Unassigned"] = by_status_counts.get("Unassigned", 0) + 1
                if uniq_c < 2:
                    by_status_counts["Disjoint"] = by_status_counts.get("Disjoint", 0) + 1

                unass_creator_counts: dict[str, int] = {}
                for _ua in inline_assets:
                    _uaid = _ua.get("asset_id")
                    if _uaid:
                        c_nm = asset_creator_map.get(_uaid, "Shared/Other")
                        unass_creator_counts[c_nm] = unass_creator_counts.get(c_nm, 0) + 1
                unass_creators_sorted = sorted(
                    unass_creator_counts.keys(),
                    key=lambda c: (1 if c == "Shared/Other" else 0, -unass_creator_counts[c], c.lower()),
                )

                exp_c_cnt, exp_c_ln = m._compute_expected_curated_stats(total_c)
                unified_groupings.append(
                    {
                        "grouping_id": f"unassigned::{folder_nm}",
                        "kind": "unassigned",
                        "name": folder_nm,
                        "moment_status": "Unassigned",
                        "status_detail": grp.get("rule_label") or grp.get("group_type") or "Unassigned Cluster",
                        "rule_id": grp.get("rule_id") or "",
                        "rule_reason": grp.get("rule_reason") or "",
                        "is_disjoint": uniq_c < 2,
                        "creators": unass_creators_sorted,
                        "creator_counts": unass_creator_counts,
                        "manually_curated": False,
                        "curation_matches_log": False,
                        "curation_mismatch_count": 0,
                        "can_publish_str": "—",
                        "can_publish_ok": False,
                        "pending_publish_count": 0,
                        "propose_next_count": 0,
                        "propose_next_str": "—",
                        "proposed_publish_preview": [],
                        "parent_folders": [],
                        "organizer_target_folders": sorted(
                            unass_org_targets_agg.values(),
                            key=lambda x: (-x["matched_count"], x["full_path"].lower()),
                        ),
                        "organizer_mapped_count": unass_org_mapped_cnt,
                        "total_assets": total_c,
                        "event_total_assets": total_c,
                        "expected_curated_count": exp_c_cnt,
                        "expected_curated_ln": exp_c_ln,
                        "qualified_assets": qual_c,
                        "unique_count": uniq_c,
                        "curated_count": 0,
                        "to_be_curated_count": 0,
                        "published_count": 0,
                        "duplicate_count": dup_c,
                        "avg_score": round(avg_c, 4),
                        "qualified_avg_score": round(qual_avg_c, 4),
                        "min_score": round(min_c, 4),
                        "max_score": round(max_c, 4),
                        "rank_score": round(rank_c, 4),
                        "earliest_date": earliest_c,
                        "date_range": date_range_c,
                        "batches": batches_c,
                        "is_tagged": False,
                        "paradigm_confirmed": False,
                        "tag_summary": "",
                        "asset_filenames": [x["original_filename"] for x in inline_assets if x["original_filename"]],
                        "asset_ids": [x["asset_id"] for x in inline_assets if x["asset_id"]],
                        "preview_assets": [
                            {
                                "asset_id": x["asset_id"],
                                "filename": x["original_filename"],
                                "score": x["score_normalized"],
                                "media_type": x["media_type"],
                            }
                            for x in inline_assets[:6]
                        ],
                        "inline_assets": inline_assets,
                    }
                )

            # Initial canonical sort before detecting subset / duplicate All-Media Moment groups:
            # Prefer new-format Moment names (e.g. 'Fishing at Manasquan Inlet - Summer 2024') over legacy date-prefixed names ('2024-06-21 - Manasquan')
            def _canonical_group_sort_key(g: dict) -> tuple:
                lc_k = g["name"].lower()
                has_own_tags = bool(tag_status_by_lc.get(lc_k))
                return (
                    -g["avg_score"],
                    1 if g.get("is_deduped_group") else 0,
                    1 if g.get("is_duplicate_group") else 0,
                    0 if g.get("in_organizer_library") else 1,
                    -g["total_assets"],
                    m._moment_name_format_tier(g["name"]),
                    0 if g.get("paradigm_confirmed") else 1,
                    0 if has_own_tags else 1,
                    0 if g.get("photos_folders") else 1,
                    g["name"].lower(),
                )

            unified_groupings.sort(key=_canonical_group_sort_key)

            # Attach child Subevent summaries onto each Umbrella Parent Event
            grp_by_lc_lookup = {g["name"].lower(): g for g in unified_groupings if g.get("kind") == "moment"}
            for par_lc_k, ch_lcs in child_subevent_lcs_by_parent_lc.items():
                par_g = grp_by_lc_lookup.get(par_lc_k)
                if not par_g:
                    continue
                subs_summary = []
                for ch_lc in ch_lcs:
                    ch_g = grp_by_lc_lookup.get(ch_lc)
                    if ch_g:
                        subs_summary.append(
                            {
                                "name": ch_g["name"],
                                "moment_status": ch_g["moment_status"],
                                "total_assets": ch_g["total_assets"],
                                "curated_count": ch_g["curated_count"],
                                "published_count": ch_g["published_count"],
                                "avg_score": ch_g["avg_score"],
                            }
                        )
                subs_summary.sort(key=lambda s: (-s["avg_score"], s["name"].lower()))
                par_g["subevents"] = subs_summary

            seen_true_moments: list[tuple[str, set[str], bool]] = []
            for g in unified_groupings:
                if g.get("kind") != "moment":
                    continue
                lc_g = g["name"].lower()
                if g.get("is_deduped_group"):
                    by_status_counts["Duplicates"] = by_status_counts.get("Duplicates", 0) + 1
                    continue
                s_cur = valid_members_by_lc.get(lc_g, set())
                if not s_cur or not is_true_moment_by_lc.get(lc_g):
                    continue
                # Never flag an Umbrella Event or a linked Child Subevent as a duplicate Moment
                if g.get("in_organizer_library") or g.get("has_subevents") or g.get("parent_moment_name"):
                    seen_true_moments.append((g["name"], s_cur, bool(g.get("has_subevents"))))
                    continue
                dup_parent_name = ""
                for prev_name, s_prev, prev_is_umbrella in seen_true_moments:
                    if prev_name.lower() != lc_g and s_cur.issubset(s_prev):
                        dup_parent_name = prev_name
                        break
                if dup_parent_name:
                    g["is_duplicate_group"] = True
                    g["duplicate_of_moment"] = dup_parent_name
                    by_status_counts["Duplicates"] = by_status_counts.get("Duplicates", 0) + 1
                else:
                    seen_true_moments.append((g["name"], s_cur, False))

            # Final sort: keep primary canonical Moment ahead of its legacy duplicate / deduped counterpart
            unified_groupings.sort(key=_canonical_group_sort_key)

            total_assets_sum = sum(g["total_assets"] for g in unified_groupings)
            weighted_score_sum = sum(g["avg_score"] * g["total_assets"] for g in unified_groupings)
            overall_avg = round(weighted_score_sum / total_assets_sum, 4) if total_assets_sum else 0.0
            moments_cnt = sum(1 for g in unified_groupings if g["kind"] == "moment")
            unassigned_cnt = sum(1 for g in unified_groupings if g["kind"] == "unassigned")
            in_org_cnt = sum(1 for g in unified_groupings if g.get("in_organizer_library"))
            lib_status = m._get_photos_libraries_status(cur)

            creator_group_counts: dict[str, int] = {}
            for g in unified_groupings:
                for c_nm in (g.get("creators") or []):
                    creator_group_counts[c_nm] = creator_group_counts.get(c_nm, 0) + 1
            available_creators = sorted(
                creator_group_counts.keys(),
                key=lambda c: (1 if c == "Shared/Other" else 0, -creator_group_counts[c], c.lower()),
            )

            return {
                "ok": True,
                "historical_min": round(hist_min, 4),
                "total_groupings": len(unified_groupings),
                "moments_count": moments_cnt,
                "unassigned_count": unassigned_cnt,
                "in_organizer_count": in_org_cnt,
                "total_assets": total_assets_sum,
                "overall_avg_score": overall_avg,
                "by_status": by_status_counts,
                "library_status": lib_status,
                "available_creators": available_creators,
                "groupings": unified_groupings,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


class OpenPhotosAlbumRequest(BaseModel):
    album_name: str
    full_path: Optional[str] = None
    sample_asset_id: Optional[str] = None
    library_scope: Optional[str] = "organizer"  # "organizer" | "all_media" (read-only spotlight)


@router.post("/memories/open-photos-album")
def open_photos_album_in_app(req: OpenPhotosAlbumRequest):
    """Spotlight the requested album in Media Organizer.photoslibrary (default) or read-only in All-Media.photoslibrary."""
    alb_name = (req.album_name or "").strip()
    full_path = (req.full_path or "").strip()
    sample_id = (req.sample_asset_id or "").strip()
    scope = (req.library_scope or "organizer").strip().lower()
    if not alb_name and not sample_id:
        return {"ok": False, "error": "album_name or sample_asset_id is required"}

    mapped_sample_uuid = ""
    if scope == "all_media":
        if not m._is_valid_photos_library(m.APPLE_PHOTOS_LIBRARY_PATH):
            return {"ok": False, "error": f"All-Media.photoslibrary is offline or not mounted at '{m.APPLE_PHOTOS_LIBRARY_PATH}'"}
        src_norm = str(m.APPLE_PHOTOS_LIBRARY_PATH).rstrip("/").lower()
        running_p, open_libs = m._detect_active_photos_app_libraries()
        if not (running_p and any(str(p).rstrip("/").lower() == src_norm for p in open_libs)):
            if running_p:
                subprocess.run(["osascript", "-e", 'tell application "Photos" to quit'], capture_output=True, text=True, timeout=12)
                time.sleep(1.0)
            subprocess.run(["open", "-a", "Photos", str(m.APPLE_PHOTOS_LIBRARY_PATH)], capture_output=True, text=True, timeout=15)
            for _ in range(25):
                time.sleep(0.6)
                r_now, libs_now = m._detect_active_photos_app_libraries()
                if r_now and any(str(p).rstrip("/").lower() == src_norm for p in libs_now):
                    time.sleep(0.6)
                    break
        mapped_sample_uuid = sample_id.split("/")[0] if sample_id else ""
    else:
        ok_act, err_act, _ = m._ensure_organizer_library_active_in_photos()
        if not ok_act:
            return {"ok": False, "error": err_act}
        if sample_id and m.MEDIA_DB_PATH and m.MEDIA_DB_PATH.exists():
            try:
                conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=5)
                try:
                    cur = conn.cursor()
                    m._ensure_organizer_library_tables(cur)
                    row = cur.execute(
                        "SELECT organizer_asset_uuid FROM organizer_asset_map WHERE source_asset_id = ?",
                        (sample_id,),
                    ).fetchone()
                    if row and row[0]:
                        mapped_sample_uuid = str(row[0]).split("/")[0]
                finally:
                    conn.close()
            except Exception:
                pass

    script = """
on run argv
    set targetAlbum to item 1 of argv
    set fullPath to item 2 of argv
    set sampleUuid to item 3 of argv
    tell application "Photos"
        activate
        if targetAlbum is not "" then
            try
                if fullPath is not "" then
                    set pathParts to my splitPath(fullPath)
                    if (count of pathParts) >= 2 then
                        set curFolder to folder (item 1 of pathParts)
                        repeat with idx from 2 to ((count of pathParts) - 1)
                            set curFolder to folder (item idx of pathParts) of curFolder
                        end repeat
                        set matchedAlb to album targetAlbum of curFolder
                        spotlight matchedAlb
                        return "OK|album_path"
                    end if
                end if
            end try
            try
                set matchedAlb2 to first album whose name is targetAlbum
                spotlight matchedAlb2
                return "OK|album_name"
            end try
        end if
        if sampleUuid is not "" then
            try
                spotlight (media item id (sampleUuid & "/L0/001"))
                return "OK|asset"
            end try
        end if
        return "OK|activated"
    end tell
end run

on splitPath(theText)
    set AppleScript's text item delimiters to "/"
    set parts to text items of theText
    set AppleScript's text item delimiters to ""
    set cleanParts to {}
    repeat with p in parts
        set s to p as text
        if s is not "" then set end of cleanParts to s
    end repeat
    return cleanParts
end splitPath
"""
    try:
        proc = subprocess.run(
            ["osascript", "-", alb_name, full_path, mapped_sample_uuid],
            input=script,
            capture_output=True,
            text=True,
            timeout=25,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": (proc.stderr or proc.stdout or "AppleScript error").strip()}
        return {"ok": True, "result": (proc.stdout or "OK").strip()}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/planner/grouping-assets")
def get_unified_grouping_assets(moment_name: str):
    """Return full asset list with batch & moment folder statuses for an expanded Moment grouping."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=20)
        try:
            cur = conn.cursor()
            cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
            min_row = cur.fetchone()
            hist_min = float(min_row[0]) if min_row and min_row[0] else 0.5315

            excluded_aids: set[str] = set()
            try:
                for (aid_ex,) in cur.execute(
                    """
                    SELECT DISTINCT moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE LOWER(moa.album_name) IN ('ignore', 'skippublishing', 'topscore excluded')
                    """
                ).fetchall():
                    if aid_ex:
                        excluded_aids.add(aid_ex)
            except sqlite3.OperationalError:
                pass

            batch_status_by_month: dict[str, str] = {}
            try:
                for m_str, st_code in cur.execute("SELECT month, COALESCE(status_code, '') FROM month_batches").fetchall():
                    if m_str:
                        batch_status_by_month[str(m_str).strip()] = str(st_code or "—")
            except sqlite3.OperationalError:
                pass

            mapped_src_aids, org_folders_by_src_aid = m._reconcile_organizer_albums_from_photos_db(cur)
            migrated_aids: set[str] = set(mapped_src_aids) | set(org_folders_by_src_aid.keys())
            migrated_moment_lcs_by_aid: dict[str, set[str]] = {
                aid_k: {x["album_name"].lower() for x in refs if x.get("album_name")}
                for aid_k, refs in org_folders_by_src_aid.items()
            }
            m_name_lc = m_name.lower()
            in_moments_set: set[str] = set()
            in_tbc_set: set[str] = set()
            in_cur_set: set[str] = set()
            in_pub_folder_set: set[str] = set()
            org_cur_aids: set[str] = set()
            is_org_moment = False
            try:
                for par_nm, lib_scope, aid in cur.execute(
                    """
                    SELECT LOWER(COALESCE(moa.parent_folder_name, 'moments')),
                           LOWER(COALESCE(moa.library_scope, 'all_media')),
                           moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE moa.is_folder = 0 AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
                    """,
                    (m_name,),
                ).fetchall():
                    if lib_scope == "organizer":
                        is_org_moment = True
                        if aid and par_nm in ("curated", "published"):
                            org_cur_aids.add(aid)
                    if not aid:
                        continue
                    if par_nm == "tobecurated":
                        in_tbc_set.add(aid)
                    elif par_nm == "curated":
                        in_cur_set.add(aid)
                    elif par_nm == "published":
                        in_cur_set.add(aid)
                        in_pub_folder_set.add(aid)
                    elif par_nm == "highrated assets":
                        pass
                    else:
                        in_moments_set.add(aid)
            except sqlite3.OperationalError:
                pass

            pub_set: set[str] = set()
            is_unpub_org_stage = False
            try:
                cm_g_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                mc_g_expr = "COALESCE(manually_curated, 0)" if "manually_curated" in cm_g_cols else "0"
                cm_g_row = cur.execute(
                    f"SELECT COALESCE(memory_stage, ''), {mc_g_expr} FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (m_name,),
                ).fetchone()
                if cm_g_row and bool(cm_g_row[1]) and str(cm_g_row[0] or "").strip().upper() in ("M100", "M200", "M300", "M400"):
                    is_unpub_org_stage = True
            except sqlite3.OperationalError:
                pass
            if not is_unpub_org_stage:
                try:
                    for (aid_p,) in cur.execute(
                        "SELECT DISTINCT asset_uuid FROM publications WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                        (m_name,),
                    ).fetchall():
                        if aid_p:
                            pub_set.add(aid_p)
                except sqlite3.OperationalError:
                    pass

            where_clause, query_params = m._moment_membership_where_sql(m_name)
            try:
                raw_rows = cur.execute(
                    f"""
                    SELECT DISTINCT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.score_normalized, 0.0),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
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
                    LIMIT 500
                    """,
                    query_params,
                ).fetchall()
            except sqlite3.OperationalError:
                raw_rows = cur.execute(
                    f"""
                    SELECT DISTINCT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.score_normalized, 0.0),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
                        0,
                        0.0,
                        0,
                        0,
                        0,
                        'Unknown',
                        'Shared/Other'
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    WHERE {where_clause}
                      AND COALESCE(a.removed_from_source, 0) = 0
                    ORDER BY COALESCE(v.score_normalized, 0.0) DESC, a.date_created_utc ASC
                    LIMIT 500
                    """,
                    query_params,
                ).fetchall()

            parent_lc_exp = ""
            umbrella_lcs_exp: set[str] = set()
            try:
                cm_exp_cols = m._ensure_subevent_schema(cur)
                if "parent_moment_name" in cm_exp_cols:
                    r_pm = cur.execute(
                        "SELECT COALESCE(parent_moment_name, '') FROM curated_moments WHERE TRIM(LOWER(moment_name)) = ? LIMIT 1",
                        (m_name_lc,),
                    ).fetchone()
                    if r_pm and r_pm[0]:
                        parent_lc_exp = str(r_pm[0]).strip().lower()
                if "has_subevents" in cm_exp_cols:
                    for (u_nm,) in cur.execute(
                        "SELECT TRIM(LOWER(moment_name)) FROM curated_moments WHERE COALESCE(has_subevents, 0) = 1"
                    ).fetchall():
                        if u_nm:
                            umbrella_lcs_exp.add(u_nm)
            except sqlite3.OperationalError:
                pass

            own_rows = []
            for r in raw_rows:
                if not r[0] or r[0] in excluded_aids:
                    continue
                r_mig = migrated_moment_lcs_by_aid.get(r[0], set())
                r_non_umb = r_mig - umbrella_lcs_exp if m_name_lc not in umbrella_lcs_exp else r_mig
                if (
                    r[0] not in migrated_aids
                    or not r_non_umb
                    or m_name_lc in r_mig
                    or (parent_lc_exp and parent_lc_exp in r_mig and not (r_non_umb - {m_name_lc}))
                ):
                    own_rows.append(r)
            org_cur_valid = {r[0] for r in own_rows if r[0] in org_cur_aids}
            effective_cur_set = org_cur_valid if is_org_moment else in_cur_set
            # Keep ALL active assets belonging to the Moment when expanded (with curated keepers ordered first),
            # so the user always sees all Moment assets alongside which one(s) are curated vs uncurated!
            kept_rows = sorted(
                own_rows,
                key=lambda r: (0 if r[0] in effective_cur_set else 1, -float(r[2] or 0.0), str(r[3] or "")),
            )
            aid_list = [r[0] for r in kept_rows]
            try:
                per_asset_tags = m._load_per_asset_tags_map(cur, aid_list)
            except sqlite3.OperationalError:
                per_asset_tags = {}

            assets_enriched = []
            for r in kept_rows:
                aid, fn, sc, dt_s, mo_raw, zkind, dur, w, h, fbytes, cam, owner = r
                mo = str(mo_raw or (dt_s or "")[:7]).strip()
                sc_f = float(sc or 0.0)
                ext = os.path.splitext(fn or "")[1].lower()
                m_type = "video" if (int(zkind or 0) == 1 or ext in m.VIDEO_EXTENSIONS) else "photo"
                assets_enriched.append(
                    {
                        "asset_id": aid,
                        "original_filename": fn or "",
                        "score_normalized": round(sc_f, 4),
                        "qualified": sc_f > hist_min,
                        "date_created_utc": (dt_s or "")[:19],
                        "month": mo,
                        "batch_status": batch_status_by_month.get(mo, "—"),
                        "media_type": m_type,
                        "duration": float(dur or 0.0),
                        "width": int(w or 0),
                        "height": int(h or 0),
                        "file_size_bytes": int(fbytes or 0),
                        "camera_model": cam or "Unknown",
                        "primary_owner": owner or "Shared/Other",
                        "is_duplicate_copy": False,
                        "in_moments": aid in in_moments_set,
                        "in_to_be_curated": aid in in_tbc_set,
                        "in_curated": aid in effective_cur_set,
                        "in_published_folder": aid in in_pub_folder_set,
                        "is_published": aid in pub_set,
                        "in_organizer_library": aid in mapped_src_aids or bool(org_folders_by_src_aid.get(aid)),
                        "organizer_folders": [x["full_path"] for x in org_folders_by_src_aid.get(aid, [])],
                        "asset_tags": per_asset_tags.get(aid, []),
                    }
                )

            return {
                "ok": True,
                "moment_name": m_name,
                "historical_min": round(hist_min, 4),
                "assets": assets_enriched,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


_top_rated_assets_cache: dict = {"ts": 0.0, "rows": None}


@router.get("/planner/top-rated-assets")
def get_top_rated_assets_status(
    limit: int = 100,
    offset: int = 0,
    filter_status: str = "all",
    pipeline_filter: str = "all",
    stage_filter: str = "all",
    search: str = "",
    refresh: bool = False,
):
    """Return top-rated assets ordered by score_normalized with Event / Umbrella / Subevent assignment status."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    now_ts = time.time()
    cached_rows = _top_rated_assets_cache.get("rows")
    if refresh or cached_rows is None or (now_ts - float(_top_rated_assets_cache.get("ts") or 0.0) > 120.0):
        try:
            conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=30)
            try:
                cur = conn.cursor()
                m._ensure_organizer_library_tables(cur)
                m._ensure_subevent_schema(cur)
                cm_cols_tr = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                cm_pv_expr = "COALESCE(cm.pipeline_version, '')" if "pipeline_version" in cm_cols_tr else "''"
                cm_a_pv_expr = "COALESCE(cm_a.pipeline_version, '')" if "pipeline_version" in cm_cols_tr else "''"
                has_zasset = bool(
                    cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ZASSET' LIMIT 1").fetchone()
                )
                zasset_join = "LEFT JOIN ZASSET z ON z.ZUUID = v.asset_id" if has_zasset else ""
                zasset_where = "COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND " if has_zasset else ""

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
                            WHEN 'Curated' THEN 2
                            WHEN 'ToBeCurated' THEN 3
                            WHEN 'Moments' THEN 4
                            WHEN 'Highrated assets' THEN 5
                            ELSE 6
                        END AS folder_rank
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    JOIN org_moments om ON om.moment_key = LOWER(TRIM(moa.album_name))
                    WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND moa.is_folder = 0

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
                        organizer_moment_status,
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
                    COALESCE(obm.in_featured, 0) AS in_featured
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
                parsed: list[dict] = []
                for idx_r, r in enumerate(raw, 1):
                    aid, umb, folders, org_stat, fn, sc, dt_s, mo, dev, mom, sub, cur_alb, org_mom, org_uuid, cm_pce, cm_mc, cm_pv, in_feat = r
                    has_any_moment = bool(mom or org_mom or umb or sub)
                    feat_parts = [
                        part.strip()
                        for part in str(folders or "").split("|")
                        if part.strip().startswith("Featured/") or part.strip() == "Featured"
                    ]
                    asset_in_featured = bool(feat_parts)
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
                    if not has_any_moment:
                        p_ver, p_lbl = None, None
                    elif asset_in_featured:
                        p_ver, p_lbl = "v4", "v4 · Featured DB"
                    elif not org_mom and not int(cm_mc or 0):
                        p_ver, p_lbl = "v1", "v1 · All-Media"
                    elif int(cm_pce or 0) == 1:
                        p_ver, p_lbl = "v2", "v2 · Media Organizer Lib"
                    else:
                        p_ver, p_lbl = "v3", "v3 · Media Organizer DB"
                    parsed.append(
                        {
                            "rank": idx_r,
                            "asset_id": str(aid or ""),
                            "umbrella_event": str(umb).strip() if umb else None,
                            "media_organizer_folders": str(folders).strip() if folders else None,
                            "organizer_moment_status": str(org_stat).strip() if org_stat else None,
                            "original_filename": str(fn or ""),
                            "score_normalized": float(sc or 0.0),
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
                            "asset_featured_tags": asset_feat_tags_by_aid.get(str(aid or ""), []),
                        }
                    )
                cached_rows = parsed
                _top_rated_assets_cache["ts"] = now_ts
                _top_rated_assets_cache["rows"] = cached_rows
            finally:
                conn.close()
        except Exception as e:
            return {"ok": False, "error": str(e)}

    total_ranked = len(cached_rows)
    assigned_cnt = 0
    subevent_cnt = 0
    umbrella_only_cnt = 0
    unassigned_cnt = 0
    for item in cached_rows:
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

    f_mode = (filter_status or "all").strip().lower()
    p_mode = (pipeline_filter or "all").strip().lower()
    s_mode = (stage_filter or "all").strip().lower()
    q_lc = (search or "").strip().lower()
    filtered: list[dict] = []
    for item in cached_rows:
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
        if p_mode == "v4" and p_ver != "v4":
            continue
        elif p_mode == "non_v4" and p_ver == "v4":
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
                ]
            ).lower()
            if q_lc not in hay:
                continue
        filtered.append(item)

    safe_limit = max(1, min(1000, int(limit or 100)))
    safe_offset = max(0, int(offset or 0))
    return {
        "ok": True,
        "summary": {
            "total_ranked": total_ranked,
            "assigned_count": assigned_cnt,
            "unassigned_count": unassigned_cnt,
            "subevent_count": subevent_cnt,
            "umbrella_only_count": umbrella_only_cnt,
            "filtered_total": len(filtered),
        },
        "limit": safe_limit,
        "offset": safe_offset,
        "assets": filtered[safe_offset : safe_offset + safe_limit],
    }


@router.get("/planner/unassigned-nearby")
def get_unassigned_nearby_assets(asset_id: str, hours: int = 24):
    """Find unassigned assets captured within +/- `hours` of a seed asset so they can be tagged together as a Moment."""
    from backend.routers import media as m

    seed_id = (asset_id or "").strip()
    if not seed_id:
        return {"ok": False, "error": "asset_id is required"}
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    safe_hours = max(1, min(168, int(hours or 24)))
    conn = sqlite3.connect(f"file:{m.MEDIA_DB_PATH}?mode=ro", uri=True, timeout=15)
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
    from backend.routers import media as m

    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    conn = sqlite3.connect(f"file:{m.MEDIA_DB_PATH}?mode=ro", uri=True, timeout=20)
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
        },
        "limit": len(filtered),
        "offset": 0,
        "assets": filtered,
    }




