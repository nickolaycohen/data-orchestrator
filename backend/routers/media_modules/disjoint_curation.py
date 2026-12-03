"""Disjoint Moment Consolidation, Timeframe Devices, Tag Lookup & Manual Curation endpoints."""

import contextlib
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional

from fastapi import APIRouter

router = APIRouter()

from backend.routers import media as _media_mod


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
            win_end_s = win_end.strftime("%Y-%m-%d") + "T23:59:59Z"
            win_end_space = win_end.strftime("%Y-%m-%d") + " 23:59:59"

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


@router.post("/memories/resolve-disjoint")
def resolve_disjoint_moment(req: _media_mod.ResolveDisjointRequest):
    """Resolve a disjoint (<2 qualified assets) Moment via Merge, SkipPublishing, or Ignore."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    src_moment = (req.source_moment or "").strip()
    action = (req.action or "").strip().lower()
    if not src_moment:
        return {"ok": False, "error": "source_moment is required"}
    if action not in ("merge", "skip_publishing", "ignore"):
        return {"ok": False, "error": f"Unsupported action: {action}"}

    top_folder = "Media Organizer on LaCie"
    target_moment = (req.target_moment or "").strip()
    target_parent = (req.target_parent_folder or "Moments").strip() or "Moments"

    if action == "merge":
        if not target_moment:
            return {"ok": False, "error": "Target Moment name is required to merge"}
        if "/" in target_moment or "/" in target_parent:
            return {"ok": False, "error": "Moment and folder names cannot contain '/'"}
        if target_parent.lower() in ("curated", "tobecurated"):
            return {
                "ok": False,
                "error": (
                    f"Moment Tagging & Consolidation (Steps 1–2) must target 'Moments' (not '{target_parent}'). "
                    "Complete Moment Tagging first, then run Manual Curation."
                ),
            }

    clean_ids: list[str] = []
    seen: set[str] = set()
    for raw_aid in req.asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean_ids.append(s)

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            if not clean_ids:
                cur.execute(
                    """
                    SELECT asset_id FROM assets
                    WHERE TRIM(COALESCE(MomentsAlbumName, '')) = TRIM(?)
                    """,
                    (src_moment,),
                )
                clean_ids = [r[0] for r in cur.fetchall() if r[0]]
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}

    if action == "ignore":
        if not clean_ids:
            return {"ok": False, "error": f"No assets found in '{src_moment}' to ignore"}
        try:
            conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
            conn.execute("PRAGMA busy_timeout = 30000")
            try:
                cur = conn.cursor()
                db_updated = _media_mod._mark_assets_ignored_in_db(cur, clean_ids)
                if req.delete_source_albums:
                    _media_mod._delete_source_albums_from_db(cur, src_moment)
                conn.commit()
            finally:
                conn.close()
        except Exception as e:
            return {"ok": False, "error": str(e)}

        return {
            "ok": True,
            "library_target": "organizer",
            "action": "ignore",
            "source_moment": src_moment,
            "photos_added": 0,
            "db_updated": db_updated,
        }

    if action == "skip_publishing":
        if not clean_ids:
            return {"ok": False, "error": f"No assets found in '{src_moment}' to move to SkipPublishing"}
        try:
            conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
            conn.execute("PRAGMA busy_timeout = 30000")
            try:
                cur = conn.cursor()
                _media_mod._upsert_organizer_album_in_db(cur, "Moments", "SkipPublishing", clean_ids)
                pub_rec_sub = _media_mod.PUBLISHING_RECOMMENDATION_DIR / src_moment
                if pub_rec_sub.exists() and pub_rec_sub.is_dir():
                    try:
                        shutil.rmtree(pub_rec_sub)
                    except Exception:
                        pass
                conn.commit()
            finally:
                conn.close()
        except Exception as e:
            return {"ok": False, "error": f"Failed updating DB for SkipPublishing: {e}"}

        return {
            "ok": True,
            "library_target": "organizer",
            "action": "skip_publishing",
            "source_moment": src_moment,
            "photos_added": 0,
            "asset_count": len(clean_ids),
            "db_updated": len(clean_ids),
        }

    # action == "merge"
    add_moments: list[str] = []
    seen_moments_lc = {src_moment.lower()}
    for rm in req.additional_moments or []:
        sm = (rm or "").strip()
        if sm and sm.lower() not in seen_moments_lc:
            seen_moments_lc.add(sm.lower())
            add_moments.append(sm)

    combined_src_moments = list(add_moments) if req.is_unassigned_cluster else [src_moment, *add_moments]
    combined_asset_ids = list(clean_ids)
    seen_all_ids = set(combined_asset_ids)
    for raw_aid in req.additional_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_all_ids:
            seen_all_ids.add(s)
            combined_asset_ids.append(s)

    if add_moments and not req.additional_asset_ids:
        try:
            conn_a = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
            try:
                cur_a = conn_a.cursor()
                for am in add_moments:
                    rows_a = cur_a.execute(
                        """
                        SELECT DISTINCT a.asset_id
                        FROM assets a
                        LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                        WHERE TRIM(LOWER(COALESCE(a.MomentsAlbumName, ''))) = TRIM(LOWER(?))
                          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                          AND COALESCE(a.removed_from_source, 0) = 0
                        """,
                        (am,),
                    ).fetchall()
                    for (aid,) in rows_a:
                        if aid and aid not in seen_all_ids:
                            seen_all_ids.add(aid)
                            combined_asset_ids.append(aid)
            finally:
                conn_a.close()
        except Exception as e:
            return {"ok": False, "error": f"Failed resolving combined Moment assets: {e}"}

    # Optional unselected handling (e.g. when M200 Moment is consolidated into a new Moments folder)
    unselected_action_m = (req.unselected_action or "none").strip().lower()
    unselected_ids_m: list[str] = []
    seen_unsel_m = set(seen_all_ids)
    for raw_u in req.unselected_asset_ids or []:
        su = (raw_u or "").strip()
        if su and su not in seen_unsel_m:
            seen_unsel_m.add(su)
            unselected_ids_m.append(su)

    unselected_count_done = 0
    unselected_error = None
    target_action = "existing"
    photos_added = 0
    albums_deleted = 0
    newly_imported = 0

    # Import / place selected assets into Media Organizer.photoslibrary AND update DB + tags under shared Planner lock
    tag_session_id = None
    tags_applied_count = 0
    try:
        with _media_mod._planner_db_lock(f"Consolidate Moment: {target_parent}/{target_moment}"), contextlib.closing(_media_mod._open_rw_media_db(60.0)) as conn:
            cur = conn.cursor()
            _media_mod._ensure_moment_tag_tables(cur)
            _media_mod._ensure_organizer_library_tables(cur)
            _media_mod._commit_with_retry(conn)

            if not combined_asset_ids:
                where_m, params_m = _media_mod._moment_membership_where_sql(src_moment)
                combined_asset_ids = [
                    r[0]
                    for r in cur.execute(
                        f"SELECT DISTINCT a.asset_id FROM assets a WHERE {where_m} AND COALESCE(a.removed_from_source, 0) = 0",
                        params_m,
                    ).fetchall()
                    if r[0]
                ]

            # Include target_moment alongside source moments so AppleScript clears any prior Curated / ToBeCurated / Highrated
            # organizer albums on retagging while preserving targetAlbum (Moments/<target_moment>) via id inequality check!
            del_org_albums: list[str] = []
            if req.delete_source_albums:
                seen_del_lc: set[str] = set()
                for cand_del in [target_moment, *combined_src_moments]:
                    cd_s = (cand_del or "").strip()
                    if cd_s and cd_s.lower() not in seen_del_lc:
                        seen_del_lc.add(cd_s.lower())
                        del_org_albums.append(cd_s)
            pre_merge_unselected_ids = (
                _collect_unselected_event_asset_ids(
                    cur,
                    combined_asset_ids,
                    unselected_ids_m,
                    combined_src_moments,
                )
                if target_parent.lower() == "curated"
                else list(unselected_ids_m)
            )
            should_replace_org_album = False
            if unselected_ids_m and target_parent.lower() == "moments":
                for u_batch in _media_mod._iter_id_chunks(unselected_ids_m, 800):
                    ph_chk_u = ",".join("?" for _ in u_batch)
                    if cur.execute(
                        f"""
                        SELECT 1
                        FROM media_organizer_album_assets moaa
                        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                        WHERE moa.is_folder = 0
                          AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
                          AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
                          AND moaa.asset_id IN ({ph_chk_u})
                        LIMIT 1
                        """,
                        [target_moment, *u_batch],
                    ).fetchone():
                        should_replace_org_album = True
                        break
            sync_res = _media_mod._sync_assets_to_organizer_library(
                cur,
                target_parent,
                target_moment,
                combined_asset_ids,
                allow_existing=True,
                delete_organizer_albums=del_org_albums,
                **({"replace_existing": True} if should_replace_org_album else {}),
            )
            if not sync_res.get("ok"):
                return sync_res

            tgt_pk = int(sync_res["album_pk"])
            full_path = sync_res["full_path"]
            target_action = sync_res["action_state"]
            photos_added = int(sync_res.get("photos_added", 0))
            albums_deleted = int(sync_res.get("albums_deleted", 0))
            newly_imported = int(sync_res.get("newly_imported", 0))

            highrated_ids_m: list[str] = []
            highrated_error_m = None
            if target_parent.lower() == "curated" and combined_asset_ids and pre_merge_unselected_ids:
                hr_m = _sync_highrated_unselected_event_assets(
                    cur,
                    combined_asset_ids,
                    pre_merge_unselected_ids,
                    target_moment=target_moment,
                )
                highrated_ids_m = hr_m["highrated_ids"]
                highrated_error_m = hr_m["error"]
                if highrated_ids_m:
                    hr_set_m = set(highrated_ids_m)
                    unselected_ids_m = [u for u in unselected_ids_m if u not in hr_set_m]

            if unselected_ids_m and unselected_action_m == "ignore":
                unselected_count_done = _media_mod._mark_assets_ignored_in_db(cur, unselected_ids_m)
            elif unselected_ids_m and unselected_action_m == "skip_publishing":
                _media_mod._upsert_organizer_album_in_db(cur, "Moments", "SkipPublishing", unselected_ids_m)
                unselected_count_done = len(unselected_ids_m)

            if target_parent.lower() in ("moments", "memories", "curated", "tobecurated", "generic moments"):
                m_exists = cur.execute(
                    "SELECT 1 FROM moments WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (target_moment,),
                ).fetchone()
                if not m_exists:
                    cur.execute(
                        "INSERT INTO moments (album_pk, album_name, parent_folder_pk, parent_folder_name) VALUES (?, ?, NULL, ?)",
                        (tgt_pk, target_moment, target_parent),
                    )

            _media_mod._update_photos_upload_progress(
                phase="updating_db",
                processed_count=0,
                phase_total=max(1, len(combined_asset_ids)),
                message=f"Saving Moment metadata & tags in media_organizer.db for '{target_moment}' ({len(combined_asset_ids)} asset(s))...",
            )
            # Collect only selected/combined asset IDs into target album; chunked for 3,900+ asset Moments
            for id_batch in _media_mod._iter_id_chunks(combined_asset_ids, 800):
                ph = ",".join("?" for _ in id_batch)
                _media_mod._execute_with_retry(
                    cur,
                    f"UPDATE assets SET MomentsAlbumName = ?, updated_at_utc = datetime('now') WHERE asset_id IN ({ph})",
                    [target_moment, *id_batch],
                )
            _media_mod._bulk_insert_album_asset_rows_if_missing(cur, tgt_pk, combined_asset_ids)
            _media_mod._execute_with_retry(
                cur,
                "UPDATE media_organizer_albums SET asset_count = (SELECT COUNT(*) FROM media_organizer_album_assets WHERE album_pk = ?), synced_at_utc = datetime('now') WHERE album_pk = ?",
                (tgt_pk, tgt_pk),
            )
            _media_mod._commit_with_retry(conn)

            explicit_selection_sent = bool((req.asset_ids or []) or (req.additional_asset_ids or []))
            if req.delete_source_albums:
                for sm in combined_src_moments:
                    if sm.lower() == target_moment.lower():
                        # Remove any duplicate album copies for same name in other organizer folders (e.g. ToBeCurated/Curated)
                        extra_pks = [
                            int(r[0])
                            for r in cur.execute(
                                """
                                SELECT album_pk FROM media_organizer_albums
                                WHERE is_folder = 0
                                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                                  AND album_pk != ?
                                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                                  AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'curated', 'published', 'tobecurated', 'generic moments')
                                """,
                                (tgt_pk, sm),
                            ).fetchall()
                        ]
                        if extra_pks:
                            ph_e = ",".join("?" for _ in extra_pks)
                            _media_mod._execute_with_retry(cur, f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_e})", extra_pks)
                            _media_mod._execute_with_retry(cur, f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph_e})", extra_pks)
                        continue

                    if explicit_selection_sent:
                        # Any assets not selected (e.g. skipped duplicate copies like .MOV paired with .HEIC) are detached from deleted source rather than added to target
                        _media_mod._execute_with_retry(
                            cur,
                            "UPDATE assets SET MomentsAlbumName = NULL, updated_at_utc = datetime('now') WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))",
                            (sm,),
                        )
                    else:
                        _media_mod._execute_with_retry(
                            cur,
                            "UPDATE assets SET MomentsAlbumName = ?, updated_at_utc = datetime('now') WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))",
                            (target_moment, sm),
                        )
                    _media_mod._execute_with_retry(
                        cur,
                        """
                        UPDATE OR IGNORE moment_tags
                        SET moment_name = ?, updated_at_utc = datetime('now')
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                        """,
                        (target_moment, sm),
                    )
                    _media_mod._execute_with_retry(cur, "DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (sm,))
                    try:
                        _media_mod._execute_with_retry(
                            cur,
                            "UPDATE publications SET moment_name = ? WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                            (target_moment, sm),
                        )
                    except sqlite3.OperationalError:
                        pass
                    _media_mod._delete_source_albums_from_db(cur, sm)
                _media_mod._commit_with_retry(conn)

            _ensure_deduped_moment_groups_table(cur)
            _media_mod._execute_with_retry(
                cur,
                "DELETE FROM deduped_moment_groups WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                (target_moment,),
            )

            if req.is_unassigned_cluster and src_moment.lower() != target_moment.lower():
                _media_mod._execute_with_retry(
                    cur,
                    """
                    UPDATE OR IGNORE moment_tags
                    SET moment_name = ?, updated_at_utc = datetime('now')
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (target_moment, src_moment),
                )
                _media_mod._execute_with_retry(cur, "DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (src_moment,))

            if unselected_ids_m:
                for u_batch in _media_mod._iter_id_chunks(unselected_ids_m, 800):
                    ph_um = ",".join("?" for _ in u_batch)
                    _media_mod._execute_with_retry(
                        cur,
                        f"UPDATE assets SET MomentsAlbumName = NULL, curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph_um})",
                        u_batch,
                    )
                    _media_mod._execute_with_retry(
                        cur,
                        f"DELETE FROM media_organizer_album_assets WHERE album_pk = ? AND asset_id IN ({ph_um})",
                        [tgt_pk, *u_batch],
                    )
                    _media_mod._execute_with_retry(
                        cur,
                        f"DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) AND asset_id IN ({ph_um})",
                        [target_moment, *u_batch],
                    )
                _media_mod._execute_with_retry(
                    cur,
                    "UPDATE media_organizer_albums SET asset_count = (SELECT COUNT(*) FROM media_organizer_album_assets WHERE album_pk = ?), synced_at_utc = datetime('now') WHERE album_pk = ?",
                    (tgt_pk, tgt_pk),
                )
                if unselected_action_m == "skip_publishing":
                    _upsert_album_and_assets_in_db(cur, "Moments", "SkipPublishing", unselected_ids_m)
                _media_mod._commit_with_retry(conn)

            # Tagging / Retagging / Merging into Moments ALWAYS resets pipeline state for these assets & Moment back to M100!
            pipeline_reset_info = _media_mod._reset_moment_pipeline_to_m100(
                cur,
                combined_src_moments,
                target_moment,
                event_asset_ids=combined_asset_ids,
                keep_album_pk=tgt_pk,
            )
            _media_mod._commit_with_retry(conn)
            if req.has_subevents is not None:
                _media_mod._set_moment_has_subevents(
                    cur,
                    target_moment,
                    bool(req.has_subevents),
                    event_total_assets=len(combined_asset_ids),
                )
                _media_mod._commit_with_retry(conn)

            # Apply per-Moment distinct tags and/or shared apply_tags across consolidated assets
            clean_apply_tags = _media_mod._normalize_unique_moment_tags(req.apply_tags)
            clean_groups: list[tuple[list[str], list[dict]]] = []
            union_tags: list[dict] = list(clean_apply_tags)
            seen_union_vals = {t["tag_value"].lower() for t in union_tags}
            for grp in req.moment_tag_groups or []:
                g_tags = _media_mod._normalize_unique_moment_tags(grp.tags)
                g_aids = [s.strip() for s in (grp.asset_ids or []) if s and s.strip()]
                if g_tags and g_aids:
                    clean_groups.append((g_aids, g_tags))
                    for t in g_tags:
                        tv_lc = t["tag_value"].lower()
                        if tv_lc not in seen_union_vals:
                            seen_union_vals.add(tv_lc)
                            union_tags.append(t)

            if clean_apply_tags or clean_groups:
                _media_mod._execute_with_retry(
                    cur,
                    """
                    INSERT INTO moment_tag_sessions
                        (moment_name, apply_to_folder_name, composed_name, selected_tags_json, asset_count, notes)
                    VALUES (?, 1, ?, ?, ?, ?)
                    """,
                    (
                        target_moment,
                        target_moment,
                        json.dumps(union_tags),
                        len(combined_asset_ids),
                        f"Consolidated from: {', '.join(combined_src_moments)}",
                    ),
                )
                tag_session_id = int(cur.lastrowid)

                def _upsert_tag_rows(aid_list: list[str], tag_list: list[dict]) -> None:
                    rows_bulk = [
                        (
                            target_moment,
                            aid,
                            t["category"],
                            t["tag_value"],
                            1 if t["include_in_name"] else 0,
                            tag_session_id,
                        )
                        for aid in aid_list
                        for t in tag_list
                    ]
                    if rows_bulk:
                        for chunk_r in _media_mod._iter_id_chunks(rows_bulk, 500):
                            _media_mod._executemany_with_retry(
                                cur,
                                """
                                INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                                VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                                ON CONFLICT(LOWER(moment_name), asset_id, LOWER(tag_value))
                                DO UPDATE SET category = excluded.category, include_in_name = excluded.include_in_name, session_id = excluded.session_id, updated_at_utc = datetime('now')
                                """,
                                chunk_r,
                            )

                if union_tags:
                    _upsert_tag_rows([""], union_tags)
                for g_aids, g_tags in clean_groups:
                    _upsert_tag_rows(g_aids, g_tags)
                if clean_apply_tags and combined_asset_ids:
                    _upsert_tag_rows(combined_asset_ids, clean_apply_tags)
                _media_mod._commit_with_retry(conn)

                tags_by_aid_map: dict[str, list[dict]] = {}
                for id_batch in _media_mod._iter_id_chunks(combined_asset_ids, 800):
                    ph_t = ",".join("?" for _ in id_batch)
                    for r_aid, r_cat, r_val, r_inc in _media_mod._execute_with_retry(
                        cur,
                        f"""
                        SELECT asset_id, category, tag_value, include_in_name
                        FROM moment_tags
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) AND asset_id IN ({ph_t})
                        ORDER BY id ASC
                        """,
                        [target_moment, *id_batch],
                    ).fetchall():
                        tags_by_aid_map.setdefault(r_aid, []).append(
                            {"category": r_cat, "tag_value": r_val, "include_in_name": bool(r_inc)}
                        )

                # Bulk update tags_metadata_json grouped by payload for maximum SQLite efficiency
                payload_to_aids: dict[str, list[str]] = {}
                for aid in combined_asset_ids:
                    cur_aid_tags = tags_by_aid_map.get(aid)
                    if cur_aid_tags:
                        p_struct = _media_mod._build_tag_metadata_struct(cur_aid_tags, session_id=tag_session_id, moment_name=target_moment)
                        p_str = json.dumps(p_struct)
                        payload_to_aids.setdefault(p_str, []).append(aid)

                meta_done = 0
                for p_str, aids_group in payload_to_aids.items():
                    for chunk_a in _media_mod._iter_id_chunks(aids_group, 500):
                        ph_a = ",".join("?" for _ in chunk_a)
                        _media_mod._execute_with_retry(
                            cur,
                            f"""
                            UPDATE assets
                            SET tags_metadata_json = ?, updated_at_utc = datetime('now')
                            WHERE asset_id IN ({ph_a})
                            """,
                            [p_str, *chunk_a],
                        )
                        _media_mod._commit_with_retry(conn)
                        meta_done += len(chunk_a)
                        _media_mod._update_photos_upload_progress(
                            processed_count=meta_done,
                            phase_total=len(combined_asset_ids),
                            message=f"Saving asset metadata {meta_done} / {len(combined_asset_ids)} in media_organizer.db...",
                        )
                tags_applied_count = len(union_tags)

            moment_union_tags = _media_mod._sync_moment_folder_metadata_json(
                cur,
                target_moment,
                tag_session_id,
                asset_ids_hint=combined_asset_ids,
                extra_union_tags=union_tags,
            )

            _media_mod._commit_with_retry(conn)
            _media_mod._finish_photos_upload_progress(
                ok=True,
                message=f"Completed '{target_parent}/{target_moment}' ({len(combined_asset_ids)} asset(s)).",
            )
    except Exception as e:
        _media_mod._finish_photos_upload_progress(ok=False, message=str(e))
        return {"ok": False, "error": f"Failed updating DB after Photos merge: {e}"}

    return {
        "ok": True,
        "library_target": "organizer",
        "action": "merge",
        "source_moment": src_moment,
        "combined_moments": combined_src_moments,
        "target_moment": target_moment,
        "target_parent": target_parent,
        "target_action": target_action,
        "photos_added": photos_added,
        "newly_imported": newly_imported,
        "albums_deleted": albums_deleted,
        "db_updated": len(combined_asset_ids),
        "tag_session_id": tag_session_id,
        "tags_applied": tags_applied_count,
        "moment_tags_union": moment_union_tags,
        "moment_paradigm_confirmed": bool(moment_union_tags),
        "pipeline_reset": pipeline_reset_info,
        "unselected_count": unselected_count_done,
        "unselected_error": unselected_error,
        "highrated_copied_count": len(highrated_ids_m),
        "highrated_error": highrated_error_m,
        "has_subevents": bool(req.has_subevents) if req.has_subevents is not None else False,
    }


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compute approximate distance in kilometers between two GPS coordinates."""
    r_earth = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r_earth * math.asin(min(1.0, math.sqrt(a)))


def _load_zmoment_titles_map(zmoment_pks: set[int]) -> dict[int, str]:
    """Load ZMOMENT Z_PK -> 'Title - Subtitle' location labels from the unlocked Photos.sqlite replica."""
    clean_pks = sorted({int(pk) for pk in zmoment_pks if pk is not None})
    if not clean_pks:
        return {}
    replica_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
    ]
    replica_path = next((p for p in replica_candidates if p.exists()), None)
    if not replica_path:
        return {}
    out: dict[int, str] = {}
    try:
        rconn = sqlite3.connect(f"file:{replica_path}?mode=ro&immutable=1", uri=True, timeout=3)
        try:
            rcur = rconn.cursor()
            for idx in range(0, len(clean_pks), 400):
                chunk = clean_pks[idx : idx + 400]
                ph = ",".join("?" for _ in chunk)
                for zpk, ztitle, zsub in rcur.execute(
                    f"SELECT Z_PK, ZTITLE, ZSUBTITLE FROM ZMOMENT WHERE Z_PK IN ({ph})",
                    chunk,
                ).fetchall():
                    parts = [
                        p.replace("\xa0", " ").strip()
                        for p in (ztitle, zsub)
                        if p and p.replace("\xa0", " ").strip()
                    ]
                    if zpk is not None and parts:
                        out[int(zpk)] = " - ".join(parts)
        finally:
            rconn.close()
    except Exception:
        pass
    return out


def _valid_gps_coord(lat_val: Optional[float], lon_val: Optional[float]) -> Optional[tuple[float, float]]:
    if lat_val is None or lon_val is None:
        return None
    try:
        la = float(lat_val)
        lo = float(lon_val)
    except (TypeError, ValueError):
        return None
    if abs(la) > 90.0 or abs(lo) > 180.0 or (la == -180.0 and lo == -180.0) or (la == 0.0 and lo == 0.0):
        return None
    return (la, lo)


HIGHRATED_ORGANIZER_PARENT = "Highrated assets"


def _collect_unselected_event_asset_ids(
    cur: sqlite3.Cursor,
    selected_ids: list[str],
    explicit_unselected_ids: list[str],
    moment_names: Optional[list[str]] = None,
) -> list[str]:
    """Gather all non-trashed, non-excluded unselected asset IDs belonging to the event pool."""
    sel_set = {s.strip() for s in (selected_ids or []) if s and s.strip()}
    out: list[str] = []
    seen: set[str] = set()
    for raw_u in explicit_unselected_ids or []:
        u = (raw_u or "").strip()
        if u and u not in sel_set and u not in seen:
            seen.add(u)
            out.append(u)

    excluded_aids: set[str] = set()
    try:
        for (aid_ex,) in cur.execute(
            """
            SELECT DISTINCT moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE LOWER(moa.album_name) IN ('ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
            """
        ).fetchall():
            if aid_ex:
                excluded_aids.add(aid_ex)
    except sqlite3.OperationalError:
        pass

    for m_nm in moment_names or []:
        mc = (m_nm or "").strip()
        if not mc:
            continue
        try:
            where_m, params_m = _media_mod._moment_membership_where_sql(mc)
            try:
                rows_m = cur.execute(
                    f"""
                    SELECT DISTINCT a.asset_id
                    FROM assets a
                    LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                    WHERE {where_m}
                      AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                      AND COALESCE(a.removed_from_source, 0) = 0
                    """,
                    params_m,
                ).fetchall()
            except sqlite3.OperationalError:
                rows_m = cur.execute(
                    f"""
                    SELECT DISTINCT a.asset_id
                    FROM assets a
                    WHERE {where_m}
                      AND COALESCE(a.removed_from_source, 0) = 0
                    """,
                    params_m,
                ).fetchall()
            for (aid_m,) in rows_m:
                if aid_m and aid_m not in sel_set and aid_m not in seen and aid_m not in excluded_aids:
                    seen.add(aid_m)
                    out.append(aid_m)
        except sqlite3.OperationalError:
            pass
    return out


def _delete_organizer_album_in_photos(parent_folder: str, album_name: str) -> bool:
    """Best-effort deletion of an album inside Media Organizer.photoslibrary via AppleScript."""
    p_name = (parent_folder or "").strip()
    a_name = (album_name or "").strip()
    if not a_name:
        return False
    ascript = r'''
    on run argv
        set parentFolderName to item 1 of argv
        set targetAlbumName to item 2 of argv
        tell application "Photos"
            if parentFolderName is not "" then
                if exists folder parentFolderName then
                    set f to folder parentFolderName
                    if exists album targetAlbumName of f then
                        try
                            delete album id (id of (album targetAlbumName of f))
                        end try
                    end if
                end if
            else
                if exists album targetAlbumName then
                    try
                        delete album id (id of (album targetAlbumName))
                    end try
                end if
            end if
        end tell
    end run
    '''
    try:
        proc = subprocess.run(
            ["osascript", "-", p_name, a_name],
            input=ascript,
            capture_output=True,
            text=True,
            timeout=30,
        )
        return proc.returncode == 0
    except Exception:
        return False


def _sync_highrated_unselected_event_assets(
    cur: sqlite3.Cursor,
    selected_ids: list[str],
    candidate_unselected_ids: list[str],
    target_moment: Optional[str] = None,
) -> dict:
    """Copy unselected assets of a multi-asset event whose score > max(selected keeper scores)
    into Media Organizer.photoslibrary / Highrated assets / <target_moment> (keeping All-Media read-only).
    """
    sel_clean = [s.strip() for s in (selected_ids or []) if s and s.strip()]
    sel_set = set(sel_clean)
    unsel_clean = [u.strip() for u in (candidate_unselected_ids or []) if u and u.strip() and u.strip() not in sel_set]
    hr_album_name = (target_moment or "").strip() or "Highrated assets"

    if not sel_clean or not unsel_clean or (len(sel_clean) + len(unsel_clean)) < 2:
        return {
            "highrated_ids": [],
            "album_path": f"{HIGHRATED_ORGANIZER_PARENT}/{hr_album_name}",
            "max_keeper_score": 0.0,
            "photos_added": 0,
            "newly_imported": 0,
            "error": None,
        }

    lookup_ids = [*sel_clean, *unsel_clean]
    scores_by_aid: dict[str, float] = {}
    try:
        for idx in range(0, len(lookup_ids), 400):
            chunk = lookup_ids[idx : idx + 400]
            ph = ",".join("?" for _ in chunk)
            for aid_s, sc_val in cur.execute(
                f"SELECT asset_id, COALESCE(score_normalized, 0.0) FROM ranked_assets_view WHERE asset_id IN ({ph})",
                chunk,
            ).fetchall():
                if aid_s:
                    scores_by_aid[aid_s] = float(sc_val or 0.0)
    except sqlite3.OperationalError:
        pass

    max_keeper_score = max((scores_by_aid.get(aid, 0.0) for aid in sel_clean), default=0.0)
    highrated_ids = sorted(
        [aid for aid in unsel_clean if scores_by_aid.get(aid, 0.0) > max_keeper_score],
        key=lambda a: -scores_by_aid.get(a, 0.0),
    )
    if not highrated_ids:
        _delete_organizer_album_in_photos(HIGHRATED_ORGANIZER_PARENT, hr_album_name)
        return {
            "highrated_ids": [],
            "album_path": f"{HIGHRATED_ORGANIZER_PARENT}/{hr_album_name}",
            "max_keeper_score": max_keeper_score,
            "photos_added": 0,
            "newly_imported": 0,
            "error": None,
        }

    sync_hr = _media_mod._sync_assets_to_organizer_library(
        cur,
        HIGHRATED_ORGANIZER_PARENT,
        hr_album_name,
        highrated_ids,
        allow_existing=True,
        replace_existing=True,
    )
    if not sync_hr.get("ok"):
        return {
            "highrated_ids": [],
            "album_path": f"{HIGHRATED_ORGANIZER_PARENT}/{hr_album_name}",
            "max_keeper_score": max_keeper_score,
            "photos_added": 0,
            "newly_imported": 0,
            "error": sync_hr.get("error") or f"Failed copying assets to {HIGHRATED_ORGANIZER_PARENT}/{hr_album_name}",
        }

    ph_hr = ",".join("?" for _ in highrated_ids)
    cur.execute(
        f"UPDATE assets SET MomentsAlbumName = ?, curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph_hr})",
        [(target_moment or "").strip() or None, *highrated_ids],
    )
    return {
        "highrated_ids": highrated_ids,
        "album_path": f"{HIGHRATED_ORGANIZER_PARENT}/{hr_album_name}",
        "max_keeper_score": max_keeper_score,
        "photos_added": int(sync_hr.get("photos_added", 0)),
        "newly_imported": int(sync_hr.get("newly_imported", 0)),
        "error": None,
    }


def _upsert_album_and_assets_in_db(
    cur: sqlite3.Cursor,
    parent_folder: str,
    moment_name: str,
    asset_ids: list[str],
) -> int:
    """Ensure media_organizer_albums & album assets entries exist locally after AppleScript updates."""
    top_folder = "Media Organizer on LaCie"
    full_path = f"{top_folder}/{parent_folder}/{moment_name}"
    alb_row = cur.execute(
        """
        SELECT album_pk FROM media_organizer_albums
        WHERE is_folder = 0
          AND (
              LOWER(full_path) = LOWER(?)
              OR (LOWER(TRIM(album_name)) = LOWER(?) AND LOWER(TRIM(COALESCE(parent_folder_name, ''))) = LOWER(?))
          )
        LIMIT 1
        """,
        (full_path, moment_name, parent_folder),
    ).fetchone()
    if alb_row:
        alb_pk = int(alb_row[0])
    else:
        p_row = cur.execute(
            "SELECT album_pk FROM media_organizer_albums WHERE is_folder = 1 AND LOWER(TRIM(album_name)) = LOWER(?) LIMIT 1",
            (parent_folder,),
        ).fetchone()
        p_pk = int(p_row[0]) if p_row else None
        alb_pk = _media_mod._allocate_synthetic_album_pk(cur)
        cur.execute(
            """
            INSERT INTO media_organizer_albums
                (album_pk, album_name, parent_folder_pk, parent_folder_name, full_path, is_folder, depth, zkind, asset_count, synced_at_utc)
            VALUES (?, ?, ?, ?, ?, 0, 3, 2, 0, datetime('now'))
            """,
            (alb_pk, moment_name, p_pk, parent_folder, full_path),
        )
    _media_mod._bulk_insert_album_asset_rows_if_missing(cur, alb_pk, asset_ids)
    cur.execute(
        "UPDATE media_organizer_albums SET asset_count = (SELECT COUNT(*) FROM media_organizer_album_assets WHERE album_pk = ?), synced_at_utc = datetime('now') WHERE album_pk = ?",
        (alb_pk, alb_pk),
    )
    return alb_pk


@router.post("/memories/remove-moment-assets")
def remove_moment_assets_action(req: _media_mod.RemoveMomentAssetsRequest):
    """Remove wrongly included asset(s) from a Media Organizer Moment / Umbrella Event, rebuilding its Media Organizer album
    with the remaining assets and restoring evicted assets to their other active All-Media Moment (or Unassigned).
    """
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    remove_ids: list[str] = []
    seen_rem: set[str] = set()
    for raw_id in req.remove_asset_ids or []:
        s = (raw_id or "").strip()
        if s and s not in seen_rem:
            seen_rem.add(s)
            remove_ids.append(s)
    if not remove_ids:
        return {"ok": False, "error": "Select at least one asset to remove"}

    remove_set = set(remove_ids)
    try:
        with _media_mod._planner_db_lock(f"Remove Assets: {m_name}"), contextlib.closing(_media_mod._open_rw_media_db(60.0)) as conn:
            cur = conn.cursor()
            _media_mod._ensure_organizer_library_tables(cur)
            _media_mod._ensure_moment_tag_tables(cur)
            _media_mod._ensure_subevent_schema(cur)
            _media_mod._commit_with_retry(conn)

            org_alb_rows = cur.execute(
                """
                SELECT album_pk, COALESCE(parent_folder_name, 'Moments')
                FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                  AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'generic moments', 'tobecurated', 'curated')
                ORDER BY CASE LOWER(COALESCE(parent_folder_name, ''))
                    WHEN 'moments' THEN 1
                    WHEN 'curated' THEN 2
                    WHEN 'tobecurated' THEN 3
                    ELSE 4
                END ASC
                """,
                (m_name,),
            ).fetchall()

            current_ids: list[str] = []
            seen_cur: set[str] = set()
            primary_parent = "Moments"
            if org_alb_rows:
                primary_parent = str(org_alb_rows[0][1] or "Moments").strip() or "Moments"
                pks = [int(r[0]) for r in org_alb_rows]
                ph_pks = ",".join("?" for _ in pks)
                for (aid_row,) in cur.execute(
                    f"SELECT asset_id FROM media_organizer_album_assets WHERE album_pk IN ({ph_pks})",
                    pks,
                ).fetchall():
                    if aid_row and aid_row not in seen_cur:
                        seen_cur.add(aid_row)
                        current_ids.append(str(aid_row))
            else:
                for (aid_row,) in cur.execute(
                    "SELECT asset_id FROM assets WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?)) AND COALESCE(removed_from_source, 0) = 0",
                    (m_name,),
                ).fetchall():
                    if aid_row and aid_row not in seen_cur:
                        seen_cur.add(aid_row)
                        current_ids.append(str(aid_row))

            actually_removed = [aid for aid in current_ids if aid in remove_set]
            if not actually_removed:
                actually_removed = list(remove_ids)
            remaining_ids = [aid for aid in current_ids if aid not in remove_set]
            if current_ids and not remaining_ids:
                return {
                    "ok": False,
                    "error": f"Cannot remove all {len(current_ids)} asset(s) from '{m_name}'. Leave at least 1 asset in the Moment.",
                }

            photos_warning: Optional[str] = None
            if org_alb_rows and remaining_ids:
                sync_res = _media_mod._sync_assets_to_organizer_library(
                    cur,
                    primary_parent,
                    m_name,
                    remaining_ids,
                    allow_existing=True,
                    replace_existing=True,
                )
                if not sync_res.get("ok"):
                    photos_warning = sync_res.get("error")
                    _media_mod._upsert_organizer_album_in_db(
                        cur,
                        primary_parent,
                        m_name,
                        remaining_ids,
                        replace_members=True,
                    )

            child_sub_names = [
                str(r[0]).strip()
                for r in cur.execute(
                    "SELECT moment_name FROM curated_moments WHERE TRIM(LOWER(COALESCE(parent_moment_name, ''))) = TRIM(LOWER(?))",
                    (m_name,),
                ).fetchall()
                if r[0]
            ]
            target_names_lc = [m_name.lower(), *(s.lower() for s in child_sub_names)]
            ph_nms = ",".join("?" for _ in target_names_lc)
            affected_org_pks = [
                int(r[0])
                for r in cur.execute(
                    f"""
                    SELECT album_pk FROM media_organizer_albums
                    WHERE is_folder = 0
                      AND COALESCE(library_scope, 'all_media') = 'organizer'
                      AND TRIM(LOWER(album_name)) IN ({ph_nms})
                    """,
                    target_names_lc,
                ).fetchall()
            ]
            if affected_org_pks:
                ph_apks = ",".join("?" for _ in affected_org_pks)
                for r_batch in _media_mod._iter_id_chunks(remove_ids, 800):
                    ph_rem = ",".join("?" for _ in r_batch)
                    cur.execute(
                        f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_apks}) AND asset_id IN ({ph_rem})",
                        [*affected_org_pks, *r_batch],
                    )
                for apk in affected_org_pks:
                    cur.execute(
                        "UPDATE media_organizer_albums SET asset_count = (SELECT COUNT(*) FROM media_organizer_album_assets WHERE album_pk = ?), synced_at_utc = datetime('now') WHERE album_pk = ?",
                        (apk, apk),
                    )

            for r_batch in _media_mod._iter_id_chunks(remove_ids, 800):
                ph_rem = ",".join("?" for _ in r_batch)
                cur.execute(
                    f"DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) IN ({ph_nms}) AND asset_id IN ({ph_rem})",
                    [*target_names_lc, *r_batch],
                )

            restored_moments: dict[str, int] = {}
            unassigned_cnt = 0
            for aid in remove_ids:
                alt_row = cur.execute(
                    f"""
                    SELECT moa.album_name
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    LEFT JOIN curated_moments cm ON TRIM(LOWER(cm.moment_name)) = TRIM(LOWER(moa.album_name))
                    WHERE moaa.asset_id = ?
                      AND moa.is_folder = 0
                      AND COALESCE(moa.library_scope, 'all_media') != 'organizer'
                      AND LOWER(COALESCE(moa.parent_folder_name, '')) IN ('moments', 'generic moments')
                      AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN ('', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
                      AND TRIM(LOWER(moa.album_name)) NOT IN ({ph_nms})
                      AND LOWER(COALESCE(cm.memory_stage, '')) != 'deleted'
                    ORDER BY moa.album_pk DESC
                    LIMIT 1
                    """,
                    [aid, *target_names_lc],
                ).fetchone()
                restored_name = str(alt_row[0]).strip() if (alt_row and alt_row[0]) else None
                if restored_name:
                    restored_moments[restored_name] = restored_moments.get(restored_name, 0) + 1
                else:
                    unassigned_cnt += 1
                try:
                    cur.execute(
                        """
                        UPDATE assets
                        SET MomentsAlbumName = ?,
                            curated_album = CASE WHEN TRIM(LOWER(COALESCE(curated_album, ''))) IN ({ph_nms}) THEN NULL ELSE curated_album END,
                            tags_metadata_json = NULL,
                            updated_at_utc = datetime('now')
                        WHERE asset_id = ?
                        """.format(ph_nms=ph_nms),
                        [restored_name, *target_names_lc, aid],
                    )
                except sqlite3.OperationalError:
                    cur.execute(
                        "UPDATE assets SET MomentsAlbumName = ? WHERE asset_id = ?",
                        (restored_name, aid),
                    )

            cur.execute(
                """
                UPDATE curated_moments
                SET event_total_assets = ?,
                    last_pipeline_sync = datetime('now')
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                """,
                (len(remaining_ids), m_name),
            )
            for sub_nm in child_sub_names:
                sub_cnt_row = cur.execute(
                    """
                    SELECT COUNT(DISTINCT moaa.asset_id)
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE moa.is_folder = 0
                      AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
                    """,
                    (sub_nm,),
                ).fetchone()
                if sub_cnt_row and sub_cnt_row[0] is not None:
                    cur.execute(
                        "UPDATE curated_moments SET event_total_assets = ? WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                        (int(sub_cnt_row[0]), sub_nm),
                    )

            _media_mod._sync_moment_folder_metadata_json(cur, m_name, None, asset_ids_hint=remaining_ids)
            _media_mod._commit_with_retry(conn)
            _media_mod._finish_photos_upload_progress(ok=True, message=f"Removed {len(actually_removed)} asset(s) from '{m_name}'.")
            return {
                "ok": True,
                "moment_name": m_name,
                "removed_count": len(actually_removed),
                "remaining_count": len(remaining_ids),
                "restored_moments": restored_moments,
                "unassigned_count": unassigned_cnt,
                "photos_warning": photos_warning,
            }
    except Exception as e:
        _media_mod._finish_photos_upload_progress(ok=False, message=str(e))
        return {"ok": False, "error": str(e)}


@router.post("/memories/curate-moment")
def curate_moment_action(req: _media_mod.CurateMomentRequest):
    """Manually curate any Moment or Unassigned Grouping into Media Organizer.photoslibrary / Curated / <target_moment>
    (and optionally export to LaCie -> M400 Ready to Publish), keeping All-Media 100% read-only.
    """
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    src_moment = (req.source_moment or "").strip()
    target_moment = (req.target_moment or "").strip()
    unselected_action = (req.unselected_action or "none").strip().lower()
    if not src_moment or not target_moment:
        return {"ok": False, "error": "Both source_moment and target_moment are required"}
    if "/" in target_moment:
        return {"ok": False, "error": "Target Moment name cannot contain '/'"}
    if unselected_action not in ("ignore", "skip_publishing", "none"):
        return {"ok": False, "error": f"Unsupported unselected_action: {unselected_action}"}
    if req.is_unassigned_cluster:
        return {
            "ok": False,
            "error": (
                "Manual Curation is locked for untagged / unassigned groupings. "
                "Complete Moment Tagging (Step 1: Tagging & Moment Creation · Step 2: Event Merge) first."
            ),
        }
    is_renamed = target_moment.lower() != src_moment.lower()

    primary_selected_ids: list[str] = []
    seen_sel: set[str] = set()
    for raw_aid in req.selected_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_sel:
            seen_sel.add(s)
            primary_selected_ids.append(s)

    extra_moments: list[str] = []
    seen_m_lc = {src_moment.lower()}
    for rm in req.additional_moments or []:
        sm = (rm or "").strip()
        if sm and sm.lower() not in seen_m_lc:
            seen_m_lc.add(sm.lower())
            extra_moments.append(sm)

    extra_asset_ids: list[str] = []
    for raw_aid in req.additional_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_sel:
            seen_sel.add(s)
            extra_asset_ids.append(s)

    selected_ids = [*primary_selected_ids, *extra_asset_ids]
    if not selected_ids:
        return {"ok": False, "error": "Select at least 1 keeper asset to approve into Curated"}

    unselected_ids: list[str] = []
    seen_unsel = set(seen_sel)
    for raw_aid in req.unselected_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_unsel:
            seen_unsel.add(s)
            unselected_ids.append(s)

    unselected_count_done = 0
    unselected_error = None
    target_action = "created"
    photos_added = 0
    albums_deleted = 0
    newly_imported = 0
    exported_to_lacie = False
    export_error = None

    # 1–3. Sync Curated/<target_moment> into Media Organizer.photoslibrary + update local DB & tags (All-Media untouched)
    tag_session_id = None
    tags_applied_count = 0
    moment_union_tags: list[dict] = []
    highrated_copied_ids: list[str] = []
    highrated_max_keeper_score = 0.0
    highrated_error = None
    try:
        with _media_mod._planner_db_lock(f"Curate Moment: Curated/{target_moment}"), contextlib.closing(_media_mod._open_rw_media_db(60.0)) as conn:
            cur = conn.cursor()
            _media_mod._ensure_moment_tag_tables(cur)
            _media_mod._ensure_organizer_library_tables(cur)
            _media_mod._commit_with_retry(conn)

            if _media_mod._moment_is_umbrella_with_subevents(cur, src_moment) or _media_mod._moment_is_umbrella_with_subevents(cur, target_moment):
                return {
                    "ok": False,
                    "error": (
                        f"Manual Curation is locked on Umbrella Event '{src_moment}' because it is marked as containing Subevents. "
                        "Use '🌿 Split Subevents' to identify Subevents and curate those instead."
                    ),
                }

            if not _media_mod._moment_has_completed_tagging(cur, src_moment, [*selected_ids, *unselected_ids]):
                return {
                    "ok": False,
                    "error": (
                        f"Manual Curation is locked because '{src_moment}' has not completed Moment Tagging yet. "
                        "Complete Moment Tagging (Step 1 & Step 2) first before curating."
                    ),
                }

            scan_moment_names = list(extra_moments) if req.is_unassigned_cluster else [src_moment, *extra_moments]
            all_event_unselected_ids = _collect_unselected_event_asset_ids(
                cur,
                selected_ids,
                unselected_ids,
                scan_moment_names,
            )

            del_org_names = list(extra_moments)
            if (req.delete_tbc_album or is_renamed) and not req.is_unassigned_cluster:
                del_org_names.append(src_moment)
            sync_cur = _media_mod._sync_assets_to_organizer_library(
                cur,
                "Curated",
                target_moment,
                selected_ids,
                allow_existing=True,
                replace_existing=True,
                delete_organizer_albums=del_org_names,
            )
            if not sync_cur.get("ok"):
                return sync_cur
            cur_alb_pk = int(sync_cur["album_pk"])
            target_action = sync_cur["action_state"]
            photos_added = int(sync_cur.get("photos_added", 0))
            albums_deleted = int(sync_cur.get("albums_deleted", 0))
            newly_imported = int(sync_cur.get("newly_imported", 0))

            if selected_ids:
                ph_sel = ",".join("?" for _ in selected_ids)
                cur.execute(
                    f"UPDATE assets SET MomentsAlbumName = ?, curated_album = ?, updated_at_utc = datetime('now') WHERE asset_id IN ({ph_sel})",
                    [target_moment, target_moment, *selected_ids],
                )

            m_exists = cur.execute(
                "SELECT 1 FROM moments WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?)) LIMIT 1",
                (target_moment,),
            ).fetchone()
            if not m_exists:
                cur.execute(
                    "INSERT INTO moments (album_pk, album_name, parent_folder_pk, parent_folder_name) VALUES (?, ?, NULL, 'Curated')",
                    (cur_alb_pk, target_moment),
                )

            # Copy any unselected event assets scoring higher than the highest curated keeper into Moments / Highrated assets
            if all_event_unselected_ids:
                hr_res = _sync_highrated_unselected_event_assets(
                    cur,
                    selected_ids,
                    all_event_unselected_ids,
                    target_moment=target_moment,
                )
                highrated_copied_ids = hr_res["highrated_ids"]
                highrated_max_keeper_score = float(hr_res["max_keeper_score"] or 0.0)
                highrated_error = hr_res["error"]

            highrated_set = set(highrated_copied_ids)
            all_remaining_unselected = [
                u for u in all_event_unselected_ids if u not in highrated_set
            ]
            for extra_u in unselected_ids:
                if extra_u not in highrated_set and extra_u not in all_remaining_unselected:
                    all_remaining_unselected.append(extra_u)

            if all_remaining_unselected:
                ph_unsel = ",".join("?" for _ in all_remaining_unselected)
                if unselected_action == "ignore":
                    cur.execute(
                        f"UPDATE assets SET MomentsAlbumName = NULL, curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph_unsel})",
                        all_remaining_unselected,
                    )
                    unselected_count_done = _media_mod._mark_assets_ignored_in_db(cur, all_remaining_unselected)
                elif unselected_action == "skip_publishing":
                    cur.execute(
                        f"UPDATE assets SET MomentsAlbumName = NULL, curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph_unsel})",
                        all_remaining_unselected,
                    )
                    _media_mod._upsert_organizer_album_in_db(cur, "Moments", "SkipPublishing", all_remaining_unselected)
                    unselected_count_done = len(all_remaining_unselected)
                else:
                    # Default ('none'): keep unselected event items tagged & associated with target_moment in All-Media archive (never moved to Ignore)
                    cur.execute(
                        f"UPDATE assets SET MomentsAlbumName = ?, curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph_unsel})",
                        [target_moment, *all_remaining_unselected],
                    )

            # Remove superseded Moments/ToBeCurated/stale Highrated organizer album entries inside Media Organizer library only (never All-Media)
            superseded_pks = [
                int(r[0])
                for r in cur.execute(
                    """
                    SELECT album_pk FROM media_organizer_albums
                    WHERE is_folder = 0
                      AND COALESCE(library_scope, 'all_media') = 'organizer'
                      AND album_pk != ?
                      AND (
                        (TRIM(LOWER(album_name)) = TRIM(LOWER(?)) AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'tobecurated'))
                        OR (TRIM(LOWER(album_name)) = TRIM(LOWER(?)) AND LOWER(COALESCE(parent_folder_name, '')) = 'highrated assets' AND ? = 0)
                        OR (TRIM(LOWER(album_name)) = TRIM(LOWER(?)) AND ? = 1)
                      )
                    """,
                    (
                        cur_alb_pk,
                        target_moment,
                        target_moment,
                        1 if highrated_copied_ids else 0,
                        src_moment,
                        1 if (is_renamed and not req.is_unassigned_cluster) else 0,
                    ),
                ).fetchall()
            ]
            if superseded_pks:
                ph_s = ",".join("?" for _ in superseded_pks)
                cur.execute(f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_s})", superseded_pks)
                cur.execute(f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph_s})", superseded_pks)

            if is_renamed and not req.is_unassigned_cluster:
                cur.execute(
                    """
                    UPDATE OR IGNORE moment_tags
                    SET moment_name = ?, updated_at_utc = datetime('now')
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (target_moment, src_moment),
                )
                cur.execute("DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (src_moment,))
                try:
                    cur.execute(
                        "UPDATE publications SET moment_name = ? WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                        (target_moment, src_moment),
                    )
                except sqlite3.OperationalError:
                    pass

            for am in extra_moments:
                cur.execute(
                    """
                    UPDATE OR IGNORE moment_tags
                    SET moment_name = ?, updated_at_utc = datetime('now')
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (target_moment, am),
                )
                cur.execute("DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (am,))
                try:
                    cur.execute(
                        "UPDATE publications SET moment_name = ? WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                        (target_moment, am),
                    )
                except sqlite3.OperationalError:
                    pass
                _media_mod._delete_source_albums_from_db(cur, am)

            _ensure_deduped_moment_groups_table(cur)
            cur.execute(
                "DELETE FROM deduped_moment_groups WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                (target_moment,),
            )

            cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
            if "manually_curated" not in cm_cols:
                try:
                    cur.execute("ALTER TABLE curated_moments ADD COLUMN manually_curated INTEGER DEFAULT 0")
                except sqlite3.OperationalError:
                    pass
            if "event_total_assets" not in cm_cols:
                try:
                    cur.execute("ALTER TABLE curated_moments ADD COLUMN event_total_assets INTEGER DEFAULT 0")
                except sqlite3.OperationalError:
                    pass

            recorded_event_total = max(
                int(req.event_total_assets or 0),
                len(selected_ids) + len(unselected_ids),
            )
            cm_row = cur.execute(
                "SELECT COALESCE(memory_stage, ''), COALESCE(event_total_assets, 0) FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                (target_moment,),
            ).fetchone()
            cur_stage = (cm_row[0] if cm_row else "") or ""
            prev_ev_tot = int(cm_row[1] or 0) if cm_row else 0
            recorded_event_total = max(recorded_event_total, prev_ev_tot)
            next_stage = cur_stage if cur_stage in ("M400", "M450", "M500") else "M300"
            cur.execute(
                """
                INSERT INTO curated_moments (
                    moment_name, to_be_curated_count, curated_count, memory_stage,
                    last_pipeline_sync, photos_to_be_curated_exists, photos_curated_exists,
                    manually_curated, event_total_assets
                ) VALUES (?, 0, ?, ?, datetime('now'), 0, 1, 1, ?)
                ON CONFLICT(moment_name) DO UPDATE SET
                    to_be_curated_count = 0,
                    photos_to_be_curated_exists = 0,
                    curated_count = excluded.curated_count,
                    photos_curated_exists = 1,
                    memory_stage = ?,
                    manually_curated = 1,
                    event_total_assets = MAX(COALESCE(curated_moments.event_total_assets, 0), excluded.event_total_assets),
                    last_pipeline_sync = datetime('now')
                """,
                (
                    target_moment,
                    len(selected_ids),
                    next_stage,
                    recorded_event_total,
                    next_stage,
                ),
            )

            # Save DB tags across ALL event assets (keepers + unselected event assets when kept in Event)
            all_taggable_event_ids = list(selected_ids)
            seen_taggable = set(seen_sel)
            if unselected_action == "none":
                for u_aid in [*highrated_copied_ids, *all_remaining_unselected]:
                    if u_aid and u_aid not in seen_taggable:
                        seen_taggable.add(u_aid)
                        all_taggable_event_ids.append(u_aid)
            else:
                for hr_aid in highrated_copied_ids:
                    if hr_aid and hr_aid not in seen_taggable:
                        seen_taggable.add(hr_aid)
                        all_taggable_event_ids.append(hr_aid)

            clean_apply_tags = _media_mod._normalize_unique_moment_tags(req.apply_tags)
            clean_groups: list[tuple[list[str], list[dict]]] = []
            union_tags = list(clean_apply_tags)
            seen_u = {t["tag_value"].lower() for t in union_tags}
            for grp in req.moment_tag_groups or []:
                g_tags = _media_mod._normalize_unique_moment_tags(grp.tags)
                g_aids = [s.strip() for s in (grp.asset_ids or []) if s and s.strip() and s.strip() in seen_taggable]
                if g_tags and g_aids:
                    clean_groups.append((g_aids, g_tags))
                    for t in g_tags:
                        tv_lc = t["tag_value"].lower()
                        if tv_lc not in seen_u:
                            seen_u.add(tv_lc)
                            union_tags.append(t)

            if clean_apply_tags or clean_groups:
                cur.execute(
                    """
                    INSERT INTO moment_tag_sessions
                        (moment_name, apply_to_folder_name, composed_name, selected_tags_json, asset_count, notes)
                    VALUES (?, 1, ?, ?, ?, ?)
                    """,
                    (
                        target_moment,
                        target_moment,
                        json.dumps(union_tags),
                        len(all_taggable_event_ids),
                        f"Curated from M200: {src_moment}",
                    ),
                )
                tag_session_id = int(cur.lastrowid)

                def _upsert_cur_tags(aid_list: list[str], tag_list: list[dict]) -> None:
                    for aid in aid_list:
                        for t in tag_list:
                            cur.execute(
                                """
                                INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                                VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                                ON CONFLICT(LOWER(moment_name), asset_id, LOWER(tag_value))
                                DO UPDATE SET category = excluded.category, include_in_name = excluded.include_in_name, session_id = excluded.session_id, updated_at_utc = datetime('now')
                                """,
                                (target_moment, aid, t["category"], t["tag_value"], 1 if t["include_in_name"] else 0, tag_session_id),
                            )

                if union_tags:
                    _upsert_cur_tags([""], union_tags)
                for g_aids, g_tags in clean_groups:
                    _upsert_cur_tags(g_aids, g_tags)
                if clean_apply_tags:
                    _upsert_cur_tags(all_taggable_event_ids, clean_apply_tags)
                for aid in all_taggable_event_ids:
                    aid_rows = cur.execute(
                        """
                        SELECT category, tag_value, include_in_name FROM moment_tags
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) AND asset_id = ? ORDER BY id ASC
                        """,
                        (target_moment, aid),
                    ).fetchall()
                    aid_tags = [{"category": r[0], "tag_value": r[1], "include_in_name": bool(r[2])} for r in aid_rows]
                    if aid_tags:
                        _media_mod._sync_asset_metadata_json(cur, aid, target_moment, aid_tags, tag_session_id)
                tags_applied_count = len(union_tags)

            moment_union_tags = _media_mod._sync_moment_folder_metadata_json(
                cur,
                target_moment,
                tag_session_id,
                asset_ids_hint=all_taggable_event_ids,
                extra_union_tags=union_tags,
            )
            if req.export_to_lacie:
                exported_to_lacie, export_error = _media_mod._export_curated_originals_from_source(cur, target_moment, selected_ids)
                if exported_to_lacie:
                    cur.execute(
                        """
                        UPDATE curated_moments
                        SET memory_stage = CASE WHEN COALESCE(memory_stage, '') IN ('M450', 'M500') THEN memory_stage ELSE 'M400' END,
                            last_pipeline_sync = datetime('now')
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                        """,
                        (target_moment,),
                    )

            _media_mod._commit_with_retry(conn)
            _media_mod._finish_photos_upload_progress(ok=True, message=f"Curated 'Curated/{target_moment}' ({len(selected_ids)} keeper(s)).")
    except Exception as e:
        _media_mod._finish_photos_upload_progress(ok=False, message=str(e))
        return {"ok": False, "error": f"Curated in Media Organizer Photos, but failed updating DB: {e}"}

    return {
        "ok": True,
        "library_target": "organizer",
        "action": "curate",
        "source_moment": src_moment,
        "target_moment": target_moment,
        "renamed": is_renamed,
        "combined_moments": [src_moment, *extra_moments],
        "selected_count": len(selected_ids),
        "photos_added": photos_added,
        "newly_imported": newly_imported,
        "albums_deleted": albums_deleted,
        "unselected_action": unselected_action,
        "unselected_count": unselected_count_done,
        "unselected_error": unselected_error,
        "highrated_copied_count": len(highrated_copied_ids),
        "highrated_asset_ids": highrated_copied_ids,
        "highrated_max_keeper_score": round(highrated_max_keeper_score, 4),
        "highrated_album_path": f"{HIGHRATED_ORGANIZER_PARENT}/{target_moment}",
        "highrated_error": highrated_error,
        "exported_to_lacie": exported_to_lacie,
        "export_error": export_error,
        "tag_session_id": tag_session_id,
        "tags_applied": tags_applied_count,
        "moment_tags_union": moment_union_tags,
        "moment_paradigm_confirmed": bool(moment_union_tags),
    }


def _moment_name_format_tier(name: str) -> int:
    """Rank Moment naming format: 0 = new canonical format (non-digit prefix), 1 = date + title, 2 = bare date."""
    s = (name or "").strip()
    if not s:
        return 2
    if not re.match(r"^\d", s):
        return 0
    if re.match(r"^\d{4}(?:[-/\s]+(?:[A-Za-z]+|\d{1,2})(?:[-/\s]+\d{1,2})?)?$", s):
        return 2
    return 1


def _ensure_deduped_moment_groups_table(cur: sqlite3.Cursor) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS deduped_moment_groups (
            moment_name TEXT PRIMARY KEY COLLATE NOCASE,
            canonical_moment_name TEXT NOT NULL,
            deduped_at_utc TEXT NOT NULL DEFAULT (datetime('now')),
            asset_ids_json TEXT DEFAULT '[]',
            had_all_media_album INTEGER DEFAULT 1,
            dismissed INTEGER DEFAULT 0
        )
        """
    )
    existing_cols = {r[1] for r in cur.execute("PRAGMA table_info(deduped_moment_groups)").fetchall()}
    if "asset_ids_json" not in existing_cols:
        cur.execute("ALTER TABLE deduped_moment_groups ADD COLUMN asset_ids_json TEXT DEFAULT '[]'")
    if "had_all_media_album" not in existing_cols:
        cur.execute("ALTER TABLE deduped_moment_groups ADD COLUMN had_all_media_album INTEGER DEFAULT 1")
    if "dismissed" not in existing_cols:
        cur.execute("ALTER TABLE deduped_moment_groups ADD COLUMN dismissed INTEGER DEFAULT 0")


