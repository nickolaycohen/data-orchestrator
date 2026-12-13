"""Mode [M] Grouping Rules, Multi-Day GPS Clustering & CLI Step 2 Simulation Helpers."""

import re
import sqlite3
from datetime import datetime
from typing import Optional

from backend.routers import media as _m


def _haversine_meters(*args, **kwargs):
    return _m._haversine_meters(*args, **kwargs)


DEFAULT_GROUPING_RULES = [
    {
        "id": "existing_proximity",
        "priority": 1,
        "name": "Existing Moment Proximity",
        "description": "Attach unassigned assets into an existing Moment album when captured <4h apart, GPS <1000m (≤3d), or same bulk import (<24h).",
        "default_enabled": True,
    },
    {
        "id": "photos_moment",
        "priority": 2,
        "name": "Apple Photos Moment Title",
        "description": "Group assets that share an Apple Photos generated Moment title/subtitle and calendar date (YYYY-MM-DD - Title).",
        "default_enabled": True,
    },
    {
        "id": "photos_gps_guard",
        "priority": 3,
        "name": "Photos Moment GPS & Time Guard",
        "description": "Split assets out of an Apple Photos Moment Title if GPS differs >5 km or GPS is missing with >2h gap from the location-verified photos.",
        "default_enabled": True,
    },
    {
        "id": "misdated_duplicate_triage",
        "priority": 4,
        "name": "Misdated / Duplicate Triage",
        "description": "Quarantine assets with zero EXIF dates (0000:00:00), recovery/duplicate filenames (Dupl~, ~001, f########), or duplicate-heavy corrupt import batches instead of treating them as Moment events.",
        "default_enabled": True,
    },
    {
        "id": "multiday_gps",
        "priority": 5,
        "name": "Multi-Day GPS Location",
        "description": "Merge non-home unassigned events captured across nearby days (≤5d gap) when GPS metadata is within ≤3 km into a multi-day event.",
        "default_enabled": True,
    },
    {
        "id": "time_gps_session",
        "priority": 6,
        "name": "Time & GPS Session Clustering",
        "description": "Group remaining uncategorized assets within ≤2h and ≤500m GPS into finer sub-event sessions instead of full-day buckets.",
        "default_enabled": False,
    },
    {
        "id": "same_date",
        "priority": 7,
        "name": "Same-Date Fallback Grouping",
        "description": "Imply remaining uncategorized assets captured on the same calendar date belong together (YYYY-MM-DD - Uncategorized). Refuse to keep individual.",
        "default_enabled": True,
    },
]

_RULE_LABELS = {
    "existing_proximity": "Existing Moment Proximity",
    "photos_moment": "Apple Photos Moment Title",
    "photos_gps_guard": "Photos GPS & Time Guard",
    "misdated_duplicate_triage": "Misdated / Duplicate Triage",
    "multiday_gps": "Multi-Day GPS Location",
    "time_gps_session": "Time & GPS Session",
    "same_date": "Same-Date Grouping",
    "custom_split": "Manual Event Split",
    "ungrouped": "Ungrouped (Date Rule Refused)",
    "refused_cluster": "Individual (Grouping Refused)",
}


def _ensure_grouping_rule_tables(cur) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS mode_m_grouping_rules (
            rule_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL,
            updated_at_utc TEXT NOT NULL
        )
        """
    )
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS mode_m_refused_clusters (
            cluster_key TEXT PRIMARY KEY,
            refused_at_utc TEXT NOT NULL
        )
        """
    )
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS mode_m_asset_splits (
            asset_id TEXT PRIMARY KEY,
            target_group TEXT NOT NULL,
            source_group TEXT,
            updated_at_utc TEXT NOT NULL
        )
        """
    )


def _load_grouping_rules_state(cur) -> tuple[dict[str, bool], set[str], dict[str, tuple[str, Optional[str]]]]:
    rules_map = {r["id"]: bool(r["default_enabled"]) for r in DEFAULT_GROUPING_RULES}
    refused: set[str] = set()
    asset_splits: dict[str, tuple[str, Optional[str]]] = {}
    try:
        has_rules = cur.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mode_m_grouping_rules' LIMIT 1"
        ).fetchone()
        if has_rules:
            for rid, en in cur.execute("SELECT rule_id, enabled FROM mode_m_grouping_rules").fetchall():
                if rid in rules_map:
                    rules_map[rid] = bool(en)
        has_ref = cur.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mode_m_refused_clusters' LIMIT 1"
        ).fetchone()
        if has_ref:
            for (ck,) in cur.execute("SELECT cluster_key FROM mode_m_refused_clusters").fetchall():
                if ck:
                    refused.add(ck)
        has_splits = cur.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='mode_m_asset_splits' LIMIT 1"
        ).fetchone()
        if has_splits:
            for aid, tgt, src in cur.execute(
                "SELECT asset_id, target_group, source_group FROM mode_m_asset_splits"
            ).fetchall():
                if aid and tgt:
                    asset_splits[aid] = (tgt, src)
    except Exception:
        pass
    return rules_map, refused, asset_splits


def _apply_multiday_gps_rule(
    grouped_moments: dict,
    row_pre_meta: dict,
    gps_by_aid: dict[str, tuple[float, float]],
    home_gps_centroids: list[tuple[float, float]],
    max_distance_m: float = 3000.0,
    max_gap_days: int = 5,
) -> dict:
    """Merge non-home unassigned clusters sharing similar GPS metadata (≤3 km) across nearby days (≤5d gap)."""
    eligible_rules = {"photos_moment", "photos_gps_guard", "time_gps_session", "same_date", "ungrouped"}
    candidates: list[dict] = []

    for folder_key, grp in grouped_moments.items():
        if grp.get("rule_id") not in eligible_rules:
            continue
        assets = grp.get("assets") or []
        gps_pts = [gps_by_aid[a["asset_id"]] for a in assets if a["asset_id"] in gps_by_aid]
        dts = [row_pre_meta[a["asset_id"]][4] for a in assets if a["asset_id"] in row_pre_meta and row_pre_meta[a["asset_id"]][4] is not None]
        dates = {row_pre_meta[a["asset_id"]][1] for a in assets if a["asset_id"] in row_pre_meta}
        if not gps_pts or not dts or not dates:
            continue
        c_lat = sum(p[0] for p in gps_pts) / len(gps_pts)
        c_lon = sum(p[1] for p in gps_pts) / len(gps_pts)
        # Skip mixed-city buckets that already span >5 km internally
        if len(gps_pts) > 1 and max(_haversine_meters(c_lat, c_lon, p[0], p[1]) for p in gps_pts) > 5000.0:
            continue
        # Exclude primary residence / frequent daily cells so home snapshots aren't merged across weeks
        if any(_haversine_meters(c_lat, c_lon, h_lat, h_lon) <= 2500.0 for h_lat, h_lon in home_gps_centroids):
            continue
        candidates.append({
            "key": folder_key,
            "lat": c_lat,
            "lon": c_lon,
            "min_dt": min(dts),
            "max_dt": max(dts),
            "dates": dates,
        })

    if len(candidates) < 2:
        return grouped_moments

    n = len(candidates)
    parent = list(range(n))

    def _find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def _union(x: int, y: int) -> None:
        rx, ry = _find(x), _find(y)
        if rx != ry:
            parent[rx] = ry

    max_gap_sec = max_gap_days * 86400.0
    for i in range(n):
        ci = candidates[i]
        for j in range(i + 1, n):
            cj = candidates[j]
            gap_sec = (max(ci["min_dt"], cj["min_dt"]) - min(ci["max_dt"], cj["max_dt"])).total_seconds()
            if gap_sec > max_gap_sec:
                continue
            if _haversine_meters(ci["lat"], ci["lon"], cj["lat"], cj["lon"]) <= max_distance_m:
                _union(i, j)

    comps: dict[int, list[dict]] = {}
    for i in range(n):
        comps.setdefault(_find(i), []).append(candidates[i])

    key_to_comp: dict[str, dict] = {}
    skip_keys: set[str] = set()
    used_new_keys: set[str] = set()
    existing_keys = set(grouped_moments.keys())

    for items in comps.values():
        if len(items) < 2:
            continue
        all_dates: set[str] = set()
        for it in items:
            all_dates |= it["dates"]
        if len(all_dates) < 2:
            continue

        sorted_items = sorted(items, key=lambda it: (it["min_dt"], it["key"]))
        merged_dates = sorted(all_dates)
        d_start, d_end = merged_dates[0], merged_dates[-1]
        date_span = f"{d_start}..{d_end[5:]}" if d_start[:4] == d_end[:4] else f"{d_start}..{d_end}"

        mean_lat = sum(it["lat"] for it in sorted_items) / len(sorted_items)
        mean_lon = sum(it["lon"] for it in sorted_items) / len(sorted_items)
        spread_m = max(
            (_haversine_meters(a["lat"], a["lon"], b["lat"], b["lon"]) for a in sorted_items for b in sorted_items),
            default=0.0,
        )
        spread_str = f"{spread_m:.0f}m" if spread_m < 1000.0 else f"{spread_m / 1000.0:.1f} km"

        # Prefer specific non-generic Apple Photos Moment title when available
        title_counts: dict[str, int] = {}
        title_first_dt: dict[str, datetime] = {}
        for it in sorted_items:
            grp = grouped_moments[it["key"]]
            for asset in grp.get("assets") or []:
                raw_title = (row_pre_meta.get(asset["asset_id"]) or (None, None, None, None))[3]
                if raw_title and raw_title.lower() != "uncategorized":
                    title_counts[raw_title] = title_counts.get(raw_title, 0) + 1
                    dt_val = row_pre_meta[asset["asset_id"]][4] or it["min_dt"]
                    if raw_title not in title_first_dt or dt_val < title_first_dt[raw_title]:
                        title_first_dt[raw_title] = dt_val

        if title_counts:
            best_title = min(
                title_counts.keys(),
                key=lambda t: (-title_counts[t], title_first_dt.get(t, datetime.max), t),
            )
        else:
            best_title = f"Location ({mean_lat:.3f}, {mean_lon:.3f})"

        new_folder = f"{date_span} - {best_title}"
        if (new_folder in existing_keys and new_folder not in {it["key"] for it in sorted_items}) or new_folder in used_new_keys:
            new_folder = f"{new_folder} (Multi-Day GPS)"
        used_new_keys.add(new_folder)

        rule_reason = (
            f"Multi-day GPS match across {len(merged_dates)} days ({date_span}, "
            f"centroid span ≤{spread_str} at {mean_lat:.4f}, {mean_lon:.4f})"
        )

        merged_assets: list[dict] = []
        merged_months: set[str] = set()
        max_sc = float("-inf")
        min_sc = float("inf")
        for it in sorted_items:
            old_k = it["key"]
            skip_keys.add(old_k)
            grp = grouped_moments[old_k]
            merged_months |= set(grp["months"])
            max_sc = max(max_sc, grp["max_score"])
            min_sc = min(min_sc, grp["min_score"])
            for asset in grp["assets"]:
                new_asset = dict(asset)
                new_asset["rule_id"] = "multiday_gps"
                new_asset["rule_label"] = _RULE_LABELS["multiday_gps"]
                new_asset["assigned_moment"] = f"Proposed: {new_folder}"
                prev_notes = new_asset.get("notes") or ""
                if prev_notes.startswith("Nearest Existing:") or prev_notes.startswith("Match:"):
                    new_asset["notes"] = f"{prev_notes} · {rule_reason}"
                else:
                    new_asset["notes"] = rule_reason
                merged_assets.append(new_asset)

        key_to_comp[sorted_items[0]["key"]] = {
            "orig_rank": 0,
            "folder": new_folder,
            "group_type": "Multi-Day GPS Event",
            "rule_id": "multiday_gps",
            "rule_label": _RULE_LABELS["multiday_gps"],
            "rule_reason": rule_reason,
            "refused_from_group": None,
            "asset_count": 0,
            "score_span": f"{max_sc:.4f} .. {min_sc:.4f}" if len(merged_assets) > 1 else f"{max_sc:.4f}",
            "max_score": max_sc,
            "min_score": min_sc,
            "months": merged_months,
            "assets": merged_assets,
        }

    if not skip_keys:
        return grouped_moments

    merged_result: dict = {}
    for folder_key, grp in grouped_moments.items():
        if folder_key in key_to_comp:
            comp_grp = key_to_comp[folder_key]
            merged_result[comp_grp["folder"]] = comp_grp
        elif folder_key not in skip_keys:
            merged_result[folder_key] = grp
    return merged_result


_LEGACY_CAM_MODELS = {"E5700", "Canon EOS DIGITAL REBEL", "COOLPIX 5700"}
_RECOVERY_FN_RE = re.compile(r"^(?:dupl~|~\d+|f\d{6,}\.)", re.IGNORECASE)
_LEGACY_MOV_DSCN_RE = re.compile(r"^(?:mov|dscn)\d+", re.IGNORECASE)


def _detect_misdated_duplicate_assets(
    cur,
    unassigned_rows: list,
    row_pre_meta: dict,
    asset_splits: dict,
    intake_dup_ids: set[str],
) -> tuple[dict[str, str], dict[str, dict]]:
    """Identify misdated/zero-EXIF/recovery-filename assets and duplicate-heavy corrupt import batches."""
    aids = [r[0] for r in unassigned_rows if r[0] not in asset_splits]
    if not aids:
        return {}, {}

    exif_ts_by_aid: dict[str, str] = {}
    legacy_fn_candidates: set[str] = set()
    for r in unassigned_rows:
        aid, fn = r[0], (r[1] or "")
        if aid in asset_splits:
            continue
        if _LEGACY_MOV_DSCN_RE.match(fn):
            legacy_fn_candidates.add(fn.lower())

    enriched_protected_aids: set[str] = set()
    try:
        ast_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
    except sqlite3.Error:
        ast_cols = set()
    org_feat_cond = "OR COALESCE(ast.organizer_featured, 0) = 1" if "organizer_featured" in ast_cols else ""
    apple_feat_cond = "OR COALESCE(ast.mobile_apple_photos_featured_photos, 0) = 1" if "mobile_apple_photos_featured_photos" in ast_cols else ""
    monthly_cond = "OR COALESCE(ast.apple_photos_monthly_selection, 0) = 1" if "apple_photos_monthly_selection" in ast_cols else ""

    for i in range(0, len(aids), 450):
        chunk = aids[i:i + 450]
        ph = ",".join("?" for _ in chunk)
        cur.execute(
            f"""
            SELECT za.ZUUID, aaa.ZEXIFTIMESTAMPSTRING
            FROM ZASSET za
            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
            WHERE za.ZUUID IN ({ph})
            """,
            chunk,
        )
        for z_uuid, ex_ts in cur.fetchall():
            if ex_ts:
                exif_ts_by_aid[z_uuid] = str(ex_ts)
        try:
            cur.execute(
                f"""
                SELECT ast.asset_id
                FROM assets ast
                LEFT JOIN ZASSET za ON za.ZUUID = ast.asset_id
                WHERE ast.asset_id IN ({ph})
                  AND (
                      COALESCE(ast.apple_favorite, 0) = 1
                      OR COALESCE(za.ZFAVORITE, 0) = 1
                      OR COALESCE(ast.google_favorite, 0) = 1
                      {apple_feat_cond}
                      {monthly_cond}
                      {org_feat_cond}
                  )
                """,
                chunk,
            )
            for (prot_aid,) in cur.fetchall():
                if prot_aid:
                    enriched_protected_aids.add(prot_aid)
        except sqlite3.Error:
            pass

    pre2015_legacy_fns: set[str] = set()
    if legacy_fn_candidates:
        fn_list = list(legacy_fn_candidates)
        for i in range(0, len(fn_list), 450):
            chunk = fn_list[i:i + 450]
            ph = ",".join("?" for _ in chunk)
            cur.execute(
                f"""
                SELECT DISTINCT LOWER(original_filename)
                FROM assets
                WHERE LOWER(original_filename) IN ({ph})
                  AND date_created_utc < '2015-01-01'
                """,
                chunk,
            )
            for (lfn,) in cur.fetchall():
                if lfn:
                    pre2015_legacy_fns.add(lfn)

    direct_reasons: dict[str, list[str]] = {}
    direct_kinds: dict[str, set[str]] = {}
    batch_groups: dict[tuple[str, str], list[tuple[str, str]]] = {}

    for row_tuple in unassigned_rows:
        aid, fn, imp_id, cam_model = row_tuple[0], (row_tuple[1] or ""), row_tuple[5], (row_tuple[15] or "")
        if aid in asset_splits or aid in enriched_protected_aids:
            continue
        captured_date = row_pre_meta[aid][1]
        cap_year = int(captured_date[:4]) if captured_date[:4].isdigit() else 0
        exif_ts = (exif_ts_by_aid.get(aid) or "").strip()

        reasons: list[str] = []
        kinds: set[str] = set()
        if exif_ts.startswith("0000"):
            reasons.append("Zero EXIF date (0000:00:00)")
            kinds.add("zero_exif")
        if _RECOVERY_FN_RE.match(fn) or "~" in fn.rsplit(".", 1)[0]:
            reasons.append("Recovery/duplicate filename")
            kinds.add("recovery_fn")
        if cap_year >= 2018 and (
            cam_model in _LEGACY_CAM_MODELS
            or (_LEGACY_MOV_DSCN_RE.match(fn) and fn.lower() in pre2015_legacy_fns)
        ):
            reasons.append(f"Legacy 2000s media dated {cap_year}")
            kinds.add("legacy_misdate")

        if reasons:
            direct_reasons[aid] = reasons
            direct_kinds[aid] = kinds
        if imp_id:
            batch_groups.setdefault((captured_date, str(imp_id)), []).append((aid, fn))

    quarantined_reason: dict[str, str] = {}
    triage_stats: dict[str, dict] = {}

    # Propagate across corrupt bulk-import batches on the same date (e.g. legacy recovery folder imported on 2020-10-19)
    propagated_batch_info: dict[str, str] = {}
    for (c_date, imp_str), members in batch_groups.items():
        if len(members) < 4:
            continue
        n_direct = sum(1 for a_id, _fn in members if a_id in direct_reasons)
        n_dup = sum(1 for a_id, _fn in members if a_id in intake_dup_ids)
        if (n_direct >= 3 or n_direct / len(members) >= 0.4) and (
            n_dup / len(members) >= 0.35 or n_direct / len(members) >= 0.5
        ):
            for a_id, _fn in members:
                if a_id not in direct_reasons and a_id not in enriched_protected_aids:
                    propagated_batch_info[a_id] = f"Corrupt/duplicate bulk import #{imp_str} ({n_direct}/{len(members)} misdated)"

    for row_tuple in unassigned_rows:
        aid = row_tuple[0]
        if aid not in direct_reasons and aid not in propagated_batch_info:
            continue
        captured_date = row_pre_meta[aid][1]
        folder_key = f"{captured_date} - Misdated / Duplicate Triage"
        st = triage_stats.setdefault(folder_key, {"zero_exif": 0, "recovery": 0, "dup_copies": 0, "total": 0})
        st["total"] += 1
        kinds = direct_kinds.get(aid, set())
        if "zero_exif" in kinds:
            st["zero_exif"] += 1
        if "recovery_fn" in kinds or "legacy_misdate" in kinds:
            st["recovery"] += 1
        if aid in intake_dup_ids:
            st["dup_copies"] += 1

        if aid in direct_reasons:
            quarantined_reason[aid] = "; ".join(direct_reasons[aid])
        else:
            quarantined_reason[aid] = propagated_batch_info[aid]

    return quarantined_reason, triage_stats


def _build_cli_step2_simulation(
    ranked_moments: list[dict],
    pending_publishing_entries: list[dict],
    *,
    threshold_aligned: bool,
    needs_sync_count: int,
    unassigned_count: int,
    lacie_mounted: bool,
) -> dict:
    """Build a read-only simulation of CLI Mode [M] Step 2 (`pipeline_planner.py`)."""
    has_pending_curation = any(m["display_stage"] in ("M200", "M300") for m in ranked_moments)
    if has_pending_curation:
        table_title = "🌟 M200: Proposed Moments in ToBeCurated (Require Curation & Move to Curated)"
        console_moments = [m for m in ranked_moments if m["display_stage"] in ("M200", "M300")]
    else:
        table_title = "🌟 Publishing Candidates (Mode [M])"
        console_moments = list(ranked_moments)

    console_moments.sort(
        key=lambda x: (
            x["display_stage"] == "M300",
            x["needs_update"],
            x["rank_score"] if x["needs_update"] else x["avg_score"],
        ),
        reverse=True,
    )

    all_needs_folder = bool(
        has_pending_curation
        and console_moments
        and all(m["curated_str"] == "📁 Needs Folder" for m in console_moments)
    )

    needs_update_cnt = sum(1 for m in console_moments if m["needs_update"])
    up_to_date_cnt = len(console_moments) - needs_update_cnt
    m200_cnt = sum(1 for m in ranked_moments if m["display_stage"] == "M200")
    m300_cnt = sum(1 for m in ranked_moments if m["display_stage"] == "M300")
    m100_cnt = sum(1 for m in ranked_moments if m["display_stage"] == "M100")

    console_rows = []
    for idx, m in enumerate(console_moments[:60], 1):
        row_copy = dict(m)
        row_copy["no"] = idx
        console_rows.append(row_copy)

    # Classify Curated Moments Pending Publishing (CLI 5 subsections, Top 20 per bucket)
    pub_tbc_all = sorted(
        [e for e in pending_publishing_entries if e["total_qualified"] >= 2 and e["can_publish_ok"] and e["to_be_curated_exists"]],
        key=lambda e: -e["avg_proposed"],
    )
    pub_clean_all = sorted(
        [e for e in pending_publishing_entries if e["total_qualified"] >= 2 and e["can_publish_ok"] and not e["to_be_curated_exists"]],
        key=lambda e: -e["avg_proposed"],
    )
    pend_cur_all = sorted(
        [e for e in pending_publishing_entries if e["total_qualified"] >= 2 and not e["can_publish_ok"] and e["to_be_curated_exists"]],
        key=lambda e: -e["avg_proposed"],
    )
    pend_cool_all = sorted(
        [e for e in pending_publishing_entries if e["total_qualified"] >= 2 and not e["can_publish_ok"] and not e["to_be_curated_exists"]],
        key=lambda e: -e["avg_proposed"],
    )
    disjoint_pend_all = sorted(
        [e for e in pending_publishing_entries if e["total_qualified"] < 2],
        key=lambda e: -e["avg_proposed"],
    )
    pub_tbc = pub_tbc_all[:20]
    pub_clean = pub_clean_all[:20]
    pend_cur = pend_cur_all[:20]
    pend_cool = pend_cool_all[:20]
    disjoint_pend = disjoint_pend_all[:20]

    if not threshold_aligned:
        gate = "threshold_unaligned"
        gate_label = f"Step 1 Threshold Unaligned ({unassigned_count} unassigned above min)"
        next_prompt = (
            f"CLI Step 1 remains active until {unassigned_count} unassigned high-rank asset(s) are grouped/assigned to Moments; "
            "once aligned, CLI enters Step 2 below."
        )
    elif all_needs_folder:
        gate = "auto_option_2_export"
        gate_label = f"Auto Option [2] Export Ready ({len(console_moments)} M300 folders)"
        next_prompt = (
            f"All {len(console_moments)} M200/M300 Moment(s) are '📁 Needs Folder' — CLI automatically runs "
            "Option [2] (Export Curated Album -> LaCie) and re-evaluates into Publishing Candidates."
        )
    elif has_pending_curation:
        gate = "pending_curation_m200_m300"
        gate_label = f"Gated at M200/M300 Curation ({m200_cnt} M200 · {m300_cnt} M300)"
        parts = []
        if needs_update_cnt > 0:
            parts.append(f"Option [1] sync needed on {needs_update_cnt} Moment(s)")
        parts.append(
            f"inspect ToBeCurated/[Moment] and move selection to Curated/[Moment] ({up_to_date_cnt} up-to-date)"
        )
        next_prompt = "CLI stays on M200/M300 Curation Table: " + "; ".join(parts) + " before unlocking Publishing Candidates."
    else:
        gate = "unlocked_publishing_candidates"
        gate_label = "Unlocked: Publishing Candidates & Pending Publishing"
        parts = []
        if pub_clean:
            parts.append(f"{len(pub_clean)} Ready (Clean)")
        if pub_tbc:
            parts.append(f"{len(pub_tbc)} Ready (w/ ToBeCurated review)")
        if m100_cnt > 0:
            parts.append(f"{m100_cnt} M100 eligible for Option [1]")
        next_prompt = (
            "All M200/M300 curation finished — CLI outputs Publishing Recommendations & Curated Moments Pending Publishing"
            + (f" ({', '.join(parts)})" if parts else "")
            + "."
        )

    return {
        "gate": gate,
        "gate_label": gate_label,
        "has_pending_curation": has_pending_curation,
        "all_needs_folder": all_needs_folder,
        "threshold_aligned": threshold_aligned,
        "lacie_mounted": lacie_mounted,
        "table_title": table_title,
        "next_prompt": next_prompt,
        "counts": {
            "ranked_total": len(ranked_moments),
            "console_total": len(console_moments),
            "needs_update": needs_update_cnt,
            "up_to_date": up_to_date_cnt,
            "needs_sync_option1": needs_sync_count,
            "m100": m100_cnt,
            "m200": m200_cnt,
            "m300": m300_cnt,
            "publishable_tbc": len(pub_tbc),
            "publishable_clean": len(pub_clean),
            "pending_curation": len(pend_cur),
            "pending_cooldown": len(pend_cool),
            "disjoint_pending": len(disjoint_pend),
            "publishable_tbc_total": len(pub_tbc_all),
            "publishable_clean_total": len(pub_clean_all),
            "pending_curation_total": len(pend_cur_all),
            "pending_cooldown_total": len(pend_cool_all),
            "disjoint_pending_total": len(disjoint_pend_all),
        },
        "console_moments": console_rows,
        "pending_publishing": {
            "publishable_tbc": pub_tbc,
            "publishable_clean": pub_clean,
            "pending_curation": pend_cur,
            "pending_cooldown": pend_cool,
            "disjoint": disjoint_pend,
        },
    }


