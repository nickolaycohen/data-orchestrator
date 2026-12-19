"""Media Metrics & Library Timeline Detail endpoints."""

import re
from datetime import datetime, timezone
from pathlib import Path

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

        # Monthly timeline (total assets vs Google AI enriched vs Featured/Published v3/v4 assets vs Face Recognition)
        cur.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='asset_face_scan_status' LIMIT 1")
        has_face_scan_tbl = cur.fetchone() is not None
        if has_face_scan_tbl:
            face_timeline_cols = """
                   SUM(CASE WHEN afs.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS face_scanned_cnt,
                   SUM(CASE WHEN COALESCE(afs.face_count, 0) > 0 THEN 1 ELSE 0 END) AS face_with_faces_cnt,
                   SUM(CASE WHEN COALESCE(afs.named_count, 0) > 0 THEN 1 ELSE 0 END) AS face_named_cnt
            """
            face_timeline_join = "LEFT JOIN asset_face_scan_status afs ON afs.asset_id = a.asset_id"
        else:
            face_timeline_cols = """
                   0 AS face_scanned_cnt,
                   0 AS face_with_faces_cnt,
                   0 AS face_named_cnt
            """
            face_timeline_join = ""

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
                           WHEN COALESCE(a.uploaded_to_google, 0) = 1
                             OR COALESCE(a.google_favorite, 0) = 1
                             OR mb.status_code = '650'
                           THEN 1 ELSE 0
                       END
                   ) AS enriched_cnt,
                   SUM(CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS featured_cnt,
                   {face_timeline_cols}
            FROM assets a
            LEFT JOIN month_batches mb ON mb.month = a.month
            LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
            {face_timeline_join}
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
                "enriched": int(r[2] or 0),
                "featured": int(r[3] or 0),
                "face_scanned": int(r[4] or 0),
                "face_with_faces": int(r[5] or 0),
                "face_named": int(r[6] or 0),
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
        enriched_case = """
            CASE
                WHEN COALESCE(a.uploaded_to_google, 0) = 1
                  OR COALESCE(a.google_favorite, 0) = 1
                  OR mb.status_code = '650'
                THEN 1 ELSE 0
            END
        """

        cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ranked_assets_view' LIMIT 1")
        has_ranked_view = cur.fetchone() is not None
        score_expr = "COALESCE(v.score_normalized, 0.0)" if has_ranked_view else "COALESCE(a.aesthetic_score, 0.0)"
        score_join = "LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id" if has_ranked_view else ""

        cur.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('asset_face_scan_status', 'asset_faces')"
        )
        face_tbls = {r[0] for r in cur.fetchall()}
        has_face_scan_tbl = "asset_face_scan_status" in face_tbls
        has_asset_faces_tbl = "asset_faces" in face_tbls
        face_join = "LEFT JOIN asset_face_scan_status afs ON afs.asset_id = a.asset_id" if has_face_scan_tbl else ""

        if has_face_scan_tbl:
            face_summary_cols = """
                SUM(CASE WHEN afs.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS face_scanned_cnt,
                SUM(CASE WHEN COALESCE(afs.face_count, 0) > 0 THEN 1 ELSE 0 END) AS face_with_faces_cnt,
                SUM(CASE WHEN COALESCE(afs.named_count, 0) > 0 THEN 1 ELSE 0 END) AS face_named_cnt,
                SUM(COALESCE(afs.face_count, 0)) AS total_faces_cnt
            """
            face_daily_cols = """
                SUM(CASE WHEN afs.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS face_scanned_cnt,
                SUM(CASE WHEN COALESCE(afs.face_count, 0) > 0 THEN 1 ELSE 0 END) AS face_with_faces_cnt,
                SUM(CASE WHEN COALESCE(afs.named_count, 0) > 0 THEN 1 ELSE 0 END) AS face_named_cnt
            """
            face_asset_cols = """
                CASE WHEN afs.asset_id IS NOT NULL THEN 1 ELSE 0 END AS is_face_scanned,
                COALESCE(afs.face_count, 0) AS face_cnt,
                COALESCE(afs.named_count, 0) AS named_cnt
            """
        else:
            face_summary_cols = """
                0 AS face_scanned_cnt,
                0 AS face_with_faces_cnt,
                0 AS face_named_cnt,
                0 AS total_faces_cnt
            """
            face_daily_cols = """
                0 AS face_scanned_cnt,
                0 AS face_with_faces_cnt,
                0 AS face_named_cnt
            """
            face_asset_cols = """
                0 AS is_face_scanned,
                0 AS face_cnt,
                0 AS named_cnt
            """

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
                SUM({enriched_case}) AS enr_cnt,
                SUM(CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS feat_cnt,
                COUNT(DISTINCT NULLIF(TRIM(COALESCE(a.MomentsAlbumName, '')), '')) AS moments_cnt,
                AVG({score_expr}) AS avg_score,
                MIN(SUBSTR(COALESCE(a.date_created_utc, ''), 1, 10)) AS d_min,
                MAX(SUBSTR(COALESCE(a.date_created_utc, ''), 1, 10)) AS d_max,
                {face_summary_cols}
            FROM assets a
            {score_join}
            LEFT JOIN month_batches mb ON mb.month = a.month
            LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
            {face_join}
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
            "enriched": int((s_row[1] if s_row else 0) or 0),
            "featured": int((s_row[2] if s_row else 0) or 0),
            "moments_count": int((s_row[3] if s_row else 0) or 0),
            "avg_score": round(float((s_row[4] if s_row else 0.0) or 0.0), 4),
            "date_min": (s_row[5] or "") if s_row else "",
            "date_max": (s_row[6] or "") if s_row else "",
            "face_scanned": int((s_row[7] if s_row else 0) or 0),
            "face_with_faces": int((s_row[8] if s_row else 0) or 0),
            "face_named": int((s_row[9] if s_row else 0) or 0),
            "total_faces": int((s_row[10] if s_row else 0) or 0),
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
                    SUM({enriched_case}) AS enr_cnt,
                    SUM(CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END) AS feat_cnt,
                    {face_daily_cols}
                FROM assets a
                LEFT JOIN month_batches mb ON mb.month = a.month
                LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
                {face_join}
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
                    "enriched": int(r[2] or 0),
                    "featured": int(r[3] or 0),
                    "face_scanned": int(r[4] or 0),
                    "face_with_faces": int(r[5] or 0),
                    "face_named": int(r[6] or 0),
                }
                for r in cur.fetchall()
                if r[0]
            ]

        # 2b) Top recognized people in this period
        top_people: list[dict] = []
        if has_asset_faces_tbl:
            try:
                cur.execute(
                    f"""
                    SELECT TRIM(af.person_name) AS person_name,
                           COUNT(DISTINCT af.asset_id) AS asset_cnt
                    FROM asset_faces af
                    JOIN assets a ON a.asset_id = af.asset_id
                    WHERE {period_where}
                      AND COALESCE(a.removed_from_source, 0) = 0
                      AND TRIM(COALESCE(af.person_name, '')) != ''
                    GROUP BY LOWER(TRIM(af.person_name))
                    ORDER BY asset_cnt DESC, person_name ASC
                    LIMIT 15
                    """,
                    (period_param,),
                )
                top_people = [
                    {"name": str(r[0]), "assets": int(r[1] or 0)}
                    for r in cur.fetchall()
                    if r[0]
                ]
            except Exception:
                top_people = []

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
                {enriched_case} AS is_enriched,
                CASE WHEN pa.asset_id IS NOT NULL THEN 1 ELSE 0 END AS is_featured,
                COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, 'Library') AS camera_model,
                {face_asset_cols}
            FROM assets a
            {score_join}
            LEFT JOIN month_batches mb ON mb.month = a.month
            LEFT JOIN pub_assets pa ON pa.asset_id = a.asset_id
            {face_join}
            WHERE {period_where}
              AND COALESCE(a.removed_from_source, 0) = 0
            ORDER BY is_featured DESC, score_val DESC, a.date_created_utc ASC
            """,
            (period_param,),
        )
        period_rows = cur.fetchall()

        moment_acc: dict[str, dict] = {}
        featured_assets: list[dict] = []

        for aid, orig_fn, dt_utc, score_val, mom_name, is_enr_i, is_feat_i, cam_model, is_fs_i, face_cnt, named_cnt in period_rows:
            is_enriched = bool(is_enr_i)
            is_featured = bool(is_feat_i)
            is_face_scanned = bool(is_fs_i)
            fc = int(face_cnt or 0)
            nc = int(named_cnt or 0)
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
                        "enriched_assets": 0,
                        "featured_assets": 0,
                        "face_scanned_assets": 0,
                        "face_with_faces_assets": 0,
                        "face_named_assets": 0,
                        "score_sum": 0.0,
                        "has_v4": False,
                        "has_pub_cur": False,
                        "featured_folders": [],
                        "cover_asset_id": "",
                        "cover_score": -1.0,
                    }
                    moment_acc[mk] = rec
                rec["total_assets"] += 1
                if is_enriched:
                    rec["enriched_assets"] += 1
                if is_featured:
                    rec["featured_assets"] += 1
                if is_face_scanned:
                    rec["face_scanned_assets"] += 1
                if fc > 0:
                    rec["face_with_faces_assets"] += 1
                if nc > 0:
                    rec["face_named_assets"] += 1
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

            if (is_featured or is_enriched) and len(featured_assets) < eff_limit:
                ext = Path(orig_fn or "").suffix.lower()
                featured_assets.append(
                    {
                        "asset_id": aid,
                        "original_filename": orig_fn,
                        "date_created_utc": dt_utc,
                        "day": (dt_utc or "")[:10],
                        "score_normalized": sc_f,
                        "moment_name": mom_name or (asset_featured_only_albums.get(aid, [""])[0] if asset_featured_only_albums.get(aid) else ""),
                        "is_enriched": is_enriched,
                        "is_featured": is_featured,
                        "featured_folders": folders,
                        "camera_model": cam_model or "Library",
                        "media_type": "video" if ext in _TIMELINE_VIDEO_EXTS else "photo",
                        "face_scanned": is_face_scanned,
                        "face_count": fc,
                        "named_face_count": nc,
                        "recognized_people": [],
                        "avg_face_quality": 0.0,
                    }
                )

        if has_asset_faces_tbl and featured_assets:
            try:
                fa_by_id = {a["asset_id"]: a for a in featured_assets}
                placeholders = ",".join("?" for _ in fa_by_id)
                cur.execute(
                    f"""
                    SELECT asset_id,
                           TRIM(COALESCE(person_name, '')),
                           COALESCE(face_quality, 0.0)
                    FROM asset_faces
                    WHERE asset_id IN ({placeholders})
                    ORDER BY det_score DESC
                    """,
                    tuple(fa_by_id.keys()),
                )
                seen_people: dict[str, set[str]] = {}
                qual_acc: dict[str, list[float]] = {}
                for f_aid, p_name, f_qual in cur.fetchall():
                    item = fa_by_id.get(f_aid)
                    if not item:
                        continue
                    qual_acc.setdefault(f_aid, []).append(float(f_qual or 0.0))
                    if p_name:
                        pk = p_name.lower()
                        s_set = seen_people.setdefault(f_aid, set())
                        if pk not in s_set:
                            s_set.add(pk)
                            item["recognized_people"].append(p_name)
                for f_aid, q_list in qual_acc.items():
                    if q_list:
                        fa_by_id[f_aid]["avg_face_quality"] = round(sum(q_list) / len(q_list), 3)
            except Exception:
                pass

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
                "M500" if rec["featured_assets"] > 0 else ("M400" if rec["has_pub_cur"] else "M100")
            )
            cnt = max(1, rec["total_assets"])
            moments_out.append(
                {
                    "moment_name": rec["moment_name"],
                    "total_assets": rec["total_assets"],
                    "enriched_assets": rec["enriched_assets"],
                    "featured_assets": rec["featured_assets"],
                    "face_scanned_assets": rec["face_scanned_assets"],
                    "face_with_faces_assets": rec["face_with_faces_assets"],
                    "face_named_assets": rec["face_named_assets"],
                    "avg_score": round(rec["score_sum"] / cnt, 4),
                    "memory_stage": m_stage,
                    "pipeline_version": pipe_ver,
                    "featured_folders": rec["featured_folders"],
                    "shutterfly_url": pub_urls_by_moment_lc.get(mk, ""),
                    "cover_asset_id": rec["cover_asset_id"],
                }
            )

        moments_out.sort(
            key=lambda m: (-m["featured_assets"], -m["enriched_assets"], -m["avg_score"], -m["total_assets"], m["moment_name"].lower())
        )
        moments_out = moments_out[:30]
        summary["moments_count"] = max(summary["moments_count"], len(moment_acc))

        return {
            "ok": True,
            "summary": summary,
            "daily": daily,
            "top_people": top_people,
            "moments": moments_out,
            "featured_assets": featured_assets,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        conn.close()

