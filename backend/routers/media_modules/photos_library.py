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

router = APIRouter()

from backend.routers import media as _media_mod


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


_ORGANIZER_SYNC_APPLESCRIPT = r'''
on run argv
    set parentFolderName to item 1 of argv
    set targetAlbumName to item 2 of argv
    set allowMode to (item 3 of argv) as string
    set allowExisting to (allowMode is "1" or allowMode is "2")
    set replaceExisting to (allowMode is "2")
    set existingUuidCount to (item 4 of argv) as integer
    set existingUuids to {}
    if existingUuidCount > 0 then
        set existingUuids to items 5 thru (4 + existingUuidCount) of argv
    end if
    set deleteAlbumCount to (item (5 + existingUuidCount) of argv) as integer
    set deleteAlbumNames to {}
    if deleteAlbumCount > 0 then
        set deleteAlbumNames to items (6 + existingUuidCount) thru (5 + existingUuidCount + deleteAlbumCount) of argv
    end if
    set filesStartIdx to 6 + existingUuidCount + deleteAlbumCount
    set importEntries to {}
    set importErrors to {}
    if (count of argv) >= filesStartIdx then
        set rawPaths to items filesStartIdx thru (count of argv) of argv
        repeat with pPath in rawPaths
            set pStr to pPath as string
            try
                set fAlias to ((POSIX file pStr) as alias)
                copy {pStr, fAlias} to end of importEntries
            on error errMsg number errNum
                copy (pStr & "::ERR(" & (errNum as string) & "):" & errMsg) to end of importErrors
            end try
        end repeat
    end if

    tell application "Photos"
        if parentFolderName is not "" then
            if not (exists folder parentFolderName) then
                make new folder named parentFolderName
            end if
            set containerFolder to folder parentFolderName
            set actionState to "created"
            if exists album targetAlbumName of containerFolder then
                if replaceExisting then
                    try
                        delete album id (id of (album targetAlbumName of containerFolder))
                    end try
                    make new album named targetAlbumName at containerFolder
                    set targetAlbum to album targetAlbumName of containerFolder
                    set actionState to "replaced"
                else if not allowExisting then
                    return "ERROR|Album '" & targetAlbumName & "' already exists under " & parentFolderName
                else
                    set targetAlbum to album targetAlbumName of containerFolder
                    set actionState to "existing"
                end if
            else
                make new album named targetAlbumName at containerFolder
                set targetAlbum to album targetAlbumName of containerFolder
            end if
        else
            set actionState to "created"
            if exists album targetAlbumName then
                if replaceExisting then
                    try
                        delete album id (id of (album targetAlbumName))
                    end try
                    make new album named targetAlbumName
                    set targetAlbum to album targetAlbumName
                    set actionState to "replaced"
                else
                    set targetAlbum to album targetAlbumName
                    set actionState to "existing"
                end if
            else
                make new album named targetAlbumName
                set targetAlbum to album targetAlbumName
            end if
        end if

        set albumExistingIds to {}
        try
            set albumExistingIds to (id of every media item of targetAlbum)
        end try

        set addedCount to 0
        if (count of existingUuids) > 0 then
            set itemsToAdd to {}
            repeat with orgUuid in existingUuids
                set uStr to orgUuid as string
                set alreadyIn to false
                if (albumExistingIds as string) contains uStr then
                    set alreadyIn to true
                end if
                if not alreadyIn then
                    try
                        set matchedItem to media item id (uStr & "/L0/001")
                        copy matchedItem to end of itemsToAdd
                    on error
                        try
                            set matchedItem to media item id uStr
                            copy matchedItem to end of itemsToAdd
                        end try
                    end try
                end if
            end repeat
            if (count of itemsToAdd) > 0 then
                set totalToAdd to count of itemsToAdd
                set batchStart to 1
                repeat while batchStart <= totalToAdd
                    set batchEnd to batchStart + 99
                    if batchEnd > totalToAdd then set batchEnd to totalToAdd
                    add (items batchStart thru batchEnd of itemsToAdd) to targetAlbum
                    set batchStart to batchEnd + 1
                end repeat
                set addedCount to addedCount + totalToAdd
            end if
        end if

        set importedPairs to {}
        if (count of importEntries) > 0 then
            repeat with entryPair in importEntries
                set pStr to (item 1 of entryPair) as string
                set fAlias to item 2 of entryPair
                try
                    set impRes to import {fAlias} into targetAlbum with skip check duplicates
                    if (count of impRes) > 0 then
                        set newIt to item 1 of impRes
                        set newId to (id of newIt) as string
                        copy (pStr & ":::" & newId) to end of importedPairs
                        set addedCount to addedCount + 1
                    else
                        copy (pStr & "::ERR(0):Photos import returned no media items") to end of importErrors
                    end if
                on error errMsg number errNum
                    copy (pStr & "::ERR(" & (errNum as string) & "):" & errMsg) to end of importErrors
                end try
            end repeat
        end if

        set deletedCount to 0
        if (count of deleteAlbumNames) > 0 then
            repeat with delName in deleteAlbumNames
                set dStr to delName as string
                if dStr is not "" then
                    if dStr contains ":::" then
                        set oldD to AppleScript's text item delimiters
                        set AppleScript's text item delimiters to ":::"
                        set scopedFolder to (text item 1 of dStr) as string
                        set scopedAlb to (text item 2 of dStr) as string
                        set AppleScript's text item delimiters to oldD
                        set checkFoldersList to {scopedFolder}
                        set targetDelAlb to scopedAlb
                    else
                        set checkFoldersList to {"Moments", "ToBeCurated", "Curated", "Published", "Highrated assets", "Memories", "Generic Moments"}
                        set targetDelAlb to dStr
                    end if
                    if targetDelAlb is not "" then
                        repeat with fCheck in checkFoldersList
                            if exists folder (fCheck as string) then
                                set subF to folder (fCheck as string)
                                if exists album targetDelAlb of subF then
                                    set candAlb to album targetDelAlb of subF
                                    if (id of candAlb) is not (id of targetAlbum) then
                                        try
                                            delete album id (id of candAlb)
                                            set deletedCount to deletedCount + 1
                                        end try
                                    end if
                                end if
                            end if
                        end repeat
                    end if
                end if
            end repeat
        end if

        set oldDelims to AppleScript's text item delimiters
        set AppleScript's text item delimiters to "@@AGY_ITEM@@"
        set pairsStr to importedPairs as string
        set errorsStr to importErrors as string
        set AppleScript's text item delimiters to oldDelims

        return actionState & "@@AGY_FIELD@@" & (addedCount as string) & "@@AGY_FIELD@@" & (deletedCount as string) & "@@AGY_FIELD@@" & pairsStr & "@@AGY_FIELD@@" & errorsStr
    end tell
end run
'''


def _resolve_source_originals_map(cur: sqlite3.Cursor, asset_ids: list[str]) -> dict[str, tuple[Path, str]]:
    """Resolve All-Media.photoslibrary original file paths on disk for the requested source asset_ids."""
    if not asset_ids:
        return {}
    out: dict[str, tuple[Path, str]] = {}
    rows: list[tuple] = []
    try:
        for id_batch in _media_mod._iter_id_chunks(asset_ids, 800):
            ph = ",".join("?" for _ in id_batch)
            rows.extend(
                cur.execute(
                    f"""
                    SELECT za.ZUUID, za.ZDIRECTORY, za.ZFILENAME, COALESCE(a.original_filename, za.ZFILENAME, '')
                    FROM ZASSET za
                    LEFT JOIN assets a ON a.asset_id = za.ZUUID
                    WHERE za.ZUUID IN ({ph})
                    """,
                    id_batch,
                ).fetchall()
            )
    except sqlite3.OperationalError:
        src_db = _media_mod.APPLE_PHOTOS_LIBRARY_PATH / "database" / "Photos.sqlite"
        if _media_mod._safe_path_exists(src_db):
            c_ro = sqlite3.connect(f"file:{src_db}?mode=ro", uri=True, timeout=10)
            try:
                for id_batch in _media_mod._iter_id_chunks(asset_ids, 800):
                    ph = ",".join("?" for _ in id_batch)
                    rows.extend(
                        c_ro.execute(
                            f"SELECT ZUUID, ZDIRECTORY, ZFILENAME, COALESCE(ZFILENAME, '') FROM ZASSET WHERE ZUUID IN ({ph})",
                            id_batch,
                        ).fetchall()
                    )
            finally:
                c_ro.close()

    for aid, zdir, zfn, orig_fn in rows:
        if not aid or not zdir or not zfn:
            continue
        cand = _media_mod.APPLE_PHOTOS_LIBRARY_PATH / "originals" / str(zdir) / str(zfn)
        try:
            if cand.is_file():
                out[aid] = (cand, str(orig_fn or zfn))
        except OSError:
            continue
    return out


def _reconcile_organizer_albums_from_photos_db(
    cur: sqlite3.Cursor,
) -> tuple[set[str], dict[str, list[dict]]]:
    """Read live folders/albums from Media Organizer.photoslibrary/database/Photos.sqlite (read-only),
    self-heal any missing 'organizer'-scoped rows in media_organizer.db, and return
    (mapped_source_asset_ids, source_asset_id -> list of Media Organizer folder dicts).
    """
    _ensure_organizer_library_tables(cur)
    org_to_src: dict[str, str] = {}
    mapped_src_aids: set[str] = set()
    for src_id, org_uuid in cur.execute(
        "SELECT source_asset_id, organizer_asset_uuid FROM organizer_asset_map"
    ).fetchall():
        if src_id and org_uuid:
            clean_u = str(org_uuid).strip().split("/")[0]
            org_to_src[clean_u] = str(src_id).strip()
            mapped_src_aids.add(str(src_id).strip())

    org_path = _resolve_organizer_library_path()
    org_db = org_path / "database" / "Photos.sqlite"
    dirty_db = False

    if _is_valid_photos_library(org_path) and org_db.is_file():
        try:
            c_org = sqlite3.connect(f"file:{org_db}?mode=ro", uri=True, timeout=5)
            try:
                # Auto-recover any unmapped assets in Media Organizer.photoslibrary by (original_filename, date_created_utc)
                try:
                    org_assets_rows = c_org.execute(
                        """
                        SELECT z.ZUUID, COALESCE(aaa.ZORIGINALFILENAME, z.ZFILENAME, ''),
                               datetime(z.ZDATECREATED + 978307200, 'unixepoch')
                        FROM ZASSET z
                        LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
                        WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND z.ZUUID IS NOT NULL
                        """
                    ).fetchall()
                except sqlite3.OperationalError:
                    org_assets_rows = []

                for z_uuid, orig_fn, dt_utc in org_assets_rows:
                    clean_u = str(z_uuid).strip().split("/")[0]
                    if not clean_u or clean_u in org_to_src:
                        continue
                    if orig_fn and dt_utc:
                        try:
                            m_row = cur.execute(
                                """
                                SELECT asset_id FROM assets
                                WHERE LOWER(COALESCE(original_filename, '')) = LOWER(?)
                                  AND substr(COALESCE(date_created_utc, ''), 1, 16) = substr(?, 1, 16)
                                LIMIT 1
                                """,
                                (orig_fn, dt_utc),
                            ).fetchone()
                            if m_row and m_row[0]:
                                s_id = str(m_row[0]).strip()
                                cur.execute(
                                    """
                                    INSERT OR IGNORE INTO organizer_asset_map
                                        (source_asset_id, organizer_asset_uuid, original_filename, imported_at_utc)
                                    VALUES (?, ?, ?, datetime('now'))
                                    """,
                                    (s_id, clean_u, orig_fn),
                                )
                                org_to_src[clean_u] = s_id
                                mapped_src_aids.add(s_id)
                                dirty_db = True
                        except sqlite3.OperationalError:
                            pass

                # Inspect folder + user album hierarchy in Media Organizer.photoslibrary
                album_rows = c_org.execute(
                    """
                    WITH RECURSIVE org_tree AS (
                        SELECT a.Z_PK, a.ZTITLE, a.ZPARENTFOLDER, a.ZKIND, 1 AS depth, CAST(a.ZTITLE AS TEXT) AS full_path
                        FROM ZGENERICALBUM a
                        WHERE COALESCE(a.ZTRASHEDSTATE, 0) = 0
                          AND a.ZTITLE IS NOT NULL AND TRIM(a.ZTITLE) != ''
                          AND a.ZKIND IN (2, 4000)
                          AND (a.ZPARENTFOLDER IS NULL OR a.ZPARENTFOLDER NOT IN (
                              SELECT Z_PK FROM ZGENERICALBUM
                              WHERE COALESCE(ZTRASHEDSTATE, 0) = 0 AND ZTITLE IS NOT NULL AND TRIM(ZTITLE) != '' AND ZKIND IN (2, 4000)
                          ))
                        UNION ALL
                        SELECT ch.Z_PK, ch.ZTITLE, ch.ZPARENTFOLDER, ch.ZKIND, t.depth + 1, t.full_path || '/' || ch.ZTITLE
                        FROM ZGENERICALBUM ch
                        JOIN org_tree t ON ch.ZPARENTFOLDER = t.Z_PK
                        WHERE COALESCE(ch.ZTRASHEDSTATE, 0) = 0
                          AND ch.ZTITLE IS NOT NULL AND TRIM(ch.ZTITLE) != ''
                          AND ch.ZKIND IN (2, 4000)
                    )
                    SELECT t.Z_PK, t.ZTITLE,
                           CASE WHEN p.ZKIND = 4000 THEN COALESCE(p.ZTITLE, '') ELSE '' END AS parent_title,
                           t.full_path, t.ZKIND, t.depth
                    FROM org_tree t
                    LEFT JOIN ZGENERICALBUM p ON t.ZPARENTFOLDER = p.Z_PK
                    ORDER BY t.depth ASC, t.full_path ASC
                    """
                ).fetchall()

                # Discover Z_<N>ASSETS join table dynamically
                join_tbl = None
                alb_col = None
                ast_col = None
                for (t_nm,) in c_org.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Z_%ASSETS' ORDER BY name DESC"
                ).fetchall():
                    cols = [r[1] for r in c_org.execute(f"PRAGMA table_info({t_nm})").fetchall()]
                    c_alb = next((c for c in cols if c.endswith("ALBUMS")), None)
                    c_ast = next((c for c in cols if c.endswith("ASSETS") and not c.endswith("KEYASSETS")), None)
                    if c_alb and c_ast:
                        join_tbl, alb_col, ast_col = t_nm, c_alb, c_ast
                        break

                org_zpk_to_uuids: dict[int, list[str]] = {}
                if join_tbl and alb_col and ast_col:
                    for a_zpk, z_uuid in c_org.execute(
                        f"""
                        SELECT ja.{alb_col}, z.ZUUID
                        FROM {join_tbl} ja
                        JOIN ZASSET z ON z.Z_PK = ja.{ast_col}
                        WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND z.ZUUID IS NOT NULL
                        """
                    ).fetchall():
                        clean_u = str(z_uuid).strip().split("/")[0]
                        if clean_u:
                            org_zpk_to_uuids.setdefault(int(a_zpk), []).append(clean_u)

                existing_org_keys = {
                    (str(r[0] or "").strip().lower(), str(r[1] or "").strip().lower()): (int(r[2]), int(r[3] or 0))
                    for r in cur.execute(
                        """
                        SELECT album_name, COALESCE(parent_folder_name, ''), album_pk, COALESCE(asset_count, 0)
                        FROM media_organizer_albums
                        WHERE is_folder = 0 AND COALESCE(library_scope, 'all_media') = 'organizer'
                        """
                    ).fetchall()
                }

                completed_pub_moments: set[str] = set()
                try:
                    for (m_pub_nm,) in cur.execute(
                        "SELECT TRIM(LOWER(moment_name)) FROM curated_moments WHERE UPPER(COALESCE(memory_stage, '')) = 'M500' AND COALESCE(photos_curated_exists, 0) = 0"
                    ).fetchall():
                        if m_pub_nm:
                            completed_pub_moments.add(m_pub_nm)
                except sqlite3.OperationalError:
                    pass

                for z_pk, z_title, par_title, full_p, z_kind, _depth in album_rows:
                    if int(z_kind) != 2:
                        continue
                    alb_nm = str(z_title or "").strip()
                    par_nm = str(par_title or "").strip()
                    if not alb_nm:
                        continue
                    member_org_uuids = org_zpk_to_uuids.get(int(z_pk), [])
                    member_src_ids = [org_to_src[u] for u in member_org_uuids if u in org_to_src]
                    key_lc = (alb_nm.lower(), par_nm.lower())
                    ex_info = existing_org_keys.get(key_lc)
                    # Do not resurrect Curated/<moment> from uncheckpointed Photos.sqlite WAL right after moving it to Published/<moment>
                    if ex_info is None and par_nm.lower() == "curated" and alb_nm.lower() in completed_pub_moments:
                        continue
                    if ex_info is None or ex_info[1] < len(member_src_ids):
                        alb_pk, _ = _upsert_organizer_album_in_db(cur, par_nm, alb_nm, member_src_ids)
                        dirty_db = True
                        if par_nm.lower() in ("moments", "memories", "curated", "published", "tobecurated", "generic moments") and alb_nm.lower() not in ("ignore", "skippublishing", "topscore excluded", "highrated assets"):
                            try:
                                m_ex = cur.execute(
                                    "SELECT 1 FROM moments WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?)) LIMIT 1",
                                    (alb_nm,),
                                ).fetchone()
                                if not m_ex:
                                    cur.execute(
                                        "INSERT INTO moments (album_pk, album_name, parent_folder_pk, parent_folder_name) VALUES (?, ?, NULL, ?)",
                                        (alb_pk, alb_nm, par_nm),
                                    )
                                if member_src_ids:
                                    ph_m = ",".join("?" for _ in member_src_ids)
                                    cur.execute(
                                        f"UPDATE assets SET MomentsAlbumName = ? WHERE asset_id IN ({ph_m}) AND COALESCE(TRIM(MomentsAlbumName), '') = ''",
                                        [alb_nm, *member_src_ids],
                                    )
                            except sqlite3.OperationalError:
                                pass
            finally:
                c_org.close()
        except Exception:
            pass

    # Self-heal Subevent asset MomentsAlbumName if Background DB Sync refreshed MomentsAlbumName from read-only All-Media Parent album
    try:
        cm_cols_rec = _media_mod._ensure_subevent_schema(cur)
        if "parent_moment_name" in cm_cols_rec:
            sub_rows_rec = cur.execute(
                """
                SELECT moment_name, parent_moment_name
                FROM curated_moments
                WHERE TRIM(COALESCE(parent_moment_name, '')) != ''
                  AND LOWER(COALESCE(memory_stage, '')) != 'deleted'
                """
            ).fetchall()
            for sub_nm_r, par_nm_r in sub_rows_rec:
                s_clean = (sub_nm_r or "").strip()
                p_clean = (par_nm_r or "").strip()
                if not s_clean:
                    continue
                cur.execute(
                    """
                    UPDATE assets
                    SET MomentsAlbumName = ?
                    WHERE asset_id IN (
                        SELECT mt.asset_id FROM moment_tags mt
                        WHERE mt.asset_id != '' AND TRIM(LOWER(mt.moment_name)) = TRIM(LOWER(?))
                    )
                      AND TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) IN ('', TRIM(LOWER(?)))
                    """,
                    (s_clean, s_clean, p_clean),
                )
                if cur.rowcount and cur.rowcount > 0:
                    dirty_db = True
    except sqlite3.OperationalError:
        pass

    if dirty_db:
        try:
            cur.connection.commit()
        except Exception:
            pass

    org_folders_by_src_aid: dict[str, list[dict]] = {}
    try:
        for alb_nm, par_nm, full_p, aid in cur.execute(
            """
            SELECT moa.album_name, COALESCE(moa.parent_folder_name, ''), COALESCE(moa.full_path, ''), moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE moa.is_folder = 0
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN ('', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
            ORDER BY moa.full_path ASC
            """
        ).fetchall():
            if not aid or not alb_nm:
                continue
            a_clean = str(alb_nm).strip()
            p_clean = str(par_nm or "Moments").strip() or "Moments"
            fp_clean = str(full_p).strip() or f"{p_clean}/{a_clean}"
            bucket = org_folders_by_src_aid.setdefault(str(aid).strip(), [])
            if not any(x["full_path"].lower() == fp_clean.lower() for x in bucket):
                bucket.append(
                    {
                        "album_name": a_clean,
                        "parent_folder": p_clean,
                        "full_path": fp_clean,
                    }
                )
    except sqlite3.OperationalError:
        pass

    return mapped_src_aids, org_folders_by_src_aid


def _upsert_organizer_album_in_db(
    cur: sqlite3.Cursor,
    parent_folder: str,
    album_name: str,
    source_asset_ids: list[str],
    *,
    replace_members: bool = False,
) -> tuple[int, str]:
    """Upsert an 'organizer'-scoped album and its member source_asset_ids in media_organizer.db."""
    _ensure_organizer_library_tables(cur)
    full_path = f"{parent_folder}/{album_name}" if parent_folder else album_name
    parent_pk = None
    if parent_folder:
        p_row = cur.execute(
            """
            SELECT album_pk FROM media_organizer_albums
            WHERE is_folder = 1 AND LOWER(TRIM(album_name)) = LOWER(?)
              AND COALESCE(library_scope, 'all_media') = 'organizer'
            LIMIT 1
            """,
            (parent_folder,),
        ).fetchone()
        if p_row:
            parent_pk = int(p_row[0])
        else:
            parent_pk = _media_mod._allocate_synthetic_album_pk(cur)
            cur.execute(
                """
                INSERT INTO media_organizer_albums
                    (album_pk, album_name, parent_folder_pk, parent_folder_name, full_path, is_folder, depth, zkind, asset_count, synced_at_utc, library_scope)
                VALUES (?, ?, NULL, NULL, ?, 1, 1, 4000, 0, datetime('now'), 'organizer')
                """,
                (parent_pk, parent_folder, parent_folder),
            )

    alb_row = cur.execute(
        """
        SELECT album_pk FROM media_organizer_albums
        WHERE is_folder = 0
          AND COALESCE(library_scope, 'all_media') = 'organizer'
          AND LOWER(TRIM(album_name)) = LOWER(?)
          AND LOWER(TRIM(COALESCE(parent_folder_name, ''))) = LOWER(?)
        LIMIT 1
        """,
        (album_name, parent_folder),
    ).fetchone()
    if alb_row:
        alb_pk = int(alb_row[0])
        cur.execute(
            "UPDATE media_organizer_albums SET full_path = ?, synced_at_utc = datetime('now') WHERE album_pk = ?",
            (full_path, alb_pk),
        )
    else:
        alb_pk = _media_mod._allocate_synthetic_album_pk(cur)
        cur.execute(
            """
            INSERT INTO media_organizer_albums
                (album_pk, album_name, parent_folder_pk, parent_folder_name, full_path, is_folder, depth, zkind, asset_count, synced_at_utc, library_scope)
            VALUES (?, ?, ?, ?, ?, 0, 2, 2, 0, datetime('now'), 'organizer')
            """,
            (alb_pk, album_name, parent_pk, parent_folder, full_path),
        )

    if replace_members:
        _media_mod._execute_with_retry(cur, "DELETE FROM media_organizer_album_assets WHERE album_pk = ?", (alb_pk,))
    _media_mod._bulk_insert_album_asset_rows_if_missing(cur, alb_pk, source_asset_ids)
    _media_mod._execute_with_retry(
        cur,
        "UPDATE media_organizer_albums SET asset_count = (SELECT COUNT(*) FROM media_organizer_album_assets WHERE album_pk = ?), synced_at_utc = datetime('now') WHERE album_pk = ?",
        (alb_pk, alb_pk),
    )
    return alb_pk, full_path


DB_FIRST_ORGANIZER_MODE = True


def _sync_assets_to_organizer_library(
    cur: sqlite3.Cursor,
    parent_folder: str,
    album_name: str,
    source_asset_ids: list[str],
    *,
    allow_existing: bool = True,
    replace_existing: bool = False,
    delete_organizer_albums: Optional[list[str]] = None,
    sync_to_photos: Optional[bool] = None,
) -> dict:
    """Record Event/Moment membership in media_organizer.db (DB-first) and optionally sync into Media Organizer.photoslibrary."""
    target_op = f"{parent_folder}/{album_name}" if parent_folder else album_name
    clean_ids: list[str] = []
    seen: set[str] = set()
    for raw_id in source_asset_ids or []:
        s = (raw_id or "").strip()
        if s and s not in seen:
            seen.add(s)
            clean_ids.append(s)

    should_sync_photos = (not DB_FIRST_ORGANIZER_MODE) if sync_to_photos is None else bool(sync_to_photos)
    if not should_sync_photos:
        _ensure_organizer_library_tables(cur)
        db_deleted_count = 0
        if delete_organizer_albums:
            target_lc = (album_name or "").strip().lower()
            target_parent_lc = (parent_folder or "").strip().lower()
            for del_name in delete_organizer_albums:
                dn = (del_name or "").strip()
                if not dn:
                    continue
                rows_del = cur.execute(
                    """
                    SELECT album_pk, LOWER(COALESCE(parent_folder_name, ''))
                    FROM media_organizer_albums
                    WHERE is_folder = 0
                      AND COALESCE(library_scope, 'all_media') = 'organizer'
                      AND LOWER(TRIM(album_name)) = LOWER(?)
                    """,
                    (dn,),
                ).fetchall()
                del_pks = [
                    int(r[0])
                    for r in rows_del
                    if not (dn.lower() == target_lc and str(r[1]) == target_parent_lc)
                ]
                if del_pks:
                    ph_d = ",".join("?" for _ in del_pks)
                    cur.execute(f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_d})", del_pks)
                    cur.execute(f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph_d})", del_pks)
                    db_deleted_count += len(del_pks)

        alb_pk, full_path = _upsert_organizer_album_in_db(
            cur,
            parent_folder,
            album_name,
            clean_ids,
            replace_members=replace_existing,
        )
        _media_mod._commit_with_retry(cur.connection)
        _media_mod._finish_photos_upload_progress(
            ok=True,
            message=f"Saved '{target_op}' in DB ({len(clean_ids)} asset(s)) — Photos.app sync skipped (DB-first mode).",
        )
        return {
            "ok": True,
            "action_state": "db_only",
            "album_pk": alb_pk,
            "full_path": full_path,
            "photos_added": 0,
            "newly_imported": 0,
            "albums_deleted": db_deleted_count,
            "import_warnings": [],
            "db_only": True,
        }

    _media_mod._update_photos_upload_progress(
        reset=True,
        operation=target_op,
        phase="waiting_lock",
        total_requested=len(clean_ids),
        processed_count=0,
        phase_total=max(1, len(clean_ids)),
        message=f"Acquiring Planner lock for '{target_op}' ({len(clean_ids)} asset(s))...",
    )

    try:
        with _media_mod._planner_db_lock(f"Photos Sync: {target_op}"):
            _ensure_organizer_library_tables(cur)
            _media_mod._commit_with_retry(cur.connection)
            _media_mod._update_photos_upload_progress(
                phase="reconciling",
                message=f"Checking Media Organizer.photoslibrary for '{target_op}' ({len(clean_ids)} asset(s))...",
            )
            ok_active, err_active, org_path = _ensure_organizer_library_active_in_photos()
            if not ok_active:
                _media_mod._finish_photos_upload_progress(ok=False, message=err_active or "Photos library unavailable")
                return {"ok": False, "error": err_active}

            mapped_by_src: dict[str, str] = {}
            for id_batch in _media_mod._iter_id_chunks(clean_ids, 800):
                ph = ",".join("?" for _ in id_batch)
                for src_id, org_uuid in cur.execute(
                    f"SELECT source_asset_id, organizer_asset_uuid FROM organizer_asset_map WHERE source_asset_id IN ({ph})",
                    id_batch,
                ).fetchall():
                    if src_id and org_uuid:
                        mapped_by_src[src_id] = str(org_uuid).split("/")[0]

            org_db = org_path / "database" / "Photos.sqlite"
            if org_db.exists():
                try:
                    c_org = sqlite3.connect(f"file:{org_db}?mode=ro", uri=True, timeout=5)
                    try:
                        if mapped_by_src:
                            uuids_all = list(mapped_by_src.values())
                            present_uuids: set[str] = set()
                            for u_batch in _media_mod._iter_id_chunks(uuids_all, 800):
                                ph_u = ",".join("?" for _ in u_batch)
                                for (zu,) in c_org.execute(
                                    f"SELECT ZUUID FROM ZASSET WHERE ZUUID IN ({ph_u}) AND COALESCE(ZTRASHEDSTATE, 0) = 0",
                                    u_batch,
                                ).fetchall():
                                    if zu:
                                        present_uuids.add(zu)
                            mapped_by_src = {k: v for k, v in mapped_by_src.items() if v in present_uuids}

                        # Recover any unmapped assets already imported into Media Organizer.photoslibrary (e.g. from an interrupted prior run)
                        unmapped_chk = [aid for aid in clean_ids if aid not in mapped_by_src]
                        if unmapped_chk:
                            unmapped_lookup: dict[tuple[str, str], list[str]] = {}
                            for u_batch in _media_mod._iter_id_chunks(unmapped_chk, 800):
                                ph_um = ",".join("?" for _ in u_batch)
                                try:
                                    for s_aid, s_fn, s_dt in cur.execute(
                                        f"SELECT asset_id, COALESCE(original_filename, ''), substr(COALESCE(date_created_utc, ''), 1, 16) FROM assets WHERE asset_id IN ({ph_um})",
                                        u_batch,
                                    ).fetchall():
                                        if s_aid and s_fn and s_dt:
                                            unmapped_lookup.setdefault((str(s_fn).strip().lower(), str(s_dt)), []).append(str(s_aid))
                                except sqlite3.OperationalError:
                                    break
                            if unmapped_lookup:
                                already_claimed_org_uuids = set(mapped_by_src.values())
                                try:
                                    org_rows = c_org.execute(
                                        """
                                        SELECT z.ZUUID, COALESCE(aaa.ZORIGINALFILENAME, z.ZFILENAME, ''),
                                               substr(datetime(z.ZDATECREATED + 978307200, 'unixepoch'), 1, 16)
                                        FROM ZASSET z
                                        LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
                                        WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND z.ZUUID IS NOT NULL
                                        """
                                    ).fetchall()
                                except sqlite3.OperationalError:
                                    org_rows = []
                                recovered_pairs: list[tuple[str, str, str]] = []
                                for oz_uuid, oz_fn, oz_dt in org_rows:
                                    cu = str(oz_uuid or "").strip().split("/")[0]
                                    if not cu or cu in already_claimed_org_uuids or not oz_fn or not oz_dt:
                                        continue
                                    cand_sids = unmapped_lookup.get((str(oz_fn).strip().lower(), str(oz_dt)))
                                    if cand_sids:
                                        sid_match = cand_sids.pop(0)
                                        mapped_by_src[sid_match] = cu
                                        already_claimed_org_uuids.add(cu)
                                        recovered_pairs.append((sid_match, cu, str(oz_fn)))
                                if recovered_pairs:
                                    cur.executemany(
                                        """
                                        INSERT INTO organizer_asset_map (source_asset_id, organizer_asset_uuid, original_filename, imported_at_utc)
                                        VALUES (?, ?, ?, datetime('now'))
                                        ON CONFLICT(source_asset_id) DO UPDATE SET
                                            organizer_asset_uuid = excluded.organizer_asset_uuid,
                                            original_filename = excluded.original_filename,
                                            imported_at_utc = datetime('now')
                                        """,
                                        recovered_pairs,
                                    )
                                    _media_mod._commit_with_retry(cur.connection)
                    finally:
                        c_org.close()
                except Exception:
                    pass

            existing_org_uuids = [mapped_by_src[aid] for aid in clean_ids if aid in mapped_by_src]
            missing_src_ids = [aid for aid in clean_ids if aid not in mapped_by_src]
            src_files_map = _resolve_source_originals_map(cur, missing_src_ids) if missing_src_ids else {}

            # Commit read transaction BEFORE long staging / AppleScript calls so media_organizer.db holds ZERO locks during upload!
            _media_mod._commit_with_retry(cur.connection)

            if missing_src_ids and not src_files_map and not existing_org_uuids:
                err_msg = (
                    f"Could not locate original files in All-Media.photoslibrary for {len(missing_src_ids)} asset(s). "
                    "Verify '/Volumes/Extreme Pro' is mounted."
                )
                _media_mod._finish_photos_upload_progress(ok=False, message=err_msg)
                return {"ok": False, "error": err_msg}

            _media_mod._update_photos_upload_progress(
                total_requested=len(clean_ids),
                already_in_library=len(existing_org_uuids),
                to_upload_total=len(missing_src_ids),
            )

            stage_base = org_path.parent / ".agy_import_staging"
            try:
                stage_base.mkdir(parents=True, exist_ok=True)
                # Best-effort prune stale staging folders older than 1 hour
                now_ts = time.time()
                for stale_entry in stage_base.glob("sync_*"):
                    try:
                        if stale_entry.is_dir() and (now_ts - stale_entry.stat().st_mtime) > 3600:
                            shutil.rmtree(stale_entry, ignore_errors=True)
                    except Exception:
                        pass
            except OSError:
                stage_base = Path(tempfile.gettempdir())

            del_names = [d.strip() for d in (delete_organizer_albums or []) if d and d.strip()]
            action_state = "created"
            total_added = 0
            total_deleted = 0
            newly_imported = 0
            import_errors: list[str] = []

            with tempfile.TemporaryDirectory(prefix="sync_", dir=str(stage_base), ignore_cleanup_errors=True) as tmp_stage_dir:
                path_to_src_id: dict[str, tuple[str, str]] = {}
                import_paths: list[str] = []
                if missing_src_ids:
                    _media_mod._update_photos_upload_progress(
                        phase="staging",
                        staged_count=0,
                        processed_count=0,
                        phase_total=len(missing_src_ids),
                        message=f"Staging 0 / {len(missing_src_ids)} original(s) for '{target_op}'...",
                    )
                for slot_idx, aid in enumerate(missing_src_ids):
                    info = src_files_map.get(aid)
                    if not info:
                        continue
                    src_file, orig_fn = info
                    raw_fn = os.path.basename((orig_fn or "").strip())
                    raw_fn = re.sub(r'[|:/\\\x00-\x1f]+', "_", raw_fn).strip()
                    if not raw_fn:
                        raw_fn = src_file.name
                    elif Path(raw_fn).suffix.lower() != src_file.suffix.lower() and src_file.suffix:
                        raw_fn = f"{Path(raw_fn).stem or src_file.stem}{src_file.suffix}"
                    slot_dir = Path(tmp_stage_dir) / f"{slot_idx:04d}"
                    slot_dir.mkdir(parents=True, exist_ok=True)
                    staged_file = (slot_dir / raw_fn).resolve()
                    try:
                        shutil.copy2(src_file, staged_file)
                    except Exception as copy_err:
                        import_errors.append(f"{raw_fn}: stage copy failed ({copy_err})")
                        continue
                    p_str = str(staged_file)
                    path_to_src_id[p_str] = (aid, raw_fn)
                    import_paths.append(p_str)
                    if (slot_idx + 1) % 5 == 0 or (slot_idx + 1) == len(missing_src_ids):
                        _media_mod._update_photos_upload_progress(
                            staged_count=len(import_paths),
                            processed_count=slot_idx + 1,
                            phase_total=len(missing_src_ids),
                            current_item=raw_fn,
                            message=f"Staging {slot_idx + 1} / {len(missing_src_ids)} original(s) for '{target_op}'...",
                        )

                if missing_src_ids and not import_paths and not existing_org_uuids:
                    detail = "; ".join(import_errors[:3]) if import_errors else "could not stage original files"
                    err_s = f"Failed staging originals for Media Organizer import: {detail}"
                    _media_mod._finish_photos_upload_progress(ok=False, message=err_s)
                    return {"ok": False, "error": err_s}

                # Omit existing UUIDs that are already verified members of this album in Media Organizer.photoslibrary
                already_member_uuids: set[str] = set()
                if not replace_existing and org_db.exists():
                    try:
                        c_org_m = sqlite3.connect(f"file:{org_db}?mode=ro", uri=True, timeout=5)
                        try:
                            ja_cols = [r[1] for r in c_org_m.execute("PRAGMA table_info(Z_30ASSETS)").fetchall()]
                            a_col = next((c for c in ja_cols if "ASSETS" in c and "FOK" not in c), "Z_3ASSETS")
                            alb_col = next((c for c in ja_cols if "ALBUMS" in c), "Z_30ALBUMS")
                            for (m_uuid,) in c_org_m.execute(
                                f"""
                                SELECT DISTINCT z.ZUUID
                                FROM Z_30ASSETS ja
                                JOIN ZGENERICALBUM a ON a.Z_PK = ja.{alb_col}
                                LEFT JOIN ZGENERICALBUM p ON p.Z_PK = a.ZPARENTFOLDER
                                JOIN ZASSET z ON z.Z_PK = ja.{a_col}
                                WHERE COALESCE(a.ZTRASHEDSTATE, 0) = 0
                                  AND COALESCE(z.ZTRASHEDSTATE, 0) = 0
                                  AND LOWER(TRIM(COALESCE(a.ZTITLE, ''))) = LOWER(?)
                                  AND LOWER(TRIM(COALESCE(p.ZTITLE, ''))) = LOWER(?)
                                """,
                                (album_name, parent_folder),
                            ).fetchall():
                                cu = str(m_uuid or "").strip().split("/")[0]
                                if cu:
                                    already_member_uuids.add(cu)
                        finally:
                            c_org_m.close()
                    except Exception:
                        pass
                uuids_to_link = [u for u in existing_org_uuids if u not in already_member_uuids]

                uuid_chunk_size = 150
                uuid_chunks = [uuids_to_link[i : i + uuid_chunk_size] for i in range(0, len(uuids_to_link), uuid_chunk_size)] if uuids_to_link else []
                path_chunk_size = 12
                path_chunks = [import_paths[i : i + path_chunk_size] for i in range(0, len(import_paths), path_chunk_size)] if import_paths else []

                # Combine into balanced batches: <= 150 UUIDs and <= 12 file imports per AppleScript invocation
                batch_pairs: list[tuple[list[str], list[str]]] = []
                max_batches = max(len(uuid_chunks), len(path_chunks), 1)
                for b_i in range(max_batches):
                    u_c = uuid_chunks[b_i] if b_i < len(uuid_chunks) else []
                    p_c = path_chunks[b_i] if b_i < len(path_chunks) else []
                    batch_pairs.append((u_c, p_c))

                upload_total = len(import_paths)

                if upload_total > 0:
                    _media_mod._update_photos_upload_progress(
                        phase="uploading",
                        to_upload_total=upload_total,
                        uploaded_count=0,
                        processed_count=0,
                        phase_total=upload_total,
                        current_item=os.path.basename(import_paths[0]),
                        message=f"Uploading 0 / {upload_total} new asset(s) into Media Organizer ({target_op})...",
                    )
                else:
                    _media_mod._update_photos_upload_progress(
                        phase="linking",
                        processed_count=len(existing_org_uuids),
                        phase_total=max(1, len(existing_org_uuids)),
                        message=f"Linking {len(existing_org_uuids)} already-imported asset(s) into '{target_op}'...",
                    )

                items_attempted_so_far = 0
                for idx, (uuids_arg, p_chunk) in enumerate(batch_pairs):
                    allow_flag = "2" if (replace_existing and idx == 0) else ("1" if (allow_existing or replace_existing or idx > 0) else "0")
                    dels_arg = del_names if idx == len(batch_pairs) - 1 else []
                    if p_chunk:
                        first_fn = os.path.basename(p_chunk[0])
                        _media_mod._update_photos_upload_progress(
                            current_item=first_fn,
                            message=f"Uploading {items_attempted_so_far} / {upload_total} asset(s) into '{target_op}' (batch {idx + 1}/{len(batch_pairs)} · {first_fn})...",
                        )
                    argv = [
                        parent_folder,
                        album_name,
                        allow_flag,
                        str(len(uuids_arg)),
                        *uuids_arg,
                        str(len(dels_arg)),
                        *dels_arg,
                        *p_chunk,
                    ]
                    try:
                        proc = subprocess.run(
                            ["osascript", "-", *argv],
                            input=_ORGANIZER_SYNC_APPLESCRIPT,
                            capture_output=True,
                            text=True,
                            timeout=240,
                        )
                    except Exception as e:
                        err_a = f"Failed running AppleScript on Media Organizer library: {e}"
                        _media_mod._finish_photos_upload_progress(ok=False, message=err_a)
                        return {"ok": False, "error": err_a}

                    out = (proc.stdout or "").strip()
                    if proc.returncode != 0 or out.startswith("ERROR|"):
                        err_detail = out.split("|", 1)[1] if out.startswith("ERROR|") else (out or (proc.stderr or "").strip())
                        err_f = err_detail or f"AppleScript failed (exit {proc.returncode})"
                        _media_mod._finish_photos_upload_progress(ok=False, message=err_f)
                        return {"ok": False, "error": err_f}

                    parts = out.split("@@AGY_FIELD@@")
                    if idx == 0 and parts and parts[0]:
                        action_state = parts[0]
                    if len(parts) >= 2 and parts[1].isdigit():
                        total_added += int(parts[1])
                    if len(parts) >= 3 and parts[2].isdigit():
                        total_deleted += int(parts[2])
                    chunk_mapped = 0
                    if len(parts) >= 4 and parts[3]:
                        for pair in parts[3].split("@@AGY_ITEM@@"):
                            if ":::" not in pair:
                                continue
                            p_key, raw_new_id = pair.split(":::", 1)
                            clean_new_uuid = raw_new_id.strip().split("/")[0]
                            src_entry = path_to_src_id.get(p_key) or path_to_src_id.get(str(Path(p_key).resolve()))
                            if src_entry and clean_new_uuid:
                                src_aid, orig_fn = src_entry
                                cur.execute(
                                    """
                                    INSERT INTO organizer_asset_map (source_asset_id, organizer_asset_uuid, original_filename, imported_at_utc)
                                    VALUES (?, ?, ?, datetime('now'))
                                    ON CONFLICT(source_asset_id) DO UPDATE SET
                                        organizer_asset_uuid = excluded.organizer_asset_uuid,
                                        original_filename = excluded.original_filename,
                                        imported_at_utc = datetime('now')
                                    """,
                                    (src_aid, clean_new_uuid, orig_fn),
                                )
                                newly_imported += 1
                                chunk_mapped += 1
                    if chunk_mapped > 0:
                        # Durably commit every batch to organizer_asset_map so progress is never lost and DB stays unlocked between batches!
                        _media_mod._commit_with_retry(cur.connection)
                    if len(parts) >= 5 and parts[4]:
                        for err_item in parts[4].split("@@AGY_ITEM@@"):
                            if err_item.strip():
                                import_errors.append(err_item.strip())

                    items_attempted_so_far += len(p_chunk)
                    if upload_total > 0:
                        _media_mod._update_photos_upload_progress(
                            uploaded_count=newly_imported,
                            processed_count=items_attempted_so_far,
                            phase_total=upload_total,
                            message=f"Uploaded {items_attempted_so_far} / {upload_total} asset(s) into '{target_op}'...",
                        )

                # Best-effort explicit file purge to prevent Errno 66 Directory not empty
                try:
                    shutil.rmtree(tmp_stage_dir, ignore_errors=True)
                except Exception:
                    pass

            if import_paths and newly_imported == 0 and not existing_org_uuids:
                err_summary = "; ".join(import_errors[:3]) if import_errors else "Photos.app returned 0 imported items"
                err_z = f"Failed importing {len(import_paths)} asset(s) into Media Organizer library: {err_summary}"
                _media_mod._finish_photos_upload_progress(ok=False, message=err_z)
                return {"ok": False, "error": err_z}

            _media_mod._update_photos_upload_progress(
                phase="updating_db",
                processed_count=len(clean_ids),
                phase_total=max(1, len(clean_ids)),
                message=f"Updating Media Organizer DB album & tags for '{target_op}' ({len(clean_ids)} asset(s))...",
            )
            alb_pk, full_path = _upsert_organizer_album_in_db(
                cur,
                parent_folder,
                album_name,
                clean_ids,
                replace_members=replace_existing,
            )
            _media_mod._commit_with_retry(cur.connection)
            return {
                "ok": True,
                "action_state": action_state,
                "album_pk": alb_pk,
                "full_path": full_path,
                "photos_added": total_added,
                "newly_imported": newly_imported,
                "albums_deleted": total_deleted,
                "import_warnings": import_errors,
            }
    except TimeoutError as lock_err:
        _media_mod._finish_photos_upload_progress(ok=False, message=str(lock_err))
        return {"ok": False, "error": str(lock_err)}


def _mark_assets_ignored_in_db(cur: sqlite3.Cursor, asset_ids: list[str]) -> int:
    """Mark assets as Ignored directly in media_organizer.db without touching All-Media.photoslibrary."""
    clean_ids = [s.strip() for s in (asset_ids or []) if s and s.strip()]
    if not clean_ids:
        return 0
    _ensure_organizer_library_tables(cur)
    ign_row = cur.execute(
        """
        SELECT album_pk FROM media_organizer_albums
        WHERE is_folder = 0 AND LOWER(TRIM(album_name)) = 'ignore'
        ORDER BY album_pk ASC LIMIT 1
        """
    ).fetchone()
    if ign_row:
        ign_pk = int(ign_row[0])
    else:
        ign_pk = _media_mod._allocate_synthetic_album_pk(cur)
        cur.execute(
            """
            INSERT INTO media_organizer_albums
                (album_pk, album_name, parent_folder_pk, parent_folder_name, full_path, is_folder, depth, zkind, asset_count, synced_at_utc, library_scope)
            VALUES (?, 'Ignore', NULL, 'Moments', 'Moments/Ignore', 0, 2, 2, 0, datetime('now'), 'organizer')
            """,
            (ign_pk,),
        )
    _media_mod._bulk_insert_album_asset_rows_if_missing(cur, ign_pk, clean_ids)
    cur.execute(
        "UPDATE media_organizer_albums SET asset_count = (SELECT COUNT(*) FROM media_organizer_album_assets WHERE album_pk = ?), synced_at_utc = datetime('now') WHERE album_pk = ?",
        (ign_pk, ign_pk),
    )
    ph = ",".join("?" for _ in clean_ids)
    try:
        cur.execute(
            f"UPDATE assets SET MomentsAlbumName = 'Ignore', curated_album = NULL, updated_at_utc = datetime('now') WHERE asset_id IN ({ph})",
            clean_ids,
        )
    except sqlite3.OperationalError:
        cur.execute(
            f"UPDATE assets SET MomentsAlbumName = 'Ignore' WHERE asset_id IN ({ph})",
            clean_ids,
        )
    return len(clean_ids)


def _compute_expected_curated_stats(event_total: int) -> tuple[int, float]:
    """Compute expected curated keeper count as natural logarithm ln(total_assets), rounded (min 1 when non-empty)."""
    if event_total <= 0:
        return 0, 0.0
    raw_ln = math.log(max(1, event_total))
    exp_cnt = min(event_total, max(1, int(round(raw_ln))))
    return exp_cnt, round(raw_ln, 2)


def _compute_moment_event_pool_count(cur: sqlite3.Cursor, moment_name: str, fallback_min: int = 0) -> int:
    """Compute full pre-curation event asset pool size N for a Moment across Media Organizer + All-Media."""
    m_clean = (moment_name or "").strip()
    if not m_clean:
        return max(0, fallback_min)
    m_lc = m_clean.lower()
    ev_db = 0
    parent_lc = ""
    umbrella_lcs: set[str] = set()
    try:
        cm_cols = _media_mod._ensure_subevent_schema(cur)
        if not cm_cols:
            cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
        ev_expr = "COALESCE(event_total_assets, 0)" if "event_total_assets" in cm_cols else "0"
        pm_expr = "COALESCE(parent_moment_name, '')" if "parent_moment_name" in cm_cols else "''"
        row_ev = cur.execute(
            f"SELECT {ev_expr}, {pm_expr} FROM curated_moments WHERE TRIM(LOWER(moment_name)) = ? LIMIT 1",
            (m_lc,),
        ).fetchone()
        if row_ev:
            if row_ev[0]:
                ev_db = int(row_ev[0])
            parent_lc = str(row_ev[1] or "").strip().lower()
        if "has_subevents" in cm_cols:
            for (u_nm,) in cur.execute(
                "SELECT TRIM(LOWER(moment_name)) FROM curated_moments WHERE COALESCE(has_subevents, 0) = 1"
            ).fetchall():
                if u_nm:
                    umbrella_lcs.add(u_nm)
    except sqlite3.OperationalError:
        pass

    other_org_aids: set[str] = set()
    try:
        for o_aid, o_alb_lc in cur.execute(
            """
            SELECT DISTINCT moaa.asset_id, LOWER(TRIM(moa.album_name))
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE moa.is_folder = 0
              AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
              AND LOWER(TRIM(COALESCE(moa.album_name, ''))) NOT IN ('', 'ignore', 'skippublishing', 'topscore excluded', 'highrated assets')
              AND LOWER(TRIM(moa.album_name)) != ?
            """,
            (m_lc,),
        ).fetchall():
            if not o_aid or not o_alb_lc:
                continue
            if o_alb_lc == parent_lc or o_alb_lc in umbrella_lcs:
                continue
            other_org_aids.add(o_aid)
    except sqlite3.OperationalError:
        pass

    pool_aids: set[str] = set()
    try:
        for (aid,) in cur.execute(
            """
            SELECT DISTINCT moaa.asset_id
            FROM media_organizer_album_assets moaa
            JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
            WHERE moa.is_folder = 0
              AND LOWER(TRIM(moa.album_name)) = ?
              AND LOWER(COALESCE(moa.parent_folder_name, 'moments')) IN ('moments', 'curated', 'published', 'tobecurated', 'memories', 'generic moments')
            """,
            (m_lc,),
        ).fetchall():
            if aid and aid not in other_org_aids:
                pool_aids.add(aid)
    except sqlite3.OperationalError:
        pass

    try:
        for (aid,) in cur.execute(
            """
            SELECT asset_id FROM assets
            WHERE TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) = ?
              AND COALESCE(removed_from_source, 0) = 0
            """,
            (m_lc,),
        ).fetchall():
            if aid and aid not in other_org_aids:
                pool_aids.add(aid)
    except sqlite3.OperationalError:
        pass

    try:
        for (aid,) in cur.execute(
            """
            SELECT DISTINCT mt.asset_id
            FROM moment_tags mt
            JOIN assets a ON a.asset_id = mt.asset_id
            WHERE mt.asset_id != ''
              AND TRIM(LOWER(mt.moment_name)) = ?
              AND COALESCE(a.removed_from_source, 0) = 0
            """,
            (m_lc,),
        ).fetchall():
            if aid and aid not in other_org_aids:
                pool_aids.add(aid)
    except sqlite3.OperationalError:
        pass

    return max(fallback_min, ev_db, len(pool_aids))


def _export_curated_originals_from_source(
    cur: sqlite3.Cursor, moment_name: str, selected_ids: list[str]
) -> tuple[bool, Optional[str]]:
    """Copy curated originals directly from All-Media.photoslibrary (read-only) to LaCie Curated/<moment_name>."""
    if not _media_mod.CURATED_LACIE_DIR.exists():
        return False, f"LaCie Curated directory not mounted: {_media_mod.CURATED_LACIE_DIR}"
    src_map = _resolve_source_originals_map(cur, selected_ids)
    if not src_map:
        return False, "Could not resolve original files from All-Media.photoslibrary"
    dest_dir = _media_mod.CURATED_LACIE_DIR / moment_name
    try:
        dest_dir.mkdir(parents=True, exist_ok=True)
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS moment_exports (
                asset_id TEXT,
                album_name TEXT,
                exported_filename TEXT,
                exported_at_utc TEXT,
                curation_stage TEXT DEFAULT 'curated',
                PRIMARY KEY (asset_id, album_name)
            )
            """
        )
        me_cols = {r[1] for r in cur.execute("PRAGMA table_info(moment_exports)").fetchall()}
        has_cur_stage = "curation_stage" in me_cols
        for aid, (src_file, orig_fn) in src_map.items():
            safe_fn = os.path.basename(orig_fn) or src_file.name
            target_file = dest_dir / safe_fn
            if not target_file.exists():
                shutil.copy2(src_file, target_file)
            try:
                if has_cur_stage:
                    cur.execute(
                        """
                        INSERT OR REPLACE INTO moment_exports (asset_id, album_name, exported_filename, exported_at_utc, curation_stage)
                        VALUES (?, ?, ?, datetime('now'), 'curated')
                        """,
                        (aid, moment_name, safe_fn),
                    )
                else:
                    cur.execute(
                        """
                        INSERT OR REPLACE INTO moment_exports (asset_id, album_name, exported_filename, exported_at_utc)
                        VALUES (?, ?, ?, datetime('now'))
                        """,
                        (aid, moment_name, safe_fn),
                    )
            except sqlite3.OperationalError:
                pass
        cur.execute(
            """
            UPDATE curated_moments
            SET memory_stage = CASE WHEN COALESCE(memory_stage, '') IN ('M450', 'M500') THEN memory_stage ELSE 'M400' END,
                last_pipeline_sync = datetime('now')
            WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
            """,
            (moment_name,),
        )
        try:
            _media_mod._sync_publishing_recommendation_for_moment(cur, moment_name)
        except Exception:
            pass
        return True, None
    except Exception as e:
        return False, str(e)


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
def create_moment_via_applescript(req: _media_mod.CreateMomentRequest):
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


