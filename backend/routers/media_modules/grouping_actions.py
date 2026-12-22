"""All Groupings [G] Actions, Apple Photos Album Spotlight & Grouping Assets Lookup."""

import json
import os
import sqlite3
import subprocess
import time
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()

from backend.routers.media_modules.media_core import (
    DedupMomentGroupingRequest,
    DismissDedupedGroupingRequest,
    media_facade as m,
)


@router.post("/memories/dismiss-deduped-grouping")
def dismiss_deduped_moment_grouping(req: DismissDedupedGroupingRequest):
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
def dedup_moment_grouping(req: DedupMomentGroupingRequest):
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
        res_txt = (proc.stdout or "OK").strip()
        if alb_name and res_txt == "OK|activated":
            lib_label = "All-Media" if scope == "all_media" else "Media Organizer"
            return {
                "ok": False,
                "error": f"Album '{full_path or alb_name}' was not found in {lib_label}.photoslibrary (it may be tracked in DB-only mode).",
            }
        return {"ok": True, "result": res_txt}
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
            from .tag_helpers import _compute_people_rank_score, _load_per_asset_face_metrics

            face_metrics_map = _load_per_asset_face_metrics(cur, aid_list)
            try:
                dup_map = m._detect_duplicates_for_asset_list(conn, cur, aid_list, hist_min, excluded_aids)
            except Exception:
                dup_map = {}

            assets_enriched = []
            for r in kept_rows:
                aid, fn, sc, dt_s, mo_raw, zkind, dur, w, h, fbytes, cam, owner = r
                mo = str(mo_raw or (dt_s or "")[:7]).strip()
                sc_f = float(sc or 0.0)
                ext = os.path.splitext(fn or "")[1].lower()
                m_type = "video" if (int(zkind or 0) == 1 or ext in m.VIDEO_EXTENSIONS) else "photo"
                d_info = dup_map.get(aid)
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
                        "is_duplicate_copy": bool(d_info),
                        "duplicate_keeper_id": d_info["duplicate_keeper_id"] if d_info else None,
                        "duplicate_keeper_filename": d_info["duplicate_keeper_filename"] if d_info else None,
                        "duplicate_keeper_moment": d_info["duplicate_keeper_moment"] if d_info else None,
                        "duplicate_match_tier": d_info["duplicate_match_tier"] if d_info else None,
                        "duplicate_similarity_pct": d_info["duplicate_similarity_pct"] if d_info else None,
                        "duplicate_enrichment_flags": d_info.get("duplicate_enrichment_flags", []) if d_info else [],
                        "in_moments": aid in in_moments_set,
                        "in_to_be_curated": aid in in_tbc_set,
                        "in_curated": aid in effective_cur_set,
                        "in_published_folder": aid in in_pub_folder_set,
                        "is_published": aid in pub_set,
                        "in_organizer_library": aid in mapped_src_aids or bool(org_folders_by_src_aid.get(aid)),
                        "organizer_folders": [x["full_path"] for x in org_folders_by_src_aid.get(aid, [])],
                        "asset_tags": per_asset_tags.get(aid, []),
                        "face_count": int(face_metrics_map[aid]["face_count"]) if aid in face_metrics_map else 0,
                        "named_face_count": int(face_metrics_map[aid]["named_face_count"]) if aid in face_metrics_map else 0,
                        "recognized_people": face_metrics_map[aid]["recognized_people"] if aid in face_metrics_map else [],
                        "avg_face_quality": float(face_metrics_map[aid]["avg_face_quality"]) if aid in face_metrics_map else 0.0,
                        "smiling_face_count": int((face_metrics_map.get(aid) or {}).get("smiling_face_count", 0)),
                        "closed_eyes_count": int((face_metrics_map.get(aid) or {}).get("closed_eyes_count", 0)),
                        "people_rank_score": _compute_people_rank_score(sc_f, face_metrics_map.get(aid)),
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


