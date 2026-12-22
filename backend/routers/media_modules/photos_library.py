"""Dual Photos Library Bridge (All-Media Read-Only vs Media Organizer.photoslibrary) endpoints."""

import contextlib
import math
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()

from backend.routers.media_modules.media_core import (
    CreateMomentRequest,
    media_facade as _media_mod,
)


@router.get("/memories/folders")
def query_memories_folders(
    scope: str = "moments",
    q: str = "",
    sort: str = "name",
    limit: int = 300,
):
    """Query existing folders/albums under Moments from the local media_organizer.db copy (no Apple Photos DB query)."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"connected": False, "error": "Media database unavailable", "items": []}

    scope_clean = (scope or "moments").strip().lower()
    query_clean = (q or "").strip().lower()
    sort_clean = (sort or "name").strip().lower()
    safe_limit = max(1, min(int(limit or 300), 1000))

    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()

            has_table = cur.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_organizer_albums' LIMIT 1"
            ).fetchone()
            if not has_table:
                return {
                    "connected": True,
                    "source": "media_organizer.db (local copy)",
                    "synced_at_utc": None,
                    "scope": scope_clean,
                    "total": 0,
                    "scope_counts": {},
                    "items": [],
                }

            sync_row = cur.execute("SELECT MAX(synced_at_utc) FROM media_organizer_albums").fetchone()
            synced_at_utc = sync_row[0] if sync_row else None

            counts_row = cur.execute(
                """
                SELECT
                    SUM(CASE WHEN LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'memories', 'generic moments')
                              OR LOWER(full_path) LIKE 'media organizer on lacie/moments/%'
                              OR LOWER(full_path) LIKE 'media organizer on lacie/memories/%'
                              OR LOWER(full_path) LIKE 'media organizer on lacie/generic moments/%'
                        THEN 1 ELSE 0 END) AS moments_cnt,
                    SUM(CASE WHEN LOWER(COALESCE(parent_folder_name, '')) = 'curated' THEN 1 ELSE 0 END) AS curated_cnt,
                    SUM(CASE WHEN LOWER(COALESCE(parent_folder_name, '')) = 'published' THEN 1 ELSE 0 END) AS published_cnt,
                    SUM(CASE WHEN LOWER(COALESCE(parent_folder_name, '')) = 'tobecurated' THEN 1 ELSE 0 END) AS tbc_cnt,
                    SUM(CASE WHEN is_folder = 1 THEN 1 ELSE 0 END) AS folders_cnt,
                    COUNT(*) AS all_cnt
                FROM media_organizer_albums
                """
            ).fetchone()
            scope_counts = {
                "moments": int(counts_row[0] or 0) if counts_row else 0,
                "curated": int(counts_row[1] or 0) if counts_row else 0,
                "published": int(counts_row[2] or 0) if counts_row else 0,
                "to_be_curated": int(counts_row[3] or 0) if counts_row else 0,
                "folders": int(counts_row[4] or 0) if counts_row else 0,
                "all": int(counts_row[5] or 0) if counts_row else 0,
            }

            where_clauses = []
            params: list = []
            if scope_clean == "moments":
                where_clauses.append(
                    "("
                    "LOWER(COALESCE(moa.parent_folder_name, '')) IN ('moments', 'memories', 'generic moments') "
                    "OR LOWER(moa.full_path) LIKE 'media organizer on lacie/moments/%' "
                    "OR LOWER(moa.full_path) LIKE 'media organizer on lacie/memories/%' "
                    "OR LOWER(moa.full_path) LIKE 'media organizer on lacie/generic moments/%'"
                    ")"
                )
            elif scope_clean == "curated":
                where_clauses.append(
                    "(LOWER(COALESCE(moa.parent_folder_name, '')) = 'curated' "
                    "OR LOWER(moa.full_path) LIKE 'media organizer on lacie/curated/%')"
                )
            elif scope_clean == "published":
                where_clauses.append(
                    "(LOWER(COALESCE(moa.parent_folder_name, '')) = 'published' "
                    "OR LOWER(moa.full_path) LIKE 'media organizer on lacie/published/%')"
                )
            elif scope_clean == "to_be_curated":
                where_clauses.append(
                    "(LOWER(COALESCE(moa.parent_folder_name, '')) = 'tobecurated' "
                    "OR LOWER(moa.full_path) LIKE 'media organizer on lacie/tobecurated/%')"
                )
            elif scope_clean == "folders":
                where_clauses.append("moa.is_folder = 1")

            if query_clean:
                like_pat = f"%{query_clean}%"
                where_clauses.append(
                    "(LOWER(moa.album_name) LIKE ? OR LOWER(moa.full_path) LIKE ? OR LOWER(COALESCE(moa.parent_folder_name, '')) LIKE ?)"
                )
                params.extend([like_pat, like_pat, like_pat])

            where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""

            order_sql = "ORDER BY moa.is_folder DESC, LOWER(moa.album_name) ASC"
            if sort_clean == "assets":
                order_sql = "ORDER BY COALESCE(moa.asset_count, 0) DESC, LOWER(moa.album_name) ASC"
            elif sort_clean == "recent":
                order_sql = "ORDER BY moa.album_name DESC"

            count_sql = f"SELECT COUNT(*) FROM media_organizer_albums moa {where_sql}"
            total_matches = int(cur.execute(count_sql, params).fetchone()[0] or 0)

            sql = f"""
                SELECT
                    moa.album_pk,
                    moa.album_name,
                    moa.parent_folder_pk,
                    moa.parent_folder_name,
                    moa.full_path,
                    moa.is_folder,
                    moa.depth,
                    COALESCE(moa.asset_count, 0) AS asset_count,
                    moa.synced_at_utc,
                    cm.memory_stage,
                    COALESCE(cm.curated_count, 0) AS curated_count,
                    COALESCE(pub.pub_count, 0) AS published_count
                FROM media_organizer_albums moa
                LEFT JOIN curated_moments cm ON LOWER(cm.moment_name) = LOWER(moa.album_name)
                LEFT JOIN (
                    SELECT LOWER(moment_name) AS mname_lower, COUNT(DISTINCT asset_uuid) AS pub_count
                    FROM publications
                    GROUP BY LOWER(moment_name)
                ) pub ON pub.mname_lower = LOWER(moa.album_name)
                {where_sql}
                {order_sql}
                LIMIT ?
            """
            rows = cur.execute(sql, [*params, safe_limit]).fetchall()
            tag_status_by_lc, _ = _media_mod._load_moment_tagging_status_map(cur)
            items = []
            for r in rows:
                t_info = None if bool(r[5]) else tag_status_by_lc.get((r[1] or "").strip().lower())
                items.append(
                    {
                        "album_pk": int(r[0]),
                        "album_name": r[1],
                        "parent_folder_pk": int(r[2]) if r[2] is not None else None,
                        "parent_folder_name": r[3] or "",
                        "full_path": r[4],
                        "is_folder": bool(r[5]),
                        "depth": int(r[6]),
                        "asset_count": int(r[7] or 0),
                        "synced_at_utc": r[8] or "",
                        "memory_stage": r[9] or None,
                        "curated_count": int(r[10] or 0),
                        "published_count": int(r[11] or 0),
                        "is_tagged": bool(t_info),
                        "paradigm_confirmed": bool(t_info and t_info.get("paradigm_confirmed")),
                        "tag_summary": (t_info or {}).get("tag_summary", ""),
                    }
                )

            return {
                "connected": True,
                "source": "media_organizer.db (local copy)",
                "synced_at_utc": synced_at_utc,
                "scope": scope_clean,
                "total": total_matches,
                "returned": len(items),
                "scope_counts": scope_counts,
                "items": items,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"connected": False, "error": str(e), "items": []}


def _is_valid_photos_library(path: Path) -> bool:
    """Return True only when the .photoslibrary bundle has been initialized by Apple Photos (Photos.sqlite present)."""
    try:
        return path.is_dir() and (path / "database" / "Photos.sqlite").is_file()
    except OSError:
        return False


def _resolve_organizer_library_path() -> Path:
    """Return the active or target Media Organizer.photoslibrary path on the internal SSD."""
    for cand in _media_mod.ORGANIZER_PHOTOS_LIBRARY_CANDIDATES:
        if _is_valid_photos_library(cand):
            return cand
    return _media_mod.ORGANIZER_PHOTOS_LIBRARY_CANDIDATES[0]


def _ensure_organizer_library_tables(cur: sqlite3.Cursor) -> None:
    """Ensure dual-library asset mapping table and media_organizer_albums.library_scope column exist."""
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS organizer_asset_map (
            source_asset_id TEXT PRIMARY KEY,
            organizer_asset_uuid TEXT NOT NULL,
            original_filename TEXT,
            imported_at_utc TEXT NOT NULL
        )
        """
    )
    cur.execute(
        "CREATE INDEX IF NOT EXISTS idx_organizer_asset_map_uuid ON organizer_asset_map(organizer_asset_uuid)"
    )
    try:
        moa_cols = {r[1] for r in cur.execute("PRAGMA table_info(media_organizer_albums)").fetchall()}
        if moa_cols and "library_scope" not in moa_cols:
            cur.execute("ALTER TABLE media_organizer_albums ADD COLUMN library_scope TEXT DEFAULT 'all_media'")
    except sqlite3.OperationalError:
        pass


def _detect_active_photos_app_libraries() -> tuple[bool, list[str]]:
    """Inspect running Photos.app process open files to determine which .photoslibrary bundle is active."""
    try:
        pg = subprocess.run(["pgrep", "-x", "Photos"], capture_output=True, text=True, timeout=4)
        pids = [p.strip() for p in (pg.stdout or "").splitlines() if p.strip().isdigit()]
        if not pids:
            return False, []
        ls = subprocess.run(["lsof", "-Fn", "-p", ",".join(pids)], capture_output=True, text=True, timeout=6)
        libs: list[str] = []
        seen: set[str] = set()
        for line in (ls.stdout or "").splitlines():
            if not line.startswith("n/") or ".photoslibrary" not in line.lower():
                continue
            raw_p = line[1:]
            m = re.search(r"^(.*?\.photoslibrary)", raw_p, flags=re.IGNORECASE)
            if m:
                lib_p = m.group(1)
                if lib_p.lower() not in seen:
                    seen.add(lib_p.lower())
                    libs.append(lib_p)
        return True, libs
    except Exception:
        return False, []


def _get_photos_libraries_status(cur_opt: Optional[sqlite3.Cursor] = None) -> dict:
    """Return dual-library status (All-Media read-only source vs Media Organizer writable target)."""
    org_path = _resolve_organizer_library_path()
    src_online = _is_valid_photos_library(_media_mod.APPLE_PHOTOS_LIBRARY_PATH)
    org_exists = _is_valid_photos_library(org_path)

    photos_running, open_libs = _detect_active_photos_app_libraries()
    active_lib = open_libs[0] if open_libs else ""
    org_norm = str(org_path).rstrip("/").lower()
    src_norm = str(_media_mod.APPLE_PHOTOS_LIBRARY_PATH).rstrip("/").lower()
    org_active = any(str(p).rstrip("/").lower() == org_norm for p in open_libs)
    all_media_open = any(str(p).rstrip("/").lower() == src_norm for p in open_libs)

    mapped_cnt = 0
    org_alb_cnt = 0
    close_conn = None
    try:
        if cur_opt is None and _media_mod.MEDIA_DB_PATH and _media_mod.MEDIA_DB_PATH.exists():
            close_conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=10)
            cur_opt = close_conn.cursor()
        if cur_opt is not None:
            _ensure_organizer_library_tables(cur_opt)
            mapped_cnt = int(cur_opt.execute("SELECT COUNT(*) FROM organizer_asset_map").fetchone()[0] or 0)
            org_alb_cnt = int(
                cur_opt.execute(
                    "SELECT COUNT(*) FROM media_organizer_albums WHERE is_folder = 0 AND COALESCE(library_scope, 'all_media') = 'organizer'"
                ).fetchone()[0]
                or 0
            )
    except Exception:
        pass
    finally:
        if close_conn is not None:
            close_conn.close()

    unalbumed_cnt = 0
    unalbumed_bytes = 0
    if org_exists:
        org_db = org_path / "database" / "Photos.sqlite"
        if org_db.exists():
            try:
                c_org = sqlite3.connect(f"file:{org_db}?mode=ro", uri=True, timeout=5)
                try:
                    ja_cols = [r[1] for r in c_org.execute("PRAGMA table_info(Z_30ASSETS)").fetchall()]
                    asset_col = next((c for c in ja_cols if "ASSETS" in c and "FOK" not in c), "Z_3ASSETS")
                    alb_col = next((c for c in ja_cols if "ALBUMS" in c), "Z_30ALBUMS")
                    row_u = c_org.execute(
                        f"""
                        SELECT COUNT(*), COALESCE(SUM(aaa.ZORIGINALFILESIZE), 0)
                        FROM ZASSET z
                        LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
                        WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0
                          AND COALESCE(z.ZFAVORITE, 0) = 0
                          AND z.Z_PK NOT IN (
                              SELECT ja.{asset_col}
                              FROM Z_30ASSETS ja
                              JOIN ZGENERICALBUM a ON a.Z_PK = ja.{alb_col}
                              WHERE COALESCE(a.ZTRASHEDSTATE, 0) = 0
                                AND a.Z_ENT = 30
                                AND COALESCE(a.ZTITLE, '') != '🗑️ Prune Queue'
                          )
                        """
                    ).fetchone()
                    if row_u:
                        unalbumed_cnt = int(row_u[0] or 0)
                        unalbumed_bytes = int(row_u[1] or 0)
                finally:
                    c_org.close()
            except Exception:
                pass

    return {
        "ok": True,
        "source_library_path": str(_media_mod.APPLE_PHOTOS_LIBRARY_PATH),
        "source_online": src_online,
        "organizer_library_path": str(org_path),
        "organizer_exists": org_exists,
        "photos_running": photos_running,
        "active_photos_library": active_lib,
        "organizer_active_in_photos": org_active,
        "all_media_open_in_photos": all_media_open,
        "mapped_assets_count": mapped_cnt,
        "organizer_albums_count": org_alb_cnt,
        "unalbumed_non_fav_count": unalbumed_cnt,
        "unalbumed_non_fav_bytes": unalbumed_bytes,
    }


def _switch_active_photos_library(
    target_path: Path,
    forbidden_path: Path,
    forbidden_error: str,
) -> tuple[bool, Optional[str], Path]:
    """Switch Photos.app so `target_path` is open and `forbidden_path` is NOT open."""
    target_norm = str(target_path).rstrip("/").lower()
    forbidden_norm = str(forbidden_path).rstrip("/").lower()
    photos_running, open_libs = _detect_active_photos_app_libraries()
    target_active = any(str(p).rstrip("/").lower() == target_norm for p in open_libs)
    forbidden_open = any(str(p).rstrip("/").lower() == forbidden_norm for p in open_libs)

    if target_active and not forbidden_open:
        return True, None, target_path

    if photos_running:
        try:
            subprocess.run(["osascript", "-e", 'tell application "Photos" to quit'], capture_output=True, text=True, timeout=15)
            for _ in range(15):
                still_running, _ = _detect_active_photos_app_libraries()
                if not still_running:
                    break
                time.sleep(0.5)
        except Exception:
            pass

    try:
        subprocess.run(["open", "-a", "Photos", str(target_path)], capture_output=True, text=True, timeout=15)
    except Exception as e:
        return False, f"Failed launching Photos on '{target_path}': {e}", target_path

    for _ in range(30):
        time.sleep(0.6)
        running_now, libs_now = _detect_active_photos_app_libraries()
        if not running_now:
            continue
        if any(str(p).rstrip("/").lower() == forbidden_norm for p in libs_now):
            return False, forbidden_error, target_path
        if any(str(p).rstrip("/").lower() == target_norm for p in libs_now):
            time.sleep(0.8)
            return True, None, target_path

    return (
        False,
        f"Timed out waiting for Photos.app to open '{target_path}'. If Photos is showing a prompt, confirm it and retry.",
        target_path,
    )


def _ensure_organizer_library_active_in_photos() -> tuple[bool, Optional[str], Path]:
    """Guarantee Photos.app is open on Media Organizer.photoslibrary and NEVER on All-Media.photoslibrary."""
    org_path = _resolve_organizer_library_path()
    if not _is_valid_photos_library(org_path):
        return (
            False,
            f"Media Organizer library not found at '{org_path}'. Click '⚡ Open / Create Media Organizer Library' in the toolbar to create 'Media Organizer' in ~/Pictures first.",
            org_path,
        )
    return _switch_active_photos_library(
        org_path,
        _media_mod.APPLE_PHOTOS_LIBRARY_PATH,
        "Safety Guard Blocked Write: Photos.app still has All-Media.photoslibrary open. Close Photos or switch it to Media Organizer.photoslibrary.",
    )


def _ensure_all_media_library_active_in_photos() -> tuple[bool, Optional[str], Path]:
    """Guarantee Photos.app is open on All-Media.photoslibrary and NEVER on Media Organizer.photoslibrary before intake."""
    src_path = _media_mod.APPLE_PHOTOS_LIBRARY_PATH
    if not _is_valid_photos_library(src_path):
        return (
            False,
            f"All-Media.photoslibrary is offline or not mounted at '{src_path}'. Connect the external drive before running intake.",
            src_path,
        )
    org_path = _resolve_organizer_library_path()
    return _switch_active_photos_library(
        src_path,
        org_path,
        "Safety Guard Blocked Intake: Photos.app still has Media Organizer.photoslibrary open. Switch Photos to All-Media.photoslibrary and retry.",
    )


from backend.routers.media_modules.photos_sync import (  # noqa: E402,F401
    DB_FIRST_ORGANIZER_MODE,
    _ORGANIZER_SYNC_APPLESCRIPT,
    _compute_expected_curated_stats,
    _compute_moment_event_pool_count,
    _export_curated_originals_from_source,
    _mark_assets_ignored_in_db,
    _reconcile_organizer_albums_from_photos_db,
    _resolve_source_originals_map,
    _sync_assets_to_organizer_library,
    _upsert_organizer_album_in_db,
)






@router.get("/photos-libraries/status")
def get_photos_libraries_status_endpoint():
    """Return dual-library status (All-Media read-only source vs Media Organizer writable target)."""
    return _get_photos_libraries_status()


@router.post("/photos-libraries/activate-organizer")
def activate_or_create_organizer_library():
    """Activate Media Organizer.photoslibrary in Photos.app (or launch Photos Library Chooser if not created yet)."""
    org_path = _resolve_organizer_library_path()
    if not _is_valid_photos_library(org_path):
        try:
            photos_running, _ = _detect_active_photos_app_libraries()
            if photos_running:
                subprocess.run(["osascript", "-e", 'tell application "Photos" to quit'], capture_output=True, text=True, timeout=12)
                time.sleep(1.0)
            subprocess.run(
                ["defaults", "write", "com.apple.Photos", "IPXDefaultShowLibraryChooserOnLaunch", "-bool", "YES"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            subprocess.run(["open", "-a", "Photos"], capture_output=True, text=True, timeout=10)
            return {
                "ok": True,
                "mode": "chooser_launched",
                "message": (
                    "Launched Apple Photos Library Chooser! Click 'Create New...', name it 'Media Organizer' in your Pictures folder "
                    f"({org_path}), and click OK."
                ),
                "status": _get_photos_libraries_status(),
            }
        except Exception as e:
            return {"ok": False, "error": f"Failed launching Photos Library Chooser: {e}"}

    ok_act, err_act, resolved_p = _ensure_organizer_library_active_in_photos()
    if not ok_act:
        return {"ok": False, "error": err_act, "status": _get_photos_libraries_status()}

    init_script = r'''
    tell application "Photos"
        repeat with fName in {"Moments", "ToBeCurated", "Curated", "Published", "Highrated assets", "Memories", "Generic Moments"}
            set sName to fName as string
            if not (exists folder sName) then
                make new folder named sName
            end if
        end repeat
    end tell
    '''
    try:
        subprocess.run(["osascript", "-e", init_script], capture_output=True, text=True, timeout=20)
    except Exception:
        pass

    return {
        "ok": True,
        "mode": "activated",
        "message": f"Media Organizer library is active in Photos.app ({resolved_p}) with root folders ready.",
        "status": _get_photos_libraries_status(),
    }


@router.post("/memories/create-moment")
def create_moment_via_applescript(req: CreateMomentRequest):
    """Import/add assets into a Moment album inside Media Organizer.photoslibrary (leaving All-Media 100% untouched)."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    moment_name = (req.moment_name or "").strip()
    parent_folder = (req.parent_folder or "Moments").strip() or "Moments"

    if not moment_name:
        return {"ok": False, "error": "Moment name is required"}
    if "/" in moment_name or "/" in parent_folder:
        return {"ok": False, "error": "Folder and Moment names cannot contain '/' characters"}

    clean_ids: list[str] = []
    seen: set[str] = set()
    for aid in (req.asset_ids or []):
        s = (aid or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean_ids.append(s)

    clean_ignore_ids: list[str] = []
    seen_ignore = set(clean_ids)
    for aid in (req.ignore_asset_ids or []):
        s = (aid or "").strip()
        if s and s not in seen_ignore:
            seen_ignore.add(s)
            clean_ignore_ids.append(s)

    try:
        with _media_mod._planner_db_lock(f"Create Moment: {parent_folder}/{moment_name}"):
            conn = _media_mod._open_rw_media_db(60.0)
            try:
                cur = conn.cursor()
                sync_res = _sync_assets_to_organizer_library(
                    cur,
                    parent_folder,
                    moment_name,
                    clean_ids,
                    allow_existing=bool(req.allow_existing),
                )
                if not sync_res.get("ok"):
                    return sync_res

                album_pk_out = sync_res["album_pk"]
                full_path = sync_res["full_path"]
                action_state = sync_res["action_state"]
                total_photos_added = sync_res["photos_added"]

                if parent_folder.lower() in ("moments", "memories", "curated", "tobecurated", "generic moments"):
                    mom_exists = cur.execute(
                        """
                        SELECT 1 FROM moments
                        WHERE LOWER(TRIM(album_name)) = LOWER(?) AND LOWER(COALESCE(parent_folder_name, '')) = LOWER(?)
                        LIMIT 1
                        """,
                        (moment_name, parent_folder),
                    ).fetchone()
                    if not mom_exists:
                        cur.execute(
                            "INSERT INTO moments (album_pk, album_name, parent_folder_pk, parent_folder_name) VALUES (?, ?, NULL, ?)",
                            (album_pk_out, moment_name, parent_folder),
                        )

                db_updated_moments_col = 0
                if clean_ids and parent_folder.lower() in ("moments", "curated", "tobecurated", "generic moments"):
                    for id_batch in _media_mod._iter_id_chunks(clean_ids, 800):
                        placeholders = ",".join("?" for _ in id_batch)
                        cur.execute(
                            f"""
                            UPDATE assets
                            SET MomentsAlbumName = ?, updated_at_utc = datetime('now')
                            WHERE asset_id IN ({placeholders})
                              AND (MomentsAlbumName IS NULL OR TRIM(MomentsAlbumName) = '')
                            """,
                            [moment_name, *id_batch],
                        )
                        db_updated_moments_col += cur.rowcount or 0

                if action_state == "created":
                    _media_mod._reset_new_folder_curated_moment_stage(
                        cur,
                        moment_name,
                        parent_folder,
                        asset_count=len(clean_ids),
                        force=True,
                    )

                ignored_db_updated = _mark_assets_ignored_in_db(cur, clean_ignore_ids) if clean_ignore_ids else 0
                _media_mod._commit_with_retry(conn)
                _media_mod._finish_photos_upload_progress(ok=True, message=f"Created '{full_path}' ({len(clean_ids)} asset(s)).")
            finally:
                conn.close()
    except Exception as e:
        _media_mod._finish_photos_upload_progress(ok=False, message=str(e))
        return {"ok": False, "error": str(e)}

    if _media_mod._intake_dedup_cache["dup_ids"]:
        _media_mod._intake_dedup_cache["dup_ids"] -= set(clean_ids) | set(clean_ignore_ids)

    return {
        "ok": True,
        "library_target": "organizer",
        "action": action_state,
        "album_pk": album_pk_out,
        "moment_name": moment_name,
        "parent_folder": parent_folder,
        "full_path": full_path,
        "requested_assets": len(clean_ids),
        "photos_added": total_photos_added,
        "newly_imported": sync_res.get("newly_imported", 0),
        "db_inserted_assets": len(clean_ids),
        "db_updated_assets": db_updated_moments_col,
        "ignored_photos_added": 0,
        "ignored_db_updated": ignored_db_updated,
    }


class OpenAssetInAllMediaRequest(BaseModel):
    asset_id: str
    confirm_switch: bool = False


def _verify_all_media_active_only(
    open_libs: list,
    src_path: Path,
    org_path: Path,
) -> tuple[bool, bool]:
    """Return `(all_media_open, other_lib_open)` normalizing paths case-insensitively without trailing slashes."""
    src_norm = str(src_path).rstrip("/").lower()
    org_norm = str(org_path).rstrip("/").lower()
    all_media_open = False
    other_lib_open = False
    for raw_p in open_libs or []:
        p_norm = str(raw_p).rstrip("/").lower()
        if not p_norm:
            continue
        if p_norm == src_norm:
            all_media_open = True
        elif p_norm == org_norm or p_norm != src_norm:
            other_lib_open = True
    return all_media_open, other_lib_open


@router.post("/photos-libraries/open-asset-in-all-media")
def open_asset_in_all_media_endpoint(req: OpenAssetInAllMediaRequest):
    """Verify & switch Apple Photos to read-only All-Media.photoslibrary and spotlight the requested asset."""
    clean_uuid = (req.asset_id or "").strip().split("/")[0]
    if not clean_uuid:
        return {"ok": False, "error": "asset_id is required"}

    src_path = _media_mod.APPLE_PHOTOS_LIBRARY_PATH
    org_path = _resolve_organizer_library_path()

    # Precaution 1: Confirm All-Media.photoslibrary is mounted & valid
    if not _is_valid_photos_library(src_path):
        return {
            "ok": False,
            "error": f"All-Media.photoslibrary is offline or not mounted at '{src_path}'. Connect the external drive and retry.",
        }

    # Precaution 2: Validate asset exists & isn't trashed/removed in DB metadata
    filename_lbl = clean_uuid
    if _media_mod.MEDIA_DB_PATH and _media_mod.MEDIA_DB_PATH.exists():
        try:
            conn = sqlite3.connect(f"file:{_media_mod.MEDIA_DB_PATH}?mode=ro", uri=True, timeout=5)
            try:
                cur = conn.cursor()
                has_zasset = bool(
                    cur.execute("SELECT 1 FROM sqlite_master WHERE name = 'ZASSET' LIMIT 1").fetchone()
                )
                row = cur.execute(
                    "SELECT COALESCE(original_filename, ''), COALESCE(removed_from_source, 0) FROM assets WHERE asset_id = ? LIMIT 1",
                    (clean_uuid,),
                ).fetchone()
                if row:
                    if row[0]:
                        filename_lbl = str(row[0]).strip()
                    if int(row[1] or 0) != 0:
                        return {
                            "ok": False,
                            "error": f"Asset '{filename_lbl}' ({clean_uuid}) is marked removed_from_source in media_organizer.db.",
                        }
                if has_zasset:
                    zrow = cur.execute(
                        "SELECT COALESCE(ZTRASHEDSTATE, 0) FROM ZASSET WHERE ZUUID = ? LIMIT 1",
                        (clean_uuid,),
                    ).fetchone()
                    if zrow and int(zrow[0] or 0) != 0:
                        return {
                            "ok": False,
                            "error": f"Asset '{filename_lbl}' ({clean_uuid}) is in the Trash (ZTRASHEDSTATE != 0) in All-Media.",
                        }
            finally:
                conn.close()
        except Exception:
            pass

    # Precaution 3: Check active Photos.app library and require confirmation before switching away from another library
    photos_running, open_libs = _detect_active_photos_app_libraries()
    all_open, other_open = _verify_all_media_active_only(open_libs, src_path, org_path)
    if photos_running and not (all_open and not other_open) and not req.confirm_switch:
        return {
            "ok": False,
            "requires_confirmation": True,
            "active_libraries": [str(p) for p in open_libs],
            "target_library": str(src_path),
            "filename": filename_lbl,
            "error": (
                f"Photos.app currently has another library open ({', '.join(str(p) for p in open_libs) or 'unknown'}). "
                f"Confirm switching to read-only All-Media.photoslibrary to inspect '{filename_lbl}'."
            ),
        }

    # Precaution 4: Perform verified switch AND re-verify exclusively All-Media is open before spotlighting
    ok_act, err_act, _ = _ensure_all_media_library_active_in_photos()
    if not ok_act:
        return {"ok": False, "error": err_act}

    r_after, libs_after = _detect_active_photos_app_libraries()
    am_after, other_after = _verify_all_media_active_only(libs_after, src_path, org_path)
    if not (r_after and am_after and not other_after):
        return {
            "ok": False,
            "error": (
                "Safety Guard Aborted Spotlight: Could not verify that ONLY All-Media.photoslibrary is open in Photos.app "
                f"(detected: {[str(p) for p in libs_after]})."
            ),
        }

    script = """
on run argv
    set targetUuid to item 1 of argv
    tell application "Photos"
        activate
        try
            spotlight (media item id (targetUuid & "/L0/001"))
            return "OK|asset"
        on error errMsg
            return "ERR|not_found|" & errMsg
        end try
    end tell
end run
"""
    try:
        proc = subprocess.run(
            ["osascript", "-", clean_uuid],
            input=script,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": (proc.stderr or proc.stdout or "AppleScript error").strip()}
        res_txt = (proc.stdout or "").strip()
        if res_txt.startswith("ERR|not_found"):
            return {
                "ok": False,
                "error": f"Asset '{filename_lbl}' ({clean_uuid}) was not found inside All-Media.photoslibrary.",
            }
        return {
            "ok": True,
            "library": str(src_path),
            "verified_libraries": [str(p) for p in libs_after],
            "asset_id": clean_uuid,
            "filename": filename_lbl,
            "result": res_txt,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}


