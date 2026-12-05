"""Planner Mode [B] & [M] Overview, Batch Actions, Dedup & Grouping Rules endpoints."""

import calendar
import importlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from backend.config import BASE_DIR

router = APIRouter()

from backend.routers import media as _media_mod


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
def create_empty_month_selection_album(req: _media_mod.MonthSelectionCreateEmptyRequest):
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
def execute_planner_batch_action(req: _media_mod.PlannerBatchActionRequest):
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


_intake_dedup_cache = {
    "timestamp": 0.0,
    "dup_ids": set(),
}


def _load_dedup_module():
    """Dynamically load dedup_unassigned_moments helper module without duplicating dedup/pHash logic."""
    scripts_dir = _media_mod.REPOS["media-organizer-pipeline"] / "scripts"
    script_path = scripts_dir / "dedup_unassigned_moments.py"
    if not script_path.exists():
        return None
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    import importlib.util

    spec = importlib.util.spec_from_file_location("dedup_unassigned_moments", script_path)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _get_intake_duplicate_ids(force: bool = False) -> set[str]:
    """Computes duplicate unassigned asset IDs via Media-Intake dedup (cached 5m) instead of Photos Merge."""
    now = time.time()
    if not force and (now - _intake_dedup_cache["timestamp"] < 300.0) and _intake_dedup_cache["dup_ids"]:
        return set(_intake_dedup_cache["dup_ids"])
    try:
        mod = _load_dedup_module()
        if mod is None:
            return set(_intake_dedup_cache["dup_ids"])
        res = mod.analyze_unassigned_duplicates(db_path=str(_media_mod.MEDIA_DB_PATH), use_phash=True)
        dup_ids = {d["duplicate_asset_id"] for d in res.get("duplicates", [])}
        _intake_dedup_cache["timestamp"] = now
        _intake_dedup_cache["dup_ids"] = dup_ids
        return set(dup_ids)
    except Exception:
        return set(_intake_dedup_cache["dup_ids"])


def _detect_duplicates_for_asset_list(
    conn: sqlite3.Connection,
    cur: sqlite3.Cursor,
    asset_ids: list[str],
    target_threshold: float,
    excluded_aids: set[str],
    use_phash: bool = True,
) -> dict[str, dict]:
    """Run Media-Intake tier matching (Exact Byte, Same Name+Time, pHash) for a Moment's asset list."""
    target_set = {aid for aid in asset_ids if aid and aid not in excluded_aids}
    if not target_set:
        return {}
    try:
        mod = _load_dedup_module()
    except Exception:
        return {}
    if mod is None:
        return {}

    try:
        mod.ensure_phash_cache_table(conn)
        ph_t = ",".join("?" for _ in target_set)
        dt_rows = cur.execute(
            f"""
            SELECT datetime(za.ZDATECREATED + 978307200, 'unixepoch')
            FROM ZASSET za
            WHERE za.ZUUID IN ({ph_t}) AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
            """,
            tuple(sorted(target_set)),
        ).fetchall()
        cand_dates: set[str] = set()
        for (dt_s,) in dt_rows:
            if dt_s and len(dt_s) >= 10:
                try:
                    dt_b = datetime.strptime(dt_s[:10], "%Y-%m-%d")
                    for delta in (-1, 0, 1):
                        cand_dates.add((dt_b + timedelta(days=delta)).strftime("%Y-%m-%d"))
                except ValueError:
                    pass
        if not cand_dates:
            return {}

        date_list = sorted(cand_dates)
        ph_d = ",".join("?" for _ in date_list)
        pool_rows = cur.execute(
            f"""
            SELECT za.ZUUID,
                   COALESCE(aaa.ZORIGINALFILENAME, za.ZFILENAME),
                   datetime(za.ZDATECREATED + 978307200, 'unixepoch'),
                   za.ZDIRECTORY,
                   za.ZFILENAME,
                   COALESCE(aaa.ZORIGINALFILESIZE, 0),
                   COALESCE(za.ZKIND, 0),
                   COALESCE(za.ZWIDTH, 0),
                   COALESCE(za.ZHEIGHT, 0),
                   (za.ZDATECREATED + 978307200),
                   ast.MomentsAlbumName,
                   COALESCE(v.score_normalized, ast.aesthetic_score, 0.0),
                   COALESCE(ast.apple_favorite, 0),
                   COALESCE(ast.google_favorite, 0),
                   COALESCE(ast.month, '')
            FROM ZASSET za
            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
            LEFT JOIN assets ast ON ast.asset_id = za.ZUUID
            LEFT JOIN ranked_assets_view v ON v.asset_id = za.ZUUID
            WHERE COALESCE(za.ZTRASHEDSTATE, 0) = 0
              AND COALESCE(ast.removed_from_source, 0) = 0
              AND substr(datetime(za.ZDATECREATED + 978307200, 'unixepoch'), 1, 10) IN ({ph_d})
            """,
            tuple(date_list),
        ).fetchall()

        pool_map: dict[str, dict] = {}
        by_date_kind: dict[tuple[str, int], list[dict]] = {}
        by_date_stem: dict[tuple[str, str], list[dict]] = {}
        for row in pool_rows:
            aid = row[0]
            if aid in excluded_aids:
                continue
            fn = row[1] or row[4] or ""
            dt = row[2] or ""
            info = {
                "asset_id": aid,
                "filename": fn,
                "date_utc": dt,
                "ymd": dt[:10] if len(dt) >= 10 else "",
                "zdir": row[3] or "",
                "zfilename": row[4] or "",
                "size": int(row[5] or 0),
                "kind": int(row[6] or 0),
                "width": int(row[7] or 0),
                "height": int(row[8] or 0),
                "unix_ts": float(row[9] or 0.0),
                "moment": row[10] or "",
                "score": float(row[11] or 0.0),
                "apple_favorite": int(row[12] or 0),
                "google_favorite": int(row[13] or 0),
                "month": row[14] or (dt[:7] if len(dt) >= 7 else ""),
                "stem": mod.normalize_filename_stem(fn),
                "ext": os.path.splitext(fn.lower())[1].lstrip("."),
            }
            pool_map[aid] = info
            if info["ymd"]:
                by_date_kind.setdefault((info["ymd"], info["kind"]), []).append(info)
                if info["stem"]:
                    by_date_stem.setdefault((info["ymd"], info["stem"]), []).append(info)

        cached_hashes_db = {
            r[0]: r[1]
            for r in cur.execute("SELECT asset_id, phash FROM asset_phash_cache WHERE phash IS NOT NULL").fetchall()
        }
        hash_int_cache: dict[str, Optional[int]] = {}
        new_hashes_to_persist: list[tuple[str, str, int, str]] = []
        allow_live_phash = len(target_set) <= 10

        def _get_phash_int(info: dict) -> Optional[int]:
            a_id = info["asset_id"]
            if a_id in hash_int_cache:
                return hash_int_cache[a_id]
            if a_id in cached_hashes_db:
                try:
                    val = int(cached_hashes_db[a_id], 16)
                    hash_int_cache[a_id] = val
                    return val
                except Exception:
                    pass
            if allow_live_phash and getattr(mod, "HAS_IMAGEHASH", False):
                _, h_hex = mod.compute_asset_phash(a_id, info["zdir"], info["zfilename"])
                if h_hex:
                    new_hashes_to_persist.append((a_id, info["zfilename"], info["size"], h_hex))
                    try:
                        val = int(h_hex, 16)
                        hash_int_cache[a_id] = val
                        return val
                    except Exception:
                        pass
            hash_int_cache[a_id] = None
            return None

        uf = mod._UnionFind(pool_map.keys())
        edge_meta: dict[tuple[str, str], dict] = {}

        def _record(a_id: str, b_id: str, tier: str, dist: int, sim: float) -> None:
            uf.union(a_id, b_id)
            key = (a_id, b_id) if a_id < b_id else (b_id, a_id)
            prev = edge_meta.get(key)
            if not prev or sim > prev["similarity_pct"] or (sim == prev["similarity_pct"] and dist < prev["hamming_distance"]):
                edge_meta[key] = {
                    "match_tier": tier,
                    "hamming_distance": dist,
                    "similarity_pct": round(sim, 2),
                }

        for aid in sorted(target_set):
            me = pool_map.get(aid)
            if not me or not me["ymd"]:
                continue
            try:
                base_dt = datetime.strptime(me["ymd"], "%Y-%m-%d")
            except ValueError:
                continue
            cands = []
            for delta in (-1, 0, 1):
                d_str = (base_dt + timedelta(days=delta)).strftime("%Y-%m-%d")
                cands.extend(by_date_kind.get((d_str, me["kind"]), []))

            # Also pair same-stem photo + video (e.g. Live Photo companion IMG_7098.HEIC + IMG_7098.MOV)
            if me["stem"]:
                for delta in (-1, 0, 1):
                    d_str = (base_dt + timedelta(days=delta)).strftime("%Y-%m-%d")
                    for c in by_date_stem.get((d_str, me["stem"]), []):
                        if c["asset_id"] == aid or c["kind"] == me["kind"]:
                            continue
                        if abs(c["unix_ts"] - me["unix_ts"]) <= 30.0:
                            _record(aid, c["asset_id"], "Tier 2: Same-Name Photo+Video Pair", 0, 99.0)

            matched_meta = False
            for c in cands:
                cid = c["asset_id"]
                if cid == aid:
                    continue
                dt_diff = abs(c["unix_ts"] - me["unix_ts"])
                if dt_diff > 86400:
                    continue
                if me["size"] > 0 and c["size"] == me["size"] and (me["stem"] == c["stem"] or dt_diff <= 2.0):
                    _record(aid, cid, "Tier 1: Exact Byte+Date", 0, 100.0)
                    matched_meta = True
                elif me["size"] > 0 and c["size"] == me["size"] and me["ext"] == c["ext"]:
                    _record(aid, cid, "Tier 1: Exact Byte+Date", 0, 100.0)
                    matched_meta = True
                elif me["stem"] and c["stem"] == me["stem"] and dt_diff <= 10.0:
                    tier = "Tier 2: Same Name+Time" if me["ext"] == c["ext"] else "Tier 2: Format/Quality Pair"
                    sim = 99.5 if me["ext"] == c["ext"] else 99.0
                    _record(aid, cid, tier, 0, sim)
                    matched_meta = True

            if use_phash and me["kind"] == 0 and not matched_meta and (getattr(mod, "HAS_IMAGEHASH", False) or cached_hashes_db):
                my_h = _get_phash_int(me)
                if my_h is not None:
                    near_cands = sorted(
                        [c for c in cands if c["asset_id"] != aid and abs(c["unix_ts"] - me["unix_ts"]) <= 86400],
                        key=lambda x: abs(x["unix_ts"] - me["unix_ts"]),
                    )[:40]
                    for c in near_cands:
                        ch = _get_phash_int(c)
                        if ch is None:
                            continue
                        dist = (my_h ^ ch).bit_count()
                        if dist <= getattr(mod, "PHASH_MAX_HAMMING_DIST", 6):
                            sim = max(0.0, 1.0 - (dist / 64.0)) * 100.0
                            _record(aid, c["asset_id"], "Tier 2.5: Visual pHash", dist, sim)

        if new_hashes_to_persist:
            cur.executemany(
                """
                INSERT OR REPLACE INTO asset_phash_cache (asset_id, zfilename, file_size, phash)
                VALUES (?, ?, ?, ?)
                """,
                new_hashes_to_persist,
            )

        components: dict[str, list[dict]] = {}
        for aid, info in pool_map.items():
            components.setdefault(uf.find(aid), []).append(info)

        dup_map: dict[str, dict] = {}
        ext_prio_map = getattr(mod, "EXTENSION_PRIORITY", {"heic": 0, "heif": 0, "dng": 1, "raw": 1, "png": 2, "jpg": 3, "jpeg": 3, "mp4": 4, "mov": 5})
        excluded_names = getattr(mod, "EXCLUDED_ALBUM_NAMES", ("ignore", "skippublishing", "topscore excluded", "highrated assets"))

        def _keeper_rank(m: dict) -> tuple:
            mom = (m.get("moment") or "").strip()
            is_assigned = 1 if mom and mom.lower() not in excluded_names else 0
            above_thresh = 1 if m["score"] > target_threshold else 0
            is_still_photo = 1 if m["kind"] == 0 else 0
            is_heic = 1 if m["ext"] in ("heic", "heif") else 0
            pixels = (m["width"] or 0) * (m["height"] or 0)
            pixel_bucket = int(pixels // 100000)
            ext_prio = ext_prio_map.get(m["ext"], 99)
            clean_name = 0 if mod.has_copy_suffix(m["filename"]) else 1
            fav = 1 if (m.get("apple_favorite") or m.get("google_favorite")) else 0
            return (
                is_assigned,
                is_heic,
                is_still_photo,
                above_thresh,
                pixel_bucket,
                -ext_prio,
                m["size"],
                round(m["score"], 4),
                clean_name,
                fav,
                m["asset_id"],
            )

        for _root, members in components.items():
            if len(members) < 2 or not any(m["asset_id"] in target_set for m in members):
                continue
            keeper = max(members, key=_keeper_rank)
            keeper_id = keeper["asset_id"]
            for m in members:
                mid = m["asset_id"]
                if mid == keeper_id or mid not in target_set:
                    continue
                ek = (mid, keeper_id) if mid < keeper_id else (keeper_id, mid)
                em = edge_meta.get(ek) or {"match_tier": "Moment Duplicate", "hamming_distance": 0, "similarity_pct": 98.0}
                dup_map[mid] = {
                    "is_duplicate_copy": True,
                    "duplicate_keeper_id": keeper_id,
                    "duplicate_keeper_filename": keeper["filename"],
                    "duplicate_keeper_moment": keeper["moment"],
                    "duplicate_match_tier": em["match_tier"],
                    "duplicate_similarity_pct": em["similarity_pct"],
                }
        return dup_map
    except Exception:
        return {}


def _get_pipeline_python_and_dedup_script() -> tuple[str, Path]:
    python_bin = "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
    if not os.path.exists(python_bin):
        python_bin = sys.executable
    script_path = _media_mod.REPOS["media-organizer-pipeline"] / "scripts" / "dedup_unassigned_moments.py"
    return python_bin, script_path


@router.post("/mode-m/dedup-preview")
def preview_mode_m_intake_dedup():
    """Runs Media-Intake multi-tier dedup & visual comparison before Proposed Moment grouping (dry run)."""
    python_bin, script_path = _get_pipeline_python_and_dedup_script()
    if not script_path.exists():
        raise HTTPException(status_code=404, detail=f"Script not found: {script_path}")
    try:
        proc = subprocess.run(
            [python_bin, str(script_path), "--dry-run", "--json"],
            cwd=str(_media_mod.REPOS["media-organizer-pipeline"]),
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": proc.stderr.strip() or proc.stdout.strip() or f"Exit code {proc.returncode}"}
        data = json.loads(proc.stdout)
        _intake_dedup_cache["timestamp"] = time.time()
        _intake_dedup_cache["dup_ids"] = {d["duplicate_asset_id"] for d in data.get("duplicates", [])}
        return {"ok": True, **data}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/mode-m/dedup-apply")
def apply_mode_m_intake_dedup(req: _media_mod.ModeMDedupApplyRequest):
    """Adds identified duplicate assets to Apple Photos 'Ignore' album & local DB so they leave Proposed Moment groups."""
    clean_ids = [aid.strip() for aid in (req.asset_ids or []) if aid and aid.strip()]
    if not clean_ids:
        return {"ok": False, "error": "No asset_ids provided"}
    python_bin, script_path = _get_pipeline_python_and_dedup_script()
    if not script_path.exists():
        raise HTTPException(status_code=404, detail=f"Script not found: {script_path}")
    try:
        proc = subprocess.run(
            [python_bin, str(script_path), "--apply", "--json", "--asset-ids", *clean_ids],
            cwd=str(_media_mod.REPOS["media-organizer-pipeline"]),
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": proc.stderr.strip() or proc.stdout.strip() or f"Exit code {proc.returncode}"}
        data = json.loads(proc.stdout)
        _intake_dedup_cache["timestamp"] = 0.0
        _intake_dedup_cache["dup_ids"] = set()
        return data
    except Exception as e:
        return {"ok": False, "error": str(e)}


class GroupingRulesUpdateRequest(BaseModel):
    rules: Optional[dict[str, bool]] = None
    refuse_cluster: Optional[str] = None
    restore_cluster: Optional[str] = None
    split_asset_ids: Optional[list[str]] = None
    split_target_group: Optional[str] = None
    split_source_group: Optional[str] = None
    clear_split_group: Optional[str] = None
    clear_split_asset_ids: Optional[list[str]] = None
    reset_defaults: bool = False


@router.post("/mode-m/grouping-rules")
def update_mode_m_grouping_rules(req: GroupingRulesUpdateRequest):
    """Persist enabled/refused grouping rules, refused clusters, and per-asset event splits in media_organizer.db."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    valid_ids = {r["id"] for r in _media_mod.DEFAULT_GROUPING_RULES}
    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            _media_mod._ensure_grouping_rule_tables(cur)

            if req.reset_defaults:
                cur.execute("DELETE FROM mode_m_grouping_rules")
                cur.execute("DELETE FROM mode_m_refused_clusters")
                cur.execute("DELETE FROM mode_m_asset_splits")
            else:
                if req.rules:
                    for rid, en in req.rules.items():
                        if rid in valid_ids:
                            cur.execute(
                                """
                                INSERT INTO mode_m_grouping_rules (rule_id, enabled, updated_at_utc)
                                VALUES (?, ?, datetime('now'))
                                ON CONFLICT(rule_id) DO UPDATE SET
                                    enabled = excluded.enabled,
                                    updated_at_utc = excluded.updated_at_utc
                                """,
                                (rid, 1 if en else 0),
                            )
                if req.refuse_cluster:
                    ck = req.refuse_cluster.strip()
                    if ck:
                        cur.execute(
                            """
                            INSERT OR REPLACE INTO mode_m_refused_clusters (cluster_key, refused_at_utc)
                            VALUES (?, datetime('now'))
                            """,
                            (ck,),
                        )
                if req.restore_cluster:
                    ck = req.restore_cluster.strip()
                    if ck:
                        cur.execute("DELETE FROM mode_m_refused_clusters WHERE cluster_key = ?", (ck,))
                        cur.execute(
                            "DELETE FROM mode_m_asset_splits WHERE source_group = ? AND target_group = '__INDIVIDUAL__'",
                            (ck,),
                        )
                if req.split_asset_ids and req.split_target_group:
                    tgt = req.split_target_group.strip()
                    src = (req.split_source_group or "").strip() or None
                    if tgt:
                        for raw_aid in req.split_asset_ids:
                            aid = (raw_aid or "").strip()
                            if aid:
                                cur.execute(
                                    """
                                    INSERT INTO mode_m_asset_splits (asset_id, target_group, source_group, updated_at_utc)
                                    VALUES (?, ?, ?, datetime('now'))
                                    ON CONFLICT(asset_id) DO UPDATE SET
                                        target_group = excluded.target_group,
                                        source_group = COALESCE(excluded.source_group, mode_m_asset_splits.source_group),
                                        updated_at_utc = excluded.updated_at_utc
                                    """,
                                    (aid, tgt, src),
                                )
                if req.clear_split_group:
                    cg = req.clear_split_group.strip()
                    if cg:
                        cur.execute("DELETE FROM mode_m_asset_splits WHERE target_group = ?", (cg,))
                if req.clear_split_asset_ids:
                    clean_clr = [(a or "").strip() for a in req.clear_split_asset_ids if (a or "").strip()]
                    if clean_clr:
                        ph = ",".join("?" for _ in clean_clr)
                        cur.execute(f"DELETE FROM mode_m_asset_splits WHERE asset_id IN ({ph})", clean_clr)

            conn.commit()
            rules_map, refused, splits = _media_mod._load_grouping_rules_state(cur)
            custom_split_groups = sorted({tgt for tgt, _src in splits.values() if tgt and tgt != "__INDIVIDUAL__"})
            return {
                "ok": True,
                "rules": rules_map,
                "refused_clusters": sorted(refused),
                "custom_split_groups": custom_split_groups,
            }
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


def _allocate_synthetic_album_pk(cur: sqlite3.Cursor) -> int:
    row = cur.execute("SELECT COALESCE(MIN(album_pk), 0) FROM media_organizer_albums").fetchone()
    min_pk = int(row[0]) if row and row[0] is not None else 0
    return min(min_pk, -10000) - 1


def _insert_album_asset_row_if_missing(cur: sqlite3.Cursor, album_pk: int, aid: str) -> bool:
    """Insert an asset into media_organizer_album_assets with metadata and synced_at_utc if absent."""
    exists = cur.execute(
        "SELECT 1 FROM media_organizer_album_assets WHERE album_pk = ? AND asset_id = ? LIMIT 1",
        (album_pk, aid),
    ).fetchone()
    if exists:
        return False
    cur.execute(
        """
        INSERT INTO media_organizer_album_assets (album_pk, asset_id, original_filename, date_created_utc, synced_at_utc)
        SELECT ?, ?, a.original_filename, a.date_created_utc, datetime('now')
        FROM assets a
        WHERE a.asset_id = ?
        LIMIT 1
        """,
        (album_pk, aid, aid),
    )
    if cur.rowcount == 0:
        cur.execute(
            """
            INSERT INTO media_organizer_album_assets (album_pk, asset_id, synced_at_utc)
            VALUES (?, ?, datetime('now'))
            """,
            (album_pk, aid),
        )
    return True


def _bulk_insert_album_asset_rows_if_missing(
    cur: sqlite3.Cursor, album_pk: int, aids: list[str], chunk_size: int = 500
) -> int:
    """Bulk insert assets into media_organizer_album_assets in efficient chunks."""
    clean_aids = [s.strip() for s in aids if s and s.strip()]
    if not clean_aids:
        return 0
    total_inserted = 0
    for chunk in _media_mod._iter_id_chunks(clean_aids, chunk_size):
        ph = ",".join("?" for _ in chunk)
        existing_rows = cur.execute(
            f"SELECT asset_id FROM media_organizer_album_assets WHERE album_pk = ? AND asset_id IN ({ph})",
            [album_pk, *chunk],
        ).fetchall()
        existing_set = {r[0] for r in existing_rows if r[0]}
        needed_aids = [a for a in chunk if a not in existing_set]
        if not needed_aids:
            continue
        ph_needed = ",".join("?" for _ in needed_aids)
        _media_mod._execute_with_retry(
            cur,
            f"""
            INSERT INTO media_organizer_album_assets (album_pk, asset_id, original_filename, date_created_utc, synced_at_utc)
            SELECT ?, a.asset_id, a.original_filename, a.date_created_utc, datetime('now')
            FROM assets a
            WHERE a.asset_id IN ({ph_needed})
            """,
            [album_pk, *needed_aids],
        )
        if cur.rowcount < len(needed_aids):
            _media_mod._executemany_with_retry(
                cur,
                """
                INSERT OR IGNORE INTO media_organizer_album_assets (album_pk, asset_id, synced_at_utc)
                VALUES (?, ?, datetime('now'))
                """,
                [(album_pk, a) for a in needed_aids],
            )
        total_inserted += len(needed_aids)
    return total_inserted


