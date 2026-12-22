"""Apple Vision FeaturePrint similarity engine & leader-anchored Card Deck clustering.

Cycle-free: safe to import standalone without FastAPI or `backend.routers.media`.
Uses macOS `VNGenerateImageFeaturePrintRequest` (Rev 2, 768-D unit-L2 float vectors)
via the compiled native helper `backend/bin/vision_featureprint`, caching vectors
in SQLite (`asset_vision_featureprints`).
"""

from __future__ import annotations

import base64
import json
import math
import sqlite3
import struct
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from backend.routers.media_modules.media_core import (
    APPLE_PHOTOS_LIBRARY_PATH,
    BASE_DIR,
    _commit_with_retry,
    _iter_id_chunks,
    _parse_utc_dt,
    _safe_path_exists,
)

VISION_SWIFT_SRC = BASE_DIR / "backend" / "scripts" / "vision_featureprint.swift"
VISION_BIN_PATH = BASE_DIR / "backend" / "bin" / "vision_featureprint"

_FALLBACK_ORIG_EXTS = (".jpg", ".jpeg", ".png", ".heic", ".webp", ".tiff")
_DERIVATIVE_SUFFIXES = ("_1_105_c.jpeg", "_1_102_o.jpeg", "_1_100_o.jpeg")

_SENSITIVITY_PARAMS: dict[str, tuple[float, float, float]] = {
    # (max_dist, people_time_dist, time_window_sec)
    "tight": (0.46, 0.50, 300.0),
    "balanced": (0.56, 0.64, 900.0),
    "loose": (0.68, 0.74, 1800.0),
}


def ensure_vision_featureprints_table(conn: sqlite3.Connection) -> bool:
    """Idempotently create `asset_vision_featureprints` cache table."""
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS asset_vision_featureprints (
                asset_id TEXT PRIMARY KEY,
                revision INTEGER NOT NULL,
                dim INTEGER NOT NULL,
                vector_blob BLOB NOT NULL,
                source_path TEXT DEFAULT '',
                computed_at_utc TEXT NOT NULL
            )
            """
        )
        return True
    except sqlite3.OperationalError:
        return False


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1",
        (table_name,),
    ).fetchone()
    return row is not None


def ensure_vision_binary() -> Optional[Path]:
    """Return path to compiled `vision_featureprint` binary, compiling from Swift source if needed."""
    if not _safe_path_exists(VISION_SWIFT_SRC):
        return VISION_BIN_PATH if _safe_path_exists(VISION_BIN_PATH) else None

    if _safe_path_exists(VISION_BIN_PATH):
        try:
            if VISION_BIN_PATH.stat().st_mtime >= VISION_SWIFT_SRC.stat().st_mtime:
                return VISION_BIN_PATH
        except OSError:
            return VISION_BIN_PATH

    try:
        VISION_BIN_PATH.parent.mkdir(parents=True, exist_ok=True)
        res = subprocess.run(
            [
                "swiftc",
                "-O",
                "-module-cache-path",
                "/tmp/swift-modcache",
                str(VISION_SWIFT_SRC),
                "-o",
                str(VISION_BIN_PATH),
            ],
            capture_output=True,
            text=True,
            timeout=90,
        )
        if res.returncode == 0 and _safe_path_exists(VISION_BIN_PATH):
            return VISION_BIN_PATH
    except Exception:
        pass
    return VISION_BIN_PATH if _safe_path_exists(VISION_BIN_PATH) else None


def resolve_asset_thumbnail_paths(conn: sqlite3.Connection, asset_ids: list[str]) -> dict[str, Path]:
    """Resolve readable thumbnail (or photo original) paths from All-Media.photoslibrary."""
    if not asset_ids or not _safe_path_exists(APPLE_PHOTOS_LIBRARY_PATH):
        return {}
    if not _table_exists(conn, "ZASSET"):
        return {}

    unique_ids = list(dict.fromkeys(str(a).strip() for a in asset_ids if str(a).strip()))
    resolved: dict[str, Path] = {}

    for chunk in _iter_id_chunks(unique_ids, 600):
        ph = ",".join("?" for _ in chunk)
        try:
            rows = conn.execute(
                f"SELECT ZUUID, ZDIRECTORY, ZFILENAME FROM ZASSET WHERE ZUUID IN ({ph})",
                chunk,
            ).fetchall()
        except sqlite3.OperationalError:
            break

        for aid, zdir, zfn in rows:
            aid_s = str(aid or "").strip()
            zdir_s = str(zdir or "").strip()
            zfn_s = str(zfn or "").strip()
            if not aid_s or not zdir_s:
                continue

            deriv_dir = APPLE_PHOTOS_LIBRARY_PATH / "resources" / "derivatives" / zdir_s
            found: Optional[Path] = None
            for suffix in _DERIVATIVE_SUFFIXES:
                cand = deriv_dir / f"{aid_s}{suffix}"
                if _safe_path_exists(cand):
                    found = cand
                    break

            if found is None and _safe_path_exists(deriv_dir):
                try:
                    for p in deriv_dir.glob(f"{aid_s}*.jpeg"):
                        if _safe_path_exists(p):
                            found = p
                            break
                except OSError:
                    pass

            if found is None and zfn_s and zfn_s.lower().endswith(_FALLBACK_ORIG_EXTS):
                orig_cand = APPLE_PHOTOS_LIBRARY_PATH / "originals" / zdir_s / zfn_s
                if _safe_path_exists(orig_cand):
                    found = orig_cand

            if found is not None:
                resolved[aid_s] = found

    return resolved


def ensure_vision_featureprints_for_assets(
    conn: sqlite3.Connection,
    asset_ids: list[str],
    max_compute: int = 600,
) -> tuple[dict[str, tuple[int, int, tuple[float, ...]]], dict[str, Any]]:
    """Load cached Vision FeaturePrint vectors and compute missing ones on demand via Swift CLI."""
    unique_ids = list(dict.fromkeys(str(a).strip() for a in asset_ids if str(a).strip()))
    vectors: dict[str, tuple[int, int, tuple[float, ...]]] = {}
    if not unique_ids:
        return vectors, {
            "cached_count": 0,
            "computed_now": 0,
            "missing_count": 0,
            "vision_engine": "apple_vision_rev2",
        }

    table_ok = ensure_vision_featureprints_table(conn)
    if table_ok or _table_exists(conn, "asset_vision_featureprints"):
        for chunk in _iter_id_chunks(unique_ids, 600):
            ph = ",".join("?" for _ in chunk)
            try:
                rows = conn.execute(
                    f"""
                    SELECT asset_id, revision, dim, vector_blob
                    FROM asset_vision_featureprints
                    WHERE asset_id IN ({ph})
                    """,
                    chunk,
                ).fetchall()
            except sqlite3.OperationalError:
                break
            for aid, rev, dim, blob in rows:
                if not aid or not blob or not dim:
                    continue
                dim_i = int(dim)
                if len(blob) != dim_i * 4:
                    continue
                try:
                    vec = struct.unpack(f"<{dim_i}f", blob)
                except struct.error:
                    continue
                vectors[str(aid)] = (int(rev or 2), dim_i, vec)

    cached_count = len(vectors)
    missing_ids = [aid for aid in unique_ids if aid not in vectors]
    computed_now = 0
    latest_rev = next((v[0] for v in vectors.values()), 2)

    if missing_ids and max_compute > 0:
        bin_path = ensure_vision_binary()
        if bin_path is not None:
            batch_ids = missing_ids[: int(max_compute)]
            path_map = resolve_asset_thumbnail_paths(conn, batch_ids)
            if path_map:
                payload_lines = [
                    json.dumps({"asset_id": aid, "path": str(path_map[aid])})
                    for aid in batch_ids
                    if aid in path_map
                ]
                stdin_text = "\n".join(payload_lines) + "\n"
                try:
                    proc = subprocess.run(
                        [str(bin_path)],
                        input=stdin_text,
                        capture_output=True,
                        text=True,
                        timeout=90,
                    )
                except Exception:
                    proc = None

                if proc is not None and proc.stdout:
                    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
                    to_insert: list[tuple[str, int, int, bytes, str, str]] = []
                    for raw_line in proc.stdout.splitlines():
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            obj = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if not obj.get("ok"):
                            continue
                        aid = str(obj.get("asset_id") or "").strip()
                        b64 = obj.get("b64")
                        dim_i = int(obj.get("dim") or 0)
                        rev_i = int(obj.get("revision") or 2)
                        if not aid or not b64 or dim_i <= 0:
                            continue
                        try:
                            blob = base64.b64decode(b64)
                        except Exception:
                            continue
                        if len(blob) != dim_i * 4:
                            continue
                        try:
                            vec = struct.unpack(f"<{dim_i}f", blob)
                        except struct.error:
                            continue
                        vectors[aid] = (rev_i, dim_i, vec)
                        latest_rev = rev_i
                        computed_now += 1
                        to_insert.append(
                            (aid, rev_i, dim_i, blob, str(path_map.get(aid, "")), now_utc)
                        )

                    if to_insert and table_ok:
                        try:
                            conn.executemany(
                                """
                                INSERT OR REPLACE INTO asset_vision_featureprints
                                (asset_id, revision, dim, vector_blob, source_path, computed_at_utc)
                                VALUES (?, ?, ?, ?, ?, ?)
                                """,
                                to_insert,
                            )
                            _commit_with_retry(conn)
                        except sqlite3.OperationalError:
                            pass

    remaining_missing = sum(1 for aid in unique_ids if aid not in vectors)
    engine_label = f"apple_vision_rev{latest_rev}" if vectors else "unavailable"
    return vectors, {
        "cached_count": cached_count,
        "computed_now": computed_now,
        "missing_count": remaining_missing,
        "vision_engine": engine_label,
    }


def cluster_candidates_by_vision_similarity(
    candidates: list[dict],
    vectors_by_aid: dict[str, tuple[int, int, tuple[float, ...]]],
    sensitivity: str = "balanced",
) -> list[dict]:
    """Rank-seeded, leader-anchored greedy clustering into Card Decks (non-chaining).

    Iterates `candidates` in their already-sorted order so the top-ranked shot for the
    active sort (`people`, `score`, or `date`) leads each deck.
    """
    sens_key = (sensitivity or "balanced").strip().lower()
    max_dist, people_time_dist, time_window_sec = _SENSITIVITY_PARAMS.get(
        sens_key, _SENSITIVITY_PARAMS["balanced"]
    )

    n = len(candidates)
    if n == 0:
        return []

    dts: list[Optional[datetime]] = [_parse_utc_dt(c.get("date_created_utc")) for c in candidates]
    people_sets: list[set[str]] = [
        {str(p).strip().lower() for p in (c.get("recognized_people") or []) if str(p).strip()}
        for c in candidates
    ]
    vecs: list[Optional[tuple[int, int, tuple[float, ...]]]] = [
        vectors_by_aid.get(str(c.get("asset_id") or "")) for c in candidates
    ]

    assigned = [False] * n
    decks: list[dict] = []

    for i in range(n):
        if assigned[i]:
            continue
        assigned[i] = True
        leader = dict(candidates[i])
        v_l = vecs[i]
        dt_l = dts[i]
        ppl_l = people_sets[i]
        members: list[dict] = []

        if v_l is not None:
            rev_l, dim_l, vec_l = v_l
            for j in range(i + 1, n):
                if assigned[j]:
                    continue
                v_o = vecs[j]
                if v_o is None or v_o[0] != rev_l or v_o[1] != dim_l:
                    continue
                cos = math.sumprod(vec_l, v_o[2])
                if cos > 1.0:
                    cos = 1.0
                elif cos < -1.0:
                    cos = -1.0
                dist = math.sqrt(max(0.0, 2.0 - 2.0 * cos))

                matched = dist <= max_dist
                if (
                    not matched
                    and dist <= people_time_dist
                    and dt_l is not None
                    and dts[j] is not None
                    and ppl_l
                    and people_sets[j]
                    and (ppl_l & people_sets[j])
                ):
                    if abs((dt_l - dts[j]).total_seconds()) <= time_window_sec:
                        matched = True

                if matched:
                    assigned[j] = True
                    m_copy = dict(candidates[j])
                    m_copy["similarity_distance"] = round(dist, 4)
                    m_copy["similarity_pct"] = round(max(0.0, min(100.0, cos * 100.0)), 1)
                    members.append(m_copy)

        all_in_stack = [leader, *members]
        leader["stack_id"] = str(leader.get("asset_id") or "")
        leader["stack_size"] = len(all_in_stack)
        leader["stack_bound_count"] = sum(
            1 for x in all_in_stack if x.get("binding_role") and x.get("binding_role") != "exclude"
        )
        leader["stack_featured_count"] = sum(
            1 for x in all_in_stack if x.get("binding_role") in ("featured", "example")
        )

        if members:
            leader_entry = dict(candidates[i])
            leader_entry["similarity_distance"] = 0.0
            leader_entry["similarity_pct"] = 100.0
            leader["stack_members"] = [leader_entry, *members]
        else:
            leader["stack_members"] = []

        decks.append(leader)

    return decks
