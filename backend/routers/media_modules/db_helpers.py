"""Shared SQLite & Apple Photos DB helpers for media sub-routers.

Centralizes:
- All-Media `Photos.sqlite` path discovery and safe read-only connections
- File-mtime-cached DB schema capability lookups (tables, views, columns)
- Canonical `PUBLISHED_ASSETS_CTE` for v3/v4 Featured & Published metrics
- Unified Shutterfly URL resolution across `curated_moments` and `publications`
"""

from __future__ import annotations

import re
import sqlite3
import threading
from pathlib import Path
from typing import Iterable, Optional

ALL_MEDIA_LIBRARY_PATH = Path("/Volumes/Extreme Pro/Photos Library/All-Media.photoslibrary")
ALL_MEDIA_PHOTOS_DB_PATH = ALL_MEDIA_LIBRARY_PATH / "database" / "Photos.sqlite"

ALL_MEDIA_PHOTOS_DB_CANDIDATES: tuple[Path, ...] = (
    ALL_MEDIA_PHOTOS_DB_PATH,
    Path("/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
    Path("/Volumes/Macintosh HD/Users/nickolaycohen/Photos Library DB/All-Media-Extreme/database/Photos.sqlite"),
)

# Canonical SQL CTE for v3/v4 Featured & Published organizer assets
PUBLISHED_ASSETS_CTE = """
WITH pub_assets AS (
    SELECT DISTINCT moaa.asset_id
    FROM media_organizer_album_assets moaa
    JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
    LEFT JOIN curated_moments cm ON LOWER(TRIM(cm.moment_name)) = LOWER(TRIM(moa.album_name))
    WHERE COALESCE(moa.library_scope, 'all_media') = 'organizer'
      AND moa.is_folder = 0
      AND (
          moa.parent_folder_name = 'Published'
          OR moa.parent_folder_name = 'Featured'
          OR moa.parent_folder_name LIKE 'Featured/%'
      )
      AND (
          COALESCE(cm.photos_curated_exists, 0) = 0
          OR moa.parent_folder_name = 'Featured'
          OR moa.parent_folder_name LIKE 'Featured/%'
      )
      AND moaa.asset_id IS NOT NULL
)
"""

_SCHEMA_CACHE_LOCK = threading.Lock()
_SCHEMA_CACHE: dict[tuple[str, int, int, int, int], dict] = {}
_SCHEMA_CACHE_MAX = 8


def resolve_all_media_photos_db_path() -> Optional[Path]:
    """Return the first accessible All-Media Photos.sqlite path (preferring live SSD)."""
    for cand in ALL_MEDIA_PHOTOS_DB_CANDIDATES:
        try:
            if cand.exists():
                return cand
        except OSError:
            continue
    return None


def connect_all_media_photos_ro(
    timeout: float = 3.0,
) -> tuple[Optional[sqlite3.Connection], Optional[Path]]:
    """Open the All-Media Photos.sqlite database read-only, falling back to immutable=1."""
    db_path = resolve_all_media_photos_db_path()
    if not db_path:
        return None, None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=timeout)
        return conn, db_path
    except sqlite3.OperationalError:
        try:
            conn = sqlite3.connect(
                f"file:{db_path}?mode=ro&immutable=1",
                uri=True,
                timeout=timeout,
            )
            return conn, db_path
        except Exception:
            return None, db_path
    except Exception:
        return None, db_path


def _resolve_conn_db_path(conn: sqlite3.Connection, db_path: Optional[Path]) -> Optional[Path]:
    if db_path is not None:
        return Path(db_path)
    try:
        for _seq, name, file_str in conn.execute("PRAGMA database_list").fetchall():
            if name == "main" and file_str:
                return Path(file_str)
    except Exception:
        pass
    return None


def _file_sig(p: Path) -> Optional[tuple[str, int, int, int, int]]:
    try:
        st = p.stat()
    except OSError:
        return None
    wal_mtime = 0
    wal_size = 0
    wal_path = Path(f"{p}-wal")
    try:
        if wal_path.exists():
            wst = wal_path.stat()
            wal_mtime = wst.st_mtime_ns
            wal_size = wst.st_size
    except OSError:
        pass
    return (str(p), st.st_mtime_ns, st.st_size, wal_mtime, wal_size)


def get_schema_capabilities(
    conn: sqlite3.Connection,
    db_path: Optional[Path] = None,
    table_names: Optional[Iterable[str]] = None,
) -> dict:
    """Return cached `{tables: set[str], columns: dict[str, set[str]]}` for a SQLite DB.

    Cache key includes the DB file and `-wal` `(mtime_ns, size)`, so schema changes
    automatically invalidate without running `PRAGMA table_info` on every HTTP request.
    In-memory databases bypass the cache.
    """
    resolved = _resolve_conn_db_path(conn, db_path)
    cache_key = _file_sig(resolved) if resolved else None

    entry: Optional[dict] = None
    if cache_key is not None:
        with _SCHEMA_CACHE_LOCK:
            entry = _SCHEMA_CACHE.get(cache_key)

    if entry is None:
        try:
            tables = {
                str(r[0])
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')"
                ).fetchall()
                if r and r[0]
            }
        except Exception:
            tables = set()
        entry = {"tables": tables, "columns": {}}
        if cache_key is not None:
            with _SCHEMA_CACHE_LOCK:
                if len(_SCHEMA_CACHE) >= _SCHEMA_CACHE_MAX:
                    _SCHEMA_CACHE.clear()
                _SCHEMA_CACHE[cache_key] = entry

    if table_names:
        tables_set: set[str] = entry["tables"]
        cols_map: dict[str, set[str]] = entry["columns"]
        for tbl in table_names:
            if not tbl or tbl not in tables_set:
                continue
            if tbl in cols_map:
                continue
            safe_tbl = tbl.replace('"', '""')
            try:
                cols = {
                    str(r[1])
                    for r in conn.execute(f'PRAGMA table_info("{safe_tbl}")').fetchall()
                    if r and len(r) > 1 and r[1]
                }
            except Exception:
                cols = set()
            if cache_key is not None:
                with _SCHEMA_CACHE_LOCK:
                    cols_map[tbl] = cols
            else:
                cols_map[tbl] = cols

    return entry


def has_table(conn: sqlite3.Connection, table_name: str, db_path: Optional[Path] = None) -> bool:
    return table_name in get_schema_capabilities(conn, db_path=db_path)["tables"]


def get_table_columns(
    conn: sqlite3.Connection, table_name: str, db_path: Optional[Path] = None
) -> set[str]:
    caps = get_schema_capabilities(conn, db_path=db_path, table_names=(table_name,))
    return caps["columns"].get(table_name, set())


def load_shutterfly_url_maps(
    conn: sqlite3.Connection, db_path: Optional[Path] = None
) -> tuple[dict[str, tuple[str, str]], dict[str, tuple[str, str]]]:
    """Load `(moment_sf_url_by_lc, asset_sf_url_by_aid)` across `curated_moments` & `publications`.

    - `moment_sf_url_by_lc[moment_name.lower()] = (url, display_moment_name)`
      prefers `curated_moments.shutterfly_url`, falling back to the latest Shutterfly
      row in `publications` (`ORDER BY rowid DESC`).
    - `asset_sf_url_by_aid[asset_uuid] = (url, display_moment_name)`
      prefers the latest asset-level Shutterfly row in `publications`, falling back
      to that row's moment URL when `published_url` is blank.
    """
    moment_sf_url_by_lc: dict[str, tuple[str, str]] = {}
    asset_sf_url_by_aid: dict[str, tuple[str, str]] = {}

    caps = get_schema_capabilities(
        conn,
        db_path=db_path,
        table_names=("curated_moments", "publications"),
    )
    tables = caps["tables"]
    cols_map = caps["columns"]

    if "curated_moments" in tables and "shutterfly_url" in cols_map.get("curated_moments", set()):
        try:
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

    if "publications" in tables and "published_url" in cols_map.get("publications", set()):
        try:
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
                is_sf = "shutterfly" in p_plat or bool(p_url and "shutterfly" in p_url.lower())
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

    return moment_sf_url_by_lc, asset_sf_url_by_aid


def load_asset_face_maps(
    conn: sqlite3.Connection, db_path: Optional[Path] = None
) -> tuple[dict[str, tuple[int, int, str]], dict[str, dict]]:
    """Load `(scanned_map, faces_by_aid)` across `asset_face_scan_status`, `asset_faces`, & `asset_people`.

    - `scanned_map[asset_id] = (face_count, named_count, scanned_at_utc)`
    - `faces_by_aid[asset_id] = {"face_count", "qual_sum", "qual_n", "named_map"}`
      where `named_map[name_lc] = {"name", "confidence", "manual_verified"}`.
    """
    tables = get_schema_capabilities(conn, db_path=db_path)["tables"]
    if "asset_face_scan_status" not in tables or "asset_faces" not in tables:
        return {}, {}

    scanned_map: dict[str, tuple[int, int, str]] = {}
    for aid, fc, nc, scanned_at in conn.execute(
        """
        SELECT asset_id, COALESCE(face_count, 0), COALESCE(named_count, 0), COALESCE(scanned_at_utc, '')
        FROM asset_face_scan_status
        WHERE asset_id IS NOT NULL AND TRIM(asset_id) != ''
        """
    ).fetchall():
        aid_s = str(aid).strip()
        if aid_s:
            scanned_map[aid_s] = (int(fc or 0), int(nc or 0), str(scanned_at or ""))

    faces_by_aid: dict[str, dict] = {}
    for aid, pname, fqual, mconf, mver in conn.execute(
        """
        SELECT asset_id, COALESCE(person_name, ''), COALESCE(face_quality, 0.0),
               COALESCE(match_confidence, 0.0), COALESCE(manual_verified, 0)
        FROM asset_faces
        ORDER BY asset_id ASC, face_idx ASC
        """
    ).fetchall():
        if not aid:
            continue
        aid_s = str(aid).strip()
        if not aid_s:
            continue
        bucket = faces_by_aid.setdefault(
            aid_s,
            {
                "face_count": 0,
                "qual_sum": 0.0,
                "qual_n": 0,
                "named_map": {},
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
            if bucket is None and aid_s in scanned_map:
                bucket = faces_by_aid.setdefault(
                    aid_s,
                    {
                        "face_count": 0,
                        "qual_sum": 0.0,
                        "qual_n": 0,
                        "named_map": {},
                    },
                )
            if bucket is not None:
                p_lc = p_clean.lower()
                if p_lc not in bucket["named_map"]:
                    bucket["named_map"][p_lc] = {
                        "name": p_clean,
                        "confidence": 1.0,
                        "manual_verified": True,
                    }

    return scanned_map, faces_by_aid
