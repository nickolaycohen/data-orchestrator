"""Personal Library Branch (v4 Personal/[Moment] -> MBP Outbox) router & helpers."""

import contextlib
import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter()

from backend.routers.media_modules.media_core import (
    MEDIA_DB_PATH,
    _commit_with_retry,
    _iter_id_chunks,
    _open_rw_media_db,
    _planner_db_lock,
)
from backend.routers.media_modules import photos_sync
from backend.routers.media_modules.db_helpers import (
    ALL_MEDIA_PHOTOS_DB_PATH as AM_PHOTOS_DB_PATH,
    connect_all_media_photos_ro,
)

MBP_OUTBOX_ROOT = Path("/Volumes/nickolaycohen/Pictures/Personal Outbox")
LACIE_OUTBOX_ROOT = Path("/Volumes/LaCie/Media Organizer/Personal Outbox")
MBP_SSH_TARGET = os.environ.get("MBP_SSH_TARGET", "nickolaycohen@Nickolays-MacBook-Pro-2.local")
MBP_REMOTE_OUTBOX_PATH = os.environ.get("MBP_REMOTE_OUTBOX_PATH", "$HOME/Pictures/Personal Outbox")
PRIVATE_MBP_LIBRARY_PATH = Path(
    os.environ.get("PRIVATE_MBP_LIBRARY_PATH", "/Volumes/nickolaycohen/Pictures/Private.photoslibrary")
)


_SSH_PROBE_CACHE: dict[str, Any] = {"ts": 0.0, "online": False, "error": ""}
_SSH_PROBE_TTL_SEC = 20.0


def _resolve_outbox_root() -> Path:
    """Always stage into canonical local LaCie Outbox (unless PERSONAL_OUTBOX_ROOT overrides it)."""
    override = (os.environ.get("PERSONAL_OUTBOX_ROOT") or "").strip()
    if override:
        return Path(override)
    return LACIE_OUTBOX_ROOT


def _check_mbp_ssh_online(force_refresh: bool = False) -> tuple[bool, str]:
    """Fast cached SSH reachability check against MBP (never hangs summary requests)."""
    now = time.monotonic()
    if not force_refresh and (now - float(_SSH_PROBE_CACHE.get("ts") or 0.0)) < _SSH_PROBE_TTL_SEC:
        return bool(_SSH_PROBE_CACHE.get("online")), str(_SSH_PROBE_CACHE.get("error") or "")
    try:
        proc = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2", MBP_SSH_TARGET, "true"],
            capture_output=True,
            text=True,
            timeout=4,
        )
        if proc.returncode == 0:
            online, err = True, ""
        else:
            stderr_lc = (proc.stderr or "").lower()
            online, err = False, ("auth_required" if "permission denied" in stderr_lc else "offline")
    except Exception:
        online, err = False, "offline"
    _SSH_PROBE_CACHE["ts"] = now
    _SSH_PROBE_CACHE["online"] = online
    _SSH_PROBE_CACHE["error"] = err
    return online, err


def _pull_remote_json_file(remote_filename: str, local_dest: Path) -> tuple[bool, str]:
    """Fetch a JSON file from MBP_REMOTE_OUTBOX_PATH over SSH and atomically persist it locally."""
    safe_name = os.path.basename(remote_filename)
    remote_cmd = f'cat "{MBP_REMOTE_OUTBOX_PATH}/{safe_name}"'
    try:
        proc = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", MBP_SSH_TARGET, remote_cmd],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except Exception as exc:
        return False, str(exc)
    if proc.returncode != 0:
        err_txt = (proc.stderr or "").strip()
        if "no such file" in err_txt.lower():
            return False, "missing"
        return False, err_txt or f"SSH exit {proc.returncode}"
    raw = (proc.stdout or "").strip()
    if not raw:
        return False, "empty"
    try:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            return False, "invalid_json"
    except Exception as exc:
        return False, f"invalid_json: {exc}"
    try:
        local_dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = local_dest.with_suffix(local_dest.suffix + ".tmp")
        tmp.write_text(json.dumps(parsed, indent=2), encoding="utf-8")
        tmp.replace(local_dest)
    except Exception as exc:
        return False, f"write_failed: {exc}"
    return True, "ok"


def _read_cached_inventory_map(
    outbox_root: Path,
) -> tuple[int, dict[tuple[str, str], tuple[str, str]], set[str]]:
    """Read local personal_inventory.json cache into (count, {(fn_lc, dt_min): (uuid, album)}, {fn_lc})."""
    inv_path = outbox_root / "personal_inventory.json"
    if not inv_path.exists():
        return 0, {}, set()
    by_key: dict[tuple[str, str], tuple[str, str]] = {}
    filenames_lc: set[str] = set()
    try:
        inv_data = json.loads(inv_path.read_text(encoding="utf-8"))
        items = inv_data.get("items") or []
        for it in items:
            if not isinstance(it, dict):
                continue
            fn_lc = str(it.get("original_filename") or "").strip().lower()
            dt_m = str(it.get("date_created_min") or "").strip()
            pu = str(it.get("private_asset_uuid") or "").strip()
            al = str(it.get("album_name") or "").strip()
            if fn_lc:
                filenames_lc.add(fn_lc)
            if fn_lc and dt_m and pu:
                by_key.setdefault((fn_lc, dt_m), (pu, al))
        return int(inv_data.get("count") or len(items)), by_key, filenames_lc
    except Exception:
        return 0, {}, set()


def _scan_outbox_disk_files(outbox_root: Path) -> list[dict]:
    """Scan non-hidden, non-underscore album subfolders in outbox_root for physical media files."""
    if not outbox_root.exists() or not outbox_root.is_dir():
        return []
    found: list[dict] = []
    try:
        for sub in sorted(outbox_root.iterdir()):
            if not sub.is_dir() or sub.name.startswith(("_", ".")):
                continue
            for fpath in sorted(sub.iterdir()):
                if fpath.is_file() and not fpath.name.startswith("."):
                    found.append(
                        {
                            "album_name": sub.name,
                            "filename": fpath.name,
                            "relpath": f"{sub.name}/{fpath.name}",
                            "path": fpath,
                        }
                    )
    except OSError:
        return found
    return found


def _find_stranded_outbox_files(cur: sqlite3.Cursor, outbox_root: Path) -> list[dict]:
    """Return physical files sitting in outbox album folders that are not tracked as queued/exported."""
    disk_files = _scan_outbox_disk_files(outbox_root)
    if not disk_files:
        return []
    pending_paths: set[str] = set()
    pending_keys: set[tuple[str, str]] = set()
    for alb, st_path, orig_fn in cur.execute(
        """
        SELECT p.album_name, COALESCE(p.staged_path, ''), COALESCE(a.original_filename, '')
        FROM personal_library_routing p
        LEFT JOIN assets a ON a.asset_id = p.asset_id
        WHERE p.status IN ('queued', 'exported')
        """
    ).fetchall():
        alb_lc = str(alb or "").strip().lower()
        if st_path:
            try:
                pending_paths.add(str(Path(st_path).resolve()))
            except OSError:
                pending_paths.add(str(st_path))
            pending_keys.add((alb_lc, Path(str(st_path)).name.lower()))
        if orig_fn:
            pending_keys.add((alb_lc, str(orig_fn).strip().lower()))
    stranded: list[dict] = []
    for df in disk_files:
        try:
            r_str = str(df["path"].resolve())
        except OSError:
            r_str = str(df["path"])
        key = (df["album_name"].lower(), df["filename"].lower())
        if r_str not in pending_paths and key not in pending_keys:
            stranded.append(df)
    return stranded


def _archive_verified_local_files(
    outbox_root: Path,
    cur: sqlite3.Cursor,
    receipt_items: list[dict],
    inv_filenames_lc: set[str],
) -> int:
    """Move verified local Outbox files into _Imported/<Album>/ without deleting unverified files."""
    disk_files = _scan_outbox_disk_files(outbox_root)
    if not disk_files:
        return 0

    verified_keys: set[tuple[str, str]] = set()
    verified_paths: set[str] = set()
    for it in receipt_items or []:
        if not isinstance(it, dict):
            continue
        alb_lc = str(it.get("album_name") or "").strip().lower()
        fn_lc = str(it.get("filename") or "").strip().lower()
        if alb_lc and fn_lc:
            verified_keys.add((alb_lc, fn_lc))

    for st_path in cur.execute(
        """
        SELECT COALESCE(staged_path, '')
        FROM personal_library_routing
        WHERE status = 'imported' AND TRIM(COALESCE(staged_path, '')) != ''
        """
    ).fetchall():
        sp = str(st_path[0] or "").strip()
        if not sp:
            continue
        # Only archive DB-imported staged paths when receipt or inventory corroborates
        p = Path(sp)
        if p.name.lower() in inv_filenames_lc:
            try:
                verified_paths.add(str(p.resolve()))
            except OSError:
                verified_paths.add(sp)

    archived = 0
    touched_dirs: set[Path] = set()
    for df in disk_files:
        fpath: Path = df["path"]
        alb_name: str = df["album_name"]
        fn_lc = df["filename"].lower()
        try:
            r_str = str(fpath.resolve())
        except OSError:
            r_str = str(fpath)
        is_verified = (
            (alb_name.lower(), fn_lc) in verified_keys
            or fn_lc in inv_filenames_lc
            or r_str in verified_paths
        )
        if not is_verified:
            continue
        arch_dir = outbox_root / "_Imported" / alb_name
        try:
            arch_dir.mkdir(parents=True, exist_ok=True)
            dest = arch_dir / fpath.name
            if dest.exists():
                stem, ext = Path(fpath.name).stem, Path(fpath.name).suffix
                dest = arch_dir / f"{stem}_{int(time.time())}{ext}"
            shutil.move(str(fpath), str(dest))
            archived += 1
            touched_dirs.add(fpath.parent)
        except OSError:
            continue

    for d in touched_dirs:
        try:
            if d.is_dir() and d != outbox_root and not any(x for x in d.iterdir() if not x.name.startswith(".")):
                d.rmdir()
        except OSError:
            pass
    return archived


def _export_pending_queued_rows(cur: sqlite3.Cursor, outbox_root: Path) -> tuple[int, list[str]]:
    """Stage any DB rows marked queued (or exported with a missing local file) into outbox_root."""
    rows = cur.execute(
        """
        SELECT p.asset_id, p.album_name, p.status, COALESCE(p.staged_path, ''), COALESCE(a.original_filename, '')
        FROM personal_library_routing p
        LEFT JOIN assets a ON a.asset_id = p.asset_id
        WHERE p.status IN ('queued', 'exported')
        """
    ).fetchall()
    need_stage: list[tuple[str, str, str]] = []
    for aid, alb, st, st_path, orig_fn in rows:
        if not aid:
            continue
        if st == "queued" or not st_path or not Path(str(st_path)).is_file():
            need_stage.append((str(aid), _sanitize_album_name(str(alb or ""), fallback="Unsorted"), str(orig_fn or "")))
    if not need_stage:
        return 0, []

    orig_map = _resolve_originals_with_fallback(cur, [x[0] for x in need_stage])
    exported = 0
    missing: list[str] = []
    for aid, alb, orig_fn_db in need_stage:
        info = orig_map.get(aid)
        if not info:
            missing.append(orig_fn_db or aid)
            continue
        src_file, orig_fn = info
        dest = _stage_file_to_outbox(outbox_root, alb, aid, src_file, orig_fn or orig_fn_db)
        cur.execute(
            """
            UPDATE personal_library_routing
            SET status = 'exported',
                staged_path = ?,
                exported_at_utc = datetime('now')
            WHERE asset_id = ?
            """,
            (str(dest), aid),
        )
        exported += 1
    return exported, missing


class RoutePersonalAssetRequest(BaseModel):
    asset_id: str
    album_name: Optional[str] = None
    export_now: bool = True


class RoutePersonalMomentRequest(BaseModel):
    moment_name: str
    album_name: Optional[str] = None
    scope: str = "all"  # "all" | "curated"
    export_now: bool = True


class UnroutePersonalRequest(BaseModel):
    asset_ids: list[str] = []
    album_name: Optional[str] = None
    delete_staged_files: bool = True


class ReconcilePersonalRequest(BaseModel):
    album_name: Optional[str] = None
    mark_all_exported: bool = False
    sync_ssh: bool = True


class OpenPersonalOutboxRequest(BaseModel):
    album_name: Optional[str] = None


class PushPersonalMbpRequest(BaseModel):
    force: bool = False
    dry_run: bool = False


def _ensure_personal_routing_schema(cur: sqlite3.Cursor) -> None:
    """Idempotently create personal_library_routing table and index."""
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS personal_library_routing (
            asset_id TEXT PRIMARY KEY,
            album_name TEXT NOT NULL,
            source_moment TEXT,
            route_scope TEXT NOT NULL DEFAULT 'asset',
            status TEXT NOT NULL DEFAULT 'queued',
            staged_path TEXT,
            queued_at_utc TEXT NOT NULL DEFAULT (datetime('now')),
            exported_at_utc TEXT,
            imported_at_utc TEXT,
            notes TEXT
        )
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_personal_routing_album_status
        ON personal_library_routing(LOWER(album_name), status)
        """
    )


def _sanitize_album_name(name: Optional[str], fallback: str = "Unsorted") -> str:
    raw = re.sub(r'[/\\:\x00-\x1f]+', " ", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", raw).strip(" .")
    if not cleaned or cleaned.startswith("_"):
        return fallback
    return cleaned


def _safe_filename(orig_fn: str, src_file: Path, asset_id: str) -> str:
    base = os.path.basename((orig_fn or "").strip())
    base = re.sub(r'[|:/\\\x00-\x1f]+', "_", base).strip() or src_file.name
    if Path(base).suffix.lower() != src_file.suffix.lower() and src_file.suffix:
        base = f"{Path(base).stem or src_file.stem}{src_file.suffix}"
    return base or f"{asset_id}{src_file.suffix}"


def _resolve_originals_with_fallback(
    cur: sqlite3.Cursor, asset_ids: list[str]
) -> dict[str, tuple[Path, str]]:
    """Resolve source original file paths via media_organizer.db first, then All-Media Photos.sqlite."""
    clean_ids = list(dict.fromkeys((a or "").strip() for a in asset_ids if a and a.strip()))
    if not clean_ids:
        return {}
    found = photos_sync._resolve_source_originals_map(cur, clean_ids)
    missing = [aid for aid in clean_ids if aid not in found]
    if missing:
        c_am, resolved_am_db = connect_all_media_photos_ro(timeout=10)
        if c_am and resolved_am_db:
            am_orig_root = resolved_am_db.parent.parent / "originals"
            try:
                try:
                    for batch in _iter_id_chunks(missing, 500):
                        ph = ",".join("?" for _ in batch)
                        for zu, zdir, zfn, zofn in c_am.execute(
                            f"""
                            SELECT a.ZUUID, COALESCE(a.ZDIRECTORY, ''), COALESCE(a.ZFILENAME, ''),
                                   COALESCE(aaa.ZORIGINALFILENAME, a.ZFILENAME, '')
                            FROM ZASSET a
                            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = a.Z_PK
                            WHERE a.ZUUID IN ({ph})
                            """,
                            batch,
                        ).fetchall():
                            if zu and zdir and zfn:
                                cand = am_orig_root / str(zdir) / str(zfn)
                                if cand.exists():
                                    found[str(zu)] = (cand, str(zofn or zfn))
                finally:
                    c_am.close()
            except Exception:
                pass
    return found


def _stage_file_to_outbox(
    outbox_root: Path,
    album_name: str,
    asset_id: str,
    src_file: Path,
    orig_fn: str,
) -> Path:
    """Copy a source original read-only into <outbox_root>/<album_name>/ without clobbering distinct files."""
    alb_dir = outbox_root / album_name
    alb_dir.mkdir(parents=True, exist_ok=True)
    safe_fn = _safe_filename(orig_fn, src_file, asset_id)
    dest = alb_dir / safe_fn
    if dest.exists():
        try:
            if dest.stat().st_size == src_file.stat().st_size:
                return dest
        except OSError:
            pass
        stem = Path(safe_fn).stem
        ext = Path(safe_fn).suffix
        dest = alb_dir / f"{stem}_{asset_id[:8]}{ext}"
    shutil.copy2(src_file, dest)
    return dest


def _find_photos_album_join_table(cur: sqlite3.Cursor) -> tuple[str, str, str] | None:
    """Discover (table_name, albums_col, assets_col) for user album memberships in Photos.sqlite."""
    candidates = [
        r[0]
        for r in cur.execute(
            """
            SELECT name FROM sqlite_master
            WHERE type = 'table'
              AND name GLOB 'Z_[0-9]*ASSETS'
              AND name NOT LIKE '%KEY%'
              AND name NOT LIKE '%MEMOR%'
              AND name NOT LIKE '%SUGGEST%'
            ORDER BY name DESC
            """
        ).fetchall()
    ]
    for tbl in candidates:
        cols = [r[1] for r in cur.execute(f"PRAGMA table_info({tbl})").fetchall()]
        alb_col = next((c for c in cols if c.endswith("ALBUMS") and "FOK" not in c), None)
        ast_col = next((c for c in cols if c.endswith("ASSETS") and "FOK" not in c), None)
        if alb_col and ast_col:
            return tbl, alb_col, ast_col
    return None


def _read_private_library_inventory(
    priv_lib_path: Path,
) -> tuple[bool, int, dict[tuple[str, str], tuple[str, str]]]:
    """Read-only scan of MBP Private.photoslibrary (immutable=1). Never writes over SMB."""
    db_path = priv_lib_path / "database" / "Photos.sqlite"
    if not db_path.exists():
        return False, 0, {}
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro&immutable=1", uri=True, timeout=10)
        try:
            cur = conn.cursor()
            album_by_uuid: dict[str, str] = {}
            join_info = _find_photos_album_join_table(cur)
            if join_info:
                j_tbl, alb_col, ast_col = join_info
                try:
                    for zu, alb_title in cur.execute(
                        f"""
                        SELECT z.ZUUID, TRIM(alb.ZTITLE)
                        FROM {j_tbl} ja
                        JOIN ZGENERICALBUM alb ON alb.Z_PK = ja.{alb_col}
                        JOIN ZASSET z ON z.Z_PK = ja.{ast_col}
                        WHERE COALESCE(alb.ZTRASHEDSTATE, 0) = 0
                          AND COALESCE(z.ZTRASHEDSTATE, 0) = 0
                          AND alb.ZKIND = 2
                          AND TRIM(COALESCE(alb.ZTITLE, '')) != ''
                        """
                    ).fetchall():
                        if zu and alb_title and str(zu) not in album_by_uuid:
                            album_by_uuid[str(zu).split("/")[0]] = str(alb_title)
                except sqlite3.OperationalError:
                    pass

            rows = cur.execute(
                """
                SELECT
                    z.ZUUID,
                    COALESCE(aaa.ZORIGINALFILENAME, z.ZFILENAME, '') AS orig_fn,
                    substr(datetime(z.ZDATECREATED + 978307200, 'unixepoch'), 1, 16) AS dt_min
                FROM ZASSET z
                LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
                WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0
                  AND z.ZUUID IS NOT NULL
                """
            ).fetchall()
            items_by_key: dict[tuple[str, str], tuple[str, str]] = {}
            for zu, orig_fn, dt_min in rows:
                cu = str(zu or "").strip().split("/")[0]
                fn_lc = str(orig_fn or "").strip().lower()
                dt_s = str(dt_min or "").strip()
                if cu and fn_lc and dt_s:
                    items_by_key.setdefault((fn_lc, dt_s), (cu, album_by_uuid.get(cu, "")))
            return True, len(rows), items_by_key
        finally:
            conn.close()
    except Exception:
        return False, 0, {}


_MBP_IMPORTER_SCRIPT = '''#!/usr/bin/env python3
"""Zero-dependency MacBook Pro importer for Personal Outbox -> Personal/[Album] in Apple Photos.

Run on the MacBook Pro while Private.photoslibrary (or Personal.photoslibrary) is open in Photos.app:
    python3 import_to_personal_photos.py
Options:
    --force             Skip active Photos library guard check
    --dry-run           Preview albums & files without modifying Photos.app
    --export-inventory  Write personal_inventory.json from local Private.photoslibrary
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

OUTBOX_ROOT = Path(__file__).resolve().parent
MANIFEST_PATH = OUTBOX_ROOT / "manifest.json"
RECEIPT_PATH = OUTBOX_ROOT / "imported_receipt.json"
INVENTORY_PATH = OUTBOX_ROOT / "personal_inventory.json"
IMPORTED_ARCHIVE_ROOT = OUTBOX_ROOT / "_Imported"
DEFAULT_LOCAL_LIBRARIES = [
    Path.home() / "Pictures" / "Private.photoslibrary",
    Path.home() / "Pictures" / "Personal.photoslibrary",
]

APPLESCRIPT_IMPORT = r"""
on run argv
    set folderName to item 1 of argv
    set albumName to item 2 of argv
    set existingCount to (item 3 of argv) as integer
    set existingUuids to {}
    if existingCount > 0 then
        set existingUuids to items 4 thru (3 + existingCount) of argv
    end if
    set filesStart to 4 + existingCount
    set importEntries to {}
    set importErrors to {}
    if (count of argv) >= filesStart then
        repeat with pPath in (items filesStart thru (count of argv) of argv)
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
        if not (exists folder folderName) then
            make new folder named folderName
        end if
        set pFolder to folder folderName
        if not (exists album albumName of pFolder) then
            make new album named albumName at pFolder
        end if
        set targetAlbum to album albumName of pFolder

        set linkedIds to {}
        if (count of existingUuids) > 0 then
            set itemsToAdd to {}
            repeat with uItem in existingUuids
                set uStr to uItem as string
                try
                    set mItem to media item id (uStr & "/L0/001")
                    copy mItem to end of itemsToAdd
                    copy uStr to end of linkedIds
                on error
                    try
                        set mItem to media item id uStr
                        copy mItem to end of itemsToAdd
                        copy uStr to end of linkedIds
                    end try
                end try
            end repeat
            if (count of itemsToAdd) > 0 then
                add itemsToAdd to targetAlbum
            end if
        end if

        set importedPairs to {}
        repeat with entryPair in importEntries
            set pStr to (item 1 of entryPair) as string
            set fAlias to item 2 of entryPair
            try
                set impRes to import {fAlias} into targetAlbum without skip check duplicates
                if (count of impRes) > 0 then
                    set newId to (id of (item 1 of impRes)) as string
                    copy (pStr & ":::" & newId) to end of importedPairs
                else
                    copy (pStr & ":::DUPLICATE_OR_SKIPPED") to end of importedPairs
                end if
            on error errMsg number errNum
                copy (pStr & "::ERR(" & (errNum as string) & "):" & errMsg) to end of importErrors
            end try
        end repeat
    end tell

    set oldDelim to AppleScript's text item delimiters
    set AppleScript's text item delimiters to "@@ITEM@@"
    set okStr to importedPairs as string
    set linkStr to linkedIds as string
    set errStr to importErrors as string
    set AppleScript's text item delimiters to oldDelim
    return okStr & "@@FIELD@@" & errStr & "@@FIELD@@" & linkStr
end run
"""


def _get_running_photos_library() -> tuple[bool, str]:
    try:
        pids_proc = subprocess.run(["pgrep", "-x", "Photos"], capture_output=True, text=True, timeout=5)
        pids = [p.strip() for p in pids_proc.stdout.splitlines() if p.strip().isdigit()]
        if not pids:
            return False, ""
        proc = subprocess.run(["lsof", "-p", ",".join(pids)], capture_output=True, text=True, timeout=5)
        for line in proc.stdout.splitlines():
            if ".photoslibrary" in line:
                return True, line.strip()
        return True, ""
    except Exception:
        return False, ""


def _get_default_photos_library_pref() -> str:
    for cmd in (
        ["defaults", "read", "com.apple.Photos", "IPXDefaultLibraryURL"],
        [
            "defaults",
            "read",
            str(Path.home() / "Library/Containers/com.apple.Photos/Data/Library/Preferences/com.apple.Photos.plist"),
            "IPXDefaultLibraryURL",
        ],
    ):
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
            if proc.returncode == 0 and proc.stdout.strip():
                return proc.stdout.strip()
        except Exception:
            pass
    return ""


def _detect_photos_library() -> str:
    running, lib = _get_running_photos_library()
    if running and lib:
        return lib
    return _get_default_photos_library_pref()


def _resolve_local_library_db(detected: str) -> Optional[Path]:
    for cand in DEFAULT_LOCAL_LIBRARIES:
        db = cand / "database" / "Photos.sqlite"
        if db.exists():
            return db
    if "file://" in detected:
        raw = detected.split("file://", 1)[1].strip().rstrip("/")
        cand_db = Path(raw.replace("%20", " ")) / "database" / "Photos.sqlite"
        if cand_db.exists():
            return cand_db
    return None


def _load_local_inventory(db_path: Optional[Path]) -> tuple[dict[tuple[str, str], str], list[dict]]:
    if not db_path or not db_path.exists():
        return {}, []
    by_key: dict[tuple[str, str], str] = {}
    records: list[dict] = []
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro&immutable=1", uri=True, timeout=10)
        try:
            cur = conn.cursor()
            rows = cur.execute(
                """
                SELECT
                    z.ZUUID,
                    COALESCE(aaa.ZORIGINALFILENAME, z.ZFILENAME, '') AS orig_fn,
                    substr(datetime(z.ZDATECREATED + 978307200, 'unixepoch'), 1, 16) AS dt_min
                FROM ZASSET z
                LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
                WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND z.ZUUID IS NOT NULL
                """
            ).fetchall()
            for zu, orig_fn, dt_min in rows:
                cu = str(zu or "").strip().split("/")[0]
                fn = str(orig_fn or "").strip()
                dt = str(dt_min or "").strip()
                if cu and fn and dt:
                    by_key.setdefault((fn.lower(), dt), cu)
                    records.append(
                        {
                            "private_asset_uuid": cu,
                            "original_filename": fn,
                            "date_created_min": dt,
                            "album_name": "",
                        }
                    )
        finally:
            conn.close()
    except Exception as exc:
        print(f"Warning: could not read local library DB {db_path}: {exc}")
    return by_key, records


def _load_receipt() -> dict:
    if RECEIPT_PATH.exists():
        try:
            data = json.loads(RECEIPT_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("items"), list):
                return data
        except Exception:
            pass
    return {"updated_at_utc": "", "items": []}


def _save_receipt(receipt: dict) -> None:
    receipt["updated_at_utc"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    tmp = RECEIPT_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(receipt, indent=2), encoding="utf-8")
    tmp.replace(RECEIPT_PATH)


def _write_inventory_file(local_db: Optional[Path]) -> int:
    _by_key, inv_records = _load_local_inventory(local_db)
    if not inv_records:
        return 0
    payload = {
        "exported_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
        "library_db": str(local_db),
        "count": len(inv_records),
        "items": inv_records,
    }
    tmp = INVENTORY_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(INVENTORY_PATH)
    return len(inv_records)


def _collect_albums() -> dict[str, list[dict]]:
    by_album: dict[str, list[dict]] = {}
    seen_paths: set[str] = set()
    if MANIFEST_PATH.exists():
        try:
            manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
            for item in manifest.get("items", []):
                alb = (item.get("album_name") or "Unsorted").strip()
                rel = item.get("staged_relpath") or ""
                if not rel:
                    continue
                fpath = OUTBOX_ROOT / rel
                if fpath.is_file():
                    resolved_str = str(fpath.resolve())
                    if resolved_str in seen_paths:
                        continue
                    seen_paths.add(resolved_str)
                    by_album.setdefault(alb, []).append(
                        {
                            "asset_id": item.get("asset_id") or "",
                            "album_name": alb,
                            "filename": item.get("original_filename") or fpath.name,
                            "date_created_min": str(item.get("date_created_utc") or "")[:16],
                            "path": fpath,
                        }
                    )
        except Exception as exc:
            print(f"Warning: could not parse manifest.json ({exc}); falling back to directory scan.")
    # Always merge any additional/stranded files sitting directly in album subfolders
    for sub in sorted(OUTBOX_ROOT.iterdir()):
        if not sub.is_dir() or sub.name.startswith(("_", ".")):
            continue
        for fpath in sorted(sub.iterdir()):
            if fpath.is_file() and not fpath.name.startswith("."):
                resolved_str = str(fpath.resolve())
                if resolved_str in seen_paths:
                    continue
                seen_paths.add(resolved_str)
                by_album.setdefault(sub.name, []).append(
                    {
                        "asset_id": "",
                        "album_name": sub.name,
                        "filename": fpath.name,
                        "date_created_min": "",
                        "path": fpath,
                    }
                )
    return by_album


def main() -> int:
    parser = argparse.ArgumentParser(description="Import Personal Outbox into Apple Photos Personal/[Album].")
    parser.add_argument("--force", action="store_true", help="Skip active Photos library guard check")
    parser.add_argument("--dry-run", action="store_true", help="List files without importing")
    parser.add_argument("--export-inventory", action="store_true", help="Write personal_inventory.json from local Private.photoslibrary")
    args = parser.parse_args()

    is_running, running_lib = _get_running_photos_library()
    detected = running_lib if (is_running and running_lib) else _get_default_photos_library_pref()
    detected_lc = detected.lower()
    if any(bad in detected_lc for bad in ("all-media.photoslibrary", "media organizer.photoslibrary")):
        print(f"ABORTED: Wrong Photos library active ({detected}). Switch Photos.app to Private.photoslibrary first.")
        return 1

    if not is_running and not args.dry_run and not args.export_inventory:
        target_lib = next((cand for cand in DEFAULT_LOCAL_LIBRARIES if (cand / "database" / "Photos.sqlite").exists()), None)
        if target_lib is not None:
            print(f"Photos.app is not running — opening {target_lib.name}...")
            subprocess.Popen(["open", "-a", "Photos", str(target_lib)])
            for _ in range(15):
                time.sleep(1)
                is_running, running_lib = _get_running_photos_library()
                r_lc = (running_lib or "").lower()
                if any(bad in r_lc for bad in ("all-media.photoslibrary", "media organizer.photoslibrary")):
                    print(f"ABORTED: Wrong Photos library opened ({running_lib}).")
                    return 1
                if is_running and any(ok in r_lc for ok in ("private.photoslibrary", "personal.photoslibrary")):
                    detected = running_lib
                    detected_lc = r_lc
                    break

    local_db = _resolve_local_library_db(detected)
    inv_by_key, inv_records = _load_local_inventory(local_db)

    if args.export_inventory:
        if not inv_records:
            print("Could not locate local Private.photoslibrary/database/Photos.sqlite to export inventory.")
            return 1
        written = _write_inventory_file(local_db)
        print(f"Exported {written} inventory item(s) to {INVENTORY_PATH}")
        return 0

    if not args.force and not args.dry_run and not any(ok in detected_lc for ok in ("private.photoslibrary", "personal.photoslibrary")):
        print(f"Detected Photos library preference: {detected or '(unknown)'}")
        if not sys.stdin.isatty():
            print("ABORTED: Open Private.photoslibrary in Photos.app on the MacBook Pro and retry (or pass --force).")
            return 1
        ans = input("Confirm Private.photoslibrary is currently open in Photos.app [y/N]: ").strip().lower()
        if ans not in ("y", "yes"):
            print("Cancelled.")
            return 1

    albums = _collect_albums()
    if not albums:
        print("Personal Outbox is empty — nothing to import.")
        return 0

    total_files = sum(len(v) for v in albums.values())
    print(f"Found {total_files} file(s) across {len(albums)} Personal album(s). Local library index: {len(inv_by_key)} items.")
    if args.dry_run:
        for alb, items in albums.items():
            matched = sum(1 for it in items if (it["filename"].lower(), it["date_created_min"]) in inv_by_key)
            print(f"  Personal/{alb}: {len(items)} file(s) ({matched} already in Private.photoslibrary -> will link)")
        return 0

    receipt = _load_receipt()
    seen_receipt = {(r.get("asset_id"), r.get("album_name"), r.get("filename")) for r in receipt["items"]}
    imported_cnt = 0
    linked_cnt = 0
    error_cnt = 0

    def _archive_item(alb_nm: str, meta: dict, priv_uuid: str) -> None:
        arch_dir = IMPORTED_ARCHIVE_ROOT / alb_nm
        arch_dir.mkdir(parents=True, exist_ok=True)
        dest_arch = arch_dir / meta["path"].name
        try:
            shutil.move(str(meta["path"]), str(dest_arch))
        except Exception:
            pass
        key = (meta["asset_id"], alb_nm, meta["filename"])
        if key not in seen_receipt:
            seen_receipt.add(key)
            receipt["items"].append(
                {
                    "asset_id": meta["asset_id"],
                    "album_name": alb_nm,
                    "filename": meta["filename"],
                    "personal_asset_uuid": priv_uuid,
                    "imported_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
                }
            )

    for alb, items in albums.items():
        existing_items: list[tuple[str, dict]] = []
        new_items: list[dict] = []
        for it in items:
            match_uuid = inv_by_key.get((it["filename"].lower(), it["date_created_min"])) if it["date_created_min"] else None
            if match_uuid:
                existing_items.append((match_uuid, it))
            else:
                new_items.append(it)

        path_map = {str(it["path"].resolve()): it for it in new_items}
        existing_uuids = [u for u, _ in existing_items]
        new_paths = [str(it["path"].resolve()) for it in new_items]

        path_chunks = [new_paths[i : i + 12] for i in range(0, len(new_paths), 12)] or [[]]
        for b_idx, p_chunk in enumerate(path_chunks):
            u_arg = existing_uuids if b_idx == 0 else []
            proc = subprocess.run(
                ["osascript", "-", "Personal", alb, str(len(u_arg)), *u_arg, *p_chunk],
                input=APPLESCRIPT_IMPORT,
                capture_output=True,
                text=True,
                timeout=240,
            )
            if proc.returncode != 0:
                print(f"❌ AppleScript error on Personal/{alb}: {proc.stderr.strip() or proc.stdout.strip()}")
                error_cnt += len(p_chunk) + len(u_arg)
                continue
            out = (proc.stdout or "").strip()
            parts = out.split("@@FIELD@@")
            ok_raw = parts[0] if parts else ""
            err_raw = parts[1] if len(parts) > 1 else ""
            link_raw = parts[2] if len(parts) > 2 else ""

            linked_set = {x.strip() for x in link_raw.split("@@ITEM@@") if x.strip()}
            if b_idx == 0 and existing_items:
                for ex_uuid, ex_meta in existing_items:
                    if ex_uuid in linked_set:
                        _archive_item(alb, ex_meta, ex_uuid)
                        linked_cnt += 1

            for pair in ok_raw.split("@@ITEM@@"):
                if ":::" not in pair:
                    continue
                p_str, new_id = pair.split(":::", 1)
                meta = path_map.get(p_str) or path_map.get(str(Path(p_str).resolve()))
                if not meta:
                    continue
                _archive_item(alb, meta, new_id.strip().split("/")[0])
                imported_cnt += 1
            for err_item in err_raw.split("@@ITEM@@"):
                if err_item.strip():
                    print(f"  ⚠️ {err_item.strip()}")
                    error_cnt += 1
        _save_receipt(receipt)
        alb_dir = OUTBOX_ROOT / alb
        try:
            if alb_dir.is_dir() and not any(x for x in alb_dir.iterdir() if not x.name.startswith(".")):
                alb_dir.rmdir()
        except OSError:
            pass

    try:
        _write_inventory_file(local_db)
    except Exception:
        pass

    print(f"Done: {imported_cnt} imported, {linked_cnt} existing linked into Personal/[Album], {error_cnt} error(s). Receipt: {RECEIPT_PATH}")
    return 0 if error_cnt == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
'''


def _outbox_parent_mounted(outbox_root: Path) -> bool:
    """Return True if the outbox root or its parent directory exists (drive is mounted)."""
    return outbox_root.exists() or outbox_root.parent.exists()


def _write_outbox_manifest_and_importer(cur: sqlite3.Cursor, outbox_root: Path) -> bool:
    """Regenerate manifest.json and import_to_personal_photos.py inside outbox_root when drive is mounted."""
    if not _outbox_parent_mounted(outbox_root):
        return False
    outbox_root.mkdir(parents=True, exist_ok=True)
    rows = cur.execute(
        """
        SELECT
            p.asset_id,
            p.album_name,
            COALESCE(p.source_moment, ''),
            p.route_scope,
            p.status,
            COALESCE(p.staged_path, ''),
            COALESCE(p.exported_at_utc, ''),
            COALESCE(a.original_filename, ''),
            COALESCE(a.date_created_utc, '')
        FROM personal_library_routing p
        LEFT JOIN assets a ON a.asset_id = p.asset_id
        WHERE p.status IN ('queued', 'exported')
        ORDER BY LOWER(p.album_name) ASC, p.queued_at_utc DESC
        """
    ).fetchall()

    items: list[dict] = []
    albums_summary: dict[str, int] = {}
    for aid, alb, src_mom, r_scope, st, st_path, exp_utc, orig_fn, dt_utc in rows:
        rel_path = ""
        if st_path:
            try:
                rel_path = str(Path(st_path).relative_to(outbox_root))
            except ValueError:
                rel_path = f"{alb}/{Path(st_path).name}"
        elif orig_fn:
            rel_path = f"{alb}/{orig_fn}"
        items.append(
            {
                "asset_id": str(aid),
                "album_name": str(alb),
                "source_moment": str(src_mom),
                "route_scope": str(r_scope),
                "status": str(st),
                "staged_relpath": rel_path,
                "exported_at_utc": str(exp_utc),
                "original_filename": str(orig_fn),
                "date_created_utc": str(dt_utc),
            }
        )
        albums_summary[str(alb)] = albums_summary.get(str(alb), 0) + 1

    manifest = {
        "outbox_root": str(outbox_root),
        "target_library": "Private.photoslibrary (MBP)",
        "target_folder": "Personal",
        "total_pending": len(items),
        "albums": albums_summary,
        "items": items,
    }
    manifest_path = outbox_root / "manifest.json"
    tmp_manifest = outbox_root / "manifest.json.tmp"
    tmp_manifest.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    tmp_manifest.replace(manifest_path)

    importer_path = outbox_root / "import_to_personal_photos.py"
    tmp_importer = outbox_root / "import_to_personal_photos.py.tmp"
    tmp_importer.write_text(_MBP_IMPORTER_SCRIPT, encoding="utf-8")
    os.chmod(tmp_importer, 0o755)
    tmp_importer.replace(importer_path)
    return True


def _invalidate_caches() -> None:
    try:
        from backend.routers.media_modules.all_groupings import _invalidate_all_groupings_cache

        _invalidate_all_groupings_cache(invalidate_top_rated=True)
    except Exception:
        pass


def _count_pending_receipt_items(cur: sqlite3.Cursor, outbox_root: Path) -> int:
    receipt_path = outbox_root / "imported_receipt.json"
    if not receipt_path.exists():
        return 0
    try:
        data = json.loads(receipt_path.read_text(encoding="utf-8"))
        items = data.get("items") or []
        cand_ids = {str(x.get("asset_id") or "").strip() for x in items if x.get("asset_id")}
        if not cand_ids:
            return 0
        existing = {
            r[0]
            for r in cur.execute(
                "SELECT asset_id FROM personal_library_routing WHERE status != 'imported'"
            ).fetchall()
        }
        return len(cand_ids & existing)
    except Exception:
        return 0


@router.get("/personal/summary")
def get_personal_summary(probe_ssh: bool = True, force_probe: bool = False):
    """Return Personal Library Branch (Outbox) summary, SSH reachability & stranded file info."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    conn = sqlite3.connect(str(MEDIA_DB_PATH), timeout=20)
    try:
        cur = conn.cursor()
        _ensure_personal_routing_schema(cur)
        conn.commit()
        rows = cur.execute(
            """
            SELECT
                album_name,
                COUNT(*) AS total_cnt,
                SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_cnt,
                SUM(CASE WHEN status = 'exported' THEN 1 ELSE 0 END) AS exported_cnt,
                SUM(CASE WHEN status = 'imported' THEN 1 ELSE 0 END) AS imported_cnt,
                MAX(COALESCE(imported_at_utc, exported_at_utc, queued_at_utc)) AS latest_at
            FROM personal_library_routing
            GROUP BY LOWER(TRIM(album_name))
            ORDER BY latest_at DESC, LOWER(album_name) ASC
            """
        ).fetchall()
        albums = [
            {
                "album_name": str(r[0]),
                "total_count": int(r[1] or 0),
                "queued_count": int(r[2] or 0),
                "exported_count": int(r[3] or 0),
                "imported_count": int(r[4] or 0),
                "latest_at": str(r[5] or ""),
            }
            for r in rows
        ]
        outbox_root = _resolve_outbox_root()
        outbox_location = (
            "lacie"
            if outbox_root == LACIE_OUTBOX_ROOT
            else ("mbp" if outbox_root == MBP_OUTBOX_ROOT else "custom")
        )
        pending_receipt = _count_pending_receipt_items(cur, outbox_root)
        stranded = _find_stranded_outbox_files(cur, outbox_root)
        queued_cnt = sum(a["queued_count"] for a in albums)
        exported_cnt = sum(a["exported_count"] for a in albums)
        imported_cnt = sum(a["imported_count"] for a in albums)

        mbp_ssh_online, mbp_ssh_error = (
            _check_mbp_ssh_online(force_refresh=force_probe) if probe_ssh else (False, "")
        )

        priv_db = PRIVATE_MBP_LIBRARY_PATH / "database" / "Photos.sqlite"
        mbp_online = False
        mbp_assets = 0
        mbp_inventory_source = "none"
        if priv_db.exists():
            try:
                c_pr = sqlite3.connect(f"file:{priv_db}?mode=ro&immutable=1", uri=True, timeout=5)
                try:
                    mbp_assets = int(
                        c_pr.execute("SELECT COUNT(*) FROM ZASSET WHERE COALESCE(ZTRASHEDSTATE, 0) = 0").fetchone()[0]
                        or 0
                    )
                    mbp_online = True
                    mbp_inventory_source = "smb"
                finally:
                    c_pr.close()
            except Exception:
                pass
        if not mbp_online:
            cached_cnt, _cached_map, _cached_fns = _read_cached_inventory_map(outbox_root)
            if cached_cnt > 0:
                mbp_assets = cached_cnt
                mbp_inventory_source = "inventory_cache"

        return {
            "ok": True,
            "outbox_root": str(outbox_root),
            "outbox_location": outbox_location,
            "outbox_exists": _outbox_parent_mounted(outbox_root),
            "outbox_on_mbp": outbox_root == MBP_OUTBOX_ROOT,
            "mbp_ssh_target": MBP_SSH_TARGET,
            "mbp_ssh_online": mbp_ssh_online,
            "mbp_ssh_error": mbp_ssh_error,
            "mbp_library_path": str(PRIVATE_MBP_LIBRARY_PATH),
            "mbp_library_online": mbp_online,
            "mbp_library_assets": mbp_assets,
            "mbp_inventory_source": mbp_inventory_source,
            "total_assets": sum(a["total_count"] for a in albums),
            "queued_count": queued_cnt,
            "exported_count": exported_cnt,
            "imported_count": imported_cnt,
            "pending_push_count": queued_cnt + exported_cnt + len(stranded),
            "stranded_files_count": len(stranded),
            "stranded_files": [
                {"album_name": f["album_name"], "filename": f["filename"], "relpath": f["relpath"]}
                for f in stranded[:20]
            ],
            "receipt_pending_count": pending_receipt,
            "albums": albums,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        conn.close()


@router.post("/personal/route-asset")
def route_asset_to_personal(req: RoutePersonalAssetRequest):
    """Route a single asset off v4 into Personal/[Album] (MBP Outbox)."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}

    try:
        with _planner_db_lock(f"Route Asset to Personal: {aid}"), contextlib.closing(
            _open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_personal_routing_schema(cur)
            row = cur.execute(
                "SELECT COALESCE(MomentsAlbumName, ''), COALESCE(original_filename, '') FROM assets WHERE asset_id = ? LIMIT 1",
                (aid,),
            ).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            src_moment = str(row[0] or "").strip()
            orig_fn_db = str(row[1] or "").strip()
            target_album = _sanitize_album_name(req.album_name or src_moment, fallback="Unsorted")

            status = "queued"
            staged_path = None
            exported_at_sql = "NULL"
            export_warning = None

            outbox_root = _resolve_outbox_root()
            if req.export_now:
                if not _outbox_parent_mounted(outbox_root):
                    export_warning = f"Outbox parent '{outbox_root.parent}' is offline; saved as queued."
                else:
                    orig_map = _resolve_originals_with_fallback(cur, [aid])
                    info = orig_map.get(aid)
                    if not info:
                        export_warning = "Source original file not found in All-Media; saved as queued."
                    else:
                        src_file, orig_fn = info
                        dest = _stage_file_to_outbox(
                            outbox_root, target_album, aid, src_file, orig_fn or orig_fn_db
                        )
                        staged_path = str(dest)
                        status = "exported"
                        exported_at_sql = "datetime('now')"

            cur.execute(
                f"""
                INSERT INTO personal_library_routing
                    (asset_id, album_name, source_moment, route_scope, status, staged_path, queued_at_utc, exported_at_utc)
                VALUES (?, ?, ?, 'asset', ?, ?, datetime('now'), {exported_at_sql})
                ON CONFLICT(asset_id) DO UPDATE SET
                    album_name = excluded.album_name,
                    source_moment = COALESCE(NULLIF(excluded.source_moment, ''), personal_library_routing.source_moment),
                    route_scope = 'asset',
                    status = excluded.status,
                    staged_path = COALESCE(excluded.staged_path, personal_library_routing.staged_path),
                    exported_at_utc = CASE WHEN excluded.status = 'exported' THEN datetime('now') ELSE personal_library_routing.exported_at_utc END
                """,
                (aid, target_album, src_moment, status, staged_path),
            )
            _commit_with_retry(conn)
            _write_outbox_manifest_and_importer(cur, outbox_root)
            _invalidate_caches()
            return {
                "ok": True,
                "asset_id": aid,
                "album_name": target_album,
                "source_moment": src_moment,
                "status": status,
                "staged_path": staged_path,
                "outbox_root": str(outbox_root),
                "warning": export_warning,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/personal/route-moment")
def route_moment_to_personal(req: RoutePersonalMomentRequest):
    """Route an entire Moment (or its Curated subset) into Personal/[Album] (MBP Outbox)."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    m_name = (req.moment_name or "").strip()
    if not m_name:
        return {"ok": False, "error": "moment_name is required"}

    target_album = _sanitize_album_name(req.album_name or m_name, fallback="Unsorted")
    scope_mode = "curated" if (req.scope or "").strip().lower() == "curated" else "all"

    try:
        with _planner_db_lock(f"Route Moment to Personal: {m_name}"), contextlib.closing(
            _open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_personal_routing_schema(cur)

            if scope_mode == "curated":
                rows = cur.execute(
                    """
                    SELECT DISTINCT a.asset_id, COALESCE(a.original_filename, '')
                    FROM assets a
                    LEFT JOIN media_organizer_album_assets moaa ON moaa.asset_id = a.asset_id
                    LEFT JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE COALESCE(a.removed_from_source, 0) = 0
                      AND (
                          LOWER(TRIM(COALESCE(a.curated_album, ''))) = LOWER(TRIM(?))
                          OR (
                              COALESCE(moa.is_folder, 0) = 0
                              AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) IN ('curated', 'published')
                              AND LOWER(TRIM(COALESCE(moa.album_name, ''))) = LOWER(TRIM(?))
                          )
                      )
                    """,
                    (m_name, m_name),
                ).fetchall()
                if not rows:
                    scope_mode = "all"

            if scope_mode == "all":
                rows = cur.execute(
                    """
                    SELECT DISTINCT a.asset_id, COALESCE(a.original_filename, '')
                    FROM assets a
                    LEFT JOIN media_organizer_album_assets moaa ON moaa.asset_id = a.asset_id
                    LEFT JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE COALESCE(a.removed_from_source, 0) = 0
                      AND (
                          LOWER(TRIM(COALESCE(a.MomentsAlbumName, ''))) = LOWER(TRIM(?))
                          OR LOWER(TRIM(COALESCE(a.curated_album, ''))) = LOWER(TRIM(?))
                          OR (
                              COALESCE(moa.is_folder, 0) = 0
                              AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) NOT IN ('ignore', 'printout')
                              AND LOWER(TRIM(COALESCE(moa.album_name, ''))) = LOWER(TRIM(?))
                          )
                      )
                    """,
                    (m_name, m_name, m_name),
                ).fetchall()

            asset_pairs = [(str(r[0]), str(r[1] or "")) for r in rows if r and r[0]]
            if not asset_pairs:
                return {"ok": False, "error": f"No active assets found for Moment '{m_name}'"}

            # Filter out assets marked Ignore
            all_ids = [aid for aid, _ in asset_pairs]
            ignored_ids: set[str] = set()
            for batch in _iter_id_chunks(all_ids, 800):
                ph = ",".join("?" for _ in batch)
                for (ig_id,) in cur.execute(
                    f"""
                    SELECT DISTINCT moaa.asset_id
                    FROM media_organizer_album_assets moaa
                    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
                    WHERE moaa.asset_id IN ({ph})
                      AND COALESCE(moa.is_folder, 0) = 0
                      AND LOWER(TRIM(COALESCE(moa.album_name, ''))) = 'ignore'
                    """,
                    batch,
                ).fetchall():
                    if ig_id:
                        ignored_ids.add(str(ig_id))
            asset_pairs = [(aid, fn) for aid, fn in asset_pairs if aid not in ignored_ids]
            all_ids = [aid for aid, _ in asset_pairs]

            already_imported: set[str] = set()
            for batch in _iter_id_chunks(all_ids, 800):
                ph = ",".join("?" for _ in batch)
                for (imp_id,) in cur.execute(
                    f"SELECT asset_id FROM personal_library_routing WHERE asset_id IN ({ph}) AND status = 'imported'",
                    batch,
                ).fetchall():
                    if imp_id:
                        already_imported.add(str(imp_id))

            outbox_root = _resolve_outbox_root()
            outbox_mounted = _outbox_parent_mounted(outbox_root)
            orig_map = (
                _resolve_originals_with_fallback(cur, [aid for aid in all_ids if aid not in already_imported])
                if (req.export_now and outbox_mounted)
                else {}
            )

            routed_count = 0
            exported_count = 0
            skipped_existing = len(already_imported)
            missing_originals: list[str] = []

            for aid, orig_fn_db in asset_pairs:
                if aid in already_imported:
                    continue
                status = "queued"
                staged_path = None
                if req.export_now and outbox_mounted:
                    info = orig_map.get(aid)
                    if info:
                        src_file, orig_fn = info
                        dest = _stage_file_to_outbox(
                            outbox_root, target_album, aid, src_file, orig_fn or orig_fn_db
                        )
                        staged_path = str(dest)
                        status = "exported"
                        exported_count += 1
                    else:
                        missing_originals.append(orig_fn_db or aid)

                cur.execute(
                    """
                    INSERT INTO personal_library_routing
                        (asset_id, album_name, source_moment, route_scope, status, staged_path, queued_at_utc, exported_at_utc)
                    VALUES (?, ?, ?, 'moment', ?, ?, datetime('now'), CASE WHEN ? = 'exported' THEN datetime('now') ELSE NULL END)
                    ON CONFLICT(asset_id) DO UPDATE SET
                        album_name = excluded.album_name,
                        source_moment = COALESCE(NULLIF(excluded.source_moment, ''), personal_library_routing.source_moment),
                        route_scope = 'moment',
                        status = excluded.status,
                        staged_path = COALESCE(excluded.staged_path, personal_library_routing.staged_path),
                        exported_at_utc = CASE WHEN excluded.status = 'exported' THEN datetime('now') ELSE personal_library_routing.exported_at_utc END
                    """,
                    (aid, target_album, m_name, status, staged_path, status),
                )
                routed_count += 1

            _commit_with_retry(conn)
            _write_outbox_manifest_and_importer(cur, outbox_root)
            _invalidate_caches()

            return {
                "ok": True,
                "moment_name": m_name,
                "album_name": target_album,
                "scope": scope_mode,
                "routed_count": routed_count,
                "exported_count": exported_count,
                "skipped_existing": skipped_existing,
                "missing_originals": missing_originals[:20],
                "outbox_dir": str(outbox_root / target_album),
                "outbox_mounted": outbox_mounted,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/personal/unroute")
def unroute_personal_assets(req: UnroutePersonalRequest):
    """Remove assets (or an entire Personal album) from personal_library_routing and optionally delete staged files."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    clean_ids = [x.strip() for x in (req.asset_ids or []) if x and x.strip()]
    alb_name = (req.album_name or "").strip()
    if not clean_ids and not alb_name:
        return {"ok": False, "error": "asset_ids or album_name is required"}

    try:
        with _planner_db_lock("Unroute Personal Assets"), contextlib.closing(
            _open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_personal_routing_schema(cur)

            if clean_ids:
                ph = ",".join("?" for _ in clean_ids)
                rows = cur.execute(
                    f"SELECT asset_id, album_name, COALESCE(staged_path, '') FROM personal_library_routing WHERE asset_id IN ({ph})",
                    clean_ids,
                ).fetchall()
                cur.execute(f"DELETE FROM personal_library_routing WHERE asset_id IN ({ph})", clean_ids)
            else:
                rows = cur.execute(
                    "SELECT asset_id, album_name, COALESCE(staged_path, '') FROM personal_library_routing WHERE LOWER(TRIM(album_name)) = LOWER(TRIM(?))",
                    (alb_name,),
                ).fetchall()
                cur.execute(
                    "DELETE FROM personal_library_routing WHERE LOWER(TRIM(album_name)) = LOWER(TRIM(?))",
                    (alb_name,),
                )

            outbox_root = _resolve_outbox_root()
            deleted_files = 0
            touched_dirs: set[Path] = set()
            if req.delete_staged_files and _outbox_parent_mounted(outbox_root):
                for _, alb, st_p in rows:
                    if st_p:
                        p = Path(st_p)
                        if p.exists() and p.is_file():
                            try:
                                p.unlink()
                                deleted_files += 1
                                touched_dirs.add(p.parent)
                            except OSError:
                                pass
                    elif alb:
                        touched_dirs.add(outbox_root / str(alb))
                for d in touched_dirs:
                    try:
                        if d.is_dir() and d != outbox_root and not any(x for x in d.iterdir() if not x.name.startswith(".")):
                            d.rmdir()
                    except OSError:
                        pass

            _commit_with_retry(conn)
            _write_outbox_manifest_and_importer(cur, outbox_root)
            _invalidate_caches()
            return {
                "ok": True,
                "removed_count": len(rows),
                "deleted_staged_files": deleted_files,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/personal/reconcile-imported")
def reconcile_personal_imported(req: ReconcilePersonalRequest):
    """Mark Personal assets as imported using verified receipt / MBP inventory (optionally pulled via SSH)."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    try:
        outbox_root = _resolve_outbox_root()
        receipt_path = outbox_root / "imported_receipt.json"
        inventory_path = outbox_root / "personal_inventory.json"
        mbp_ssh_online = False

        if req.sync_ssh:
            mbp_ssh_online, _ssh_err = _check_mbp_ssh_online(force_refresh=True)
            if mbp_ssh_online:
                exp_cmd = (
                    f'if [ -f "{MBP_REMOTE_OUTBOX_PATH}/import_to_personal_photos.py" ]; then '
                    f'python3 "{MBP_REMOTE_OUTBOX_PATH}/import_to_personal_photos.py" --export-inventory; fi'
                )
                try:
                    subprocess.run(
                        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", MBP_SSH_TARGET, exp_cmd],
                        capture_output=True,
                        text=True,
                        timeout=60,
                    )
                except Exception:
                    pass
                _pull_remote_json_file("imported_receipt.json", receipt_path)
                _pull_remote_json_file("personal_inventory.json", inventory_path)
        else:
            mbp_ssh_online = bool(_SSH_PROBE_CACHE.get("online"))

        with _planner_db_lock("Reconcile Personal Imported Receipt"), contextlib.closing(
            _open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_personal_routing_schema(cur)
            reconciled = 0
            updated_existing = 0
            seeded_from_mbp = 0
            receipt_items: list[dict] = []

            if receipt_path.exists():
                try:
                    data = json.loads(receipt_path.read_text(encoding="utf-8"))
                    receipt_items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
                    by_id = {
                        str(it["asset_id"]).strip(): str(it.get("personal_asset_uuid") or "").strip()
                        for it in receipt_items
                        if it.get("asset_id")
                    }
                    if by_id:
                        for batch in _iter_id_chunks(list(by_id.keys()), 500):
                            for aid in batch:
                                p_uuid = by_id[aid]
                                cur.execute(
                                    """
                                    UPDATE personal_library_routing
                                    SET status = 'imported',
                                        imported_at_utc = COALESCE(imported_at_utc, datetime('now')),
                                        notes = CASE WHEN ? != '' THEN ? ELSE notes END
                                    WHERE asset_id = ? AND status != 'imported'
                                    """,
                                    (p_uuid, f"private_uuid:{p_uuid}", aid),
                                )
                                reconciled += cur.rowcount
                                updated_existing += cur.rowcount
                except Exception as exc:
                    return {"ok": False, "error": f"Failed reading imported_receipt.json: {exc}"}

            # Scan mounted Private.photoslibrary (read-only immutable=1) + offline personal_inventory.json fallback
            mbp_online, _, inv_by_key = _read_private_library_inventory(PRIVATE_MBP_LIBRARY_PATH)
            inv_filenames_lc: set[str] = {k[0] for k in inv_by_key.keys() if k and k[0]}
            if not inv_by_key:
                _cnt, cached_by_key, cached_fns = _read_cached_inventory_map(outbox_root)
                inv_by_key = cached_by_key
                inv_filenames_lc |= cached_fns

            if inv_by_key:
                existing_routed = {
                    str(r[0]): str(r[1])
                    for r in cur.execute("SELECT asset_id, status FROM personal_library_routing").fetchall()
                }
                for s_aid, s_fn, s_dt, s_mom in cur.execute(
                    """
                    SELECT asset_id,
                           LOWER(TRIM(COALESCE(original_filename, ''))),
                           substr(COALESCE(date_created_utc, ''), 1, 16),
                           TRIM(COALESCE(MomentsAlbumName, ''))
                    FROM assets
                    WHERE COALESCE(removed_from_source, 0) = 0
                      AND TRIM(COALESCE(original_filename, '')) != ''
                      AND LENGTH(TRIM(COALESCE(date_created_utc, ''))) >= 16
                    """
                ).fetchall():
                    hit = inv_by_key.get((str(s_fn), str(s_dt)))
                    if not hit:
                        continue
                    priv_uuid, priv_alb = hit
                    cur_st = existing_routed.get(s_aid)
                    if cur_st is not None:
                        if cur_st != "imported":
                            cur.execute(
                                """
                                UPDATE personal_library_routing
                                SET status = 'imported',
                                    imported_at_utc = COALESCE(imported_at_utc, datetime('now')),
                                    notes = CASE WHEN ? != '' THEN ? ELSE notes END
                                WHERE asset_id = ? AND status != 'imported'
                                """,
                                (priv_uuid, f"private_uuid:{priv_uuid}", s_aid),
                            )
                            reconciled += cur.rowcount
                            updated_existing += cur.rowcount
                    else:
                        tgt_alb = _sanitize_album_name(priv_alb or s_mom, fallback="Private Library")
                        cur.execute(
                            """
                            INSERT INTO personal_library_routing
                                (asset_id, album_name, source_moment, route_scope, status, staged_path, queued_at_utc, imported_at_utc, notes)
                            VALUES (?, ?, ?, 'mbp_sync', 'imported', NULL, datetime('now'), datetime('now'), ?)
                            """,
                            (s_aid, tgt_alb, s_mom, f"private_uuid:{priv_uuid}"),
                        )
                        reconciled += 1
                        seeded_from_mbp += 1
                        existing_routed[s_aid] = "imported"

            if req.mark_all_exported:
                if req.album_name:
                    cur.execute(
                        """
                        UPDATE personal_library_routing
                        SET status = 'imported',
                            imported_at_utc = COALESCE(imported_at_utc, datetime('now'))
                        WHERE status = 'exported' AND LOWER(TRIM(album_name)) = LOWER(TRIM(?))
                        """,
                        (req.album_name.strip(),),
                    )
                else:
                    cur.execute(
                        """
                        UPDATE personal_library_routing
                        SET status = 'imported',
                            imported_at_utc = COALESCE(imported_at_utc, datetime('now'))
                        WHERE status = 'exported'
                        """
                    )
                reconciled += cur.rowcount
                updated_existing += cur.rowcount

            archived_local_files = _archive_verified_local_files(
                outbox_root, cur, receipt_items, inv_filenames_lc
            )
            remaining_pending_count = int(
                cur.execute(
                    "SELECT COUNT(*) FROM personal_library_routing WHERE status IN ('queued', 'exported')"
                ).fetchone()[0]
                or 0
            )
            stranded_after = _find_stranded_outbox_files(cur, outbox_root)

            _commit_with_retry(conn)
            _write_outbox_manifest_and_importer(cur, outbox_root)
            _invalidate_caches()
            return {
                "ok": True,
                "reconciled_count": reconciled,
                "seeded_from_mbp": seeded_from_mbp,
                "updated_existing": updated_existing,
                "archived_local_files": archived_local_files,
                "mbp_library_online": mbp_online,
                "mbp_ssh_online": mbp_ssh_online,
                "receipt_exists": receipt_path.exists(),
                "remaining_pending_count": remaining_pending_count,
                "stranded_files_count": len(stranded_after),
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/personal/push-mbp")
def push_personal_to_mbp(req: PushPersonalMbpRequest):
    """Stage queued rows locally, rsync Outbox to MBP over SSH (no SMB needed), run importer, pull receipt & reconcile."""
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    outbox_root = _resolve_outbox_root()
    if not _outbox_parent_mounted(outbox_root):
        return {
            "ok": False,
            "error": f"Local Outbox parent '{outbox_root.parent}' is not mounted.",
        }

    # 1. Auto-export queued rows & regenerate manifest.json + import_to_personal_photos.py
    auto_exported_count = 0
    missing_originals: list[str] = []
    stranded_count = 0
    try:
        with _planner_db_lock("Prepare Personal Outbox for MBP Push"), contextlib.closing(
            _open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_personal_routing_schema(cur)
            auto_exported_count, missing_originals = _export_pending_queued_rows(cur, outbox_root)
            _commit_with_retry(conn)
            _write_outbox_manifest_and_importer(cur, outbox_root)
            stranded_count = len(_find_stranded_outbox_files(cur, outbox_root))
    except Exception as exc:
        return {"ok": False, "error": f"Failed preparing local Outbox: {exc}"}

    # 2. SSH pre-flight: ensure remote Outbox folder exists & resolve absolute path
    preflight_cmd = f'mkdir -p "{MBP_REMOTE_OUTBOX_PATH}" && cd "{MBP_REMOTE_OUTBOX_PATH}" && pwd'
    try:
        pf_proc = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", MBP_SSH_TARGET, preflight_cmd],
            capture_output=True,
            text=True,
            timeout=20,
        )
    except Exception as exc:
        _SSH_PROBE_CACHE.update({"ts": time.monotonic(), "online": False, "error": "offline"})
        return {"ok": False, "ssh_target": MBP_SSH_TARGET, "error": f"SSH error reaching {MBP_SSH_TARGET}: {exc}"}

    if pf_proc.returncode != 0:
        err_combined = f"{(pf_proc.stderr or '').strip()}\n{(pf_proc.stdout or '').strip()}".strip()
        is_auth = "permission denied" in err_combined.lower()
        _SSH_PROBE_CACHE.update(
            {"ts": time.monotonic(), "online": False, "error": "auth_required" if is_auth else "offline"}
        )
        if is_auth:
            return {
                "ok": False,
                "ssh_target": MBP_SSH_TARGET,
                "error": (
                    f"Passwordless SSH to {MBP_SSH_TARGET} denied. "
                    f"Run once in Mac mini Terminal:\n  ssh-copy-id {MBP_SSH_TARGET}"
                ),
            }
        return {
            "ok": False,
            "ssh_target": MBP_SSH_TARGET,
            "error": f"Could not reach {MBP_SSH_TARGET} over SSH (is MBP awake on the network?).\n\n{err_combined}",
        }

    remote_abs_dir = (pf_proc.stdout or "").strip().splitlines()[-1].strip()
    if not remote_abs_dir:
        return {"ok": False, "ssh_target": MBP_SSH_TARGET, "error": "Failed resolving remote Outbox path on MBP."}

    # 3. rsync local Outbox -> MBP (never --delete so remote _Imported/ & receipts stay safe)
    remote_dest = f"{MBP_SSH_TARGET}:{shlex.quote(remote_abs_dir.rstrip('/') + '/')}"
    rsync_cmd = [
        "rsync",
        "-az",
        "-e",
        "ssh -o BatchMode=yes -o ConnectTimeout=8",
        "--exclude=_Imported",
        "--exclude=_Imported/**",
        "--exclude=imported_receipt.json",
        "--exclude=personal_inventory.json",
        "--exclude=.DS_Store",
        "--exclude=*.tmp",
        f"{str(outbox_root).rstrip('/')}/",
        remote_dest,
    ]
    try:
        rs_proc = subprocess.run(rsync_cmd, capture_output=True, text=True, timeout=300)
    except Exception as exc:
        return {"ok": False, "ssh_target": MBP_SSH_TARGET, "error": f"rsync error transferring to MBP: {exc}"}

    if rs_proc.returncode != 0:
        rs_err = f"{(rs_proc.stderr or '').strip()}\n{(rs_proc.stdout or '').strip()}".strip()
        return {
            "ok": False,
            "ssh_target": MBP_SSH_TARGET,
            "error": f"rsync to MBP failed (code {rs_proc.returncode}):\n\n{rs_err}",
        }

    # 4. Run importer on MBP over SSH (auto-opens Private.photoslibrary if Photos.app is closed)
    flags = []
    if req.force:
        flags.append("--force")
    if req.dry_run:
        flags.append("--dry-run")
    flag_str = f" {' '.join(flags)}" if flags else ""
    remote_cmd = f'python3 "{MBP_REMOTE_OUTBOX_PATH}/import_to_personal_photos.py"{flag_str}'

    try:
        proc = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", MBP_SSH_TARGET, remote_cmd],
            capture_output=True,
            text=True,
            timeout=300,
        )
    except Exception as exc:
        return {"ok": False, "ssh_target": MBP_SSH_TARGET, "error": f"SSH execution error ({MBP_SSH_TARGET}): {exc}"}

    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    if proc.returncode != 0:
        combined = f"{stderr}\n{stdout}".strip()
        return {
            "ok": False,
            "ssh_target": MBP_SSH_TARGET,
            "error": combined or f"Remote importer exited with code {proc.returncode}",
            "stdout": stdout,
            "stderr": stderr,
        }

    _SSH_PROBE_CACHE.update({"ts": time.monotonic(), "online": True, "error": ""})

    # 5. Pull receipt + inventory back to local Outbox and reconcile strictly from verified data
    reconcile_res = None
    if not req.dry_run:
        _pull_remote_json_file("imported_receipt.json", outbox_root / "imported_receipt.json")
        _pull_remote_json_file("personal_inventory.json", outbox_root / "personal_inventory.json")
        reconcile_res = reconcile_personal_imported(
            ReconcilePersonalRequest(sync_ssh=False, mark_all_exported=False)
        )

    return {
        "ok": True,
        "ssh_target": MBP_SSH_TARGET,
        "remote_outbox": remote_abs_dir,
        "auto_exported_count": auto_exported_count,
        "missing_originals": missing_originals[:20],
        "stranded_transferred_count": stranded_count,
        "stdout": stdout,
        "stderr": stderr,
        "reconcile": reconcile_res,
    }


@router.post("/personal/open-outbox")
def open_personal_outbox(req: OpenPersonalOutboxRequest):
    """Reveal the Personal Outbox (or a specific album subfolder) in Finder."""
    outbox_root = _resolve_outbox_root()
    if not _outbox_parent_mounted(outbox_root):
        return {
            "ok": False,
            "error": f"Drive offline: '{outbox_root.parent}' does not exist.",
        }
    outbox_root.mkdir(parents=True, exist_ok=True)
    target_dir = outbox_root
    if req.album_name:
        cand = outbox_root / _sanitize_album_name(req.album_name)
        if cand.exists():
            target_dir = cand
    subprocess.Popen(["open", str(target_dir)])
    return {"ok": True, "opened_path": str(target_dir)}
