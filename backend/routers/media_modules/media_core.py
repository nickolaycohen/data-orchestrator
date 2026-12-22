"""Cycle-free foundation module for media routers & submodules.

Holds shared path/media constants, planner lock & Apple Photos upload progress
state, SQLite open/retry/schema primitives, pure date/filename/geo helpers,
shared Pydantic request models, and a runtime-only lazy facade (`media_facade`)
for heavy orchestration submodules that call cross-router helpers.

Safe to import standalone without FastAPI or `backend.routers.media`.
"""

from __future__ import annotations

import contextlib
import errno
import fcntl
import json
import math
import os
import re
import socket
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from pydantic import BaseModel

from backend.config import BASE_DIR, MEDIA_DB_PATH, REPOS, get_db_connection  # noqa: F401

APPLE_PHOTOS_LIBRARY_PATH = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary")
ORGANIZER_PHOTOS_LIBRARY_CANDIDATES = [
    Path.home() / "Pictures" / "Media Organizer.photoslibrary",
    Path.home() / "Pictures" / "MediaOrganizer.photoslibrary",
]
CURATED_LACIE_DIR = Path("/Volumes/LaCie/Media Organizer/Curated")
PUBLISHED_LACIE_DIR = Path("/Volumes/LaCie/Media Organizer/Published")
PUBLISHING_RECOMMENDATION_DIR = Path("/Volumes/LaCie/Media Organizer/Publishing Recommendation")
VIDEO_EXTENSIONS = {".mov", ".mp4", ".m4v", ".avi", ".mpg"}
_DEFAULT_PUBLISHED_LACIE_DIR = PUBLISHED_LACIE_DIR


def _get_published_lacie_dir() -> Path:
    """Resolve LaCie Published directory (auto-following CURATED_LACIE_DIR.parent in sandboxed/custom environments)."""
    if PUBLISHED_LACIE_DIR != _DEFAULT_PUBLISHED_LACIE_DIR:
        return PUBLISHED_LACIE_DIR
    return CURATED_LACIE_DIR.parent / "Published"


def _safe_path_exists(p: Path) -> bool:
    try:
        return p.exists()
    except OSError:
        return False


def _safe_is_dir(p: Path) -> bool:
    try:
        return p.is_dir()
    except OSError:
        return False


_PLANNER_DB_LOCK_CANDIDATES = [
    Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
    Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
]
_PLANNER_LOCK_MUTEX = threading.RLock()
_PLANNER_LOCK_STATE = threading.local()
_ENSURED_SCHEMA_DB_PATHS: set[str] = set()

_PHOTOS_PROGRESS_LOCK = threading.Lock()
_PHOTOS_UPLOAD_PROGRESS: dict = {
    "active": False,
    "phase": "idle",
    "operation": "",
    "lock_held": False,
    "lock_status_note": "",
    "total_requested": 0,
    "already_in_library": 0,
    "to_upload_total": 0,
    "staged_count": 0,
    "uploaded_count": 0,
    "processed_count": 0,
    "phase_total": 0,
    "percent": 0.0,
    "started_at_ts": 0.0,
    "phase_started_at_ts": 0.0,
    "last_tick_ts": 0.0,
    "rate_per_sec": None,
    "eta_sec": None,
    "current_item": "",
    "message": "",
}


def _iter_id_chunks(ids: list[str], size: int = 800):
    for i in range(0, len(ids), size):
        yield ids[i : i + size]


def _is_pid_alive_safe(pid_val) -> bool:
    try:
        pid_int = int(pid_val)
        if pid_int <= 0:
            return False
        os.kill(pid_int, 0)
        return True
    except OSError as err:
        return err.errno == errno.EPERM
    except (TypeError, ValueError):
        return False


def _resolve_planner_lock_file_path() -> Optional[Path]:
    for cand in _PLANNER_DB_LOCK_CANDIDATES:
        try:
            if cand.exists() or cand.parent.exists():
                return cand
        except OSError:
            continue
    return None


def _update_photos_upload_progress(
    *,
    active: Optional[bool] = None,
    phase: Optional[str] = None,
    operation: Optional[str] = None,
    lock_held: Optional[bool] = None,
    lock_status_note: Optional[str] = None,
    total_requested: Optional[int] = None,
    already_in_library: Optional[int] = None,
    to_upload_total: Optional[int] = None,
    staged_count: Optional[int] = None,
    uploaded_count: Optional[int] = None,
    processed_count: Optional[int] = None,
    phase_total: Optional[int] = None,
    current_item: Optional[str] = None,
    message: Optional[str] = None,
    reset: bool = False,
) -> None:
    now = time.time()
    with _PHOTOS_PROGRESS_LOCK:
        if reset:
            _PHOTOS_UPLOAD_PROGRESS.update(
                {
                    "active": True,
                    "phase": "starting",
                    "operation": operation or "",
                    "total_requested": 0,
                    "already_in_library": 0,
                    "to_upload_total": 0,
                    "staged_count": 0,
                    "uploaded_count": 0,
                    "processed_count": 0,
                    "phase_total": 0,
                    "percent": 0.0,
                    "started_at_ts": now,
                    "phase_started_at_ts": now,
                    "last_tick_ts": now,
                    "rate_per_sec": None,
                    "eta_sec": None,
                    "current_item": "",
                    "message": message or "",
                }
            )
        prev_phase = _PHOTOS_UPLOAD_PROGRESS.get("phase")
        if active is not None:
            _PHOTOS_UPLOAD_PROGRESS["active"] = bool(active)
            if active and not _PHOTOS_UPLOAD_PROGRESS.get("started_at_ts"):
                _PHOTOS_UPLOAD_PROGRESS["started_at_ts"] = now
        if phase is not None:
            _PHOTOS_UPLOAD_PROGRESS["phase"] = phase
            if phase != prev_phase:
                _PHOTOS_UPLOAD_PROGRESS["phase_started_at_ts"] = now
                _PHOTOS_UPLOAD_PROGRESS["rate_per_sec"] = None
                _PHOTOS_UPLOAD_PROGRESS["eta_sec"] = None
        if operation is not None:
            _PHOTOS_UPLOAD_PROGRESS["operation"] = operation
        if lock_held is not None:
            _PHOTOS_UPLOAD_PROGRESS["lock_held"] = bool(lock_held)
        if lock_status_note is not None:
            _PHOTOS_UPLOAD_PROGRESS["lock_status_note"] = lock_status_note
        if total_requested is not None:
            _PHOTOS_UPLOAD_PROGRESS["total_requested"] = int(total_requested)
        if already_in_library is not None:
            _PHOTOS_UPLOAD_PROGRESS["already_in_library"] = int(already_in_library)
        if to_upload_total is not None:
            _PHOTOS_UPLOAD_PROGRESS["to_upload_total"] = int(to_upload_total)
        if staged_count is not None:
            _PHOTOS_UPLOAD_PROGRESS["staged_count"] = int(staged_count)
        if uploaded_count is not None:
            _PHOTOS_UPLOAD_PROGRESS["uploaded_count"] = int(uploaded_count)
        if processed_count is not None:
            _PHOTOS_UPLOAD_PROGRESS["processed_count"] = int(processed_count)
        if phase_total is not None:
            _PHOTOS_UPLOAD_PROGRESS["phase_total"] = int(phase_total)
        if current_item is not None:
            _PHOTOS_UPLOAD_PROGRESS["current_item"] = current_item
        if message is not None:
            _PHOTOS_UPLOAD_PROGRESS["message"] = message

        p_cnt = int(_PHOTOS_UPLOAD_PROGRESS.get("processed_count") or 0)
        p_tot = int(_PHOTOS_UPLOAD_PROGRESS.get("phase_total") or 0)
        if p_tot > 0:
            _PHOTOS_UPLOAD_PROGRESS["percent"] = round(min(100.0, (p_cnt / p_tot) * 100.0), 1)
            phase_dt = max(0.001, now - float(_PHOTOS_UPLOAD_PROGRESS.get("phase_started_at_ts") or now))
            if p_cnt > 0 and phase_dt >= 0.25:
                rate = p_cnt / phase_dt
                _PHOTOS_UPLOAD_PROGRESS["rate_per_sec"] = round(rate, 2)
                rem = max(0, p_tot - p_cnt)
                _PHOTOS_UPLOAD_PROGRESS["eta_sec"] = round(rem / rate, 1) if rate > 0 else None
        _PHOTOS_UPLOAD_PROGRESS["last_tick_ts"] = now


def _finish_photos_upload_progress(ok: bool = True, message: str = "") -> None:
    with _PHOTOS_PROGRESS_LOCK:
        _PHOTOS_UPLOAD_PROGRESS["active"] = False
        _PHOTOS_UPLOAD_PROGRESS["phase"] = "done" if ok else "error"
        if ok:
            _PHOTOS_UPLOAD_PROGRESS["percent"] = 100.0
            _PHOTOS_UPLOAD_PROGRESS["eta_sec"] = 0.0
        if message:
            _PHOTOS_UPLOAD_PROGRESS["message"] = message
        _PHOTOS_UPLOAD_PROGRESS["last_tick_ts"] = time.time()


@contextlib.contextmanager
def _flock_photos_lock_file(lock_file: Optional[Path]):
    if lock_file is None:
        yield
        return
    flock_path = Path(f"{lock_file}.flock")
    try:
        flock_path.parent.mkdir(parents=True, exist_ok=True)
        with open(flock_path, "a+", encoding="utf-8") as f:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    except OSError:
        yield


@contextlib.contextmanager
def _planner_db_lock(operation: str = "Media Organizer Update", wait_timeout_sec: float = 240.0):
    """Acquire shared planner lock (`Photos.sqlite.lock` -> `status: 'planner_active'`) matching `pipeline_planner.py`,
    coordinating with `pipeline_executor.py`, `bg_copy_db_service.py`, `upload_to_google_photos.py`, and `db/backup.lock`.
    """
    depth = getattr(_PLANNER_LOCK_STATE, "depth", 0)
    if depth > 0:
        _PLANNER_LOCK_STATE.depth = depth + 1
        try:
            yield
        finally:
            _PLANNER_LOCK_STATE.depth = depth
        return

    with _PLANNER_LOCK_MUTEX:
        _PLANNER_LOCK_STATE.depth = 1
        lock_file = _resolve_planner_lock_file_path()
        backup_lock = (MEDIA_DB_PATH.parent / "backup.lock") if MEDIA_DB_PATH else None
        wrote_file_lock = False
        saved_last_refresh = "—"
        deadline = time.time() + max(5.0, wait_timeout_sec)

        try:
            while True:
                if backup_lock and _safe_path_exists(backup_lock):
                    if time.time() >= deadline:
                        raise TimeoutError("Database backup is currently in progress (db/backup.lock). Please retry shortly.")
                    _update_photos_upload_progress(
                        active=True,
                        phase="waiting_lock",
                        operation=operation,
                        lock_held=False,
                        lock_status_note="⏳ Waiting for db/backup.lock...",
                        message="Waiting for active database backup (db/backup.lock) to finish...",
                    )
                    time.sleep(2.0)
                    continue

                if lock_file is not None:
                    lock_conflict = None
                    with _flock_photos_lock_file(lock_file):
                        lock_data = None
                        try:
                            if lock_file.exists():
                                lock_data = json.loads(lock_file.read_text(encoding="utf-8"))
                        except Exception:
                            lock_data = None

                        if isinstance(lock_data, dict):
                            saved_last_refresh = str(lock_data.get("latest_successful_refresh_utc") or "—")
                            status = str(lock_data.get("status") or "available")
                            holder_pid = lock_data.get("pid")
                            if status in ("refreshing", "planner_active", "executor_active") and holder_pid != os.getpid():
                                if _is_pid_alive_safe(holder_pid):
                                    lock_conflict = (status, holder_pid)

                        if lock_conflict is None:
                            try:
                                payload = {
                                    "status": "planner_active",
                                    "pid": os.getpid(),
                                    "started_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
                                    "host": socket.gethostname(),
                                    "operation": operation,
                                    "latest_successful_refresh_utc": saved_last_refresh,
                                }
                                lock_file.write_text(json.dumps(payload, indent=2), encoding="utf-8")
                                wrote_file_lock = True
                            except OSError:
                                wrote_file_lock = False

                    if lock_conflict is not None:
                        status, holder_pid = lock_conflict
                        if time.time() >= deadline:
                            raise TimeoutError(
                                f"Planner lock is currently held by '{status}' (PID {holder_pid}). Close or wait for the active planner/sync job and retry."
                            )
                        _update_photos_upload_progress(
                            active=True,
                            phase="waiting_lock",
                            operation=operation,
                            lock_held=False,
                            lock_status_note=f"⏳ Waiting for {status} (PID {holder_pid})",
                            message=f"Waiting for shared Planner lock (currently held by {status}, PID {holder_pid})...",
                        )
                        time.sleep(2.0)
                        continue
                break

            _update_photos_upload_progress(
                lock_held=True,
                lock_status_note=f"🔐 Planner Lock Active (PID {os.getpid()})",
            )
            yield
        finally:
            if wrote_file_lock and lock_file is not None:
                try:
                    with _flock_photos_lock_file(lock_file):
                        cur_lock = json.loads(lock_file.read_text(encoding="utf-8")) if lock_file.exists() else {}
                        if not cur_lock or cur_lock.get("pid") == os.getpid():
                            release_payload = {
                                "status": "available",
                                "pid": None,
                                "started_at_utc": None,
                                "host": socket.gethostname(),
                                "latest_successful_refresh_utc": cur_lock.get("latest_successful_refresh_utc", saved_last_refresh),
                            }
                            lock_file.write_text(json.dumps(release_payload, indent=2), encoding="utf-8")
                except OSError:
                    pass
            _update_photos_upload_progress(lock_held=False, lock_status_note="")
            _PLANNER_LOCK_STATE.depth = 0


def _open_rw_media_db(timeout: float = 60.0) -> sqlite3.Connection:
    conn = sqlite3.connect(str(MEDIA_DB_PATH), timeout=timeout)
    conn.execute(f"PRAGMA busy_timeout = {int(timeout * 1000)}")
    try:
        conn.execute("PRAGMA journal_mode = WAL")
    except Exception:
        pass
    return conn


def _commit_with_retry(conn: sqlite3.Connection, max_attempts: int = 25) -> None:
    """Commit SQLite transaction with linear/exponential backoff if a background reader/writer briefly holds a lock."""
    for attempt in range(max_attempts):
        try:
            conn.commit()
            return
        except sqlite3.OperationalError as err:
            if "locked" not in str(err).lower() or attempt == max_attempts - 1:
                raise
            time.sleep(min(2.0, 0.25 * (attempt + 1)))


def _execute_with_retry(cur: sqlite3.Cursor, sql: str, params=(), max_attempts: int = 25) -> sqlite3.Cursor:
    """Execute a query with retry if SQLite encounters a momentary lock from a background reader/writer."""
    for attempt in range(max_attempts):
        try:
            return cur.execute(sql, params)
        except sqlite3.OperationalError as err:
            if "locked" not in str(err).lower() or attempt == max_attempts - 1:
                raise
            time.sleep(min(2.0, 0.25 * (attempt + 1)))
    return cur


def _executemany_with_retry(cur: sqlite3.Cursor, sql: str, seq_of_params, max_attempts: int = 25) -> sqlite3.Cursor:
    """Execute many with retry if SQLite encounters a momentary lock from a background reader/writer."""
    for attempt in range(max_attempts):
        try:
            return cur.executemany(sql, seq_of_params)
        except sqlite3.OperationalError as err:
            if "locked" not in str(err).lower() or attempt == max_attempts - 1:
                raise
            time.sleep(min(2.0, 0.25 * (attempt + 1)))
    return cur


def _ensure_published_url_schema():
    """Ensure migration 060 columns (published_url, shutterfly_url, youtube_url) exist in media_organizer.db."""
    if not MEDIA_DB_PATH or not _safe_path_exists(MEDIA_DB_PATH):
        return
    db_key = str(MEDIA_DB_PATH)
    if db_key in _ENSURED_SCHEMA_DB_PATHS:
        return
    try:
        rw_conn = sqlite3.connect(db_key, timeout=10)
        try:
            rw_conn.execute("PRAGMA busy_timeout = 10000")
            c = rw_conn.cursor()
            c.execute("PRAGMA table_info(publications)")
            pub_cols = {r[1] for r in c.fetchall()}
            changed = False
            if pub_cols and "published_url" not in pub_cols:
                c.execute("ALTER TABLE publications ADD COLUMN published_url TEXT")
                changed = True
            c.execute("PRAGMA table_info(curated_moments)")
            cm_cols = {r[1] for r in c.fetchall()}
            if cm_cols:
                if "shutterfly_url" not in cm_cols:
                    c.execute("ALTER TABLE curated_moments ADD COLUMN shutterfly_url TEXT")
                    changed = True
                if "youtube_url" not in cm_cols:
                    c.execute("ALTER TABLE curated_moments ADD COLUMN youtube_url TEXT")
                    changed = True
            if changed:
                _commit_with_retry(rw_conn)
            if pub_cols and cm_cols:
                _ENSURED_SCHEMA_DB_PATHS.add(db_key)
        finally:
            rw_conn.close()
    except Exception:
        pass


def _parse_utc_dt(dt_str: Optional[str]) -> Optional[datetime]:
    if not dt_str:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(dt_str.split(".")[0] if fmt == "%Y-%m-%d %H:%M:%S" else dt_str, fmt)
        except ValueError:
            continue
    return None


def _utc_to_local_str(dt_str: Optional[str]) -> str:
    dt_utc = _parse_utc_dt(dt_str)
    if dt_utc:
        try:
            return dt_utc.replace(tzinfo=timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")
        except Exception:
            pass
    return (dt_str or "—")[:19]


def _extract_file_num(fname: Optional[str]) -> Optional[int]:
    if not fname:
        return None
    m = re.search(r"(\d+)(?=\.[^.]+$|$)", fname)
    return int(m.group(1)) if m else None


def _haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1 - a)))


def _is_dated_moment_album(album_name: str) -> bool:
    if not album_name:
        return False
    return bool(re.search(r"\b(?:19|20)\d{2}\b", album_name))


class BgServiceControlRequest(BaseModel):
    action: str  # "start" or "stop"


class ExecutorControlRequest(BaseModel):
    action: str  # "start", "stop", "restart", "stop_after_step", "cancel_stop_after_step", "resume_cron"


class PublishedUrlUpdateRequest(BaseModel):
    moment_name: str
    shutterfly_url: Optional[str] = None
    youtube_url: Optional[str] = None


class MarkRemovedRequest(BaseModel):
    asset_ids: list[str]
    action: Optional[str] = "remove"  # "remove" or "restore"


class PlannerBatchActionRequest(BaseModel):
    month: str = ""
    months: Optional[list[str]] = None
    action: str  # "queue" | "remove_queue" | "confirm_500" | "bypass_500" | "demote_400" | "reset_000"
    confirm_missing_month_selection: bool = False


class MonthSelectionCreateEmptyRequest(BaseModel):
    month: str


class ModeMDedupApplyRequest(BaseModel):
    asset_ids: list[str]


class SaveMomentTagItem(BaseModel):
    category: str
    tag_value: str
    include_in_name: bool = True


class MomentAssetTagGroup(BaseModel):
    moment_name: str
    asset_ids: list[str] = []
    tags: list[SaveMomentTagItem] = []


class DisjointDetailPostRequest(BaseModel):
    moment_name: str
    suggested_target: str = ""
    asset_ids: list[str] = []


class ResolveDisjointRequest(BaseModel):
    source_moment: str
    action: str  # "merge" | "skip_publishing" | "ignore"
    target_moment: Optional[str] = None
    target_parent_folder: str = "Moments"
    asset_ids: list[str] = []
    additional_moments: list[str] = []
    additional_asset_ids: list[str] = []
    unselected_asset_ids: list[str] = []
    unselected_action: str = "none"  # "ignore" | "skip_publishing" | "none"
    apply_tags: list[SaveMomentTagItem] = []
    moment_tag_groups: list[MomentAssetTagGroup] = []
    delete_source_albums: bool = True
    is_unassigned_cluster: bool = False
    has_subevents: Optional[bool] = None


class MarkMomentSubeventsRequest(BaseModel):
    moment_name: str
    has_subevents: bool = True


class CreateSubeventRequest(BaseModel):
    parent_moment: str
    subevent_name: str
    asset_ids: list[str] = []
    tags: list[SaveMomentTagItem] = []


class CurateMomentRequest(BaseModel):
    source_moment: str
    target_moment: str
    selected_asset_ids: list[str] = []
    additional_moments: list[str] = []
    additional_asset_ids: list[str] = []
    unselected_asset_ids: list[str] = []
    unselected_action: str = "none"  # "none" | "skip_publishing" | "ignore"
    delete_tbc_album: bool = True
    export_to_lacie: bool = True
    is_unassigned_cluster: bool = False
    event_total_assets: Optional[int] = None
    bypass_log_rule: bool = False
    apply_tags: list[SaveMomentTagItem] = []
    moment_tag_groups: list[MomentAssetTagGroup] = []


class DedupMomentGroupingRequest(BaseModel):
    duplicate_moment: str
    canonical_moment: str


class DismissDedupedGroupingRequest(BaseModel):
    duplicate_moment: str


class CreateMomentRequest(BaseModel):
    moment_name: str
    parent_folder: str = "Moments"
    asset_ids: list[str] = []
    ignore_asset_ids: list[str] = []
    allow_existing: bool = True


class _LazyMediaFacade:
    """Resolves attributes from `media_core` first, then lazily imports `backend.routers.media` at runtime."""

    def __getattr__(self, name: str):
        core_globals = globals()
        if name in core_globals:
            return core_globals[name]
        from backend.routers import media as _media_mod

        return getattr(_media_mod, name)


media_facade = _LazyMediaFacade()
