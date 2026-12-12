"""Media Metrics, Executor Monitor & Background Service Control endpoints."""

import errno
import json
import math
import os
import re
import signal
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter
from backend.config import get_db_connection

router = APIRouter()

from backend.routers import media as _media_mod


@router.get("/metrics")
def get_media_metrics():
    conn = get_db_connection(_media_mod.MEDIA_DB_PATH)
    if not conn:
        return {
            "connected": False,
            "error": "Media database unavailable",
            "stats": {}
        }
    
    try:
        cur = conn.cursor()
        
        # Assets count
        cur.execute("SELECT count(*) FROM assets")
        total_assets = cur.fetchone()[0]
        
        # Moments
        cur.execute("SELECT count(*) FROM curated_moments")
        curated_moments_count = cur.fetchone()[0]
        
        # Month batches & Asset phase breakdown
        cur.execute("""
            SELECT count(*), sum(assets_count)
            FROM month_batches
            WHERE status_code IS NULL OR status_code != 'INVALID'
        """)
        batches_row = cur.fetchone()
        month_batches_count = batches_row[0]
        batch_assets_count = batches_row[1] or 0

        # Detailed phase breakdown across assets & month_batches
        cur.execute("""
            WITH m_counts AS (
                SELECT month,
                       COUNT(*) AS cnt,
                       SUM(CASE WHEN aesthetic_score IS NOT NULL THEN 1 ELSE 0 END) AS scored,
                       SUM(CASE WHEN google_favorite = 1 OR apple_favorite = 1 OR apple_photos_monthly_selection = 1 OR mobile_apple_photos_featured_photos = 1 THEN 1 ELSE 0 END) AS favs,
                       SUM(CASE WHEN MomentsAlbumName IS NOT NULL AND MomentsAlbumName != '' THEN 1 ELSE 0 END) AS in_moments
                FROM assets
                GROUP BY month
            )
            SELECT COALESCE(mb.status_code, '000') AS status_code,
                   COALESCE(bs.short_label, 'added') AS label,
                   COALESCE(bs.pipeline_stage, '1.2') AS stage,
                   COUNT(mb.month) AS batches,
                   COALESCE(SUM(mc.cnt), SUM(mb.assets_count), 0) AS assets,
                   COALESCE(SUM(mc.scored), 0) AS scored,
                   COALESCE(SUM(mc.favs), 0) AS favs,
                   COALESCE(SUM(mc.in_moments), 0) AS in_moments
            FROM month_batches mb
            LEFT JOIN m_counts mc ON mb.month = mc.month
            LEFT JOIN batch_status bs ON mb.status_code = bs.code
            WHERE mb.status_code IS NULL OR mb.status_code != 'INVALID'
            GROUP BY COALESCE(mb.status_code, '000')
            ORDER BY status_code
        """)
        phase_rows = [dict(r) for r in cur.fetchall()]

        # Aggregate into major pipeline phases + exact status rows
        phase_summary = {
            "assets_000": 0,
            "batches_000": 0,
            "assets_100_399": 0,
            "batches_100_399": 0,
            "assets_400": 0,
            "batches_400": 0,
            "assets_500_600": 0,
            "batches_500_600": 0,
            "assets_650": 0,
            "batches_650": 0,
            "assets_scored": 0,
            "assets_favorited": 0,
            "assets_in_moments": 0,
            "by_status": phase_rows
        }
        for pr in phase_rows:
            code = str(pr["status_code"] or "000")
            a_cnt = int(pr["assets"] or 0)
            b_cnt = int(pr["batches"] or 0)
            phase_summary["assets_scored"] += int(pr["scored"] or 0)
            phase_summary["assets_favorited"] += int(pr["favs"] or 0)
            phase_summary["assets_in_moments"] += int(pr["in_moments"] or 0)
            if code == "000":
                phase_summary["assets_000"] += a_cnt
                phase_summary["batches_000"] += b_cnt
            elif code in ("100", "100E", "200", "200E", "210", "399"):
                phase_summary["assets_100_399"] += a_cnt
                phase_summary["batches_100_399"] += b_cnt
            elif code in ("400", "400E"):
                phase_summary["assets_400"] += a_cnt
                phase_summary["batches_400"] += b_cnt
            elif code in ("500", "550", "600"):
                phase_summary["assets_500_600"] += a_cnt
                phase_summary["batches_500_600"] += b_cnt
            elif code == "650":
                phase_summary["assets_650"] += a_cnt
                phase_summary["batches_650"] += b_cnt

        # Moment stage breakdown (M400, M450, M500)
        cur.execute("""
            SELECT COALESCE(memory_stage, 'M400') AS stage,
                   COUNT(*) AS moments,
                   COALESCE(SUM(to_be_curated_count), 0) AS to_be_curated_assets,
                   COALESCE(SUM(curated_count), 0) AS curated_assets
            FROM curated_moments
            GROUP BY COALESCE(memory_stage, 'M400')
        """)
        moment_stages = {"M400": 0, "M450": 0, "M500": 0, "curated_assets": 0, "to_be_curated_assets": 0}
        for mr in cur.fetchall():
            st = mr["stage"]
            if st in moment_stages:
                moment_stages[st] = int(mr["moments"] or 0)
            moment_stages["curated_assets"] += int(mr["curated_assets"] or 0)
            moment_stages["to_be_curated_assets"] += int(mr["to_be_curated_assets"] or 0)
        
        # Triage summary
        cur.execute("""
            SELECT count(*), coalesce(sum(total_files_scanned), 0), 
                   coalesce(sum(duplicates_count), 0), coalesce(sum(duplicates_bytes), 0)
            FROM triage_sessions
        """)
        triage_row = cur.fetchone()
        triage_sessions = triage_row[0]
        triage_scanned = triage_row[1]
        triage_duplicates = triage_row[2]
        triage_bytes = triage_row[3]
        
        # Recent pipeline executions
        cur.execute("""
            SELECT id, session_id, label, status, executed_at_utc 
            FROM pipeline_executions 
            ORDER BY id DESC LIMIT 6
        """)
        recent_executions = [dict(r) for r in cur.fetchall()]
        
        # Recent curated moments
        cur.execute("""
            SELECT moment_name, to_be_curated_count, curated_count, memory_stage, last_pipeline_sync
            FROM curated_moments
            WHERE curated_count > 0 OR to_be_curated_count > 0
            ORDER BY last_pipeline_sync DESC LIMIT 8
        """)
        featured_moments = [dict(r) for r in cur.fetchall()]

        # Published Moments History (Shutterfly & YouTube) with Normalized Scoring
        _media_mod._ensure_published_url_schema()
        published_moments = []
        published_summary = {
            "total_moments": 0,
            "total_assets": 0,
            "shutterfly_assets": 0,
            "youtube_assets": 0,
            "overall_avg_score": 0.0
        }
        try:
            cur.execute("PRAGMA table_info(publications)")
            has_pub_url = "published_url" in {r[1] for r in cur.fetchall()}
            cur.execute("PRAGMA table_info(curated_moments)")
            cm_col_names = {r[1] for r in cur.fetchall()}
            has_cm_urls = "shutterfly_url" in cm_col_names and "youtube_url" in cm_col_names

            sf_url_expr = (
                "COALESCE(NULLIF(cm.shutterfly_url, ''), MAX(CASE WHEN LOWER(COALESCE(p.platform, '')) LIKE '%shutterfly%' THEN NULLIF(p.published_url, '') END))"
                if (has_pub_url and has_cm_urls) else "NULL"
            )
            yt_url_expr = (
                "COALESCE(NULLIF(cm.youtube_url, ''), MAX(CASE WHEN LOWER(COALESCE(p.platform, '')) LIKE '%youtube%' THEN NULLIF(p.published_url, '') END))"
                if (has_pub_url and has_cm_urls) else "NULL"
            )

            cur.execute(f"""
                SELECT 
                    p.moment_name,
                    MAX(p.published_at_utc) AS last_published_utc,
                    COUNT(DISTINCT p.asset_uuid) AS published_count,
                    COUNT(DISTINCT CASE
                        WHEN LOWER(COALESCE(p.platform, '')) LIKE '%shutterfly%'
                          OR (
                              LOWER(COALESCE(p.platform, '')) NOT LIKE '%youtube%'
                              AND LOWER(COALESCE(p.filename, a.original_filename, '')) NOT LIKE '%.mov'
                              AND LOWER(COALESCE(p.filename, a.original_filename, '')) NOT LIKE '%.mp4'
                              AND LOWER(COALESCE(p.filename, a.original_filename, '')) NOT LIKE '%.m4v'
                          )
                        THEN p.asset_uuid END) AS shutterfly_count,
                    COUNT(DISTINCT CASE
                        WHEN LOWER(COALESCE(p.platform, '')) LIKE '%youtube%'
                          OR LOWER(COALESCE(p.filename, a.original_filename, '')) LIKE '%.mov'
                          OR LOWER(COALESCE(p.filename, a.original_filename, '')) LIKE '%.mp4'
                          OR LOWER(COALESCE(p.filename, a.original_filename, '')) LIKE '%.m4v'
                        THEN p.asset_uuid END) AS youtube_count,
                    {sf_url_expr} AS shutterfly_url,
                    {yt_url_expr} AS youtube_url,
                    GROUP_CONCAT(DISTINCT p.platform) AS platforms,
                    GROUP_CONCAT(DISTINCT p.account) AS accounts,
                    AVG(
                        (COALESCE(a.aesthetic_score, 0) * 0.875) +
                        (COALESCE(a.google_favorite, 0) * 0.125) +
                        (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15) +
                        (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                    ) AS avg_score,
                    MIN(
                        (COALESCE(a.aesthetic_score, 0) * 0.875) +
                        (COALESCE(a.google_favorite, 0) * 0.125) +
                        (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15) +
                        (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                    ) AS min_score,
                    MAX(
                        (COALESCE(a.aesthetic_score, 0) * 0.875) +
                        (COALESCE(a.google_favorite, 0) * 0.125) +
                        (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15) +
                        (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                    ) AS max_score,
                    MIN(a.date_created_utc) AS min_captured,
                    MAX(a.date_created_utc) AS max_captured,
                    COALESCE(cm.memory_stage, 'M500') AS memory_stage,
                    COALESCE(cm.curated_count, 0) AS curated_count
                FROM publications p
                LEFT JOIN assets a ON p.asset_uuid = a.asset_id
                LEFT JOIN curated_moments cm ON cm.moment_name = p.moment_name
                GROUP BY p.moment_name
                ORDER BY avg_score DESC NULLS LAST, last_published_utc DESC, p.moment_name ASC
            """)
            pub_rows = cur.fetchall()
            pub_tag_status_by_lc, _ = _media_mod._load_moment_tagging_status_map(cur)
            for row in pub_rows:
                r_dict = dict(row)
                raw_pub = r_dict.get("last_published_utc") or ""
                pub_local = raw_pub[:19] if raw_pub else "—"
                if raw_pub:
                    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
                        try:
                            dt_utc = datetime.strptime(raw_pub, fmt).replace(tzinfo=timezone.utc)
                            pub_local = dt_utc.astimezone().strftime("%Y-%m-%d %H:%M:%S")
                            break
                        except ValueError:
                            continue
                d_min = (r_dict.get("min_captured") or "")[:10]
                d_max = (r_dict.get("max_captured") or "")[:10]
                capture_range = f"{d_min} to {d_max}" if (d_min and d_max and d_min != d_max) else (d_min or "—")

                avg_s = round(float(r_dict["avg_score"]), 4) if r_dict.get("avg_score") is not None else 0.0
                min_s = round(float(r_dict["min_score"]), 4) if r_dict.get("min_score") is not None else 0.0
                max_s = round(float(r_dict["max_score"]), 4) if r_dict.get("max_score") is not None else 0.0
                m_name_val = r_dict["moment_name"] or "Untitled Moment"
                t_info = pub_tag_status_by_lc.get(m_name_val.strip().lower())

                published_moments.append({
                    "moment_name": m_name_val,
                    "published_at_utc": raw_pub,
                    "published_at_local": pub_local,
                    "published_count": int(r_dict["published_count"] or 0),
                    "shutterfly_count": int(r_dict["shutterfly_count"] or 0),
                    "youtube_count": int(r_dict["youtube_count"] or 0),
                    "shutterfly_url": (r_dict.get("shutterfly_url") or "").strip(),
                    "youtube_url": (r_dict.get("youtube_url") or "").strip(),
                    "platforms": [x.strip() for x in (r_dict.get("platforms") or "Shutterfly").split(",") if x.strip()],
                    "accounts": [x.strip() for x in (r_dict.get("accounts") or "").split(",") if x.strip()],
                    "avg_score": avg_s,
                    "min_score": min_s,
                    "max_score": max_s,
                    "score_range": f"{min_s:.4f} – {max_s:.4f}" if min_s > 0 else "—",
                    "capture_range": capture_range,
                    "memory_stage": r_dict.get("memory_stage") or "M500",
                    "curated_count": int(r_dict.get("curated_count") or 0),
                    "is_tagged": bool(t_info),
                    "paradigm_confirmed": bool(t_info and t_info.get("paradigm_confirmed")),
                    "tag_summary": (t_info or {}).get("tag_summary", ""),
                })

            if published_moments:
                tot_assets = sum(m["published_count"] for m in published_moments)
                sf_assets = sum(m["shutterfly_count"] for m in published_moments)
                yt_assets = sum(m["youtube_count"] for m in published_moments)
                weighted_score = sum(m["avg_score"] * m["published_count"] for m in published_moments)
                published_summary = {
                    "total_moments": len(published_moments),
                    "total_assets": tot_assets,
                    "shutterfly_assets": sf_assets,
                    "youtube_assets": yt_assets,
                    "overall_avg_score": round(weighted_score / max(1, tot_assets), 4),
                    "shutterfly_url": "https://photos.shutterfly.com/",
                    "youtube_url": "https://www.youtube.com/"
                }
        except Exception:
            pass

        # Recent triage sessions
        cur.execute("""
            SELECT id, triage_id, source_directory, status, total_files_scanned, duplicates_count, duplicates_bytes
            FROM triage_sessions
            ORDER BY id DESC LIMIT 5
        """)
        recent_triage = [dict(r) for r in cur.fetchall()]

        # Monthly timeline (total assets vs featured vs published assets)
        cur.execute("PRAGMA table_info(assets)")
        asset_cols = {r[1] for r in cur.fetchall()}
        org_feat_expr = "COALESCE(a.organizer_featured, 0) = 1" if "organizer_featured" in asset_cols else "0"
        cur.execute(
            f"""
            WITH pub_assets AS (
                SELECT DISTINCT moaa.asset_id
                FROM media_organizer_album_assets moaa
                JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                LEFT JOIN curated_moments cm ON LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(moa.album_name))
                WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                  AND moa.is_folder = 0
                  AND (
                      moa.parent_folder_name = 'Published'
                      OR moa.parent_folder_name = 'Featured'
                      OR moa.parent_folder_name LIKE 'Featured/%'
                  )
                  AND (
                      COALESCE(cm.photos_curated_exists, 0) = 0
                      OR moa.parent_folder_name = 'Featured'
                      OR moa.parent_folder_name LIKE 'Featured/%'
                  )
                  AND moaa.asset_id IS NOT NULL
            )
            SELECT a.month,
                   COUNT(*) AS total_cnt,
                   SUM(
                       CASE
                           WHEN COALESCE(a.google_favorite, 0) = 1
                             OR COALESCE(a.apple_favorite, 0) = 1
                             OR COALESCE(a.apple_photos_monthly_selection, 0) = 1
                             OR COALESCE(a.mobile_apple_photos_featured_photos, 0) = 1
                             OR {org_feat_expr}
                           THEN 1 ELSE 0
                       END
                   ) AS featured_cnt,
                   SUM(CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS published_cnt
            FROM assets a
            LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
            WHERE a.month IS NOT NULL AND TRIM(a.month) != ''
              AND COALESCE(a.removed_from_source, 0) = 0
            GROUP BY a.month
            ORDER BY a.month ASC
            """
        )
        timeline_rows = [
            {
                "month": str(r[0]),
                "total": int(r[1] or 0),
                "featured": int(r[2] or 0),
                "published": int(r[3] or 0),
            }
            for r in cur.fetchall()
        ]

        phase_summary["assets_published"] = int(published_summary.get("total_assets") or 0)

        return {
            "connected": True,
            "stats": {
                "total_assets": total_assets,
                "curated_moments": curated_moments_count,
                "month_batches": month_batches_count,
                "batch_assets": batch_assets_count,
                "triage_sessions": triage_sessions,
                "triage_scanned": triage_scanned,
                "triage_duplicates": triage_duplicates,
                "triage_saved_gb": round(triage_bytes / (1024**3), 2),
                "phase_breakdown": phase_summary,
                "moment_stages": moment_stages,
                "timeline": timeline_rows
            },
            "recent_executions": recent_executions,
            "featured_moments": featured_moments,
            "published_moments": published_moments,
            "published_summary": published_summary,
            "recent_triage": recent_triage
        }
    except Exception as e:
        return {
            "connected": True,
            "error": str(e),
            "stats": {}
        }
    finally:
        conn.close()


_TIMELINE_PERIOD_RE = re.compile(r"^\d{4}(?:-\d{2})?$")
_TIMELINE_VIDEO_EXTS = (".mov", ".mp4", ".m4v", ".avi", ".mkv", ".3gp")


@router.get("/timeline/detail")
def get_media_timeline_detail(period: str = "", limit: int = 48):
    clean_period = (period or "").strip()
    if not _TIMELINE_PERIOD_RE.match(clean_period):
        return {"ok": False, "error": f"Invalid timeline period: {clean_period!r}"}

    eff_limit = max(1, min(int(limit or 48), 120))
    granularity = "month" if len(clean_period) == 7 else "year"
    period_where = "a.month = ?" if granularity == "month" else "a.month LIKE ?"
    period_param = clean_period if granularity == "month" else f"{clean_period}-%"

    conn = get_db_connection(_media_mod.MEDIA_DB_PATH)
    if not conn:
        return {"ok": False, "error": "Media database unavailable"}

    try:
        cur = conn.cursor()
        cur.execute("PRAGMA table_info(assets)")
        asset_cols = {r[1] for r in cur.fetchall()}
        org_feat_expr = "COALESCE(a.organizer_featured, 0) = 1" if "organizer_featured" in asset_cols else "0"
        feat_case = f"""
            CASE
                WHEN COALESCE(a.google_favorite, 0) = 1
                  OR COALESCE(a.apple_favorite, 0) = 1
                  OR COALESCE(a.apple_photos_monthly_selection, 0) = 1
                  OR COALESCE(a.mobile_apple_photos_featured_photos, 0) = 1
                  OR {org_feat_expr}
                THEN 1 ELSE 0
            END
        """

        cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ranked_assets_view' LIMIT 1")
        has_ranked_view = cur.fetchone() is not None
        score_expr = "COALESCE(v.score_normalized, 0.0)" if has_ranked_view else "COALESCE(a.aesthetic_score, 0.0)"
        score_join = "LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id" if has_ranked_view else ""

        pub_cte = """
            WITH pub_assets AS (
                SELECT DISTINCT moaa.asset_id
                FROM media_organizer_album_assets moaa
                JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                LEFT JOIN curated_moments cm ON LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(moa.album_name))
                WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
                  AND moa.is_folder = 0
                  AND (
                      moa.parent_folder_name = 'Published'
                      OR moa.parent_folder_name = 'Featured'
                      OR moa.parent_folder_name LIKE 'Featured/%'
                  )
                  AND (
                      COALESCE(cm.photos_curated_exists, 0) = 0
                      OR moa.parent_folder_name = 'Featured'
                      OR moa.parent_folder_name LIKE 'Featured/%'
                  )
                  AND moaa.asset_id IS NOT NULL
            )
        """

        # 1) Period summary
        cur.execute(
            f"""
            {pub_cte}
            SELECT
                COUNT(*) AS total_cnt,
                SUM({feat_case}) AS feat_cnt,
                SUM(CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS pub_cnt,
                COUNT(DISTINCT NULLIF(TRIM(COALESCE(a.MomentsAlbumName, '')), '')) AS moments_cnt,
                AVG({score_expr}) AS avg_score,
                MIN(SUBSTR(COALESCE(a.date_created_utc, ''), 1, 10)) AS d_min,
                MAX(SUBSTR(COALESCE(a.date_created_utc, ''), 1, 10)) AS d_max
            FROM assets a
            {score_join}
            LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
            WHERE {period_where}
              AND COALESCE(a.removed_from_source, 0) = 0
            """,
            (period_param,),
        )
        s_row = cur.fetchone()
        summary = {
            "period": clean_period,
            "granularity": granularity,
            "total": int((s_row[0] if s_row else 0) or 0),
            "featured": int((s_row[1] if s_row else 0) or 0),
            "published": int((s_row[2] if s_row else 0) or 0),
            "moments_count": int((s_row[3] if s_row else 0) or 0),
            "avg_score": round(float((s_row[4] if s_row else 0.0) or 0.0), 4),
            "date_min": (s_row[5] or "") if s_row else "",
            "date_max": (s_row[6] or "") if s_row else "",
        }

        # 2) Daily breakdown for month granularity
        daily = []
        if granularity == "month":
            cur.execute(
                f"""
                {pub_cte}
                SELECT
                    SUBSTR(COALESCE(a.date_created_utc, ''), 1, 10) AS day_str,
                    COUNT(*) AS total_cnt,
                    SUM({feat_case}) AS feat_cnt,
                    SUM(CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS pub_cnt
                FROM assets a
                LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
                WHERE {period_where}
                  AND COALESCE(a.removed_from_source, 0) = 0
                  AND LENGTH(TRIM(COALESCE(a.date_created_utc, ''))) >= 10
                GROUP BY day_str
                ORDER BY day_str ASC
                """,
                (period_param,),
            )
            daily = [
                {
                    "day": str(r[0]),
                    "total": int(r[1] or 0),
                    "featured": int(r[2] or 0),
                    "published": int(r[3] or 0),
                }
                for r in cur.fetchall()
                if r[0]
            ]

        # Collect organizer album paths for assets in this period
        cur.execute(
            f"""
            SELECT
                moaa.asset_id,
                TRIM(COALESCE(moa.album_name, '')) AS album_name,
                TRIM(COALESCE(moa.parent_folder_name, '')) AS parent_folder_name,
                TRIM(COALESCE(moa.full_path, '')) AS full_path
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            JOIN assets a ON a.asset_id = moaa.asset_id
            WHERE {period_where}
              AND COALESCE(a.removed_from_source, 0) = 0
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND moa.is_folder = 0
            """,
            (period_param,),
        )
        asset_org_folders: dict[str, list[str]] = {}
        asset_featured_only_albums: dict[str, list[str]] = {}
        asset_in_featured_lib: set[str] = set()
        asset_in_pub_or_curated_lib: set[str] = set()
        for aid, alb_name, parent_name, full_path in cur.fetchall():
            if not aid:
                continue
            path_val = full_path or (f"{parent_name}/{alb_name}" if parent_name and alb_name else alb_name)
            if path_val.startswith("Featured/") or path_val == "Featured" or path_val.startswith("Published/") or path_val == "Published":
                lst = asset_org_folders.setdefault(aid, [])
                if path_val not in lst:
                    lst.append(path_val)
            if parent_name == "Featured" or parent_name.startswith("Featured/"):
                asset_in_featured_lib.add(aid)
                if alb_name:
                    fl = asset_featured_only_albums.setdefault(aid, [])
                    if alb_name not in fl:
                        fl.append(alb_name)
            elif parent_name in ("Published", "Curated"):
                asset_in_pub_or_curated_lib.add(aid)
                if parent_name == "Published" and alb_name:
                    fl = asset_featured_only_albums.setdefault(aid, [])
                    if alb_name not in fl:
                        fl.append(alb_name)

        # Load publications Shutterfly URLs by moment_name (best-effort)
        pub_urls_by_moment_lc: dict[str, str] = {}
        try:
            cur.execute("PRAGMA table_info(curated_moments)")
            cm_cols = {r[1] for r in cur.fetchall()}
            if "shutterfly_url" in cm_cols:
                cur.execute("SELECT LOWER(TRIM(moment_name)), TRIM(shutterfly_url) FROM curated_moments WHERE TRIM(COALESCE(shutterfly_url, '')) != ''")
                for mk, url in cur.fetchall():
                    if mk and url:
                        pub_urls_by_moment_lc[mk] = url
        except Exception:
            pass
        try:
            cur.execute("PRAGMA table_info(publications)")
            pub_cols = {r[1] for r in cur.fetchall()}
            if "published_url" in pub_cols:
                cur.execute(
                    """
                    SELECT LOWER(TRIM(moment_name)), MAX(TRIM(published_url))
                    FROM publications
                    WHERE TRIM(COALESCE(published_url, '')) != ''
                      AND LOWER(COALESCE(platform, 'shutterfly')) LIKE '%shutterfly%'
                    GROUP BY LOWER(TRIM(moment_name))
                    """
                )
                for mk, url in cur.fetchall():
                    if mk and url and mk not in pub_urls_by_moment_lc:
                        pub_urls_by_moment_lc[mk] = url
        except Exception:
            pass

        # Load curated_moments metadata lookup
        cm_meta_by_lc: dict[str, dict] = {}
        try:
            cur.execute(
                """
                SELECT LOWER(TRIM(moment_name)),
                       TRIM(COALESCE(memory_stage, '')),
                       COALESCE(photos_curated_exists, 0)
                FROM curated_moments
                """
            )
            for mk, stage, p_cur in cur.fetchall():
                if mk:
                    cm_meta_by_lc[mk] = {"memory_stage": stage, "photos_curated_exists": int(p_cur or 0)}
        except Exception:
            pass

        # 3) Pull period assets once to compute moments + featured_assets accurately
        cur.execute(
            f"""
            {pub_cte}
            SELECT
                a.asset_id,
                COALESCE(a.original_filename, ''),
                COALESCE(a.date_created_utc, ''),
                {score_expr} AS score_val,
                TRIM(COALESCE(a.MomentsAlbumName, '')) AS moment_name,
                {feat_case} AS is_featured,
                CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END AS is_published,
                COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, 'Library') AS camera_model
            FROM assets a
            {score_join}
            LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
            WHERE {period_where}
              AND COALESCE(a.removed_from_source, 0) = 0
            ORDER BY is_published DESC, score_val DESC, a.date_created_utc ASC
            """,
            (period_param,),
        )
        period_rows = cur.fetchall()

        moment_acc: dict[str, dict] = {}
        featured_assets: list[dict] = []

        for aid, orig_fn, dt_utc, score_val, mom_name, is_feat_i, is_pub_i, cam_model in period_rows:
            is_feat = bool(is_feat_i)
            is_pub = bool(is_pub_i)
            sc_f = round(float(score_val or 0.0), 4)
            folders = asset_org_folders.get(aid, [])

            # Candidate moment names: primary MomentsAlbumName, else organizer Featured/Published album name
            m_names: list[str] = []
            if mom_name:
                m_names.append(mom_name)
            else:
                for alb in asset_featured_only_albums.get(aid, []):
                    if alb not in m_names:
                        m_names.append(alb)

            for mn in m_names:
                mk = mn.lower()
                rec = moment_acc.get(mk)
                if not rec:
                    rec = {
                        "moment_name": mn,
                        "total_assets": 0,
                        "featured_assets": 0,
                        "published_assets": 0,
                        "score_sum": 0.0,
                        "has_v4": False,
                        "has_pub_cur": False,
                        "featured_folders": [],
                        "cover_asset_id": "",
                        "cover_score": -1.0,
                    }
                    moment_acc[mk] = rec
                rec["total_assets"] += 1
                if is_feat:
                    rec["featured_assets"] += 1
                if is_pub:
                    rec["published_assets"] += 1
                rec["score_sum"] += sc_f
                if aid in asset_in_featured_lib:
                    rec["has_v4"] = True
                if aid in asset_in_pub_or_curated_lib:
                    rec["has_pub_cur"] = True
                for fp in folders:
                    if fp not in rec["featured_folders"]:
                        rec["featured_folders"].append(fp)
                if not rec["cover_asset_id"] or sc_f > rec["cover_score"]:
                    rec["cover_asset_id"] = aid
                    rec["cover_score"] = sc_f

            if (is_feat or is_pub) and len(featured_assets) < eff_limit:
                ext = Path(orig_fn or "").suffix.lower()
                featured_assets.append(
                    {
                        "asset_id": aid,
                        "original_filename": orig_fn,
                        "date_created_utc": dt_utc,
                        "day": (dt_utc or "")[:10],
                        "score_normalized": sc_f,
                        "moment_name": mom_name or (asset_featured_only_albums.get(aid, [""])[0] if asset_featured_only_albums.get(aid) else ""),
                        "is_featured": is_feat,
                        "is_published": is_pub,
                        "featured_folders": folders,
                        "camera_model": cam_model or "Library",
                        "media_type": "video" if ext in _TIMELINE_VIDEO_EXTS else "photo",
                    }
                )

        moments_out: list[dict] = []
        for mk, rec in moment_acc.items():
            cm_info = cm_meta_by_lc.get(mk, {})
            if rec["has_v4"]:
                pipe_ver = "v4"
            elif cm_info.get("photos_curated_exists"):
                pipe_ver = "v2"
            elif rec["has_pub_cur"]:
                pipe_ver = "v3"
            else:
                pipe_ver = "v1"
            m_stage = cm_info.get("memory_stage") or (
                "M500" if rec["published_assets"] > 0 else ("M400" if rec["has_pub_cur"] else "M100")
            )
            cnt = max(1, rec["total_assets"])
            moments_out.append(
                {
                    "moment_name": rec["moment_name"],
                    "total_assets": rec["total_assets"],
                    "featured_assets": rec["featured_assets"],
                    "published_assets": rec["published_assets"],
                    "avg_score": round(rec["score_sum"] / cnt, 4),
                    "memory_stage": m_stage,
                    "pipeline_version": pipe_ver,
                    "featured_folders": rec["featured_folders"],
                    "shutterfly_url": pub_urls_by_moment_lc.get(mk, ""),
                    "cover_asset_id": rec["cover_asset_id"],
                }
            )

        moments_out.sort(
            key=lambda m: (-m["published_assets"], -m["featured_assets"], -m["avg_score"], -m["total_assets"], m["moment_name"].lower())
        )
        moments_out = moments_out[:30]
        summary["moments_count"] = max(summary["moments_count"], len(moment_acc))

        return {
            "ok": True,
            "summary": summary,
            "daily": daily,
            "moments": moments_out,
            "featured_assets": featured_assets,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        conn.close()

@router.get("/executor-monitor")
def get_executor_monitor():
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    pipe_repo = _media_mod.REPOS["media-organizer-pipeline"]
    sibling_repo = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")

    # 1. Check Executor Status via lock files
    lock_paths = [pipe_repo / "db" / "executor.lock", sibling_repo / "db" / "executor.lock"]
    is_running = False
    pid = None
    status = "IDLE"
    for lp in lock_paths:
        if lp.exists():
            try:
                pid = int(lp.read_text().strip())
                os.kill(pid, 0)
                is_running = True
                status = "ACTIVE"
                break
            except OSError as e:
                if e.errno == errno.ESRCH:
                    status = "STALE"
                else:
                    is_running = True
                    status = "ACTIVE"
                break
            except Exception:
                pass

    # 2. Check Backup Safety
    backup_paths = [pipe_repo / "db" / "backup.lock", sibling_repo / "db" / "backup.lock"]
    backup_active = any(bp.exists() for bp in backup_paths)

    # 3. Query Execution Queue from database
    queue = []
    conn = get_db_connection(_media_mod.MEDIA_DB_PATH)
    if conn:
        try:
            cur = conn.cursor()
            cur.execute("""
                SELECT pe.id, pe.planned_month, pe.set_at_utc, pe.active,
                       mb.status_code, mb.updated_at_utc,
                       bs.short_label as status_label
                FROM planned_execution pe
                LEFT JOIN month_batches mb ON pe.planned_month = mb.month
                LEFT JOIN batch_status bs ON mb.status_code = bs.code
                WHERE pe.active = 1
                ORDER BY pe.id ASC
            """)
            for idx, r in enumerate(cur.fetchall()):
                queue.append({
                    "id": r["id"],
                    "month": r["planned_month"],
                    "set_at_utc": r["set_at_utc"],
                    "status_code": r["status_code"] or "Unknown",
                    "status_label": r["status_label"] or "",
                    "updated_at_utc": r["updated_at_utc"],
                    "is_in_progress": (idx == 0 and is_running)
                })
        except Exception:
            pass
        finally:
            conn.close()

    # 4. Tail Log & parse progress + Upload Throughput Timeline
    log_candidates = [sibling_repo / "logs" / "media_organizer.log", pipe_repo / "logs" / "media_organizer.log"]
    current_step = "—"
    upload_progress = None
    upload_details = None
    log_lines = []
    throughput_points = []
    throughput_summary = {
        "current_rolling_mbps": 0.0,
        "latest_instant_mbps": 0.0,
        "peak_mbps": 0.0,
        "avg_mbps": 0.0,
        "total_mb": 0.0,
        "total_files": 0,
        "video_count": 0,
        "photo_count": 0,
        "latest_asset": None
    }

    re_uploading = re.compile(
        r'^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}),(\d+)\s+\[upload_to_google_photos:\d+\]\s+-\s+INFO\s+-\s+\[(\d+)/(\d+)\]\s+Uploading:\s+(.+?)\s+\(([\d.]+)\s*MB\)\s+-\s+Est\.\s+Completion:\s+(\S+)\s+\(([\d.]+)m\s+remaining\s+at\s+([\d.]+)\s*(KB|MB)/s\)'
    )
    re_uploaded = re.compile(
        r'^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}),(\d+)\s+\[upload_to_google_photos:\d+\]\s+-\s+INFO\s+-\s+\[(\d+)/(\d+)\]\s+Uploaded:\s+(.+?)\s+-\s+Est\.\s+Completion:\s+(\S+)\s+\(([\d.]+)m\s+remaining\)'
    )
    re_batch_start = re.compile(r'Starting upload to Google Photos for month:\s*(\S+)')
    re_hb_batch = re.compile(r'Heartbeat:\s*Batch\s*(\d{4}-\d{2})')

    for lp in log_candidates:
        if lp.exists():
            try:
                file_size = lp.stat().st_size
                tail_bytes = 2097152  # 2 MB tail for deeper timeline zoom/scaling
                with open(lp, "rb") as f:
                    if file_size > tail_bytes:
                        f.seek(file_size - tail_bytes)
                    raw_bytes = f.read()
                lines = raw_bytes.decode("utf-8", errors="replace").splitlines()
                if file_size > tail_bytes and lines:
                    lines = lines[1:]  # drop partial first line

                log_lines = [l for l in lines[-8:] if l.strip()]
                live_asset_ratio = None
                for line in reversed(lines[-200:]):
                    if "⏱️ Heartbeat:" in line and current_step == "—":
                        current_step = line.strip().split("⏱️ Heartbeat:")[-1].strip()
                        current_step = current_step.replace(
                            "2.4 Partial upload to Google Photos due to insufficient space",
                            "2.4 Upload to Google Account from Staging Folder"
                        )
                    if "[upload_to_google_photos:" in line and "Uploading:" in line and not upload_progress:
                        m = re.search(r'\[(\d+)/(\d+)\] Uploading: (.+?) \(([\d.]+\s*MB)\) - Est\. Completion: ([^ ]+) \(([^)]+)\)', line)
                        if m:
                            idx_num = int(m.group(1))
                            tot_num = int(m.group(2))
                            done_num = max(0, idx_num - 1)
                            pct_val = round((done_num / tot_num) * 100, 1) if tot_num > 0 else 0.0
                            live_asset_ratio = f"{done_num}/{tot_num} ({pct_val:.1f}%)"
                            upload_progress = f"Asset {idx_num}/{tot_num}: {m.group(3)} ({m.group(4)}) | ETA: {m.group(5)} ({m.group(6)})"
                            upload_details = {
                                "current": idx_num,
                                "total": tot_num,
                                "pct": pct_val,
                                "filename": m.group(3),
                                "size": m.group(4),
                                "eta": m.group(5),
                                "speed": m.group(6)
                            }
                if current_step != "—" and live_asset_ratio:
                    current_step = re.sub(r'Assets:\s*0/\d+', f'Assets: {live_asset_ratio}', current_step)

                # Parse upload throughput timeline across lines
                active_uploads = {}
                cur_batch = None
                all_points = []
                for line in lines:
                    if "Starting upload to Google Photos for month:" in line:
                        mb = re_batch_start.search(line)
                        if mb:
                            cur_batch = mb.group(1)
                    elif "Heartbeat: Batch " in line:
                        mh = re_hb_batch.search(line)
                        if mh:
                            cur_batch = mh.group(1)
                    elif "[upload_to_google_photos:" in line:
                        if "Uploading:" in line:
                            mu = re_uploading.match(line)
                            if mu:
                                try:
                                    dt_s, ms_s = mu.group(1), mu.group(2)
                                    idx_s, tot_s = mu.group(3), mu.group(4)
                                    fname = mu.group(5).strip()
                                    fsize_mb = float(mu.group(6))
                                    spd_val = float(mu.group(9))
                                    spd_unit = mu.group(10)
                                    rolling_mbps = spd_val / 1024.0 if spd_unit == "KB" else spd_val
                                    ts_start = datetime.strptime(dt_s, "%Y-%m-%d %H:%M:%S").timestamp() + (int(ms_s) / 1000.0)
                                    active_uploads[(idx_s, tot_s, fname)] = (ts_start, fsize_mb, rolling_mbps, cur_batch)
                                except Exception:
                                    pass
                        elif "Uploaded:" in line:
                            md = re_uploaded.match(line)
                            if md:
                                try:
                                    dt_end_s, ms_end_s = md.group(1), md.group(2)
                                    idx_s, tot_s = md.group(3), md.group(4)
                                    fname = md.group(5).strip()
                                    key = (idx_s, tot_s, fname)
                                    if key in active_uploads:
                                        ts_start, fsize_mb, rolling_mbps, b_month = active_uploads.pop(key)
                                        ts_end = datetime.strptime(dt_end_s, "%Y-%m-%d %H:%M:%S").timestamp() + (int(ms_end_s) / 1000.0)
                                        dur_s = max(0.05, ts_end - ts_start)
                                        if dur_s < 600:
                                            inst_mbps = fsize_mb / dur_s
                                            all_points.append({
                                                "ts": round(ts_end, 2),
                                                "timestamp": dt_end_s,
                                                "time": dt_end_s.split(" ")[1],
                                                "batch": b_month or "Batch",
                                                "idx": int(idx_s),
                                                "total": int(tot_s),
                                                "asset_ref": f"{idx_s}/{tot_s}",
                                                "filename": fname,
                                                "is_video": fname.lower().endswith((".mov", ".mp4", ".m4v")),
                                                "size_mb": round(fsize_mb, 2),
                                                "duration_s": round(dur_s, 2),
                                                "instant_mbps": round(inst_mbps, 2),
                                                "rolling_mbps": round(rolling_mbps, 2)
                                            })
                                except Exception:
                                    pass

                throughput_points = all_points[-500:]
                if throughput_points:
                    tot_mb = sum(p["size_mb"] for p in throughput_points)
                    tot_dur = sum(p["duration_s"] for p in throughput_points)
                    v_cnt = sum(1 for p in throughput_points if p["is_video"])
                    throughput_summary = {
                        "current_rolling_mbps": throughput_points[-1]["rolling_mbps"],
                        "latest_instant_mbps": throughput_points[-1]["instant_mbps"],
                        "peak_mbps": round(max(p["instant_mbps"] for p in throughput_points), 2),
                        "avg_mbps": round(tot_mb / max(0.1, tot_dur), 2),
                        "total_mb": round(tot_mb, 1),
                        "total_files": len(throughput_points),
                        "video_count": v_cnt,
                        "photo_count": len(throughput_points) - v_cnt,
                        "latest_asset": throughput_points[-1]
                    }
                break
            except Exception:
                pass

    schedule_items = [
        {"time": "03:00 AM", "title": "macOS Time Machine Backup", "command": "tmutil startbackup", "target": "Local & External Disks"},
        {"time": "05:30 AM", "title": "Apple Photos Albums Backup", "command": "reconstruct_apple_albums.py --backup", "target": "Album Manifest DB"},
        {"time": "06:00 AM", "title": "SQLite Master Hot Backup", "command": "backup_database.py", "target": "media_organizer.db.gz"}
    ]

    # 5. Background Database Copy & Sync Service (bg_copy_db_service.py)
    bg_pid_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
    ]
    bg_running = False
    bg_pid = None
    for pp in bg_pid_candidates:
        if pp.exists():
            try:
                bg_pid = int(pp.read_text().strip())
                os.kill(bg_pid, 0)
                bg_running = True
                break
            except OSError as e:
                if e.errno != errno.ESRCH:
                    bg_running = True
                    break
            except Exception:
                pass

    db_lock_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
    ]
    db_lock_data = {}
    for dlp in db_lock_candidates:
        if dlp.exists():
            try:
                db_lock_data = json.loads(dlp.read_text(encoding="utf-8"))
                break
            except Exception:
                pass

    db_lock_status = db_lock_data.get("status", "available")
    db_lock_pid = db_lock_data.get("pid")
    db_lock_started = db_lock_data.get("started_at_utc")
    latest_refresh_utc = db_lock_data.get("latest_successful_refresh_utc", "—")
    db_lock_pid_alive = False
    if db_lock_pid:
        try:
            os.kill(int(db_lock_pid), 0)
            db_lock_pid_alive = True
        except OSError as e:
            if e.errno != errno.ESRCH:
                db_lock_pid_alive = True
        except Exception:
            pass

    src_db_path = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary/database/Photos.sqlite")
    src_wal_path = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary/database/Photos.sqlite-wal")
    source_online = src_db_path.exists()
    source_mod_utc = "—"
    sync_needed = False
    sync_state = "UP_TO_DATE"
    sync_reason = "Database copy is up to date"

    if source_online:
        try:
            src_mtime = src_db_path.stat().st_mtime
            if src_wal_path.exists():
                src_mtime = max(src_mtime, src_wal_path.stat().st_mtime)
            source_mod_utc = datetime.fromtimestamp(src_mtime, timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
            if latest_refresh_utc and latest_refresh_utc != "—":
                clean_refresh = latest_refresh_utc.replace(" UTC", "").strip()
                last_dt = datetime.strptime(clean_refresh, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
                if src_mtime > (last_dt.timestamp() + 2.0):
                    sync_needed = True
                    sync_state = "SYNC_PENDING"
                    sync_reason = f"Source DB ({source_mod_utc} UTC) has newer changes than last sync"
            else:
                sync_needed = True
                sync_state = "SYNC_PENDING"
                sync_reason = "No prior successful refresh recorded"
        except Exception as e:
            sync_state = "UNKNOWN"
            sync_reason = f"Could not compare timestamps: {e}"
    else:
        sync_state = "SOURCE_OFFLINE"
        sync_reason = "Source volume (/Volumes/Extreme Pro) unmounted"

    if db_lock_status == "refreshing" and db_lock_pid_alive:
        sync_state = "REFRESHING"
        sync_reason = f"Currently refreshing & syncing metadata (PID: {db_lock_pid})"

    bg_log_candidates = [
        sibling_repo / "logs" / "bg_copy_db_service.log",
        pipe_repo / "logs" / "bg_copy_db_service.log",
    ]
    bg_log_tail = []
    bg_last_summary = "—"
    bg_latest_event = "—"
    for blp in bg_log_candidates:
        if blp.exists():
            try:
                blines = blp.read_text(encoding="utf-8", errors="replace").splitlines()[-80:]
                bg_log_tail = [l for l in blines[-6:] if l.strip()]
                if bg_log_tail:
                    last_raw = bg_log_tail[-1]
                    bg_latest_event = last_raw.split("[bg_copy_db_service] - ")[-1].strip() if "[bg_copy_db_service] - " in last_raw else last_raw
                for line in reversed(blines):
                    if "🎉 Database refresh and metadata sync completed successfully" in line and bg_last_summary == "—":
                        m_dur = re.search(r'in ([\d.]+) seconds', line)
                        dur_str = f"{m_dur.group(1)}s" if m_dur else "completed"
                        bg_last_summary = f"Completed in {dur_str}"
                    if "✅ Backup complete in" in line and "folders," in line:
                        m_bk = re.search(r'(\d+ folders, \d+ user albums.*?member asset associations)', line)
                        if m_bk:
                            bg_last_summary = f"{bg_last_summary} · {m_bk.group(1)}" if bg_last_summary != "—" else m_bk.group(1)
                            break
                break
            except Exception:
                pass

    if db_lock_status == "refreshing" and db_lock_pid_alive:
        bg_status = "REFRESHING"
    elif bg_running:
        bg_status = "RUNNING"
    else:
        bg_status = "STOPPED"

    # Inspect live child processes of BG service and OS processes holding media_organizer.db open
    child_processes: list[dict] = []
    db_open_processes: list[dict] = []

    def _ps_details(pids_list: list[int]) -> list[dict]:
        out_rows: list[dict] = []
        clean_pids = [str(p) for p in pids_list if isinstance(p, int) and p > 0]
        if not clean_pids:
            return out_rows
        try:
            proc_ps = subprocess.run(
                ["ps", "-ww", "-p", ",".join(clean_pids), "-o", "pid=,stat=,%cpu=,etime=,command="],
                capture_output=True,
                text=True,
                timeout=2,
            )
            for raw_l in (proc_ps.stdout or "").splitlines():
                parts = raw_l.strip().split(None, 4)
                if len(parts) >= 5:
                    cmd_full = parts[4]
                    short_cmd = cmd_full.split("/")[-1] if "/" in cmd_full.split()[0] else cmd_full
                    if len(cmd_full.split()) > 1:
                        script_arg = next((tok for tok in cmd_full.split()[1:] if tok.endswith(".py")), "")
                        if script_arg:
                            short_cmd = f"{os.path.basename(script_arg)} {' '.join(t for t in cmd_full.split()[1:] if t != script_arg)}".strip()
                    out_rows.append(
                        {
                            "pid": int(parts[0]),
                            "stat": parts[1],
                            "cpu_pct": parts[2],
                            "elapsed": parts[3],
                            "command": short_cmd[:110],
                            "full_command": cmd_full[:240],
                        }
                    )
        except Exception:
            pass
        return out_rows

    if bg_running and bg_pid:
        try:
            pg = subprocess.run(["pgrep", "-P", str(bg_pid)], capture_output=True, text=True, timeout=2)
            c_pids = [int(x.strip()) for x in (pg.stdout or "").splitlines() if x.strip().isdigit()]
            child_processes = _ps_details(c_pids)
        except Exception:
            pass

    if _media_mod.MEDIA_DB_PATH and _media_mod.MEDIA_DB_PATH.exists():
        try:
            db_targets = [str(_media_mod.MEDIA_DB_PATH)]
            for sfx in ("-wal", "-shm"):
                cand_w = Path(str(_media_mod.MEDIA_DB_PATH) + sfx)
                if cand_w.exists():
                    db_targets.append(str(cand_w))
            lsof_p = subprocess.run(["lsof", "-t", *db_targets], capture_output=True, text=True, timeout=2)
            open_pids = sorted({int(x.strip()) for x in (lsof_p.stdout or "").splitlines() if x.strip().isdigit()})
            for row_p in _ps_details(open_pids):
                row_p["is_self_api"] = row_p["pid"] == os.getpid()
                row_p["is_lock_holder"] = bool(db_lock_pid and row_p["pid"] == db_lock_pid)
                db_open_processes.append(row_p)
        except Exception:
            pass

    paused_paths = [sibling_repo / "db" / "executor.paused", pipe_repo / "db" / "executor.paused"]
    stop_after_paths = [sibling_repo / "db" / "executor.stop_after_step", pipe_repo / "db" / "executor.stop_after_step"]
    paused_info = None
    paused_flag = False
    for pp in paused_paths:
        if pp.exists():
            paused_flag = True
            try:
                paused_info = json.loads(pp.read_text(encoding="utf-8"))
            except Exception:
                paused_info = {"paused_at_utc": None}
            break
    stop_after_flag = any(sp.exists() for sp in stop_after_paths)

    return {
        "timestamp": now_str,
        "executor": {
            "is_running": is_running,
            "pid": pid,
            "status": status,
            "paused": paused_flag,
            "paused_at_utc": (paused_info or {}).get("paused_at_utc"),
            "stop_after_step": stop_after_flag,
            "status_banner": f"ACTIVE (PID: {pid})" if is_running else (f"STALE (PID: {pid})" if status == "STALE" else "IDLE")
        },
        "bg_service": {
            "is_running": bg_running,
            "pid": bg_pid,
            "status": bg_status,
            "lock_status": db_lock_status,
            "lock_pid": db_lock_pid,
            "lock_pid_alive": db_lock_pid_alive,
            "lock_started_utc": db_lock_started,
            "lock_operation": db_lock_data.get("operation") if isinstance(db_lock_data, dict) else None,
            "backup_lock_active": backup_active,
            "child_processes": child_processes,
            "db_open_processes": db_open_processes,
            "latest_refresh_utc": latest_refresh_utc,
            "source_online": source_online,
            "source_mod_utc": source_mod_utc,
            "sync_needed": sync_needed,
            "sync_state": sync_state,
            "sync_reason": sync_reason,
            "last_summary": bg_last_summary,
            "latest_event": bg_latest_event,
            "log_tail": bg_log_tail
        },
        "backup_safety": {
            "is_locked": backup_active,
            "status": "ACTIVE_BACKUP" if backup_active else "CLEAR",
            "message": "ACTIVE BACKUP IN PROGRESS" if backup_active else "CLEAR (No backup collision)",
            "schedule": schedule_items
        },
        "queue": queue,
        "queue_count": len(queue),
        "activity": {
            "current_step": current_step,
            "upload_progress": upload_progress,
            "upload_details": upload_details,
            "log_tail": log_lines
        },
        "throughput": {
            "summary": throughput_summary,
            "points": throughput_points
        }
    }

def _list_child_pids(parent_pid: int) -> list[int]:
    """Return direct child PIDs for a running process using pgrep."""
    try:
        res = subprocess.run(["pgrep", "-P", str(parent_pid)], capture_output=True, text=True, check=False)
        if res.returncode == 0 and res.stdout:
            return [int(line.strip()) for line in res.stdout.splitlines() if line.strip().isdigit()]
    except Exception:
        pass
    return []


def _is_pid_alive(pid: Optional[int]) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError as e:
        return e.errno != errno.ESRCH


def _wait_pids_exit(pids: list[int], timeout_sec: float) -> list[int]:
    """Wait up to timeout_sec for given PIDs to exit and return any still alive."""
    deadline = time.time() + timeout_sec
    remaining = list(pids)
    while remaining and time.time() < deadline:
        remaining = [p for p in remaining if _is_pid_alive(p)]
        if not remaining:
            return []
        time.sleep(0.2)
    return [p for p in remaining if _is_pid_alive(p)]


def _release_executor_locks(stopped_pid: Optional[int], lock_paths: list[Path]) -> None:
    """Remove stale executor.lock and clear executor_active DB copy lock if owned by stopped/dead PID."""
    for lp in lock_paths:
        if lp.exists():
            try:
                cur_pid = int(lp.read_text().strip())
            except Exception:
                cur_pid = None
            if not _is_pid_alive(cur_pid):
                try:
                    lp.unlink()
                except OSError:
                    pass

    db_lock_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
    ]
    for dlp in db_lock_candidates:
        if not dlp.exists():
            continue
        try:
            lock_data = json.loads(dlp.read_text(encoding="utf-8"))
        except Exception:
            continue
        if lock_data.get("status") != "executor_active":
            continue
        lock_pid = lock_data.get("pid")
        if lock_pid == stopped_pid or not _is_pid_alive(lock_pid):
            try:
                lock_data["status"] = "available"
                lock_data["pid"] = None
                dlp.write_text(json.dumps(lock_data, indent=2), encoding="utf-8")
            except OSError:
                pass


@router.post("/executor/control")
def control_executor(req: _media_mod.ExecutorControlRequest):
    action = (req.action or "").strip().lower()
    pipe_repo = _media_mod.REPOS["media-organizer-pipeline"]
    sibling_repo = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")
    target_repo = sibling_repo if (sibling_repo / "scripts" / "pipeline_executor.py").exists() else pipe_repo

    lock_paths = [target_repo / "db" / "executor.lock", pipe_repo / "db" / "executor.lock", sibling_repo / "db" / "executor.lock"]
    paused_paths = [target_repo / "db" / "executor.paused", pipe_repo / "db" / "executor.paused", sibling_repo / "db" / "executor.paused"]
    stop_after_paths = [target_repo / "db" / "executor.stop_after_step", pipe_repo / "db" / "executor.stop_after_step", sibling_repo / "db" / "executor.stop_after_step"]

    def _dedup_paths(paths: list[Path]) -> list[Path]:
        seen = set()
        out = []
        for p in paths:
            rp = str(p.resolve()) if p.parent.exists() else str(p)
            if rp not in seen:
                seen.add(rp)
                out.append(p)
        return out

    lock_paths = _dedup_paths(lock_paths)
    paused_paths = _dedup_paths(paused_paths)
    stop_after_paths = _dedup_paths(stop_after_paths)

    active_pid = None
    for lp in lock_paths:
        if lp.exists():
            try:
                cand_pid = int(lp.read_text().strip())
                if _is_pid_alive(cand_pid):
                    active_pid = cand_pid
                    break
            except Exception:
                pass

    def _clear_sentinels(paths: list[Path]) -> None:
        for p in paths:
            if p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass

    def _write_pause_sentinel(reason: str) -> None:
        p = target_repo / "db" / "executor.paused"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(
            json.dumps(
                {"paused_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"), "reason": reason},
                indent=2,
            ),
            encoding="utf-8",
        )

    def _stop_running(set_paused: bool) -> tuple[bool, Optional[int], str]:
        _clear_sentinels(stop_after_paths)
        if set_paused:
            _write_pause_sentinel("manual_ui_stop")
        else:
            _clear_sentinels(paused_paths)

        if not active_pid:
            _release_executor_locks(None, lock_paths)
            return True, None, "Executor was already stopped (cleaned stale locks)."

        child_pids = _list_child_pids(active_pid)
        try:
            os.kill(active_pid, signal.SIGTERM)
        except OSError as e:
            if e.errno != errno.ESRCH:
                return False, active_pid, f"Failed sending SIGTERM to PID {active_pid}: {e}"

        still_parent = _wait_pids_exit([active_pid], 10.0)
        if still_parent:
            try:
                os.kill(active_pid, signal.SIGKILL)
                _wait_pids_exit([active_pid], 2.0)
            except OSError:
                pass

        # Ensure any child subprocess (e.g., upload_to_google_photos.py if legacy parent died on SIGTERM) exits cleanly
        alive_children = [cp for cp in child_pids if _is_pid_alive(cp)]
        if alive_children:
            for cp in alive_children:
                try:
                    os.kill(cp, signal.SIGINT)
                except OSError:
                    pass
            alive_children = _wait_pids_exit(alive_children, 5.0)
            for cp in alive_children:
                try:
                    os.kill(cp, signal.SIGTERM)
                except OSError:
                    pass
            alive_children = _wait_pids_exit(alive_children, 3.0)
            for cp in alive_children:
                try:
                    os.kill(cp, signal.SIGKILL)
                except OSError:
                    pass

        _release_executor_locks(active_pid, lock_paths)
        return True, active_pid, f"Gracefully stopped executor PID {active_pid}" + (
            f" (plus child {', '.join(map(str, child_pids))})" if child_pids else ""
        )

    def _start_executor() -> dict:
        _clear_sentinels(paused_paths)
        _clear_sentinels(stop_after_paths)
        for lp in lock_paths:
            if lp.exists():
                try:
                    existing_pid = int(lp.read_text().strip())
                    if _is_pid_alive(existing_pid):
                        return {
                            "ok": True,
                            "status": "ACTIVE",
                            "pid": existing_pid,
                            "message": f"Executor is already running (PID: {existing_pid}).",
                        }
                except Exception:
                    pass
                try:
                    lp.unlink()
                except OSError:
                    pass

        script_path = target_repo / "scripts" / "pipeline_executor.py"
        if not script_path.exists():
            return {"ok": False, "status": "ERROR", "message": f"Executor script not found: {script_path}"}

        python_bin = "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
        if not Path(python_bin).exists():
            python_bin = sys.executable

        log_path = target_repo / "logs" / "pipeline_executor_cron.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(log_path, "a", encoding="utf-8") as log_f:
            proc = subprocess.Popen(
                [python_bin, str(script_path), "--cron"],
                cwd=str(target_repo),
                stdin=subprocess.DEVNULL,
                stdout=log_f,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )

        new_pid = None
        for _ in range(25):
            time.sleep(0.1)
            for lp in lock_paths:
                if lp.exists():
                    try:
                        cand = int(lp.read_text().strip())
                        if _is_pid_alive(cand):
                            new_pid = cand
                            break
                    except Exception:
                        pass
            if new_pid:
                break
            if proc.poll() is not None:
                break

        if new_pid:
            return {"ok": True, "status": "ACTIVE", "pid": new_pid, "message": f"Started executor (PID: {new_pid})."}
        if proc.poll() is None:
            return {"ok": True, "status": "ACTIVE", "pid": proc.pid, "message": f"Launched executor (PID: {proc.pid})."}
        return {
            "ok": True,
            "status": "IDLE",
            "pid": None,
            "message": "Executor checked queue cleanly and exited (no active planned batch or inside backup window).",
        }

    if action == "stop":
        ok, stopped_pid, msg = _stop_running(set_paused=True)
        return {"ok": ok, "status": "STOPPED" if ok else "ERROR", "stopped_pid": stopped_pid, "paused": True, "message": msg}

    if action == "start":
        return _start_executor()

    if action == "restart":
        ok, stopped_pid, stop_msg = _stop_running(set_paused=False)
        if not ok:
            return {"ok": False, "status": "ERROR", "message": stop_msg}
        start_res = _start_executor()
        if stopped_pid and start_res.get("ok"):
            start_res["message"] = f"Stopped PID {stopped_pid} -> {start_res['message']}"
        return start_res

    if action == "stop_after_step":
        if not active_pid:
            return {"ok": False, "status": "IDLE", "message": "Executor is not currently running."}
        sp = target_repo / "db" / "executor.stop_after_step"
        sp.parent.mkdir(parents=True, exist_ok=True)
        sp.write_text(datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"), encoding="utf-8")
        return {
            "ok": True,
            "status": "DRAIN_ARMED",
            "pid": active_pid,
            "message": f"Armed graceful stop after current step completes (PID: {active_pid}).",
        }

    if action == "cancel_stop_after_step":
        _clear_sentinels(stop_after_paths)
        return {"ok": True, "status": "ACTIVE" if active_pid else "IDLE", "message": "Cancelled pending stop-after-step."}

    if action == "resume_cron":
        _clear_sentinels(paused_paths)
        return {"ok": True, "status": "ACTIVE" if active_pid else "IDLE", "paused": False, "message": "Auto-cron pause cleared."}

    if action == "dequeue_pending":
        if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
            return {"ok": False, "status": "ERROR", "message": "Media database unavailable."}
        conn = get_db_connection(_media_mod.MEDIA_DB_PATH)
        if not conn:
            return {"ok": False, "status": "ERROR", "message": "Could not open Media database."}
        try:
            cur = conn.cursor()
            rows = cur.execute("SELECT id, planned_month FROM planned_execution WHERE active = 1 ORDER BY id ASC").fetchall()
            if not rows:
                return {"ok": True, "removed_count": 0, "removed_months": [], "message": "Execution queue is already empty."}
            kept_month = None
            if active_pid:
                in_prog_id, kept_month = rows[0][0], rows[0][1]
                to_remove = rows[1:]
                cur.execute("UPDATE planned_execution SET active = 0 WHERE active = 1 AND id != ?", (in_prog_id,))
            else:
                to_remove = rows
                cur.execute("UPDATE planned_execution SET active = 0 WHERE active = 1")
            conn.commit()
            removed_months = [r[1] for r in to_remove]
            if not removed_months:
                msg = f"No pending queued batches to remove (kept active in-progress batch {kept_month})."
            else:
                msg = f"Dequeued {len(removed_months)} pending batch(es): {', '.join(removed_months)}"
                if kept_month:
                    msg += f" (kept active {kept_month})"
            return {
                "ok": True,
                "removed_count": len(removed_months),
                "removed_months": removed_months,
                "kept_in_progress": kept_month,
                "message": msg,
            }
        except Exception as e:
            return {"ok": False, "status": "ERROR", "message": f"Dequeue failed: {e}"}
        finally:
            conn.close()

    return {"ok": False, "status": "INVALID", "message": f"Unsupported action: {action}"}


@router.post("/bg-service/control")
def control_bg_service(req: _media_mod.BgServiceControlRequest):
    pipe_repo = _media_mod.REPOS["media-organizer-pipeline"]
    sibling_repo = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")
    bg_pid_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
    ]

    # Check current status
    bg_running = False
    bg_pid = None
    for pp in bg_pid_candidates:
        if pp.exists():
            try:
                bg_pid = int(pp.read_text().strip())
                os.kill(bg_pid, 0)
                bg_running = True
                break
            except OSError as e:
                if e.errno != errno.ESRCH:
                    bg_running = True
                    break
            except Exception:
                pass

    def _reset_photos_sqlite_lock(force: bool = False) -> bool:
        lock_candidates = [
            Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
            Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
        ]
        for lp in lock_candidates:
            if lp.exists():
                try:
                    cur_d = json.loads(lp.read_text(encoding="utf-8"))
                    h_pid = cur_d.get("pid")
                    alive = False
                    if isinstance(h_pid, int) and h_pid > 0:
                        try:
                            os.kill(h_pid, 0)
                            alive = True
                        except OSError:
                            alive = False
                    if force or not alive or (bg_pid and h_pid == bg_pid):
                        cur_d["status"] = "available"
                        cur_d["pid"] = None
                        cur_d["released_at_utc"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                        lp.write_text(json.dumps(cur_d, indent=2), encoding="utf-8")
                        return True
                except Exception:
                    pass
        return False

    if req.action == "clear_lock":
        cleared = _reset_photos_sqlite_lock(force=True)
        return {
            "ok": True,
            "status": bg_status if "bg_status" in locals() else ("RUNNING" if bg_running else "STOPPED"),
            "message": "Reset Photos.sqlite.lock to available." if cleared else "No active lock file needed clearing.",
        }

    if req.action == "stop":
        if not bg_running or not bg_pid:
            _reset_photos_sqlite_lock(force=False)
            return {"ok": True, "status": "STOPPED", "message": "Background service is already stopped."}
        try:
            # Stop any child sync scripts (e.g. sync_photos_derived.py) spawned by bg_copy_db_service.py
            try:
                pg = subprocess.run(["pgrep", "-P", str(bg_pid)], capture_output=True, text=True, timeout=2)
                for c_line in (pg.stdout or "").splitlines():
                    if c_line.strip().isdigit():
                        try:
                            os.kill(int(c_line.strip()), signal.SIGTERM)
                        except OSError:
                            pass
            except Exception:
                pass
            os.kill(bg_pid, signal.SIGTERM)
            for _ in range(15):
                time.sleep(0.1)
                try:
                    os.kill(bg_pid, 0)
                except OSError:
                    break
            _reset_photos_sqlite_lock(force=False)
            return {"ok": True, "status": "STOPPED", "message": f"Stopped background service (PID: {bg_pid}) and released DB lock."}
        except Exception as e:
            return {"ok": False, "status": "ERROR", "message": str(e)}

    elif req.action == "start":
        if bg_running and bg_pid:
            return {"ok": True, "status": "RUNNING", "pid": bg_pid, "message": f"Background service is already running (PID: {bg_pid})."}
        target_repo = sibling_repo if (sibling_repo / "scripts" / "bg_copy_db_service.py").exists() else pipe_repo
        service_script = target_repo / "scripts" / "bg_copy_db_service.py"
        python_bin = "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
        if not Path(python_bin).exists():
            python_bin = sys.executable
        try:
            subprocess.Popen(
                [python_bin, str(service_script)],
                cwd=str(target_repo),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True
            )
            new_pid = None
            for _ in range(20):
                time.sleep(0.1)
                for pp in bg_pid_candidates:
                    if pp.exists():
                        try:
                            cand_pid = int(pp.read_text().strip())
                            os.kill(cand_pid, 0)
                            new_pid = cand_pid
                            break
                        except Exception:
                            pass
                if new_pid:
                    break
            return {"ok": True, "status": "RUNNING", "pid": new_pid, "message": f"Started background service (PID: {new_pid or 'spawned'})."}
        except Exception as e:
            return {"ok": False, "status": "ERROR", "message": str(e)}

    return {"ok": False, "status": "INVALID", "message": "Unsupported action"}

