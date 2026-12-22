"""Disjoint Moment Read-Only Discovery Endpoints (Tag Lookup, Moment Search, Timeframe Devices & Preview)."""

import os
import re
import sqlite3
from datetime import timedelta

from fastapi import APIRouter

router = APIRouter()

from backend.routers.media_modules.media_core import media_facade as _media_mod


@router.get("/memories/tags/by-tag")
def get_assets_by_moment_tag(tag_value: str, category: str = "", exclude_moment: str = ""):
    """Query assets & Moments already tagged in media_organizer.db with the given tag pill."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    tv = re.sub(r"\s+", " ", (tag_value or "").strip())
    if not tv:
        return {"ok": False, "error": "tag_value is required"}
    cat = (category or "").strip().lower()
    excl = (exclude_moment or "").strip().lower()

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=15)
        try:
            cur = conn.cursor()
            _media_mod._ensure_moment_tag_tables(cur)
            where_clauses = ["LOWER(mt.tag_value) = LOWER(?)", "mt.asset_id != ''"]
            params: list = [tv]
            if cat:
                where_clauses.append("LOWER(mt.category) = LOWER(?)")
                params.append(cat)

            cur.execute(
                f"""
                SELECT
                    mt.asset_id,
                    COALESCE(v.original_filename, a.original_filename, mt.asset_id) AS fn,
                    COALESCE(NULLIF(TRIM(a.MomentsAlbumName), ''), mt.moment_name) AS m_name,
                    mt.category,
                    mt.tag_value,
                    COALESCE(v.score_normalized, 0.0) AS score,
                    COALESCE(v.date_created_utc, a.date_created_utc, '') AS dt_s,
                    COALESCE(za.ZKIND, 0) AS zkind
                FROM moment_tags mt
                LEFT JOIN assets a ON a.asset_id = mt.asset_id
                LEFT JOIN ranked_assets_view v ON v.asset_id = mt.asset_id
                LEFT JOIN ZASSET za ON za.ZUUID = mt.asset_id
                WHERE {" AND ".join(where_clauses)}
                GROUP BY mt.asset_id, m_name
                ORDER BY CASE WHEN LOWER(m_name) = ? THEN 1 ELSE 0 END ASC, score DESC, dt_s ASC
                LIMIT 60
                """,
                [*params, excl],
            )
            rows = cur.fetchall()
            assets_out = []
            moment_agg: dict[str, dict] = {}
            for aid, fn, m_name, m_cat, m_tv, sc, dt_s, zkind in rows:
                is_curr = bool(excl and (m_name or "").strip().lower() == excl)
                score_val = round(float(sc or 0.0), 4)
                assets_out.append(
                    {
                        "asset_id": aid,
                        "original_filename": fn or aid,
                        "moment_name": m_name or "",
                        "category": m_cat,
                        "tag_value": m_tv,
                        "score_normalized": score_val,
                        "date_created_utc": (dt_s or "")[:19],
                        "media_type": "video" if int(zkind or 0) == 1 else "photo",
                        "is_current": is_curr,
                    }
                )
                agg = moment_agg.setdefault(
                    m_name,
                    {"moment_name": m_name, "asset_count": 0, "max_score": 0.0, "is_current": is_curr},
                )
                agg["asset_count"] += 1
                if score_val > agg["max_score"]:
                    agg["max_score"] = score_val

            moments_out = sorted(
                moment_agg.values(),
                key=lambda x: (1 if x["is_current"] else 0, -x["asset_count"], -x["max_score"]),
            )
            return {
                "ok": True,
                "tag_value": tv,
                "category": cat,
                "total_assets": len(assets_out),
                "total_moments": len(moments_out),
                "moments": moments_out,
                "assets": assets_out[:48],
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/memories/search-moments")
def search_moments_for_consolidation(q: str = "", exclude_moment: str = "", anchor_moment: str = "", limit: int = 30):
    """Search existing Moments in DB for dynamic combining or merge-target lookup."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    q_clean = (q or "").strip().lower()
    excl = (exclude_moment or "").strip().lower()
    anchor = (anchor_moment or "").strip()
    lim = max(1, min(int(limit or 30), 80))

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=15)
        try:
            cur = conn.cursor()
            _media_mod._ensure_moment_tag_tables(cur)
            cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
            min_row = cur.fetchone()
            hist_min_raw = float(min_row[0]) if min_row and min_row[0] else 0.5315

            anchor_dt = None
            if anchor:
                r_anch = cur.execute(
                    """
                    SELECT COALESCE(v.date_created_utc, a.date_created_utc)
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    WHERE TRIM(LOWER(COALESCE(a.MomentsAlbumName, ''))) = TRIM(LOWER(?))
                      AND COALESCE(v.date_created_utc, a.date_created_utc, '') != ''
                    ORDER BY COALESCE(v.score_normalized, 0.0) DESC
                    LIMIT 1
                    """,
                    (anchor,),
                ).fetchone()
                if r_anch and r_anch[0]:
                    anchor_dt = _media_mod._parse_utc_dt(r_anch[0])
                else:
                    m_dt_prefix = re.match(r"^(\d{4}-\d{2}-\d{2})\b", anchor)
                    if m_dt_prefix:
                        anchor_dt = _media_mod._parse_utc_dt(m_dt_prefix.group(1) + " 12:00:00")

            cur.execute(
                """
                SELECT
                    TRIM(a.MomentsAlbumName) AS m_alb,
                    COUNT(*) AS total_cnt,
                    SUM(CASE WHEN COALESCE(v.score_normalized, 0.0) > ? THEN 1 ELSE 0 END) AS qual_cnt,
                    MIN(COALESCE(v.date_created_utc, a.date_created_utc, '')) AS min_dt,
                    MAX(COALESCE(v.date_created_utc, a.date_created_utc, '')) AS max_dt
                FROM assets a
                LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                WHERE a.MomentsAlbumName IS NOT NULL
                  AND TRIM(a.MomentsAlbumName) != ''
                  AND LOWER(TRIM(a.MomentsAlbumName)) NOT IN ('ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
                  AND COALESCE(a.removed_from_source, 0) = 0
                  AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                GROUP BY TRIM(a.MomentsAlbumName)
                """,
                (hist_min_raw,),
            )
            moment_rows = cur.fetchall()
            tag_cnt_rows = cur.execute(
                "SELECT TRIM(LOWER(moment_name)), COUNT(DISTINCT LOWER(category) || ':' || LOWER(tag_value)) FROM moment_tags GROUP BY TRIM(LOWER(moment_name))"
            ).fetchall()
            tag_counts = {r[0]: int(r[1] or 0) for r in tag_cnt_rows if r[0]}

            filename_matched_moments_lc: set[str] = set()
            if q_clean:
                like_pat = f"%{q_clean}%"
                for (m_match_lc,) in cur.execute(
                    """
                    SELECT DISTINCT LOWER(TRIM(a.MomentsAlbumName))
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    WHERE a.MomentsAlbumName IS NOT NULL
                      AND TRIM(a.MomentsAlbumName) != ''
                      AND COALESCE(a.removed_from_source, 0) = 0
                      AND (
                          LOWER(COALESCE(v.original_filename, a.original_filename, '')) LIKE ?
                          OR LOWER(COALESCE(a.asset_id, '')) LIKE ?
                      )
                    """,
                    (like_pat, like_pat),
                ).fetchall():
                    if m_match_lc:
                        filename_matched_moments_lc.add(m_match_lc)

            results = []
            for m_alb, total_cnt, qual_cnt, min_dt_s, max_dt_s in moment_rows:
                if excl and m_alb.lower() == excl:
                    continue
                if q_clean and q_clean not in m_alb.lower() and m_alb.lower() not in filename_matched_moments_lc:
                    continue
                d_min = _media_mod._parse_utc_dt(min_dt_s)
                d_max = _media_mod._parse_utc_dt(max_dt_s)
                rel_label = ""
                sort_diff = 999999.0
                if anchor_dt and d_min and d_max:
                    mid_ts = (d_min.timestamp() + d_max.timestamp()) / 2.0
                    diff_d = (mid_ts - anchor_dt.timestamp()) / 86400.0
                    sort_diff = abs(diff_d)
                    d_int = round(abs(diff_d))
                    rel_label = f"+{d_int}d" if diff_d > 0 else (f"-{d_int}d" if diff_d < 0 else "0d")
                results.append(
                    {
                        "moment_name": m_alb,
                        "total_count": int(total_cnt or 0),
                        "qualified_count": int(qual_cnt or 0),
                        "rel_label": rel_label,
                        "min_date": (min_dt_s or "")[:10],
                        "saved_tags_count": tag_counts.get(m_alb.lower(), 0),
                        "_sort_diff": sort_diff,
                    }
                )
            results.sort(key=lambda x: (x["_sort_diff"] if q_clean == "" else 0.0, -x["qualified_count"], -x["total_count"], x["moment_name"]))
            for r in results:
                r.pop("_sort_diff", None)
            return {"ok": True, "moments": results[:lim], "total_matched": len(results)}
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/memories/timeframe-devices")
def get_timeframe_devices_context(
    anchor_moment: str = "",
    start_date: str = "",
    end_date: str = "",
    window_days: float = 1.0,
    source_asset_ids: str = "",
    limit_assets: int = 180,
):
    """Return active family/camera devices, reverse-geocoded naming clues, and asset previews in the same capture timeframe."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    src_id_set = {s.strip() for s in (source_asset_ids or "").split(",") if s.strip()}
    m_clean = (anchor_moment or "").strip()
    safe_days = max(0.0, min(float(window_days or 0.0), 30.0))
    safe_limit = max(20, min(int(limit_assets or 180), 400))

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=20)
        try:
            cur = conn.cursor()
            cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
            min_row = cur.fetchone()
            hist_min = float(min_row[0]) if min_row and min_row[0] else 0.5315

            d_start = _media_mod._parse_utc_dt(start_date) if start_date else None
            d_end = _media_mod._parse_utc_dt(end_date) if end_date else None

            if (d_start is None or d_end is None) and src_id_set:
                ph_s = ",".join("?" for _ in src_id_set)
                row_dt = cur.execute(
                    f"SELECT MIN(date_created_utc), MAX(date_created_utc) FROM assets WHERE asset_id IN ({ph_s}) AND date_created_utc IS NOT NULL",
                    list(src_id_set),
                ).fetchone()
                if row_dt and row_dt[0]:
                    d_start = d_start or _media_mod._parse_utc_dt(row_dt[0])
                    d_end = d_end or _media_mod._parse_utc_dt(row_dt[1] or row_dt[0])

            if (d_start is None or d_end is None) and m_clean:
                where_m, params_m = _media_mod._moment_membership_where_sql(m_clean)
                try:
                    row_dt2 = cur.execute(
                        f"SELECT MIN(a.date_created_utc), MAX(a.date_created_utc) FROM assets a WHERE {where_m} AND a.date_created_utc IS NOT NULL",
                        params_m,
                    ).fetchone()
                    if row_dt2 and row_dt2[0]:
                        d_start = d_start or _media_mod._parse_utc_dt(row_dt2[0])
                        d_end = d_end or _media_mod._parse_utc_dt(row_dt2[1] or row_dt2[0])
                except sqlite3.OperationalError:
                    pass
                if d_start is None:
                    m_iso = re.match(r"^(\d{4}-\d{2}-\d{2})", m_clean)
                    if m_iso:
                        d_start = _media_mod._parse_utc_dt(m_iso.group(1))
                        d_end = d_start

            if d_start is None:
                return {"ok": False, "error": "Could not determine capture date for timeframe lookup"}
            if d_end is None or d_end < d_start:
                d_end = d_start

            day_start_base = d_start.replace(hour=0, minute=0, second=0, microsecond=0)
            day_end_base = d_end.replace(hour=23, minute=59, second=59, microsecond=0)
            win_start = day_start_base - timedelta(days=safe_days)
            win_end = day_end_base + timedelta(days=safe_days)
            win_start_s = win_start.strftime("%Y-%m-%d")

            if safe_days == 0:
                win_label = (
                    day_start_base.strftime("%Y-%m-%d")
                    if day_start_base.date() == day_end_base.date()
                    else f"{day_start_base.strftime('%Y-%m-%d')} .. {day_end_base.strftime('%Y-%m-%d')}"
                ) + " (Same Day)"
            else:
                d_lbl = int(safe_days) if safe_days.is_integer() else safe_days
                win_label = f"{win_start.strftime('%Y-%m-%d')} .. {win_end.strftime('%Y-%m-%d')} (±{d_lbl}d)"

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

            try:
                raw_rows = cur.execute(
                    """
                    SELECT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.score_normalized, 0.0),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        COALESCE(za.ZKIND, 0),
                        ROUND(COALESCE(za.ZDURATION, ze.ZDURATION, 0.0), 2),
                        COALESCE(aaa.ZORIGINALFILESIZE, 0),
                        COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, NULLIF(TRIM(a.carrier_device), ''), 'Unknown Device'),
                        COALESCE(do.owner_name, 'Shared/Other'),
                        COALESCE(
                            NULLIF(TRIM(a.MomentsAlbumName), ''),
                            NULLIF(TRIM(a.curated_album), ''),
                            NULLIF(TRIM(a.to_be_curated_album), ''),
                            ''
                        )
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                    LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
                    LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
                    LEFT JOIN device_owners do ON do.camera_model = COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device)
                        AND (do.start_date IS NULL OR do.start_date <= substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 10))
                        AND (do.end_date IS NULL OR do.end_date >= substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 10))
                    WHERE substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 10) >= ?
                      AND substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 10) <= ?
                      AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                      AND COALESCE(a.removed_from_source, 0) = 0
                    ORDER BY COALESCE(v.date_created_utc, a.date_created_utc, '') ASC, COALESCE(v.score_normalized, 0.0) DESC
                    """,
                    (win_start_s, win_end.strftime("%Y-%m-%d")),
                ).fetchall()
            except sqlite3.OperationalError:
                raw_rows = cur.execute(
                    """
                    SELECT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.score_normalized, 0.0),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        0,
                        0.0,
                        0,
                        COALESCE(NULLIF(TRIM(a.carrier_device), ''), 'Unknown Device'),
                        'Shared/Other',
                        COALESCE(NULLIF(TRIM(a.MomentsAlbumName), ''), '')
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    WHERE substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 10) >= ?
                      AND substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 10) <= ?
                      AND COALESCE(a.removed_from_source, 0) = 0
                    ORDER BY COALESCE(v.date_created_utc, a.date_created_utc, '') ASC
                    """,
                    (win_start_s, win_end.strftime("%Y-%m-%d")),
                ).fetchall()

            seen_aids: set[str] = set()
            deduped_rows = []
            for r in raw_rows:
                aid = r[0]
                if not aid or aid in seen_aids:
                    continue
                seen_aids.add(aid)
                deduped_rows.append(r)

            all_tf_aids = [r[0] for r in deduped_rows]
            try:
                per_asset_tags = _media_mod._load_per_asset_tags_map(cur, all_tf_aids[:450])
            except sqlite3.OperationalError:
                per_asset_tags = {}

            photos_meta = _media_mod._load_photos_moment_metadata(all_tf_aids[:450])

            devices_map: dict[str, dict] = {}
            moments_counter: dict[str, int] = {}
            loc_hints: list[str] = []
            seen_loc_lc: set[str] = set()
            ppl_hints: list[str] = []
            seen_ppl_lc: set[str] = set()
            fam_hints: list[str] = []
            seen_fam_lc: set[str] = set()
            act_hints: list[str] = []
            seen_act_lc: set[str] = set()

            for pm in photos_meta.get("moments") or []:
                raw_lbl = (pm.get("label") or "").strip()
                if not raw_lbl:
                    continue
                primary_part = raw_lbl.split(" - ")[0].strip()
                for cand_l in (primary_part, raw_lbl):
                    if cand_l and cand_l.lower() not in seen_loc_lc and not re.match(r"^\d{4}", cand_l):
                        seen_loc_lc.add(cand_l.lower())
                        loc_hints.append(cand_l)

            for pp in photos_meta.get("people") or []:
                nm_p = (pp.get("name") or "").strip()
                if nm_p:
                    short_p = nm_p.split()[0]
                    if short_p and short_p.lower() not in seen_ppl_lc:
                        seen_ppl_lc.add(short_p.lower())
                        ppl_hints.append(short_p)

            assets_all_parsed: list[dict] = []
            m_clean_lc = m_clean.lower()

            for r in deduped_rows:
                aid, fn, sc, dt_s, zkind, dur, fbytes, cam_raw, owner_raw, ass_m = r
                cam = (cam_raw or "Unknown Device").strip()
                owner = (owner_raw or "Shared/Other").strip()
                dev_key = f"{owner}::{cam}"
                dev_label = f"{owner} · {cam}" if owner and owner != "Shared/Other" else cam
                sc_f = float(sc or 0.0)
                is_qual = sc_f > hist_min
                ass_clean = (ass_m or "").strip()
                is_excl = aid in excluded_aids or ass_clean.lower() in ("ignore", "skippublishing", "topscore excluded", "highrated assets")
                in_src = (aid in src_id_set) or (bool(m_clean_lc) and ass_clean.lower() == m_clean_lc)

                if owner and owner not in ("Shared/Other", "Unknown") and owner.lower() not in seen_fam_lc:
                    seen_fam_lc.add(owner.lower())
                    fam_hints.append(owner)

                if ass_clean and not is_excl and ass_clean.lower() != m_clean_lc:
                    moments_counter[ass_clean] = moments_counter.get(ass_clean, 0) + 1

                a_tags = per_asset_tags.get(aid, [])
                for t in a_tags:
                    tv = (t.get("tag_value") or "").strip()
                    cat = (t.get("category") or "").strip().lower()
                    if not tv:
                        continue
                    if cat == "location" and tv.lower() not in seen_loc_lc:
                        seen_loc_lc.add(tv.lower())
                        loc_hints.append(tv)
                    elif cat == "activity" and tv.lower() not in seen_act_lc:
                        seen_act_lc.add(tv.lower())
                        act_hints.append(tv)
                    elif cat == "people" and tv.lower() not in seen_ppl_lc:
                        seen_ppl_lc.add(tv.lower())
                        ppl_hints.append(tv)
                    elif cat == "family_member" and tv.lower() not in seen_fam_lc:
                        seen_fam_lc.add(tv.lower())
                        fam_hints.append(tv)

                d_entry = devices_map.setdefault(
                    dev_key,
                    {
                        "device_key": dev_key,
                        "label": dev_label,
                        "owner_name": owner,
                        "camera_model": cam,
                        "total_count": 0,
                        "qualified_count": 0,
                        "other_count": 0,
                        "_moments": set(),
                    },
                )
                d_entry["total_count"] += 1
                if is_qual:
                    d_entry["qualified_count"] += 1
                if not in_src and not is_excl:
                    d_entry["other_count"] += 1
                if ass_clean and not is_excl:
                    d_entry["_moments"].add(ass_clean)

                ext = os.path.splitext(fn or "")[1].lower()
                m_type = "video" if (int(zkind or 0) == 1 or ext in _media_mod.VIDEO_EXTENSIONS) else "photo"
                assets_all_parsed.append(
                    {
                        "asset_id": aid,
                        "original_filename": fn or "",
                        "score_normalized": round(sc_f, 4),
                        "qualified": is_qual,
                        "date_created_utc": (dt_s or "")[:19],
                        "media_type": m_type,
                        "duration": float(dur or 0.0),
                        "file_size_bytes": int(fbytes or 0),
                        "camera_model": cam,
                        "owner_name": owner,
                        "device_key": dev_key,
                        "assigned_moment": "" if is_excl else ass_clean,
                        "in_source": in_src,
                        "is_excluded": is_excl,
                        "asset_tags": a_tags,
                    }
                )

            devices_out = [
                {
                    "device_key": dv["device_key"],
                    "label": dv["label"],
                    "owner_name": dv["owner_name"],
                    "camera_model": dv["camera_model"],
                    "total_count": dv["total_count"],
                    "qualified_count": dv["qualified_count"],
                    "other_count": dv["other_count"],
                    "moments_seen": sorted(dv["_moments"]),
                }
                for dv in sorted(
                    devices_map.values(),
                    key=lambda x: (-x["other_count"], -x["qualified_count"], -x["total_count"], x["label"].lower()),
                )
            ]

            # Prioritize non-excluded, qualified/higher-scored assets if total exceeds safe_limit
            if len(assets_all_parsed) > safe_limit:
                assets_sorted = sorted(
                    assets_all_parsed,
                    key=lambda x: (1 if x["is_excluded"] else 0, 0 if x["qualified"] else 1, -x["score_normalized"]),
                )[:safe_limit]
                assets_sorted.sort(key=lambda x: x["date_created_utc"])
            else:
                assets_sorted = assets_all_parsed

            moments_hint_list = [
                {"moment_name": mn, "count": cnt}
                for mn, cnt in sorted(moments_counter.items(), key=lambda kv: (-kv[1], kv[0].lower()))[:10]
            ]

            return {
                "ok": True,
                "window_label": win_label,
                "window_days": safe_days,
                "total_assets": len(deduped_rows),
                "devices": devices_out,
                "naming_hints": {
                    "locations": loc_hints[:8],
                    "people": ppl_hints[:8],
                    "family_owners": fam_hints[:8],
                    "activities": act_hints[:6],
                    "moments": moments_hint_list,
                },
                "assets": assets_sorted,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/memories/moment-assets")
def get_moment_assets_preview(moment_name: str):
    """Return full tagging context, asset thumbnails, and suggestions for any existing Moment pill."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=15)
        try:
            cur = conn.cursor()
            core = _media_mod._load_moment_detail_core(cur, m_name, limit_assets=100)
            conn.commit()
            return {
                "ok": True,
                "moment_name": m_name,
                "historical_min": round(core["historical_min"], 4),
                "assets": core["assets_out"],
                "albums_present": core["albums_present"],
                "name_suggestion": core["name_suggestion"],
                "saved_tags": core["saved_tags"],
                "last_tag_session": core["last_tag_session"],
                "tag_db_counts": core["tag_db_counts"],
                "tag_catalog_by_category": core["tag_catalog_by_category"],
                "metadata_summary": core["metadata_summary"],
                "metadata_struct": core["metadata_struct"],
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}
