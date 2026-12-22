"""Media Metrics dashboard endpoint (timeline detail lives in timeline_detail.py)."""

import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter
from backend.config import get_db_connection

router = APIRouter()

from backend.routers.media_modules.db_helpers import (
    PUBLISHED_ASSETS_CTE,
    get_schema_capabilities,
)
from backend.routers.media_modules.media_core import (
    MEDIA_DB_PATH,
    _ensure_published_url_schema,
)
from backend.routers.media_modules.tag_helpers import _load_moment_tagging_status_map

_timeline_version_cache: dict[str, Any] = {"path": "", "stat": None, "payload": None}


def _stat_sqlite_pair(db_path: Path) -> Optional[tuple[int, int, int, int]]:
    try:
        st = os.stat(db_path)
    except OSError:
        return None
    wal_mtime = 0
    wal_size = 0
    wal_path = Path(f"{db_path}-wal")
    try:
        wst = os.stat(wal_path)
        wal_mtime = int(wst.st_mtime_ns)
        wal_size = int(wst.st_size)
    except OSError:
        pass
    return (int(st.st_mtime_ns), int(st.st_size), wal_mtime, wal_size)


def compute_timeline_db_version(db_path: Optional[Path]) -> dict[str, Any]:
    """Return a cheap change-sensing fingerprint for timeline data (stat-cached, ~2.6ms cold)."""
    if not db_path or not db_path.exists():
        return {"ok": False, "error": "Media database unavailable"}

    stat_key = _stat_sqlite_pair(db_path)
    path_str = str(db_path)
    if (
        stat_key is not None
        and _timeline_version_cache["path"] == path_str
        and _timeline_version_cache["stat"] == stat_key
        and _timeline_version_cache["payload"] is not None
    ):
        return _timeline_version_cache["payload"]

    conn = get_db_connection(db_path)
    if not conn:
        return {"ok": False, "error": "Media database unavailable"}

    try:
        cur = conn.cursor()
        tables = {
            str(r[0])
            for r in cur.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }

        def _fetch_one(table: str, sql: str, default: tuple[Any, ...]) -> tuple[Any, ...]:
            if table not in tables:
                return default
            try:
                row = cur.execute(sql).fetchone()
                return tuple(row) if row is not None else default
            except Exception:
                return default

        v5_s = _fetch_one(
            "v5_stories",
            "SELECT COUNT(*), COALESCE(MAX(updated_at_utc), ''), COALESCE(MAX(story_id), 0) FROM v5_stories",
            (0, "", 0),
        )
        v5_a = _fetch_one(
            "v5_story_assets",
            "SELECT COUNT(*), COALESCE(MAX(updated_at_utc), ''), COALESCE(MAX(id), 0) FROM v5_story_assets",
            (0, "", 0),
        )
        v5_d = _fetch_one(
            "v5_asset_date_overrides",
            "SELECT COUNT(*), COALESCE(MAX(updated_at_utc), '') FROM v5_asset_date_overrides",
            (0, ""),
        )
        cm = _fetch_one(
            "curated_moments",
            "SELECT COUNT(*), COALESCE(MAX(last_pipeline_sync), '') FROM curated_moments",
            (0, ""),
        )
        pub = _fetch_one(
            "publications",
            "SELECT COUNT(*), COALESCE(MAX(published_at_utc), '') FROM publications",
            (0, ""),
        )
        mb = _fetch_one(
            "month_batches",
            "SELECT COUNT(*), COALESCE(GROUP_CONCAT(status_code), '') FROM month_batches",
            (0, ""),
        )
        fr = _fetch_one(
            "asset_face_scan_status",
            "SELECT COUNT(*) FROM asset_face_scan_status",
            (0,),
        )
        assets_cnt = _fetch_one(
            "assets",
            "SELECT COUNT(*) FROM assets",
            (0,),
        )

        v5_fp = hashlib.sha1(
            json.dumps({"s": v5_s, "a": v5_a, "d": v5_d}, sort_keys=True).encode("utf-8")
        ).hexdigest()[:16]
        base_fp = hashlib.sha1(
            json.dumps(
                {"cm": cm, "pub": pub, "mb": mb, "fr": fr, "as": assets_cnt},
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()[:16]
        payload = {
            "ok": True,
            "fingerprint": f"{base_fp}:{v5_fp}",
            "v5_fingerprint": v5_fp,
            "base_fingerprint": base_fp,
            "v5_stories_count": int(v5_s[0] or 0),
            "v5_bindings_count": int(v5_a[0] or 0),
        }
        _timeline_version_cache["path"] = path_str
        _timeline_version_cache["stat"] = stat_key
        _timeline_version_cache["payload"] = payload
        return payload
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/timeline/version")
def get_timeline_version():
    return compute_timeline_db_version(MEDIA_DB_PATH)


@router.get("/timeline/v5-snapshot")
def get_timeline_v5_snapshot():
    conn = get_db_connection(MEDIA_DB_PATH)
    if not conn:
        return {"ok": False, "error": "Media database unavailable"}
    try:
        from .v5_stories import (
            load_v5_monthly_event_counts,
            load_v5_ongoing_stories,
            load_v5_timeline_events,
        )

        v5_monthly = load_v5_monthly_event_counts(conn)
        v5_ongoing_stories = load_v5_ongoing_stories(conn)
        v5_timeline_events = load_v5_timeline_events(conn)
        ver = compute_timeline_db_version(MEDIA_DB_PATH)
        return {
            "ok": True,
            "v5_fingerprint": ver.get("v5_fingerprint", ""),
            "fingerprint": ver.get("fingerprint", ""),
            "v5_monthly": v5_monthly,
            "v5_ongoing_stories": v5_ongoing_stories,
            "v5_timeline_events": v5_timeline_events,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/metrics")
def get_media_metrics():
    conn = get_db_connection(MEDIA_DB_PATH)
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
        _ensure_published_url_schema()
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
            pub_tag_status_by_lc, _ = _load_moment_tagging_status_map(cur)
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
        schema_tables = get_schema_capabilities(conn, db_path=MEDIA_DB_PATH)["tables"]
        has_face_scan_tbl = "asset_face_scan_status" in schema_tables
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

        has_date_overrides = "v5_asset_date_overrides" in schema_tables
        bad_date_join = "LEFT JOIN v5_asset_date_overrides ado ON ado.asset_id = a.asset_id" if has_date_overrides else ""
        bad_date_where = "AND COALESCE(ado.date_status, '') != 'incorrect_unknown'" if has_date_overrides else ""
        bad_date_count = 0
        if has_date_overrides:
            try:
                bd_row = cur.execute(
                    """
                    SELECT COUNT(*)
                    FROM v5_asset_date_overrides ado
                    JOIN assets a ON a.asset_id = ado.asset_id
                    WHERE COALESCE(a.removed_from_source, 0) = 0
                      AND ado.date_status = 'incorrect_unknown'
                    """
                ).fetchone()
                bad_date_count = int(bd_row[0] or 0) if bd_row else 0
            except Exception:
                bad_date_count = 0

        cur.execute(
            f"""
            {PUBLISHED_ASSETS_CTE}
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
            {bad_date_join}
            WHERE a.month IS NOT NULL AND TRIM(a.month) != ''
              AND COALESCE(a.removed_from_source, 0) = 0
              {bad_date_where}
            GROUP BY a.month
            ORDER BY a.month ASC
            """
        )
        try:
            from .v5_stories import (
                load_v5_monthly_event_counts,
                load_v5_ongoing_stories,
                load_v5_timeline_events,
            )

            v5_monthly = load_v5_monthly_event_counts(conn)
            v5_ongoing_stories = load_v5_ongoing_stories(conn)
            v5_timeline_events = load_v5_timeline_events(conn)
        except Exception:
            v5_monthly = {}
            v5_ongoing_stories = []
            v5_timeline_events = []

        seen_months: set[str] = set()
        timeline_rows = []
        for r in cur.fetchall():
            mo = str(r[0])
            seen_months.add(mo)
            v5_info = v5_monthly.get(mo) or {}
            timeline_rows.append(
                {
                    "month": mo,
                    "total": int(r[1] or 0),
                    "enriched": int(r[2] or 0),
                    "featured": int(r[3] or 0),
                    "face_scanned": int(r[4] or 0),
                    "face_with_faces": int(r[5] or 0),
                    "face_named": int(r[6] or 0),
                    "v5_events": int(v5_info.get("v5_events") or 0),
                    "v5_assets": int(v5_info.get("v5_assets") or 0),
                    "v5_titles": list(v5_info.get("v5_titles") or []),
                }
            )
        # Include zero-asset months that contain v5 Events/Milestones
        for mo, v5_info in v5_monthly.items():
            if mo not in seen_months and int(v5_info.get("v5_events") or 0) > 0:
                timeline_rows.append(
                    {
                        "month": mo,
                        "total": 0,
                        "enriched": 0,
                        "featured": 0,
                        "face_scanned": 0,
                        "face_with_faces": 0,
                        "face_named": 0,
                        "v5_events": int(v5_info.get("v5_events") or 0),
                        "v5_assets": int(v5_info.get("v5_assets") or 0),
                        "v5_titles": list(v5_info.get("v5_titles") or []),
                    }
                )
        timeline_rows.sort(key=lambda x: x["month"])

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
                "timeline": timeline_rows,
                "v5_ongoing_stories": v5_ongoing_stories,
                "v5_timeline_events": v5_timeline_events,
                "bad_date_count": bad_date_count,
                "timeline_version": compute_timeline_db_version(MEDIA_DB_PATH),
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

