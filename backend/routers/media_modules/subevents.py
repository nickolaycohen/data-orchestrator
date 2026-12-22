"""Umbrella Events & Subevents management endpoints."""

import contextlib
import json
import math
import os
import sqlite3
from datetime import datetime
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()

from backend.routers.media_modules.media_core import (
    CreateSubeventRequest,
    MarkMomentSubeventsRequest,
    media_facade as m,
)


@router.post("/memories/mark-subevents")
def mark_moment_subevents(req: MarkMomentSubeventsRequest):
    """Mark or unmark an existing Moment as containing Subevents (Umbrella Event)."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}
    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            m._ensure_subevent_schema(cur)
            aids = m._collect_moment_asset_ids(cur, m_name)
            if req.has_subevents:
                m._reset_moment_pipeline_to_m100(cur, [m_name], m_name, event_asset_ids=aids)
            m._set_moment_has_subevents(cur, m_name, bool(req.has_subevents), event_total_assets=len(aids))
            conn.commit()
            return {
                "ok": True,
                "moment_name": m_name,
                "has_subevents": bool(req.has_subevents),
                "total_assets": len(aids),
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.get("/memories/subevent-suggestions")
def get_subevent_suggestions(moment_name: str, granularity: str = "auto"):
    """Suggest location/timestamp Subevent subgroupings with per-section scoring for a multi-day / composite Umbrella Event."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}
    gran = (granularity or "auto").strip().lower()
    if gran not in ("auto", "1h", "4h", "day"):
        gran = "auto"

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=25)
        try:
            cur = conn.cursor()
            m._ensure_moment_tag_tables(cur)
            m._ensure_subevent_schema(cur)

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

            # Discover existing child Subevents linked to this Parent Moment
            child_subevents: list[dict] = []
            aid_to_subevent: dict[str, str] = {}
            child_names: list[str] = []
            for ch_nm, ch_stg, ch_cur in cur.execute(
                """
                SELECT moment_name, COALESCE(memory_stage, 'M100'), COALESCE(curated_count, 0)
                FROM curated_moments
                WHERE TRIM(LOWER(COALESCE(parent_moment_name, ''))) = TRIM(LOWER(?))
                  AND LOWER(COALESCE(memory_stage, '')) != 'deleted'
                ORDER BY moment_name ASC
                """,
                (m_name,),
            ).fetchall():
                c_clean = (ch_nm or "").strip()
                if not c_clean:
                    continue
                child_names.append(c_clean)
                ch_aids = [a for a in m._collect_moment_asset_ids(cur, c_clean) if a not in excluded_aids]
                for ca in ch_aids:
                    aid_to_subevent[ca] = c_clean
                child_subevents.append(
                    {
                        "subevent_name": c_clean,
                        "moment_status": ch_stg or "M100",
                        "curated_count": int(ch_cur or 0),
                        "total_assets": len(ch_aids),
                    }
                )

            # Collect full Umbrella Event asset pool (parent Moment + any child Subevent assets)
            pool_ids_set = set(m._collect_moment_asset_ids(cur, m_name)) | set(aid_to_subevent.keys())
            pool_ids = sorted(aid for aid in pool_ids_set if aid and aid not in excluded_aids)
            if not pool_ids:
                return {"ok": False, "error": f"No active assets found for '{m_name}'"}

            raw_rows: list[tuple] = []
            for idx in range(0, len(pool_ids), 400):
                chunk = pool_ids[idx : idx + 400]
                ph = ",".join("?" for _ in chunk)
                try:
                    raw_rows.extend(
                        cur.execute(
                            f"""
                            SELECT
                                a.asset_id,
                                COALESCE(v.original_filename, a.original_filename, ''),
                                COALESCE(v.score_normalized, 0.0),
                                COALESCE(v.date_created_utc, a.date_created_utc, ''),
                                COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
                                COALESCE(za.ZKIND, 0),
                                ROUND(COALESCE(za.ZDURATION, 0.0), 2),
                                COALESCE(aaa.ZORIGINALFILESIZE, 0),
                                COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device, 'Library'),
                                COALESCE(do.owner_name, ''),
                                za.ZMOMENT,
                                za.ZLATITUDE,
                                za.ZLONGITUDE
                            FROM assets a
                            LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                            LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
                            LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
                            LEFT JOIN device_owners do ON do.camera_model = COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device)
                            WHERE a.asset_id IN ({ph})
                              AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                              AND COALESCE(a.removed_from_source, 0) = 0
                            """,
                            chunk,
                        ).fetchall()
                    )
                except sqlite3.OperationalError:
                    try:
                        raw_rows.extend(
                            cur.execute(
                                f"""
                                SELECT
                                    a.asset_id,
                                    COALESCE(v.original_filename, a.original_filename, ''),
                                    COALESCE(v.score_normalized, 0.0),
                                    COALESCE(v.date_created_utc, a.date_created_utc, ''),
                                    COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
                                    COALESCE(za.ZKIND, 0),
                                    ROUND(COALESCE(za.ZDURATION, 0.0), 2),
                                    0,
                                    COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, 'Library'),
                                    '',
                                    za.ZMOMENT,
                                    za.ZLATITUDE,
                                    za.ZLONGITUDE
                                FROM assets a
                                LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                                LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                                WHERE a.asset_id IN ({ph})
                                  AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                                  AND COALESCE(a.removed_from_source, 0) = 0
                                """,
                                chunk,
                            ).fetchall()
                        )
                    except sqlite3.OperationalError:
                        raw_rows.extend(
                            cur.execute(
                                f"""
                                SELECT
                                    a.asset_id,
                                    COALESCE(v.original_filename, a.original_filename, ''),
                                    COALESCE(v.score_normalized, 0.0),
                                    COALESCE(v.date_created_utc, a.date_created_utc, ''),
                                    COALESCE(a.month, substr(COALESCE(v.date_created_utc, a.date_created_utc, ''), 1, 7), ''),
                                    0, 0.0, 0, 'Library', '', NULL, NULL, NULL
                                FROM assets a
                                LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                                WHERE a.asset_id IN ({ph})
                                  AND COALESCE(a.removed_from_source, 0) = 0
                                """,
                                chunk,
                            ).fetchall()
                        )

            zmoment_pks = {int(r[10]) for r in raw_rows if r[10] is not None}
            zmoment_titles = m._load_zmoment_titles_map(zmoment_pks)
            dup_map = m._detect_duplicates_for_asset_list(conn, cur, [r[0] for r in raw_rows], hist_min, excluded_aids)
            per_asset_tags = m._load_per_asset_tags_map(cur, [r[0] for r in raw_rows])

            parsed_items: list[dict] = []
            for r in raw_rows:
                aid, fn, sc, dt_s, mo, zkind, dur, fbytes, cam, owner, zm_pk, zlat, zlon = r
                ext = os.path.splitext(fn or "")[1].lower()
                m_type = "video" if (int(zkind or 0) == 1 or ext in m.VIDEO_EXTENSIONS) else "photo"
                sc_f = float(sc or 0.0)
                dt_clean = (dt_s or "")[:19]
                dt_obj = m._parse_utc_dt(dt_s)
                zm_int = int(zm_pk) if zm_pk is not None else None
                zm_label = zmoment_titles.get(zm_int, "") if zm_int is not None else ""
                gps = m._valid_gps_coord(zlat, zlon)
                d_info = dup_map.get(aid)
                parsed_items.append(
                    {
                        "asset_id": aid,
                        "original_filename": fn or "",
                        "score_normalized": round(sc_f, 4),
                        "qualified": sc_f > hist_min,
                        "date_created_utc": dt_clean,
                        "_dt": dt_obj,
                        "month": mo or "",
                        "media_type": m_type,
                        "duration": float(dur or 0.0),
                        "file_size_bytes": int(fbytes or 0),
                        "camera_model": cam or "Library",
                        "primary_owner": owner or "",
                        "zmoment_pk": zm_int,
                        "zmoment_label": zm_label,
                        "gps": gps,
                        "is_duplicate_copy": bool(d_info),
                        "duplicate_keeper_filename": d_info["duplicate_keeper_filename"] if d_info else "",
                        "duplicate_enrichment_flags": d_info.get("duplicate_enrichment_flags", []) if d_info else [],
                        "already_in_subevent": aid_to_subevent.get(aid, ""),
                        "asset_tags": per_asset_tags.get(aid, []),
                    }
                )

            parsed_items.sort(key=lambda x: (x["date_created_utc"] or "9999", -x["score_normalized"], x["asset_id"]))
            if not parsed_items:
                return {"ok": False, "error": f"No active assets found for '{m_name}'"}

            peak_item = max(parsed_items, key=lambda x: x["score_normalized"])
            peak_aid = peak_item["asset_id"]

            # Partition into proposed Subevent subgroupings using location (ZMOMENT / GPS) & creation timestamp
            raw_clusters: list[list[dict]] = []
            for item in parsed_items:
                if not raw_clusters:
                    raw_clusters.append([item])
                    continue
                prev = raw_clusters[-1][-1]
                should_split = False
                if gran == "day":
                    d_cur = (item["date_created_utc"] or "")[:10]
                    d_prev = (prev["date_created_utc"] or "")[:10]
                    should_split = bool(d_cur and d_prev and d_cur != d_prev)
                else:
                    gap_thresh_sec = 3600.0 if gran == "1h" else (14400.0 if gran == "4h" else 7200.0)
                    if item["_dt"] and prev["_dt"]:
                        gap_sec = (item["_dt"] - prev["_dt"]).total_seconds()
                        if gap_sec >= gap_thresh_sec:
                            should_split = True
                    if not should_split and gran in ("auto", "1h"):
                        # Location-based boundary: distinct Apple Photos ZMOMENT or GPS jump > 1.5 km
                        if (
                            item["zmoment_pk"] is not None
                            and prev["zmoment_pk"] is not None
                            and item["zmoment_pk"] != prev["zmoment_pk"]
                        ):
                            should_split = True
                        elif item["gps"] and prev["gps"]:
                            dist_km = m._haversine_km(item["gps"][0], item["gps"][1], prev["gps"][0], prev["gps"][1])
                            if dist_km >= 1.5:
                                should_split = True

                if should_split:
                    raw_clusters.append([item])
                else:
                    raw_clusters[-1].append(item)

            sections_out: list[dict] = []
            for idx_s, c_items in enumerate(raw_clusters, 1):
                scores = [x["score_normalized"] for x in c_items]
                qual_scores = [s for s in scores if s > hist_min]
                tot_s = len(c_items)
                uniq_s = sum(1 for x in c_items if not x["is_duplicate_copy"])
                qual_s = len(qual_scores)
                unsplit_s = sum(1 for x in c_items if not x["already_in_subevent"])
                avg_s = sum(scores) / tot_s if tot_s else 0.0
                qual_avg_s = sum(qual_scores) / qual_s if qual_s else avg_s
                min_s = min(scores) if scores else 0.0
                max_s = max(scores) if scores else 0.0
                rank_s = qual_avg_s * math.log(max(1, qual_s) + 1)
                exp_s, exp_ln_s = m._compute_expected_curated_stats(uniq_s or tot_s)

                first_dt = c_items[0]["date_created_utc"] or ""
                last_dt = c_items[-1]["date_created_utc"] or ""
                d_start = first_dt[:10]
                d_end = last_dt[:10]
                t_start = first_dt[11:16] if len(first_dt) >= 16 else ""
                t_end = last_dt[11:16] if len(last_dt) >= 16 else ""
                date_label = d_start if d_start == d_end else f"{d_start} .. {d_end}"
                time_range_str = (
                    f"{t_start} – {t_end}"
                    if t_start and t_end and t_start != t_end
                    else (t_start or "All day")
                )

                # Time-of-day descriptor
                tod_label = ""
                if t_start and t_start[:2].isdigit():
                    hr = int(t_start[:2])
                    tod_label = (
                        "Early Morning"
                        if hr < 6
                        else ("Morning" if hr < 12 else ("Afternoon" if hr < 17 else ("Evening" if hr < 21 else "Night")))
                    )

                loc_counts: dict[str, int] = {}
                for x in c_items:
                    if x["zmoment_label"]:
                        loc_counts[x["zmoment_label"]] = loc_counts.get(x["zmoment_label"], 0) + 1
                top_loc = max(loc_counts.items(), key=lambda kv: kv[1])[0] if loc_counts else ""
                has_gps = any(x["gps"] is not None for x in c_items)
                basis_parts = []
                if top_loc:
                    basis_parts.append(f"📍 {top_loc}")
                elif has_gps:
                    basis_parts.append("📍 GPS Cluster")
                basis_parts.append(f"🕐 {date_label}" + (f" · {tod_label} ({time_range_str})" if tod_label else f" ({time_range_str})"))

                sec_top_item = max(c_items, key=lambda x: x["score_normalized"])
                assigned_subs = sorted({x["already_in_subevent"] for x in c_items if x["already_in_subevent"]})

                # Clean internal fields & order assets by score descending for instant visual context inspection
                assets_section = []
                for x in sorted(c_items, key=lambda it: (-it["score_normalized"], it["date_created_utc"], it["asset_id"])):
                    assets_section.append(
                        {
                            "asset_id": x["asset_id"],
                            "original_filename": x["original_filename"],
                            "score_normalized": x["score_normalized"],
                            "qualified": x["qualified"],
                            "date_created_utc": x["date_created_utc"],
                            "month": x["month"],
                            "media_type": x["media_type"],
                            "duration": x["duration"],
                            "file_size_bytes": x["file_size_bytes"],
                            "camera_model": x["camera_model"],
                            "primary_owner": x["primary_owner"],
                            "location_label": x["zmoment_label"],
                            "is_duplicate_copy": x["is_duplicate_copy"],
                            "duplicate_keeper_filename": x["duplicate_keeper_filename"],
                            "already_in_subevent": x["already_in_subevent"],
                            "asset_tags": x["asset_tags"],
                        }
                    )

                sections_out.append(
                    {
                        "section_id": f"sec_{idx_s}",
                        "index": idx_s,
                        "title": top_loc or f"{date_label} · {tod_label or f'Session #{idx_s}'}",
                        "basis_label": " · ".join(basis_parts),
                        "location_hint": top_loc,
                        "date_label": date_label,
                        "time_of_day": tod_label,
                        "time_range": time_range_str,
                        "total_assets": tot_s,
                        "unique_assets": uniq_s,
                        "qualified_assets": qual_s,
                        "unsplit_assets": unsplit_s,
                        "assigned_subevents": assigned_subs,
                        "avg_score": round(avg_s, 4),
                        "qualified_avg_score": round(qual_avg_s, 4),
                        "min_score": round(min_s, 4),
                        "max_score": round(max_s, 4),
                        "rank_score": round(rank_s, 4),
                        "expected_curated_count": exp_s,
                        "expected_curated_ln": exp_ln_s,
                        "has_parent_peak_asset": any(x["asset_id"] == peak_aid for x in c_items),
                        "peak_asset_id": sec_top_item["asset_id"],
                        "peak_asset_filename": sec_top_item["original_filename"],
                        "peak_asset_score": sec_top_item["score_normalized"],
                        "assets": assets_section,
                    }
                )

            parent_saved_tags = m._fetch_moment_summary_tag_rows(cur, m_name)
            parent_saved_tags = m._reconcile_include_in_name_with_folder(parent_saved_tags, m_name)
            fam_pool = ["Niki", "Milena", "Roberto", "Eva", "Benny"]
            try:
                for (own_nm,) in cur.execute("SELECT DISTINCT owner_name FROM device_owners WHERE owner_name IS NOT NULL AND TRIM(owner_name) != ''").fetchall():
                    clean_o = str(own_nm).strip()
                    if clean_o and clean_o not in fam_pool:
                        fam_pool.append(clean_o)
            except sqlite3.OperationalError:
                pass
            tag_db_counts = m._compute_tag_db_counts(cur)
            tag_catalog_by_category = m._compute_tag_catalog_by_category(cur)
            unsplit_total = sum(1 for x in parsed_items if not x["already_in_subevent"])
            org_album_exists = bool(
                cur.execute(
                    """
                    SELECT 1 FROM media_organizer_albums
                    WHERE is_folder = 0
                      AND COALESCE(library_scope, 'all_media') = 'organizer'
                      AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                      AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'tobecurated')
                    LIMIT 1
                    """,
                    (m_name,),
                ).fetchone()
            )
            return {
                "ok": True,
                "moment_name": m_name,
                "granularity": gran,
                "historical_min": round(hist_min, 4),
                "total_assets": len(parsed_items),
                "unsplit_assets": unsplit_total,
                "organizer_album_exists": org_album_exists,
                "parent_peak_asset": {
                    "asset_id": peak_item["asset_id"],
                    "filename": peak_item["original_filename"],
                    "score": peak_item["score_normalized"],
                },
                "parent_saved_tags": parent_saved_tags,
                "family_member_pool": fam_pool,
                "tag_db_counts": tag_db_counts,
                "tag_catalog_by_category": tag_catalog_by_category,
                "existing_subevents": child_subevents,
                "sections": sections_out,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/create-subevent")
def create_subevent_from_parent(req: CreateSubeventRequest):
    """Create a sibling Subevent Moment in Media Organizer.photoslibrary/Moments/<subevent_name> linked to parent_moment."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    parent_m = (req.parent_moment or "").strip()
    sub_m = (req.subevent_name or "").strip()
    if not parent_m:
        return {"ok": False, "error": "parent_moment is required"}
    if not sub_m:
        return {"ok": False, "error": "Subevent Moment name is required"}
    if "/" in sub_m:
        return {"ok": False, "error": "Subevent Moment name cannot contain '/'"}
    if sub_m.lower() == parent_m.lower():
        return {"ok": False, "error": "Subevent name must be distinct from the Parent Event name"}

    clean_ids: list[str] = []
    seen: set[str] = set()
    for raw_aid in req.asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean_ids.append(s)
    if not clean_ids:
        return {"ok": False, "error": "Select at least 1 asset for the Subevent"}

    clean_tags = m._normalize_unique_moment_tags(req.tags or [])

    try:
        with m._planner_db_lock(f"Create Subevent: Moments/{sub_m}"), contextlib.closing(m._open_rw_media_db(60.0)) as conn:
            cur = conn.cursor()
            m._ensure_moment_tag_tables(cur)
            m._ensure_organizer_library_tables(cur)
            m._ensure_subevent_schema(cur)
            m._commit_with_retry(conn)

            # Sync selected subgroup assets into Media Organizer.photoslibrary / Moments / <subevent_name>
            # (leaving Moments/<parent_m> intact as the Umbrella album and All-Media 100% read-only)
            sync_res = m._sync_assets_to_organizer_library(
                cur,
                "Moments",
                sub_m,
                clean_ids,
                allow_existing=True,
            )
            if not sync_res.get("ok"):
                return sync_res

            sub_alb_pk = int(sync_res["album_pk"])
            full_path = sync_res["full_path"]

            # Ensure moments row exists for Subevent
            m_ex = cur.execute(
                "SELECT 1 FROM moments WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?)) LIMIT 1",
                (sub_m,),
            ).fetchone()
            if not m_ex:
                cur.execute(
                    "INSERT INTO moments (album_pk, album_name, parent_folder_pk, parent_folder_name) VALUES (?, ?, NULL, 'Moments')",
                    (sub_alb_pk, sub_m),
                )

            # Assign MomentsAlbumName on the Subevent's assets so curation & publishing operate cleanly on the Subevent
            ph = ",".join("?" for _ in clean_ids)
            cur.execute(
                f"UPDATE assets SET MomentsAlbumName = ?, curated_album = NULL, to_be_curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph})",
                [sub_m, *clean_ids],
            )

            # Ensure Parent Event remains flagged has_subevents = 1 at M100
            m._set_moment_has_subevents(cur, parent_m, True)

            # Upsert curated_moments row for the new Subevent linked to parent_moment_name at M100
            cur.execute(
                """
                INSERT INTO curated_moments (
                    moment_name, to_be_curated_count, curated_count, memory_stage,
                    last_pipeline_sync, photos_to_be_curated_exists, photos_curated_exists,
                    manually_curated, event_total_assets, has_subevents, parent_moment_name
                ) VALUES (?, 0, 0, 'M100', datetime('now'), 0, 0, 0, ?, 0, ?)
                ON CONFLICT(moment_name) DO UPDATE SET
                    memory_stage = 'M100',
                    to_be_curated_count = 0,
                    curated_count = 0,
                    photos_to_be_curated_exists = 0,
                    photos_curated_exists = 0,
                    manually_curated = 0,
                    event_total_assets = excluded.event_total_assets,
                    has_subevents = 0,
                    parent_moment_name = excluded.parent_moment_name,
                    last_pipeline_sync = datetime('now')
                """,
                (sub_m, len(clean_ids), parent_m),
            )

            # Persist Subevent tags onto moment_tags, moment_tag_sessions, assets, and folder metadata
            tag_session_id = None
            if clean_tags:
                cur.execute(
                    """
                    INSERT INTO moment_tag_sessions
                        (moment_name, apply_to_folder_name, composed_name, selected_tags_json, asset_count, notes)
                    VALUES (?, 1, ?, ?, ?, ?)
                    """,
                    (
                        sub_m,
                        sub_m,
                        json.dumps(clean_tags),
                        len(clean_ids),
                        f"Subevent split from Parent Event: {parent_m}",
                    ),
                )
                tag_session_id = int(cur.lastrowid)
                for aid_t in ["", *clean_ids]:
                    for t in clean_tags:
                        cur.execute(
                            """
                            INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                            VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                            ON CONFLICT(LOWER(moment_name), asset_id, LOWER(category), LOWER(tag_value))
                            DO UPDATE SET category = excluded.category, include_in_name = excluded.include_in_name, session_id = excluded.session_id, updated_at_utc = datetime('now')
                            """,
                            (
                                sub_m,
                                aid_t,
                                t["category"],
                                t["tag_value"],
                                1 if t["include_in_name"] else 0,
                                tag_session_id,
                            ),
                        )
                for aid_t in clean_ids:
                    m._sync_asset_metadata_json(cur, aid_t, sub_m, clean_tags, tag_session_id)
                m._sync_moment_folder_metadata_json(
                    cur,
                    sub_m,
                    tag_session_id,
                    asset_ids_hint=clean_ids,
                    extra_union_tags=clean_tags,
                )

            exp_cur, exp_ln = m._compute_expected_curated_stats(len(clean_ids))
            m._commit_with_retry(conn)
            m._finish_photos_upload_progress(ok=True, message=f"Created Subevent 'Moments/{sub_m}' ({len(clean_ids)} asset(s)).")
            return {
                "ok": True,
                "library_target": "organizer",
                "parent_moment": parent_m,
                "subevent_name": sub_m,
                "full_path": full_path,
                "asset_count": len(clean_ids),
                "photos_added": int(sync_res.get("photos_added", 0)),
                "newly_imported": int(sync_res.get("newly_imported", 0)),
                "expected_curated_count": exp_cur,
                "expected_curated_ln": exp_ln,
                "tags_saved": len(clean_tags),
            }
    except Exception as e:
        m._finish_photos_upload_progress(ok=False, message=str(e))
        return {"ok": False, "error": str(e)}


class RemoveUmbrellaAlbumRequest(BaseModel):
    parent_moment: str


@router.post("/memories/umbrella/remove-album")
def remove_split_umbrella_album(req: RemoveUmbrellaAlbumRequest):
    """Delete the redundant Moments/<parent_moment> album in Media Organizer.photoslibrary once all assets are split into Subevents."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    parent_m = (req.parent_moment or "").strip()
    if not parent_m:
        return {"ok": False, "error": "parent_moment is required"}

    try:
        with m._planner_db_lock(f"Remove Split Umbrella Album: {parent_m}"), contextlib.closing(m._open_rw_media_db(60.0)) as conn:
            cur = conn.cursor()
            m._ensure_organizer_library_tables(cur)
            m._ensure_subevent_schema(cur)

            if not m._moment_is_umbrella_with_subevents(cur, parent_m):
                return {"ok": False, "error": f"'{parent_m}' is not flagged as an Umbrella Event with Subevents."}

            # Count any remaining unsplit assets belonging to parent_m that are NOT yet in any child Subevent or excluded album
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

            subevent_aids: set[str] = set()
            for (ch_nm,) in cur.execute(
                """
                SELECT moment_name
                FROM curated_moments
                WHERE TRIM(LOWER(COALESCE(parent_moment_name, ''))) = TRIM(LOWER(?))
                  AND LOWER(COALESCE(memory_stage, '')) != 'deleted'
                """,
                (parent_m,),
            ).fetchall():
                c_clean = (ch_nm or "").strip()
                if c_clean:
                    subevent_aids.update(m._collect_moment_asset_ids(cur, c_clean))

            parent_aids = m._collect_moment_asset_ids(cur, parent_m)
            unsplit_aids = [aid for aid in parent_aids if aid and aid not in excluded_aids and aid not in subevent_aids]
            unsplit_cnt = len(unsplit_aids)
            if unsplit_cnt > 0:
                return {
                    "ok": False,
                    "error": f"Cannot remove Umbrella album '{parent_m}' yet: {unsplit_cnt} unsplit asset(s) still belong to it.",
                    "unsplit_assets": unsplit_cnt,
                }

            from backend.routers.media_modules.photos_library import DB_FIRST_ORGANIZER_MODE
            deleted_photos = False
            if not DB_FIRST_ORGANIZER_MODE:
                ok_active, err_active, _org_path = m._ensure_organizer_library_active_in_photos()
                if not ok_active:
                    return {"ok": False, "error": err_active or "Media Organizer library unavailable"}
                for folder_nm in ("Moments", "ToBeCurated"):
                    if m._delete_organizer_album_in_photos(folder_nm, parent_m):
                        deleted_photos = True

            # Remove the organizer album records for Moments/ToBeCurated/<parent_m> while keeping curated_moments Umbrella tree intact
            alb_pks = [
                int(r[0])
                for r in cur.execute(
                    """
                    SELECT album_pk FROM media_organizer_albums
                    WHERE is_folder = 0
                      AND COALESCE(library_scope, 'all_media') = 'organizer'
                      AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                      AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'tobecurated')
                    """,
                    (parent_m,),
                ).fetchall()
            ]
            if alb_pks:
                ph_pk = ",".join("?" for _ in alb_pks)
                cur.execute(f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_pk})", alb_pks)
                cur.execute(f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph_pk})", alb_pks)
            m._commit_with_retry(conn)

            return {
                "ok": True,
                "parent_moment": parent_m,
                "deleted_in_photos": deleted_photos,
                "deleted_db_albums": len(alb_pks),
                "message": (
                    f"Removed redundant album '{parent_m}' from Media Organizer.photoslibrary. "
                    "The Umbrella Event tree & Subevents remain intact, and unselected Subevent assets can now be reclaimed via Prune Unalbumed."
                ),
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


