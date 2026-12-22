"""Mode [M] Grouping Rules, Multi-Day GPS Clustering & CLI Step 2 Simulation Engine (extracted from media.py)."""

import math
import os
import re
import sqlite3
from datetime import datetime
from typing import Optional

from backend.routers.media_modules.media_core import media_facade as _m


def _get_intake_duplicate_ids(*args, **kwargs):
    return _m._get_intake_duplicate_ids(*args, **kwargs)


def _get_published_lacie_dir():
    return _m._get_published_lacie_dir()


def _haversine_meters(*args, **kwargs):
    return _m._haversine_meters(*args, **kwargs)


def _is_dated_moment_album(*args, **kwargs):
    return _m._is_dated_moment_album(*args, **kwargs)


def _load_moment_tagging_status_map(*args, **kwargs):
    return _m._load_moment_tagging_status_map(*args, **kwargs)


def _load_photos_moment_titles(*args, **kwargs):
    return _m._load_photos_moment_titles(*args, **kwargs)


def _match_closest_existing_moment(*args, **kwargs):
    return _m._match_closest_existing_moment(*args, **kwargs)


def _parse_utc_dt(*args, **kwargs):
    return _m._parse_utc_dt(*args, **kwargs)


def _safe_is_dir(*args, **kwargs):
    return _m._safe_is_dir(*args, **kwargs)


def _utc_to_local_str(*args, **kwargs):
    return _m._utc_to_local_str(*args, **kwargs)


from backend.routers.media_modules.mode_m_rules import (  # noqa: F401
    DEFAULT_GROUPING_RULES,
    _LEGACY_CAM_MODELS,
    _LEGACY_MOV_DSCN_RE,
    _RECOVERY_FN_RE,
    _RULE_LABELS,
    _apply_multiday_gps_rule,
    _build_cli_step2_simulation,
    _detect_misdated_duplicate_assets,
    _ensure_grouping_rule_tables,
    _load_grouping_rules_state,
)


def _compute_mode_m_from_db(cur, db_hist_min: float, last_th_utc: Optional[str]) -> dict:
    """Computes live Mode [M] thresholds, unassigned high-rank clusters, sync needs, and recommendations from SQLite."""
    # Excluded assets in Ignore / SkipPublishing / TopScore Excluded albums
    cur.execute(
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE LOWER(moa.album_name) IN ('ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
        """
    )
    excluded_aids = {r[0] for r in cur.fetchall()}

    # Assets already belonging to a non-deleted Moment via publications, curated/TBC columns, or Moment albums
    assigned_moment_aids: set[str] = set()
    for q_assigned in (
        """
        SELECT DISTINCT p.asset_uuid
        FROM publications p
        LEFT JOIN curated_moments cm ON TRIM(LOWER(cm.moment_name)) = TRIM(LOWER(p.moment_name))
        WHERE p.asset_uuid IS NOT NULL AND p.asset_uuid != ''
          AND LOWER(COALESCE(cm.memory_stage, '')) != 'deleted'
        """,
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE moa.is_folder = 0
          AND LOWER(COALESCE(moa.parent_folder_name, '')) IN ('moments', 'curated', 'published', 'tobecurated', 'memories', 'generic moments')
        """,
        """
        SELECT a.asset_id
        FROM assets a
        LEFT JOIN curated_moments cm ON TRIM(LOWER(cm.moment_name)) = TRIM(LOWER(COALESCE(NULLIF(TRIM(a.curated_album), ''), NULLIF(TRIM(a.to_be_curated_album), ''))))
        WHERE (COALESCE(TRIM(a.curated_album), '') != '' OR COALESCE(TRIM(a.to_be_curated_album), '') != '')
          AND LOWER(COALESCE(cm.memory_stage, '')) != 'deleted'
        """,
    ):
        try:
            for (a_id_m,) in cur.execute(q_assigned).fetchall():
                if a_id_m:
                    assigned_moment_aids.add(a_id_m)
        except sqlite3.OperationalError:
            pass
    excluded_or_assigned_aids = excluded_aids | assigned_moment_aids

    # 1. Dynamic threshold: top unassigned score among batches >= 600 (excluding trashed)
    cur.execute(
        """
        SELECT v.asset_id, v.score_normalized
        FROM ranked_assets_view v
        JOIN month_batches mb ON v.month = mb.month
        LEFT JOIN ZASSET za ON za.ZUUID = v.asset_id
        WHERE mb.status_code >= '600'
          AND (v.MomentsAlbumName IS NULL OR v.MomentsAlbumName = '')
          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
        ORDER BY v.score_normalized DESC
        LIMIT 250
        """
    )
    live_curr_th = None
    live_curr_th_aid = None
    for aid, sc in cur.fetchall():
        if aid not in excluded_or_assigned_aids and sc is not None:
            live_curr_th = float(sc)
            live_curr_th_aid = aid
            break

    hist_min_raw = db_hist_min if db_hist_min > 0 else 0.5315
    curr_thresh = round(live_curr_th, 4) if live_curr_th is not None else round(hist_min_raw, 4)
    hist_min = round(hist_min_raw, 4)
    threshold_aligned = (live_curr_th is None) or (live_curr_th <= hist_min_raw + 1e-6)

    # 2. Live Unassigned High-Rank Assets > historical_min
    cur.execute(
        """
        SELECT
            v.asset_id,
            v.original_filename,
            ROUND(v.score_normalized, 4),
            v.month,
            v.date_created_utc,
            ast.import_id,
            za.ZLATITUDE,
            za.ZLONGITUDE,
            COALESCE(za.ZKIND, 0),
            ROUND(COALESCE(za.ZDURATION, ze.ZDURATION, 0.0), 2),
            COALESCE(aaa.ZORIGINALWIDTH, za.ZWIDTH, 0),
            COALESCE(aaa.ZORIGINALHEIGHT, za.ZHEIGHT, 0),
            ROUND(COALESCE(ze.ZFPS, 0.0), 1),
            ROUND(COALESCE(aaa.ZORIGINALFILESIZE, 0) / 1048576.0, 2),
            COALESCE(aaa.ZORIGINALFILESIZE, 0),
            COALESCE(NULLIF(TRIM(ast.resolved_camera_model), ''), ze.ZCAMERAMODEL, ast.carrier_device, 'Unknown'),
            COALESCE(do.owner_name, 'Shared/Other'),
            COALESCE(za.ZDUPLICATEASSETVISIBILITYSTATE, 0)
        FROM ranked_assets_view v
        JOIN month_batches mb ON v.month = mb.month
        JOIN assets ast ON ast.asset_id = v.asset_id
        LEFT JOIN ZASSET za ON za.ZUUID = v.asset_id
        LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
        LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
        LEFT JOIN device_owners do ON do.camera_model = COALESCE(NULLIF(TRIM(ast.resolved_camera_model), ''), ast.carrier_device, ze.ZCAMERAMODEL)
            AND (do.start_date IS NULL OR do.start_date <= date(za.ZDATECREATED + 978307200, 'unixepoch'))
            AND (do.end_date IS NULL OR do.end_date >= date(za.ZDATECREATED + 978307200, 'unixepoch'))
        WHERE mb.status_code >= '600'
          AND (v.MomentsAlbumName IS NULL OR v.MomentsAlbumName = '')
          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
          AND v.score_normalized > ?
        ORDER BY v.score_normalized DESC
        """,
        (hist_min_raw,),
    )
    unassigned_rows = [r for r in cur.fetchall() if r[0] not in excluded_or_assigned_aids]

    cur.execute("SELECT DISTINCT album_name FROM moments WHERE parent_folder_name = 'Moments'")
    valid_moment_albums = {r[0] for r in cur.fetchall() if r[0]}

    moment_titles = _load_photos_moment_titles([r[0] for r in unassigned_rows])
    intake_dup_ids = _get_intake_duplicate_ids() if unassigned_rows else set()

    # Preload assigned assets index once for fast proximity matching
    assigned_by_import = {}
    assigned_with_gps = []
    assigned_all = []
    if unassigned_rows:
        cur.execute(
            """
            SELECT a.MomentsAlbumName, a.original_filename, a.date_created_utc, a.import_id,
                   za.ZLATITUDE, za.ZLONGITUDE
            FROM assets a
            LEFT JOIN ZASSET za ON a.asset_id = za.ZUUID
            WHERE a.MomentsAlbumName IS NOT NULL AND a.MomentsAlbumName != ''
              AND LOWER(a.MomentsAlbumName) NOT IN ('ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
              AND COALESCE(a.removed_from_source, 0) = 0
            """
        )
        for m_alb, m_fn, m_dt_str, imp_id, m_lat, m_lon in cur.fetchall():
            if valid_moment_albums and m_alb not in valid_moment_albums:
                continue
            m_dt = _parse_utc_dt(m_dt_str)
            if not m_dt:
                continue
            valid_gps = m_lat is not None and m_lon is not None and m_lat != -180.0 and m_lon != -180.0
            if imp_id:
                assigned_by_import.setdefault(imp_id, []).append(
                    (m_alb, m_fn, m_dt, m_lat if valid_gps else None, m_lon if valid_gps else None)
                )
            if valid_gps:
                assigned_with_gps.append((m_alb, m_dt, m_lat, m_lon))
            assigned_all.append((m_alb, m_dt))

    rules_map, refused_clusters, asset_splits = _load_grouping_rules_state(cur)
    grouped_moments = {}
    uncat_items = []
    guard_split_items = []

    # Pre-index GPS anchors per Apple Photos Moment Title so photos_gps_guard can detect
    # mixed same-day events (e.g., morning GPS-less Ski photos lumped into afternoon Beach Moment).
    moment_gps_points: dict[str, list[tuple[Optional[datetime], float, float]]] = {}
    gps_by_aid: dict[str, tuple[float, float]] = {}
    row_pre_meta: dict[str, tuple[str, str, Optional[str], Optional[str], Optional[datetime], bool]] = {}
    for row_tuple in unassigned_rows:
        aid = row_tuple[0]
        dt_utc_str = row_tuple[4]
        lat, lon = row_tuple[6], row_tuple[7]
        captured_str = _utc_to_local_str(dt_utc_str)
        captured_date = captured_str[:10] if captured_str != "—" else ((dt_utc_str or "")[:10] or row_tuple[3])
        m_title, m_subtitle = moment_titles.get(aid, (None, None))
        moment_parts = []
        if m_title:
            moment_parts.append(m_title.replace("\xa0", " ").strip())
        if m_subtitle:
            moment_parts.append(m_subtitle.replace("\xa0", " ").strip())
        suggested_new = f"{captured_date} - {' - '.join(moment_parts)}" if moment_parts else None
        raw_title = " - ".join(moment_parts) if moment_parts else None
        dt_target = _parse_utc_dt(dt_utc_str)
        has_gps = lat is not None and lon is not None and lat != -180.0 and lon != -180.0
        if has_gps:
            gps_by_aid[aid] = (float(lat), float(lon))
        row_pre_meta[aid] = (captured_str, captured_date, suggested_new, raw_title, dt_target, has_gps)
        if suggested_new and has_gps and aid not in asset_splits:
            moment_gps_points.setdefault(suggested_new, []).append((dt_target, float(lat), float(lon)))

    triage_aid_reasons: dict[str, str] = {}
    triage_stats: dict[str, dict] = {}
    if unassigned_rows and rules_map.get("misdated_duplicate_triage", True):
        triage_aid_reasons, triage_stats = _detect_misdated_duplicate_assets(
            cur,
            unassigned_rows,
            row_pre_meta,
            asset_splits,
            intake_dup_ids,
        )

    # Pick primary dense GPS sub-cluster for each suggested_new (in case GPS itself spans >5 km)
    moment_primary_anchors: dict[str, list[tuple[Optional[datetime], float, float]]] = {}
    for s_key, pts in moment_gps_points.items():
        best_cluster = pts
        if len(pts) > 1:
            best_count = -1
            for _dt, p_lat, p_lon in pts:
                near = [p for p in pts if _haversine_meters(p_lat, p_lon, p[1], p[2]) <= 5000.0]
                if len(near) > best_count:
                    best_count = len(near)
                    best_cluster = near
        moment_primary_anchors[s_key] = best_cluster

    def _add_asset_to_group(
        folder_key: str,
        group_type: str,
        rule_id: str,
        rule_reason: str,
        row_tuple: tuple,
        captured_str: str,
        suggested_new: Optional[str],
        best_album_name: Optional[str],
        best_reason: Optional[str],
        refused_from_group: Optional[str] = None,
    ) -> None:
        (
            aid, fn, score, month, dt_utc_str, imp_id, lat, lon,
            zkind, dur_sec, width, height, fps, size_mb, size_bytes, cam_model, owner_name, dup_state
        ) = row_tuple
        extra_notes = []
        if best_album_name:
            if folder_key == best_album_name:
                extra_notes.append(f"Match: {best_reason}")
            else:
                extra_notes.append(f'Nearest Existing: "{best_album_name}" [{best_reason}]')
        if suggested_new and folder_key.lower() != suggested_new.lower():
            extra_notes.append(f"Photos Moment: {suggested_new}")

        if folder_key not in grouped_moments:
            grouped_moments[folder_key] = {
                "orig_rank": 0,
                "folder": folder_key,
                "group_type": group_type,
                "rule_id": rule_id,
                "rule_label": _RULE_LABELS.get(rule_id, rule_id),
                "rule_reason": rule_reason,
                "refused_from_group": refused_from_group,
                "asset_count": 0,
                "score_span": f"{score:.4f}",
                "max_score": score,
                "min_score": score,
                "months": set(),
                "assets": [],
            }
        grp = grouped_moments[folder_key]
        grp["max_score"] = max(grp["max_score"], score)
        grp["min_score"] = min(grp["min_score"], score)
        grp["months"].add(month)
        is_vid = zkind == 1 or (fn or "").lower().endswith((".mov", ".mp4", ".m4v", ".avi", ".mpg"))
        is_intake_dup = aid in intake_dup_ids
        grp["assets"].append({
            "asset_id": aid,
            "original_filename": fn or "—",
            "score_normalized": float(score),
            "capture_timestamp": captured_str,
            "date_created_utc": dt_utc_str or captured_str,
            "month": month,
            "media_type": "video" if is_vid else "photo",
            "duration_sec": float(dur_sec or 0.0),
            "width": int(width or 0),
            "height": int(height or 0),
            "fps": float(fps or 0.0),
            "file_size_mb": float(size_mb or 0.0),
            "file_size_bytes": int(size_bytes or 0),
            "camera_model": cam_model or "Unknown",
            "primary_owner": owner_name or "Shared/Other",
            "assigned_moment": f"Proposed: {folder_key}",
            "notes": ", ".join(extra_notes) if extra_notes else rule_reason,
            "rule_id": rule_id,
            "rule_label": _RULE_LABELS.get(rule_id, rule_id),
            "duplicate_state": 1 if is_intake_dup else 0,
            "is_duplicate_copy": is_intake_dup,
        })

    for row_tuple in unassigned_rows:
        (
            aid, fn, score, month, dt_utc_str, imp_id, lat, lon,
            zkind, dur_sec, width, height, fps, size_mb, size_bytes, cam_model, owner_name, dup_state
        ) = row_tuple
        captured_str, captured_date, suggested_new, raw_title, dt_target, has_gps = row_pre_meta[aid]

        # Explicit user asset-level split/removal overrides take priority over automatic rules
        if aid in asset_splits:
            tgt_group, src_group = asset_splits[aid]
            if tgt_group == "__INDIVIDUAL__":
                ind_key = f"{captured_str} · {fn or aid[:8]}"
                if ind_key in grouped_moments:
                    ind_key = f"{ind_key} [{aid[:6]}]"
                _add_asset_to_group(
                    ind_key,
                    "Individual (Grouping Refused)",
                    "refused_cluster",
                    f"Removed from '{src_group or 'group'}'",
                    row_tuple,
                    captured_str,
                    suggested_new,
                    None,
                    None,
                    refused_from_group=src_group,
                )
            else:
                _add_asset_to_group(
                    tgt_group,
                    "Existing Moment Album" if tgt_group in valid_moment_albums else "Proposed New Moment",
                    "custom_split",
                    f"Manually split event{f' (from {src_group})' if src_group else ''}",
                    row_tuple,
                    captured_str,
                    suggested_new,
                    None,
                    None,
                    refused_from_group=src_group,
                )
            continue

        if aid in triage_aid_reasons:
            triage_folder = f"{captured_date} - Misdated / Duplicate Triage"
            st = triage_stats.get(triage_folder, {})
            summary_parts = []
            if st.get("zero_exif"):
                summary_parts.append(f"{st['zero_exif']} zero-EXIF (0000:00:00)")
            if st.get("recovery"):
                summary_parts.append(f"{st['recovery']} recovery/legacy names")
            if st.get("dup_copies"):
                summary_parts.append(f"{st['dup_copies']} dup copies")
            triage_group_reason = (
                f"Quarantined non-Moment triage ({', '.join(summary_parts)})"
                if summary_parts
                else "Misdated / duplicate import triage"
            )
            _add_asset_to_group(
                triage_folder,
                "Misdated / Duplicate Triage",
                "misdated_duplicate_triage",
                triage_group_reason,
                row_tuple,
                captured_str,
                suggested_new,
                None,
                None,
            )
            # Surface the asset-specific triage signal in notes rather than overwriting with group summary
            grouped_moments[triage_folder]["assets"][-1]["notes"] = triage_aid_reasons[aid]
            continue

        # Check Photos Moment GPS & Time Guard when Apple Photos Moment Title applies
        guard_reason = None
        effective_suggested = suggested_new if rules_map.get("photos_moment", True) else None
        if effective_suggested and rules_map.get("photos_gps_guard", True):
            anchor_pts = moment_primary_anchors.get(effective_suggested, [])
            if anchor_pts:
                if has_gps:
                    min_dist_m = min(_haversine_meters(float(lat), float(lon), a_lat, a_lon) for _dt, a_lat, a_lon in anchor_pts)
                    if min_dist_m > 5000.0:
                        guard_reason = f"GPS differs {min_dist_m / 1000.0:.1f} km from '{raw_title}'"
                        effective_suggested = None
                elif dt_target is not None:
                    dt_pts = [p[0] for p in anchor_pts if p[0] is not None]
                    if dt_pts:
                        min_gap_sec = min(abs((dt_target - a_dt).total_seconds()) for a_dt in dt_pts)
                        if min_gap_sec > 2 * 3600:
                            guard_reason = f"Missing GPS & {min_gap_sec / 3600.0:.1f}h apart from GPS-verified '{raw_title}'"
                            effective_suggested = None

        dt_target = _parse_utc_dt(dt_utc_str)
        best_album_name, best_reason = (None, None)
        if rules_map.get("existing_proximity", True):
            closest = _match_closest_existing_moment(
                fn, dt_target, imp_id, lat, lon, assigned_by_import, assigned_with_gps, assigned_all
            )
            best_album_name, best_reason = closest if closest else (None, None)

        reason_str = best_reason or ""
        is_tight_reason = bool(
            "inside event span" in reason_str
            or "s apart" in reason_str
            or "m apart" in reason_str
            or "h apart" in reason_str
        )
        is_tight_existing = bool(
            best_album_name and (
                is_tight_reason
                or (not effective_suggested and (not _is_dated_moment_album(best_album_name) or "GPS " in reason_str))
            )
        )
        if is_tight_existing:
            _add_asset_to_group(
                best_album_name,
                "Existing Moment Album",
                "existing_proximity",
                f"Existing Moment Proximity: {best_reason}",
                row_tuple,
                captured_str,
                suggested_new,
                best_album_name,
                best_reason,
            )
        elif effective_suggested:
            gtype = "Existing Moment Album" if effective_suggested in valid_moment_albums else "Proposed New Moment"
            _add_asset_to_group(
                effective_suggested,
                gtype,
                "photos_moment",
                f"Apple Photos Moment Title match ('{effective_suggested}')",
                row_tuple,
                captured_str,
                suggested_new,
                best_album_name,
                best_reason,
            )
        elif guard_reason:
            guard_split_items.append((row_tuple, captured_str, captured_date, dt_target, suggested_new, raw_title, guard_reason, best_album_name, best_reason))
        elif best_album_name:
            _add_asset_to_group(
                best_album_name,
                "Existing Moment Album",
                "existing_proximity",
                f"Existing Moment Proximity: {best_reason}",
                row_tuple,
                captured_str,
                suggested_new,
                best_album_name,
                best_reason,
            )
        else:
            uncat_items.append((row_tuple, captured_str, captured_date, dt_target, suggested_new, best_album_name, best_reason))

    # Group guard-split assets into contiguous <=2h sub-events so separated morning/evening
    # shots never stay lumped into the GPS-verified location Moment or merge with unrelated times.
    if guard_split_items:
        by_src: dict[tuple[str, str], list[tuple]] = {}
        for item in sorted(guard_split_items, key=lambda x: (x[2], x[3] or datetime.max, x[0][1] or "")):
            by_src.setdefault((item[2], item[5] or "Event"), []).append(item)
        for (cdate, rtitle), items in by_src.items():
            sub_blocks: list[list[tuple]] = []
            cur_block: list[tuple] = []
            prev_bdt = None
            for item in items:
                bdt = item[3]
                if cur_block and (bdt is None or prev_bdt is None or abs((bdt - prev_bdt).total_seconds()) > 2 * 3600):
                    sub_blocks.append(cur_block)
                    cur_block = []
                cur_block.append(item)
                prev_bdt = bdt
            if cur_block:
                sub_blocks.append(cur_block)

            multi_block = len(sub_blocks) > 1
            for blk in sub_blocks:
                hhmm = blk[0][1][11:16] if len(blk[0][1]) >= 16 else ""
                time_tag = f" {hhmm}" if (multi_block and hhmm) else ""
                blk_folder = f"{cdate}{time_tag} - Separate Event (from {rtitle})"
                for r_t, cs, _cd, _dt_t, sn, _rt, gr, ba, br in blk:
                    _add_asset_to_group(
                        blk_folder,
                        "Separate Event (GPS/Time Guard)",
                        "photos_gps_guard",
                        gr,
                        r_t,
                        cs,
                        sn,
                        ba,
                        br,
                    )

    # Rule 3 & Rule 4 for remaining uncategorized assets
    session_claimed_aids: set[str] = set()
    if uncat_items and rules_map.get("time_gps_session", False):
        uncat_sorted = sorted(
            uncat_items,
            key=lambda x: (x[3] or datetime.max, x[0][1] or ""),
        )
        sessions: list[list[tuple]] = []
        current_sess: list[tuple] = []
        prev_dt = None
        prev_lat = None
        prev_lon = None
        for item in uncat_sorted:
            r_t, _cs, _cd, dt_t, _sn, _ba, _br = item
            a_lat, a_lon = r_t[6], r_t[7]
            has_curr_gps = a_lat is not None and a_lon is not None and a_lat != -180.0 and a_lon != -180.0
            has_prev_gps = prev_lat is not None and prev_lon is not None and prev_lat != -180.0 and prev_lon != -180.0
            split_needed = False
            if not current_sess:
                split_needed = True
            elif dt_t is None or prev_dt is None:
                split_needed = True
            elif abs((dt_t - prev_dt).total_seconds()) > 2 * 3600:
                split_needed = True
            elif has_curr_gps and has_prev_gps and _haversine_meters(a_lat, a_lon, prev_lat, prev_lon) > 500.0:
                split_needed = True

            if split_needed and current_sess:
                sessions.append(current_sess)
                current_sess = []
            current_sess.append(item)
            prev_dt = dt_t
            if has_curr_gps:
                prev_lat, prev_lon = a_lat, a_lon
        if current_sess:
            sessions.append(current_sess)

        for sess in sessions:
            if len(sess) < 2:
                continue
            first_row, first_cs, first_cd, _fdt, _sn, _ba, _br = sess[0]
            hhmm = first_cs[11:16] if len(first_cs) >= 16 else "00:00"
            sess_key = f"{first_cd} {hhmm} - Session ({first_row[3]})"
            for r_t, cs, _cd, _dt_t, sn, ba, br in sess:
                session_claimed_aids.add(r_t[0])
                _add_asset_to_group(
                    sess_key,
                    "Time/GPS Session",
                    "time_gps_session",
                    f"Captured within ≤2h & ≤500m GPS ({len(sess)} assets)",
                    r_t,
                    cs,
                    sn,
                    ba,
                    br,
                )

    for row_tuple, captured_str, captured_date, _dt_t, suggested_new, best_album_name, best_reason in uncat_items:
        aid, fn, _score, month = row_tuple[0], row_tuple[1], row_tuple[2], row_tuple[3]
        if aid in session_claimed_aids:
            continue
        if rules_map.get("same_date", True):
            _add_asset_to_group(
                f"{captured_date} - Uncategorized ({month})",
                "Date Cluster (Needs Moment Name)",
                "same_date",
                f"Same capture date fallback ({captured_date})",
                row_tuple,
                captured_str,
                suggested_new,
                best_album_name,
                best_reason,
            )
        else:
            ind_key = f"{captured_str} · {fn or aid[:8]}"
            if ind_key in grouped_moments:
                ind_key = f"{ind_key} [{aid[:6]}]"
            _add_asset_to_group(
                ind_key,
                "Individual Asset (Ungrouped)",
                "ungrouped",
                "Same-Date fallback rule refused — kept individual",
                row_tuple,
                captured_str,
                suggested_new,
                best_album_name,
                best_reason,
            )

    if grouped_moments and rules_map.get("multiday_gps", True):
        cur.execute(
            """
            SELECT AVG(za.ZLATITUDE), AVG(za.ZLONGITUDE)
            FROM ZASSET za
            JOIN assets a ON a.asset_id = za.ZUUID
            WHERE za.ZLATITUDE IS NOT NULL AND za.ZLONGITUDE IS NOT NULL
              AND za.ZLATITUDE != -180.0 AND za.ZLONGITUDE != -180.0
              AND COALESCE(a.removed_from_source, 0) = 0
            GROUP BY ROUND(za.ZLATITUDE, 2), ROUND(za.ZLONGITUDE, 2)
            HAVING COUNT(DISTINCT substr(a.date_created_utc, 1, 10)) >= 80
            """
        )
        home_gps_centroids = [(float(r[0]), float(r[1])) for r in cur.fetchall()]
        grouped_moments = _apply_multiday_gps_rule(
            grouped_moments,
            row_pre_meta,
            gps_by_aid,
            home_gps_centroids,
        )

    # Apply explicit per-cluster refusals: break refused multi-asset clusters into individual items
    if refused_clusters:
        final_grouped = {}
        for folder_key, grp in grouped_moments.items():
            if folder_key in refused_clusters and len(grp["assets"]) > 1:
                for asset in grp["assets"]:
                    ind_key = f"{asset['capture_timestamp']} · {asset['original_filename']}"
                    if ind_key in final_grouped:
                        ind_key = f"{ind_key} [{asset['asset_id'][:6]}]"
                    sc = float(asset["score_normalized"])
                    asset_copy = {
                        **asset,
                        "assigned_moment": f"Ungrouped (Refused: {folder_key})",
                        "rule_id": "refused_cluster",
                        "rule_label": _RULE_LABELS["refused_cluster"],
                        "notes": f"Grouping refused for '{folder_key}'" + (f" · {asset['notes']}" if asset.get("notes") else ""),
                    }
                    final_grouped[ind_key] = {
                        "orig_rank": 0,
                        "folder": ind_key,
                        "group_type": "Individual (Grouping Refused)",
                        "rule_id": "refused_cluster",
                        "rule_label": _RULE_LABELS["refused_cluster"],
                        "rule_reason": f"User refused grouping rule for '{folder_key}'",
                        "refused_from_group": folder_key,
                        "asset_count": 1,
                        "score_span": f"{sc:.4f}",
                        "max_score": sc,
                        "min_score": sc,
                        "months": {asset["month"]},
                        "assets": [asset_copy],
                    }
            else:
                final_grouped[folder_key] = grp
        grouped_moments = final_grouped

    # Rank clusters cleanly and compute per-rule telemetry
    rule_cluster_counts: dict[str, int] = {}
    rule_asset_counts: dict[str, int] = {}
    clusters_by_score = sorted(
        grouped_moments.values(),
        key=lambda g: (-g["max_score"], -len(g["assets"]), g["folder"]),
    )
    unassigned_clusters = []
    for idx, grp in enumerate(clusters_by_score, 1):
        cnt = len(grp["assets"])
        grp["orig_rank"] = idx
        grp["asset_count"] = cnt
        grp["duplicate_copy_count"] = sum(1 for a in grp["assets"] if a.get("is_duplicate_copy"))
        grp["unique_count"] = max(0, cnt - grp["duplicate_copy_count"])
        grp["months"] = ", ".join(sorted(grp["months"]))
        grp["score_span"] = f"{grp['max_score']:.4f}" if cnt == 1 else f"{grp['max_score']:.4f} .. {grp['min_score']:.4f}"
        rid = grp.get("rule_id") or "same_date"
        rule_cluster_counts[rid] = rule_cluster_counts.get(rid, 0) + 1
        rule_asset_counts[rid] = rule_asset_counts.get(rid, 0) + cnt
        unassigned_clusters.append(grp)
    unassigned_clusters.sort(
        key=lambda g: (
            2 if g["unique_count"] == 0 else (1 if g.get("rule_id") == "misdated_duplicate_triage" else 0),
            -g["unique_count"],
            -len(g["assets"]),
            -g["max_score"],
            g["folder"],
        )
    )

    threshold_driver = None
    if not threshold_aligned and unassigned_clusters:
        for pos_idx, grp in enumerate(unassigned_clusters, 1):
            matched_asset = (
                next((a for a in grp["assets"] if a.get("asset_id") == live_curr_th_aid), None)
                if live_curr_th_aid
                else None
            )
            if matched_asset:
                threshold_driver = {
                    "folder": grp["folder"],
                    "position": pos_idx,
                    "asset_id": live_curr_th_aid,
                    "filename": matched_asset.get("original_filename") or "",
                    "score": round(live_curr_th, 4) if live_curr_th is not None else curr_thresh,
                    "unique_count": grp["unique_count"],
                    "asset_count": grp["asset_count"],
                    "rule_id": grp.get("rule_id") or "",
                }
                break

    custom_split_groups = sorted({tgt for tgt, _src in asset_splits.values() if tgt and tgt != "__INDIVIDUAL__"})
    grouping_rules_payload = {
        "rules": [
            {
                "id": r["id"],
                "priority": r["priority"],
                "name": r["name"],
                "description": r["description"],
                "enabled": bool(rules_map.get(r["id"], r["default_enabled"])),
                "cluster_count": rule_cluster_counts.get(r["id"], 0),
                "asset_count": rule_asset_counts.get(r["id"], 0),
            }
            for r in DEFAULT_GROUPING_RULES
        ],
        "refused_clusters": sorted(refused_clusters),
        "custom_split_groups": custom_split_groups,
        "ungrouped_count": rule_asset_counts.get("ungrouped", 0) + rule_asset_counts.get("refused_cluster", 0),
    }

    # 3. Qualified Moment Stats -> needs_sync_moments + actionable/disjoint recommendations
    cur.execute(
        """
        SELECT moa.album_name, moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE (
            moa.full_path LIKE 'Media Organizer on LaCie/ToBeCurated/%'
            OR LOWER(COALESCE(moa.parent_folder_name, '')) = 'tobecurated'
        )
          AND LOWER(moa.album_name) NOT IN ('skippublishing', 'ignore', 'topscore excluded', 'highrated assets')
        """
    )
    tbc_aids_by_album: dict[str, set[str]] = {}
    tbc_aids = set()
    for alb_name, aid in cur.fetchall():
        tbc_aids.add(aid)
        if alb_name:
            tbc_aids_by_album.setdefault(alb_name.strip(), set()).add(aid)

    cur.execute(
        """
        SELECT moa.album_name, moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE (
            moa.full_path LIKE 'Media Organizer on LaCie/Curated/%'
            OR moa.full_path LIKE 'Media Organizer on LaCie/Published/%'
            OR LOWER(COALESCE(moa.parent_folder_name, '')) IN ('curated', 'published')
        )
          AND LOWER(moa.album_name) NOT IN ('skippublishing', 'ignore', 'topscore excluded', 'highrated assets')
        """
    )
    curated_aids_by_album = {}
    curated_aids_all = set()
    for alb_name, aid in cur.fetchall():
        curated_aids_all.add(aid)
        if alb_name:
            curated_aids_by_album.setdefault(alb_name.strip(), set()).add(aid)

    cur.execute(
        """
        SELECT p.asset_uuid, p.moment_name
        FROM publications p
        LEFT JOIN curated_moments cm
          ON TRIM(LOWER(cm.moment_name)) = TRIM(LOWER(p.moment_name))
        WHERE LOWER(COALESCE(cm.memory_stage, '')) != 'deleted'
        """
    )
    published_assets_by_moment = {}
    published_aids_all = set()
    for aid, mom_name in cur.fetchall():
        published_aids_all.add(aid)
        if mom_name:
            published_assets_by_moment.setdefault(mom_name, set()).add(aid)

    cur.execute(
        """
        SELECT moment_name, memory_stage, COALESCE(curated_count, 0),
               COALESCE(photos_to_be_curated_exists, 0), COALESCE(photos_curated_exists, 0)
        FROM curated_moments
        """
    )
    cm_meta = {
        r[0]: {
            "stage": r[1] or "M100",
            "curated_count": r[2],
            "tbc_exists": bool(r[3]),
            "curated_exists": bool(r[4]),
        }
        for r in cur.fetchall()
    }

    cur.execute(
        """
        SELECT
            p.moment_name,
            MAX(p.published_at_utc),
            COUNT(DISTINCT p.asset_uuid),
            AVG(v.score_normalized),
            MIN(v.score_normalized),
            MAX(v.score_normalized)
        FROM publications p
        LEFT JOIN curated_moments cm
          ON TRIM(LOWER(cm.moment_name)) = TRIM(LOWER(p.moment_name))
        LEFT JOIN ranked_assets_view v ON v.asset_id = p.asset_uuid
        WHERE LOWER(COALESCE(cm.memory_stage, '')) != 'deleted'
        GROUP BY p.moment_name
        """
    )
    pub_info = {
        r[0]: {
            "last_pub_utc": r[1],
            "pub_count": r[2] or 0,
            "pub_avg": r[3],
            "pub_min": r[4],
            "pub_max": r[5],
        }
        for r in cur.fetchall()
    }

    cur.execute(
        """
        SELECT
            v.asset_id,
            v.MomentsAlbumName,
            v.score_normalized,
            v.original_filename,
            v.date_created_utc
        FROM ranked_assets_view v
        JOIN month_batches mb ON v.month = mb.month
        WHERE mb.status_code >= '600'
          AND v.MomentsAlbumName IS NOT NULL AND v.MomentsAlbumName != ''
          AND LOWER(v.MomentsAlbumName) NOT IN ('skippublishing', 'ignore', 'topscore excluded', 'highrated assets')
          AND v.score_normalized > ?
        ORDER BY v.score_normalized DESC
        """,
        (hist_min_raw,),
    )
    moments_data = {}
    for aid, m_name, sc, fn, dt_str in cur.fetchall():
        if aid in excluded_aids:
            continue
        md = moments_data.setdefault(
            m_name,
            {
                "total_qualified": 0,
                "proposed_count": 0,
                "curated_count": 0,
                "unpublished_scores": [],
                "curated_unpublished": [],
                "qualified_aids": [],
                "all_dates": [],
            },
        )
        md["total_qualified"] += 1
        md["qualified_aids"].append(aid)
        in_tbc = aid in tbc_aids
        in_cur = aid in curated_aids_by_album.get(m_name.strip(), set()) or aid in curated_aids_all
        if in_tbc:
            md["proposed_count"] += 1
        if in_cur:
            md["curated_count"] += 1
        is_pub = aid in published_assets_by_moment.get(m_name, set()) or aid in published_aids_all
        if not is_pub and sc is not None:
            md["unpublished_scores"].append(float(sc))
            if in_cur:
                base_name = os.path.splitext(fn or "")[0]
                md["curated_unpublished"].append((aid, base_name, float(sc)))
        dt_val = _parse_utc_dt(dt_str)
        if dt_val:
            md["all_dates"].append(dt_val)

    # Compute needs_sync_moments, ranked_moments (CLI Step 2 simulation), recommendations, and disjoint moments
    needs_sync_moments = []
    ranked_moments_sim = []
    pending_publishing_entries = []
    moment_midpoints = {}
    lacie_mounted = _safe_is_dir(_m.CURATED_LACIE_DIR)
    pub_lacie_mounted_m = _safe_is_dir(_get_published_lacie_dir())
    now_local = datetime.now()
    for name, md in moments_data.items():
        if md["all_dates"]:
            timestamps = sorted(d.timestamp() for d in md["all_dates"])
            mid_ts = (timestamps[0] + timestamps[-1]) / 2.0
            moment_midpoints[name] = {
                "mid": datetime.fromtimestamp(mid_ts),
                "count": md["total_qualified"],
            }

        cm = cm_meta.get(name, {})
        stage = cm.get("stage", "M100")
        if str(stage).strip().lower() == "deleted":
            continue
        p_info = pub_info.get(name, {})
        pub_count = p_info.get("pub_count", 0)
        last_pub_raw = p_info.get("last_pub_utc")
        unpub = md["unpublished_scores"]
        avg_score = sum(unpub) / len(unpub) if unpub else 0.0
        min_score = min(unpub) if unpub else 0.0
        max_score = max(unpub) if unpub else 0.0
        rank_score = avg_score * math.log(md["total_qualified"] + 1)

        name_stripped = name.strip()
        tbc_album_aids = tbc_aids_by_album.get(name_stripped, set())
        tbc_count = len(tbc_album_aids) if tbc_album_aids else md["proposed_count"]
        to_be_curated_exists = bool((tbc_count > 0) or (cm.get("tbc_exists") and not tbc_aids_by_album))
        curated_album_aids = curated_aids_by_album.get(name_stripped, set())
        curated_exists = bool(cm.get("curated_exists") or md["curated_count"] > 0 or curated_album_aids)

        fs_bases: set[str] = set()
        fs_curated_exists = False
        pub_lacie_dir = _get_published_lacie_dir()
        if lacie_mounted or pub_lacie_mounted_m:
            for cand_dir in (
                _m.CURATED_LACIE_DIR / name,
                _m.CURATED_LACIE_DIR / name_stripped,
                pub_lacie_dir / name,
                pub_lacie_dir / name_stripped,
            ):
                if _safe_is_dir(cand_dir):
                    fs_curated_exists = True
                    try:
                        with os.scandir(cand_dir) as it_dir:
                            for entry in it_dir:
                                if entry.is_file() and not entry.name.startswith("."):
                                    fs_bases.add(os.path.splitext(entry.name)[0].lower())
                    except OSError:
                        pass
        fs_count = len(fs_bases)

        if stage == "M500" or (pub_count >= md["total_qualified"] and md["total_qualified"] > 0):
            display_stage = "M500"
        elif stage == "M450" or pub_count > 0:
            display_stage = "M450"
        elif stage == "M400" or fs_curated_exists:
            display_stage = "M400"
        elif curated_exists:
            display_stage = "M300"
        elif to_be_curated_exists:
            display_stage = "M200"
        else:
            display_stage = "M100"

        if curated_exists and fs_curated_exists:
            if curated_album_aids and fs_count > 0 and len(curated_album_aids) != fs_count:
                curated_str = f"🔄 Export ({fs_count}/{len(curated_album_aids)})"
            else:
                curated_str = "✅ Yes"
        elif curated_exists and not fs_curated_exists:
            curated_str = "📁 Needs Folder" if lacie_mounted else "📁 Curated (LaCie offline)"
        elif not curated_exists and fs_curated_exists:
            curated_str = "📁 Local Only"
        else:
            curated_str = "❌ No"

        if fs_count > 0:
            assets_display = fs_count
        elif curated_album_aids:
            assets_display = len(curated_album_aids)
        elif cm.get("curated_count", 0) > 0:
            assets_display = cm["curated_count"]
        elif md["curated_count"] > 0:
            assets_display = md["curated_count"]
        else:
            assets_display = md["total_qualified"]

        too_recent = False
        days_remaining = 0
        last_pub_str = "—"
        if last_pub_raw:
            pub_dt = _parse_utc_dt(last_pub_raw)
            if pub_dt:
                diff = now_local - pub_dt
                if diff.days < 30:
                    too_recent = True
                    days_remaining = max(1, 30 - diff.days)
                last_pub_str = pub_dt.strftime("%Y-%m-%d %H:%M")
            else:
                last_pub_str = str(last_pub_raw)[:16]

        effective_curated_cnt = max(md["curated_count"], fs_count if fs_curated_exists else 0)
        has_unpublished = bool((fs_curated_exists or not lacie_mounted) and effective_curated_cnt > 0 and effective_curated_cnt > pub_count)
        if not has_unpublished:
            can_publish_str = "❌ No"
            can_publish_ok = False
        elif too_recent:
            can_publish_str = f"❌ (in {days_remaining}d)"
            can_publish_ok = False
        else:
            can_publish_str = "✅ Yes"
            can_publish_ok = True

        needs_update = (md["proposed_count"] + md["curated_count"]) < md["total_qualified"]
        if needs_update and to_be_curated_exists:
            to_be_curated_str = "🔄 Update needed"
        elif to_be_curated_exists:
            to_be_curated_str = "✅ Yes"
        else:
            to_be_curated_str = "❌ No"

        if pub_count == 0:
            published_str = "❌ No"
        elif pub_count >= md["total_qualified"] or (stage == "M500" and pub_count >= md["curated_count"]):
            published_str = "✅ Yes"
        else:
            published_str = f"🔄 Part ({pub_count})"

        pub_avg = p_info.get("pub_avg")
        pub_min = p_info.get("pub_min")
        pub_max = p_info.get("pub_max")

        ranked_moments_sim.append({
            "no": 0,
            "moment_name": name,
            "display_stage": display_stage,
            "rank_score": round(rank_score, 4),
            "avg_score": round(avg_score, 4),
            "min_score": round(min_score, 4),
            "max_score": round(max_score, 4),
            "total_qualified": md["total_qualified"],
            "proposed_count": md["proposed_count"],
            "curated_count": md["curated_count"],
            "assets_display": assets_display,
            "pub_count": pub_count,
            "pub_avg_str": f"{pub_avg:.4f}" if pub_avg is not None else "—",
            "pub_range_str": f"{pub_min:.4f} - {pub_max:.4f}" if pub_min is not None and pub_max is not None else "—",
            "to_be_curated_exists": to_be_curated_exists,
            "to_be_curated_count": tbc_count,
            "to_be_curated_str": to_be_curated_str,
            "curated_str": curated_str,
            "published_str": published_str,
            "can_publish_str": can_publish_str,
            "last_pub_str": last_pub_str,
            "needs_update": needs_update,
        })

        if display_stage in ("M400", "M450"):
            cur_unpub_rows = sorted(md["curated_unpublished"], key=lambda r: (-r[2], r[1]))
            if fs_curated_exists and fs_bases:
                valid_pending = [r for r in cur_unpub_rows if r[1].lower() in fs_bases]
            else:
                valid_pending = cur_unpub_rows
            pending_cnt = len(valid_pending)
            if pending_cnt > 0:
                propose_cnt = pending_cnt if pending_cnt < 9 else min(9, math.ceil(pending_cnt / 4))
                top_prop = valid_pending[:propose_cnt]
                prop_scores = [round(r[2], 4) for r in top_prop]
                avg_prop = sum(prop_scores) / len(prop_scores) if prop_scores else 0.0
                propose_str = f"All ({pending_cnt})" if pending_cnt < 9 else f"{propose_cnt} (1/4 of {pending_cnt})"
                pending_publishing_entries.append({
                    "moment_name": name,
                    "display_stage": display_stage,
                    "avg_proposed": round(avg_prop, 4),
                    "curated": fs_count if fs_count > 0 else (pending_cnt + pub_count),
                    "published": pub_count,
                    "pending": pending_cnt,
                    "propose": propose_cnt,
                    "propose_str": propose_str,
                    "can_publish_str": can_publish_str,
                    "can_publish_ok": can_publish_ok,
                    "to_be_curated_exists": to_be_curated_exists,
                    "to_be_curated_count": tbc_count,
                    "total_qualified": md["total_qualified"],
                    "proposed_scores": prop_scores,
                    "proposed_filenames": [r[1] for r in top_prop if r[1]],
                })

        if needs_update:
            needs_sync_moments.append({
                "idx": 0,
                "moment_name": name,
                "stage": display_stage,
                "rank_score": round(rank_score, 4),
                "avg_score": round(avg_score, 4),
                "assets": md["total_qualified"],
                "published": str(pub_count) if pub_count > 0 else "—",
                "action": "Sync Option [1] to ToBeCurated",
            })

    needs_sync_moments.sort(key=lambda x: -x["rank_score"])
    for idx, m in enumerate(needs_sync_moments, 1):
        m["idx"] = idx

    # Actionable & Disjoint publishing recommendations
    tag_status_by_lc, tagged_aids = _load_moment_tagging_status_map(cur)

    actionable_recs = []
    disjoint_recs = []
    now_local = datetime.now()
    for name, md in moments_data.items():
        cm = cm_meta.get(name, {})
        p_info = pub_info.get(name, {})
        pub_count = p_info.get("pub_count", 0)
        last_pub_raw = p_info.get("last_pub_utc")
        cur_files_cnt = max(cm.get("curated_count", 0), md["curated_count"], len(curated_aids_by_album.get(name.strip(), ())))
        t_info = tag_status_by_lc.get(name.strip().lower())

        if md["total_qualified"] < 2 and pub_count == 0:
            # Find nearest moment with >= 2 assets
            merge_hint = "Merge candidate (<2 assets)"
            best_other = None
            if name in moment_midpoints:
                t_mid = moment_midpoints[name]["mid"]
                best_diff = None
                for other_name, o_info in moment_midpoints.items():
                    if other_name == name or o_info["count"] < 2:
                        continue
                    diff_days = (o_info["mid"] - t_mid).total_seconds() / 86400.0
                    if best_diff is None or abs(diff_days) < abs(best_diff):
                        best_diff = diff_days
                        best_other = other_name
                if best_other is not None:
                    days_int = round(abs(best_diff))
                    rel = f"+{days_int}d" if best_diff > 0 else (f"-{days_int}d" if best_diff < 0 else "0d")
                    merge_hint = f"💡 Suggest merge with: '{best_other}' ({rel})"

            qual_aids_list = list(md.get("qualified_aids") or [])
            is_tagged = bool(t_info) or any(aid in tagged_aids for aid in qual_aids_list)
            unpub = md["unpublished_scores"]
            disjoint_recs.append({
                "moment_name": name,
                "avg_score": round(sum(unpub) / len(unpub), 4) if unpub else 0.0,
                "files": md["total_qualified"],
                "published": str(pub_count) if pub_count > 0 else "0",
                "recommended": 0,
                "action": "Disjoint: Merge needed (<2 assets)",
                "details": merge_hint,
                "suggested_target": best_other or "",
                "asset_ids": qual_aids_list,
                "is_tagged": is_tagged,
                "paradigm_confirmed": bool(t_info and t_info.get("paradigm_confirmed")),
                "tag_summary": (t_info or {}).get("tag_summary", ""),
            })
            continue

        if not (cm.get("curated_exists") or md["curated_count"] > 0):
            continue

        too_recent = False
        if last_pub_raw:
            pub_dt = _parse_utc_dt(last_pub_raw)
            if pub_dt and (now_local - pub_dt).days < 30:
                too_recent = True
        if too_recent or cur_files_cnt <= pub_count:
            continue

        # Curated unpublished assets ready to publish
        cur_unpub = sorted(md["curated_unpublished"], key=lambda x: (-x[2], x[1]))
        if not cur_unpub:
            continue

        rec_batch = cur_unpub[:9]
        rec_avg = sum(x[2] for x in rec_batch) / len(rec_batch)
        if pub_count == 0:
            if cur_files_cnt <= 9:
                action = "Publish Whole Album"
            else:
                action = f"Publish Top 9 Assets (out of {cur_files_cnt})"
        else:
            action = f"Republish: Next {len(rec_batch)} Assets (regulation passed)"

        bases = [x[1] for x in rec_batch if x[1]]
        if len(bases) <= 5:
            details_str = ", ".join(bases)
        else:
            details_str = ", ".join(bases[:4]) + f" (+{len(bases) - 4} more)"

        rec_tagged = bool(t_info) or any(x[0] in tagged_aids for x in md.get("curated_unpublished") or [])
        sim_row = next((r for r in ranked_moments_sim if r["moment_name"] == name), None)
        actionable_recs.append({
            "idx": 0,
            "moment_name": name,
            "avg_score": round(rec_avg, 4),
            "files": cur_files_cnt,
            "published": str(pub_count),
            "recommended": len(rec_batch),
            "action": action,
            "details": details_str or "—",
            "display_stage": sim_row["display_stage"] if sim_row else "M400",
            "to_be_curated_exists": sim_row["to_be_curated_exists"] if sim_row else False,
            "to_be_curated_count": sim_row["to_be_curated_count"] if sim_row else 0,
            "to_be_curated_str": sim_row["to_be_curated_str"] if sim_row else "❌ No",
            "curated_str": sim_row["curated_str"] if sim_row else "❌ No",
            "published_str": sim_row["published_str"] if sim_row else "❌ No",
            "can_publish_str": sim_row["can_publish_str"] if sim_row else "✅ Yes",
            "is_tagged": rec_tagged,
            "paradigm_confirmed": bool(t_info and t_info.get("paradigm_confirmed")),
            "tag_summary": (t_info or {}).get("tag_summary", ""),
        })

    actionable_recs.sort(key=lambda x: -x["avg_score"])
    for idx, rec in enumerate(actionable_recs, 1):
        rec["idx"] = idx
    disjoint_recs.sort(key=lambda x: (1 if x.get("is_tagged") else 0, -x["avg_score"]))

    cli_step2_sim = _build_cli_step2_simulation(
        ranked_moments_sim,
        pending_publishing_entries,
        threshold_aligned=threshold_aligned,
        needs_sync_count=len(needs_sync_moments),
        unassigned_count=sum(len(c["assets"]) for c in unassigned_clusters),
        lacie_mounted=lacie_mounted,
    )

    return {
        "threshold_aligned": threshold_aligned,
        "current_threshold": curr_thresh,
        "historical_min": hist_min,
        "last_checked_utc": last_th_utc,
        "threshold_driver": threshold_driver,
        "actionable_recs": actionable_recs,
        "disjoint_recs": disjoint_recs,
        "needs_sync_moments": needs_sync_moments,
        "unassigned_clusters": unassigned_clusters,
        "grouping_rules": grouping_rules_payload,
        "cli_step2_sim": cli_step2_sim,
    }

