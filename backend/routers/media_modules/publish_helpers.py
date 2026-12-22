"""Publishing Queue, Legacy Shutterfly Conflict, and LaCie Recommendation Helpers (extracted from media.py)."""

import os
import re
import shutil
import sqlite3
import subprocess
from pathlib import Path
from typing import Optional

from pydantic import BaseModel

from backend.routers.media_modules.media_core import (
    CURATED_LACIE_DIR,
    PUBLISHING_RECOMMENDATION_DIR,
    VIDEO_EXTENSIONS,
    _get_published_lacie_dir,
    _safe_is_dir,
    _safe_path_exists,
)


def _upsert_organizer_album_in_db(*args, **kwargs):
    from backend.routers.media_modules.photos_library import _upsert_organizer_album_in_db as _fn

    return _fn(*args, **kwargs)


def _ensure_moment_tag_tables(*args, **kwargs):
    from backend.routers.media_modules.moment_tags import _ensure_moment_tag_tables as _fn

    return _fn(*args, **kwargs)


class PublishMomentRequest(BaseModel):
    moment_name: str
    asset_ids: list[str]
    skip_publishing_asset_ids: list[str] = []
    shutterfly_url: Optional[str] = None
    youtube_url: Optional[str] = None
    account: Optional[str] = "nickolay.cohen@gmail.com"
    custom_platform: Optional[str] = None


class ArchiveLegacyShutterflyRequest(BaseModel):
    moment_name: str


class RemoveMomentAssetsRequest(BaseModel):
    moment_name: str
    remove_asset_ids: list[str]


def _normalize_url_for_compare(url: Optional[str]) -> str:
    return (url or "").strip().rstrip("/").lower()


def _detect_legacy_shutterfly_conflict(cur: sqlite3.Cursor, moment_name: str) -> dict:
    """Detect if `moment_name` has a prior/All-Media Shutterfly link that must be renamed to `<moment_name> [All-Media]` before publishing."""
    m_name = (moment_name or "").strip()
    renamed_album = f"{m_name} [All-Media]" if m_name else "[All-Media]"
    base_res = {
        "conflict": False,
        "legacy_shutterfly_url": "",
        "renamed_album_name": renamed_album,
        "new_album_name": m_name,
        "archived_shutterfly_url": "",
        "legacy_published_count": 0,
    }
    if not m_name or m_name.lower().endswith("[all-media]"):
        return base_res

    cm_stage = ""
    cm_sf_url = ""
    cm_manual = False
    cm_pipeline_version = ""
    try:
        cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
        mc_expr = "COALESCE(manually_curated, 0)" if "manually_curated" in cm_cols else "0"
        sf_expr = "COALESCE(shutterfly_url, '')" if "shutterfly_url" in cm_cols else "''"
        pv_expr = "COALESCE(pipeline_version, '')" if "pipeline_version" in cm_cols else "''"
        r_cm = cur.execute(
            f"""
            SELECT COALESCE(memory_stage, ''), {sf_expr}, {mc_expr}, {pv_expr}
            FROM curated_moments
            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
            LIMIT 1
            """,
            (m_name,),
        ).fetchone()
        if r_cm:
            cm_stage = str(r_cm[0] or "").strip().upper()
            cm_sf_url = str(r_cm[1] or "").strip()
            cm_manual = bool(r_cm[2])
            cm_pipeline_version = str(r_cm[3] or "").strip()

        r_arch = cur.execute(
            f"""
            SELECT {sf_expr}
            FROM curated_moments
            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
            LIMIT 1
            """,
            (renamed_album,),
        ).fetchone()
        if r_arch and r_arch[0]:
            base_res["archived_shutterfly_url"] = str(r_arch[0]).strip()
    except sqlite3.OperationalError:
        pass

    pub_sf_url = ""
    total_pub_cnt = 0
    unmapped_pub_cnt = 0
    try:
        pub_cols = {r[1] for r in cur.execute("PRAGMA table_info(publications)").fetchall()}
        has_pub_url = "published_url" in pub_cols
        has_oam = bool(
            cur.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='organizer_asset_map'"
            ).fetchone()
        )
        if has_pub_url:
            r_psf = cur.execute(
                """
                SELECT MAX(TRIM(published_url))
                FROM publications
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                  AND TRIM(COALESCE(published_url, '')) != ''
                  AND (
                      LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                      OR COALESCE(platform, '') = ''
                  )
                """,
                (m_name,),
            ).fetchone()
            if r_psf and r_psf[0]:
                pub_sf_url = str(r_psf[0]).strip()

            if not base_res["archived_shutterfly_url"]:
                r_arch_pub = cur.execute(
                    """
                    SELECT MAX(TRIM(published_url))
                    FROM publications
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                      AND TRIM(COALESCE(published_url, '')) != ''
                      AND LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                    """,
                    (renamed_album,),
                ).fetchone()
                if r_arch_pub and r_arch_pub[0]:
                    base_res["archived_shutterfly_url"] = str(r_arch_pub[0]).strip()

        if has_oam:
            r_cnts = cur.execute(
                """
                SELECT
                    COUNT(DISTINCT p.asset_uuid),
                    COUNT(DISTINCT CASE WHEN oam.organizer_asset_uuid IS NULL THEN p.asset_uuid END)
                FROM publications p
                LEFT JOIN organizer_asset_map oam ON oam.source_asset_id = p.asset_uuid
                WHERE TRIM(LOWER(p.moment_name)) = TRIM(LOWER(?))
                """,
                (m_name,),
            ).fetchone()
            if r_cnts:
                total_pub_cnt = int(r_cnts[0] or 0)
                unmapped_pub_cnt = int(r_cnts[1] or 0)
        else:
            r_cnt = cur.execute(
                "SELECT COUNT(DISTINCT asset_uuid) FROM publications WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
                (m_name,),
            ).fetchone()
            total_pub_cnt = int(r_cnt[0] or 0) if r_cnt else 0
    except sqlite3.OperationalError:
        pass

    has_org_published_album = False
    try:
        has_org_published_album = bool(
            cur.execute(
                """
                SELECT 1
                FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                  AND LOWER(COALESCE(parent_folder_name, '')) = 'published'
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                LIMIT 1
                """,
                (m_name,),
            ).fetchone()
        )
    except sqlite3.OperationalError:
        pass

    has_org_featured_album = False
    try:
        has_org_featured_album = bool(
            cur.execute(
                """
                SELECT 1
                FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                  AND (
                      LOWER(COALESCE(parent_folder_name, '')) = 'featured'
                      OR LOWER(COALESCE(parent_folder_name, '')) LIKE 'featured/%'
                  )
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                LIMIT 1
                """,
                (m_name,),
            ).fetchone()
        )
    except sqlite3.OperationalError:
        pass

    existing_sf_url = cm_sf_url or pub_sf_url
    if not existing_sf_url:
        return base_res

    if cm_pipeline_version.lower() == "v4" or has_org_featured_album:
        return base_res

    is_conflict = (
        cm_stage in ("", "M100", "M200", "M300", "M400")
        or unmapped_pub_cnt > 0
        or (not has_org_published_album and not (cm_manual and cm_stage in ("M450", "M500")))
    )
    if is_conflict:
        base_res["conflict"] = True
        base_res["legacy_shutterfly_url"] = existing_sf_url
        base_res["legacy_published_count"] = total_pub_cnt
    return base_res


class CuratePublishBatchRequest(BaseModel):
    moment_name: str
    selected_asset_ids: list[str] = []
    skip_publishing_asset_ids: list[str] = []


class OpenCuratedFolderRequest(BaseModel):
    moment_name: str
    folder_kind: Optional[str] = "pub_rec"  # "pub_rec" | "curated" | "published"


class SyncPublishingRecRequest(BaseModel):
    moment_name: Optional[str] = None


def _is_asset_featured_category(cur: sqlite3.Cursor, moment_name: str) -> bool:
    """Return True when moment_name is an organizer Featured/[Category] album matching a category='featured' tag."""
    m_clean = (moment_name or "").strip()
    if not m_clean:
        return False
    try:
        has_feat_alb = cur.execute(
            """
            SELECT 1
            FROM media_organizer_albums
            WHERE is_folder = 0
              AND COALESCE(library_scope, 'all_media') = 'organizer'
              AND (parent_folder_name = 'Featured' OR parent_folder_name LIKE 'Featured/%')
              AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
            LIMIT 1
            """,
            (m_clean,),
        ).fetchone()
        if not has_feat_alb:
            return False
        has_feat_tag = cur.execute(
            """
            SELECT 1
            FROM moment_tags
            WHERE LOWER(COALESCE(category, '')) = 'featured'
              AND TRIM(LOWER(tag_value)) = TRIM(LOWER(?))
            LIMIT 1
            """,
            (m_clean,),
        ).fetchone()
        return bool(has_feat_tag)
    except sqlite3.OperationalError:
        return False


def _get_curated_asset_rows_for_moment(cur: sqlite3.Cursor, moment_name: str):
    """Return curated assets (asset_id, original_filename, score_normalized, is_published) for a Moment."""
    cur.execute(
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE LOWER(moa.album_name) IN ('ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
        """
    )
    excluded_aids = {r[0] for r in cur.fetchall()}

    # Check whether this Moment has an explicit 'organizer'-scoped Curated/Published album in Media Organizer.photoslibrary
    org_cur_aids_only: set[str] = set()
    has_org_cur_album = False
    try:
        for (o_aid,) in cur.execute(
            """
            SELECT moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE moa.is_folder = 0
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND (
                  LOWER(COALESCE(moa.parent_folder_name, '')) IN ('curated', 'published', 'featured')
                  OR moa.parent_folder_name LIKE 'Featured/%'
              )
              AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
            """,
            (moment_name,),
        ).fetchall():
            has_org_cur_album = True
            if o_aid and o_aid not in excluded_aids:
                org_cur_aids_only.add(o_aid)
    except sqlite3.OperationalError:
        pass

    cur.execute(
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE moa.is_folder = 0
          AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
          AND (
              moa.full_path LIKE 'Media Organizer on LaCie/Curated/%'
              OR moa.full_path LIKE 'Media Organizer on LaCie/Published/%'
              OR LOWER(COALESCE(moa.parent_folder_name, '')) IN ('curated', 'published', 'featured')
              OR moa.parent_folder_name LIKE 'Featured/%'
          )
        """,
        (moment_name,),
    )
    all_curated_album_aids = {r[0] for r in cur.fetchall()}

    cm_stage_chk = ""
    cm_manual_chk = False
    try:
        cm_cols_chk = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
        mc_expr = "COALESCE(manually_curated, 0)" if "manually_curated" in cm_cols_chk else "0"
        r_cm = cur.execute(
            f"SELECT COALESCE(memory_stage, ''), {mc_expr} FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
            (moment_name,),
        ).fetchone()
        if r_cm:
            cm_stage_chk = str(r_cm[0] or "").strip().upper()
            cm_manual_chk = bool(r_cm[1])
    except sqlite3.OperationalError:
        pass

    is_unpublished_pipeline_stage = cm_manual_chk and cm_stage_chk in ("M100", "M200", "M300", "M400")
    if is_unpublished_pipeline_stage:
        moment_pub_aids: set[str] = set()
        all_pub_aids: set[str] = set()
    else:
        cur.execute("SELECT DISTINCT asset_uuid FROM publications WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))", (moment_name,))
        moment_pub_aids = {r[0] for r in cur.fetchall()}
        cur.execute(
            """
            SELECT DISTINCT p.asset_uuid
            FROM publications p
            LEFT JOIN curated_moments cm
              ON TRIM(LOWER(cm.moment_name)) = TRIM(LOWER(p.moment_name))
            WHERE LOWER(COALESCE(cm.memory_stage, '')) != 'deleted'
            """
        )
        all_pub_aids = set() if cm_manual_chk else {r[0] for r in cur.fetchall()}

    cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0")
    min_row = cur.fetchone()
    hist_min_raw = float(min_row[0]) if min_row and min_row[0] else 0.5315

    # Match curated assets: when curated in Media Organizer.photoslibrary, use strictly its organizer Curated/Published keepers
    by_aid: dict[str, tuple[str, str, float]] = {}
    if has_org_cur_album:
        if org_cur_aids_only:
            ph_oc = ",".join("?" for _ in org_cur_aids_only)
            for aid, fn, sc in cur.execute(
                f"""
                SELECT a.asset_id,
                       COALESCE(v.original_filename, a.original_filename, ''),
                       COALESCE(v.score_normalized, 0.0)
                FROM assets a
                LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                WHERE a.asset_id IN ({ph_oc})
                """,
                list(org_cur_aids_only),
            ).fetchall():
                if aid and aid not in excluded_aids:
                    by_aid[aid] = (aid, fn or "", float(sc or 0.0))
    else:
        cur.execute(
            """
            SELECT v.asset_id, COALESCE(v.original_filename, a.original_filename, ''), v.score_normalized
            FROM ranked_assets_view v
            JOIN month_batches mb ON v.month = mb.month
            LEFT JOIN assets a ON a.asset_id = v.asset_id
            WHERE mb.status_code >= '600'
              AND TRIM(LOWER(COALESCE(v.MomentsAlbumName, ''))) = TRIM(LOWER(?))
              AND v.score_normalized > ?
            """,
            (moment_name, hist_min_raw),
        )
        for aid, fn, sc in cur.fetchall():
            if aid in excluded_aids or aid not in all_curated_album_aids:
                continue
            by_aid[aid] = (aid, fn or "", float(sc or 0.0))

        # Directly include manually curated assets placed in Curated/<moment> (Media Organizer library or assets.curated_album)
        try:
            for aid, fn, sc in cur.execute(
                """
                SELECT DISTINCT a.asset_id,
                       COALESCE(v.original_filename, a.original_filename, ''),
                       COALESCE(v.score_normalized, 0.0)
                FROM assets a
                LEFT JOIN ranked_assets_view v ON v.asset_id = a.asset_id
                WHERE TRIM(LOWER(COALESCE(a.curated_album, ''))) = TRIM(LOWER(?))
                   OR a.asset_id IN (
                       SELECT moaa.asset_id
                       FROM media_organizer_album_assets moaa
                       JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                       WHERE moa.is_folder = 0
                         AND (
                             LOWER(COALESCE(moa.parent_folder_name, '')) IN ('curated', 'published', 'featured')
                             OR moa.parent_folder_name LIKE 'Featured/%'
                         )
                         AND TRIM(LOWER(moa.album_name)) = TRIM(LOWER(?))
                   )
                """,
                (moment_name, moment_name),
            ).fetchall():
                if not aid or aid in excluded_aids or aid in by_aid:
                    continue
                by_aid[aid] = (aid, fn or "", float(sc or 0.0))
        except sqlite3.OperationalError:
            pass

        # Also include rows recorded directly in moment_exports if missing above
        try:
            me_cols = {r[1] for r in cur.execute("PRAGMA table_info(moment_exports)").fetchall()}
            stage_clause = "AND COALESCE(me.curation_stage, 'curated') IN ('curated', 'published')" if "curation_stage" in me_cols else ""
            cur.execute(
                f"""
                SELECT me.asset_id, COALESCE(v.original_filename, a.original_filename, ''), COALESCE(v.score_normalized, 0.0)
                FROM moment_exports me
                LEFT JOIN ranked_assets_view v ON me.asset_id = v.asset_id
                LEFT JOIN assets a ON me.asset_id = a.asset_id
                WHERE TRIM(LOWER(me.album_name)) = TRIM(LOWER(?)) {stage_clause}
                """,
                (moment_name,),
            )
            for aid, fn, sc in cur.fetchall():
                if aid in excluded_aids or aid in by_aid:
                    continue
                by_aid[aid] = (aid, fn or "", float(sc or 0.0))
        except sqlite3.OperationalError:
            pass

    rows = []
    for aid, fn, sc in by_aid.values():
        is_pub = (aid in moment_pub_aids) or (aid in all_pub_aids)
        rows.append((aid, fn, sc, is_pub))

    rows.sort(key=lambda x: (-x[2], os.path.splitext(x[1])[0].lower(), x[0]))
    return rows, moment_pub_aids


def _sync_publishing_recommendation_for_moment(
    cur: sqlite3.Cursor,
    moment_name: str,
    selected_asset_ids: Optional[list[str]] = None,
) -> dict:
    """Sync /Volumes/LaCie/Media Organizer/Publishing Recommendation/<moment> from Curated/<moment> matching CLI logic."""
    src_dir = CURATED_LACIE_DIR / moment_name
    pub_src_dir = _get_published_lacie_dir() / moment_name
    dest_dir = PUBLISHING_RECOMMENDATION_DIR / moment_name

    if not _safe_path_exists(PUBLISHING_RECOMMENDATION_DIR.parent):
        return {
            "synced": False,
            "reason": "LaCie volume unavailable",
            "pub_rec_dir": str(dest_dir),
            "pub_rec_dir_exists": _safe_is_dir(dest_dir),
            "copied": 0,
            "removed": 0,
            "expected_files": [],
        }

    rows, _ = _get_curated_asset_rows_for_moment(cur, moment_name)
    unpublished_rows = [(aid, fn, sc) for aid, fn, sc, is_pub in rows if not is_pub]
    if selected_asset_ids is not None:
        sel_set = {s.strip() for s in selected_asset_ids if s and s.strip()}
        top_batch = [(aid, fn, sc) for aid, fn, sc in unpublished_rows if aid in sel_set]
    else:
        top_batch = unpublished_rows[:9]

    is_org_curated = False
    try:
        is_org_curated = bool(
            cur.execute(
                """
                SELECT 1 FROM media_organizer_albums
                WHERE is_folder = 0
                  AND COALESCE(library_scope, 'all_media') = 'organizer'
                  AND LOWER(COALESCE(parent_folder_name, '')) IN ('curated', 'published', 'featured')
                  AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                LIMIT 1
                """,
                (moment_name,),
            ).fetchone()
        )
    except sqlite3.OperationalError:
        pass

    min_rows_req = 1 if is_org_curated else 2
    if not top_batch or len(rows) < min_rows_req:
        removed_folder = False
        if dest_dir.exists() and dest_dir.is_dir():
            try:
                shutil.rmtree(dest_dir)
                removed_folder = True
            except Exception:
                pass
        return {
            "synced": True,
            "removed_folder": removed_folder,
            "pub_rec_dir": str(dest_dir),
            "pub_rec_dir_exists": dest_dir.exists(),
            "copied": 0,
            "removed": 0,
            "expected_files": [],
        }

    feat_src_dir = _get_published_lacie_dir().parent / "Featured" / moment_name
    cand_src_dirs: list[Path] = [feat_src_dir, src_dir, pub_src_dir]
    batch_aids = [aid for aid, _fn, _sc in top_batch if aid]
    if batch_aids:
        ph = ",".join("?" for _ in batch_aids)
        try:
            src_mom_rows = cur.execute(
                f"""
                SELECT DISTINCT TRIM(COALESCE(curated_album, '')), TRIM(COALESCE(MomentsAlbumName, ''))
                FROM assets
                WHERE asset_id IN ({ph})
                """,
                batch_aids,
            ).fetchall()
            for ca, ma in src_mom_rows:
                for src_m in (ca, ma):
                    if src_m and src_m.lower() != moment_name.strip().lower():
                        cand_src_dirs.extend([
                            CURATED_LACIE_DIR / src_m,
                            _get_published_lacie_dir() / src_m,
                            PUBLISHING_RECOMMENDATION_DIR / src_m,
                        ])
        except sqlite3.OperationalError:
            pass

    base_to_files: dict[str, list[str]] = {}
    file_to_src_path: dict[str, Path] = {}
    for cand_src in cand_src_dirs:
        if _safe_is_dir(cand_src):
            try:
                for entry in os.listdir(cand_src):
                    if not entry.startswith(".") and (cand_src / entry).is_file():
                        b = os.path.splitext(entry)[0].lower()
                        if entry not in file_to_src_path:
                            file_to_src_path[entry] = cand_src / entry
                            base_to_files.setdefault(b, []).append(entry)
            except Exception:
                pass

    proposed_files: list[str] = []
    missing_items: list[tuple[str, str]] = []
    for aid, fn, _sc in top_batch:
        matched_entries: list[str] = []
        if fn:
            b = os.path.splitext(fn)[0].lower()
            matched_entries = base_to_files.get(b, [])
        if matched_entries:
            proposed_files.extend(matched_entries)
        elif aid:
            missing_items.append((aid, fn or ""))

    if missing_items:
        from backend.routers.media_modules.photos_library import _resolve_source_originals_map

        orig_map = _resolve_source_originals_map(cur, [aid for aid, _ in missing_items])
        for aid, fn in missing_items:
            resolved = orig_map.get(aid)
            if not resolved:
                continue
            orig_path, orig_fn = resolved
            dst_name = orig_fn or fn or orig_path.name
            if dst_name:
                if dst_name not in file_to_src_path:
                    file_to_src_path[dst_name] = orig_path
                    base_to_files.setdefault(os.path.splitext(dst_name)[0].lower(), []).append(dst_name)
                proposed_files.append(dst_name)

    cur.execute(
        "SELECT filename FROM publications WHERE TRIM(moment_name) = TRIM(?)",
        (moment_name,),
    )
    published_files: list[str] = []
    for (p_fn,) in cur.fetchall():
        if p_fn:
            b = os.path.splitext(p_fn)[0].lower()
            published_files.extend(base_to_files.get(b, []))

    seen_files: set[str] = set()
    sync_files: list[str] = []
    for f in published_files + proposed_files:
        if f not in seen_files:
            seen_files.add(f)
            sync_files.append(f)

    if not sync_files:
        return {
            "synced": False,
            "reason": "Curated source files not exported on LaCie yet",
            "pub_rec_dir": str(dest_dir),
            "pub_rec_dir_exists": dest_dir.exists(),
            "copied": 0,
            "removed": 0,
            "expected_files": [],
        }

    PUBLISHING_RECOMMENDATION_DIR.mkdir(parents=True, exist_ok=True)
    dest_dir.mkdir(parents=True, exist_ok=True)

    removed_cnt = 0
    try:
        for f in os.listdir(dest_dir):
            if f.startswith("."):
                continue
            fp = dest_dir / f
            if fp.is_file() and f not in seen_files:
                fp.unlink()
                removed_cnt += 1
    except Exception:
        pass

    copied_cnt = 0
    for f in sync_files:
        src_f = file_to_src_path.get(f, src_dir / f)
        dst_f = dest_dir / f
        if src_f.exists() and not dst_f.exists():
            shutil.copy2(src_f, dst_f)
            copied_cnt += 1

    return {
        "synced": True,
        "pub_rec_dir": str(dest_dir),
        "pub_rec_dir_exists": dest_dir.exists(),
        "copied": copied_cnt,
        "removed": removed_cnt,
        "expected_files": sync_files,
        "proposed_count": len(proposed_files),
        "published_count": len(published_files),
    }


def _enrich_publish_queue_assets(
    cur: sqlite3.Cursor,
    m_name: str,
    unpublished_rows: list[tuple[str, str, float]],
    local_by_base: dict[str, list[str]],
) -> list[dict]:
    """Attach optional preview metadata & individual DB tags onto unpublished queue items."""
    meta_by_id: dict[str, dict] = {}
    tags_by_id: dict[str, list[dict]] = {}
    if unpublished_rows:
        aids = [aid for aid, _, _ in unpublished_rows]
        ph = ",".join("?" for _ in aids)
        try:
            cur.execute(
                f"""
                SELECT
                    a.asset_id,
                    COALESCE(a.date_created_utc, ''),
                    ROUND(COALESCE(za.ZDURATION, ze.ZDURATION, 0.0), 2),
                    COALESCE(aaa.ZORIGINALWIDTH, za.ZWIDTH, 0),
                    COALESCE(aaa.ZORIGINALHEIGHT, za.ZHEIGHT, 0),
                    COALESCE(aaa.ZORIGINALFILESIZE, 0),
                    COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device, 'Library'),
                    COALESCE(do.owner_name, '')
                FROM assets a
                LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id
                LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
                LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
                LEFT JOIN device_owners do ON do.camera_model = COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), ze.ZCAMERAMODEL, a.carrier_device)
                WHERE a.asset_id IN ({ph})
                """,
                aids,
            )
            for r in cur.fetchall():
                meta_by_id[r[0]] = {
                    "date_created_utc": r[1] or "",
                    "duration": float(r[2] or 0.0),
                    "width": int(r[3] or 0),
                    "height": int(r[4] or 0),
                    "file_size_bytes": int(r[5] or 0),
                    "camera_model": r[6] or "Library",
                    "primary_owner": r[7] or "",
                }
        except sqlite3.OperationalError:
            try:
                cur.execute(f"SELECT asset_id, COALESCE(date_created_utc, '') FROM assets WHERE asset_id IN ({ph})", aids)
                for r in cur.fetchall():
                    meta_by_id[r[0]] = {"date_created_utc": r[1] or ""}
            except sqlite3.OperationalError:
                pass

        try:
            _ensure_moment_tag_tables(cur)
            cur.execute(
                f"""
                SELECT asset_id, category, tag_value, include_in_name
                FROM moment_tags
                WHERE asset_id IN ({ph})
                ORDER BY id ASC
                """,
                aids,
            )
            seen_t: set[tuple[str, str]] = set()
            for aid_t, cat_t, val_t, inc_t in cur.fetchall():
                if not aid_t or not val_t:
                    continue
                tk = (aid_t, val_t.strip().lower())
                if tk in seen_t:
                    continue
                seen_t.add(tk)
                tags_by_id.setdefault(aid_t, []).append(
                    {"category": cat_t, "tag_value": val_t, "include_in_name": bool(inc_t)}
                )
        except sqlite3.OperationalError:
            pass

    assets_out = []
    for aid, fn, sc in unpublished_rows:
        ext = os.path.splitext(fn or "")[1].lower()
        base = os.path.splitext(fn or "")[0].lower()
        m = meta_by_id.get(aid, {})
        assets_out.append(
            {
                "asset_id": aid,
                "filename": fn,
                "score": round(sc, 4),
                "media_type": "video" if ext in VIDEO_EXTENSIONS else "photo",
                "local_files": local_by_base.get(base, []),
                "date_created_utc": m.get("date_created_utc", ""),
                "file_size_bytes": m.get("file_size_bytes", 0),
                "duration": m.get("duration", 0.0),
                "width": m.get("width", 0),
                "height": m.get("height", 0),
                "camera_model": m.get("camera_model", "Library"),
                "primary_owner": m.get("primary_owner", ""),
                "asset_tags": tags_by_id.get(aid, []),
            }
        )
    return assets_out


def _move_assets_to_skip_publishing(skip_ids: list[str], cur: sqlite3.Cursor) -> tuple[int, Optional[str]]:
    """Record unselected publishing assets in SkipPublishing inside local DB without touching All-Media."""
    clean_skip: list[str] = []
    seen: set[str] = set()
    for raw_s in skip_ids or []:
        s = (raw_s or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean_skip.append(s)
    if not clean_skip:
        return 0, None

    try:
        _upsert_organizer_album_in_db(cur, "Moments", "SkipPublishing", clean_skip)
        return len(clean_skip), None
    except Exception as e:
        return 0, str(e)


