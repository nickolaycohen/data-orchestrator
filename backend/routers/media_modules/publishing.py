"""Publishing, Batch Curation, LaCie Export & Legacy Shutterfly Archive endpoints."""

import contextlib
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter

router = APIRouter()

from backend.routers import media as m


@router.get("/memories/publish-info")
def get_moment_publish_info(moment_name: str):
    """Return full ranked curated unpublished queue (default target 9), existing URLs, and LaCie folder status."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    m._ensure_published_url_schema()
    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=15)
        try:
            cur = conn.cursor()
            if m._moment_is_umbrella_with_subevents(cur, m_name):
                return {
                    "ok": False,
                    "error": (
                        f"'{m_name}' is marked as an Umbrella Event containing Subevents and does not advance to Publishing directly. "
                        "Use '🌿 Split Subevents' to identify Subevents and curate/publish those instead."
                    ),
                }
            cur.execute(
                "SELECT memory_stage, shutterfly_url, youtube_url FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                (m_name,),
            )
            cm_row = cur.fetchone()
            stage = (cm_row[0] if cm_row and cm_row[0] else "M400")
            sf_url = (cm_row[1] if cm_row and cm_row[1] else "") or ""
            yt_url = (cm_row[2] if cm_row and cm_row[2] else "") or ""
            sf_conflict = m._detect_legacy_shutterfly_conflict(cur, m_name)
            if sf_conflict["conflict"]:
                sf_url = ""

            sync_res = m._sync_publishing_recommendation_for_moment(cur, m_name)

            rows, moment_pub_aids = m._get_curated_asset_rows_for_moment(cur, m_name)
            curated_total = len(rows)
            is_asset_featured_cat = m._is_asset_featured_category(cur, m_name)
            event_pool_tot = m._compute_moment_event_pool_count(cur, m_name, fallback_min=curated_total)
            exp_cur_cnt, exp_cur_ln = m._compute_expected_curated_stats(event_pool_tot)
            is_completed_m500 = curated_total > 0 and len(moment_pub_aids) >= curated_total
            if not is_asset_featured_cat and curated_total != exp_cur_cnt and not is_completed_m500:
                return {
                    "ok": False,
                    "error": (
                        f"Moment '{m_name}' has {curated_total} curated item(s), which does not match expected logarithmic target "
                        f"{exp_cur_cnt} (ln({event_pool_tot}) = {exp_cur_ln:.2f}). Curate '{m_name}' to {exp_cur_cnt} keeper(s) before publishing."
                    ),
                }
            unpublished_rows = [(aid, fn, sc) for aid, fn, sc, is_pub in rows if not is_pub]
            is_republish_all = not unpublished_rows and bool(rows)
            queue_rows = [(aid, fn, sc) for aid, fn, sc, _is_pub in rows] if is_republish_all else unpublished_rows

            moment_dir = m.CURATED_LACIE_DIR / m_name
            pub_moment_dir = m._get_published_lacie_dir() / m_name
            feat_moment_dir = m._get_published_lacie_dir().parent / "Featured" / m_name
            dir_exists = m._safe_is_dir(moment_dir)
            pub_dir_exists = m._safe_is_dir(pub_moment_dir)
            feat_dir_exists = m._safe_is_dir(feat_moment_dir)
            local_by_base: dict[str, list[str]] = {}
            for scan_d in (moment_dir, pub_moment_dir, feat_moment_dir):
                if m._safe_is_dir(scan_d):
                    try:
                        for entry in os.listdir(scan_d):
                            if not entry.startswith(".") and (scan_d / entry).is_file():
                                b = os.path.splitext(entry)[0].lower()
                                if entry not in local_by_base.get(b, []):
                                    local_by_base.setdefault(b, []).append(entry)
                    except Exception:
                        pass

            assets_out = m._enrich_publish_queue_assets(cur, m_name, queue_rows, local_by_base)

            pub_rec_dir = m.PUBLISHING_RECOMMENDATION_DIR / m_name
            if is_republish_all and m._safe_path_exists(m.PUBLISHING_RECOMMENDATION_DIR.parent):
                try:
                    pub_rec_dir.mkdir(parents=True, exist_ok=True)
                    for scan_d in (feat_moment_dir, pub_moment_dir, moment_dir):
                        if m._safe_is_dir(scan_d):
                            for entry in os.listdir(scan_d):
                                if entry.startswith("."):
                                    continue
                                sp = scan_d / entry
                                if sp.is_file():
                                    dp = pub_rec_dir / entry
                                    if not dp.exists():
                                        shutil.copy2(sp, dp)
                except Exception:
                    pass
            effective_src_dir = (
                feat_moment_dir if feat_dir_exists
                else (pub_moment_dir if (pub_dir_exists and not dir_exists) else moment_dir)
            )
            return {
                "ok": True,
                "moment_name": m_name,
                "memory_stage": stage,
                "shutterfly_url": sf_url,
                "youtube_url": yt_url,
                "legacy_shutterfly_conflict": sf_conflict["conflict"],
                "legacy_shutterfly_url": sf_conflict["legacy_shutterfly_url"],
                "legacy_shutterfly_renamed_album": sf_conflict["renamed_album_name"],
                "legacy_published_count": sf_conflict["legacy_published_count"],
                "archived_shutterfly_url": sf_conflict["archived_shutterfly_url"],
                "curated_count": curated_total,
                "published_count": len(moment_pub_aids),
                "unpublished_count": len(unpublished_rows),
                "target_batch_size": min(9, len(queue_rows)),
                "curated_dir": str(effective_src_dir),
                "curated_dir_exists": dir_exists or pub_dir_exists or feat_dir_exists,
                "published_dir": str(feat_moment_dir if feat_dir_exists else pub_moment_dir),
                "published_dir_exists": pub_dir_exists or feat_dir_exists,
                "pub_rec_dir": str(pub_rec_dir),
                "pub_rec_dir_exists": m._safe_is_dir(pub_rec_dir),
                "pub_rec_sync": sync_res,
                "assets": assets_out,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/curate-publish-batch")
def curate_publish_batch_action(req: m.CuratePublishBatchRequest):
    """Move unselected publish candidates to Moments/SkipPublishing and sync selected batch to Publishing Recommendation folder."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    sel_ids: list[str] = []
    seen_sel: set[str] = set()
    for raw_aid in req.selected_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_sel:
            seen_sel.add(s)
            sel_ids.append(s)

    skip_ids: list[str] = []
    seen_skip = set(seen_sel)
    for raw_aid in req.skip_publishing_asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen_skip:
            seen_skip.add(s)
            skip_ids.append(s)

    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            moved_cnt, skip_err = m._move_assets_to_skip_publishing(skip_ids, cur)
            if skip_err and moved_cnt == 0 and skip_ids:
                return {"ok": False, "error": f"Failed moving unselected assets to SkipPublishing: {skip_err}"}
            conn.commit()

            rows, moment_pub_aids = m._get_curated_asset_rows_for_moment(cur, m_name)
            curated_total = len(rows)
            is_asset_featured_cat = m._is_asset_featured_category(cur, m_name)
            event_pool_tot = m._compute_moment_event_pool_count(cur, m_name, fallback_min=curated_total)
            exp_cur_cnt, exp_cur_ln = m._compute_expected_curated_stats(event_pool_tot)
            is_completed_m500 = curated_total > 0 and len(moment_pub_aids) >= curated_total
            if not is_asset_featured_cat and curated_total != exp_cur_cnt and not is_completed_m500:
                return {
                    "ok": False,
                    "error": (
                        f"Moment '{m_name}' has {curated_total} curated item(s), which does not match expected logarithmic target "
                        f"{exp_cur_cnt} (ln({event_pool_tot}) = {exp_cur_ln:.2f}). Curate '{m_name}' to {exp_cur_cnt} keeper(s) before publishing."
                    ),
                }
            unpublished_rows = [(aid, fn, sc) for aid, fn, sc, is_pub in rows if not is_pub]

            # Update curated_moments stage if skipping remaining unpublished items completed M500
            cm_row = cur.execute(
                "SELECT COALESCE(memory_stage, 'M400') FROM curated_moments WHERE moment_name = ?",
                (m_name,),
            ).fetchone()
            cur_stage = (cm_row[0] if cm_row and cm_row[0] else "M400")
            if len(moment_pub_aids) > 0 and curated_total > 0 and len(moment_pub_aids) >= curated_total:
                cur_stage = "M500"
                cur.execute(
                    "UPDATE curated_moments SET memory_stage = 'M500', last_pipeline_sync = datetime('now') WHERE moment_name = ?",
                    (m_name,),
                )
                conn.commit()

            sync_res = m._sync_publishing_recommendation_for_moment(
                cur,
                m_name,
                selected_asset_ids=sel_ids if sel_ids else None,
            )

            moment_dir = m.CURATED_LACIE_DIR / m_name
            dir_exists = moment_dir.exists() and moment_dir.is_dir()
            local_by_base: dict[str, list[str]] = {}
            if dir_exists:
                try:
                    for entry in os.listdir(moment_dir):
                        if not entry.startswith(".") and (moment_dir / entry).is_file():
                            b = os.path.splitext(entry)[0].lower()
                            local_by_base.setdefault(b, []).append(entry)
                except Exception:
                    pass

            assets_out = m._enrich_publish_queue_assets(cur, m_name, unpublished_rows, local_by_base)
            pub_rec_dir = m.PUBLISHING_RECOMMENDATION_DIR / m_name
            return {
                "ok": True,
                "moment_name": m_name,
                "memory_stage": cur_stage,
                "curated_count": curated_total,
                "published_count": len(moment_pub_aids),
                "unpublished_count": len(unpublished_rows),
                "target_batch_size": min(9, len(unpublished_rows)),
                "curated_dir": str(moment_dir),
                "curated_dir_exists": dir_exists,
                "pub_rec_dir": str(pub_rec_dir),
                "pub_rec_dir_exists": pub_rec_dir.exists() and pub_rec_dir.is_dir(),
                "pub_rec_sync": sync_res,
                "assets": assets_out,
                "skip_publishing_moved": moved_cnt,
                "skip_publishing_error": skip_err,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/open-curated-folder")
def open_curated_moment_folder(req: m.OpenCuratedFolderRequest):
    """Open Publishing Recommendation, Curated, or Published Moment folder on LaCie in macOS Finder."""
    m_name = (req.moment_name or "").strip()
    kind = (req.folder_kind or "pub_rec").strip().lower()
    pub_lacie_dir = m._get_published_lacie_dir()
    if kind == "featured":
        base_dir = pub_lacie_dir.parent / "Featured"
    elif kind == "published":
        base_dir = pub_lacie_dir
    elif kind == "curated":
        base_dir = m.CURATED_LACIE_DIR
    else:
        base_dir = m.PUBLISHING_RECOMMENDATION_DIR
    if not m_name:
        target = base_dir
    else:
        target = base_dir / m_name
        if not target.exists() and kind == "curated" and (pub_lacie_dir / m_name).exists():
            target = pub_lacie_dir / m_name
        elif not target.exists() and base_dir.exists():
            target = base_dir
    if not target.exists():
        return {"ok": False, "error": f"Folder not found: {target}"}
    try:
        subprocess.run(["open", str(target)], check=True)
        return {"ok": True, "opened": str(target)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/sync-publishing-recommendations")
def sync_publishing_recommendations(req: m.SyncPublishingRecRequest):
    """Sync Publishing Recommendation folder(s) on LaCie from Curated exports (matching CLI behavior)."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    if not m.PUBLISHING_RECOMMENDATION_DIR.parent.exists():
        return {"ok": False, "error": "LaCie volume is not mounted"}

    m_name = (req.moment_name or "").strip()
    try:
        conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=20)
        try:
            cur = conn.cursor()
            if m_name:
                res = m._sync_publishing_recommendation_for_moment(cur, m_name)
                return {"ok": True, "mode": "single", "moment_name": m_name, **res}

            # Full sync across all actionable/pending curated moments
            cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
            min_row = cur.fetchone()
            db_hist_min = float(min_row[0]) if min_row and min_row[0] else 0.5315
            mode_m_live = m._compute_mode_m_from_db(cur, db_hist_min, None)

            active_names: set[str] = set()
            total_copied = 0
            total_removed = 0
            for rec in mode_m_live.get("actionable_recs", []):
                mn = rec.get("moment_name")
                if not mn:
                    continue
                res = m._sync_publishing_recommendation_for_moment(cur, mn)
                if res.get("expected_files"):
                    active_names.add(mn)
                total_copied += int(res.get("copied") or 0)
                total_removed += int(res.get("removed") or 0)

            deleted_folders = 0
            if m.PUBLISHING_RECOMMENDATION_DIR.exists():
                for entry in os.listdir(m.PUBLISHING_RECOMMENDATION_DIR):
                    ep = m.PUBLISHING_RECOMMENDATION_DIR / entry
                    if ep.is_dir() and not entry.startswith(".") and entry not in active_names:
                        shutil.rmtree(ep)
                        deleted_folders += 1

            return {
                "ok": True,
                "mode": "all",
                "active_folders": len(active_names),
                "copied": total_copied,
                "removed": total_removed,
                "deleted_folders": deleted_folders,
                "pub_rec_dir": str(m.PUBLISHING_RECOMMENDATION_DIR),
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _ensure_v4_pipeline_schema(cur: sqlite3.Cursor) -> None:
    """Idempotently add pipeline_version and shared_with_json columns to curated_moments."""
    cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
    if "pipeline_version" not in cols:
        cur.execute("ALTER TABLE curated_moments ADD COLUMN pipeline_version TEXT")
    if "shared_with_json" not in cols:
        cur.execute("ALTER TABLE curated_moments ADD COLUMN shared_with_json TEXT")


def _asset_has_people_recognized(cur: sqlite3.Cursor, asset_id: str, moment_name: str = "") -> bool:
    """Return True if asset has People AI recognition (asset_people / recognized_people) or People/Family tags."""
    if not asset_id:
        return False
    row = cur.execute(
        "SELECT COALESCE(TRIM(recognized_people), '') FROM assets WHERE asset_id = ? LIMIT 1",
        (asset_id,),
    ).fetchone()
    if row and row[0]:
        return True
    try:
        if cur.execute("SELECT 1 FROM asset_people WHERE asset_id = ? LIMIT 1", (asset_id,)).fetchone():
            return True
    except sqlite3.OperationalError:
        pass
    if cur.execute(
        "SELECT 1 FROM moment_tags WHERE asset_id = ? AND LOWER(category) IN ('people', 'family_member') LIMIT 1",
        (asset_id,),
    ).fetchone():
        return True
    if moment_name and cur.execute(
        """
        SELECT 1 FROM moment_tags
        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
          AND asset_id = ''
          AND LOWER(category) IN ('people', 'family_member')
        LIMIT 1
        """,
        (moment_name.strip(),),
    ).fetchone():
        return True
    return False


def _ensure_featured_tag_on_asset(
    cur: sqlite3.Cursor,
    asset_id: str,
    m_name: str,
    default_featured_cat: str,
) -> list[str]:
    """Ensure asset has a 'featured' tag in moment_tags & tags_metadata_json; return all featured category names."""
    rows = cur.execute(
        """
        SELECT DISTINCT TRIM(tag_value)
        FROM moment_tags
        WHERE asset_id = ? AND LOWER(category) = 'featured' AND TRIM(COALESCE(tag_value, '')) != ''
        """,
        (asset_id,),
    ).fetchall()
    feat_cats = [str(r[0]).strip() for r in rows if r and r[0]]
    if not feat_cats:
        cat_val = (default_featured_cat or "Highrated").strip()
        cur.execute(
            """
            INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
            VALUES (?, ?, 'featured', ?, 0, NULL, datetime('now'))
            ON CONFLICT(LOWER(moment_name), asset_id, LOWER(tag_value))
            DO UPDATE SET category = excluded.category, include_in_name = excluded.include_in_name, updated_at_utc = datetime('now')
            """,
            (m_name, asset_id, cat_val),
        )
        active_tags = m._load_per_asset_tags_map(cur, [asset_id]).get(asset_id, [])
        if not any(str(t.get("category") or "").lower() == "featured" for t in active_tags):
            active_tags.append({"category": "featured", "tag_value": cat_val, "include_in_name": False})
        m._sync_asset_metadata_json(cur, asset_id, m_name, active_tags, session_id=None)
        feat_cats = [cat_val]
    return feat_cats


def _sync_or_upsert_featured_album(
    cur: sqlite3.Cursor,
    album_name: str,
    asset_ids: list[str],
    sync_to_photos: bool,
    warnings_out: list[str],
) -> str:
    """Record album under Featured/ in DB and optionally sync into Apple Photos Media Organizer library."""
    clean_nm = (album_name or "").strip()
    if not clean_nm or not asset_ids:
        return ""
    if sync_to_photos:
        res = m._sync_assets_to_organizer_library(
            cur,
            "Featured",
            clean_nm,
            asset_ids,
            allow_existing=True,
            replace_existing=False,
            sync_to_photos=True,
        )
        if res.get("ok"):
            return str(res.get("full_path") or f"Featured/{clean_nm}")
        if res.get("error"):
            warnings_out.append(str(res["error"]))
    _, fp = m._upsert_organizer_album_in_db(cur, "Featured", clean_nm, asset_ids, replace_members=False)
    return fp


def _record_v4_featured_publishing(
    cur: sqlite3.Cursor,
    m_name: str,
    published_ids: list[str],
    highrated_ids: Optional[list[str]] = None,
    sync_to_photos: bool = False,
) -> dict:
    """Record v4 publishing under Featured root with only two locations per Featured category:
    - Featured/<Category> — <Event Name>
    - Featured/<Category>
    Also ensures every high-rated / published asset has a 'featured' asset tag.
    """
    _ensure_v4_pipeline_schema(cur)
    m._ensure_organizer_library_tables(cur)

    clean_pub = [s.strip() for s in (published_ids or []) if s and s.strip()]
    pub_set = set(clean_pub)

    # Include any existing Highrated assets/<m_name> members + high-scoring event assets
    hr_set: set[str] = {s.strip() for s in (highrated_ids or []) if s and s.strip()}
    for (hr_aid,) in cur.execute(
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE moa.is_folder = 0
          AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
          AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) = 'highrated assets'
          AND LOWER(TRIM(moa.album_name)) = LOWER(?)
          AND moaa.asset_id IS NOT NULL
        """,
        (m_name,),
    ).fetchall():
        if hr_aid:
            hr_set.add(str(hr_aid))

    try:
        hist_row = cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0").fetchone()
        hist_min = float(hist_row[0]) if hist_row and hist_row[0] else 0.5315
        for (q_aid,) in cur.execute(
            """
            SELECT v.asset_id
            FROM ranked_assets_view v
            JOIN assets a ON a.asset_id = v.asset_id
            WHERE LOWER(TRIM(COALESCE(a.MomentsAlbumName, ''))) = LOWER(?)
              AND COALESCE(a.removed_from_source, 0) = 0
              AND v.score_normalized >= ?
            """,
            (m_name, hist_min),
        ).fetchall():
            if q_aid:
                hr_set.add(str(q_aid))
    except Exception:
        pass

    all_target_ids = list(dict.fromkeys([*clean_pub, *sorted(hr_set)]))
    people_aids: list[str] = []
    by_feat_cat: dict[str, list[str]] = {}
    tagged_featured_cnt = 0

    for aid in all_target_ids:
        has_people = _asset_has_people_recognized(cur, aid, m_name)
        if has_people:
            # For People/Family assets: do not use Featured category; publish under Featured/[Event Name]
            people_aids.append(aid)
            continue
        default_cat = "Featured Photos" if aid in pub_set else "Highrated"
        _ensure_featured_tag_on_asset(cur, aid, m_name, default_cat)
        tagged_featured_cnt += 1
        # Only create Featured folders for Featured tags that are selected (include_in_name = 1)
        sel_rows = cur.execute(
            """
            SELECT DISTINCT TRIM(tag_value)
            FROM moment_tags
            WHERE asset_id = ?
              AND LOWER(COALESCE(category, '')) = 'featured'
              AND COALESCE(include_in_name, 0) = 1
              AND TRIM(COALESCE(tag_value, '')) != ''
            ORDER BY id ASC
            """,
            (aid,),
        ).fetchall()
        sel_cats = [str(r[0]).strip() for r in sel_rows if r and r[0]]
        for fc in sel_cats[:1]:
            by_feat_cat.setdefault(fc, []).append(aid)

    created_paths: list[str] = []
    photos_warnings: list[str] = []
    if people_aids and m_name:
        fp_ppl = _sync_or_upsert_featured_album(cur, m_name, people_aids, sync_to_photos, photos_warnings)
        if fp_ppl:
            created_paths.append(fp_ppl)
    for fc, fc_aids in by_feat_cat.items():
        fp_cat = _sync_or_upsert_featured_album(cur, fc, fc_aids, sync_to_photos, photos_warnings)
        if fp_cat:
            created_paths.append(fp_cat)
        break

    return {
        "people_count": len(people_aids),
        "featured_tagged_count": tagged_featured_cnt,
        "featured_paths": created_paths,
        "photos_warning": " | ".join(dict.fromkeys(photos_warnings)) if photos_warnings else None,
    }


class RepublishAssetV4Request(m.BaseModel):
    asset_id: str
    moment_name: Optional[str] = None
    sync_to_photos: bool = True


@router.post("/memories/republish-asset-v4")
def republish_single_asset_v4(req: RepublishAssetV4Request):
    """Republish a single selected asset using the v4 Pipeline into Photos under Featured/[Category] — [Moment] and Featured/[Category]."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}

    try:
        with m._planner_db_lock(f"Republish Asset v4: {aid}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            m._ensure_organizer_library_tables(cur)

            row = cur.execute("SELECT MomentsAlbumName, original_filename FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            m_name = (req.moment_name or str(row[0] or "")).strip()
            orig_fn = str(row[1] or "").strip()

            created_paths: list[str] = []
            photos_warnings: list[str] = []
            sel_rows = cur.execute(
                """
                SELECT DISTINCT TRIM(tag_value)
                FROM moment_tags
                WHERE asset_id = ?
                  AND LOWER(COALESCE(category, '')) = 'featured'
                  AND COALESCE(include_in_name, 0) = 1
                  AND TRIM(COALESCE(tag_value, '')) != ''
                ORDER BY id ASC
                """,
                (aid,),
            ).fetchall()
            eff_cats = [str(r[0]).strip() for r in sel_rows if r and r[0]]

            for fc in eff_cats[:1]:
                fp_cat = _sync_or_upsert_featured_album(cur, fc, [aid], req.sync_to_photos, photos_warnings)
                if fp_cat:
                    created_paths.append(fp_cat)

            m._commit_with_retry(conn)
            try:
                from .all_groupings import _invalidate_all_groupings_cache
                _invalidate_all_groupings_cache(invalidate_top_rated=True)
            except Exception:
                pass

            return {
                "ok": True,
                "asset_id": aid,
                "moment_name": m_name,
                "featured_categories": eff_cats,
                "albums_synced": created_paths,
                "photos_warning": " | ".join(dict.fromkeys(photos_warnings)) if photos_warnings else None,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class PublishSingleV4Request(m.BaseModel):
    asset_id: str
    mode: str = "asset"  # "asset" | "moment"
    moment_name: Optional[str] = None
    featured_category: Optional[str] = None
    sync_to_photos: bool = True


@router.post("/memories/v4-publish-single")
def publish_single_v4(req: PublishSingleV4Request):
    """Create a single Featured/<Category> (asset mode) or Featured/<Moment> (moment mode) folder in Photos & DB."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    mode = (req.mode or "asset").strip().lower()
    if mode not in ("asset", "moment"):
        mode = "asset"

    try:
        with m._planner_db_lock(f"v4 Publish ({mode}): {aid}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            m._ensure_organizer_library_tables(cur)

            row = cur.execute("SELECT MomentsAlbumName, original_filename FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            m_name = (req.moment_name or str(row[0] or "")).strip()
            orig_fn = str(row[1] or "").strip()

            target_album = ""
            if mode == "asset":
                req_cat = re.sub(r"\s+", " ", (req.featured_category or "").strip())
                if req_cat:
                    cur.execute(
                        """
                        INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                        VALUES (?, ?, 'featured', ?, 1, NULL, datetime('now'))
                        ON CONFLICT(LOWER(moment_name), asset_id, LOWER(tag_value))
                        DO UPDATE SET category = 'featured', include_in_name = 1, updated_at_utc = datetime('now')
                        """,
                        (m_name, aid, req_cat),
                    )
                    target_album = req_cat
                else:
                    cat_row = cur.execute(
                        """
                        SELECT TRIM(tag_value)
                        FROM moment_tags
                        WHERE asset_id = ?
                          AND LOWER(COALESCE(category, '')) = 'featured'
                          AND TRIM(COALESCE(tag_value, '')) != ''
                        ORDER BY COALESCE(include_in_name, 0) DESC, id ASC
                        LIMIT 1
                        """,
                        (aid,),
                    ).fetchone()
                    target_album = str(cat_row[0]).strip() if cat_row and cat_row[0] else ""
                if not target_album:
                    return {
                        "ok": False,
                        "needs_featured_category": True,
                        "error": "No Featured category tag on this asset.",
                    }
            else:
                target_album = m_name
                if not target_album:
                    return {"ok": False, "error": "Asset is not assigned to a Moment yet."}

            photos_warnings: list[str] = []
            fp = _sync_or_upsert_featured_album(cur, target_album, [aid], req.sync_to_photos, photos_warnings)

            if m_name and mode == "moment":
                cur.execute(
                    """
                    UPDATE curated_moments
                    SET pipeline_version = 'v4'
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (m_name,),
                )

            existing_sf = ""
            existing_yt = ""
            if m_name:
                cm_row = cur.execute(
                    "SELECT COALESCE(shutterfly_url, ''), COALESCE(youtube_url, '') FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (m_name,),
                ).fetchone()
                if cm_row:
                    existing_sf = str(cm_row[0] or "").strip()
                    existing_yt = str(cm_row[1] or "").strip()

            pub_rec_dir = m.PUBLISHING_RECOMMENDATION_DIR / m_name if m_name else None
            moment_dir = m.CURATED_LACIE_DIR / m_name if m_name else None
            pub_moment_dir = m._get_published_lacie_dir() / m_name if m_name else None
            pub_rec_exists = bool(pub_rec_dir and m._safe_is_dir(pub_rec_dir))
            cur_exists = bool(moment_dir and m._safe_is_dir(moment_dir))
            pub_dir_exists = bool(pub_moment_dir and m._safe_is_dir(pub_moment_dir))
            eff_disk_dir = (
                str(pub_moment_dir) if (pub_dir_exists and not cur_exists)
                else (str(moment_dir) if moment_dir else "")
            )

            # For single-asset v4 publish, stage ONLY the selected asset into LaCie/Featured/<target_album>
            feat_disk_dir = m._get_published_lacie_dir().parent / "Featured" / target_album
            feat_disk_exists = False
            if mode == "asset" and m._get_published_lacie_dir().parent.exists():
                try:
                    import shutil
                    stem_lc = os.path.splitext(orig_fn)[0].lower() if orig_fn else ""
                    src_candidate = None
                    for scan_d in (pub_moment_dir, moment_dir, pub_rec_dir):
                        if scan_d and m._safe_is_dir(scan_d):
                            for entry in os.listdir(scan_d):
                                if entry.startswith("."):
                                    continue
                                ep = scan_d / entry
                                if ep.is_file() and stem_lc and os.path.splitext(entry)[0].lower() == stem_lc:
                                    src_candidate = ep
                                    break
                        if src_candidate:
                            break
                    if src_candidate:
                        feat_disk_dir.mkdir(parents=True, exist_ok=True)
                        dst_file = feat_disk_dir / src_candidate.name
                        if not dst_file.exists():
                            shutil.copy2(src_candidate, dst_file)
                    feat_disk_exists = m._safe_is_dir(feat_disk_dir)
                except Exception:
                    feat_disk_exists = m._safe_is_dir(feat_disk_dir)

            m._commit_with_retry(conn)
            return {
                "ok": True,
                "asset_id": aid,
                "mode": mode,
                "moment_name": m_name,
                "album_name": target_album,
                "folder_path": fp or f"Featured/{target_album}",
                "featured_disk_dir": str(feat_disk_dir),
                "featured_disk_dir_exists": feat_disk_exists,
                "pub_rec_dir": str(pub_rec_dir) if pub_rec_dir else "",
                "pub_rec_dir_exists": pub_rec_exists,
                "curated_dir": eff_disk_dir,
                "curated_dir_exists": cur_exists or pub_dir_exists,
                "shutterfly_url": existing_sf,
                "youtube_url": existing_yt,
                "photos_warning": " | ".join(dict.fromkeys(photos_warnings)) if photos_warnings else None,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class SaveV4PublishLinksRequest(m.BaseModel):
    asset_id: str
    moment_name: Optional[str] = None
    shutterfly_url: Optional[str] = None
    youtube_url: Optional[str] = None
    account: str = "nickolay.cohen@gmail.com"


@router.post("/memories/v4-publish-links")
def save_v4_publish_links(req: SaveV4PublishLinksRequest):
    """Save Shutterfly / YouTube publishing links for a v4-published asset / Moment."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    sf = (req.shutterfly_url or "").strip()
    yt = (req.youtube_url or "").strip()
    acc = (req.account or "nickolay.cohen@gmail.com").strip() or "nickolay.cohen@gmail.com"

    try:
        with m._planner_db_lock(f"v4 Publish Links: {aid}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            row = cur.execute("SELECT original_filename, MomentsAlbumName FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            fn = str(row[0] or "").strip()
            m_name = (req.moment_name or str(row[1] or "")).strip()

            if m_name:
                cur.execute(
                    """
                    UPDATE curated_moments
                    SET shutterfly_url = COALESCE(NULLIF(?, ''), shutterfly_url),
                        youtube_url = COALESCE(NULLIF(?, ''), youtube_url),
                        pipeline_version = 'v4'
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (sf, yt, m_name),
                )

            for plat, url_val in (("shutterfly", sf), ("youtube", yt)):
                if not url_val:
                    continue
                ex = cur.execute(
                    "SELECT id FROM publications WHERE asset_uuid = ? AND LOWER(platform) = ? LIMIT 1",
                    (aid, plat),
                ).fetchone()
                if ex:
                    cur.execute(
                        "UPDATE publications SET published_url = ?, account = ?, moment_name = COALESCE(NULLIF(?, ''), moment_name), published_at_utc = datetime('now') WHERE id = ?",
                        (url_val, acc, m_name, ex[0]),
                    )
                else:
                    cur.execute(
                        """
                        INSERT INTO publications (asset_uuid, filename, moment_name, platform, account, published_url, published_at_utc)
                        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                        """,
                        (aid, fn, m_name, plat, acc, url_val),
                    )

            m._commit_with_retry(conn)
            return {
                "ok": True,
                "asset_id": aid,
                "moment_name": m_name,
                "shutterfly_url": sf,
                "youtube_url": yt,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class SaveMomentShareRequest(m.BaseModel):
    moment_name: str
    shared_with: list[str] = []
    send_notification: bool = False
    force_send: bool = False
    message: str = ""


def _ensure_moment_shares_table(cur: sqlite3.Cursor) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS moment_shares (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            moment_name TEXT NOT NULL,
            album_url TEXT DEFAULT '',
            recipients_json TEXT DEFAULT '[]',
            notified_emails_json TEXT DEFAULT '[]',
            channel TEXT DEFAULT 'email',
            message TEXT DEFAULT '',
            sent_at_utc TEXT DEFAULT (datetime('now'))
        )
        """
    )
    cur.execute(
        "CREATE INDEX IF NOT EXISTS idx_moment_shares_name_dt ON moment_shares(LOWER(TRIM(moment_name)), sent_at_utc)"
    )


def _check_recent_moment_share(cur: sqlite3.Cursor, m_name: str, album_url: str = "") -> dict:
    """Check if a share notification was sent for this Moment or album URL within the last 30 days."""
    _ensure_moment_shares_table(cur)
    row = cur.execute(
        """
        SELECT sent_at_utc, COALESCE(notified_emails_json, '[]'), COALESCE(album_url, ''),
               CAST(julianday('now') - julianday(sent_at_utc) AS REAL) AS days_elapsed
        FROM moment_shares
        WHERE (
            TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
            OR (TRIM(?) != '' AND TRIM(LOWER(COALESCE(album_url, ''))) = TRIM(LOWER(?)))
        )
          AND datetime(sent_at_utc) >= datetime('now', '-30 days')
        ORDER BY id DESC
        LIMIT 1
        """,
        (m_name, album_url, album_url),
    ).fetchone()
    if not row:
        return {"blocked": False, "last_shared_at_utc": "", "days_remaining": 0, "notified_emails": []}
    days_el = float(row[3] or 0.0)
    days_rem = max(1, int(math.ceil(30.0 - days_el)))
    try:
        emails = json.loads(row[1]) if row[1] else []
    except Exception:
        emails = []
    return {
        "blocked": True,
        "last_shared_at_utc": str(row[0] or ""),
        "days_remaining": days_rem,
        "notified_emails": [str(x) for x in emails if str(x).strip()],
    }


@router.get("/memories/share-suggestions")
def get_moment_share_suggestions(moment_name: str):
    """Return primary participant suggestions from the Moment and optional other subjects to share with."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    try:
        with contextlib.closing(m._open_ro_media_db(15.0) if hasattr(m, "_open_ro_media_db") else sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=15)) as conn:
            cur = conn.cursor()
            participants: list[str] = []
            seen_p_lc: set[str] = set()

            def _add_part(val: str) -> None:
                clean = re.sub(r"\s+", " ", (val or "").strip())
                if clean and clean.lower() not in seen_p_lc:
                    seen_p_lc.add(clean.lower())
                    participants.append(clean)

            # 1. Moment & asset People / Family Member tags
            for (tv,) in cur.execute(
                """
                SELECT DISTINCT TRIM(tag_value)
                FROM moment_tags
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                  AND LOWER(COALESCE(category, '')) IN ('people', 'family_member')
                  AND TRIM(COALESCE(tag_value, '')) != ''
                ORDER BY id ASC
                """,
                (m_name,),
            ).fetchall():
                _add_part(str(tv or ""))

            # 2. Recognized people on assets in this Moment
            for (rp,) in cur.execute(
                """
                SELECT DISTINCT TRIM(recognized_people)
                FROM assets
                WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))
                  AND TRIM(COALESCE(recognized_people, '')) != ''
                """,
                (m_name,),
            ).fetchall():
                for part in str(rp or "").split(","):
                    _add_part(part)

            other_subjects: list[str] = []
            seen_o_lc: set[str] = set(seen_p_lc)

            def _add_other(val: str) -> None:
                clean = re.sub(r"\s+", " ", (val or "").strip())
                if clean and clean.lower() not in seen_o_lc:
                    seen_o_lc.add(clean.lower())
                    other_subjects.append(clean)

            for (tv,) in cur.execute(
                """
                SELECT DISTINCT TRIM(tag_value)
                FROM moment_tags
                WHERE LOWER(COALESCE(category, '')) IN ('family_member', 'people')
                  AND TRIM(COALESCE(tag_value, '')) != ''
                ORDER BY CASE WHEN LOWER(category) = 'family_member' THEN 0 ELSE 1 END, LOWER(tag_value) ASC
                LIMIT 60
                """
            ).fetchall():
                _add_other(str(tv or ""))

            cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
            sw_expr = "COALESCE(shared_with_json, '')" if "shared_with_json" in cm_cols else "''"
            cm_row = cur.execute(
                f"SELECT COALESCE(shutterfly_url, ''), COALESCE(youtube_url, ''), {sw_expr} FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                (m_name,),
            ).fetchone()
            sf_url = str(cm_row[0] or "").strip() if cm_row else ""
            yt_url = str(cm_row[1] or "").strip() if cm_row else ""
            shared_with: list[str] = []
            if cm_row and cm_row[2]:
                try:
                    parsed_sw = json.loads(cm_row[2])
                    if isinstance(parsed_sw, list):
                        shared_with = [str(x).strip() for x in parsed_sw if str(x).strip()]
                except Exception:
                    pass

            contact_channels: dict[str, dict] = {}
            try:
                for p_nm, em, ph, wa, oth in cur.execute(
                    """
                    SELECT person_name, COALESCE(email, ''), COALESCE(phone, ''), COALESCE(whatsapp, ''), COALESCE(other_channel, '')
                    FROM people_channels
                    """
                ).fetchall():
                    clean_p = str(p_nm or "").strip()
                    if clean_p:
                        contact_channels[clean_p.lower()] = {
                            "person_name": clean_p,
                            "email": str(em or "").strip(),
                            "phone": str(ph or "").strip(),
                            "whatsapp": str(wa or "").strip(),
                            "other_channel": str(oth or "").strip(),
                        }
            except sqlite3.OperationalError:
                pass

            album_url_ref = sf_url or yt_url
            recent_share = _check_recent_moment_share(cur, m_name, album_url_ref)

            return {
                "ok": True,
                "moment_name": m_name,
                "participants": participants,
                "other_subjects": other_subjects,
                "shared_with": shared_with,
                "contact_channels": contact_channels,
                "shutterfly_url": sf_url,
                "youtube_url": yt_url,
                "recent_share_blocked": recent_share["blocked"],
                "last_shared_at_utc": recent_share["last_shared_at_utc"],
                "days_until_next_share": recent_share["days_remaining"],
                "recent_share_emails": recent_share["notified_emails"],
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/share")
def save_moment_share(req: SaveMomentShareRequest):
    """Save shared recipients for a Moment."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    clean_recips: list[str] = []
    seen: set[str] = set()
    for raw in req.shared_with or []:
        s = re.sub(r"\s+", " ", (raw or "").strip())
        if s and s.lower() not in seen:
            seen.add(s.lower())
            clean_recips.append(s)

    try:
        with m._planner_db_lock(f"Share Moment: {m_name}"), contextlib.closing(
            m._open_rw_media_db(30.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            _ensure_people_channels_table(cur)
            sw_json = json.dumps(clean_recips)
            cur.execute(
                """
                INSERT INTO curated_moments (moment_name, shared_with_json)
                VALUES (?, ?)
                ON CONFLICT(moment_name) DO UPDATE SET
                    shared_with_json = excluded.shared_with_json
                """,
                (m_name, sw_json),
            )

            notified_emails: list[str] = []
            missing_channels: list[str] = []
            mail_error: Optional[str] = None
            if req.send_notification and clean_recips:
                cm_row = cur.execute(
                    "SELECT COALESCE(shutterfly_url, ''), COALESCE(youtube_url, '') FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (m_name,),
                ).fetchone()
                sf_u = str(cm_row[0] or "").strip() if cm_row else ""
                yt_u = str(cm_row[1] or "").strip() if cm_row else ""
                album_url_ref = sf_u or yt_u
                recent_share = _check_recent_moment_share(cur, m_name, album_url_ref)
                if recent_share["blocked"] and not req.force_send:
                    return {
                        "ok": False,
                        "recent_share_blocked": True,
                        "error": (
                            f"Already shared on {recent_share['last_shared_at_utc'][:10]} — "
                            f"wait {recent_share['days_remaining']} day(s) before sending again (30-day cooldown)."
                        ),
                    }

                ch_by_lc: dict[str, str] = {}
                for p_nm, em in cur.execute(
                    "SELECT person_name, COALESCE(email, '') FROM people_channels"
                ).fetchall():
                    if p_nm and em and str(em).strip():
                        ch_by_lc[str(p_nm).strip().lower()] = str(em).strip()

                for recip in clean_recips:
                    if "@" in recip and "." in recip:
                        if recip not in notified_emails:
                            notified_emails.append(recip)
                    elif recip.lower() in ch_by_lc:
                        em_val = ch_by_lc[recip.lower()]
                        if em_val not in notified_emails:
                            notified_emails.append(em_val)
                    else:
                        missing_channels.append(recip)

                if notified_emails:
                    msg_body = (req.message or "").strip()
                    if not msg_body:
                        lines = [f"Sharing Moment: {m_name}"]
                        if sf_u:
                            lines.append(f"Shutterfly Album: {sf_u}")
                        if yt_u:
                            lines.append(f"YouTube: {yt_u}")
                        msg_body = "\n".join(lines)

                    esc_subj = f"Photos: {m_name}".replace("\\", "\\\\").replace('"', '\\"')
                    esc_body = msg_body.replace("\\", "\\\\").replace('"', '\\"')
                    recip_cmds = "\n".join(
                        f'make new to recipient at end of to recipients with properties {{address:"{em.replace(chr(34), "")}"}}'
                        for em in notified_emails
                    )
                    mail_script = (
                        'tell application "Mail"\n'
                        f'set newMessage to make new outgoing message with properties {{subject:"{esc_subj}", content:"{esc_body}", visible:true}}\n'
                        'tell newMessage\n'
                        f'{recip_cmds}\n'
                        'end tell\n'
                        'activate\n'
                        'end tell'
                    )
                    try:
                        res_mail = subprocess.run(["osascript", "-e", mail_script], capture_output=True, text=True, timeout=15)
                        if res_mail.returncode != 0:
                            mail_error = res_mail.stderr.strip() or f"Mail.app exited {res_mail.returncode}"
                        else:
                            _ensure_moment_shares_table(cur)
                            cur.execute(
                                """
                                INSERT INTO moment_shares (moment_name, album_url, recipients_json, notified_emails_json, channel, message, sent_at_utc)
                                VALUES (?, ?, ?, ?, 'email', ?, datetime('now'))
                                """,
                                (m_name, album_url_ref, json.dumps(clean_recips), json.dumps(notified_emails), msg_body),
                            )
                    except Exception as me:
                        mail_error = str(me)

            m._commit_with_retry(conn)
            return {
                "ok": True,
                "moment_name": m_name,
                "shared_with": clean_recips,
                "notified_emails": notified_emails,
                "missing_channels": missing_channels,
                "mail_error": mail_error,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class SavePersonChannelRequest(m.BaseModel):
    person_name: str
    email: str = ""
    phone: str = ""
    whatsapp: str = ""
    other_channel: str = ""
    notes: str = ""


def _ensure_people_channels_table(cur: sqlite3.Cursor) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS people_channels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            person_name TEXT NOT NULL,
            email TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            whatsapp TEXT DEFAULT '',
            other_channel TEXT DEFAULT '',
            notes TEXT DEFAULT '',
            updated_at_utc TEXT DEFAULT (datetime('now'))
        )
        """
    )
    cur.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_people_channels_name_lc ON people_channels(LOWER(TRIM(person_name)))"
    )


@router.get("/people/directory")
def get_people_directory():
    """List all People/Family Member tags matched with their communication channels (email first)."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    try:
        with contextlib.closing(m._open_rw_media_db(30.0)) as conn:
            cur = conn.cursor()
            _ensure_people_channels_table(cur)
            conn.commit()

            people_map: dict[str, dict] = {}

            def _ensure_entry(raw_name: str) -> dict | None:
                clean = re.sub(r"\s+", " ", (raw_name or "").strip())
                if not clean:
                    return None
                k = clean.lower()
                if k not in people_map:
                    people_map[k] = {
                        "person_name": clean,
                        "source_categories": [],
                        "_moments": set(),
                        "_assets": set(),
                        "email": "",
                        "phone": "",
                        "whatsapp": "",
                        "other_channel": "",
                        "notes": "",
                        "updated_at_utc": "",
                    }
                return people_map[k]

            for cat, tv, mn, aid in cur.execute(
                """
                SELECT LOWER(COALESCE(category, '')), TRIM(tag_value), COALESCE(moment_name, ''), COALESCE(asset_id, '')
                FROM moment_tags
                WHERE LOWER(COALESCE(category, '')) IN ('people', 'family_member')
                  AND TRIM(COALESCE(tag_value, '')) != ''
                """
            ).fetchall():
                ent = _ensure_entry(str(tv or ""))
                if not ent:
                    continue
                if cat and cat not in ent["source_categories"]:
                    ent["source_categories"].append(cat)
                if mn:
                    ent["_moments"].add(str(mn).strip().lower())
                if aid:
                    ent["_assets"].add(str(aid).strip())

            for rp, mn, aid in cur.execute(
                """
                SELECT TRIM(recognized_people), COALESCE(MomentsAlbumName, ''), COALESCE(asset_id, '')
                FROM assets
                WHERE TRIM(COALESCE(recognized_people, '')) != ''
                """
            ).fetchall():
                for part in str(rp or "").split(","):
                    ent = _ensure_entry(part)
                    if not ent:
                        continue
                    if "recognized" not in ent["source_categories"]:
                        ent["source_categories"].append("recognized")
                    if mn:
                        ent["_moments"].add(str(mn).strip().lower())
                    if aid:
                        ent["_assets"].add(str(aid).strip())

            for p_nm, em, ph, wa, oth, nts, upd in cur.execute(
                """
                SELECT person_name, COALESCE(email, ''), COALESCE(phone, ''), COALESCE(whatsapp, ''),
                       COALESCE(other_channel, ''), COALESCE(notes, ''), COALESCE(updated_at_utc, '')
                FROM people_channels
                """
            ).fetchall():
                ent = _ensure_entry(str(p_nm or ""))
                if not ent:
                    continue
                ent["email"] = str(em or "").strip()
                ent["phone"] = str(ph or "").strip()
                ent["whatsapp"] = str(wa or "").strip()
                ent["other_channel"] = str(oth or "").strip()
                ent["notes"] = str(nts or "").strip()
                ent["updated_at_utc"] = str(upd or "").strip()

            out: list[dict] = []
            for ent in people_map.values():
                out.append(
                    {
                        "person_name": ent["person_name"],
                        "source_categories": ent["source_categories"],
                        "moment_count": len(ent["_moments"]),
                        "asset_count": len(ent["_assets"]),
                        "email": ent["email"],
                        "phone": ent["phone"],
                        "whatsapp": ent["whatsapp"],
                        "other_channel": ent["other_channel"],
                        "notes": ent["notes"],
                        "updated_at_utc": ent["updated_at_utc"],
                    }
                )
            out.sort(key=lambda x: (0 if x["email"] else 1, -x["moment_count"], -x["asset_count"], x["person_name"].lower()))
            return {"ok": True, "people": out}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/people/channel")
def save_person_channel(req: SavePersonChannelRequest):
    """Create or update communication channels (email first) for a Person."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    p_name = re.sub(r"\s+", " ", (req.person_name or "").strip())
    if not p_name:
        return {"ok": False, "error": "person_name is required"}

    em = (req.email or "").strip()
    ph = (req.phone or "").strip()
    wa = (req.whatsapp or "").strip()
    oth = (req.other_channel or "").strip()
    nts = (req.notes or "").strip()

    try:
        with m._planner_db_lock(f"Save Person Channel: {p_name}"), contextlib.closing(
            m._open_rw_media_db(30.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_people_channels_table(cur)
            existing = cur.execute(
                "SELECT id FROM people_channels WHERE LOWER(TRIM(person_name)) = LOWER(?) LIMIT 1",
                (p_name,),
            ).fetchone()
            if existing:
                cur.execute(
                    """
                    UPDATE people_channels
                    SET person_name = ?, email = ?, phone = ?, whatsapp = ?, other_channel = ?, notes = ?, updated_at_utc = datetime('now')
                    WHERE id = ?
                    """,
                    (p_name, em, ph, wa, oth, nts, existing[0]),
                )
            else:
                cur.execute(
                    """
                    INSERT INTO people_channels (person_name, email, phone, whatsapp, other_channel, notes, updated_at_utc)
                    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                    """,
                    (p_name, em, ph, wa, oth, nts),
                )
            m._commit_with_retry(conn)
            return {
                "ok": True,
                "person": {
                    "person_name": p_name,
                    "email": em,
                    "phone": ph,
                    "whatsapp": wa,
                    "other_channel": oth,
                    "notes": nts,
                },
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class DeleteOrganizerMomentRequest(m.BaseModel):
    moment_name: str
    sync_to_photos: bool = True


@router.post("/memories/delete-organizer-moment")
def delete_organizer_moment(req: DeleteOrganizerMomentRequest):
    """Delete a mistyped/obsolete Moment album from Media Organizer Photos Library and DB."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    try:
        with m._planner_db_lock(f"Delete Organizer Moment: {m_name}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            m._ensure_organizer_library_tables(cur)
            alb_rows = cur.execute(
                """
                SELECT album_pk, COALESCE(parent_folder_name, ''), COALESCE(album_name, '')
                FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                """,
                (m_name,),
            ).fetchall()

            photos_deleted = 0
            if req.sync_to_photos:
                seen_pairs: set[tuple[str, str]] = set()
                for _, par_fn, alb_nm in alb_rows:
                    pair = (str(par_fn or "").strip(), str(alb_nm or m_name).strip())
                    if pair not in seen_pairs:
                        seen_pairs.add(pair)
                        if m._delete_organizer_album_in_photos(pair[0], pair[1]):
                            photos_deleted += 1
                if not seen_pairs:
                    for fallback_parent in ("Featured", "Curated", "Published", "ToBeCurated", "Moments", ""):
                        if m._delete_organizer_album_in_photos(fallback_parent, m_name):
                            photos_deleted += 1

            pks = [int(r[0]) for r in alb_rows]
            if pks:
                ph = ",".join("?" for _ in pks)
                cur.execute(f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph})", pks)
                cur.execute(f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph})", pks)

            cur.execute("DELETE FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (m_name,))
            cur.execute("DELETE FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (m_name,))
            cur.execute("DELETE FROM moment_tag_sessions WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (m_name,))
            cur.execute(
                "UPDATE assets SET MomentsAlbumName = NULL WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = TRIM(LOWER(?))",
                (m_name,),
            )

            m._commit_with_retry(conn)
            try:
                from .all_groupings import _invalidate_all_groupings_cache
                _invalidate_all_groupings_cache(invalidate_top_rated=True)
            except Exception:
                pass
            return {
                "ok": True,
                "moment_name": m_name,
                "deleted_db_albums": len(pks),
                "photos_deleted": photos_deleted,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/planner/migrate-published-v4")
def migrate_all_published_to_v4():
    """Pick all assets published in old pipelines (v1/v2/v3) and retag/record them in v4 Featured format."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    try:
        with m._planner_db_lock("Migrate Old Published Pipelines to v4"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)

            moment_rows = cur.execute(
                """
                SELECT DISTINCT moment_name FROM (
                    SELECT moment_name FROM curated_moments WHERE memory_stage = 'M500' AND COALESCE(pipeline_version, '') != 'v4'
                    UNION
                    SELECT DISTINCT moment_name FROM publications WHERE TRIM(COALESCE(moment_name, '')) != ''
                    UNION
                    SELECT DISTINCT album_name AS moment_name FROM media_organizer_albums
                    WHERE is_folder = 0 AND COALESCE(library_scope, 'all_media') = 'organizer' AND parent_folder_name = 'Published'
                )
                WHERE TRIM(COALESCE(moment_name, '')) != ''
                """
            ).fetchall()

            migrated_moments = 0
            total_featured_tagged = 0
            total_people_linked = 0
            for (raw_mn,) in moment_rows:
                mn = str(raw_mn or "").strip()
                if not mn:
                    continue
                pub_aids: list[str] = []
                seen_p: set[str] = set()
                for (aid,) in cur.execute(
                    "SELECT DISTINCT asset_uuid FROM publications WHERE LOWER(TRIM(moment_name)) = LOWER(?) AND asset_uuid IS NOT NULL",
                    (mn,),
                ).fetchall():
                    if aid and aid not in seen_p:
                        seen_p.add(str(aid))
                        pub_aids.append(str(aid))
                for (aid,) in cur.execute(
                    """
                    SELECT DISTINCT moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE moa.is_folder = 0
                      AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
                      AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) IN ('published', 'curated')
                      AND LOWER(TRIM(moa.album_name)) = LOWER(?)
                      AND moaa.asset_id IS NOT NULL
                    """,
                    (mn,),
                ).fetchall():
                    if aid and aid not in seen_p:
                        seen_p.add(str(aid))
                        pub_aids.append(str(aid))

                if not pub_aids:
                    for (aid,) in cur.execute(
                        "SELECT asset_id FROM assets WHERE LOWER(TRIM(COALESCE(MomentsAlbumName, ''))) = LOWER(?) AND COALESCE(removed_from_source, 0) = 0",
                        (mn,),
                    ).fetchall():
                        if aid and aid not in seen_p:
                            seen_p.add(str(aid))
                            pub_aids.append(str(aid))

                v4_res = _record_v4_featured_publishing(cur, mn, pub_aids)
                cur.execute(
                    """
                    UPDATE curated_moments
                    SET pipeline_version = 'v4'
                    WHERE LOWER(TRIM(moment_name)) = LOWER(?)
                    """,
                    (mn,),
                )
                migrated_moments += 1
                total_featured_tagged += int(v4_res.get("featured_tagged_count") or 0)
                total_people_linked += int(v4_res.get("people_count") or 0)

            m._commit_with_retry(conn)
            return {
                "ok": True,
                "migrated_moments": migrated_moments,
                "total_featured_tagged": total_featured_tagged,
                "total_people_linked": total_people_linked,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _move_published_moment_to_published_folder(
    cur: sqlite3.Cursor,
    m_name: str,
    published_ids: list[str],
    remaining_curated_ids: list[str],
    published_filenames: list[str],
) -> dict:
    """Move published Moment/assets from Curated/<m_name> to Published/<m_name> in Media Organizer.photoslibrary and on LaCie.
    Preserves Highrated assets/<m_name> and keeps any unpublished curated assets (M450 partial publish) in Curated/<m_name>.
    """
    clean_pub_ids: list[str] = []
    seen_p: set[str] = set()
    for raw_id in published_ids or []:
        s = (raw_id or "").strip()
        if s and s not in seen_p:
            seen_p.add(s)
            clean_pub_ids.append(s)

    clean_rem_ids: list[str] = []
    seen_r: set[str] = set(seen_p)
    for raw_id in remaining_curated_ids or []:
        s = (raw_id or "").strip()
        if s and s not in seen_r:
            seen_r.add(s)
            clean_rem_ids.append(s)

    photos_warning: Optional[str] = None
    target_album_path = f"Published/{m_name}"
    curated_album_removed = not bool(clean_rem_ids)

    if clean_pub_ids:
        # v4 Pipeline: Migrate Moment to Media Organizer / Featured / <m_name>
        # and delete any existing Published/<m_name>, Curated/<m_name>, ToBeCurated/<m_name> in Photos & DB.
        del_scoped = [f"Published:::{m_name}", f"Curated:::{m_name}", f"ToBeCurated:::{m_name}"]
        sync_pub = m._sync_assets_to_organizer_library(
            cur,
            "Featured",
            m_name,
            clean_pub_ids,
            allow_existing=True,
            replace_existing=True,
            delete_organizer_albums=del_scoped,
            sync_to_photos=True,
        )
        if not sync_pub.get("ok"):
            photos_warning = sync_pub.get("error")
            _, target_album_path = m._upsert_organizer_album_in_db(cur, "Featured", m_name, clean_pub_ids, replace_members=True)
        else:
            target_album_path = sync_pub.get("full_path") or f"Featured/{m_name}"

        # Remove superseded 'organizer'-scoped Published / Curated / ToBeCurated rows in media_organizer.db
        old_cur_pks = [
            int(r[0])
            for r in cur.execute(
                """
                SELECT album_pk FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                  AND LOWER(COALESCE(parent_folder_name, '')) IN ('published', 'curated', 'tobecurated')
                """,
                (m_name,),
            ).fetchall()
        ]
        if old_cur_pks:
            ph_old = ",".join("?" for _ in old_cur_pks)
            cur.execute(f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_old})", old_cur_pks)
            cur.execute(f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph_old})", old_cur_pks)

        # For partial publication (M450), keep ONLY remaining unpublished curated items in Curated/<m_name>
        if clean_rem_ids:
            rem_sync = m._sync_assets_to_organizer_library(
                cur,
                "Curated",
                m_name,
                clean_rem_ids,
                allow_existing=True,
                replace_existing=True,
                sync_to_photos=True,
            )
            if not rem_sync.get("ok"):
                m._upsert_organizer_album_in_db(cur, "Curated", m_name, clean_rem_ids)

        # Mark moment_exports rows for published assets as 'published'
        try:
            me_cols = {r[1] for r in cur.execute("PRAGMA table_info(moment_exports)").fetchall()}
            if "curation_stage" in me_cols:
                ph_p = ",".join("?" for _ in clean_pub_ids)
                cur.execute(
                    f"""
                    UPDATE moment_exports
                    SET curation_stage = 'published'
                    WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                      AND asset_id IN ({ph_p})
                    """,
                    [m_name, *clean_pub_ids],
                )
        except sqlite3.OperationalError:
            pass

    # Move exported files on LaCie from Curated/<m_name> & Published/<m_name> -> Featured/<m_name>
    # and ensure Publishing Recommendation/<m_name> has all published assets staged for Shutterfly
    pub_lacie_root = m._get_published_lacie_dir()
    src_cur_dir = m.CURATED_LACIE_DIR / m_name
    old_pub_dir = pub_lacie_root / m_name
    dst_pub_dir = pub_lacie_root.parent / "Featured" / m_name
    pub_rec_dir = m.PUBLISHING_RECOMMENDATION_DIR / m_name
    lacie_moved_files = 0
    lacie_curated_removed = False
    pub_basenames = {os.path.splitext(fn)[0].lower() for fn in (published_filenames or []) if fn}

    if src_cur_dir.is_dir() or old_pub_dir.is_dir() or m.CURATED_LACIE_DIR.exists() or pub_lacie_root.exists():
        try:
            dst_pub_dir.parent.mkdir(parents=True, exist_ok=True)
            for scan_dir, is_cur in ((src_cur_dir, True), (old_pub_dir, False)):
                if not scan_dir.is_dir():
                    continue
                dst_pub_dir.mkdir(parents=True, exist_ok=True)
                for entry in list(os.listdir(scan_dir)):
                    if entry.startswith("."):
                        continue
                    sf_p = scan_dir / entry
                    if not sf_p.is_file():
                        continue
                    b_lc = os.path.splitext(entry)[0].lower()
                    if (not is_cur) or (not clean_rem_ids) or (b_lc in pub_basenames):
                        df_p = dst_pub_dir / entry
                        if df_p.exists():
                            sf_p.unlink()
                        else:
                            shutil.move(str(sf_p), str(df_p))
                        lacie_moved_files += 1
                rem_entries = [e for e in os.listdir(scan_dir) if not e.startswith(".")]
                if not rem_entries or (is_cur and not clean_rem_ids):
                    shutil.rmtree(scan_dir, ignore_errors=True)
                    if is_cur:
                        lacie_curated_removed = True
            if clean_pub_ids:
                # Fallback if not yet exported: copy originals from read-only All-Media to Featured/<m_name>
                existing_bases = (
                    {os.path.splitext(e)[0].lower() for e in os.listdir(dst_pub_dir) if not e.startswith(".")}
                    if dst_pub_dir.is_dir()
                    else set()
                )
                missing_ids = [
                    aid for aid in clean_pub_ids
                    if not any(
                        os.path.splitext(fn)[0].lower() in existing_bases
                        for fn in (published_filenames or [])
                    )
                ]
                if not dst_pub_dir.is_dir() or missing_ids:
                    src_origs = m._resolve_source_originals_map(cur, clean_pub_ids)
                    if src_origs:
                        dst_pub_dir.mkdir(parents=True, exist_ok=True)
                        for _aid, (src_f, orig_fn) in src_origs.items():
                            safe_fn = os.path.basename(orig_fn) or src_f.name
                            df_p = dst_pub_dir / safe_fn
                            if not df_p.exists():
                                shutil.copy2(src_f, df_p)
                                lacie_moved_files += 1
            # Stage assets into Publishing Recommendation/<m_name> so Shutterfly upload has all files ready
            if dst_pub_dir.is_dir() and m.PUBLISHING_RECOMMENDATION_DIR.parent.exists():
                pub_rec_dir.mkdir(parents=True, exist_ok=True)
                for entry in os.listdir(dst_pub_dir):
                    if entry.startswith("."):
                        continue
                    sp = dst_pub_dir / entry
                    if sp.is_file():
                        rp = pub_rec_dir / entry
                        if not rp.exists():
                            shutil.copy2(sp, rp)
        except Exception:
            pass

    return {
        "ok": photos_warning is None,
        "target_album_path": target_album_path,
        "curated_album_removed": curated_album_removed,
        "remaining_in_curated": len(clean_rem_ids),
        "lacie_published_dir": str(dst_pub_dir),
        "lacie_moved_files": lacie_moved_files,
        "lacie_curated_removed": lacie_curated_removed,
        "photos_warning": photos_warning,
    }


@router.post("/memories/archive-legacy-shutterfly")
def archive_legacy_shutterfly_album(req: m.ArchiveLegacyShutterflyRequest):
    """Archive an existing All-Media Shutterfly link & legacy publications onto `<moment_name> [All-Media]` so `<moment_name>` can be used for the new Album."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}
    if m_name.lower().endswith("[all-media]"):
        return {"ok": False, "error": f"'{m_name}' already ends with [All-Media]"}

    m._ensure_published_url_schema()
    try:
        with m._planner_db_lock(f"Archive Legacy Shutterfly: {m_name}"):
            conn = m._open_rw_media_db(60.0)
            try:
                cur = conn.cursor()
                sf_conflict = m._detect_legacy_shutterfly_conflict(cur, m_name)
                archived_name = sf_conflict["renamed_album_name"]
                old_sf_url = sf_conflict["legacy_shutterfly_url"] or sf_conflict["archived_shutterfly_url"]
                if not old_sf_url:
                    return {
                        "ok": False,
                        "error": f"No existing Shutterfly link found for '{m_name}'.",
                    }

                moved_pubs = 0
                if sf_conflict["conflict"]:
                    pub_cols = {r[1] for r in cur.execute("PRAGMA table_info(publications)").fetchall()}
                    if "published_url" in pub_cols:
                        cur.execute(
                            """
                            UPDATE publications
                            SET published_url = COALESCE(NULLIF(TRIM(published_url), ''), ?)
                            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                              AND (
                                  LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                                  OR COALESCE(platform, '') = ''
                              )
                            """,
                            (old_sf_url, m_name),
                        )
                    cur.execute(
                        """
                        UPDATE publications
                        SET moment_name = ?
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                          AND (
                              LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                              OR COALESCE(platform, '') = ''
                          )
                        """,
                        (archived_name, m_name),
                    )
                    moved_pubs = int(cur.rowcount or 0)

                    cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
                    if "photos_curated_exists" in cm_cols:
                        cur.execute(
                            """
                            INSERT INTO curated_moments (moment_name, memory_stage, shutterfly_url, photos_curated_exists, curated_count)
                            VALUES (?, 'M500', ?, 0, ?)
                            ON CONFLICT(moment_name) DO UPDATE SET
                                memory_stage = 'M500',
                                photos_curated_exists = 0,
                                shutterfly_url = COALESCE(NULLIF(TRIM(excluded.shutterfly_url), ''), curated_moments.shutterfly_url)
                            """,
                            (archived_name, old_sf_url, moved_pubs),
                        )
                    else:
                        cur.execute(
                            """
                            INSERT INTO curated_moments (moment_name, memory_stage, shutterfly_url, curated_count)
                            VALUES (?, 'M500', ?, ?)
                            ON CONFLICT(moment_name) DO UPDATE SET
                                memory_stage = 'M500',
                                shutterfly_url = COALESCE(NULLIF(TRIM(excluded.shutterfly_url), ''), curated_moments.shutterfly_url)
                            """,
                            (archived_name, old_sf_url, moved_pubs),
                        )

                    cur.execute(
                        """
                        UPDATE curated_moments
                        SET shutterfly_url = NULL
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                        """,
                        (m_name,),
                    )
                    m._commit_with_retry(conn)

                return {
                    "ok": True,
                    "moment_name": m_name,
                    "archived_moment_name": archived_name,
                    "archived_shutterfly_url": old_sf_url,
                    "moved_publications_count": moved_pubs,
                }
            finally:
                conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/memories/publish")
def publish_moment_assets(req: m.PublishMomentRequest):
    """Record publication/republication of Moment assets in media_organizer.db (Shutterfly/YouTube + URLs)."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    clean_ids = []
    seen = set()
    for raw_aid in req.asset_ids or []:
        s = (raw_aid or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean_ids.append(s)
    if not clean_ids:
        return {"ok": False, "error": "Select at least one asset to record publication"}

    m._ensure_published_url_schema()
    account = (req.account or "nickolay.cohen@gmail.com").strip() or "nickolay.cohen@gmail.com"
    custom_plat = (req.custom_platform or "").strip() or None

    try:
        with m._planner_db_lock(f"Publish Moment: {m_name}"), contextlib.closing(m._open_rw_media_db(60.0)) as conn:
            cur = conn.cursor()
            if m._moment_is_umbrella_with_subevents(cur, m_name):
                return {
                    "ok": False,
                    "error": (
                        f"Cannot publish '{m_name}': it is an Umbrella Event containing Subevents. "
                        "Split and curate its Subevents to publish."
                    ),
                }
            sf_conflict = m._detect_legacy_shutterfly_conflict(cur, m_name)
            if sf_conflict["conflict"]:
                return {
                    "ok": False,
                    "legacy_shutterfly_conflict": True,
                    "legacy_shutterfly_url": sf_conflict["legacy_shutterfly_url"],
                    "legacy_shutterfly_renamed_album": sf_conflict["renamed_album_name"],
                    "legacy_published_count": sf_conflict["legacy_published_count"],
                    "error": (
                        f"Publishing stopped: '{m_name}' already has an existing Shutterfly link. "
                        f"Please rename the existing Shutterfly album to '{sf_conflict['renamed_album_name']}', "
                        f"confirm the rename, and use '{m_name}' for the new Shutterfly album."
                    ),
                }
            req_sf_clean = (req.shutterfly_url or "").strip()
            if (
                req_sf_clean
                and sf_conflict["archived_shutterfly_url"]
                and m._normalize_url_for_compare(req_sf_clean) == m._normalize_url_for_compare(sf_conflict["archived_shutterfly_url"])
            ):
                return {
                    "ok": False,
                    "archived_shutterfly_url": sf_conflict["archived_shutterfly_url"],
                    "error": (
                        f"The Shutterfly URL entered belongs to the old '{sf_conflict['renamed_album_name']}' album. "
                        f"Create a new Shutterfly album named '{m_name}' and enter its new URL."
                    ),
                }
            cur_rows_chk, pub_aids_chk = m._get_curated_asset_rows_for_moment(cur, m_name)
            cur_tot_chk = len(cur_rows_chk)
            ev_pool_chk = m._compute_moment_event_pool_count(cur, m_name, fallback_min=cur_tot_chk)
            exp_chk, exp_ln_chk = m._compute_expected_curated_stats(ev_pool_chk)
            if cur_tot_chk != exp_chk and not (cur_tot_chk > 0 and len(pub_aids_chk) >= cur_tot_chk):
                return {
                    "ok": False,
                    "error": (
                        f"Cannot publish '{m_name}': curated count ({cur_tot_chk}) does not match logarithmic target "
                        f"{exp_chk} (ln({ev_pool_chk}) = {exp_ln_chk:.2f}). Curate '{m_name}' first."
                    ),
                }
            skip_candidates = [
                s.strip()
                for s in (req.skip_publishing_asset_ids or [])
                if s and s.strip() and s.strip() not in seen
            ]
            skip_moved_cnt, skip_err = m._move_assets_to_skip_publishing(skip_candidates, cur)

            cur.execute(
                "SELECT shutterfly_url, youtube_url FROM curated_moments WHERE moment_name = ?",
                (m_name,),
            )
            cm_row = cur.fetchone()
            existing_sf = cm_row[0] if cm_row and cm_row[0] else None
            existing_yt = cm_row[1] if cm_row and cm_row[1] else None

            sf_url_val = (req.shutterfly_url or "").strip() or existing_sf
            yt_url_val = (req.youtube_url or "").strip() or existing_yt

            cur.execute("SELECT asset_uuid FROM publications WHERE moment_name = ?", (m_name,))
            already_published = {r[0] for r in cur.fetchall()}

            to_insert_ids = [aid for aid in clean_ids if aid not in already_published]
            skipped_count = len(clean_ids) - len(to_insert_ids)

            ph = ",".join("?" for _ in clean_ids)
            cur.execute(
                f"SELECT asset_id, COALESCE(original_filename, '') FROM assets WHERE asset_id IN ({ph})",
                clean_ids,
            )
            fn_map = {r[0]: (r[1] or "") for r in cur.fetchall()}

            pub_rows = []
            photos_cnt = 0
            videos_cnt = 0
            for aid in to_insert_ids:
                fn = fn_map.get(aid, "")
                ext = os.path.splitext(fn)[1].lower()
                is_video = ext in m.VIDEO_EXTENSIONS
                if custom_plat:
                    platform = custom_plat
                    pub_url = sf_url_val if "shutterfly" in custom_plat.lower() else (yt_url_val if "youtube" in custom_plat.lower() else (sf_url_val or yt_url_val))
                elif is_video:
                    platform = "YouTube"
                    pub_url = yt_url_val
                    videos_cnt += 1
                else:
                    platform = "Shutterfly"
                    pub_url = sf_url_val
                    photos_cnt += 1
                pub_rows.append((aid, fn, m_name, platform, account, pub_url))

            if pub_rows:
                cur.executemany(
                    """
                    INSERT INTO publications (asset_uuid, filename, moment_name, platform, account, published_url, published_at_utc)
                    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                    """,
                    pub_rows,
                )

            curated_rows, moment_pub_after = m._get_curated_asset_rows_for_moment(cur, m_name)
            curated_total = len(curated_rows)
            all_pub_set = set(already_published) | set(to_insert_ids) | set(moment_pub_after)
            total_pub_after = len(all_pub_set)
            new_stage = (
                "M500"
                if (curated_total > 0 and total_pub_after >= curated_total)
                else ("M450" if total_pub_after > 0 else "M400")
            )

            published_ids_ordered: list[str] = [aid for aid, _fn, _sc, _is_p in curated_rows if aid in all_pub_set]
            for aid_extra in clean_ids:
                if aid_extra not in set(published_ids_ordered):
                    published_ids_ordered.append(aid_extra)
            skip_set = set(skip_candidates)
            remaining_curated_ids = [
                aid
                for aid, _fn, _sc, _is_p in curated_rows
                if aid not in set(published_ids_ordered) and aid not in skip_set
            ]
            pub_fn_list = [fn for aid, fn, _sc, _is_p in curated_rows if aid in set(published_ids_ordered) and fn]
            for aid_extra in published_ids_ordered:
                if fn_map.get(aid_extra) and fn_map[aid_extra] not in pub_fn_list:
                    pub_fn_list.append(fn_map[aid_extra])

            published_folder_move = _move_published_moment_to_published_folder(
                cur,
                m_name,
                published_ids_ordered,
                remaining_curated_ids,
                pub_fn_list,
            )
            v4_publish_info = _record_v4_featured_publishing(
                cur,
                m_name,
                published_ids_ordered,
                sync_to_photos=True,
            )

            _ensure_v4_pipeline_schema(cur)
            cm_cols_pub = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
            cur_exists_val = 1 if remaining_curated_ids else 0
            if "photos_curated_exists" in cm_cols_pub:
                cur.execute(
                    """
                    INSERT INTO curated_moments (moment_name, memory_stage, shutterfly_url, youtube_url, photos_curated_exists, pipeline_version)
                    VALUES (?, ?, ?, ?, ?, 'v4')
                    ON CONFLICT(moment_name) DO UPDATE SET
                        memory_stage = excluded.memory_stage,
                        photos_curated_exists = excluded.photos_curated_exists,
                        pipeline_version = 'v4',
                        shutterfly_url = COALESCE(excluded.shutterfly_url, curated_moments.shutterfly_url),
                        youtube_url = COALESCE(excluded.youtube_url, curated_moments.youtube_url)
                    """,
                    (m_name, new_stage, sf_url_val, yt_url_val, cur_exists_val),
                )
            else:
                cur.execute(
                    """
                    INSERT INTO curated_moments (moment_name, memory_stage, shutterfly_url, youtube_url, pipeline_version)
                    VALUES (?, ?, ?, ?, 'v4')
                    ON CONFLICT(moment_name) DO UPDATE SET
                        memory_stage = excluded.memory_stage,
                        pipeline_version = 'v4',
                        shutterfly_url = COALESCE(excluded.shutterfly_url, curated_moments.shutterfly_url),
                        youtube_url = COALESCE(excluded.youtube_url, curated_moments.youtube_url)
                    """,
                    (m_name, new_stage, sf_url_val, yt_url_val),
                )

            if sf_url_val:
                cur.execute(
                    """
                    UPDATE publications SET published_url = ?
                    WHERE moment_name = ? AND LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                    """,
                    (sf_url_val, m_name),
                )
            if yt_url_val:
                cur.execute(
                    """
                    UPDATE publications SET published_url = ?
                    WHERE moment_name = ? AND LOWER(COALESCE(platform, '')) LIKE '%youtube%'
                    """,
                    (yt_url_val, m_name),
                )

            m._commit_with_retry(conn)
            pub_rec_sync = (
                m._sync_publishing_recommendation_for_moment(cur, m_name)
                if remaining_curated_ids
                else {
                    "synced": True,
                    "pub_rec_dir": str(m.PUBLISHING_RECOMMENDATION_DIR / m_name),
                    "pub_rec_dir_exists": m._safe_is_dir(m.PUBLISHING_RECOMMENDATION_DIR / m_name),
                }
            )
            m._finish_photos_upload_progress(ok=True, message=f"Published '{m_name}' ({len(pub_rows)} recorded).")
            return {
                "ok": True,
                "moment_name": m_name,
                "inserted_count": len(pub_rows),
                "skipped_count": skipped_count,
                "skip_publishing_moved": skip_moved_cnt,
                "skip_publishing_error": skip_err,
                "photos_count": photos_cnt,
                "videos_count": videos_cnt,
                "total_published": total_pub_after,
                "curated_total": curated_total,
                "new_stage": new_stage,
                "shutterfly_url": sf_url_val or "",
                "youtube_url": yt_url_val or "",
                "pub_rec_sync": pub_rec_sync,
                "published_folder_move": published_folder_move,
                "v4_publish_info": v4_publish_info,
            }
    except Exception as e:
        m._finish_photos_upload_progress(ok=False, message=str(e))
        return {"ok": False, "error": str(e)}


_CURATE_M200_APPLESCRIPT = r'''
on run argv
    set topFolderName to item 1 of argv
    set targetAlbumName to item 2 of argv
    set srcMomentName to item 3 of argv
    set deleteTbc to (item 4 of argv) is "1"
    set extraMomentCount to (item 5 of argv) as integer
    set extraMomentNames to {}
    if extraMomentCount > 0 then
        set extraMomentNames to items 6 thru (5 + extraMomentCount) of argv
    end if
    set extraAssetCount to (item (6 + extraMomentCount) of argv) as integer
    set extraAssetIds to {}
    if extraAssetCount > 0 then
        set extraAssetIds to items (7 + extraMomentCount) thru (6 + extraMomentCount + extraAssetCount) of argv
    end if
    set curatedStartIdx to 7 + extraMomentCount + extraAssetCount
    set assetIds to {}
    if (count of argv) >= curatedStartIdx then
        set assetIds to items curatedStartIdx thru (count of argv) of argv
    end if

    tell application "Photos"
        if not (exists folder topFolderName) then
            make new folder named topFolderName
        end if
        set topFolder to folder topFolderName

        if not (exists folder "Curated" of topFolder) then
            make new folder named "Curated" at topFolder
        end if
        set curatedFolder to folder "Curated" of topFolder

        set targetAction to "created"
        if exists album targetAlbumName of curatedFolder then
            set curatedAlbum to album targetAlbumName of curatedFolder
            set targetAction to "existing"
        else
            make new album named targetAlbumName at curatedFolder
            set curatedAlbum to album targetAlbumName of curatedFolder
        end if

        set curatedExistingIds to {}
        try
            repeat with exItem in (every media item of curatedAlbum)
                copy (id of exItem) to end of curatedExistingIds
            end repeat
        end try

        set addCurated to {}
        repeat with anId in assetIds
            set matchedItem to missing value
            try
                set matchedItem to media item id (anId & "/L0/001")
            on error
                try
                    set foundItems to (media items whose id contains anId)
                    if (count of foundItems) > 0 then
                        set matchedItem to item 1 of foundItems
                    end if
                end try
            end try
            if matchedItem is not missing value then
                set mIdStr to (id of matchedItem) as string
                set inCurated to false
                repeat with exId in curatedExistingIds
                    if (exId as string) is mIdStr then
                        set inCurated to true
                        exit repeat
                    end if
                end repeat
                if not inCurated then
                    copy matchedItem to end of addCurated
                    copy mIdStr to end of curatedExistingIds
                end if
            end if
        end repeat

        set addedCurated to (count of addCurated)
        if addedCurated > 0 then
            add addCurated to curatedAlbum
        end if

        -- Only touch Moments/<target> if extra Moments were consolidated into the kept original name
        if (count of extraAssetIds) > 0 then
            if not (exists folder "Moments" of topFolder) then
                make new folder named "Moments" at topFolder
            end if
            set momentsFolder to folder "Moments" of topFolder
            if exists album targetAlbumName of momentsFolder then
                set momentsAlbum to album targetAlbumName of momentsFolder
            else
                make new album named targetAlbumName at momentsFolder
                set momentsAlbum to album targetAlbumName of momentsFolder
            end if
            set momentsExistingIds to {}
            try
                repeat with exItem in (every media item of momentsAlbum)
                    copy (id of exItem) to end of momentsExistingIds
                end repeat
            end try
            set addMoments to {}
            repeat with exAid in extraAssetIds
                set matchedExtra to missing value
                try
                    set matchedExtra to media item id (exAid & "/L0/001")
                on error
                    try
                        set foundEx to (media items whose id contains exAid)
                        if (count of foundEx) > 0 then
                            set matchedExtra to item 1 of foundEx
                        end if
                    end try
                end try
                if matchedExtra is not missing value then
                    set exIdStr to (id of matchedExtra) as string
                    set alreadyInMoments to false
                    repeat with mExId in momentsExistingIds
                        if (mExId as string) is exIdStr then
                            set alreadyInMoments to true
                            exit repeat
                        end if
                    end repeat
                    if not alreadyInMoments then
                        copy matchedExtra to end of addMoments
                        copy exIdStr to end of momentsExistingIds
                    end if
                end if
            end repeat
            if (count of addMoments) > 0 then
                add addMoments to momentsAlbum
            end if
        end if

        set deletedCount to 0
        if deleteTbc and (exists folder "ToBeCurated" of topFolder) then
            set tbcFolder to folder "ToBeCurated" of topFolder
            if srcMomentName is not "" and (exists album srcMomentName of tbcFolder) then
                try
                    delete album id (id of album srcMomentName of tbcFolder)
                    set deletedCount to deletedCount + 1
                end try
            end if
        end if

        if (count of extraMomentNames) > 0 then
            repeat with extraName in extraMomentNames
                set exNameStr to extraName as string
                if exNameStr is not "" and exNameStr is not targetAlbumName then
                    repeat with fName in {"Moments", "Curated", "ToBeCurated", "Generic Moments"}
                        if exists folder (fName as string) of topFolder then
                            set subF to folder (fName as string) of topFolder
                            if exists album exNameStr of subF then
                                set oldAlb to album exNameStr of subF
                                if (id of oldAlb) is not (id of curatedAlbum) then
                                    try
                                        delete album id (id of oldAlb)
                                        set deletedCount to deletedCount + 1
                                    end try
                                end if
                            end if
                        end if
                    end repeat
                end if
            end repeat
        end if

        return targetAction & "|" & (addedCurated as string) & "|" & (deletedCount as string)
    end tell
end run
'''


_MERGE_DISJOINT_APPLESCRIPT = r'''
on run argv
    set topFolderName to item 1 of argv
    set targetParentName to item 2 of argv
    set targetAlbumName to item 3 of argv
    set deleteSource to (item 4 of argv) is "1"
    set srcCount to (item 5 of argv) as integer
    set srcAlbumNames to {}
    if srcCount > 0 then
        set srcAlbumNames to items 6 thru (5 + srcCount) of argv
    end if
    set assetIds to {}
    if (count of argv) > (5 + srcCount) then
        set assetIds to items (6 + srcCount) thru (count of argv) of argv
    end if

    tell application "Photos"
        if not (exists folder topFolderName) then
            make new folder named topFolderName
        end if
        set topFolder to folder topFolderName

        if targetParentName is not "" and targetParentName is not topFolderName then
            if not (exists folder targetParentName of topFolder) then
                make new folder named targetParentName at topFolder
            end if
            set targetParent to folder targetParentName of topFolder
        else
            set targetParent to topFolder
        end if

        set targetAction to "created"
        if exists album targetAlbumName of targetParent then
            set targetAlbum to album targetAlbumName of targetParent
            set targetAction to "existing"
        else
            make new album named targetAlbumName at targetParent
            set targetAlbum to album targetAlbumName of targetParent
        end if

        set existingIds to {}
        try
            repeat with exItem in (every media item of targetAlbum)
                copy (id of exItem) to end of existingIds
            end repeat
        end try

        set itemsToAdd to {}
        set candidateItems to {}
        set sourceFolders to {}
        set folderNamesToCheck to {"Moments", "Curated", "ToBeCurated", "Generic Moments"}
        repeat with fName in folderNamesToCheck
            if exists folder (fName as string) of topFolder then
                copy (folder (fName as string) of topFolder) to end of sourceFolders
            end if
        end repeat

        if (count of assetIds) is 0 then
            repeat with sName in srcAlbumNames
                set srcAlbStr to sName as string
                repeat with subF in sourceFolders
                    if exists album srcAlbStr of subF then
                        set srcAlb to album srcAlbStr of subF
                        try
                            repeat with mIt in (every media item of srcAlb)
                                copy mIt to end of candidateItems
                            end repeat
                        end try
                    end if
                end repeat
            end repeat
        else
            repeat with anId in assetIds
                try
                    set mItem to media item id (anId & "/L0/001")
                    copy mItem to end of candidateItems
                on error
                    try
                        set foundItems to (media items whose id contains anId)
                        if (count of foundItems) > 0 then
                            copy (item 1 of foundItems) to end of candidateItems
                        end if
                    end try
                end try
            end repeat
        end if

        repeat with cand in candidateItems
            set candId to (id of cand) as string
            set alreadyInTarget to false
            repeat with exId in existingIds
                if (exId as string) is candId then
                    set alreadyInTarget to true
                    exit repeat
                end if
            end repeat
            if not alreadyInTarget then
                copy cand to end of itemsToAdd
                copy candId to end of existingIds
            end if
        end repeat

        set addedCount to (count of itemsToAdd)
        if addedCount > 0 then
            add itemsToAdd to targetAlbum
        end if

        set deletedCount to 0
        if deleteSource then
            repeat with sName in srcAlbumNames
                set srcAlbStr to sName as string
                repeat with subF in sourceFolders
                    if exists album srcAlbStr of subF then
                        set srcAlb to album srcAlbStr of subF
                        if (id of srcAlb) is not (id of targetAlbum) then
                            try
                                delete album id (id of srcAlb)
                                set deletedCount to deletedCount + 1
                            end try
                        end if
                    end if
                end repeat
            end repeat
        end if

        return targetAction & "|" & (addedCount as string) & "|" & (deletedCount as string)
    end tell
end run
'''


