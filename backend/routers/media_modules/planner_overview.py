"""Planner Mode [B] & [M] Overview, Month Selection & Batch Actions endpoints."""

import calendar
import importlib
import sqlite3
import subprocess
import sys
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter
from backend.config import BASE_DIR

router = APIRouter()

from backend.routers.media_modules.media_core import (
    MonthSelectionCreateEmptyRequest,
    PlannerBatchActionRequest,
    media_facade as _media_mod,
)
from backend.routers.media_modules.mode_m_dedup import (  # noqa: E402,F401
    _allocate_synthetic_album_pk,
    _bulk_insert_album_asset_rows_if_missing,
    _detect_duplicates_for_asset_list,
    _get_intake_duplicate_ids,
    _insert_album_asset_row_if_missing,
    _intake_dedup_cache,
)


@router.post("/devices/split-iphone7")
def split_iphone7_devices_endpoint(force: bool = True):
    """Split shared 'iPhone 7' assets into 'iPhone 7 (Niki)' and 'iPhone 7 (Benny)' in media_organizer.db."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            return _media_mod._ensure_iphone7_device_split(conn, cur, force=force)
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _enrich_batch_candidates_with_devices(cur, candidates):
    """Enrich candidate month batch dicts with device counts and active family device coverage comparison."""
    if not candidates:
        return
    months = [c["month"] for c in candidates if c.get("month")]
    if not months:
        return

    try:
        _media_mod._ensure_iphone7_device_split(cur.connection, cur, force=False)
        # Camera model aliases (e.g. 'Samsung SCH-I800' -> 'SCH-I800')
        cur.execute("SELECT camera_model, notes FROM device_owners WHERE notes LIKE 'Alias for %'")
        aliases = {}
        for alias_cam, notes in cur.fetchall():
            target = notes.split("Alias for ")[-1].strip()
            aliases[alias_cam] = target
            aliases[target] = alias_cam

        # All device ownership intervals with family status
        cur.execute("""
            SELECT d.camera_model, d.owner_name, d.start_date, d.end_date, COALESCE(o.is_family, 0), d.notes
            FROM device_owners d
            LEFT JOIN owners o ON d.owner_name = o.name
            WHERE (d.notes IS NULL OR (d.notes NOT LIKE 'Alias for %' AND d.notes NOT LIKE '%(trimmed)%'))
            ORDER BY d.owner_name, d.camera_model
        """)
        all_device_owners = cur.fetchall()

        # Query actual camera models and asset counts for candidate months
        ph = ",".join("?" for _ in months)
        cur.execute(f"""
            SELECT a.month, COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), zea.ZCAMERAMODEL, 'Unknown') as camera_model, COUNT(*) as cnt
            FROM assets a
            JOIN ZASSET za ON a.asset_id = za.ZUUID
            LEFT JOIN ZEXTENDEDATTRIBUTES zea ON za.ZEXTENDEDATTRIBUTES = zea.Z_PK
            WHERE a.month IN ({ph})
            GROUP BY a.month, COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), zea.ZCAMERAMODEL, 'Unknown')
            ORDER BY a.month DESC, cnt DESC
        """, months)
        batch_device_rows = cur.fetchall()

        devices_by_month = {}
        for mo, cam, cnt in batch_device_rows:
            devices_by_month.setdefault(mo, []).append((cam, cnt))

        for item in candidates:
            m = item.get("month")
            if not m:
                continue

            m_start = f"{m}-01"
            try:
                y, mon = map(int, m.split("-"))
                _, last_day = calendar.monthrange(y, mon)
                m_end = f"{y}-{mon:02d}-{last_day:02d}"
            except Exception:
                m_end = f"{m}-31"

            active_fam_dict = {}
            device_to_owner = {}
            for cam, owner, s_date, e_date, is_fam, notes in all_device_owners:
                starts_before = (s_date is None or s_date <= m_end)
                ends_after = (e_date is None or e_date >= m_start)
                if starts_before and ends_after:
                    if is_fam == 1:
                        active_fam_dict[cam] = owner
                    if cam not in device_to_owner:
                        device_to_owner[cam] = (owner, bool(is_fam))

            b_devs = devices_by_month.get(m, [])
            b_models = {cam: cnt for cam, cnt in b_devs}

            matched_family = []
            missing_family = []
            accounted_models = set()

            for fam_cam, fam_owner in active_fam_dict.items():
                found_cam = None
                count = 0
                if fam_cam in b_models:
                    found_cam = fam_cam
                    count = b_models[fam_cam]
                elif aliases.get(fam_cam) in b_models:
                    found_cam = aliases.get(fam_cam)
                    count = b_models[found_cam]

                if found_cam:
                    matched_family.append({
                        "camera_model": fam_cam,
                        "owner_name": fam_owner,
                        "count": count
                    })
                    accounted_models.add(found_cam)
                else:
                    missing_family.append({
                        "camera_model": fam_cam,
                        "owner_name": fam_owner
                    })

            matched_family.sort(key=lambda x: -x["count"])

            other_devices = []
            other_assets_count = 0
            for cam, cnt in b_devs:
                if cam not in accounted_models and cam not in active_fam_dict:
                    owner_info = device_to_owner.get(cam) or device_to_owner.get(aliases.get(cam))
                    owner_name = owner_info[0] if owner_info else None
                    other_devices.append({
                        "camera_model": cam,
                        "owner_name": owner_name,
                        "count": cnt
                    })
                    other_assets_count += cnt

            total_active_fam = len(active_fam_dict)
            matched_cnt = len(matched_family)
            pct = round((matched_cnt / total_active_fam * 100.0), 1) if total_active_fam > 0 else 100.0

            item["device_summary"] = {
                "coverage_percent": pct,
                "active_family_count": total_active_fam,
                "matched_family_count": matched_cnt,
                "matched_family_devices": matched_family,
                "missing_family_devices": missing_family,
                "other_devices": other_devices,
                "other_assets_count": other_assets_count
            }
    except Exception as e:
        # Fallback gracefully if any query fails
        for item in candidates:
            if "device_summary" not in item:
                item["device_summary"] = None


def _load_pipeline_queries_module():
    """Dynamically load shared queries module from live sibling or submodule media-organizer-pipeline."""
    import importlib.util

    candidate_roots = [
        BASE_DIR.parent / "media-organizer-pipeline",
        _media_mod.REPOS["media-organizer-pipeline"],
    ]
    for pipe_root in candidate_roots:
        queries_path = pipe_root / "db" / "queries.py"
        if not queries_path.exists():
            continue
        scripts_dir = pipe_root / "scripts"
        for p in (str(pipe_root), str(scripts_dir)):
            if p not in sys.path:
                sys.path.insert(0, p)
        spec = importlib.util.spec_from_file_location("pipeline_db_queries", queries_path)
        if spec is None or spec.loader is None:
            continue
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        if hasattr(mod, "check_apple_month_selection_album"):
            return mod
    return None


def _check_apple_month_selection_status(cur: sqlite3.Cursor, month_str: str) -> dict:
    """Delegate Apple Photos Month Selection verification to shared pipeline helper."""
    mod = _load_pipeline_queries_module()
    if mod is not None and hasattr(mod, "check_apple_month_selection_album"):
        return mod.check_apple_month_selection_album(cur, month_str)
    return {
        "month": month_str,
        "expected_album": month_str,
        "exists": False,
        "has_assets": False,
        "asset_count": 0,
        "matched_album_name": None,
        "album_pk": None,
        "batch_selected_count": 0,
        "ready": False,
        "status": "missing",
    }


def _ensure_planned_execution_override_column(cur: sqlite3.Cursor) -> None:
    """Delegate schema guard for planned_execution override flag to shared pipeline helper."""
    mod = _load_pipeline_queries_module()
    if mod is not None and hasattr(mod, "ensure_planned_execution_override_column"):
        mod.ensure_planned_execution_override_column(cur)


def _compute_month_ingestion_unlock(cur: sqlite3.Cursor, current_month_str: str) -> dict:
    """Detect whether any completed calendar month is unlocked for 050 Managed Intake (not yet ingested)."""
    now_local = datetime.now()
    last_complete_dt = now_local.replace(day=1) - timedelta(days=1)
    last_complete_month = last_complete_dt.strftime("%Y-%m")

    cur.execute("SELECT MAX(month) FROM month_batches WHERE month <= ?", (last_complete_month,))
    row_mb = cur.fetchone()
    latest_batch_month = str(row_mb[0]) if row_mb and row_mb[0] else None

    cur.execute(
        """
        SELECT DISTINCT month
        FROM month_batches
        WHERE month <= ? AND COALESCE(assets_count, 0) > 0
        """,
        (last_complete_month,),
    )
    existing_batches = {str(r[0]) for r in cur.fetchall() if r[0]}

    cur.execute(
        """
        SELECT DISTINCT month
        FROM assets
        WHERE month IS NOT NULL AND month <= ?
        GROUP BY month
        HAVING COUNT(*) > 0
        """,
        (last_complete_month,),
    )
    ingested_asset_months = {str(r[0]) for r in cur.fetchall() if r[0]}

    # Check calendar months after latest_batch_month up through last_complete_month (and last_complete_month itself)
    pending_months: list[str] = []
    if latest_batch_month and latest_batch_month < last_complete_month:
        try:
            cursor_dt = datetime.strptime(f"{latest_batch_month}-01", "%Y-%m-%d")
            end_dt = datetime.strptime(f"{last_complete_month}-01", "%Y-%m-%d")
            while cursor_dt < end_dt:
                # Advance one calendar month
                cursor_dt = (cursor_dt + timedelta(days=32)).replace(day=1)
                m_cand = cursor_dt.strftime("%Y-%m")
                if m_cand <= last_complete_month and (
                    m_cand not in existing_batches or m_cand not in ingested_asset_months
                ):
                    pending_months.append(m_cand)
        except Exception:
            pass
    elif last_complete_month not in existing_batches or last_complete_month not in ingested_asset_months:
        pending_months.append(last_complete_month)

    target_month = pending_months[0] if pending_months else last_complete_month
    active_devices: list[str] = []
    try:
        y, mon = map(int, target_month.split("-"))
        _, last_day = calendar.monthrange(y, mon)
        m_start = f"{y}-{mon:02d}-01"
        m_end = f"{y}-{mon:02d}-{last_day:02d}"
        cur.execute(
            """
            SELECT d.camera_model, d.owner_name
            FROM device_owners d
            LEFT JOIN owners o ON d.owner_name = o.name
            WHERE COALESCE(o.is_family, 0) = 1
              AND (d.notes IS NULL OR (d.notes NOT LIKE 'Alias for %' AND d.notes NOT LIKE '%(trimmed)%'))
              AND (d.start_date IS NULL OR d.start_date <= ?)
              AND (d.end_date IS NULL OR d.end_date >= ?)
            ORDER BY d.owner_name, d.camera_model
            """,
            (m_end, m_start),
        )
        seen_dev: set[str] = set()
        for cam, own in cur.fetchall():
            label = f"{cam} ({own})" if own else cam
            if label not in seen_dev:
                seen_dev.add(label)
                active_devices.append(label)
    except Exception:
        pass

    return {
        "unlocked": len(pending_months) > 0,
        "pending_months": pending_months,
        "target_month": target_month,
        "latest_ingested_month": latest_batch_month,
        "last_complete_month": last_complete_month,
        "active_devices": active_devices,
    }


@router.get("/planner-overview")
def get_planner_overview(mode: str = "all"):
    """Return next-step overview for Mode [B] Batch Management and/or Mode [M] Moments Organizer."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"connected": False, "error": "Media database unavailable"}

    mode_norm = (mode or "all").strip().lower()
    include_b = mode_norm in ("all", "b")
    include_m = mode_norm in ("all", "m")

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            mode_b_payload = None
            mode_m_payload = None

            if include_b:
                now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
                current_month_str = now_utc.strftime("%Y-%m")

                # -----------------------------------------------------------------
                # 1. Mode [B]: Batch Management Overview & Next Steps
                # -----------------------------------------------------------------
                cur.execute("SELECT id, planned_month, set_at_utc FROM planned_execution WHERE active = 1 ORDER BY id ASC")
                active_queue = [
                    {"id": r[0], "month": r[1], "queued_at_utc": r[2]}
                    for r in cur.fetchall()
                ]
                queued_months_set = {q["month"] for q in active_queue}

                cur.execute("""
                    SELECT status_code, COUNT(*), COALESCE(SUM(assets_count), 0)
                    FROM month_batches
                    GROUP BY status_code
                    ORDER BY status_code ASC
                """)
                status_breakdown = {}
                for sc, cnt, assets_sum in cur.fetchall():
                    status_breakdown[str(sc)] = {"count": cnt, "assets": assets_sum}

                # Outdated completed batches (status >= 600 with newly imported assets)
                cur.execute("""
                    SELECT mb.month, mb.updated_at_utc, MAX(a.imported_date_utc), COUNT(a.asset_id)
                    FROM month_batches mb
                    JOIN assets a ON a.month = mb.month
                    WHERE mb.status_code >= '600'
                    GROUP BY mb.month
                    HAVING MAX(a.imported_date_utc) > mb.updated_at_utc
                    ORDER BY mb.month DESC
                """)
                outdated_batches = [
                    {
                        "month": r[0],
                        "finalized_at_utc": r[1],
                        "newest_import_utc": r[2],
                        "assets_count": r[3]
                    }
                    for r in cur.fetchall()
                ]

                # Active (non-650) batches with favorites and upload timestamps
                cur.execute("""
                    SELECT 
                        mb.month, 
                        mb.status_code,
                        COALESCE(a.total_assets, mb.assets_count, 0) as total_assets,
                        COALESCE(a.fav_assets, 0) as fav_assets,
                        a.max_fav_updated as fav_synced,
                        a.last_uploaded_at,
                        COALESCE(mb.is_bypassed, 0) as is_bypassed,
                        mb.bypass_timestamp
                    FROM month_batches mb
                    LEFT JOIN (
                        SELECT 
                            month, 
                            COUNT(*) as total_assets,
                            SUM(CASE WHEN google_favorite = 1 THEN 1 ELSE 0 END) as fav_assets,
                            MAX(CASE WHEN google_favorite = 1 THEN updated_at_utc END) as max_fav_updated,
                            MAX(CASE WHEN uploaded_to_google = 1 THEN updated_at_utc END) as last_uploaded_at
                        FROM assets
                        GROUP BY month
                    ) a ON mb.month = a.month
                    WHERE mb.status_code != '650' AND mb.month < ?
                    ORDER BY mb.month DESC
                """, (current_month_str,))
                non_final_rows = cur.fetchall()

                manual_400_candidates = []
                pipeline_500_candidates = []
                pipeline_600_candidates = []
                pipeline_000_candidates = []
                retryable_candidates = []

                for r in non_final_rows:
                    m_str, sc, tot_a, fav_a, fav_sync, last_up, is_byp, byp_ts = r
                    sc_str = str(sc)
                    in_q = m_str in queued_months_set

                    elapsed_days = None
                    if last_up:
                        try:
                            dt_up = datetime.strptime(last_up[:19], "%Y-%m-%d %H:%M:%S")
                            elapsed_days = round((now_utc - dt_up).total_seconds() / 86400.0, 1)
                        except Exception:
                            pass

                    item = {
                        "month": m_str,
                        "status_code": sc_str,
                        "total_assets": tot_a,
                        "fav_assets": fav_a,
                        "fav_synced": fav_sync[:10] if fav_sync else None,
                        "last_uploaded_at": last_up[:16] if last_up else None,
                        "elapsed_days": elapsed_days,
                        "is_bypassed": bool(is_byp),
                        "in_queue": in_q
                    }

                    if sc_str == "400":
                        ms_info = _check_apple_month_selection_status(cur, m_str)
                        item["month_selection"] = ms_info
                        if fav_a > 0:
                            item["readiness"] = "ready"
                            item["next_step"] = f"Confirm Google AI rating & Best-of Favorites (400 ➜ 500) — {fav_a} favorites detected"
                        elif elapsed_days is not None and elapsed_days < 3.0:
                            item["readiness"] = "cooldown"
                            item["next_step"] = f"Google AI rating window ({elapsed_days:.1f}d / 3.0d) — confirm once Best-of lists are generated & Favorites manually added"
                        else:
                            item["readiness"] = "action_needed"
                            item["next_step"] = "Confirm Google AI rating (Best-of lists generated & Favorites manually added) via Confirm 500 or Bypass"
                        manual_400_candidates.append(item)
                    elif sc_str in ("500", "550"):
                        ms_info = _check_apple_month_selection_status(cur, m_str)
                        item["month_selection"] = ms_info
                        item["transition_path"] = "500 ➜ 550 (Pull Favorites) ➜ 600 (Rank & Export) ➜ 650 (Cloud Retain)"
                        if not ms_info.get("ready") and not is_byp:
                            ms_warn = (
                                f"Apple Photos Month Selection '{ms_info['matched_album_name']}' is empty (0 assets)"
                                if ms_info.get("exists")
                                else f"Missing Apple Photos Month Selection album '{ms_info['expected_album']}'"
                            )
                            item["next_step"] = f"⚠️ {ms_warn} — populate before pulling Google Favorites"
                        else:
                            item["next_step"] = (
                                f"Queue pipeline execution ({fav_a} favorites synced)"
                                if fav_a > 0
                                else ("Queue Direct-Rank Bypass execution" if is_byp else "Queue Pull Google Favorites & Rank (500 ➜ 650)")
                            )
                        pipeline_500_candidates.append(item)
                    elif sc_str == "600":
                        item["transition_path"] = "600 ➜ 650 (Cloud Retention & Local Staging Cleanup)"
                        item["next_step"] = "Finalize batch & clean staging folder"
                        pipeline_600_candidates.append(item)
                    elif sc_str in ("399",) or sc_str.endswith("E"):
                        item["transition_path"] = f"{sc_str} ➜ Retry step"
                        item["next_step"] = "Resume / retry interrupted upload or failed transition"
                        retryable_candidates.append(item)
                    elif sc_str in ("000", "100", "200", "210"):
                        item["transition_path"] = "000 ➜ 100 (Verify DB) ➜ 200 (Export) ➜ 210 (Dedupe) ➜ 399 (Upload)"
                        item["next_step"] = f"Verify sequencing & export {tot_a} assets to staging for Google upload"
                        pipeline_000_candidates.append(item)

                # Determine primary suggested next action for Mode [B]
                primary_b_suggestion = None
                if manual_400_candidates:
                    top_m = manual_400_candidates[0]
                    primary_b_suggestion = {
                        "type": "manual_curation",
                        "month": top_m["month"],
                        "status_code": "400 ➜ 500",
                        "headline": f"Step 1 (Manual Curation Check): Batch {top_m['month']} ({top_m['total_assets']} assets)",
                        "detail": top_m["next_step"],
                        "secondary": (
                            f"If skipped, planner proceeds to Pipeline Candidate: Batch {pipeline_500_candidates[0]['month']} (500 ➜ 550 ➜ 600 ➜ 650)"
                            if pipeline_500_candidates
                            else (f"If skipped, planner proceeds to Ingest Candidate: Batch {pipeline_000_candidates[0]['month']} (000 ➜ 399)" if pipeline_000_candidates else "")
                        )
                    }
                elif retryable_candidates:
                    top_r = retryable_candidates[0]
                    primary_b_suggestion = {
                        "type": "retryable",
                        "month": top_r["month"],
                        "status_code": top_r["status_code"],
                        "headline": f"Retry Interrupted Batch {top_r['month']}",
                        "detail": top_r["next_step"],
                        "secondary": ""
                    }
                elif pipeline_500_candidates:
                    top_p = pipeline_500_candidates[0]
                    primary_b_suggestion = {
                        "type": "pipeline_500",
                        "month": top_p["month"],
                        "status_code": "500 ➜ 650",
                        "headline": f"Queue Ranking & Finalization for Batch {top_p['month']} ({top_p['total_assets']} assets)",
                        "detail": top_p["next_step"],
                        "secondary": ""
                    }
                elif pipeline_000_candidates:
                    top_0 = pipeline_000_candidates[0]
                    primary_b_suggestion = {
                        "type": "pipeline_000",
                        "month": top_0["month"],
                        "status_code": "000 ➜ 399",
                        "headline": f"Start Batch Ingest & Upload for {top_0['month']} ({top_0['total_assets']} assets)",
                        "detail": top_0["next_step"],
                        "secondary": ""
                    }

                # Enrich candidate batches with device summary vs active family devices
                top_000_batches = pipeline_000_candidates[:8]
                _enrich_batch_candidates_with_devices(cur, top_000_batches)
                if manual_400_candidates:
                    _enrich_batch_candidates_with_devices(cur, manual_400_candidates)
                if pipeline_500_candidates:
                    _enrich_batch_candidates_with_devices(cur, pipeline_500_candidates)

                mode_b_payload = {
                    "active_queue": active_queue,
                    "status_breakdown": status_breakdown,
                    "outdated_batches": outdated_batches,
                    "month_ingestion_unlock": _compute_month_ingestion_unlock(cur, current_month_str),
                    "manual_400_candidates": manual_400_candidates,
                    "pipeline_500_candidates": pipeline_500_candidates,
                    "pipeline_600_candidates": pipeline_600_candidates,
                    "pipeline_000_candidates": top_000_batches,
                    "total_000_batches": len(pipeline_000_candidates),
                    "total_000_assets": sum(x["total_assets"] for x in pipeline_000_candidates),
                    "retryable_candidates": retryable_candidates,
                    "primary_suggestion": primary_b_suggestion
                }

            if include_m:
                # -----------------------------------------------------------------
                # 2. Mode [M]: Moments Organizer Overview & Next Steps
                # -----------------------------------------------------------------
                cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
                min_th_row = cur.fetchone()
                db_hist_min = float(min_th_row[0]) if min_th_row and min_th_row[0] else 0.5315

                cur.execute("SELECT recorded_at_utc FROM threshold_history ORDER BY id DESC LIMIT 1")
                last_th_row = cur.fetchone()
                last_th_utc = last_th_row[0] if last_th_row else None

                cur.execute("SELECT memory_stage, COUNT(*) FROM curated_moments GROUP BY memory_stage")
                moment_stage_counts = {r[0]: r[1] for r in cur.fetchall()}

                cur.execute("SELECT COUNT(DISTINCT moment_name), COUNT(DISTINCT asset_uuid) FROM publications")
                pub_totals = cur.fetchone()
                published_moments_total = pub_totals[0] if pub_totals else 0
                published_assets_total = pub_totals[1] if pub_totals else 0

                pub_tag_status_by_lc, _ = _media_mod._load_moment_tagging_status_map(cur)
                pub_ranked_rows = cur.execute(
                    """
                    SELECT
                        p.moment_name,
                        AVG(
                            (COALESCE(a.aesthetic_score, 0) * 0.875) +
                            (COALESCE(a.google_favorite, 0) * 0.125) +
                            (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15) +
                            (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                        ) AS avg_score
                    FROM publications p
                    LEFT JOIN assets a ON p.asset_uuid = a.asset_id
                    GROUP BY p.moment_name
                    ORDER BY avg_score DESC NULLS LAST, MAX(p.published_at_utc) DESC
                    """
                ).fetchall()
                top_published_moment = None
                untagged_published_moments = 0
                for m_name_pub, avg_s_pub in pub_ranked_rows:
                    if not m_name_pub:
                        continue
                    if m_name_pub.strip().lower() in pub_tag_status_by_lc:
                        continue
                    untagged_published_moments += 1
                    if top_published_moment is None:
                        top_published_moment = {
                            "moment_name": m_name_pub,
                            "avg_score": round(float(avg_s_pub or 0.0), 4),
                        }

                mode_m_live = _media_mod._compute_mode_m_from_db(cur, db_hist_min, last_th_utc)

                curr_thresh = mode_m_live["current_threshold"]
                hist_min = mode_m_live["historical_min"]
                thresh_aligned = mode_m_live["threshold_aligned"]
                unassigned_clusters = mode_m_live["unassigned_clusters"]
                total_unassigned_assets = sum(len(c["assets"]) for c in unassigned_clusters)

                mode_m_payload = {
                    "threshold": {
                        "current": curr_thresh,
                        "historical_min": hist_min,
                        "aligned": thresh_aligned,
                        "last_checked_utc": last_th_utc,
                        "driver": mode_m_live.get("threshold_driver"),
                    },
                    "stage_counts": {
                        "M400": moment_stage_counts.get("M400", 0),
                        "M450": moment_stage_counts.get("M450", 0),
                        "M500": moment_stage_counts.get("M500", 0),
                        "needs_sync": len(mode_m_live["needs_sync_moments"]),
                        "total_moments": sum(moment_stage_counts.values()),
                        "published_moments_total": published_moments_total,
                        "published_untagged_total": untagged_published_moments,
                        "published_assets_total": published_assets_total,
                        "top_published": top_published_moment,
                    },
                    "needs_sync_moments": mode_m_live["needs_sync_moments"],
                    "unassigned_total_assets": total_unassigned_assets,
                    "unassigned_total_clusters": len(unassigned_clusters),
                    "unassigned_clusters": unassigned_clusters,
                    "grouping_rules": mode_m_live["grouping_rules"],
                    "actionable_recommendations": mode_m_live["actionable_recs"][:12],
                    "disjoint_recommendations": mode_m_live["disjoint_recs"][:25],
                    "cli_step2_sim": mode_m_live.get("cli_step2_sim"),
                }

            return {
                "connected": True,
                "mode": mode_norm,
                "mode_b": mode_b_payload,
                "mode_m": mode_m_payload,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"connected": False, "error": str(e)}


_MONTH_SELECTION_LIVE_APPLESCRIPT = r'''
on run argv
    set targetName to item 1 of argv
    tell application "Photos"
        try
            set topF to folder "Media Organizer on LaCie"
            set msF to folder "Apple Photos Month Selection" of topF
        on error errMsg
            return "ERROR|" & errMsg
        end try

        set matchedName to ""
        set matchedCount to 0
        try
            set albList to albums of msF
            repeat with aObj in albList
                set rawName to (name of aObj) as string
                if rawName is targetName then
                    set matchedName to rawName
                    set matchedCount to count of media items of aObj
                    return "FOUND|" & matchedName & "|" & (matchedCount as string)
                end if
            end repeat
            -- Trimmed/case-insensitive check via lowercase comparison
            repeat with aObj in albList
                set rawName to (name of aObj) as string
                ignoring case
                    set trimmedOk to (rawName is targetName) or (rawName starts with targetName and length of rawName <= (length of targetName + 2))
                end ignoring
                if trimmedOk then
                    set matchedName to rawName
                    set matchedCount to count of media items of aObj
                    return "FOUND|" & matchedName & "|" & (matchedCount as string)
                end if
            end repeat
        on error errMsg
            return "ERROR|" & errMsg
        end try
        return "MISSING|" & targetName & "|0"
    end tell
end run
'''


def _check_live_photos_month_selection(expected_album: str) -> dict:
    """Read-only AppleScript check for an album under All-Media / Media Organizer on LaCie / Apple Photos Month Selection."""
    try:
        from backend.routers.media_modules.photos_library import _ensure_all_media_library_active_in_photos
        ok_am, err_am, _ = _ensure_all_media_library_active_in_photos()
        if not ok_am:
            return {"checked": True, "exists": False, "count": 0, "matched_name": None, "error": err_am or "All-Media library is not open in Photos.app"}

        proc = subprocess.run(
            ["osascript", "-", expected_album],
            input=_MONTH_SELECTION_LIVE_APPLESCRIPT,
            capture_output=True,
            text=True,
            timeout=10,
        )
        stdout = (proc.stdout or "").strip()
        if proc.returncode != 0:
            err = (proc.stderr or stdout or f"osascript exited {proc.returncode}").strip()
            return {"checked": True, "exists": False, "count": 0, "matched_name": None, "error": err}
        parts = stdout.split("|")
        tag = parts[0] if parts else ""
        if tag == "FOUND":
            cnt = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else 0
            return {
                "checked": True,
                "exists": True,
                "count": cnt,
                "matched_name": parts[1] if len(parts) > 1 else expected_album,
                "error": None,
            }
        if tag == "MISSING":
            return {"checked": True, "exists": False, "count": 0, "matched_name": None, "error": None}
        err_msg = parts[1] if len(parts) > 1 else stdout
        return {"checked": True, "exists": False, "count": 0, "matched_name": None, "error": err_msg}
    except Exception as e:
        return {"checked": True, "exists": False, "count": 0, "matched_name": None, "error": str(e)}


@router.get("/planner/month-selection-detail")
def get_planner_month_selection_detail(month: str, live: bool = False):
    """Inspect Apple Photos Month Selection album existence, asset count, and sample assets for a batch."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    m_str = (month or "").strip()
    if not m_str:
        return {"ok": False, "error": "month is required"}

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            ms_info = _check_apple_month_selection_status(cur, m_str)

            cur.execute(
                "SELECT status_code, COALESCE(assets_count, 0), COALESCE(is_bypassed, 0) FROM month_batches WHERE month = ?",
                (m_str,),
            )
            mb_row = cur.fetchone()
            status_code = str(mb_row[0]) if mb_row and mb_row[0] is not None else "—"
            batch_assets_count = int(mb_row[1] or 0) if mb_row else 0
            is_bypassed = bool(mb_row[2]) if mb_row else False

            cur.execute("SELECT 1 FROM planned_execution WHERE planned_month = ? AND active = 1 LIMIT 1", (m_str,))
            in_queue = cur.fetchone() is not None

            cur.execute("SELECT MAX(synced_at_utc) FROM media_organizer_albums")
            sync_row = cur.fetchone()
            db_synced_at_utc = sync_row[0] if sync_row else None

            assets_preview = []
            album_pk = ms_info.get("album_pk")
            if album_pk is not None:
                cur.execute(
                    """
                    SELECT
                        moaa.asset_id,
                        COALESCE(v.original_filename, a.original_filename, moaa.original_filename, ''),
                        COALESCE(v.date_created_utc, a.date_created_utc, moaa.date_created_utc, ''),
                        ROUND(COALESCE(v.score_normalized, 0.0), 4),
                        COALESCE(a.month, '')
                    FROM media_organizer_album_assets moaa
                    LEFT JOIN assets a ON a.asset_id = moaa.asset_id
                    LEFT JOIN ranked_assets_view v ON v.asset_id = moaa.asset_id
                    WHERE moaa.album_pk = ?
                    ORDER BY COALESCE(v.score_normalized, 0.0) DESC, moaa.date_created_utc ASC
                    LIMIT 24
                    """,
                    (album_pk,),
                )
                for aid, fn, dt_s, sc, asset_month in cur.fetchall():
                    assets_preview.append(
                        {
                            "asset_id": aid,
                            "original_filename": fn or aid,
                            "date_created_utc": (dt_s or "")[:19],
                            "score_normalized": float(sc or 0.0),
                            "month": asset_month or "",
                        }
                    )

            if not assets_preview and ms_info.get("batch_selected_count", 0) > 0:
                cur.execute(
                    """
                    SELECT
                        a.asset_id,
                        COALESCE(v.original_filename, a.original_filename, ''),
                        COALESCE(v.date_created_utc, a.date_created_utc, ''),
                        ROUND(COALESCE(v.score_normalized, 0.0), 4),
                        COALESCE(a.month, '')
                    FROM assets a
                    LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                    WHERE a.month = ? AND COALESCE(a.apple_photos_monthly_selection, 0) = 1
                    ORDER BY COALESCE(v.score_normalized, 0.0) DESC, a.date_created_utc ASC
                    LIMIT 24
                    """,
                    (m_str,),
                )
                for aid, fn, dt_s, sc, asset_month in cur.fetchall():
                    assets_preview.append(
                        {
                            "asset_id": aid,
                            "original_filename": fn or aid,
                            "date_created_utc": (dt_s or "")[:19],
                            "score_normalized": float(sc or 0.0),
                            "month": asset_month or "",
                        }
                    )

            live_check = _check_live_photos_month_selection(ms_info["expected_album"]) if live else None
            return {
                "ok": True,
                "month": m_str,
                "status_code": status_code,
                "is_bypassed": is_bypassed,
                "in_queue": in_queue,
                "batch_assets_count": batch_assets_count,
                "db_synced_at_utc": db_synced_at_utc,
                "expected_path": f"All-Media Library / Media Organizer on LaCie / Apple Photos Month Selection / {ms_info['expected_album']}",
                "month_selection": ms_info,
                "assets": assets_preview,
                "live_photos_app": live_check,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/planner/month-selection/create-empty")
def create_empty_month_selection_album(req: MonthSelectionCreateEmptyRequest):
    """Create an empty month album under Media Organizer on LaCie / Apple Photos Month Selection in Apple Photos."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    m_str = (req.month or "").strip()
    if not m_str:
        return {"ok": False, "error": "month is required"}

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            ms_info = _check_apple_month_selection_status(cur, m_str)
            expected_album = (ms_info.get("expected_album") or m_str).strip()

            from backend.routers.media_modules.photos_library import _ensure_all_media_library_active_in_photos
            ok_am, err_am, _ = _ensure_all_media_library_active_in_photos()
            if not ok_am:
                return {"ok": False, "error": err_am or "Failed to ensure All-Media library is open in Photos.app"}

            try:
                proc = subprocess.run(
                    [
                        "osascript",
                        "-",
                        "Media Organizer on LaCie",
                        "Apple Photos Month Selection",
                        expected_album,
                        "1",
                    ],
                    input=_MOMENTS_APPLESCRIPT,
                    capture_output=True,
                    text=True,
                    timeout=45,
                )
            except Exception as e:
                return {"ok": False, "error": f"Failed to run osascript: {e}"}

            stdout = (proc.stdout or "").strip()
            stderr = (proc.stderr or "").strip()
            if proc.returncode != 0:
                return {"ok": False, "error": stderr or stdout or f"AppleScript failed (exit {proc.returncode})"}
            if stdout.startswith("ERROR|"):
                return {"ok": False, "error": stdout.split("|", 1)[1]}

            parts = stdout.split("|")
            action_state = parts[0] if parts and parts[0] else "created"

            # Mirror album immediately into media_organizer_albums so reload sees "Folder is empty" before DB sync catches up
            top_folder = "Media Organizer on LaCie"
            parent_folder = "Apple Photos Month Selection"
            full_path = f"{top_folder}/{parent_folder}/{expected_album}"
            p_row = cur.execute(
                """
                SELECT album_pk, depth FROM media_organizer_albums
                WHERE is_folder = 1
                  AND LOWER(TRIM(album_name)) = LOWER(?)
                  AND LOWER(full_path) LIKE 'media organizer on lacie%'
                ORDER BY depth ASC, album_pk ASC
                LIMIT 1
                """,
                (parent_folder,),
            ).fetchone()
            if p_row:
                parent_pk = int(p_row[0])
                depth = int(p_row[1] or 2) + 1
            else:
                top_row = cur.execute(
                    "SELECT album_pk FROM media_organizer_albums WHERE is_folder = 1 AND LOWER(TRIM(album_name)) = LOWER(?) LIMIT 1",
                    (top_folder,),
                ).fetchone()
                top_pk = int(top_row[0]) if top_row else None
                parent_pk = _allocate_synthetic_album_pk(cur)
                cur.execute(
                    """
                    INSERT INTO media_organizer_albums
                        (album_pk, album_name, parent_folder_pk, parent_folder_name, full_path, is_folder, depth, zkind, asset_count, synced_at_utc)
                    VALUES (?, ?, ?, ?, ?, 1, 2, 4000, 0, datetime('now'))
                    """,
                    (parent_pk, parent_folder, top_pk, top_folder, f"{top_folder}/{parent_folder}"),
                )
                depth = 3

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
                (full_path, expected_album, parent_folder),
            ).fetchone()
            if not alb_row:
                alb_pk = _allocate_synthetic_album_pk(cur)
                cur.execute(
                    """
                    INSERT INTO media_organizer_albums
                        (album_pk, album_name, parent_folder_pk, parent_folder_name, full_path, is_folder, depth, zkind, asset_count, synced_at_utc)
                    VALUES (?, ?, ?, ?, ?, 0, ?, 2, 0, datetime('now'))
                    """,
                    (alb_pk, expected_album, parent_pk, parent_folder, full_path, depth),
                )
            conn.commit()
            updated_ms = _check_apple_month_selection_status(cur, m_str)
            return {
                "ok": True,
                "month": m_str,
                "album_name": expected_album,
                "action_state": action_state,
                "month_selection": updated_ms,
                "message": (
                    f"Created empty folder '{expected_album}' in Apple Photos"
                    if action_state == "created"
                    else f"Folder '{expected_album}' already exists in Apple Photos"
                ),
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/planner/batch-action")
def execute_planner_batch_action(req: PlannerBatchActionRequest):
    """Perform interactive Mode [B] batch management actions (queue batch, confirm 400->500, bypass 400->500, remove from queue)."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    month = (req.month or "").strip()
    action = (req.action or "").strip().lower()
    if not month or not action:
        return {"ok": False, "error": "Month and action are required"}

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            if action == "queue":
                _ensure_planned_execution_override_column(cur)
                cur.execute("SELECT status_code, COALESCE(is_bypassed, 0) FROM month_batches WHERE month = ?", (month,))
                mb_row = cur.fetchone()
                batch_status = str(mb_row[0]) if mb_row and mb_row[0] is not None else ""
                is_byp = bool(mb_row[1]) if mb_row else False

                skip_ms_flag = 0
                if batch_status in ("500", "550"):
                    ms_info = _check_apple_month_selection_status(cur, month)
                    if not ms_info.get("ready"):
                        if not is_byp and not req.confirm_missing_month_selection:
                            warn_code = "EMPTY_MONTH_SELECTION" if ms_info.get("exists") else "MISSING_MONTH_SELECTION"
                            err_msg = (
                                f"Apple Photos Month Selection album '{ms_info.get('matched_album_name') or ms_info.get('expected_album')}' has 0 assets."
                                if ms_info.get("exists")
                                else f"Apple Photos Month Selection album '{ms_info.get('expected_album')}' was not found."
                            )
                            return {
                                "ok": False,
                                "requires_confirmation": True,
                                "warning_code": warn_code,
                                "month_selection": ms_info,
                                "error": err_msg,
                            }
                        skip_ms_flag = 1

                cur.execute("SELECT id FROM planned_execution WHERE planned_month = ? AND active = 1", (month,))
                existing = cur.fetchone()
                if existing:
                    cur.execute(
                        "UPDATE planned_execution SET set_at_utc = datetime('now'), skip_month_selection_check = ? WHERE id = ?",
                        (skip_ms_flag, existing[0]),
                    )
                    msg = f"Updated existing queue entry for batch {month} (ID #{existing[0]})"
                else:
                    cur.execute(
                        "INSERT INTO planned_execution (planned_month, active, set_at_utc, skip_month_selection_check) VALUES (?, 1, datetime('now'), ?)",
                        (month, skip_ms_flag),
                    )
                    msg = f"Added batch {month} to active execution queue"
            elif action == "remove_queue":
                cur.execute("UPDATE planned_execution SET active = 0 WHERE planned_month = ? AND active = 1", (month,))
                msg = f"Removed batch {month} from active execution queue"
            elif action == "confirm_500":
                cur.execute("""
                    UPDATE month_batches
                    SET status_code = '500', is_bypassed = 0, bypass_timestamp = NULL, updated_at_utc = datetime('now')
                    WHERE month = ?
                """, (month,))
                msg = f"Confirmed Google Photos Curation for {month} (status 400 ➜ 500)"
            elif action == "bypass_500":
                cur.execute("""
                    UPDATE month_batches
                    SET status_code = '500', is_bypassed = 1, bypass_timestamp = datetime('now'), updated_at_utc = datetime('now')
                    WHERE month = ?
                """, (month,))
                msg = f"Marked {month} as Direct-Rank Bypassed (status 400 ➜ 500)"
            elif action == "demote_400":
                target_months = [m.strip() for m in (req.months or ([month] if month else [])) if m and m.strip()]
                if not target_months:
                    return {"ok": False, "error": "At least one month is required for demote_400"}
                placeholders = ",".join("?" for _ in target_months)
                cur.execute(
                    f"""
                    UPDATE month_batches
                    SET status_code = '400', is_bypassed = 0, bypass_timestamp = NULL, updated_at_utc = datetime('now')
                    WHERE month IN ({placeholders})
                    """,
                    target_months,
                )
                cur.execute(
                    f"UPDATE planned_execution SET active = 0 WHERE planned_month IN ({placeholders}) AND active = 1",
                    target_months,
                )
                msg = f"Returned {', '.join(target_months)} back to Google curation (status ➜ 400) and dequeued if active"
            elif action == "reset_000":
                cur.execute("""
                    UPDATE month_batches
                    SET status_code = '000', updated_at_utc = datetime('now')
                    WHERE month = ?
                """, (month,))
                msg = f"Reset batch {month} to status 000"
            else:
                return {"ok": False, "error": f"Unsupported action: {action}"}

            conn.commit()
            return {"ok": True, "month": month, "action": action, "message": msg}
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}



_MOMENTS_APPLESCRIPT = r'''
on run argv
    set topFolderName to item 1 of argv
    set parentFolderName to item 2 of argv
    set targetAlbumName to item 3 of argv
    set allowExisting to (item 4 of argv) is "1"
    set assetIds to {}
    if (count of argv) > 4 then
        set assetIds to items 5 thru (count of argv) of argv
    end if

    tell application "Photos"
        if not (exists folder topFolderName) then
            make new folder named topFolderName
        end if
        set topFolder to folder topFolderName

        if parentFolderName is not "" and parentFolderName is not topFolderName then
            if not (exists folder parentFolderName of topFolder) then
                make new folder named parentFolderName at topFolder
            end if
            set containerFolder to folder parentFolderName of topFolder
        else
            set containerFolder to topFolder
        end if

        set actionState to "created"
        if exists album targetAlbumName of containerFolder then
            if not allowExisting then
                return "ERROR|Album '" & targetAlbumName & "' already exists under " & parentFolderName
            end if
            set targetAlbum to album targetAlbumName of containerFolder
            set actionState to "existing"
        else
            make new album named targetAlbumName at containerFolder
            set targetAlbum to album targetAlbumName of containerFolder
        end if

        set addedCount to 0
        set matchedCount to 0
        if (count of assetIds) > 0 then
            set existingIds to {}
            try
                repeat with exItem in (every media item of targetAlbum)
                    copy (id of exItem) to end of existingIds
                end repeat
            end try

            set assetsToAdd to {}
            repeat with anId in assetIds
                set matchedCount to matchedCount + 1
                set alreadyInAlbum to false
                repeat with exId in existingIds
                    if (exId as string) starts with (anId as string) then
                        set alreadyInAlbum to true
                        exit repeat
                    end if
                end repeat
                if not alreadyInAlbum then
                    try
                        set end of assetsToAdd to media item id (anId & "/L0/001")
                    on error
                        try
                            set foundItems to (media items whose id contains anId)
                            if (count of foundItems) > 0 then
                                set end of assetsToAdd to item 1 of foundItems
                            end if
                        end try
                    end try
                end if
            end repeat

            set addedCount to (count of assetsToAdd)
            if addedCount > 0 then
                add assetsToAdd to targetAlbum
            end if
        end if

        return actionState & "|" & (addedCount as string) & "|" & (matchedCount as string)
    end tell
end run
'''

