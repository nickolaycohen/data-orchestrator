"""Media Cleanup & Device Reclaim endpoints."""

import os
import sqlite3
import subprocess
import time
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, Response

router = APIRouter()

from backend.routers.media_modules.media_core import (
    MarkRemovedRequest,
    media_facade as m,
)


@router.post("/cleanup/sync-inventory")
def sync_cleanup_device_inventory(camera_model: Optional[str] = None):
    """Scans Priority 4 ManagedIntake folders and maps assets physically present on devices to media_organizer.db."""
    try:
        res = m._run_device_inventory_sync(target_device=camera_model)
        if res.get("ok"):
            m._cleanup_devices_cache["timestamp"] = 0.0
            m._cleanup_devices_cache["payload"] = None
        return res
    except Exception as e:
        return {"ok": False, "error": str(e), "devices": []}


@router.get("/cleanup/devices")
def get_cleanup_devices(refresh: bool = False):
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {
            "connected": False,
            "error": "Media database unavailable",
            "summary": {},
            "owners": []
        }

    now = time.time()
    if not refresh and m._cleanup_devices_cache["payload"] and (now - m._cleanup_devices_cache["timestamp"] < 300):
        return m._cleanup_devices_cache["payload"]

    if refresh:
        try:
            m._run_device_inventory_sync()
        except Exception:
            pass

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            m._ensure_carrier_device_schema(conn)
            cur = conn.cursor()
            cur.execute("""
                WITH scored_assets AS (
                    SELECT 
                        a.asset_id,
                        COALESCE(a.carrier_device, NULLIF(TRIM(a.resolved_camera_model), ''), zea.ZCAMERAMODEL, 'Unknown') AS camera_model,
                        COALESCE(do.owner_name, 'Shared/Other') AS primary_owner,
                        COALESCE(do.is_active, 0) AS is_active,
                        COALESCE(o.is_family, 0) AS is_family,
                        do.start_date AS owner_start_date,
                        do.end_date AS owner_end_date,
                        COALESCE(v.score_normalized, 0.0) AS score_normalized,
                        COALESCE(aaa.ZORIGINALFILESIZE, 0) AS file_size_bytes,
                        NTILE(4) OVER (
                            PARTITION BY COALESCE(a.carrier_device, NULLIF(TRIM(a.resolved_camera_model), ''), zea.ZCAMERAMODEL, 'Unknown')
                            ORDER BY COALESCE(v.score_normalized, 0.0) ASC
                        ) AS score_quartile
                    FROM assets a
                    LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                    LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON za.ZADDITIONALATTRIBUTES = aaa.Z_PK
                    LEFT JOIN ZEXTENDEDATTRIBUTES zea ON za.ZEXTENDEDATTRIBUTES = zea.Z_PK
                    LEFT JOIN device_owners do ON do.camera_model = COALESCE(a.carrier_device, NULLIF(TRIM(a.resolved_camera_model), ''), zea.ZCAMERAMODEL)
                        AND (
                            do.is_active = 1
                            OR (
                                (do.start_date IS NULL OR do.start_date <= date(za.ZDATECREATED + 978307200, 'unixepoch'))
                                AND (do.end_date IS NULL OR do.end_date >= date(za.ZDATECREATED + 978307200, 'unixepoch'))
                            )
                        )
                    LEFT JOIN owners o ON o.name = do.owner_name
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    WHERE COALESCE(a.removed_from_source, 0) = 0
                ),
                actual_stats AS (
                    SELECT
                        daa.camera_model,
                        COUNT(*) AS actual_total_count,
                        ROUND(SUM(sa.file_size_bytes) / 1073741824.0, 2) AS actual_total_gb,
                        COUNT(CASE WHEN sa.score_quartile IN (1, 2) THEN 1 END) AS actual_low_count,
                        ROUND(SUM(CASE WHEN sa.score_quartile IN (1, 2) THEN sa.file_size_bytes ELSE 0 END) / 1073741824.0, 2) AS actual_low_gb
                    FROM device_actual_assets daa
                    JOIN scored_assets sa ON sa.asset_id = daa.asset_id
                    GROUP BY daa.camera_model
                ),
                dev_agg AS (
                    SELECT 
                        primary_owner,
                        camera_model,
                        COUNT(CASE WHEN score_quartile IN (1, 2) THEN 1 END) AS low_quality_count,
                        ROUND(SUM(CASE WHEN score_quartile IN (1, 2) THEN file_size_bytes ELSE 0 END) / 1073741824.0, 2) AS low_quality_gb,
                        COUNT(*) AS total_assets,
                        ROUND(SUM(file_size_bytes) / 1073741824.0, 2) AS total_gb,
                        ROUND(MIN(score_normalized), 4) AS min_score,
                        ROUND(MAX(CASE WHEN score_quartile = 2 THEN score_normalized END), 4) AS q2_max_score,
                        MAX(is_active) AS is_active,
                        MIN(owner_start_date) AS start_date,
                        MAX(owner_end_date) AS end_date,
                        MAX(is_family) AS is_family
                    FROM scored_assets
                    GROUP BY primary_owner, camera_model
                )
                SELECT
                    da.*,
                    dis.folder_path,
                    dis.total_files_on_device,
                    dis.synced_at_utc,
                    COALESCE(act.actual_low_count, 0),
                    COALESCE(act.actual_low_gb, 0.0),
                    COALESCE(act.actual_total_count, 0),
                    COALESCE(act.actual_total_gb, 0.0)
                FROM dev_agg da
                LEFT JOIN device_inventory_snapshots dis ON dis.camera_model = da.camera_model
                LEFT JOIN actual_stats act ON act.camera_model = da.camera_model
                ORDER BY da.primary_owner ASC, da.low_quality_gb DESC, da.low_quality_count DESC;
            """)
            rows = cur.fetchall()

            owner_dict = {}
            grand_low_count = 0
            grand_low_gb = 0.0
            grand_total_count = 0
            grand_total_gb = 0.0

            active_devices_count = 0
            active_low_count = 0
            active_low_gb = 0.0
            active_total_count = 0
            active_total_gb = 0.0

            for r in rows:
                p_owner = r[0] or "Shared/Other"
                c_model = r[1]
                l_cnt = r[2] or 0
                l_gb = r[3] or 0.0
                t_cnt = r[4] or 0
                t_gb = r[5] or 0.0
                min_s = r[6] if r[6] is not None else 0.0
                max_s = r[7] if r[7] is not None else 0.0
                is_act = bool(r[8])
                s_date = r[9]
                e_date = r[10]
                is_fam = bool(r[11]) if len(r) > 11 else False
                snap_folder = r[12]
                snap_total_files = r[13] or 0
                snap_synced_at = r[14]
                act_low_cnt = r[15] or 0
                act_low_gb = r[16] or 0.0
                act_tot_cnt = r[17] or 0
                act_tot_gb = r[18] or 0.0
                has_snap = bool(snap_synced_at)

                if p_owner not in owner_dict:
                    owner_dict[p_owner] = {
                        "owner_name": p_owner,
                        "is_family": is_fam,
                        "low_count": 0,
                        "low_gb": 0.0,
                        "total_count": 0,
                        "total_gb": 0.0,
                        "active_low_count": 0,
                        "active_low_gb": 0.0,
                        "active_total_count": 0,
                        "active_total_gb": 0.0,
                        "active_device_count": 0,
                        "devices": []
                    }
                elif is_fam:
                    owner_dict[p_owner]["is_family"] = True

                owner_dict[p_owner]["low_count"] += l_cnt
                owner_dict[p_owner]["low_gb"] = round(owner_dict[p_owner]["low_gb"] + l_gb, 2)
                owner_dict[p_owner]["total_count"] += t_cnt
                owner_dict[p_owner]["total_gb"] = round(owner_dict[p_owner]["total_gb"] + t_gb, 2)

                if is_act:
                    owner_dict[p_owner]["active_low_count"] += l_cnt
                    owner_dict[p_owner]["active_low_gb"] = round(owner_dict[p_owner]["active_low_gb"] + l_gb, 2)
                    owner_dict[p_owner]["active_total_count"] += t_cnt
                    owner_dict[p_owner]["active_total_gb"] = round(owner_dict[p_owner]["active_total_gb"] + t_gb, 2)
                    owner_dict[p_owner]["active_device_count"] += 1

                    active_devices_count += 1
                    active_low_count += l_cnt
                    active_low_gb += l_gb
                    active_total_count += t_cnt
                    active_total_gb += t_gb

                owner_dict[p_owner]["devices"].append({
                    "camera_model": c_model,
                    "owner": p_owner,
                    "is_family": is_fam,
                    "low_count": l_cnt,
                    "low_gb": l_gb,
                    "total_count": t_cnt,
                    "total_gb": t_gb,
                    "min_score": min_s,
                    "q2_max_score": max_s,
                    "is_active": is_act,
                    "start_date": s_date,
                    "end_date": e_date,
                    "has_actual_snapshot": has_snap,
                    "snapshot_folder": snap_folder,
                    "snapshot_total_files": snap_total_files,
                    "snapshot_synced_at": snap_synced_at,
                    "actual_low_count": act_low_cnt,
                    "actual_low_gb": act_low_gb,
                    "actual_total_count": act_tot_cnt,
                    "actual_total_gb": act_tot_gb
                })

                grand_low_count += l_cnt
                grand_low_gb += l_gb
                grand_total_count += t_cnt
                grand_total_gb += t_gb

            # Sort owners alphabetically, but keep Shared/Other at the end
            def owner_sort_key(name):
                return (1 if name == "Shared/Other" else 0, name.lower())

            sorted_owners = [owner_dict[k] for k in sorted(owner_dict.keys(), key=owner_sort_key)]

            payload = {
                "connected": True,
                "summary": {
                    "total_devices": len(rows),
                    "grand_low_count": grand_low_count,
                    "grand_low_gb": round(grand_low_gb, 2),
                    "grand_total_count": grand_total_count,
                    "grand_total_gb": round(grand_total_gb, 2),
                    "active_devices": active_devices_count,
                    "active_low_count": active_low_count,
                    "active_low_gb": round(active_low_gb, 2),
                    "active_total_count": active_total_count,
                    "active_total_gb": round(active_total_gb, 2)
                },
                "owners": sorted_owners,
                "cached_at": datetime.now(timezone.utc).isoformat()
            }

            m._cleanup_devices_cache["timestamp"] = now
            m._cleanup_devices_cache["payload"] = payload
            return payload
        finally:
            conn.close()
    except Exception as e:
        return {
            "connected": False,
            "error": str(e),
            "summary": {},
            "owners": []
        }

@router.get("/cleanup/candidates")
def get_cleanup_candidates(
    camera_model: str,
    owner: Optional[str] = None,
    quartile: str = "all",          # "all" (Q1+Q2), "1", "2", "all_quartiles" (Q1-Q4)
    media_type: str = "all",        # "all", "video", "photo"
    location_status: str = "possibly",  # "possibly" | "actually"
    limit: int = 50,
    offset: int = 0
):
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable", "candidates": [], "total_count": 0}

    limit = max(1, min(limit, 250))
    offset = max(0, offset)
    location_status = (location_status or "possibly").lower().strip()
    if location_status not in ("possibly", "actually"):
        location_status = "possibly"

    quartile_cond = "score_quartile IN (1, 2)"
    if quartile == "1":
        quartile_cond = "score_quartile = 1"
    elif quartile == "2":
        quartile_cond = "score_quartile = 2"
    elif quartile == "all_quartiles":
        quartile_cond = "score_quartile IN (1, 2, 3, 4)"

    media_cond = ""
    if media_type == "video":
        media_cond = "AND media_type = 'video'"
    elif media_type == "photo":
        media_cond = "AND media_type = 'photo'"

    owner_cond = ""
    if owner and owner != "all":
        owner_cond = "AND primary_owner = ?"

    loc_cond = "AND daa_asset_id IS NOT NULL" if location_status == "actually" else ""

    base_cte = f"""
        WITH all_assets_with_moments AS (
            SELECT 
                a.asset_id,
                a.original_filename,
                a.month,
                a.date_created_utc,
                aaa.ZEXIFTIMESTAMPSTRING AS exif_timestamp_raw,
                COALESCE(a.carrier_device, zea.ZCAMERAMODEL, 'Unknown') AS carrier_device,
                COALESCE(zea.ZCAMERAMODEL, 'Unknown') AS origin_camera_model,
                COALESCE(zea.ZCAMERAMAKE, 'Unknown') AS origin_camera_make,
                COALESCE(do.owner_name, 'Shared/Other') AS primary_owner,
                COALESCE(v.score_normalized, 0.0) AS score_normalized,
                a.aesthetic_score,
                a.google_favorite,
                a.mobile_apple_photos_featured_photos AS apple_featured,
                a.apple_photos_monthly_selection AS apple_monthly_sel,
                CASE 
                    WHEN COALESCE(za.ZKIND, 0) = 1 
                         OR lower(a.original_filename) LIKE '%.mov' 
                         OR lower(a.original_filename) LIKE '%.mp4' 
                         OR lower(a.original_filename) LIKE '%.m4v' 
                         OR lower(a.original_filename) LIKE '%.avi' 
                    THEN 'video' 
                    ELSE 'photo' 
                END AS media_type,
                ROUND(COALESCE(za.ZDURATION, zea.ZDURATION, 0.0), 2) AS duration_sec,
                COALESCE(aaa.ZORIGINALWIDTH, za.ZWIDTH, 0) AS width,
                COALESCE(aaa.ZORIGINALHEIGHT, za.ZHEIGHT, 0) AS height,
                ROUND(COALESCE(zea.ZFPS, 0.0), 1) AS fps,
                COALESCE(
                    a.MomentsAlbumName, 
                    a.curated_album, 
                    a.to_be_curated_album, 
                    ps.published_moments,
                    '—'
                ) AS assigned_moment,
                ps.last_asset_pub,
                aaa.ZORIGINALFILESIZE AS file_size_bytes,
                ROUND(COALESCE(aaa.ZORIGINALFILESIZE, 0) / 1000000.0, 2) AS file_size_mb,
                ROUND(COALESCE(aaa.ZORIGINALFILESIZE, 0) / 1000000000.0, 3) AS file_size_gb,
                daa.asset_id AS daa_asset_id,
                daa.device_filename AS device_filename,
                daa.match_tier AS device_match_tier,
                daa.source_folder AS device_source_folder,
                NTILE(4) OVER (
                    PARTITION BY 1
                    ORDER BY COALESCE(v.score_normalized, 0.0) ASC
                ) AS score_quartile
            FROM assets a
            LEFT JOIN device_actual_assets daa
                ON daa.asset_id = a.asset_id AND daa.camera_model = ?
            LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON za.ZADDITIONALATTRIBUTES = aaa.Z_PK
            LEFT JOIN ZEXTENDEDATTRIBUTES zea ON za.ZEXTENDEDATTRIBUTES = zea.Z_PK
            LEFT JOIN device_owners do ON do.camera_model = COALESCE(daa.camera_model, a.carrier_device, zea.ZCAMERAMODEL)
                AND (
                    do.is_active = 1
                    OR (
                        (do.start_date IS NULL OR do.start_date <= date(za.ZDATECREATED + 978307200, 'unixepoch'))
                        AND (do.end_date IS NULL OR do.end_date >= date(za.ZDATECREATED + 978307200, 'unixepoch'))
                    )
                )
            LEFT JOIN (
                SELECT asset_uuid, GROUP_CONCAT(DISTINCT moment_name) AS published_moments, MAX(published_at_utc) AS last_asset_pub 
                FROM publications 
                GROUP BY asset_uuid
            ) ps ON ps.asset_uuid = a.asset_id
            LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
            WHERE (COALESCE(a.carrier_device, zea.ZCAMERAMODEL, 'Unknown') = ? OR daa.asset_id IS NOT NULL)
              AND COALESCE(a.removed_from_source, 0) = 0
        ),
        base_filtered AS (
            SELECT
                score_quartile,
                original_filename,
                month,
                file_size_mb,
                ROUND(score_normalized, 4) AS score_normalized,
                assigned_moment,
                media_type,
                date_created_utc,
                primary_owner,
                carrier_device,
                origin_camera_model,
                origin_camera_make,
                asset_id,
                file_size_bytes,
                last_asset_pub,
                duration_sec,
                width,
                height,
                fps,
                exif_timestamp_raw,
                daa_asset_id,
                device_filename,
                device_match_tier,
                device_source_folder,
                COUNT(*) OVER () AS possibly_total_count,
                SUM(CASE WHEN daa_asset_id IS NOT NULL THEN 1 ELSE 0 END) OVER () AS actually_total_count
            FROM all_assets_with_moments
            WHERE {quartile_cond} {media_cond} {owner_cond}
        ),
        filtered AS (
            SELECT
                *,
                COUNT(*) OVER () AS filtered_total_count,
                ROUND(SUM(file_size_bytes) OVER () / 1000000.0, 2) AS filtered_total_mb
            FROM base_filtered
            WHERE 1=1 {loc_cond}
        )
    """

    query = base_cte + """
        SELECT
            score_quartile, original_filename, month, file_size_mb, score_normalized,
            assigned_moment, media_type, date_created_utc, primary_owner, carrier_device,
            origin_camera_model, origin_camera_make, asset_id, file_size_bytes, last_asset_pub,
            duration_sec, width, height, fps, exif_timestamp_raw,
            daa_asset_id, device_filename, device_match_tier, device_source_folder,
            possibly_total_count, actually_total_count, filtered_total_count, filtered_total_mb
        FROM filtered
        ORDER BY file_size_bytes DESC
        LIMIT ? OFFSET ?;
    """

    def _normalize_timestamp(exif_ts: Optional[str], utc_ts: Optional[str]) -> str:
        if exif_ts and len(exif_ts) >= 19:
            date_part = exif_ts[:10].replace(":", "-")
            time_part = exif_ts[11:19]
            return f"{date_part} {time_part}"
        if utc_ts:
            cleaned = utc_ts.replace("T", " ").replace("Z", "")
            return cleaned[:19]
        return "—"

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            m._ensure_carrier_device_schema(conn)
            cur = conn.cursor()

            # Fetch snapshot metadata for this device
            cur.execute("""
                SELECT folder_path, total_files_on_device, matched_in_db, synced_at_utc
                FROM device_inventory_snapshots
                WHERE camera_model = ?
            """, (camera_model,))
            snap_row = cur.fetchone()
            has_device_snapshot = bool(snap_row)
            snapshot_folder = snap_row[0] if snap_row else None
            snapshot_total_files = snap_row[1] if snap_row else 0
            snapshot_synced_at = snap_row[3] if snap_row else None

            params = [camera_model, camera_model]
            if owner and owner != "all":
                params.append(owner)
            params.extend([limit, offset])

            cur.execute(query, tuple(params))
            rows = cur.fetchall()

            total_count = 0
            total_mb = 0.0
            possibly_total_count = 0
            actually_total_count = 0
            candidates = []

            for r in rows:
                possibly_total_count = r[24] or 0
                actually_total_count = r[25] or 0
                total_count = r[26] or 0
                total_mb = r[27] or 0.0
                utc_raw = r[7]
                carrier_dev = r[9]
                origin_raw_cam = r[10]
                origin_raw_make = r[11]
                filename = r[1] or ""
                aid = r[12]
                sz_bytes = r[13] or 0
                last_pub = r[14]
                dur_sec = r[15] or 0.0
                w = r[16] or 0
                h = r[17] or 0
                fps_val = r[18] or 0.0
                exif_raw = r[19]
                capture_ts = _normalize_timestamp(exif_raw, utc_raw)

                origin_cam, origin_make = m._infer_origin(origin_raw_cam, origin_raw_make, filename)
                is_actual = r[20] is not None

                candidates.append({
                    "score_quartile": r[0],
                    "original_filename": filename,
                    "month": r[2] or "—",
                    "file_size_mb": r[3] or 0.0,
                    "score_normalized": r[4] if r[4] is not None else 0.0,
                    "assigned_moment": r[5] or "—",
                    "media_type": r[6] or "photo",
                    "date_created_utc": utc_raw or "—",
                    "capture_timestamp": capture_ts,
                    "primary_owner": r[8] or "—",
                    "camera_model": carrier_dev or "—",
                    "carrier_device": carrier_dev or "—",
                    "origin_camera_model": origin_cam,
                    "origin_make": origin_make,
                    "asset_id": aid,
                    "file_size_bytes": sz_bytes,
                    "last_asset_pub": last_pub,
                    "duration_sec": dur_sec,
                    "width": w,
                    "height": h,
                    "fps": fps_val,
                    "actually_on_device": is_actual,
                    "device_location_filename": r[21],
                    "device_match_tier": r[22],
                    "device_source_folder": r[23]
                })

            if not rows:
                count_params = [camera_model, camera_model]
                if owner and owner != "all":
                    count_params.append(owner)
                cur.execute(base_cte + """
                    SELECT
                        COALESCE(MAX(possibly_total_count), 0),
                        COALESCE(MAX(actually_total_count), 0),
                        COUNT(*),
                        ROUND(COALESCE(SUM(file_size_bytes), 0) / 1000000.0, 2)
                    FROM filtered
                """, tuple(count_params))
                c_row = cur.fetchone()
                if c_row:
                    possibly_total_count = c_row[0] or 0
                    actually_total_count = c_row[1] or 0
                    total_count = c_row[2] or 0
                    total_mb = c_row[3] or 0.0

            total_gb = round(total_mb / 1000.0, 2)

            return {
                "ok": True,
                "camera_model": camera_model,
                "owner": owner,
                "quartile": quartile,
                "media_type": media_type,
                "location_status": location_status,
                "has_device_snapshot": has_device_snapshot,
                "snapshot_folder": snapshot_folder,
                "snapshot_total_files": snapshot_total_files,
                "snapshot_synced_at": snapshot_synced_at,
                "possibly_total_count": possibly_total_count,
                "actually_total_count": actually_total_count,
                "limit": limit,
                "offset": offset,
                "total_count": total_count,
                "total_mb": total_mb,
                "total_gb": total_gb,
                "candidates": candidates
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e), "candidates": [], "total_count": 0}


def _resolve_asset_paths(asset_id: str) -> dict:
    """Look up ZDIRECTORY and ZFILENAME in O(1) from media_organizer.db."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {}
    conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=10)
    try:
        cur = conn.cursor()
        cur.execute("""
            SELECT za.ZDIRECTORY, za.ZFILENAME, a.original_filename, COALESCE(za.ZKIND, 0)
            FROM ZASSET za
            LEFT JOIN assets a ON a.asset_id = za.ZUUID
            WHERE za.ZUUID = ?
            LIMIT 1
        """, (asset_id,))
        row = cur.fetchone()
        if not row:
            return {}
        return {
            "zdir": row[0] or "",
            "zfilename": row[1] or "",
            "original_filename": row[2] or "",
            "zkind": row[3] or 0
        }
    finally:
        conn.close()


def _placeholder_svg_response(label: str = "Preview") -> Response:
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 160 120">
      <rect width="160" height="120" rx="8" fill="#131926"/>
      <rect x="2" y="2" width="156" height="116" rx="6" fill="none" stroke="#2d3748" stroke-width="1"/>
      <text x="80" y="56" text-anchor="middle" fill="#8b5cf6" font-family="monospace" font-size="13" font-weight="bold">{label}</text>
      <text x="80" y="76" text-anchor="middle" fill="#64748b" font-family="sans-serif" font-size="10">Offline / No Derivative</text>
    </svg>"""
    return Response(content=svg, media_type="image/svg+xml", headers={"Cache-Control": "public, max-age=300"})


@router.get("/cleanup/thumbnail/{asset_id}")
def get_cleanup_thumbnail(asset_id: str):
    info = _resolve_asset_paths(asset_id)
    if not info:
        return _placeholder_svg_response("Not Found")

    zdir = info["zdir"]
    zfn = info["zfilename"]
    orig_fn = info["original_filename"] or zfn
    ext = (orig_fn.split(".")[-1] if "." in orig_fn else "").upper() or "MEDIA"

    if m.APPLE_PHOTOS_LIBRARY_PATH.exists() and zdir:
        deriv_dir = m.APPLE_PHOTOS_LIBRARY_PATH / "resources" / "derivatives" / zdir
        # Check standard Apple Photos thumbnail derivatives in O(1)
        for suffix in ("_1_105_c.jpeg", "_1_102_o.jpeg", "_1_100_o.jpeg"):
            cand = deriv_dir / f"{asset_id}{suffix}"
            if cand.exists():
                return FileResponse(str(cand), media_type="image/jpeg", headers={"Cache-Control": "public, max-age=3600"})
        # Also check masters/renders or any matching jpeg in that single directory
        if deriv_dir.exists():
            for p in deriv_dir.glob(f"{asset_id}*.jpeg"):
                return FileResponse(str(p), media_type="image/jpeg", headers={"Cache-Control": "public, max-age=3600"})

        # Fallback to original if it is browser-compatible JPEG/PNG
        if zfn and zfn.lower().endswith((".jpg", ".jpeg", ".png")):
            orig_path = m.APPLE_PHOTOS_LIBRARY_PATH / "originals" / zdir / zfn
            if orig_path.exists():
                mtype = "image/png" if zfn.lower().endswith(".png") else "image/jpeg"
                return FileResponse(str(orig_path), media_type=mtype, headers={"Cache-Control": "public, max-age=3600"})

    return _placeholder_svg_response(ext)


@router.get("/cleanup/preview/{asset_id}")
def get_cleanup_preview(asset_id: str):
    info = _resolve_asset_paths(asset_id)
    if not info:
        raise HTTPException(status_code=404, detail="Asset not found")

    zdir = info["zdir"]
    zfn = info["zfilename"]
    orig_fn = info["original_filename"] or zfn
    is_video = info["zkind"] == 1 or orig_fn.lower().endswith((".mov", ".mp4", ".m4v", ".avi"))

    if m.APPLE_PHOTOS_LIBRARY_PATH.exists() and zdir:
        orig_path = m.APPLE_PHOTOS_LIBRARY_PATH / "originals" / zdir / zfn if zfn else None
        deriv_dir = m.APPLE_PHOTOS_LIBRARY_PATH / "resources" / "derivatives" / zdir

        if is_video:
            # Check if there is a medium derivative video or serve original .mov/.mp4
            if deriv_dir.exists():
                for p in deriv_dir.glob(f"{asset_id}*.mov"):
                    return FileResponse(str(p), media_type="video/quicktime")
                for p in deriv_dir.glob(f"{asset_id}*.mp4"):
                    return FileResponse(str(p), media_type="video/mp4")
            if orig_path and orig_path.exists():
                mtype = "video/mp4" if zfn.lower().endswith(".mp4") else "video/quicktime"
                return FileResponse(str(orig_path), media_type=mtype)

        # For photos (or fallback if video original missing), serve highest resolution JPEG derivative or original
        if deriv_dir.exists():
            for suffix in ("_1_102_o.jpeg", "_1_105_c.jpeg", "_1_100_o.jpeg"):
                cand = deriv_dir / f"{asset_id}{suffix}"
                if cand.exists():
                    return FileResponse(str(cand), media_type="image/jpeg")
            for p in deriv_dir.glob(f"{asset_id}*.jpeg"):
                return FileResponse(str(p), media_type="image/jpeg")

        if orig_path and orig_path.exists():
            return FileResponse(str(orig_path))

    return _placeholder_svg_response("Offline")

@router.post("/cleanup/mark-removed")
def mark_cleanup_assets_removed(req: MarkRemovedRequest):
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    if not req.asset_ids:
        return {"ok": False, "error": "No asset_ids provided"}

    action = (req.action or "remove").lower().strip()
    val = 1 if action == "remove" else 0

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            placeholders = ",".join("?" for _ in req.asset_ids)
            cur.execute(f"""
                SELECT COALESCE(SUM(aaa.ZORIGINALFILESIZE), 0)
                FROM assets a
                LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = za.Z_PK
                WHERE a.asset_id IN ({placeholders})
            """, req.asset_ids)
            row = cur.fetchone()
            total_bytes = row[0] if row else 0

            if val == 1:
                cur.execute(f"""
                    UPDATE assets 
                    SET removed_from_source = 1,
                        removed_from_source_at_utc = datetime('now'),
                        updated_at_utc = datetime('now')
                    WHERE asset_id IN ({placeholders})
                """, req.asset_ids)
            else:
                cur.execute(f"""
                    UPDATE assets 
                    SET removed_from_source = 0,
                        removed_from_source_at_utc = NULL,
                        updated_at_utc = datetime('now')
                    WHERE asset_id IN ({placeholders})
                """, req.asset_ids)

            affected = cur.rowcount
            conn.commit()

            # Invalidate device cache
            m._cleanup_devices_cache["timestamp"] = 0.0
            m._cleanup_devices_cache["payload"] = None

            freed_mb = round(total_bytes / 1048576.0, 2)
            freed_gb = round(total_bytes / 1073741824.0, 2)

            return {
                "ok": True,
                "action": action,
                "affected_count": affected,
                "freed_bytes": total_bytes,
                "freed_mb": freed_mb,
                "freed_gb": freed_gb
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


