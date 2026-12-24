"""Library Timeline Detail, Period Range Parsing & Chronological Asset Clustering endpoints."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter

from backend.config import get_db_connection
from backend.routers.media_modules.db_helpers import (
    PUBLISHED_ASSETS_CTE,
    get_schema_capabilities,
    load_shutterfly_url_maps,
)
from backend.routers.media_modules.media_core import MEDIA_DB_PATH

router = APIRouter()

_TIMELINE_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TIMELINE_MONTH_RE = re.compile(r"^\d{4}-\d{2}$")
_TIMELINE_YEAR_RE = re.compile(r"^\d{4}$")
_TIMELINE_VIDEO_EXTS = (".mov", ".mp4", ".m4v", ".avi", ".mkv", ".3gp")


def _timeline_token_kind(tok: str) -> Optional[str]:
    if _TIMELINE_DAY_RE.match(tok):
        return "day"
    if _TIMELINE_MONTH_RE.match(tok):
        return "month"
    if _TIMELINE_YEAR_RE.match(tok):
        return "year"
    return None


def _parse_timeline_period_spec(period: str, start: str = "", end: str = "") -> Optional[dict]:
    """Parse a timeline period or range (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or `start..end`)."""
    s_raw = (start or "").strip()
    e_raw = (end or "").strip()
    p_raw = (period or "").strip()

    if s_raw or e_raw:
        s = s_raw or e_raw
        e = e_raw or s_raw
    elif ".." in p_raw:
        parts = p_raw.split("..", 1)
        s = parts[0].strip()
        e = parts[1].strip()
        if not s or not e:
            return None
    else:
        s = p_raw
        e = p_raw

    ks = _timeline_token_kind(s)
    ke = _timeline_token_kind(e)
    if not ks or not ke or ks != ke:
        return None

    if ks == "day":
        try:
            d_s = datetime.strptime(s, "%Y-%m-%d").date()
            d_e = datetime.strptime(e, "%Y-%m-%d").date()
        except ValueError:
            return None
        if d_s > d_e:
            s, e = e, s
            d_s, d_e = d_e, d_s
        gran = "day" if s == e else "day_range"
        period_where = (
            "a.month BETWEEN ? AND ? AND SUBSTR(COALESCE(a.date_created_utc, ''), 1, 10) BETWEEN ? AND ?"
        )
        period_params: tuple[str, ...] = (s[:7], e[:7], s, e)
        include_daily = (d_e - d_s).days <= 100
    elif ks == "month":
        if s > e:
            s, e = e, s
        try:
            y1, m1 = int(s[:4]), int(s[5:7])
            y2, m2 = int(e[:4]), int(e[5:7])
            if not (1 <= m1 <= 12 and 1 <= m2 <= 12):
                return None
        except ValueError:
            return None
        month_span = (y2 - y1) * 12 + (m2 - m1) + 1
        if s == e:
            gran = "month"
            period_where = "a.month = ?"
            period_params = (s,)
        else:
            gran = "month_range"
            period_where = "a.month BETWEEN ? AND ?"
            period_params = (s, e)
        include_daily = month_span <= 3
    else:
        if s > e:
            s, e = e, s
        if s == e:
            gran = "year"
            period_where = "a.month LIKE ?"
            period_params = (f"{s}-%",)
        else:
            gran = "year_range"
            period_where = "a.month BETWEEN ? AND ?"
            period_params = (f"{s}-01", f"{e}-12")
        include_daily = False

    canonical = s if s == e else f"{s}..{e}"
    return {
        "period": canonical,
        "granularity": gran,
        "start": s,
        "end": e,
        "where": period_where,
        "params": period_params,
        "include_daily": include_daily,
    }


def _parse_utc_ts_seconds(dt_str: str) -> Optional[float]:
    s = (dt_str or "").strip()
    if len(s) >= 19:
        try:
            return datetime.strptime(s[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            pass
    if len(s) >= 10:
        try:
            return datetime.strptime(s[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            return None
    return None


def _build_chronological_clusters(
    period_rows: list[tuple],
    asset_featured_only_albums: dict[str, list[str]],
    eff_gap_hours: float,
    max_clusters: int = 60,
) -> tuple[list[dict], int]:
    """Group timestamped `period_rows` into chronological clusters separated by `eff_gap_hours`."""
    ts_items: list[tuple[float, str, str, str, float, str, bool, bool, str, int, int]] = []
    for (
        aid,
        orig_fn,
        dt_utc,
        score_val,
        mom_name,
        is_enr_i,
        is_feat_i,
        cam_model,
        _is_fs_i,
        face_cnt,
        named_cnt,
    ) in period_rows:
        ts_sec = _parse_utc_ts_seconds(dt_utc)
        if ts_sec is None:
            continue
        eff_mom = mom_name or (
            asset_featured_only_albums.get(aid, [""])[0]
            if asset_featured_only_albums.get(aid)
            else ""
        )
        ts_items.append(
            (
                ts_sec,
                aid,
                orig_fn or "",
                (dt_utc or "")[:19],
                round(float(score_val or 0.0), 4),
                eff_mom,
                bool(is_enr_i),
                bool(is_feat_i),
                cam_model or "Library",
                int(face_cnt or 0),
                int(named_cnt or 0),
            )
        )
    ts_items.sort(key=lambda x: (x[0], x[1]))

    gap_sec = eff_gap_hours * 3600.0
    raw_clusters: list[list[tuple]] = []
    prev_ts: Optional[float] = None
    for it in ts_items:
        if prev_ts is None or (it[0] - prev_ts) > gap_sec:
            raw_clusters.append([it])
        else:
            raw_clusters[-1].append(it)
        prev_ts = it[0]

    all_clusters: list[dict] = []
    for c_idx, grp in enumerate(raw_clusters):
        tot_c = len(grp)
        enr_c = 0
        feat_c = 0
        face_c = 0
        named_c = 0
        unass_c = 0
        score_sum_c = 0.0
        max_score_c = -1.0
        cover_aid = ""
        mom_seen: set[str] = set()
        mom_list: list[str] = []
        for _ts, aid, _fn, _dt, sc, em, is_e, is_f, _cm, fc, nc in grp:
            if is_e:
                enr_c += 1
            if is_f:
                feat_c += 1
            if fc > 0:
                face_c += 1
            if nc > 0:
                named_c += 1
            if em:
                ek = em.lower()
                if ek not in mom_seen:
                    mom_seen.add(ek)
                    if len(mom_list) < 4:
                        mom_list.append(em)
            else:
                unass_c += 1
            score_sum_c += sc
            if not cover_aid or sc > max_score_c:
                max_score_c = sc
                cover_aid = aid

        top_samples = sorted(grp, key=lambda x: (-x[4], x[0]))[:8]
        sample_assets = [
            {
                "asset_id": s_it[1],
                "original_filename": s_it[2],
                "date_created_utc": s_it[3],
                "score_normalized": s_it[4],
                "moment_name": s_it[5],
                "camera_model": s_it[8],
                "media_type": (
                    "video"
                    if Path(s_it[2] or "").suffix.lower() in _TIMELINE_VIDEO_EXTS
                    else "photo"
                ),
                "face_count": s_it[9],
                "named_face_count": s_it[10],
            }
            for s_it in top_samples
        ]

        start_utc = grp[0][3]
        end_utc = grp[-1][3]
        all_clusters.append(
            {
                "cluster_id": f"cl-{c_idx + 1}",
                "start_utc": start_utc,
                "end_utc": end_utc,
                "date_min": start_utc[:10],
                "date_max": end_utc[:10],
                "total_assets": tot_c,
                "enriched_assets": enr_c,
                "featured_assets": feat_c,
                "face_with_faces_assets": face_c,
                "face_named_assets": named_c,
                "unassigned_assets": unass_c,
                "assigned_moments": mom_list,
                "is_unassigned": unass_c == tot_c,
                "has_unassigned": unass_c > 0,
                "avg_score": round(score_sum_c / max(1, tot_c), 4),
                "max_score": round(max(0.0, max_score_c), 4),
                "cover_asset_id": cover_aid,
                "sample_assets": sample_assets,
            }
        )

    total_clusters_count = len(all_clusters)
    if len(all_clusters) > max_clusters:
        top_c = sorted(
            all_clusters,
            key=lambda c: (
                0 if c["total_assets"] >= 2 else 1,
                -c["total_assets"],
                -c["max_score"],
                c["start_utc"],
            ),
        )[:max_clusters]
        clusters_out = sorted(top_c, key=lambda c: c["start_utc"])
    else:
        clusters_out = all_clusters
    return clusters_out, total_clusters_count


@router.get("/timeline/detail")
def get_media_timeline_detail(
    period: str = "",
    start: str = "",
    end: str = "",
    limit: int = 48,
    cluster_gap_hours: float = 0.0,
):
    spec = _parse_timeline_period_spec(period, start=start, end=end)
    if not spec:
        return {"ok": False, "error": f"Invalid timeline period/range: {period or f'{start}..{end}'!r}"}

    eff_limit = max(1, min(int(limit or 48), 120))
    clean_period = spec["period"]
    granularity = spec["granularity"]
    range_start = spec["start"]
    range_end = spec["end"]
    period_where = spec["where"]
    period_params = spec["params"]
    include_daily = spec["include_daily"]

    if cluster_gap_hours and float(cluster_gap_hours) > 0:
        eff_gap_hours = max(0.5, min(168.0, float(cluster_gap_hours)))
    else:
        if granularity == "day":
            eff_gap_hours = 2.0
        elif granularity == "day_range":
            try:
                span_days = (
                    datetime.strptime(range_end, "%Y-%m-%d").date()
                    - datetime.strptime(range_start, "%Y-%m-%d").date()
                ).days + 1
            except ValueError:
                span_days = 7
            eff_gap_hours = 2.0 if span_days <= 3 else (6.0 if span_days <= 14 else (12.0 if span_days <= 90 else 24.0))
        elif granularity == "month":
            eff_gap_hours = 6.0
        elif granularity == "month_range" and include_daily:
            eff_gap_hours = 12.0
        else:
            eff_gap_hours = 24.0

    conn = get_db_connection(MEDIA_DB_PATH)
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

        schema_tables = get_schema_capabilities(conn, db_path=MEDIA_DB_PATH)["tables"]
        has_ranked_view = "ranked_assets_view" in schema_tables
        score_expr = "COALESCE(v.score_normalized, 0.0)" if has_ranked_view else "COALESCE(a.aesthetic_score, 0.0)"
        score_join = "LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id" if has_ranked_view else ""

        has_face_scan_tbl = "asset_face_scan_status" in schema_tables
        has_asset_faces_tbl = "asset_faces" in schema_tables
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

        has_date_overrides = "v5_asset_date_overrides" in schema_tables
        bad_date_join = "LEFT JOIN v5_asset_date_overrides ado ON ado.asset_id = a.asset_id" if has_date_overrides else ""
        bad_date_where = "AND COALESCE(ado.date_status, '') != 'incorrect_unknown'" if has_date_overrides else ""
        bad_date_in_period_count = 0
        if has_date_overrides:
            try:
                bd_row = cur.execute(
                    f"""
                    SELECT COUNT(*)
                    FROM assets a
                    JOIN v5_asset_date_overrides ado ON ado.asset_id = a.asset_id
                    WHERE {period_where}
                      AND COALESCE(a.removed_from_source, 0) = 0
                      AND ado.date_status = 'incorrect_unknown'
                    """,
                    period_params,
                ).fetchone()
                bad_date_in_period_count = int(bd_row[0] or 0) if bd_row else 0
            except Exception:
                bad_date_in_period_count = 0

        pub_cte = PUBLISHED_ASSETS_CTE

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
            {bad_date_join}
            WHERE {period_where}
              AND COALESCE(a.removed_from_source, 0) = 0
              {bad_date_where}
            """,
            period_params,
        )
        s_row = cur.fetchone()
        summary = {
            "period": clean_period,
            "granularity": granularity,
            "start": range_start,
            "end": range_end,
            "total": int((s_row[0] if s_row else 0) or 0),
            "enriched": int((s_row[1] if s_row else 0) or 0),
            "featured": int((s_row[2] if s_row else 0) or 0),
            "moments_count": int((s_row[3] if s_row else 0) or 0),
            "avg_score": round(float((s_row[4] if s_row else 0.0) or 0.0), 4),
            "date_min": ((s_row[5] or "") if s_row else "") or range_start,
            "date_max": ((s_row[6] or "") if s_row else "") or range_end,
            "face_scanned": int((s_row[7] if s_row else 0) or 0),
            "face_with_faces": int((s_row[8] if s_row else 0) or 0),
            "face_named": int((s_row[9] if s_row else 0) or 0),
            "total_faces": int((s_row[10] if s_row else 0) or 0),
        }

        # 2) Daily breakdown for day, day_range (<=100d), month, or short month_range (<=3m)
        daily = []
        if include_daily:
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
                {bad_date_join}
                WHERE {period_where}
                  AND COALESCE(a.removed_from_source, 0) = 0
                  {bad_date_where}
                  AND LENGTH(TRIM(COALESCE(a.date_created_utc, ''))) >= 10
                GROUP BY day_str
                ORDER BY day_str ASC
                """,
                period_params,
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
                    period_params,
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
            period_params,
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
        moment_sf_url_by_lc, _ = load_shutterfly_url_maps(conn, db_path=MEDIA_DB_PATH)
        pub_urls_by_moment_lc: dict[str, str] = {
            mk: val[0] for mk, val in moment_sf_url_by_lc.items() if val and val[0]
        }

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

        # 3) Pull period assets once to compute moments + featured_assets + clusters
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
            {bad_date_join}
            WHERE {period_where}
              AND COALESCE(a.removed_from_source, 0) = 0
              {bad_date_where}
            ORDER BY is_featured DESC, score_val DESC, a.date_created_utc ASC
            """,
            period_params,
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
                        "date_min": "",
                        "date_max": "",
                    }
                    moment_acc[mk] = rec
                rec["total_assets"] += 1
                day_val = (dt_utc or "")[:10]
                if len(day_val) == 10:
                    if not rec["date_min"] or day_val < rec["date_min"]:
                        rec["date_min"] = day_val
                    if not rec["date_max"] or day_val > rec["date_max"]:
                        rec["date_max"] = day_val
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
                        "people_rank_score": sc_f,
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

        from .tag_helpers import _compute_people_rank_score
        for item in featured_assets:
            item["people_rank_score"] = _compute_people_rank_score(item["score_normalized"], item)

        try:
            from .v5_stories import load_v5_story_badges_for_assets

            v5_badges_map = load_v5_story_badges_for_assets(
                conn, [x["asset_id"] for x in featured_assets]
            )
            for item in featured_assets:
                item["v5_stories"] = [
                    b
                    for b in v5_badges_map.get(item["asset_id"], [])
                    if b.get("binding_role") != "exclude"
                ]
        except Exception:
            for item in featured_assets:
                item["v5_stories"] = []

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
                    "date_min": rec["date_min"],
                    "date_max": rec["date_max"],
                }
            )

        moments_out.sort(
            key=lambda m: (-m["featured_assets"], -m["enriched_assets"], -m["avg_score"], -m["total_assets"], m["moment_name"].lower())
        )
        moments_out = moments_out[:60]
        summary["moments_count"] = max(summary["moments_count"], len(moment_acc))

        clusters_out, total_clusters_count = _build_chronological_clusters(
            period_rows, asset_featured_only_albums, eff_gap_hours
        )

        # Resolve exact YYYY-MM-DD bounds for overlapping v5 Timeline Stories
        import calendar

        if granularity in ("day", "day_range"):
            v5_d_start, v5_d_end = range_start, range_end
        elif granularity in ("month", "month_range"):
            v5_d_start = f"{range_start}-01"
            try:
                y_e, m_e = int(range_end[:4]), int(range_end[5:7])
                last_dom = calendar.monthrange(y_e, m_e)[1]
                v5_d_end = f"{y_e:04d}-{m_e:02d}-{last_dom:02d}"
            except ValueError:
                v5_d_end = f"{range_end}-28"
        else:
            v5_d_start = f"{range_start}-01-01"
            v5_d_end = f"{range_end}-12-31"

        try:
            from .v5_stories import load_v5_stories_for_period
            from .v5_date_overrides import detect_timestamp_spikes_in_range

            v5_stories_out = load_v5_stories_for_period(conn, v5_d_start, v5_d_end)
            timestamp_spikes = detect_timestamp_spikes_in_range(
                conn,
                f"{v5_d_start} 00:00:00",
                f"{v5_d_end} 23:59:59",
                min_count=15,
            )
        except Exception:
            v5_stories_out = []
            timestamp_spikes = []

        return {
            "ok": True,
            "summary": summary,
            "daily": daily,
            "top_people": top_people,
            "moments": moments_out,
            "v5_stories": v5_stories_out,
            "bad_date_in_period_count": bad_date_in_period_count,
            "timestamp_spikes": timestamp_spikes,
            "clusters": clusters_out,
            "total_clusters_count": total_clusters_count,
            "cluster_gap_hours": eff_gap_hours,
            "featured_assets": featured_assets,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        conn.close()
