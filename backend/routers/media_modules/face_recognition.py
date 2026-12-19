"""Local InsightFace Recognition API & Background Process Control."""

from __future__ import annotations

import errno
import json
import math
import os
import re
import signal
import sqlite3
import struct
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from backend.routers import media as m

router = APIRouter()

VENV_PYTHON = Path("/Users/nickolaycohen/dev/media-organizer-pipeline/.venv/bin/python3")
DEFAULT_MATCH_THRESHOLD = 0.42
DEFAULT_MATCH_MARGIN = 0.05


class FaceAssignRequest(BaseModel):
    asset_id: str
    face_id: Optional[int] = None
    face_idx: Optional[int] = None
    person_name: str = ""


class FaceControlRequest(BaseModel):
    action: str  # start | stop | restart
    scope: str = "moments_qualified"  # moments_qualified | all | rematch
    moment_name: Optional[str] = None
    force: bool = False


def _resolve_pipeline_repo() -> Path:
    sibling = Path("/Users/nickolaycohen/dev/media-organizer-pipeline")
    if (sibling / "scripts" / "extract_faces.py").exists():
        return sibling
    return m.REPOS["media-organizer-pipeline"]


def _resolve_face_paths() -> tuple[Path, Path, Path, Path]:
    repo = _resolve_pipeline_repo()
    script_path = repo / "scripts" / "extract_faces.py"
    logs_dir = repo / "logs"
    return script_path, logs_dir / "extract_faces.pid", logs_dir / "extract_faces_status.json", logs_dir / "extract_faces.log"


def _is_pid_running(pid_file: Path) -> tuple[bool, Optional[int]]:
    if not pid_file.exists():
        return False, None
    try:
        pid = int(pid_file.read_text(encoding="utf-8").strip())
        if pid <= 0:
            return False, None
        os.kill(pid, 0)
        return True, pid
    except OSError as exc:
        if exc.errno == errno.EPERM:
            return True, None
        return False, None
    except Exception:
        return False, None


def _ensure_tables_readonly_safe(conn: sqlite3.Connection) -> set[str]:
    return {
        r[0]
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    }


def _decade_bucket(date_utc: str) -> str:
    s = (date_utc or "").strip()
    if len(s) >= 4 and s[:4].isdigit():
        return f"{(int(s[:4]) // 10) * 10}s"
    return "unknown"


def _unpack_norm_vec(blob: bytes) -> Optional[list[float]]:
    if not blob or len(blob) % 4 != 0:
        return None
    n = len(blob) // 4
    vals = struct.unpack(f"<{n}f", blob)
    norm_sq = sum(v * v for v in vals)
    if norm_sq <= 1e-12 or not math.isfinite(norm_sq):
        return None
    inv = 1.0 / math.sqrt(norm_sq)
    return [v * inv for v in vals]


def _pack_vec(vals: list[float]) -> bytes:
    return struct.pack(f"<{len(vals)}f", *vals)


def _rebuild_person_prototypes(conn: sqlite3.Connection, person_name: str) -> int:
    clean = re.sub(r"\s+", " ", (person_name or "").strip())
    if not clean:
        return 0
    buckets: dict[str, list[list[float]]] = {}
    for blob, dt_utc in conn.execute(
        """
        SELECT af.embedding, COALESCE(a.date_created_utc, '')
        FROM asset_faces af
        LEFT JOIN assets a ON a.asset_id = af.asset_id
        WHERE af.embedding IS NOT NULL
          AND TRIM(LOWER(COALESCE(af.person_name, ''))) = TRIM(LOWER(?))
          AND (
              af.manual_verified = 1
              OR EXISTS (
                  SELECT 1 FROM asset_people ap
                  WHERE ap.asset_id = af.asset_id
                    AND TRIM(LOWER(ap.person_name)) = TRIM(LOWER(?))
              )
          )
        """,
        (clean, clean),
    ).fetchall():
        vec = _unpack_norm_vec(blob)
        if not vec:
            continue
        dec = _decade_bucket(dt_utc)
        buckets.setdefault(dec, []).append(vec)
        buckets.setdefault("all", []).append(vec)

    conn.execute("DELETE FROM people_prototypes WHERE TRIM(LOWER(person_name)) = TRIM(LOWER(?))", (clean,))
    inserted = 0
    for dec, vecs in buckets.items():
        if not vecs:
            continue
        dim = len(vecs[0])
        aligned = [v for v in vecs if len(v) == dim]
        if not aligned:
            continue
        acc = [0.0] * dim
        for v in aligned:
            for i in range(dim):
                acc[i] += v[i]
        norm_sq = sum(x * x for x in acc)
        if norm_sq <= 1e-12:
            continue
        inv = 1.0 / math.sqrt(norm_sq)
        centroid = [x * inv for x in acc]
        conn.execute(
            """
            INSERT OR REPLACE INTO people_prototypes (person_name, decade_bucket, is_family, embedding, sample_count, updated_at_utc)
            VALUES (?, ?, 0, ?, ?, datetime('now'))
            """,
            (clean, dec, _pack_vec(centroid), len(aligned)),
        )
        inserted += 1
    return inserted


def _rematch_unverified_in_db(
    conn: sqlite3.Connection,
    threshold: float = DEFAULT_MATCH_THRESHOLD,
    margin: float = DEFAULT_MATCH_MARGIN,
) -> int:
    protos: list[tuple[str, list[float]]] = []
    person_samples: dict[str, int] = {}
    for pname, blob, scnt in conn.execute(
        "SELECT person_name, embedding, COALESCE(sample_count, 1) FROM people_prototypes WHERE embedding IS NOT NULL AND TRIM(COALESCE(person_name, '')) != ''"
    ).fetchall():
        vec = _unpack_norm_vec(blob)
        if vec:
            nm = str(pname).strip()
            protos.append((nm, vec))
            s_int = int(scnt or 1)
            if s_int > person_samples.get(nm, 0):
                person_samples[nm] = s_int
    if not protos:
        return 0
    dim = len(protos[0][1])
    protos = [(n, v) for n, v in protos if len(v) == dim]

    updates: list[tuple[Optional[str], float, int]] = []
    touched_assets: set[str] = set()
    newly_matched = 0
    for fid, aid, blob, old_name in conn.execute(
        "SELECT id, asset_id, embedding, person_name FROM asset_faces WHERE manual_verified = 0 AND embedding IS NOT NULL"
    ).fetchall():
        vec = _unpack_norm_vec(blob)
        if not vec or len(vec) != dim:
            continue
        best_by_person: dict[str, float] = {}
        for pname, pvec in protos:
            sim = sum(a * b for a, b in zip(pvec, vec))
            prev = best_by_person.get(pname)
            if prev is None or sim > prev:
                best_by_person[pname] = sim
        ranked = sorted(best_by_person.items(), key=lambda kv: kv[1], reverse=True)
        best_name, best_sim = ranked[0]
        req_thresh = max(threshold, 0.52) if person_samples.get(best_name, 1) < 3 else threshold
        if best_sim < req_thresh or (len(ranked) >= 2 and (best_sim - ranked[1][1]) < margin):
            new_name = None
        else:
            new_name = best_name
        if new_name != old_name:
            updates.append((new_name, round(float(best_sim), 4), int(fid)))
            touched_assets.add(str(aid))
            if new_name and not old_name:
                newly_matched += 1

    if updates:
        conn.executemany(
            "UPDATE asset_faces SET person_name = ?, match_confidence = ? WHERE id = ?",
            updates,
        )
        for aid in touched_assets:
            nc = conn.execute(
                "SELECT COUNT(*) FROM asset_faces WHERE asset_id = ? AND TRIM(COALESCE(person_name, '')) != ''",
                (aid,),
            ).fetchone()[0]
            conn.execute("UPDATE asset_face_scan_status SET named_count = ? WHERE asset_id = ?", (int(nc), aid))
    return newly_matched


def _load_known_people_list(conn: sqlite3.Connection, tables: set[str]) -> list[str]:
    names: dict[str, str] = {}
    for tbl, col in (
        ("people_prototypes", "person_name"),
        ("asset_people", "person_name"),
        ("people_channels", "person_name"),
    ):
        if tbl in tables:
            try:
                for (val,) in conn.execute(
                    f"SELECT DISTINCT TRIM({col}) FROM {tbl} WHERE TRIM(COALESCE({col}, '')) != ''"
                ).fetchall():
                    if val:
                        names.setdefault(str(val).lower(), str(val))
            except sqlite3.OperationalError:
                pass
    return sorted(names.values(), key=lambda s: s.lower())


@router.get("/faces/asset/{asset_id}")
def get_asset_faces(asset_id: str):
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable", "faces": [], "known_people": []}
    aid = (asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required", "faces": [], "known_people": []}
    conn = sqlite3.connect(f"file:{m.MEDIA_DB_PATH}?mode=ro", uri=True, timeout=10)
    try:
        tables = _ensure_tables_readonly_safe(conn)
        known_people = _load_known_people_list(conn, tables)
        if "asset_faces" not in tables:
            return {"ok": True, "asset_id": aid, "scanned": False, "faces": [], "known_people": known_people}
        scanned = False
        if "asset_face_scan_status" in tables:
            row_s = conn.execute(
                "SELECT status FROM asset_face_scan_status WHERE asset_id = ? LIMIT 1", (aid,)
            ).fetchone()
            scanned = row_s is not None
        faces_out = []
        for (
            fid,
            fidx,
            bbox_js,
            det_s,
            fqual,
            age_est,
            gender,
            pname,
            mconf,
            mver,
            src,
        ) in conn.execute(
            """
            SELECT id, face_idx, bbox_json, COALESCE(det_score, 0.0), COALESCE(face_quality, 0.0),
                   age_est, gender, COALESCE(person_name, ''), COALESCE(match_confidence, 0.0),
                   COALESCE(manual_verified, 0), COALESCE(source, 'insightface')
            FROM asset_faces
            WHERE asset_id = ?
            ORDER BY face_idx ASC
            """,
            (aid,),
        ).fetchall():
            try:
                bbox = json.loads(bbox_js) if bbox_js else None
            except Exception:
                bbox = None
            faces_out.append(
                {
                    "id": int(fid),
                    "face_idx": int(fidx),
                    "bbox": bbox,
                    "det_score": round(float(det_s or 0.0), 4),
                    "face_quality": round(float(fqual or 0.0), 4),
                    "age_est": int(age_est) if age_est is not None else None,
                    "gender": gender or None,
                    "person_name": str(pname or "").strip(),
                    "match_confidence": round(float(mconf or 0.0), 4),
                    "manual_verified": bool(mver),
                    "source": src or "insightface",
                }
            )
        return {
            "ok": True,
            "asset_id": aid,
            "scanned": scanned,
            "faces": faces_out,
            "known_people": known_people,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc), "faces": [], "known_people": []}
    finally:
        conn.close()


@router.post("/faces/assign")
def assign_face_person(req: FaceAssignRequest):
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    pname = re.sub(r"\s+", " ", (req.person_name or "").strip())
    if not aid:
        return {"ok": False, "error": "asset_id is required"}

    conn = sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=20)
    conn.execute("PRAGMA busy_timeout = 20000")
    try:
        tables = _ensure_tables_readonly_safe(conn)
        if "asset_faces" not in tables:
            return {"ok": False, "error": "Face tables not initialized yet — run Face Recognition Engine first."}

        if req.face_id is not None:
            row = conn.execute(
                "SELECT id, face_idx, COALESCE(person_name, '') FROM asset_faces WHERE id = ? AND asset_id = ?",
                (req.face_id, aid),
            ).fetchone()
        elif req.face_idx is not None:
            row = conn.execute(
                "SELECT id, face_idx, COALESCE(person_name, '') FROM asset_faces WHERE asset_id = ? AND face_idx = ?",
                (aid, req.face_idx),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT id, face_idx, COALESCE(person_name, '') FROM asset_faces WHERE asset_id = ? ORDER BY face_idx ASC LIMIT 1",
                (aid,),
            ).fetchone()

        if not row:
            return {"ok": False, "error": "Face record not found for asset"}

        fid, fidx, old_name = int(row[0]), int(row[1]), str(row[2] or "").strip()
        if pname:
            conn.execute(
                "UPDATE asset_faces SET person_name = ?, match_confidence = 1.0, manual_verified = 1 WHERE id = ?",
                (pname, fid),
            )
        else:
            conn.execute(
                "UPDATE asset_faces SET person_name = NULL, match_confidence = 0.0, manual_verified = 0 WHERE id = ?",
                (fid,),
            )

        if "asset_face_scan_status" in tables:
            nc = conn.execute(
                "SELECT COUNT(*) FROM asset_faces WHERE asset_id = ? AND TRIM(COALESCE(person_name, '')) != ''",
                (aid,),
            ).fetchone()[0]
            conn.execute("UPDATE asset_face_scan_status SET named_count = ? WHERE asset_id = ?", (int(nc), aid))

        newly_matched = 0
        if "people_prototypes" in tables:
            if old_name and old_name.lower() != pname.lower():
                _rebuild_person_prototypes(conn, old_name)
            if pname:
                _rebuild_person_prototypes(conn, pname)
            newly_matched = _rematch_unverified_in_db(conn, DEFAULT_MATCH_THRESHOLD, DEFAULT_MATCH_MARGIN)

        conn.commit()
        try:
            from backend.routers.media_modules.all_groupings import invalidate_all_groupings_cache

            invalidate_all_groupings_cache()
        except Exception:
            pass

        return {
            "ok": True,
            "asset_id": aid,
            "face_id": fid,
            "face_idx": fidx,
            "person_name": pname,
            "newly_matched_count": newly_matched,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/faces/status")
def get_face_engine_status():
    script_path, pid_file, status_file, log_file = _resolve_face_paths()
    is_running, pid = _is_pid_running(pid_file)

    telemetry: dict = {}
    if status_file.exists():
        try:
            telemetry = json.loads(status_file.read_text(encoding="utf-8"))
        except Exception:
            telemetry = {}

    if is_running:
        engine_status = "RUNNING"
    elif telemetry.get("status") in ("STOPPED", "COMPLETED", "ERROR"):
        engine_status = telemetry["status"]
    else:
        engine_status = "IDLE"

    latest_log = ""
    if log_file.exists():
        try:
            lines = log_file.read_text(encoding="utf-8", errors="replace").splitlines()
            if lines:
                raw = lines[-1].strip()
                latest_log = raw.split("[extract_faces] - ")[-1].strip() if "[extract_faces] - " in raw else raw
        except Exception:
            pass

    stats = {
        "scanned_photos": 0,
        "total_active_photos": 0,
        "moments_qualified_total": 0,
        "moments_qualified_scanned": 0,
        "total_faces": 0,
        "named_faces": 0,
        "prototypes_count": 0,
        "unique_people_count": 0,
    }
    if m.MEDIA_DB_PATH and m.MEDIA_DB_PATH.exists():
        conn = sqlite3.connect(f"file:{m.MEDIA_DB_PATH}?mode=ro", uri=True, timeout=10)
        try:
            tables = _ensure_tables_readonly_safe(conn)
            try:
                stats["total_active_photos"] = int(
                    conn.execute(
                        """
                        SELECT COUNT(*) FROM assets a
                        JOIN ZASSET za ON za.ZUUID = a.asset_id
                        WHERE COALESCE(a.removed_from_source, 0) = 0
                          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                          AND COALESCE(za.ZKIND, 0) = 0
                        """
                    ).fetchone()[0]
                )
            except sqlite3.OperationalError:
                pass
            try:
                min_row = conn.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0").fetchone()
                hist_min = float(min_row[0]) if min_row and min_row[0] else 0.5315
                stats["moments_qualified_total"] = int(
                    conn.execute(
                        """
                        SELECT COUNT(*) FROM assets a
                        JOIN ZASSET za ON za.ZUUID = a.asset_id
                        WHERE COALESCE(a.removed_from_source, 0) = 0
                          AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                          AND COALESCE(za.ZKIND, 0) = 0
                          AND (
                              TRIM(COALESCE(a.MomentsAlbumName, '')) != ''
                              OR COALESCE(a.mobile_apple_photos_featured_photos, 0) = 1
                              OR COALESCE(a.apple_photos_monthly_selection, 0) = 1
                              OR (
                                  (COALESCE(a.aesthetic_score, 0) * 0.875)
                                  + (COALESCE(a.google_favorite, 0) * 0.125)
                                  + (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15)
                                  + (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                              ) > ?
                              OR EXISTS (SELECT 1 FROM media_organizer_album_assets moaa WHERE moaa.asset_id = a.asset_id)
                          )
                        """,
                        (hist_min,),
                    ).fetchone()[0]
                )
            except sqlite3.OperationalError:
                pass

            if "asset_face_scan_status" in tables:
                stats["scanned_photos"] = int(
                    conn.execute("SELECT COUNT(*) FROM asset_face_scan_status").fetchone()[0]
                )
                try:
                    stats["moments_qualified_scanned"] = int(
                        conn.execute(
                            """
                            SELECT COUNT(*) FROM asset_face_scan_status ss
                            JOIN assets a ON a.asset_id = ss.asset_id
                            JOIN ZASSET za ON za.ZUUID = a.asset_id
                            WHERE COALESCE(a.removed_from_source, 0) = 0
                              AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
                              AND COALESCE(za.ZKIND, 0) = 0
                              AND (
                                  TRIM(COALESCE(a.MomentsAlbumName, '')) != ''
                                  OR COALESCE(a.mobile_apple_photos_featured_photos, 0) = 1
                                  OR COALESCE(a.apple_photos_monthly_selection, 0) = 1
                                  OR (
                                      (COALESCE(a.aesthetic_score, 0) * 0.875)
                                      + (COALESCE(a.google_favorite, 0) * 0.125)
                                      + (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15)
                                      + (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                                  ) > ?
                                  OR EXISTS (SELECT 1 FROM media_organizer_album_assets moaa WHERE moaa.asset_id = a.asset_id)
                              )
                            """,
                            (hist_min,),
                        ).fetchone()[0]
                    )
                except sqlite3.OperationalError:
                    pass
            if "asset_faces" in tables:
                stats["total_faces"] = int(conn.execute("SELECT COUNT(*) FROM asset_faces").fetchone()[0])
                stats["named_faces"] = int(
                    conn.execute("SELECT COUNT(*) FROM asset_faces WHERE TRIM(COALESCE(person_name, '')) != ''").fetchone()[0]
                )
            if "people_prototypes" in tables:
                stats["prototypes_count"] = int(conn.execute("SELECT COUNT(*) FROM people_prototypes").fetchone()[0])
                stats["unique_people_count"] = int(
                    conn.execute("SELECT COUNT(DISTINCT LOWER(TRIM(person_name))) FROM people_prototypes").fetchone()[0]
                )
        finally:
            conn.close()

    return {
        "ok": True,
        "status": engine_status,
        "is_running": is_running,
        "pid": pid,
        "script_exists": script_path.exists(),
        "venv_ready": VENV_PYTHON.exists(),
        "telemetry": telemetry,
        "stats": stats,
        "latest_log": latest_log,
        "checked_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
    }


@router.post("/faces/control")
def control_face_engine(req: FaceControlRequest):
    script_path, pid_file, _status_file, _log_file = _resolve_face_paths()
    repo = _resolve_pipeline_repo()
    action = (req.action or "").strip().lower()
    scope = (req.scope or "moments_qualified").strip().lower()
    if scope not in ("moments_qualified", "all", "moment", "rematch"):
        scope = "moments_qualified"

    is_running, pid = _is_pid_running(pid_file)

    def _stop_current() -> tuple[bool, str]:
        if not is_running or not pid:
            try:
                if pid_file.exists():
                    pid_file.unlink()
            except OSError:
                pass
            return True, "Face recognition engine is already stopped."
        try:
            os.kill(pid, signal.SIGTERM)
            for _ in range(30):
                time.sleep(0.1)
                try:
                    os.kill(pid, 0)
                except OSError:
                    break
            return True, f"Stopped face recognition engine (PID: {pid}) cleanly."
        except Exception as exc:
            return False, str(exc)

    if action == "stop":
        ok, msg = _stop_current()
        return {"ok": ok, "status": "STOPPED" if ok else "ERROR", "message": msg}

    if action not in ("start", "restart"):
        return {"ok": False, "error": f"Unknown action: {action}"}

    if action == "restart" and is_running:
        _stop_current()
        is_running = False
        pid = None

    if action == "start" and is_running and pid:
        return {"ok": True, "status": "RUNNING", "pid": pid, "message": f"Face recognition engine is already running (PID: {pid})."}

    if not script_path.exists():
        return {"ok": False, "error": f"Script not found: {script_path}"}

    py_bin = str(VENV_PYTHON) if VENV_PYTHON.exists() else sys.executable
    cmd = [py_bin, "-u", str(script_path), "--scope", scope]
    if req.moment_name and scope == "moment":
        cmd.extend(["--moment-name", req.moment_name.strip()])
    if req.force:
        cmd.append("--force")

    try:
        subprocess.Popen(
            cmd,
            cwd=str(repo),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        new_pid = None
        for _ in range(25):
            time.sleep(0.1)
            ok_live, cand = _is_pid_running(pid_file)
            if ok_live and cand:
                new_pid = cand
                break
        return {
            "ok": True,
            "status": "RUNNING" if new_pid else "STARTING",
            "pid": new_pid,
            "scope": scope,
            "message": f"Started Face Recognition Engine (scope={scope}{f', PID: {new_pid}' if new_pid else ''}).",
        }
    except Exception as exc:
        return {"ok": False, "status": "ERROR", "message": str(exc)}


@router.get("/faces/ranked-assets")
def get_face_ranked_assets(
    limit: int = 100,
    offset: int = 0,
    filter_mode: str = "with_faces",
    person: str = "",
    orientation: str = "all",
    q: str = "",
):
    """Return InsightFace-processed photos ordered by People Rank score."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {
            "ok": False,
            "error": "Media database unavailable",
            "scanned_total": 0,
            "with_faces_total": 0,
            "named_total": 0,
            "unnamed_total": 0,
            "filtered_total": 0,
            "limit": limit,
            "offset": offset,
            "people_counts": [],
            "items": [],
        }

    lim = max(1, min(500, int(limit or 100)))
    off = max(0, int(offset or 0))
    fmode = (filter_mode or "with_faces").strip().lower()
    if fmode not in ("with_faces", "named", "unnamed", "all_scanned"):
        fmode = "with_faces"
    person_lc = (person or "").strip().lower()
    orient_clean = (orientation or "all").strip().lower()
    if orient_clean not in ("all", "portrait", "landscape", "square"):
        orient_clean = "all"
    q_lc = (q or "").strip().lower()

    from .tag_helpers import _compute_people_rank_score

    conn = sqlite3.connect(f"file:{m.MEDIA_DB_PATH}?mode=ro", uri=True, timeout=15)
    try:
        tables = _ensure_tables_readonly_safe(conn)
        if "asset_face_scan_status" not in tables or "asset_faces" not in tables:
            return {
                "ok": True,
                "scanned_total": 0,
                "with_faces_total": 0,
                "named_total": 0,
                "unnamed_total": 0,
                "filtered_total": 0,
                "limit": lim,
                "offset": off,
                "people_counts": [],
                "items": [],
            }

        # Aggregate per-asset face rows from asset_faces
        faces_by_aid: dict[str, dict] = {}
        for aid, pname, fqual, mconf, mver, det_s, age_est, gender in conn.execute(
            """
            SELECT asset_id, COALESCE(person_name, ''), COALESCE(face_quality, 0.0),
                   COALESCE(match_confidence, 0.0), COALESCE(manual_verified, 0),
                   COALESCE(det_score, 0.0), age_est, gender
            FROM asset_faces
            ORDER BY asset_id ASC, face_idx ASC
            """
        ).fetchall():
            if not aid:
                continue
            aid_s = str(aid).strip()
            bucket = faces_by_aid.setdefault(
                aid_s,
                {
                    "face_count": 0,
                    "qual_sum": 0.0,
                    "qual_n": 0,
                    "named_map": {},  # name_lc -> {name, confidence, manual_verified}
                    "faces_summary": [],
                },
            )
            bucket["face_count"] += 1
            qv = float(fqual or 0.0)
            if qv > 0.0:
                bucket["qual_sum"] += qv
                bucket["qual_n"] += 1
            p_clean = re.sub(r"\s+", " ", str(pname or "").strip())
            if p_clean:
                p_lc = p_clean.lower()
                conf_v = round(float(mconf or 0.0), 4)
                ver_v = bool(mver)
                prev = bucket["named_map"].get(p_lc)
                if prev is None or (ver_v and not prev["manual_verified"]) or conf_v > prev["confidence"]:
                    bucket["named_map"][p_lc] = {
                        "name": p_clean,
                        "confidence": conf_v,
                        "manual_verified": ver_v,
                    }
            bucket["faces_summary"].append(
                {
                    "person_name": p_clean,
                    "match_confidence": round(float(mconf or 0.0), 4),
                    "manual_verified": bool(mver),
                    "face_quality": round(qv, 4),
                    "det_score": round(float(det_s or 0.0), 4),
                    "age_est": int(age_est) if age_est is not None else None,
                    "gender": gender or None,
                }
            )

        # Merge Apple Photos confirmed names from asset_people for scanned assets only
        if "asset_people" in tables:
            for aid, pname in conn.execute(
                """
                SELECT ap.asset_id, COALESCE(ap.person_name, '')
                FROM asset_people ap
                JOIN asset_face_scan_status ss ON ss.asset_id = ap.asset_id
                WHERE TRIM(COALESCE(ap.person_name, '')) != ''
                """
            ).fetchall():
                if not aid or not pname:
                    continue
                aid_s = str(aid).strip()
                p_clean = re.sub(r"\s+", " ", str(pname).strip())
                if not p_clean:
                    continue
                bucket = faces_by_aid.get(aid_s)
                if bucket is not None:
                    p_lc = p_clean.lower()
                    if p_lc not in bucket["named_map"]:
                        bucket["named_map"][p_lc] = {
                            "name": p_clean,
                            "confidence": 1.0,
                            "manual_verified": True,
                        }

        # Load Shutterfly publication URLs (asset-level & moment-level)
        moment_sf_url_by_lc: dict[str, tuple[str, str]] = {}
        asset_sf_url_by_aid: dict[str, tuple[str, str]] = {}
        if "curated_moments" in tables:
            try:
                cm_cols = {r[1] for r in conn.execute("PRAGMA table_info(curated_moments)").fetchall()}
                if "shutterfly_url" in cm_cols:
                    for m_nm_c, sf_u_c in conn.execute(
                        """
                        SELECT moment_name, TRIM(COALESCE(shutterfly_url, ''))
                        FROM curated_moments
                        WHERE TRIM(COALESCE(shutterfly_url, '')) != ''
                        """
                    ).fetchall():
                        if m_nm_c and sf_u_c:
                            mc_clean = str(m_nm_c).strip()
                            moment_sf_url_by_lc[mc_clean.lower()] = (str(sf_u_c).strip(), mc_clean)
            except sqlite3.OperationalError:
                pass
        if "publications" in tables:
            try:
                pub_cols = {r[1] for r in conn.execute("PRAGMA table_info(publications)").fetchall()}
                if "published_url" in pub_cols:
                    pub_rows = conn.execute(
                        """
                        SELECT TRIM(COALESCE(asset_uuid, '')),
                               TRIM(COALESCE(moment_name, '')),
                               TRIM(COALESCE(published_url, '')),
                               LOWER(COALESCE(platform, ''))
                        FROM publications
                        ORDER BY rowid DESC
                        """
                    ).fetchall()
                    # First pass: collect latest moment-level Shutterfly URLs
                    for _p_aid, p_mom, p_url, p_plat in pub_rows:
                        if not p_url:
                            continue
                        if "shutterfly" in p_plat or "shutterfly" in p_url.lower():
                            if p_mom and p_mom.lower() not in moment_sf_url_by_lc:
                                moment_sf_url_by_lc[p_mom.lower()] = (p_url, p_mom)
                    # Second pass: resolve asset-level Shutterfly URLs (falling back to row's moment URL)
                    for p_aid, p_mom, p_url, p_plat in pub_rows:
                        if not p_aid or p_aid in asset_sf_url_by_aid:
                            continue
                        is_sf = "shutterfly" in p_plat or (p_url and "shutterfly" in p_url.lower())
                        if not is_sf:
                            continue
                        resolved_url = p_url
                        resolved_lbl = p_mom
                        if not resolved_url and p_mom:
                            m_hit = moment_sf_url_by_lc.get(p_mom.lower())
                            if m_hit:
                                resolved_url, resolved_lbl = m_hit[0], m_hit[1]
                        if resolved_url:
                            asset_sf_url_by_aid[p_aid] = (resolved_url, resolved_lbl)
            except sqlite3.OperationalError:
                pass

        rows = conn.execute(
            """
            SELECT
                a.asset_id,
                COALESCE(a.original_filename, ''),
                CASE WHEN a.ignore_continuity_check = 0 OR a.ignore_continuity_check IS NULL THEN
                    (COALESCE(a.aesthetic_score, 0) * 0.875)
                    + (COALESCE(a.google_favorite, 0) * 0.125)
                    + (COALESCE(a.apple_photos_monthly_selection, 0) * 0.15)
                    + (COALESCE(a.mobile_apple_photos_featured_photos, 0) * 0.15)
                ELSE 0.0 END AS score_normalized,
                COALESCE(a.date_created_utc, ''),
                COALESCE(a.month, substr(COALESCE(a.date_created_utc, ''), 1, 7), ''),
                COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, ''),
                COALESCE(a.MomentsAlbumName, ''),
                COALESCE(ss.face_count, 0),
                COALESCE(ss.named_count, 0),
                COALESCE(ss.scanned_at_utc, ''),
                COALESCE(z.ZWIDTH, 0),
                COALESCE(z.ZHEIGHT, 0)
            FROM asset_face_scan_status ss
            JOIN assets a ON a.asset_id = ss.asset_id
            LEFT JOIN ZASSET z ON z.ZUUID = a.asset_id
            WHERE COALESCE(a.removed_from_source, 0) = 0
              AND COALESCE(z.ZTRASHEDSTATE, 0) = 0
            """
        ).fetchall()

        scanned_total = 0
        with_faces_total = 0
        named_total = 0
        unnamed_total = 0
        people_counts_map: dict[str, dict] = {}
        enriched_all: list[dict] = []

        for aid, fn, sc, dt_utc, mo, device, moment_nm, ss_fc, _ss_nc, scanned_at, zw, zh in rows:
            scanned_total += 1
            w_int = int(zw or 0)
            h_int = int(zh or 0)
            if w_int > 0 and h_int > 0:
                if h_int > w_int:
                    item_orient = "portrait"
                elif w_int > h_int:
                    item_orient = "landscape"
                else:
                    item_orient = "square"
            else:
                item_orient = "unknown"
            aid_s = str(aid).strip()
            fb = faces_by_aid.get(aid_s)
            fc = max(int(ss_fc or 0), int(fb["face_count"] if fb else 0))
            named_objs = sorted(
                (fb["named_map"].values() if fb else []),
                key=lambda x: x["name"].lower(),
            )
            rec_people = [x["name"] for x in named_objs]
            named_cnt = len(rec_people)
            has_faces = fc > 0 or named_cnt > 0
            has_named = named_cnt > 0

            if has_faces:
                with_faces_total += 1
                if has_named:
                    named_total += 1
                    for p_nm in rec_people:
                        p_lc = p_nm.lower()
                        ent = people_counts_map.setdefault(p_lc, {"name": p_nm, "count": 0})
                        ent["count"] += 1
                else:
                    unnamed_total += 1

            avg_qual = round(fb["qual_sum"] / fb["qual_n"], 4) if (fb and fb["qual_n"] > 0) else 0.0
            sc_f = round(float(sc or 0.0), 4)
            fm = {
                "face_count": fc,
                "named_face_count": named_cnt,
                "avg_face_quality": avg_qual,
                "smiling_face_count": 0,
                "closed_eyes_count": 0,
            }
            pr_score = _compute_people_rank_score(sc_f, fm)

            if fmode == "with_faces" and not has_faces:
                continue
            if fmode == "named" and not has_named:
                continue
            if fmode == "unnamed" and not (has_faces and not has_named):
                continue
            if person_lc and not any(p.lower() == person_lc for p in rec_people):
                continue
            if orient_clean != "all" and item_orient != orient_clean:
                continue
            if q_lc:
                hay = f"{fn} {moment_nm} {' '.join(rec_people)} {aid_s}".lower()
                if q_lc not in hay:
                    continue

            sf_url = ""
            sf_scope = ""
            sf_label = ""
            a_sf_hit = asset_sf_url_by_aid.get(aid_s)
            if a_sf_hit:
                sf_url, sf_label = a_sf_hit
                sf_scope = "asset"
            elif moment_nm:
                m_sf_hit = moment_sf_url_by_lc.get(str(moment_nm).strip().lower())
                if m_sf_hit:
                    sf_url, sf_label = m_sf_hit
                    sf_scope = "moment"

            enriched_all.append(
                {
                    "asset_id": aid_s,
                    "original_filename": fn or aid_s,
                    "score_normalized": sc_f,
                    "people_rank_score": pr_score,
                    "date_created_utc": (dt_utc or "")[:19],
                    "month": mo or "",
                    "device": device or "",
                    "moment_name": moment_nm or "",
                    "face_count": fc,
                    "named_face_count": named_cnt,
                    "recognized_people": rec_people,
                    "matched_people_details": named_objs,
                    "avg_face_quality": avg_qual,
                    "scanned_at_utc": scanned_at or "",
                    "has_faces": has_faces,
                    "width": w_int,
                    "height": h_int,
                    "orientation": item_orient,
                    "shutterfly_url": sf_url,
                    "shutterfly_scope": sf_scope,
                    "shutterfly_label": sf_label,
                }
            )

        enriched_all.sort(
            key=lambda x: (
                -(1 if x["has_faces"] else 0),
                -float(x["people_rank_score"]),
                -float(x["score_normalized"]),
                str(x["date_created_utc"] or "9999"),
            )
        )
        for idx, item in enumerate(enriched_all, start=1):
            item["rank"] = idx

        people_counts = sorted(
            people_counts_map.values(),
            key=lambda x: (-int(x["count"]), x["name"].lower()),
        )

        return {
            "ok": True,
            "scanned_total": scanned_total,
            "with_faces_total": with_faces_total,
            "named_total": named_total,
            "unnamed_total": unnamed_total,
            "filtered_total": len(enriched_all),
            "limit": lim,
            "offset": off,
            "people_counts": people_counts,
            "items": enriched_all[off : off + lim],
        }
    except Exception as exc:
        return {
            "ok": False,
            "error": str(exc),
            "scanned_total": 0,
            "with_faces_total": 0,
            "named_total": 0,
            "unnamed_total": 0,
            "filtered_total": 0,
            "limit": lim,
            "offset": off,
            "people_counts": [],
            "items": [],
        }
    finally:
        conn.close()
