import os
import re
import sys
import math
import json
import time
import errno
import fcntl
import shutil
import signal
import socket
import threading
import contextlib
import tempfile
import subprocess
import sqlite3
from typing import Optional
from pathlib import Path
from datetime import datetime, timedelta, timezone
import calendar
from pydantic import BaseModel
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, Response
from backend.config import BASE_DIR, MEDIA_DB_PATH, REPOS, get_db_connection
from backend.routers.media_modules.media_core import (  # noqa: F401
    APPLE_PHOTOS_LIBRARY_PATH,
    CURATED_LACIE_DIR,
    ORGANIZER_PHOTOS_LIBRARY_CANDIDATES,
    PUBLISHED_LACIE_DIR,
    PUBLISHING_RECOMMENDATION_DIR,
    VIDEO_EXTENSIONS,
    BgServiceControlRequest,
    CreateMomentRequest,
    CreateSubeventRequest,
    CurateMomentRequest,
    DedupMomentGroupingRequest,
    DisjointDetailPostRequest,
    DismissDedupedGroupingRequest,
    ExecutorControlRequest,
    MarkMomentSubeventsRequest,
    MarkRemovedRequest,
    ModeMDedupApplyRequest,
    MomentAssetTagGroup,
    MonthSelectionCreateEmptyRequest,
    PlannerBatchActionRequest,
    PublishedUrlUpdateRequest,
    ResolveDisjointRequest,
    SaveMomentTagItem,
    _DEFAULT_PUBLISHED_LACIE_DIR,
    _ENSURED_SCHEMA_DB_PATHS,
    _PHOTOS_PROGRESS_LOCK,
    _PHOTOS_UPLOAD_PROGRESS,
    _PLANNER_DB_LOCK_CANDIDATES,
    _PLANNER_LOCK_MUTEX,
    _PLANNER_LOCK_STATE,
    _commit_with_retry,
    _ensure_published_url_schema,
    _execute_with_retry,
    _executemany_with_retry,
    _extract_file_num,
    _finish_photos_upload_progress,
    _flock_photos_lock_file,
    _get_published_lacie_dir,
    _haversine_meters,
    _is_dated_moment_album,
    _is_pid_alive_safe,
    _iter_id_chunks,
    _open_rw_media_db,
    _parse_utc_dt,
    _planner_db_lock,
    _resolve_planner_lock_file_path,
    _safe_is_dir,
    _safe_path_exists,
    _update_photos_upload_progress,
    _utc_to_local_str,
)


router = APIRouter(prefix="/api/media", tags=["media"])


@router.get("/photos-upload-progress")
def get_photos_upload_progress():
    """Return real-time progress, counts, planner lock state, and ETA for active Apple Photos Library uploads."""
    now = time.time()
    with _PHOTOS_PROGRESS_LOCK:
        snap = dict(_PHOTOS_UPLOAD_PROGRESS)
    started_ts = float(snap.get("started_at_ts") or 0.0)
    elapsed_sec = round(max(0.0, now - started_ts), 1) if (snap.get("active") and started_ts > 0) else 0.0
    eta_sec = snap.get("eta_sec")
    if snap.get("active") and eta_sec is not None:
        since_tick = max(0.0, now - float(snap.get("last_tick_ts") or now))
        eta_sec = round(max(0.0, float(eta_sec) - since_tick), 1)
    return {
        "ok": True,
        "active": bool(snap.get("active")),
        "phase": snap.get("phase") or "idle",
        "operation": snap.get("operation") or "",
        "lock_held": bool(snap.get("lock_held")),
        "lock_status_note": snap.get("lock_status_note") or "",
        "total_requested": int(snap.get("total_requested") or 0),
        "already_in_library": int(snap.get("already_in_library") or 0),
        "to_upload_total": int(snap.get("to_upload_total") or 0),
        "staged_count": int(snap.get("staged_count") or 0),
        "uploaded_count": int(snap.get("uploaded_count") or 0),
        "processed_count": int(snap.get("processed_count") or 0),
        "phase_total": int(snap.get("phase_total") or 0),
        "percent": float(snap.get("percent") or 0.0),
        "elapsed_sec": elapsed_sec,
        "rate_per_sec": snap.get("rate_per_sec"),
        "eta_sec": eta_sec,
        "current_item": snap.get("current_item") or "",
        "message": snap.get("message") or "",
    }

_cleanup_devices_cache = {
    "timestamp": 0.0,
    "payload": None
}


def _ensure_carrier_device_schema(conn: sqlite3.Connection) -> None:
    """Ensures carrier_device column and device inventory snapshot tables exist."""
    try:
        cur = conn.cursor()
        cur.execute("PRAGMA table_info(assets);")
        columns = [row[1] for row in cur.fetchall()]
        if "carrier_device" not in columns:
            cur.execute("ALTER TABLE assets ADD COLUMN carrier_device TEXT DEFAULT NULL;")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_assets_carrier_device ON assets(carrier_device);")
            conn.commit()
        cur.execute("""
            CREATE TABLE IF NOT EXISTS device_actual_assets (
                camera_model TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                device_filename TEXT NOT NULL,
                device_file_size INTEGER DEFAULT 0,
                match_tier TEXT DEFAULT 'exact',
                source_folder TEXT,
                synced_at_utc TEXT NOT NULL,
                PRIMARY KEY (camera_model, asset_id)
            );
        """)
        cur.execute("CREATE INDEX IF NOT EXISTS idx_device_actual_asset_id ON device_actual_assets(asset_id);")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_device_actual_model ON device_actual_assets(camera_model);")
        cur.execute("""
            CREATE TABLE IF NOT EXISTS device_inventory_snapshots (
                camera_model TEXT PRIMARY KEY,
                folder_path TEXT NOT NULL,
                total_files_on_device INTEGER DEFAULT 0,
                matched_in_db INTEGER DEFAULT 0,
                unmatched_files INTEGER DEFAULT 0,
                synced_at_utc TEXT NOT NULL
            );
        """)
        conn.commit()
    except Exception as e:
        pass


def _run_device_inventory_sync(target_device: Optional[str] = None) -> dict:
    """Invokes scripts/sync_device_inventory.py to refresh ManagedIntake -> DB device mapping."""
    import importlib.util
    script_candidates = [
        REPOS["media-organizer-pipeline"] / "scripts" / "sync_device_inventory.py",
        Path("/Users/nickolaycohen/dev/media-organizer-pipeline/scripts/sync_device_inventory.py"),
    ]
    script_path = next((p for p in script_candidates if p.exists()), None)
    if not script_path or not MEDIA_DB_PATH:
        return {"ok": False, "error": "sync_device_inventory.py not found", "devices": []}
    spec = importlib.util.spec_from_file_location("sync_device_inventory", str(script_path))
    if not spec or not spec.loader:
        return {"ok": False, "error": "Unable to load sync_device_inventory module", "devices": []}
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.sync_intake_to_db(db_path=MEDIA_DB_PATH, target_device=target_device)


def _infer_origin(camera_model: Optional[str], camera_make: Optional[str], filename: str) -> tuple[str, str]:
    """Infers origin capture device / camera model if missing from EXIF."""
    if camera_model and camera_model.strip() and camera_model != "Unknown":
        return camera_model.strip(), (camera_make or "").strip()
    fn_upper = (filename or "").upper()
    if fn_upper.startswith("GX") or fn_upper.startswith("GH") or fn_upper.startswith("GOPR"):
        return "GoPro Video", "GoPro"
    if fn_upper.startswith("DJI_"):
        return "DJI Video", "DJI"
    return "Unknown", "Unknown"

@router.post("/published-url")
def update_published_moment_urls(req: PublishedUrlUpdateRequest):
    if not MEDIA_DB_PATH or not MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    _ensure_published_url_schema()
    moment = (req.moment_name or "").strip()
    if not moment:
        return {"ok": False, "error": "Moment name is required"}

    sf_url = (req.shutterfly_url or "").strip() if req.shutterfly_url is not None else None
    yt_url = (req.youtube_url or "").strip() if req.youtube_url is not None else None

    try:
        conn = sqlite3.connect(str(MEDIA_DB_PATH), timeout=10)
        try:
            cur = conn.cursor()
            if sf_url is not None:
                cur.execute("""
                    UPDATE publications
                    SET published_url = ?
                    WHERE moment_name = ? AND (
                        LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                        OR (
                            LOWER(COALESCE(platform, '')) NOT LIKE '%youtube%'
                            AND LOWER(COALESCE(filename, '')) NOT LIKE '%.mov'
                            AND LOWER(COALESCE(filename, '')) NOT LIKE '%.mp4'
                            AND LOWER(COALESCE(filename, '')) NOT LIKE '%.m4v'
                        )
                    )
                """, (sf_url or None, moment))
            if yt_url is not None:
                cur.execute("""
                    UPDATE publications
                    SET published_url = ?
                    WHERE moment_name = ? AND (
                        LOWER(COALESCE(platform, '')) LIKE '%youtube%'
                        OR LOWER(COALESCE(filename, '')) LIKE '%.mov'
                        OR LOWER(COALESCE(filename, '')) LIKE '%.mp4'
                        OR LOWER(COALESCE(filename, '')) LIKE '%.m4v'
                    )
                """, (yt_url or None, moment))

            cur.execute("SELECT shutterfly_url, youtube_url FROM curated_moments WHERE moment_name = ?", (moment,))
            existing = cur.fetchone()
            if existing:
                next_sf = sf_url if sf_url is not None else (existing[0] or None)
                next_yt = yt_url if yt_url is not None else (existing[1] or None)
                cur.execute("""
                    UPDATE curated_moments
                    SET shutterfly_url = ?, youtube_url = ?
                    WHERE moment_name = ?
                """, (next_sf or None, next_yt or None, moment))
            else:
                cur.execute("""
                    INSERT INTO curated_moments (moment_name, memory_stage, shutterfly_url, youtube_url)
                    VALUES (?, 'M500', ?, ?)
                """, (moment, sf_url or None, yt_url or None))

            conn.commit()
            return {
                "ok": True,
                "moment_name": moment,
                "shutterfly_url": sf_url,
                "youtube_url": yt_url
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}

def _load_photos_moment_titles(asset_ids: list[str]) -> dict:
    """Loads Apple Photos ZMOMENT title/subtitle for asset UUIDs from the local unlocked replica if present."""
    if not asset_ids:
        return {}
    replica_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
    ]
    replica_path = next((p for p in replica_candidates if p.exists()), None)
    if not replica_path:
        return {}

    result = {}
    try:
        rconn = sqlite3.connect(f"file:{replica_path}?mode=ro&immutable=1", uri=True, timeout=3)
        try:
            rcur = rconn.cursor()
            chunk_size = 450
            for i in range(0, len(asset_ids), chunk_size):
                chunk = asset_ids[i:i + chunk_size]
                ph = ",".join("?" for _ in chunk)
                rcur.execute(
                    f"""
                    SELECT a.ZUUID, m.ZTITLE, m.ZSUBTITLE
                    FROM ZASSET a
                    JOIN ZMOMENT m ON a.ZMOMENT = m.Z_PK
                    WHERE a.ZUUID IN ({ph})
                    """,
                    chunk,
                )
                for uuid_val, title, subtitle in rcur.fetchall():
                    if title or subtitle:
                        result[uuid_val] = (title, subtitle)
        finally:
            rconn.close()
    except Exception:
        pass
    return result


def _match_closest_existing_moment(
    fn: str,
    dt_target: Optional[datetime],
    imp_id,
    lat: Optional[float],
    lon: Optional[float],
    assigned_by_import: dict,
    assigned_with_gps: list,
    assigned_all: list,
):
    """Finds nearest existing Moments album by import session, GPS, and timestamp proximity."""
    if not dt_target:
        return None
    target_num = _extract_file_num(fn)
    has_gps = lat is not None and lon is not None and lat != -180.0 and lon != -180.0
    candidates = []

    def _fmt_time_diff(sec: float) -> str:
        if sec < 60:
            return f"{int(sec)}s apart"
        if sec < 3600:
            return f"{sec / 60:.0f}m apart"
        if sec < 86400:
            return f"{sec / 3600:.1f}h apart"
        return f"{sec / 86400:.1f}d apart"

    # 1. Same import session proximity (same day / <24h, or GPS <500m within 3d)
    if imp_id and imp_id in assigned_by_import:
        best_imp = None
        for m_alb, m_fn, m_dt, m_lat, m_lon in assigned_by_import[imp_id]:
            diff_sec = abs((dt_target - m_dt).total_seconds())
            is_dated = _is_dated_moment_album(m_alb)
            dist = None
            if has_gps and m_lat is not None and m_lon is not None:
                dist = _haversine_meters(lat, lon, m_lat, m_lon)
            if is_dated:
                if diff_sec > 24 * 3600 and not (dist is not None and dist < 500 and diff_sec <= 3 * 86400):
                    continue
            elif diff_sec > 14 * 86400 and not (dist is not None and dist < 500):
                continue
            m_num = _extract_file_num(m_fn)
            fn_diff = abs(target_num - m_num) if (target_num is not None and m_num is not None) else None
            fn_bonus = max(0.0, 10.0 - fn_diff * 0.5) if (fn_diff is not None and fn_diff <= 20) else 0.0
            score = 10.0 + min(30.0, (diff_sec / 3600.0) * 2.0) - fn_bonus
            reasons = [f"same import session {imp_id}"]
            if fn_diff is not None and fn_diff <= 20:
                reasons.append(f"frame {m_fn} (Δ{fn_diff})")
            reasons.append(_fmt_time_diff(diff_sec))
            if dist is not None:
                if dist < 50:
                    score -= 8.0
                    reasons.append(f"GPS {dist:.0f}m")
                elif dist < 500:
                    score -= 4.0
                    reasons.append(f"GPS {dist:.0f}m")
            if best_imp is None or score < best_imp[0]:
                best_imp = (score, m_alb, ", ".join(reasons))
        if best_imp:
            candidates.append(best_imp)

    # 2. GPS proximity (<1000m, within 3d for dated albums)
    if has_gps:
        best_gps = None
        for m_alb, m_dt, m_lat, m_lon in assigned_with_gps:
            if abs(m_lat - lat) >= 0.02 or abs(m_lon - lon) >= 0.02:
                continue
            diff_sec = abs((dt_target - m_dt).total_seconds())
            is_dated = _is_dated_moment_album(m_alb)
            if is_dated and diff_sec > 3 * 86400:
                continue
            dist = _haversine_meters(lat, lon, m_lat, m_lon)
            if dist < 1000:
                score = 15.0 + (dist / 100.0) + min(40.0, (diff_sec / 3600.0) * 1.5)
                if best_gps is None or score < best_gps[0]:
                    best_gps = (score, m_alb, f"GPS {dist:.0f}m, {_fmt_time_diff(diff_sec)}")
        if best_gps:
            candidates.append(best_gps)

    # 3. Tight timestamp proximity (<4h)
    best_time = None
    for m_alb, m_dt in assigned_all:
        diff_sec = abs((dt_target - m_dt).total_seconds())
        if diff_sec < 4 * 3600:
            score = 20.0 + (diff_sec / 3600.0) * 5.0
            if best_time is None or score < best_time[0]:
                best_time = (score, m_alb, _fmt_time_diff(diff_sec))
    if best_time:
        candidates.append(best_time)

    if not candidates:
        return None
    candidates.sort(key=lambda c: c[0])
    return candidates[0][1], candidates[0][2]



_IPHONE7_NIKI_BOUNDS: dict[str, tuple[int, int]] = {
    "2017-07": (90, 300),
    "2017-08": (290, 1520),
    "2017-09": (1517, 3000),
    "2017-10": (1969, 3020),
    "2017-11": (2182, 3350),
    "2017-12": (3340, 3625),
    "2018-01": (3622, 3670),
    "2018-02": (3666, 3700),
    "2018-03": (3697, 3750),
    "2018-04": (3747, 3960),
    "2018-05": (3957, 4020),
    "2018-06": (4015, 4170),
    "2018-07": (4163, 4380),
    "2018-08": (4382, 4965),
    "2018-09": (4961, 5055),
    "2018-10": (5049, 5210),
    "2018-11": (5207, 5270),
    "2018-12": (5270, 5460),
    "2019-01": (5456, 5570),
    "2019-02": (5568, 5645),
    "2019-03": (5644, 5680),
    "2019-05": (5728, 5850),
    "2019-06": (5846, 5920),
    "2019-07": (5915, 5965),
    "2019-08": (5965, 6195),
    "2019-09": (6194, 6412),
    "2019-10": (6410, 6420),
    "2019-11": (6419, 6535),
    "2019-12": (6530, 6535),
    "2020-01": (6530, 6540),
}
_IPHONE7_IMG_NUM_RE = re.compile(r"^IMG_[Ee]?(\d{4})")


def _ensure_iphone7_device_split(conn: sqlite3.Connection, cur: sqlite3.Cursor, force: bool = False) -> dict:
    """Split shared 'iPhone 7' EXIF assets into 'iPhone 7 (Niki)' and 'iPhone 7 (Benny)' by IMG_XXXX stream."""
    asset_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
    if "resolved_camera_model" not in asset_cols:
        cur.execute("ALTER TABLE assets ADD COLUMN resolved_camera_model TEXT")

    has_split_owner = cur.execute(
        "SELECT 1 FROM device_owners WHERE camera_model = 'iPhone 7 (Niki)' LIMIT 1"
    ).fetchone()
    if not force and has_split_owner:
        unsplit = cur.execute(
            """
            SELECT 1 FROM assets a
            JOIN ZASSET za ON za.ZUUID = a.asset_id
            LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
            WHERE ze.ZCAMERAMODEL = 'iPhone 7' AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
              AND (a.resolved_camera_model IS NULL OR TRIM(a.resolved_camera_model) = '')
            LIMIT 1
            """
        ).fetchone()
        if not unsplit:
            return {"ok": True, "already_applied": True, "niki_count": 0, "benny_count": 0}

    rows = cur.execute(
        """
        SELECT a.asset_id, a.original_filename, a.month,
               (za.ZDATECREATED + 978307200) AS unix_ts,
               date(za.ZDATECREATED + 978307200, 'unixepoch') AS ymd
        FROM assets a
        JOIN ZASSET za ON za.ZUUID = a.asset_id
        LEFT JOIN ZEXTENDEDATTRIBUTES ze ON ze.Z_PK = za.ZEXTENDEDATTRIBUTES
        WHERE ze.ZCAMERAMODEL = 'iPhone 7'
          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
        """
    ).fetchall()

    niki_ids: list[str] = []
    benny_ids: list[str] = []
    other_rows: list[tuple[str, Optional[float]]] = []
    niki_ts_sec: set[int] = set()

    for aid, fn, mo, unix_ts, ymd in rows:
        m = _IPHONE7_IMG_NUM_RE.match(fn or "")
        if not m:
            other_rows.append((aid, float(unix_ts) if unix_ts is not None else None))
            continue
        num = int(m.group(1))
        is_niki = False
        if mo == "2019-04":
            is_niki = (5680 <= num <= 5728) and (
                (ymd or "") <= "2019-04-18" or ((ymd or "") >= "2019-04-20" and num >= 5715)
            )
        else:
            b = _IPHONE7_NIKI_BOUNDS.get(mo or "")
            if b and b[0] <= num <= b[1]:
                is_niki = True

        if is_niki:
            niki_ids.append(aid)
            if unix_ts is not None:
                ts_i = int(round(float(unix_ts)))
                for d_s in (-2, -1, 0, 1, 2):
                    niki_ts_sec.add(ts_i + d_s)
        else:
            benny_ids.append(aid)

    for aid, unix_ts in other_rows:
        if unix_ts is not None and int(round(unix_ts)) in niki_ts_sec:
            niki_ids.append(aid)
        else:
            benny_ids.append(aid)

    if niki_ids:
        cur.executemany(
            "UPDATE assets SET resolved_camera_model = 'iPhone 7 (Niki)' WHERE asset_id = ?",
            [(aid,) for aid in niki_ids],
        )
    if benny_ids:
        cur.executemany(
            "UPDATE assets SET resolved_camera_model = 'iPhone 7 (Benny)' WHERE asset_id = ?",
            [(aid,) for aid in benny_ids],
        )

    # Mark unsplit 'iPhone 7' row as trimmed for family coverage while keeping carrier fallback intact
    cur.execute(
        """
        UPDATE device_owners
        SET notes = 'Split into iPhone 7 (Niki) and iPhone 7 (Benny) (trimmed)',
            updated_at_utc = datetime('now')
        WHERE camera_model = 'iPhone 7'
        """
    )

    for cam_label, owner, s_dt, e_dt, note in (
        (
            "iPhone 7 (Niki)",
            "Niki",
            "2017-07-04",
            "2020-01-15",
            "Split from shared iPhone 7 by IMG_XXXX stream (continues into Niki iPhone 11 Pro at IMG_6531)",
        ),
        (
            "iPhone 7 (Benny)",
            "Benny",
            "2017-07-04",
            "2021-05-02",
            "Split from shared iPhone 7 by IMG_XXXX stream (rolls 9999 -> 0001)",
        ),
    ):
        existing_do = cur.execute(
            "SELECT id FROM device_owners WHERE camera_model = ? LIMIT 1",
            (cam_label,),
        ).fetchone()
        if existing_do:
            cur.execute(
                """
                UPDATE device_owners
                SET owner_name = ?, start_date = ?, end_date = ?, notes = ?, is_active = 0, updated_at_utc = datetime('now')
                WHERE id = ?
                """,
                (owner, s_dt, e_dt, note, int(existing_do[0])),
            )
        else:
            cur.execute(
                """
                INSERT INTO device_owners (camera_model, owner_name, start_date, end_date, notes, created_at_utc, updated_at_utc, is_active)
                VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'), 0)
                """,
                (cam_label, owner, s_dt, e_dt, note),
            )

    conn.commit()
    return {
        "ok": True,
        "already_applied": False,
        "niki_count": len(niki_ids),
        "benny_count": len(benny_ids),
    }


# (Publishing helpers extracted to backend/routers/media_modules/publish_helpers.py and re-exported below)
# (Shared request models live in backend/routers/media_modules/media_core.py and are re-exported above)


def _moment_has_completed_tagging(cur: sqlite3.Cursor, moment_name: str, asset_ids: Optional[list[str]] = None) -> bool:
    """Return True if the Moment (or its event assets) already has saved DB tags / confirmed tagging paradigm."""
    m_clean = (moment_name or "").strip()
    if not m_clean:
        return False
    existing_tables = {
        r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }
    if "moment_tags" in existing_tables:
        if cur.execute(
            "SELECT 1 FROM moment_tags WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
            (m_clean,),
        ).fetchone():
            return True
        clean_aids = [s.strip() for s in (asset_ids or []) if s and s.strip()]
        if clean_aids:
            ph = ",".join("?" for _ in clean_aids[:400])
            if cur.execute(
                f"SELECT 1 FROM moment_tags WHERE asset_id IN ({ph}) LIMIT 1",
                clean_aids[:400],
            ).fetchone():
                return True
    if "moment_tag_sessions" in existing_tables:
        if cur.execute(
            "SELECT 1 FROM moment_tag_sessions WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
            (m_clean,),
        ).fetchone():
            return True
    for tbl in ("moments", "media_organizer_albums"):
        if tbl in existing_tables:
            t_cols = {r[1] for r in cur.execute(f"PRAGMA table_info({tbl})").fetchall()}
            if "tagging_paradigm" in t_cols:
                if cur.execute(
                    f"""
                    SELECT 1 FROM {tbl}
                    WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?))
                      AND (TRIM(COALESCE(tagging_paradigm, '')) != '' OR TRIM(COALESCE(tags_metadata_json, '')) != '')
                    LIMIT 1
                    """,
                    (m_clean,),
                ).fetchone():
                    return True
    if "assets" in existing_tables and asset_ids:
        a_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
        if "tags_metadata_json" in a_cols:
            clean_aids = [s.strip() for s in asset_ids if s and s.strip()]
            if clean_aids:
                ph = ",".join("?" for _ in clean_aids[:400])
                if cur.execute(
                    f"SELECT 1 FROM assets WHERE asset_id IN ({ph}) AND TRIM(COALESCE(tags_metadata_json, '')) != '' LIMIT 1",
                    clean_aids[:400],
                ).fetchone():
                    return True
    return False


def _reset_moment_pipeline_to_m100(
    cur: sqlite3.Cursor,
    moment_names: list[str],
    target_moment: str,
    event_asset_ids: Optional[list[str]] = None,
    keep_album_pk: Optional[int] = None,
) -> dict:
    """Reset pipeline state back to M100 (Uncurated in Moments) when a Moment or its assets are tagged/retagged.
    Clears organizer Curated / ToBeCurated / Highrated assets albums, LaCie exports, and curated_album flags
    while leaving All-Media.photoslibrary 100% read-only.
    """
    tgt_clean = (target_moment or "").strip()
    all_names: list[str] = []
    seen_lc: set[str] = set()
    for nm in [tgt_clean, *(moment_names or [])]:
        s = (nm or "").strip()
        if s and s.lower() not in seen_lc:
            seen_lc.add(s.lower())
            all_names.append(s)

    clean_aids = [s.strip() for s in (event_asset_ids or []) if s and s.strip()]
    existing_tables = {
        r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }

    cleared_album_pks: list[int] = []
    if "media_organizer_albums" in existing_tables and all_names:
        moa_cols = {r[1] for r in cur.execute("PRAGMA table_info(media_organizer_albums)").fetchall()}
        has_scope = "library_scope" in moa_cols
        ph_n = ",".join("?" for _ in all_names)
        scope_pred = "COALESCE(library_scope, 'all_media') = 'organizer'" if has_scope else "album_pk < 0"
        rows_alb = cur.execute(
            f"""
            SELECT album_pk, TRIM(LOWER(album_name)), LOWER(COALESCE(parent_folder_name, ''))
            FROM media_organizer_albums
            WHERE is_folder = 0
              AND {scope_pred}
              AND TRIM(LOWER(album_name)) IN ({ph_n})
              AND LOWER(COALESCE(parent_folder_name, '')) IN ('curated', 'published', 'tobecurated', 'highrated assets', 'moments', 'generic moments', 'memories')
            """,
            [n.lower() for n in all_names],
        ).fetchall()
        for pk_val, alb_lc, par_lc in rows_alb:
            pk_i = int(pk_val)
            if keep_album_pk is not None and pk_i == int(keep_album_pk):
                continue
            # Preserve Moments/<target_moment> when keep_album_pk wasn't supplied (e.g. save_moment_tags in-place reset)
            if keep_album_pk is None and alb_lc == tgt_clean.lower() and par_lc in ("moments", "generic moments"):
                continue
            cleared_album_pks.append(pk_i)

        if cleared_album_pks:
            ph_pks = ",".join("?" for _ in cleared_album_pks)
            if "media_organizer_album_assets" in existing_tables:
                _execute_with_retry(cur, f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph_pks})", cleared_album_pks)
            _execute_with_retry(cur, f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph_pks})", cleared_album_pks)

    if "moment_exports" in existing_tables and all_names:
        ph_n = ",".join("?" for _ in all_names)
        _execute_with_retry(
            cur,
            f"DELETE FROM moment_exports WHERE TRIM(LOWER(album_name)) IN ({ph_n})",
            [n.lower() for n in all_names],
        )

    if "assets" in existing_tables:
        a_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
        set_parts = []
        if "curated_album" in a_cols:
            set_parts.append("curated_album = NULL")
        if "to_be_curated_album" in a_cols:
            set_parts.append("to_be_curated_album = NULL")
        if "updated_at_utc" in a_cols:
            set_parts.append("updated_at_utc = datetime('now')")
        if set_parts and all_names:
            ph_n = ",".join("?" for _ in all_names)
            lc_names = [n.lower() for n in all_names]
            where_clauses = [f"TRIM(LOWER(COALESCE(MomentsAlbumName, ''))) IN ({ph_n})"]
            params_a: list = list(lc_names)
            if "curated_album" in a_cols:
                where_clauses.append(f"TRIM(LOWER(COALESCE(curated_album, ''))) IN ({ph_n})")
                params_a.extend(lc_names)
            if "to_be_curated_album" in a_cols:
                where_clauses.append(f"TRIM(LOWER(COALESCE(to_be_curated_album, ''))) IN ({ph_n})")
                params_a.extend(lc_names)
            _execute_with_retry(
                cur,
                f"UPDATE assets SET {', '.join(set_parts)} WHERE {' OR '.join(where_clauses)}",
                params_a,
            )
        if clean_aids and tgt_clean:
            for idx_c in range(0, len(clean_aids), 400):
                chunk_c = clean_aids[idx_c : idx_c + 400]
                ph_c = ",".join("?" for _ in chunk_c)
                extra_s = [p for p in set_parts if not p.startswith("MomentsAlbumName")]
                assign_sql = ", ".join(["MomentsAlbumName = ?", *extra_s])
                _execute_with_retry(
                    cur,
                    f"UPDATE assets SET {assign_sql} WHERE asset_id IN ({ph_c})",
                    [tgt_clean, *chunk_c],
                )

    if "publications" in existing_tables and all_names:
        ph_n = ",".join("?" for _ in all_names)
        _execute_with_retry(
            cur,
            f"DELETE FROM publications WHERE TRIM(LOWER(moment_name)) IN ({ph_n})",
            [n.lower() for n in all_names],
        )

    had_prior_curation = bool(cleared_album_pks)
    if "curated_moments" in existing_tables and tgt_clean:
        cm_cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
        if "manually_curated" not in cm_cols:
            try:
                _execute_with_retry(cur, "ALTER TABLE curated_moments ADD COLUMN manually_curated INTEGER DEFAULT 0")
                cm_cols.add("manually_curated")
            except sqlite3.OperationalError:
                pass
        if "event_total_assets" not in cm_cols:
            try:
                _execute_with_retry(cur, "ALTER TABLE curated_moments ADD COLUMN event_total_assets INTEGER DEFAULT 0")
                cm_cols.add("event_total_assets")
            except sqlite3.OperationalError:
                pass

        for old_nm in all_names:
            row_prev = cur.execute(
                "SELECT COALESCE(memory_stage, ''), COALESCE(curated_count, 0) FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                (old_nm,),
            ).fetchone()
            if row_prev and ((row_prev[0] or "") in ("M200", "M300", "M400", "M450", "M500") or int(row_prev[1] or 0) > 0):
                had_prior_curation = True
            if old_nm.lower() != tgt_clean.lower() and row_prev:
                _execute_with_retry(
                    cur,
                    """
                    UPDATE curated_moments
                    SET memory_stage = 'Deleted',
                        to_be_curated_count = 0,
                        curated_count = 0,
                        photos_to_be_curated_exists = 0,
                        photos_curated_exists = 0,
                        manually_curated = 0,
                        last_pipeline_sync = datetime('now')
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (old_nm,),
                )

        sf_reset_clause = ", shutterfly_url = NULL" if "shutterfly_url" in cm_cols else ""
        yt_reset_clause = ", youtube_url = NULL" if "youtube_url" in cm_cols else ""
        ev_cnt = len(clean_aids)
        _execute_with_retry(
            cur,
            f"""
            INSERT INTO curated_moments (
                moment_name, to_be_curated_count, curated_count, memory_stage,
                last_pipeline_sync, photos_to_be_curated_exists, photos_curated_exists,
                manually_curated, event_total_assets
            ) VALUES (?, 0, 0, 'M100', datetime('now'), 0, 0, 0, ?)
            ON CONFLICT(moment_name) DO UPDATE SET
                memory_stage = 'M100',
                to_be_curated_count = 0,
                curated_count = 0,
                photos_to_be_curated_exists = 0,
                photos_curated_exists = 0,
                manually_curated = 0{sf_reset_clause}{yt_reset_clause},
                event_total_assets = CASE WHEN excluded.event_total_assets > 0 THEN excluded.event_total_assets ELSE curated_moments.event_total_assets END,
                last_pipeline_sync = datetime('now')
            """,
            (tgt_clean, ev_cnt),
        )

    removed_export_dirs = 0
    pub_lacie_dir = _get_published_lacie_dir()
    for nm in all_names:
        for base_dir in (CURATED_LACIE_DIR, pub_lacie_dir, PUBLISHING_RECOMMENDATION_DIR):
            try:
                cand_dir = base_dir / nm
                if cand_dir.exists() and cand_dir.is_dir():
                    shutil.rmtree(cand_dir)
                    removed_export_dirs += 1
            except Exception:
                pass

    return {
        "pipeline_reset_to": "M100",
        "had_prior_curation": had_prior_curation,
        "cleared_organizer_albums": len(cleared_album_pks),
        "removed_export_dirs": removed_export_dirs,
    }


def _reset_new_folder_curated_moment_stage(
    cur: sqlite3.Cursor,
    target_moment: str,
    target_parent: str,
    asset_count: int = 0,
    force: bool = False,
) -> str:
    """Set or reset curated_moments.memory_stage so a newly created folder starts cleanly in Mode [M]."""
    parent_lc = (target_parent or "Moments").strip().lower()
    if parent_lc == "tobecurated":
        new_stage = "M200"
        tbc_cnt, cur_cnt, tbc_ex, cur_ex = int(asset_count or 0), 0, 1, 0
    elif parent_lc == "curated":
        new_stage = "M300"
        tbc_cnt, cur_cnt, tbc_ex, cur_ex = 0, int(asset_count or 0), 0, 1
    else:
        new_stage = "M100"
        tbc_cnt, cur_cnt, tbc_ex, cur_ex = 0, 0, 0, 0

    existing_rows = cur.execute(
        "SELECT moment_name, COALESCE(memory_stage, '') FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))",
        (target_moment,),
    ).fetchall()
    if existing_rows:
        if force or all((st or "").strip().lower() in ("", "deleted") for _, st in existing_rows):
            _execute_with_retry(
                cur,
                """
                UPDATE curated_moments
                SET memory_stage = ?,
                    to_be_curated_count = ?,
                    curated_count = ?,
                    photos_to_be_curated_exists = ?,
                    photos_curated_exists = ?,
                    last_pipeline_sync = datetime('now')
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                """,
                (new_stage, tbc_cnt, cur_cnt, tbc_ex, cur_ex, target_moment),
            )
            return new_stage
        return (existing_rows[0][1] or new_stage)

    _execute_with_retry(
        cur,
        """
        INSERT INTO curated_moments (
            moment_name, to_be_curated_count, curated_count, memory_stage,
            last_pipeline_sync, photos_to_be_curated_exists, photos_curated_exists
        ) VALUES (?, ?, ?, ?, datetime('now'), ?, ?)
        """,
        (target_moment, tbc_cnt, cur_cnt, new_stage, tbc_ex, cur_ex),
    )
    return new_stage


def _delete_source_albums_from_db(cur: sqlite3.Cursor, source_moment: str) -> None:
    """Clean up superseded 'organizer'-scoped albums ONLY (All-Media source albums remain 100% read-only)."""
    alb_rows = _execute_with_retry(
        cur,
        """
        SELECT album_pk FROM media_organizer_albums
        WHERE is_folder = 0
          AND COALESCE(library_scope, 'all_media') = 'organizer'
          AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))
          AND LOWER(COALESCE(parent_folder_name, '')) IN ('moments', 'curated', 'published', 'tobecurated', 'generic moments', 'memories')
        """,
        (source_moment,),
    ).fetchall()
    pks = [int(r[0]) for r in alb_rows]
    if pks:
        ph = ",".join("?" for _ in pks)
        _execute_with_retry(cur, f"DELETE FROM media_organizer_album_assets WHERE album_pk IN ({ph})", pks)
        _execute_with_retry(cur, f"DELETE FROM media_organizer_albums WHERE album_pk IN ({ph})", pks)
    _execute_with_retry(
        cur,
        "DELETE FROM moments WHERE COALESCE(album_pk, 0) < 0 AND TRIM(LOWER(album_name)) = TRIM(LOWER(?))",
        (source_moment,),
    )
    if pks:
        _execute_with_retry(cur, "DELETE FROM moment_exports WHERE TRIM(LOWER(album_name)) = TRIM(LOWER(?))", (source_moment,))
        cm_exists = _execute_with_retry(
            cur,
            "SELECT 1 FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
            (source_moment,),
        ).fetchone()
        if cm_exists:
            _execute_with_retry(
                cur,
                """
                UPDATE curated_moments
                SET memory_stage = 'Deleted',
                    to_be_curated_count = 0,
                    curated_count = 0,
                    photos_to_be_curated_exists = 0,
                    photos_curated_exists = 0,
                    last_pipeline_sync = datetime('now')
                WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                """,
                (source_moment,),
            )
        pub_lacie_dir = _get_published_lacie_dir()
        for folder in (
            PUBLISHING_RECOMMENDATION_DIR / source_moment,
            CURATED_LACIE_DIR / source_moment,
            pub_lacie_dir / source_moment,
        ):
            if folder.exists() and folder.is_dir():
                try:
                    shutil.rmtree(folder)
                except Exception:
                    pass


# (Tag metadata & naming helpers extracted to backend/routers/media_modules/tag_helpers.py and re-exported below)

from backend.routers.media_modules.publish_helpers import (  # noqa: E402, F401
    ArchiveLegacyShutterflyRequest,
    CuratePublishBatchRequest,
    OpenCuratedFolderRequest,
    PublishMomentRequest,
    RemoveMomentAssetsRequest,
    SyncPublishingRecRequest,
    _detect_legacy_shutterfly_conflict,
    _enrich_publish_queue_assets,
    _get_curated_asset_rows_for_moment,
    _is_asset_featured_category,
    _move_assets_to_skip_publishing,
    _normalize_url_for_compare,
    _sync_publishing_recommendation_for_moment,
)
from backend.routers.media_modules.tag_helpers import (  # noqa: E402, F401
    _TAG_CAT_DISPLAY,
    _TAG_CAT_ORDER,
    _build_moment_name_suggestion,
    _build_tag_metadata_struct,
    _compose_moment_name_from_tags,
    _dedup_moment_tags_table,
    _format_metadata_summary_str,
    _load_moment_tagging_status_map,
    _load_per_asset_tags_map,
    _load_photos_moment_metadata,
    _parse_tags_from_raw_json,
    _read_asset_metadata_tags,
    _sync_asset_metadata_json,
    _sync_moment_folder_metadata_json,
)
from backend.routers.media_modules.mode_m_engine import (  # noqa: E402, F401
    DEFAULT_GROUPING_RULES,
    _RULE_LABELS,
    _apply_multiday_gps_rule,
    _build_cli_step2_simulation,
    _compute_mode_m_from_db,
    _detect_misdated_duplicate_assets,
    _ensure_grouping_rule_tables,
    _load_grouping_rules_state,
)

from backend.routers.media_modules.organizer_prune import router as _organizer_prune_router

router.include_router(_organizer_prune_router)
from backend.routers.media_modules.subevents import router as _subevents_router

router.include_router(_subevents_router)
from backend.routers.media_modules.cleanup import router as _cleanup_router, _placeholder_svg_response  # noqa: E402,F401

router.include_router(_cleanup_router)
from backend.routers.media_modules.all_groupings import router as _all_groupings_router

router.include_router(_all_groupings_router)
from backend.routers.media_modules.grouping_actions import router as _grouping_actions_router

router.include_router(_grouping_actions_router)
from backend.routers.media_modules.top_rated_assets import router as _top_rated_assets_router

router.include_router(_top_rated_assets_router)
from backend.routers.media_modules.publishing import router as _publishing_router

router.include_router(_publishing_router)
from backend.routers.media_modules.v4_publishing import router as _v4_publishing_router

router.include_router(_v4_publishing_router)
from backend.routers.media_modules.personal_branch import router as _personal_branch_router

router.include_router(_personal_branch_router)
from backend.routers.media_modules.sharing_contacts import router as _sharing_contacts_router

router.include_router(_sharing_contacts_router)
from backend.routers.media_modules.executor_metrics import router as _executor_metrics_router

router.include_router(_executor_metrics_router)
from backend.routers.media_modules.face_recognition import router as _face_recognition_router

router.include_router(_face_recognition_router)

from backend.routers.media_modules.media_metrics import router as _media_metrics_router

router.include_router(_media_metrics_router)

from backend.routers.media_modules.timeline_detail import router as _timeline_detail_router

router.include_router(_timeline_detail_router)

from backend.routers.media_modules.v5_stories import router as _v5_stories_router

router.include_router(_v5_stories_router)

from backend.routers.media_modules.disjoint_discovery import router as _disjoint_discovery_router

router.include_router(_disjoint_discovery_router)

from backend.routers.media_modules.disjoint_curation import (  # noqa: E402,F401
    router as _disjoint_curation_router,
    _delete_organizer_album_in_photos,
    _ensure_deduped_moment_groups_table,
    _haversine_km,
    _load_zmoment_titles_map,
    _moment_name_format_tier,
    _valid_gps_coord,
)

router.include_router(_disjoint_curation_router)

from backend.routers.media_modules.moment_tags import (  # noqa: E402,F401
    router as _moment_tags_router,
    _collect_moment_asset_ids,
    _compute_tag_catalog_by_category,
    _compute_tag_db_counts,
    _ensure_moment_tag_tables,
    _ensure_subevent_schema,
    _fetch_moment_summary_tag_rows,
    _load_moment_detail_core,
    _moment_is_umbrella_with_subevents,
    _moment_membership_where_sql,
    _normalize_unique_moment_tags,
    _reconcile_include_in_name_with_folder,
    _set_moment_has_subevents,
)

router.include_router(_moment_tags_router)

from backend.routers.media_modules.photos_library import (  # noqa: E402,F401
    router as _photos_library_router,
    _compute_expected_curated_stats,
    _compute_moment_event_pool_count,
    _detect_active_photos_app_libraries,
    _ensure_organizer_library_active_in_photos,
    _ensure_organizer_library_tables,
    _export_curated_originals_from_source,
    _get_photos_libraries_status,
    _is_valid_photos_library,
    _mark_assets_ignored_in_db,
    _reconcile_organizer_albums_from_photos_db,
    _resolve_organizer_library_path,
    _resolve_source_originals_map,
    _sync_assets_to_organizer_library,
    _upsert_organizer_album_in_db,
)

router.include_router(_photos_library_router)

from backend.routers.media_modules.mode_m_dedup import router as _mode_m_dedup_router

router.include_router(_mode_m_dedup_router)

from backend.routers.media_modules.planner_overview import (  # noqa: E402,F401
    router as _planner_overview_router,
    _allocate_synthetic_album_pk,
    _bulk_insert_album_asset_rows_if_missing,
    _detect_duplicates_for_asset_list,
    _get_intake_duplicate_ids,
    _intake_dedup_cache,
)

router.include_router(_planner_overview_router)
