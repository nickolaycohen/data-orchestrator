"""v5 Story candidate resolution, face metrics lookup, and Vision similarity deck stacking.

Cycle-free: imports core helpers from `v5_story_queries` and quarantine lookup from `v5_date_overrides`.
"""

from __future__ import annotations

import math
import re
import sqlite3

from backend.routers.media_modules.ranking_helpers import compute_people_rank_score
from backend.routers.media_modules.v5_date_overrides import load_bad_date_overrides_map
from backend.routers.media_modules.v5_story_queries import (
    _STORY_SELECT_COLS,
    _load_device_owner_lookup,
    _load_parent_and_since,
    _load_slots_by_story,
    _media_type_for_filename,
    _resolve_owner_for_asset,
    _safe_json_loads,
    _story_row_to_dict,
    _table_exists,
    compute_season_label,
    ensure_v5_story_tables,
    load_v5_story_badges_for_assets,
    render_v5_story_text,
)


def _load_candidate_face_metrics(conn: sqlite3.Connection, asset_ids: list[str]) -> dict[str, dict]:
    """Self-contained face recognition lookup for candidate assets (safe on minimal schemas)."""
    clean_ids = [str(a).strip() for a in asset_ids if a and str(a).strip()]
    if not clean_ids:
        return {}
    has_faces = _table_exists(conn, "asset_faces")
    has_scan = _table_exists(conn, "asset_face_scan_status")
    has_people = _table_exists(conn, "asset_people")
    if not (has_faces or has_scan or has_people):
        return {}

    metrics: dict[str, dict] = {}

    def _bucket(aid_s: str) -> dict:
        return metrics.setdefault(
            aid_s,
            {"face_count": 0, "named_map": {}, "qual_sum": 0.0, "qual_n": 0},
        )

    for i in range(0, len(clean_ids), 400):
        chunk = clean_ids[i : i + 400]
        ph = ",".join("?" for _ in chunk)
        if has_scan:
            try:
                for aid, fc in conn.execute(
                    f"SELECT asset_id, COALESCE(face_count, 0) FROM asset_face_scan_status WHERE asset_id IN ({ph})",
                    chunk,
                ).fetchall():
                    if aid:
                        b = _bucket(str(aid).strip())
                        b["face_count"] = max(b["face_count"], int(fc or 0))
            except sqlite3.OperationalError:
                pass
        if has_faces:
            try:
                for aid, pname, fqual in conn.execute(
                    f"SELECT asset_id, COALESCE(person_name, ''), COALESCE(face_quality, 0.0) FROM asset_faces WHERE asset_id IN ({ph})",
                    chunk,
                ).fetchall():
                    if not aid:
                        continue
                    b = _bucket(str(aid).strip())
                    b["face_count"] = max(b["face_count"], 1)
                    qv = float(fqual or 0.0)
                    if qv > 0.0:
                        b["qual_sum"] += qv
                        b["qual_n"] += 1
                    p_clean = re.sub(r"\s+", " ", str(pname or "").strip())
                    if p_clean:
                        b["named_map"].setdefault(p_clean.lower(), p_clean)
            except sqlite3.OperationalError:
                pass
        if has_people:
            try:
                for aid, pname in conn.execute(
                    f"SELECT asset_id, COALESCE(person_name, '') FROM asset_people WHERE asset_id IN ({ph}) AND TRIM(COALESCE(person_name, '')) != ''",
                    chunk,
                ).fetchall():
                    if not aid or not pname:
                        continue
                    p_clean = re.sub(r"\s+", " ", str(pname).strip())
                    if p_clean:
                        _bucket(str(aid).strip())["named_map"].setdefault(p_clean.lower(), p_clean)
            except sqlite3.OperationalError:
                pass

    out: dict[str, dict] = {}
    for aid_s, b in metrics.items():
        people = sorted(b["named_map"].values(), key=str.lower)
        named_cnt = len(people)
        fc = max(int(b["face_count"]), named_cnt)
        avg_q = round(b["qual_sum"] / b["qual_n"], 4) if b["qual_n"] > 0 else 0.0
        out[aid_s] = {
            "face_count": fc,
            "named_face_count": named_cnt,
            "recognized_people": people,
            "avg_face_quality": avg_q,
        }
    return out


def resolve_v5_story_candidates(
    conn: sqlite3.Connection,
    story_id: int,
    limit: int = 200,
    offset: int = 0,
    sort_by: str = "score",
    filter_mode: str = "all",
    device_key: str = "",
    stack_similar: bool = False,
    similarity_level: str = "balanced",
    compute_missing_vision: bool = True,
) -> dict:
    """Resolve dynamic candidate assets for a v5 Story applying `device_filter_json`, face metrics, and explicit overrides."""
    ensure_v5_story_tables(conn)
    row = conn.execute(
        f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
        (story_id,),
    ).fetchone()
    if not row:
        return {"ok": False, "error": f"Story #{story_id} not found"}

    slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
    story = _story_row_to_dict(row, slots=slots)
    dev_filter = story["device_filter"]
    dev_filter_keys = {
        (e["owner_name"].lower(), e["camera_model"].lower()) for e in dev_filter
    }

    owner_lookup = _load_device_owner_lookup(conn)
    has_assets = _table_exists(conn, "assets")
    asset_cols: set[str] = set()
    if has_assets:
        try:
            asset_cols = {r[1] for r in conn.execute("PRAGMA table_info(assets)").fetchall()}
        except sqlite3.OperationalError:
            asset_cols = set()

    has_full_score = {
        "aesthetic_score",
        "google_favorite",
        "apple_photos_monthly_selection",
        "mobile_apple_photos_featured_photos",
        "ignore_continuity_check",
    }.issubset(asset_cols)
    score_sql_expr = (
        """CASE WHEN COALESCE(ignore_continuity_check, 0) = 0 THEN
            (COALESCE(aesthetic_score, 0) * 0.875)
            + (COALESCE(google_favorite, 0) * 0.125)
            + (COALESCE(apple_photos_monthly_selection, 0) * 0.15)
            + (COALESCE(mobile_apple_photos_featured_photos, 0) * 0.15)
           ELSE 0.0 END"""
        if has_full_score
        else "COALESCE(aesthetic_score, 0.0)"
    )

    # Explicit bindings
    bindings_by_aid: dict[str, dict] = {}
    for aid, role, when_lbl, detail, ovr, prov_json, b_at, u_at in conn.execute(
        """
        SELECT asset_id, binding_role, asset_when_label, asset_detail,
               rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
        FROM v5_story_assets
        WHERE story_id = ?
        """,
        (story_id,),
    ).fetchall():
        bindings_by_aid[str(aid)] = {
            "asset_id": str(aid),
            "binding_role": str(role or "featured"),
            "asset_when_label": str(when_lbl or ""),
            "asset_detail": str(detail or ""),
            "rendered_story_override": str(ovr or ""),
            "selection_provenance": _safe_json_loads(prov_json, {}),
            "bound_at_utc": str(b_at or ""),
            "updated_at_utc": str(u_at or ""),
        }

    bad_date_ids = set(load_bad_date_overrides_map(conn).keys())
    window_rows_by_aid: dict[str, dict] = {}
    included_events: list[dict] = []
    start_ts = story["start_utc"]
    end_ts = story["end_utc"] or story["start_utc"]

    def _add_window_row(aid, fn, dt_u, cam, score) -> None:
        aid_s = str(aid)
        if aid_s in bad_date_ids or aid_s in window_rows_by_aid:
            return
        fn_s = str(fn or "")
        cam_s = str(cam or "Unknown").strip() or "Unknown"
        dt_s = str(dt_u or "")[:19]
        own_s = _resolve_owner_for_asset(owner_lookup, cam_s, dt_s)
        window_rows_by_aid[aid_s] = {
            "asset_id": aid_s,
            "original_filename": fn_s,
            "date_created_utc": dt_s,
            "camera_model": cam_s,
            "owner_name": own_s,
            "score_normalized": round(float(score or 0.0), 4),
            "media_type": _media_type_for_filename(fn_s),
            "source": "window",
        }

    if story["story_kind"] == "umbrella":
        # Umbrellas contain ONLY the exact timeframes + bindings of included descendant events (recursively),
        # never pulling assets from the gaps between events even if start_utc/end_utc are filled.
        all_rows = conn.execute(
            "SELECT story_id, parent_story_id, title, story_kind, start_utc, end_utc, anchor_utc FROM v5_stories"
        ).fetchall()
        children_map: dict[int, list[tuple]] = {}
        for s_row in all_rows:
            p_id = s_row[1]
            if p_id is not None:
                children_map.setdefault(int(p_id), []).append(s_row)

        visited: set[int] = {int(story_id)}
        all_desc_ids: list[int] = []
        desc_events: list[tuple] = []
        stack = list(children_map.get(int(story_id), []))
        while stack:
            c_row = stack.pop()
            c_sid = int(c_row[0])
            if c_sid in visited:
                continue
            visited.add(c_sid)
            all_desc_ids.append(c_sid)
            if str(c_row[3] or "") == "umbrella":
                stack.extend(children_map.get(c_sid, []))
            else:
                desc_events.append(c_row)
                # Also collect nested child bindings under a descendant parent event
                if c_sid in children_map:
                    stack.extend(children_map.get(c_sid, []))

        if has_assets and all_desc_ids:
            for c_sid, _c_pid, c_title, c_kind, c_start_utc, c_end_utc, c_anchor_utc in desc_events:
                c_start = c_start_utc or c_anchor_utc
                c_end = c_end_utc or c_start
                if not (c_start and c_end):
                    continue
                included_events.append(
                    {
                        "story_id": int(c_sid),
                        "title": str(c_title or f"Story #{c_sid}"),
                        "story_kind": str(c_kind or "event"),
                        "date_min": str(c_start)[:10],
                        "date_max": str(c_end)[:10],
                    }
                )
                for aid, fn, dt_u, cam, score in conn.execute(
                    f"""
                    SELECT asset_id, COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                           COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                           {score_sql_expr}
                    FROM assets
                    WHERE date_created_utc BETWEEN ? AND ?
                      AND COALESCE(removed_from_source, 0) = 0
                    ORDER BY date_created_utc ASC
                    """,
                    (c_start, c_end),
                ).fetchall():
                    _add_window_row(aid, fn, dt_u, cam, score)

            if _table_exists(conn, "v5_story_assets"):
                for i in range(0, len(all_desc_ids), 400):
                    chunk = all_desc_ids[i : i + 400]
                    ph = ",".join("?" for _ in chunk)
                    for aid, fn, dt_u, cam, score in conn.execute(
                        f"""
                        SELECT a.asset_id, COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, ''),
                               COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, ''),
                               {score_sql_expr}
                        FROM v5_story_assets sa
                        JOIN assets a ON a.asset_id = sa.asset_id
                        WHERE sa.story_id IN ({ph})
                          AND sa.binding_role != 'exclude'
                          AND COALESCE(a.removed_from_source, 0) = 0
                        """,
                        chunk,
                    ).fetchall():
                        _add_window_row(aid, fn, dt_u, cam, score)
            included_events.sort(key=lambda x: (x["date_min"] or "9999", x["story_id"]))
        elif has_assets and start_ts and end_ts:
            for aid, fn, dt_u, cam, score in conn.execute(
                f"""
                SELECT asset_id, COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                       {score_sql_expr}
                FROM assets
                WHERE date_created_utc BETWEEN ? AND ?
                  AND COALESCE(removed_from_source, 0) = 0
                ORDER BY date_created_utc ASC
                """,
                (start_ts, end_ts),
            ).fetchall():
                _add_window_row(aid, fn, dt_u, cam, score)
    else:
        # Parent Events, leaf Events, Milestones keep their full continuous span;
        # Ongoing Themes without explicit start+end only show their direct bindings.
        use_time_window = (story["story_kind"] != "theme") or bool(story["start_utc"] and story["end_utc"])
        if has_assets and use_time_window and start_ts and end_ts:
            for aid, fn, dt_u, cam, score in conn.execute(
                f"""
                SELECT asset_id, COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                       {score_sql_expr}
                FROM assets
                WHERE date_created_utc BETWEEN ? AND ?
                  AND COALESCE(removed_from_source, 0) = 0
                ORDER BY date_created_utc ASC
                """,
                (start_ts, end_ts),
            ).fetchall():
                _add_window_row(aid, fn, dt_u, cam, score)

    # Load metadata for explicit bindings outside the time window
    extra_aids = [aid for aid in bindings_by_aid if aid not in window_rows_by_aid]
    extra_rows_by_aid: dict[str, dict] = {}
    if has_assets and extra_aids:
        for i in range(0, len(extra_aids), 400):
            chunk = extra_aids[i : i + 400]
            ph = ",".join("?" for _ in chunk)
            for aid, fn, dt_u, cam, score in conn.execute(
                f"""
                SELECT asset_id, COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                       {score_sql_expr}
                FROM assets
                WHERE asset_id IN ({ph})
                """,
                chunk,
            ).fetchall():
                aid_s = str(aid)
                fn_s = str(fn or "")
                cam_s = str(cam or "Unknown").strip() or "Unknown"
                dt_s = str(dt_u or "")[:19]
                own_s = _resolve_owner_for_asset(owner_lookup, cam_s, dt_s)
                extra_rows_by_aid[aid_s] = {
                    "asset_id": aid_s,
                    "original_filename": fn_s,
                    "date_created_utc": dt_s,
                    "camera_model": cam_s,
                    "owner_name": own_s,
                    "score_normalized": round(float(score or 0.0), 4),
                    "media_type": _media_type_for_filename(fn_s),
                    "source": "explicit",
                }

    def _matches_device_filter(item: dict) -> bool:
        if not dev_filter_keys:
            return True
        own_lc = item["owner_name"].lower()
        cam_lc = item["camera_model"].lower()
        for f_own, f_cam in dev_filter_keys:
            if (not f_own or f_own == own_lc) and (not f_cam or f_cam == cam_lc):
                return True
        return False

    # Build device breakdown across ALL in-window assets (before applying device filter)
    dev_counts: dict[tuple[str, str], int] = {}
    for w_it in window_rows_by_aid.values():
        key = (w_it["owner_name"], w_it["camera_model"])
        dev_counts[key] = dev_counts.get(key, 0) + 1

    devices_in_window: list[dict] = []
    for (own_s, cam_s), cnt in sorted(dev_counts.items(), key=lambda x: (-x[1], x[0][0].lower(), x[0][1].lower())):
        sample = {"owner_name": own_s, "camera_model": cam_s}
        devices_in_window.append(
            {
                "owner_name": own_s,
                "camera_model": cam_s,
                "device_key": f"{own_s}||{cam_s}",
                "asset_count": cnt,
                "selected": _matches_device_filter(sample),
            }
        )

    all_ids = list(dict.fromkeys([*window_rows_by_aid.keys(), *bindings_by_aid.keys()]))
    face_metrics = _load_candidate_face_metrics(conn, all_ids)

    def _attach_face_fields(item: dict) -> None:
        fm = face_metrics.get(item["asset_id"])
        fc = int(fm["face_count"]) if fm else 0
        nc = int(fm["named_face_count"]) if fm else 0
        aq = float(fm["avg_face_quality"]) if fm else 0.0
        item["face_count"] = fc
        item["named_face_count"] = nc
        item["recognized_people"] = list(fm["recognized_people"]) if fm else []
        item["avg_face_quality"] = aq
        item["people_rank_score"] = compute_people_rank_score(
            item["score_normalized"],
            {"face_count": fc, "named_face_count": nc, "avg_face_quality": aq},
        )

    effective_candidates: list[dict] = []
    excluded_assets: list[dict] = []
    filtered_out_by_device = 0
    parent_s, since_s = _load_parent_and_since(conn, story)

    for aid, b in bindings_by_aid.items():
        base = dict(window_rows_by_aid.get(aid) or extra_rows_by_aid.get(aid) or {
            "asset_id": aid,
            "original_filename": aid,
            "date_created_utc": "",
            "camera_model": "Unknown",
            "owner_name": "Shared/Unknown",
            "score_normalized": 0.0,
            "media_type": "photo",
            "source": "explicit",
        })
        base["binding_role"] = b["binding_role"]
        base["asset_when_label"] = b["asset_when_label"]
        base["asset_detail"] = b["asset_detail"]
        base["selection_provenance"] = b["selection_provenance"]
        base["rendered_story"] = render_v5_story_text(
            story, b, base["original_filename"], parent_s, since_s
        )[0]
        _attach_face_fields(base)
        if b["binding_role"] == "exclude":
            excluded_assets.append(base)
        else:
            effective_candidates.append(base)

    for aid, w_it in window_rows_by_aid.items():
        if aid in bindings_by_aid:
            continue
        if not _matches_device_filter(w_it):
            filtered_out_by_device += 1
            continue
        cand = dict(w_it)
        cand["binding_role"] = None
        cand["asset_when_label"] = compute_season_label(w_it["date_created_utc"])
        cand["asset_detail"] = ""
        cand["selection_provenance"] = {}
        _attach_face_fields(cand)
        effective_candidates.append(cand)

    bound_count = sum(1 for x in effective_candidates if x["binding_role"])
    featured_count = sum(1 for x in effective_candidates if x["binding_role"] in ("featured", "example"))
    faces_count = sum(1 for x in effective_candidates if (x["face_count"] > 0 or x["named_face_count"] > 0))
    named_count = sum(1 for x in effective_candidates if x["named_face_count"] > 0)
    eff_total = len(effective_candidates)
    recommended_count = min(eff_total, max(1, int(round(math.log(eff_total))))) if eff_total > 0 else 0

    sort_mode = (sort_by or "score").strip().lower()
    if sort_mode not in ("score", "people", "date"):
        sort_mode = "score"
    f_mode = (filter_mode or "all").strip().lower()
    if f_mode not in ("all", "bound", "featured", "faces", "named", "excluded"):
        f_mode = "all"
    dk_clean = (device_key or "").strip()

    pool = excluded_assets if f_mode == "excluded" else effective_candidates
    filtered_pool: list[dict] = []
    for x in pool:
        if dk_clean and f"{x['owner_name']}||{x['camera_model']}" != dk_clean:
            continue
        if f_mode == "bound" and not x["binding_role"]:
            continue
        elif f_mode == "featured" and x["binding_role"] not in ("featured", "example"):
            continue
        elif f_mode == "faces" and not (x["face_count"] > 0 or x["named_face_count"] > 0):
            continue
        elif f_mode == "named" and x["named_face_count"] <= 0:
            continue
        filtered_pool.append(x)

    if sort_mode == "people":
        filtered_pool.sort(
            key=lambda x: (
                -(1 if (x["face_count"] > 0 or x["named_face_count"] > 0) else 0),
                -float(x["people_rank_score"]),
                -float(x["score_normalized"]),
                x["date_created_utc"],
            )
        )
    elif sort_mode == "date":
        filtered_pool.sort(key=lambda x: (x["date_created_utc"], x["asset_id"]))
    else:
        filtered_pool.sort(
            key=lambda x: (0 if x["binding_role"] else 1, -float(x["score_normalized"]), x["date_created_utc"])
        )

    sim_level = (similarity_level or "balanced").strip().lower()
    if sim_level not in ("tight", "balanced", "loose"):
        sim_level = "balanced"
    use_stack = bool(stack_similar and f_mode != "excluded" and filtered_pool)

    if use_stack:
        from backend.routers.media_modules.v5_similarity import (
            cluster_candidates_by_vision_similarity,
            ensure_vision_featureprints_for_assets,
        )

        vectors, v_meta = ensure_vision_featureprints_for_assets(
            conn,
            [x["asset_id"] for x in filtered_pool],
            max_compute=600 if compute_missing_vision else 0,
        )
        display_pool = cluster_candidates_by_vision_similarity(
            filtered_pool,
            vectors,
            sensitivity=sim_level,
        )
    else:
        display_pool = filtered_pool
        v_meta = {
            "cached_count": 0,
            "computed_now": 0,
            "missing_count": 0,
            "vision_engine": "off",
        }

    safe_limit = max(1, min(1000, int(limit or 200)))
    safe_offset = max(0, int(offset or 0))
    page_items = display_pool[safe_offset : safe_offset + safe_limit]

    badge_ids: list[str] = []
    seen_badge_ids: set[str] = set()
    for p_item in page_items:
        p_aid = str(p_item["asset_id"])
        if p_aid not in seen_badge_ids:
            seen_badge_ids.add(p_aid)
            badge_ids.append(p_aid)
        for mem in p_item.get("stack_members") or []:
            m_aid = str(mem["asset_id"])
            if m_aid not in seen_badge_ids:
                seen_badge_ids.add(m_aid)
                badge_ids.append(m_aid)

    page_badges = load_v5_story_badges_for_assets(conn, badge_ids)
    for p_item in page_items:
        p_item["v5_stories"] = [
            b for b in page_badges.get(p_item["asset_id"], []) if b.get("binding_role") != "exclude"
        ]
        for mem in p_item.get("stack_members") or []:
            mem["v5_stories"] = [
                b for b in page_badges.get(mem["asset_id"], []) if b.get("binding_role") != "exclude"
            ]

    return {
        "ok": True,
        "story": story,
        "window_total": len(window_rows_by_aid),
        "filtered_out_by_device": filtered_out_by_device,
        "effective_total": eff_total,
        "excluded_count": len(excluded_assets),
        "bound_count": bound_count,
        "featured_count": featured_count,
        "faces_count": faces_count,
        "named_count": named_count,
        "recommended_count": recommended_count,
        "filtered_total": len(filtered_pool),
        "limit": safe_limit,
        "offset": safe_offset,
        "sort_by": sort_mode,
        "filter_mode": f_mode,
        "stack_similar": use_stack,
        "similarity_level": sim_level,
        "stacks_total": len(display_pool),
        "collapsed_duplicates_count": max(0, len(filtered_pool) - len(display_pool)),
        "vision_cached_count": v_meta["cached_count"],
        "vision_computed_now": v_meta["computed_now"],
        "vision_engine": v_meta["vision_engine"],
        "devices_in_window": devices_in_window,
        "candidates": page_items,
        "excluded_assets": excluded_assets[:safe_limit],
        "included_events": included_events,
    }
