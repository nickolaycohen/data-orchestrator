"""Executor Monitor & Background Service Control endpoints."""

import errno
import json
import os
import re
import signal
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter
from backend.config import get_db_connection

router = APIRouter()

from backend.routers import media as _media_mod


@router.get("/executor-monitor")
def get_executor_monitor():
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    pipe_repo = _media_mod.REPOS["media-organizer-pipeline"]
    sibling_repo = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")

    # 1. Check Executor Status via lock files
    lock_paths = [pipe_repo / "db" / "executor.lock", sibling_repo / "db" / "executor.lock"]
    is_running = False
    pid = None
    status = "IDLE"
    for lp in lock_paths:
        if lp.exists():
            try:
                pid = int(lp.read_text().strip())
                os.kill(pid, 0)
                is_running = True
                status = "ACTIVE"
                break
            except OSError as e:
                if e.errno == errno.ESRCH:
                    status = "STALE"
                else:
                    is_running = True
                    status = "ACTIVE"
                break
            except Exception:
                pass

    # 2. Check Backup Safety
    backup_paths = [pipe_repo / "db" / "backup.lock", sibling_repo / "db" / "backup.lock"]
    backup_active = any(bp.exists() for bp in backup_paths)

    # 3. Query Execution Queue from database
    queue = []
    conn = get_db_connection(_media_mod.MEDIA_DB_PATH)
    if conn:
        try:
            cur = conn.cursor()
            cur.execute("""
                SELECT pe.id, pe.planned_month, pe.set_at_utc, pe.active,
                       mb.status_code, mb.updated_at_utc,
                       bs.short_label as status_label
                FROM planned_execution pe
                LEFT JOIN month_batches mb ON pe.planned_month = mb.month
                LEFT JOIN batch_status bs ON mb.status_code = bs.code
                WHERE pe.active = 1
                ORDER BY pe.id ASC
            """)
            for idx, r in enumerate(cur.fetchall()):
                queue.append({
                    "id": r["id"],
                    "month": r["planned_month"],
                    "set_at_utc": r["set_at_utc"],
                    "status_code": r["status_code"] or "Unknown",
                    "status_label": r["status_label"] or "",
                    "updated_at_utc": r["updated_at_utc"],
                    "is_in_progress": (idx == 0 and is_running)
                })
        except Exception:
            pass
        finally:
            conn.close()

    # 4. Tail Log & parse progress + Upload Throughput Timeline
    log_candidates = [sibling_repo / "logs" / "media_organizer.log", pipe_repo / "logs" / "media_organizer.log"]
    current_step = "—"
    upload_progress = None
    upload_details = None
    log_lines = []
    throughput_points = []
    throughput_summary = {
        "current_rolling_mbps": 0.0,
        "latest_instant_mbps": 0.0,
        "peak_mbps": 0.0,
        "avg_mbps": 0.0,
        "total_mb": 0.0,
        "total_files": 0,
        "video_count": 0,
        "photo_count": 0,
        "latest_asset": None
    }

    re_uploading = re.compile(
        r'^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}),(\d+)\s+\[upload_to_google_photos:\d+\]\s+-\s+INFO\s+-\s+\[(\d+)/(\d+)\]\s+Uploading:\s+(.+?)\s+\(([\d.]+)\s*MB\)\s+-\s+Est\.\s+Completion:\s+(\S+)\s+\(([\d.]+)m\s+remaining\s+at\s+([\d.]+)\s*(KB|MB)/s\)'
    )
    re_uploaded = re.compile(
        r'^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}),(\d+)\s+\[upload_to_google_photos:\d+\]\s+-\s+INFO\s+-\s+\[(\d+)/(\d+)\]\s+Uploaded:\s+(.+?)\s+-\s+Est\.\s+Completion:\s+(\S+)\s+\(([\d.]+)m\s+remaining\)'
    )
    re_batch_start = re.compile(r'Starting upload to Google Photos for month:\s*(\S+)')
    re_hb_batch = re.compile(r'Heartbeat:\s*Batch\s*(\d{4}-\d{2})')

    for lp in log_candidates:
        if lp.exists():
            try:
                file_size = lp.stat().st_size
                tail_bytes = 2097152  # 2 MB tail for deeper timeline zoom/scaling
                with open(lp, "rb") as f:
                    if file_size > tail_bytes:
                        f.seek(file_size - tail_bytes)
                    raw_bytes = f.read()
                lines = raw_bytes.decode("utf-8", errors="replace").splitlines()
                if file_size > tail_bytes and lines:
                    lines = lines[1:]  # drop partial first line

                log_lines = [l for l in lines[-8:] if l.strip()]
                live_asset_ratio = None
                for line in reversed(lines[-200:]):
                    if "⏱️ Heartbeat:" in line and current_step == "—":
                        current_step = line.strip().split("⏱️ Heartbeat:")[-1].strip()
                        current_step = current_step.replace(
                            "2.4 Partial upload to Google Photos due to insufficient space",
                            "2.4 Upload to Google Account from Staging Folder"
                        )
                    if "[upload_to_google_photos:" in line and "Uploading:" in line and not upload_progress:
                        m = re.search(r'\[(\d+)/(\d+)\] Uploading: (.+?) \(([\d.]+\s*MB)\) - Est\. Completion: ([^ ]+) \(([^)]+)\)', line)
                        if m:
                            idx_num = int(m.group(1))
                            tot_num = int(m.group(2))
                            done_num = max(0, idx_num - 1)
                            pct_val = round((done_num / tot_num) * 100, 1) if tot_num > 0 else 0.0
                            live_asset_ratio = f"{done_num}/{tot_num} ({pct_val:.1f}%)"
                            upload_progress = f"Asset {idx_num}/{tot_num}: {m.group(3)} ({m.group(4)}) | ETA: {m.group(5)} ({m.group(6)})"
                            upload_details = {
                                "current": idx_num,
                                "total": tot_num,
                                "pct": pct_val,
                                "filename": m.group(3),
                                "size": m.group(4),
                                "eta": m.group(5),
                                "speed": m.group(6)
                            }
                if current_step != "—" and live_asset_ratio:
                    current_step = re.sub(r'Assets:\s*0/\d+', f'Assets: {live_asset_ratio}', current_step)

                # Parse upload throughput timeline across lines
                active_uploads = {}
                cur_batch = None
                all_points = []
                for line in lines:
                    if "Starting upload to Google Photos for month:" in line:
                        mb = re_batch_start.search(line)
                        if mb:
                            cur_batch = mb.group(1)
                    elif "Heartbeat: Batch " in line:
                        mh = re_hb_batch.search(line)
                        if mh:
                            cur_batch = mh.group(1)
                    elif "[upload_to_google_photos:" in line:
                        if "Uploading:" in line:
                            mu = re_uploading.match(line)
                            if mu:
                                try:
                                    dt_s, ms_s = mu.group(1), mu.group(2)
                                    idx_s, tot_s = mu.group(3), mu.group(4)
                                    fname = mu.group(5).strip()
                                    fsize_mb = float(mu.group(6))
                                    spd_val = float(mu.group(9))
                                    spd_unit = mu.group(10)
                                    rolling_mbps = spd_val / 1024.0 if spd_unit == "KB" else spd_val
                                    ts_start = datetime.strptime(dt_s, "%Y-%m-%d %H:%M:%S").timestamp() + (int(ms_s) / 1000.0)
                                    active_uploads[(idx_s, tot_s, fname)] = (ts_start, fsize_mb, rolling_mbps, cur_batch)
                                except Exception:
                                    pass
                        elif "Uploaded:" in line:
                            md = re_uploaded.match(line)
                            if md:
                                try:
                                    dt_end_s, ms_end_s = md.group(1), md.group(2)
                                    idx_s, tot_s = md.group(3), md.group(4)
                                    fname = md.group(5).strip()
                                    key = (idx_s, tot_s, fname)
                                    if key in active_uploads:
                                        ts_start, fsize_mb, rolling_mbps, b_month = active_uploads.pop(key)
                                        ts_end = datetime.strptime(dt_end_s, "%Y-%m-%d %H:%M:%S").timestamp() + (int(ms_end_s) / 1000.0)
                                        dur_s = max(0.05, ts_end - ts_start)
                                        if dur_s < 600:
                                            inst_mbps = fsize_mb / dur_s
                                            all_points.append({
                                                "ts": round(ts_end, 2),
                                                "timestamp": dt_end_s,
                                                "time": dt_end_s.split(" ")[1],
                                                "batch": b_month or "Batch",
                                                "idx": int(idx_s),
                                                "total": int(tot_s),
                                                "asset_ref": f"{idx_s}/{tot_s}",
                                                "filename": fname,
                                                "is_video": fname.lower().endswith((".mov", ".mp4", ".m4v")),
                                                "size_mb": round(fsize_mb, 2),
                                                "duration_s": round(dur_s, 2),
                                                "instant_mbps": round(inst_mbps, 2),
                                                "rolling_mbps": round(rolling_mbps, 2)
                                            })
                                except Exception:
                                    pass

                throughput_points = all_points[-500:]
                if throughput_points:
                    tot_mb = sum(p["size_mb"] for p in throughput_points)
                    tot_dur = sum(p["duration_s"] for p in throughput_points)
                    v_cnt = sum(1 for p in throughput_points if p["is_video"])
                    throughput_summary = {
                        "current_rolling_mbps": throughput_points[-1]["rolling_mbps"],
                        "latest_instant_mbps": throughput_points[-1]["instant_mbps"],
                        "peak_mbps": round(max(p["instant_mbps"] for p in throughput_points), 2),
                        "avg_mbps": round(tot_mb / max(0.1, tot_dur), 2),
                        "total_mb": round(tot_mb, 1),
                        "total_files": len(throughput_points),
                        "video_count": v_cnt,
                        "photo_count": len(throughput_points) - v_cnt,
                        "latest_asset": throughput_points[-1]
                    }
                break
            except Exception:
                pass

    schedule_items = [
        {"time": "03:00 AM", "title": "macOS Time Machine Backup", "command": "tmutil startbackup", "target": "Local & External Disks"},
        {"time": "05:30 AM", "title": "Apple Photos Albums Backup", "command": "reconstruct_apple_albums.py --backup", "target": "Album Manifest DB"},
        {"time": "06:00 AM", "title": "SQLite Master Hot Backup", "command": "backup_database.py", "target": "media_organizer.db.gz"}
    ]

    # 5. Background Database Copy & Sync Service (bg_copy_db_service.py)
    bg_pid_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
    ]
    bg_running = False
    bg_pid = None
    for pp in bg_pid_candidates:
        if pp.exists():
            try:
                bg_pid = int(pp.read_text().strip())
                os.kill(bg_pid, 0)
                bg_running = True
                break
            except OSError as e:
                if e.errno != errno.ESRCH:
                    bg_running = True
                    break
            except Exception:
                pass

    db_lock_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
    ]
    db_lock_data = {}
    for dlp in db_lock_candidates:
        if dlp.exists():
            try:
                db_lock_data = json.loads(dlp.read_text(encoding="utf-8"))
                break
            except Exception:
                pass

    db_lock_status = db_lock_data.get("status", "available")
    db_lock_pid = db_lock_data.get("pid")
    db_lock_started = db_lock_data.get("started_at_utc")
    latest_refresh_utc = db_lock_data.get("latest_successful_refresh_utc", "—")
    db_lock_pid_alive = False
    if db_lock_pid:
        try:
            os.kill(int(db_lock_pid), 0)
            db_lock_pid_alive = True
        except OSError as e:
            if e.errno != errno.ESRCH:
                db_lock_pid_alive = True
        except Exception:
            pass

    src_db_path = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary/database/Photos.sqlite")
    src_wal_path = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary/database/Photos.sqlite-wal")
    source_online = src_db_path.exists()
    source_mod_utc = "—"
    sync_needed = False
    sync_state = "UP_TO_DATE"
    sync_reason = "Database copy is up to date"

    if source_online:
        try:
            src_mtime = src_db_path.stat().st_mtime
            if src_wal_path.exists():
                src_mtime = max(src_mtime, src_wal_path.stat().st_mtime)
            source_mod_utc = datetime.fromtimestamp(src_mtime, timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
            if latest_refresh_utc and latest_refresh_utc != "—":
                clean_refresh = latest_refresh_utc.replace(" UTC", "").strip()
                last_dt = datetime.strptime(clean_refresh, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
                if src_mtime > (last_dt.timestamp() + 2.0):
                    sync_needed = True
                    sync_state = "SYNC_PENDING"
                    sync_reason = f"Source DB ({source_mod_utc} UTC) has newer changes than last sync"
            else:
                sync_needed = True
                sync_state = "SYNC_PENDING"
                sync_reason = "No prior successful refresh recorded"
        except Exception as e:
            sync_state = "UNKNOWN"
            sync_reason = f"Could not compare timestamps: {e}"
    else:
        sync_state = "SOURCE_OFFLINE"
        sync_reason = "Source volume (/Volumes/Extreme Pro) unmounted"

    if db_lock_status == "refreshing" and db_lock_pid_alive:
        sync_state = "REFRESHING"
        sync_reason = f"Currently refreshing & syncing metadata (PID: {db_lock_pid})"

    bg_log_candidates = [
        sibling_repo / "logs" / "bg_copy_db_service.log",
        pipe_repo / "logs" / "bg_copy_db_service.log",
    ]
    bg_log_tail = []
    bg_last_summary = "—"
    bg_latest_event = "—"
    for blp in bg_log_candidates:
        if blp.exists():
            try:
                blines = blp.read_text(encoding="utf-8", errors="replace").splitlines()[-80:]
                bg_log_tail = [l for l in blines[-6:] if l.strip()]
                if bg_log_tail:
                    last_raw = bg_log_tail[-1]
                    bg_latest_event = last_raw.split("[bg_copy_db_service] - ")[-1].strip() if "[bg_copy_db_service] - " in last_raw else last_raw
                for line in reversed(blines):
                    if "🎉 Database refresh and metadata sync completed successfully" in line and bg_last_summary == "—":
                        m_dur = re.search(r'in ([\d.]+) seconds', line)
                        dur_str = f"{m_dur.group(1)}s" if m_dur else "completed"
                        bg_last_summary = f"Completed in {dur_str}"
                    if "✅ Backup complete in" in line and "folders," in line:
                        m_bk = re.search(r'(\d+ folders, \d+ user albums.*?member asset associations)', line)
                        if m_bk:
                            bg_last_summary = f"{bg_last_summary} · {m_bk.group(1)}" if bg_last_summary != "—" else m_bk.group(1)
                            break
                break
            except Exception:
                pass

    if db_lock_status == "refreshing" and db_lock_pid_alive:
        bg_status = "REFRESHING"
    elif bg_running:
        bg_status = "RUNNING"
    else:
        bg_status = "STOPPED"

    # Inspect live child processes of BG service and OS processes holding media_organizer.db open
    child_processes: list[dict] = []
    db_open_processes: list[dict] = []

    def _ps_details(pids_list: list[int]) -> list[dict]:
        out_rows: list[dict] = []
        clean_pids = [str(p) for p in pids_list if isinstance(p, int) and p > 0]
        if not clean_pids:
            return out_rows
        try:
            proc_ps = subprocess.run(
                ["ps", "-ww", "-p", ",".join(clean_pids), "-o", "pid=,stat=,%cpu=,etime=,command="],
                capture_output=True,
                text=True,
                timeout=2,
            )
            for raw_l in (proc_ps.stdout or "").splitlines():
                parts = raw_l.strip().split(None, 4)
                if len(parts) >= 5:
                    cmd_full = parts[4]
                    short_cmd = cmd_full.split("/")[-1] if "/" in cmd_full.split()[0] else cmd_full
                    if len(cmd_full.split()) > 1:
                        script_arg = next((tok for tok in cmd_full.split()[1:] if tok.endswith(".py")), "")
                        if script_arg:
                            short_cmd = f"{os.path.basename(script_arg)} {' '.join(t for t in cmd_full.split()[1:] if t != script_arg)}".strip()
                    out_rows.append(
                        {
                            "pid": int(parts[0]),
                            "stat": parts[1],
                            "cpu_pct": parts[2],
                            "elapsed": parts[3],
                            "command": short_cmd[:110],
                            "full_command": cmd_full[:240],
                        }
                    )
        except Exception:
            pass
        return out_rows

    if bg_running and bg_pid:
        try:
            pg = subprocess.run(["pgrep", "-P", str(bg_pid)], capture_output=True, text=True, timeout=2)
            c_pids = [int(x.strip()) for x in (pg.stdout or "").splitlines() if x.strip().isdigit()]
            child_processes = _ps_details(c_pids)
        except Exception:
            pass

    if _media_mod.MEDIA_DB_PATH and _media_mod.MEDIA_DB_PATH.exists():
        try:
            db_targets = [str(_media_mod.MEDIA_DB_PATH)]
            for sfx in ("-wal", "-shm"):
                cand_w = Path(str(_media_mod.MEDIA_DB_PATH) + sfx)
                if cand_w.exists():
                    db_targets.append(str(cand_w))
            lsof_p = subprocess.run(["lsof", "-t", *db_targets], capture_output=True, text=True, timeout=2)
            open_pids = sorted({int(x.strip()) for x in (lsof_p.stdout or "").splitlines() if x.strip().isdigit()})
            for row_p in _ps_details(open_pids):
                row_p["is_self_api"] = row_p["pid"] == os.getpid()
                row_p["is_lock_holder"] = bool(db_lock_pid and row_p["pid"] == db_lock_pid)
                db_open_processes.append(row_p)
        except Exception:
            pass

    paused_paths = [sibling_repo / "db" / "executor.paused", pipe_repo / "db" / "executor.paused"]
    stop_after_paths = [sibling_repo / "db" / "executor.stop_after_step", pipe_repo / "db" / "executor.stop_after_step"]
    paused_info = None
    paused_flag = False
    for pp in paused_paths:
        if pp.exists():
            paused_flag = True
            try:
                paused_info = json.loads(pp.read_text(encoding="utf-8"))
            except Exception:
                paused_info = {"paused_at_utc": None}
            break
    stop_after_flag = any(sp.exists() for sp in stop_after_paths)

    return {
        "timestamp": now_str,
        "executor": {
            "is_running": is_running,
            "pid": pid,
            "status": status,
            "paused": paused_flag,
            "paused_at_utc": (paused_info or {}).get("paused_at_utc"),
            "stop_after_step": stop_after_flag,
            "status_banner": f"ACTIVE (PID: {pid})" if is_running else (f"STALE (PID: {pid})" if status == "STALE" else "IDLE")
        },
        "bg_service": {
            "is_running": bg_running,
            "pid": bg_pid,
            "status": bg_status,
            "lock_status": db_lock_status,
            "lock_pid": db_lock_pid,
            "lock_pid_alive": db_lock_pid_alive,
            "lock_started_utc": db_lock_started,
            "lock_operation": db_lock_data.get("operation") if isinstance(db_lock_data, dict) else None,
            "backup_lock_active": backup_active,
            "child_processes": child_processes,
            "db_open_processes": db_open_processes,
            "latest_refresh_utc": latest_refresh_utc,
            "source_online": source_online,
            "source_mod_utc": source_mod_utc,
            "sync_needed": sync_needed,
            "sync_state": sync_state,
            "sync_reason": sync_reason,
            "last_summary": bg_last_summary,
            "latest_event": bg_latest_event,
            "log_tail": bg_log_tail
        },
        "backup_safety": {
            "is_locked": backup_active,
            "status": "ACTIVE_BACKUP" if backup_active else "CLEAR",
            "message": "ACTIVE BACKUP IN PROGRESS" if backup_active else "CLEAR (No backup collision)",
            "schedule": schedule_items
        },
        "queue": queue,
        "queue_count": len(queue),
        "activity": {
            "current_step": current_step,
            "upload_progress": upload_progress,
            "upload_details": upload_details,
            "log_tail": log_lines
        },
        "throughput": {
            "summary": throughput_summary,
            "points": throughput_points
        }
    }

def _list_child_pids(parent_pid: int) -> list[int]:
    """Return direct child PIDs for a running process using pgrep."""
    try:
        res = subprocess.run(["pgrep", "-P", str(parent_pid)], capture_output=True, text=True, check=False)
        if res.returncode == 0 and res.stdout:
            return [int(line.strip()) for line in res.stdout.splitlines() if line.strip().isdigit()]
    except Exception:
        pass
    return []


def _is_pid_alive(pid: Optional[int]) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError as e:
        return e.errno != errno.ESRCH


def _wait_pids_exit(pids: list[int], timeout_sec: float) -> list[int]:
    """Wait up to timeout_sec for given PIDs to exit and return any still alive."""
    deadline = time.time() + timeout_sec
    remaining = list(pids)
    while remaining and time.time() < deadline:
        remaining = [p for p in remaining if _is_pid_alive(p)]
        if not remaining:
            return []
        time.sleep(0.2)
    return [p for p in remaining if _is_pid_alive(p)]


def _release_executor_locks(stopped_pid: Optional[int], lock_paths: list[Path]) -> None:
    """Remove stale executor.lock and clear executor_active DB copy lock if owned by stopped/dead PID."""
    for lp in lock_paths:
        if lp.exists():
            try:
                cur_pid = int(lp.read_text().strip())
            except Exception:
                cur_pid = None
            if not _is_pid_alive(cur_pid):
                try:
                    lp.unlink()
                except OSError:
                    pass

    db_lock_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
    ]
    for dlp in db_lock_candidates:
        if not dlp.exists():
            continue
        try:
            lock_data = json.loads(dlp.read_text(encoding="utf-8"))
        except Exception:
            continue
        if lock_data.get("status") != "executor_active":
            continue
        lock_pid = lock_data.get("pid")
        if lock_pid == stopped_pid or not _is_pid_alive(lock_pid):
            try:
                lock_data["status"] = "available"
                lock_data["pid"] = None
                dlp.write_text(json.dumps(lock_data, indent=2), encoding="utf-8")
            except OSError:
                pass


@router.post("/executor/control")
def control_executor(req: _media_mod.ExecutorControlRequest):
    action = (req.action or "").strip().lower()
    pipe_repo = _media_mod.REPOS["media-organizer-pipeline"]
    sibling_repo = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")
    target_repo = sibling_repo if (sibling_repo / "scripts" / "pipeline_executor.py").exists() else pipe_repo

    lock_paths = [target_repo / "db" / "executor.lock", pipe_repo / "db" / "executor.lock", sibling_repo / "db" / "executor.lock"]
    paused_paths = [target_repo / "db" / "executor.paused", pipe_repo / "db" / "executor.paused", sibling_repo / "db" / "executor.paused"]
    stop_after_paths = [target_repo / "db" / "executor.stop_after_step", pipe_repo / "db" / "executor.stop_after_step", sibling_repo / "db" / "executor.stop_after_step"]

    def _dedup_paths(paths: list[Path]) -> list[Path]:
        seen = set()
        out = []
        for p in paths:
            rp = str(p.resolve()) if p.parent.exists() else str(p)
            if rp not in seen:
                seen.add(rp)
                out.append(p)
        return out

    lock_paths = _dedup_paths(lock_paths)
    paused_paths = _dedup_paths(paused_paths)
    stop_after_paths = _dedup_paths(stop_after_paths)

    active_pid = None
    for lp in lock_paths:
        if lp.exists():
            try:
                cand_pid = int(lp.read_text().strip())
                if _is_pid_alive(cand_pid):
                    active_pid = cand_pid
                    break
            except Exception:
                pass

    def _clear_sentinels(paths: list[Path]) -> None:
        for p in paths:
            if p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass

    def _write_pause_sentinel(reason: str) -> None:
        p = target_repo / "db" / "executor.paused"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(
            json.dumps(
                {"paused_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"), "reason": reason},
                indent=2,
            ),
            encoding="utf-8",
        )

    def _stop_running(set_paused: bool) -> tuple[bool, Optional[int], str]:
        _clear_sentinels(stop_after_paths)
        if set_paused:
            _write_pause_sentinel("manual_ui_stop")
        else:
            _clear_sentinels(paused_paths)

        if not active_pid:
            _release_executor_locks(None, lock_paths)
            return True, None, "Executor was already stopped (cleaned stale locks)."

        child_pids = _list_child_pids(active_pid)
        try:
            os.kill(active_pid, signal.SIGTERM)
        except OSError as e:
            if e.errno != errno.ESRCH:
                return False, active_pid, f"Failed sending SIGTERM to PID {active_pid}: {e}"

        still_parent = _wait_pids_exit([active_pid], 10.0)
        if still_parent:
            try:
                os.kill(active_pid, signal.SIGKILL)
                _wait_pids_exit([active_pid], 2.0)
            except OSError:
                pass

        # Ensure any child subprocess (e.g., upload_to_google_photos.py if legacy parent died on SIGTERM) exits cleanly
        alive_children = [cp for cp in child_pids if _is_pid_alive(cp)]
        if alive_children:
            for cp in alive_children:
                try:
                    os.kill(cp, signal.SIGINT)
                except OSError:
                    pass
            alive_children = _wait_pids_exit(alive_children, 5.0)
            for cp in alive_children:
                try:
                    os.kill(cp, signal.SIGTERM)
                except OSError:
                    pass
            alive_children = _wait_pids_exit(alive_children, 3.0)
            for cp in alive_children:
                try:
                    os.kill(cp, signal.SIGKILL)
                except OSError:
                    pass

        _release_executor_locks(active_pid, lock_paths)
        return True, active_pid, f"Gracefully stopped executor PID {active_pid}" + (
            f" (plus child {', '.join(map(str, child_pids))})" if child_pids else ""
        )

    def _start_executor() -> dict:
        _clear_sentinels(paused_paths)
        _clear_sentinels(stop_after_paths)
        for lp in lock_paths:
            if lp.exists():
                try:
                    existing_pid = int(lp.read_text().strip())
                    if _is_pid_alive(existing_pid):
                        return {
                            "ok": True,
                            "status": "ACTIVE",
                            "pid": existing_pid,
                            "message": f"Executor is already running (PID: {existing_pid}).",
                        }
                except Exception:
                    pass
                try:
                    lp.unlink()
                except OSError:
                    pass

        script_path = target_repo / "scripts" / "pipeline_executor.py"
        if not script_path.exists():
            return {"ok": False, "status": "ERROR", "message": f"Executor script not found: {script_path}"}

        python_bin = "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
        if not Path(python_bin).exists():
            python_bin = sys.executable

        log_path = target_repo / "logs" / "pipeline_executor_cron.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(log_path, "a", encoding="utf-8") as log_f:
            proc = subprocess.Popen(
                [python_bin, str(script_path), "--cron"],
                cwd=str(target_repo),
                stdin=subprocess.DEVNULL,
                stdout=log_f,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )

        new_pid = None
        for _ in range(25):
            time.sleep(0.1)
            for lp in lock_paths:
                if lp.exists():
                    try:
                        cand = int(lp.read_text().strip())
                        if _is_pid_alive(cand):
                            new_pid = cand
                            break
                    except Exception:
                        pass
            if new_pid:
                break
            if proc.poll() is not None:
                break

        if new_pid:
            return {"ok": True, "status": "ACTIVE", "pid": new_pid, "message": f"Started executor (PID: {new_pid})."}
        if proc.poll() is None:
            return {"ok": True, "status": "ACTIVE", "pid": proc.pid, "message": f"Launched executor (PID: {proc.pid})."}
        return {
            "ok": True,
            "status": "IDLE",
            "pid": None,
            "message": "Executor checked queue cleanly and exited (no active planned batch or inside backup window).",
        }

    if action == "stop":
        ok, stopped_pid, msg = _stop_running(set_paused=True)
        return {"ok": ok, "status": "STOPPED" if ok else "ERROR", "stopped_pid": stopped_pid, "paused": True, "message": msg}

    if action == "start":
        return _start_executor()

    if action == "restart":
        ok, stopped_pid, stop_msg = _stop_running(set_paused=False)
        if not ok:
            return {"ok": False, "status": "ERROR", "message": stop_msg}
        start_res = _start_executor()
        if stopped_pid and start_res.get("ok"):
            start_res["message"] = f"Stopped PID {stopped_pid} -> {start_res['message']}"
        return start_res

    if action == "stop_after_step":
        if not active_pid:
            return {"ok": False, "status": "IDLE", "message": "Executor is not currently running."}
        sp = target_repo / "db" / "executor.stop_after_step"
        sp.parent.mkdir(parents=True, exist_ok=True)
        sp.write_text(datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"), encoding="utf-8")
        return {
            "ok": True,
            "status": "DRAIN_ARMED",
            "pid": active_pid,
            "message": f"Armed graceful stop after current step completes (PID: {active_pid}).",
        }

    if action == "cancel_stop_after_step":
        _clear_sentinels(stop_after_paths)
        return {"ok": True, "status": "ACTIVE" if active_pid else "IDLE", "message": "Cancelled pending stop-after-step."}

    if action == "resume_cron":
        _clear_sentinels(paused_paths)
        return {"ok": True, "status": "ACTIVE" if active_pid else "IDLE", "paused": False, "message": "Auto-cron pause cleared."}

    if action == "dequeue_pending":
        if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
            return {"ok": False, "status": "ERROR", "message": "Media database unavailable."}
        conn = get_db_connection(_media_mod.MEDIA_DB_PATH)
        if not conn:
            return {"ok": False, "status": "ERROR", "message": "Could not open Media database."}
        try:
            cur = conn.cursor()
            rows = cur.execute("SELECT id, planned_month FROM planned_execution WHERE active = 1 ORDER BY id ASC").fetchall()
            if not rows:
                return {"ok": True, "removed_count": 0, "removed_months": [], "message": "Execution queue is already empty."}
            kept_month = None
            if active_pid:
                in_prog_id, kept_month = rows[0][0], rows[0][1]
                to_remove = rows[1:]
                cur.execute("UPDATE planned_execution SET active = 0 WHERE active = 1 AND id != ?", (in_prog_id,))
            else:
                to_remove = rows
                cur.execute("UPDATE planned_execution SET active = 0 WHERE active = 1")
            conn.commit()
            removed_months = [r[1] for r in to_remove]
            if not removed_months:
                msg = f"No pending queued batches to remove (kept active in-progress batch {kept_month})."
            else:
                msg = f"Dequeued {len(removed_months)} pending batch(es): {', '.join(removed_months)}"
                if kept_month:
                    msg += f" (kept active {kept_month})"
            return {
                "ok": True,
                "removed_count": len(removed_months),
                "removed_months": removed_months,
                "kept_in_progress": kept_month,
                "message": msg,
            }
        except Exception as e:
            return {"ok": False, "status": "ERROR", "message": f"Dequeue failed: {e}"}
        finally:
            conn.close()

    return {"ok": False, "status": "INVALID", "message": f"Unsupported action: {action}"}


@router.post("/bg-service/control")
def control_bg_service(req: _media_mod.BgServiceControlRequest):
    pipe_repo = _media_mod.REPOS["media-organizer-pipeline"]
    sibling_repo = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")
    bg_pid_candidates = [
        Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
        Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.service.pid"),
    ]

    # Check current status
    bg_running = False
    bg_pid = None
    for pp in bg_pid_candidates:
        if pp.exists():
            try:
                bg_pid = int(pp.read_text().strip())
                os.kill(bg_pid, 0)
                bg_running = True
                break
            except OSError as e:
                if e.errno != errno.ESRCH:
                    bg_running = True
                    break
            except Exception:
                pass

    def _reset_photos_sqlite_lock(force: bool = False) -> bool:
        lock_candidates = [
            Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
            Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite.lock"),
        ]
        for lp in lock_candidates:
            if lp.exists():
                try:
                    cur_d = json.loads(lp.read_text(encoding="utf-8"))
                    h_pid = cur_d.get("pid")
                    alive = False
                    if isinstance(h_pid, int) and h_pid > 0:
                        try:
                            os.kill(h_pid, 0)
                            alive = True
                        except OSError:
                            alive = False
                    if force or not alive or (bg_pid and h_pid == bg_pid):
                        cur_d["status"] = "available"
                        cur_d["pid"] = None
                        cur_d["released_at_utc"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                        lp.write_text(json.dumps(cur_d, indent=2), encoding="utf-8")
                        return True
                except Exception:
                    pass
        return False

    if req.action == "clear_lock":
        cleared = _reset_photos_sqlite_lock(force=True)
        return {
            "ok": True,
            "status": bg_status if "bg_status" in locals() else ("RUNNING" if bg_running else "STOPPED"),
            "message": "Reset Photos.sqlite.lock to available." if cleared else "No active lock file needed clearing.",
        }

    if req.action == "stop":
        if not bg_running or not bg_pid:
            _reset_photos_sqlite_lock(force=False)
            return {"ok": True, "status": "STOPPED", "message": "Background service is already stopped."}
        try:
            # Stop any child sync scripts (e.g. sync_photos_derived.py) spawned by bg_copy_db_service.py
            try:
                pg = subprocess.run(["pgrep", "-P", str(bg_pid)], capture_output=True, text=True, timeout=2)
                for c_line in (pg.stdout or "").splitlines():
                    if c_line.strip().isdigit():
                        try:
                            os.kill(int(c_line.strip()), signal.SIGTERM)
                        except OSError:
                            pass
            except Exception:
                pass
            os.kill(bg_pid, signal.SIGTERM)
            for _ in range(15):
                time.sleep(0.1)
                try:
                    os.kill(bg_pid, 0)
                except OSError:
                    break
            _reset_photos_sqlite_lock(force=False)
            return {"ok": True, "status": "STOPPED", "message": f"Stopped background service (PID: {bg_pid}) and released DB lock."}
        except Exception as e:
            return {"ok": False, "status": "ERROR", "message": str(e)}

    elif req.action == "start":
        if bg_running and bg_pid:
            return {"ok": True, "status": "RUNNING", "pid": bg_pid, "message": f"Background service is already running (PID: {bg_pid})."}
        target_repo = sibling_repo if (sibling_repo / "scripts" / "bg_copy_db_service.py").exists() else pipe_repo
        service_script = target_repo / "scripts" / "bg_copy_db_service.py"
        python_bin = "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
        if not Path(python_bin).exists():
            python_bin = sys.executable
        try:
            subprocess.Popen(
                [python_bin, str(service_script)],
                cwd=str(target_repo),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True
            )
            new_pid = None
            for _ in range(20):
                time.sleep(0.1)
                for pp in bg_pid_candidates:
                    if pp.exists():
                        try:
                            cand_pid = int(pp.read_text().strip())
                            os.kill(cand_pid, 0)
                            new_pid = cand_pid
                            break
                        except Exception:
                            pass
                if new_pid:
                    break
            return {"ok": True, "status": "RUNNING", "pid": new_pid, "message": f"Started background service (PID: {new_pid or 'spawned'})."}
        except Exception as e:
            return {"ok": False, "status": "ERROR", "message": str(e)}

    return {"ok": False, "status": "INVALID", "message": "Unsupported action"}

