"""Mode [M] Intake Dedup, Grouping Rules & Synthetic Album Helpers."""

import importlib
import json
import os
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter()

from backend.routers.media_modules.media_core import (
    ModeMDedupApplyRequest,
    media_facade as _media_mod,
)


_intake_dedup_cache = {
    "timestamp": 0.0,
    "dup_ids": set(),
}


def _load_dedup_module():
    """Dynamically load dedup_unassigned_moments helper module without duplicating dedup/pHash logic."""
    scripts_dir = _media_mod.REPOS["media-organizer-pipeline"] / "scripts"
    script_path = scripts_dir / "dedup_unassigned_moments.py"
    if not script_path.exists():
        return None
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    import importlib.util

    spec = importlib.util.spec_from_file_location("dedup_unassigned_moments", script_path)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _get_intake_duplicate_ids(force: bool = False) -> set[str]:
    """Computes duplicate unassigned asset IDs via Media-Intake dedup (cached 5m) instead of Photos Merge."""
    now = time.time()
    if not force and (now - _intake_dedup_cache["timestamp"] < 300.0) and _intake_dedup_cache["dup_ids"]:
        return set(_intake_dedup_cache["dup_ids"])
    try:
        mod = _load_dedup_module()
        if mod is None:
            return set(_intake_dedup_cache["dup_ids"])
        res = mod.analyze_unassigned_duplicates(db_path=str(_media_mod.MEDIA_DB_PATH), use_phash=True)
        dup_ids = {d["duplicate_asset_id"] for d in res.get("duplicates", [])}
        _intake_dedup_cache["timestamp"] = now
        _intake_dedup_cache["dup_ids"] = dup_ids
        return set(dup_ids)
    except Exception:
        return set(_intake_dedup_cache["dup_ids"])


def _detect_duplicates_for_asset_list(
    conn: sqlite3.Connection,
    cur: sqlite3.Cursor,
    asset_ids: list[str],
    target_threshold: float,
    excluded_aids: set[str],
    use_phash: bool = True,
) -> dict[str, dict]:
    """Run Media-Intake tier matching (Exact Byte, Same Name+Time, pHash) for a Moment's asset list."""
    target_set = {aid for aid in asset_ids if aid and aid not in excluded_aids}
    if not target_set:
        return {}
    try:
        mod = _load_dedup_module()
    except Exception:
        return {}
    if mod is None:
        return {}

    try:
        mod.ensure_phash_cache_table(conn)
        ph_t = ",".join("?" for _ in target_set)
        dt_rows = cur.execute(
            f"""
            SELECT datetime(za.ZDATECREATED + 978307200, 'unixepoch')
            FROM ZASSET za
            WHERE za.ZUUID IN ({ph_t}) AND COALESCE(za.ZTRASHEDSTATE, 0) = 0
            """,
            tuple(sorted(target_set)),
        ).fetchall()
        cand_dates: set[str] = set()
        for (dt_s,) in dt_rows:
            if dt_s and len(dt_s) >= 10:
                try:
                    dt_b = datetime.strptime(dt_s[:10], "%Y-%m-%d")
                    for delta in (-1, 0, 1):
                        cand_dates.add((dt_b + timedelta(days=delta)).strftime("%Y-%m-%d"))
                except ValueError:
                    pass
        if not cand_dates:
            return {}

        date_list = sorted(cand_dates)
        ph_d = ",".join("?" for _ in date_list)
        try:
            ast_cols = {r[1] for r in cur.execute("PRAGMA table_info(assets)").fetchall()}
        except sqlite3.Error:
            ast_cols = set()
        org_feat_expr = "COALESCE(ast.organizer_featured, 0)" if "organizer_featured" in ast_cols else "0"
        apple_feat_expr = "COALESCE(ast.mobile_apple_photos_featured_photos, 0)" if "mobile_apple_photos_featured_photos" in ast_cols else "0"
        monthly_sel_expr = "COALESCE(ast.apple_photos_monthly_selection, 0)" if "apple_photos_monthly_selection" in ast_cols else "0"

        pool_rows = cur.execute(
            f"""
            SELECT za.ZUUID,
                   COALESCE(aaa.ZORIGINALFILENAME, za.ZFILENAME),
                   datetime(za.ZDATECREATED + 978307200, 'unixepoch'),
                   za.ZDIRECTORY,
                   za.ZFILENAME,
                   COALESCE(aaa.ZORIGINALFILESIZE, 0),
                   COALESCE(za.ZKIND, 0),
                   COALESCE(za.ZWIDTH, 0),
                   COALESCE(za.ZHEIGHT, 0),
                   (za.ZDATECREATED + 978307200),
                   ast.MomentsAlbumName,
                   COALESCE(v.score_normalized, ast.aesthetic_score, 0.0),
                   COALESCE(ast.apple_favorite, 0),
                   COALESCE(ast.google_favorite, 0),
                   COALESCE(ast.month, ''),
                   COALESCE(za.ZFAVORITE, 0),
                   {apple_feat_expr},
                   {monthly_sel_expr},
                   {org_feat_expr}
            FROM ZASSET za
            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES
            LEFT JOIN assets ast ON ast.asset_id = za.ZUUID
            LEFT JOIN ranked_assets_view v ON v.asset_id = za.ZUUID
            WHERE COALESCE(za.ZTRASHEDSTATE, 0) = 0
              AND COALESCE(ast.removed_from_source, 0) = 0
              AND substr(datetime(za.ZDATECREATED + 978307200, 'unixepoch'), 1, 10) IN ({ph_d})
            """,
            tuple(date_list),
        ).fetchall()

        published_aids: set[str] = set()
        tag_counts_by_aid: dict[str, int] = {}
        pool_aid_list = [r[0] for r in pool_rows if r[0] and r[0] not in excluded_aids]
        for idx_c in range(0, len(pool_aid_list), 450):
            ch = pool_aid_list[idx_c : idx_c + 450]
            ph_c = ",".join("?" for _ in ch)
            try:
                for (p_aid,) in cur.execute(
                    f"SELECT DISTINCT asset_uuid FROM publications WHERE asset_uuid IN ({ph_c})",
                    tuple(ch),
                ).fetchall():
                    if p_aid:
                        published_aids.add(p_aid)
            except sqlite3.Error:
                pass
            try:
                for t_aid, t_cnt in cur.execute(
                    f"SELECT asset_id, COUNT(*) FROM moment_tags WHERE asset_id IN ({ph_c}) GROUP BY asset_id",
                    tuple(ch),
                ).fetchall():
                    if t_aid:
                        tag_counts_by_aid[t_aid] = int(t_cnt or 0)
            except sqlite3.Error:
                pass

        pool_map: dict[str, dict] = {}
        by_date_kind: dict[tuple[str, int], list[dict]] = {}
        by_date_stem: dict[tuple[str, str], list[dict]] = {}
        for row in pool_rows:
            aid = row[0]
            if aid in excluded_aids:
                continue
            fn = row[1] or row[4] or ""
            dt = row[2] or ""
            info = {
                "asset_id": aid,
                "filename": fn,
                "date_utc": dt,
                "ymd": dt[:10] if len(dt) >= 10 else "",
                "zdir": row[3] or "",
                "zfilename": row[4] or "",
                "size": int(row[5] or 0),
                "kind": int(row[6] or 0),
                "width": int(row[7] or 0),
                "height": int(row[8] or 0),
                "unix_ts": float(row[9] or 0.0),
                "moment": row[10] or "",
                "score": float(row[11] or 0.0),
                "apple_favorite": 1 if (int(row[12] or 0) or int(row[15] or 0)) else 0,
                "google_favorite": int(row[13] or 0),
                "month": row[14] or (dt[:7] if len(dt) >= 7 else ""),
                "apple_featured": int(row[16] or 0),
                "apple_monthly_selection": int(row[17] or 0),
                "organizer_featured": int(row[18] or 0),
                "is_published": 1 if aid in published_aids else 0,
                "tag_count": tag_counts_by_aid.get(aid, 0),
                "stem": mod.normalize_filename_stem(fn),
                "ext": os.path.splitext(fn.lower())[1].lstrip("."),
            }
            pool_map[aid] = info
            if info["ymd"]:
                by_date_kind.setdefault((info["ymd"], info["kind"]), []).append(info)
                if info["stem"]:
                    by_date_stem.setdefault((info["ymd"], info["stem"]), []).append(info)

        cached_hashes_db = {
            r[0]: r[1]
            for r in cur.execute("SELECT asset_id, phash FROM asset_phash_cache WHERE phash IS NOT NULL").fetchall()
        }
        hash_int_cache: dict[str, Optional[int]] = {}
        new_hashes_to_persist: list[tuple[str, str, int, str]] = []
        allow_live_phash = len(target_set) <= 10

        def _get_phash_int(info: dict) -> Optional[int]:
            a_id = info["asset_id"]
            if a_id in hash_int_cache:
                return hash_int_cache[a_id]
            if a_id in cached_hashes_db:
                try:
                    val = int(cached_hashes_db[a_id], 16)
                    hash_int_cache[a_id] = val
                    return val
                except Exception:
                    pass
            if allow_live_phash and getattr(mod, "HAS_IMAGEHASH", False):
                _, h_hex = mod.compute_asset_phash(a_id, info["zdir"], info["zfilename"])
                if h_hex:
                    new_hashes_to_persist.append((a_id, info["zfilename"], info["size"], h_hex))
                    try:
                        val = int(h_hex, 16)
                        hash_int_cache[a_id] = val
                        return val
                    except Exception:
                        pass
            hash_int_cache[a_id] = None
            return None

        uf = mod._UnionFind(pool_map.keys())
        edge_meta: dict[tuple[str, str], dict] = {}

        def _record(a_id: str, b_id: str, tier: str, dist: int, sim: float) -> None:
            uf.union(a_id, b_id)
            key = (a_id, b_id) if a_id < b_id else (b_id, a_id)
            prev = edge_meta.get(key)
            if not prev or sim > prev["similarity_pct"] or (sim == prev["similarity_pct"] and dist < prev["hamming_distance"]):
                edge_meta[key] = {
                    "match_tier": tier,
                    "hamming_distance": dist,
                    "similarity_pct": round(sim, 2),
                }

        for aid in sorted(target_set):
            me = pool_map.get(aid)
            if not me or not me["ymd"]:
                continue
            try:
                base_dt = datetime.strptime(me["ymd"], "%Y-%m-%d")
            except ValueError:
                continue
            cands = []
            for delta in (-1, 0, 1):
                d_str = (base_dt + timedelta(days=delta)).strftime("%Y-%m-%d")
                cands.extend(by_date_kind.get((d_str, me["kind"]), []))

            # Also pair same-stem photo + video (e.g. Live Photo companion IMG_7098.HEIC + IMG_7098.MOV)
            if me["stem"]:
                for delta in (-1, 0, 1):
                    d_str = (base_dt + timedelta(days=delta)).strftime("%Y-%m-%d")
                    for c in by_date_stem.get((d_str, me["stem"]), []):
                        if c["asset_id"] == aid or c["kind"] == me["kind"]:
                            continue
                        if abs(c["unix_ts"] - me["unix_ts"]) <= 30.0:
                            _record(aid, c["asset_id"], "Tier 2: Same-Name Photo+Video Pair", 0, 99.0)

            matched_meta = False
            for c in cands:
                cid = c["asset_id"]
                if cid == aid:
                    continue
                dt_diff = abs(c["unix_ts"] - me["unix_ts"])
                if dt_diff > 86400:
                    continue
                if me["size"] > 0 and c["size"] == me["size"] and (me["stem"] == c["stem"] or dt_diff <= 2.0):
                    _record(aid, cid, "Tier 1: Exact Byte+Date", 0, 100.0)
                    matched_meta = True
                elif me["size"] > 0 and c["size"] == me["size"] and me["ext"] == c["ext"]:
                    _record(aid, cid, "Tier 1: Exact Byte+Date", 0, 100.0)
                    matched_meta = True
                elif me["stem"] and c["stem"] == me["stem"] and dt_diff <= 10.0:
                    tier = "Tier 2: Same Name+Time" if me["ext"] == c["ext"] else "Tier 2: Format/Quality Pair"
                    sim = 99.5 if me["ext"] == c["ext"] else 99.0
                    _record(aid, cid, tier, 0, sim)
                    matched_meta = True
                elif (
                    dt_diff <= 1.0
                    and me["width"] > 0
                    and me["height"] > 0
                    and c["width"] == me["width"]
                    and c["height"] == me["height"]
                    and me["size"] > 0
                    and c["size"] > 0
                    and abs(me["size"] - c["size"]) <= max(me["size"], c["size"]) * 0.05
                ):
                    _record(aid, cid, "Tier 2: Same Capture Time+Dims", 0, 99.0)
                    matched_meta = True

            if use_phash and me["kind"] == 0 and not matched_meta and (getattr(mod, "HAS_IMAGEHASH", False) or cached_hashes_db):
                my_h = _get_phash_int(me)
                if my_h is not None:
                    near_cands = sorted(
                        [c for c in cands if c["asset_id"] != aid and abs(c["unix_ts"] - me["unix_ts"]) <= 86400],
                        key=lambda x: abs(x["unix_ts"] - me["unix_ts"]),
                    )[:40]
                    for c in near_cands:
                        ch = _get_phash_int(c)
                        if ch is None:
                            continue
                        dist = (my_h ^ ch).bit_count()
                        if dist <= getattr(mod, "PHASH_MAX_HAMMING_DIST", 6):
                            sim = max(0.0, 1.0 - (dist / 64.0)) * 100.0
                            _record(aid, c["asset_id"], "Tier 2.5: Visual pHash", dist, sim)

        if new_hashes_to_persist:
            cur.executemany(
                """
                INSERT OR REPLACE INTO asset_phash_cache (asset_id, zfilename, file_size, phash)
                VALUES (?, ?, ?, ?)
                """,
                new_hashes_to_persist,
            )

        components: dict[str, list[dict]] = {}
        for aid, info in pool_map.items():
            components.setdefault(uf.find(aid), []).append(info)

        dup_map: dict[str, dict] = {}

        for _root, members in components.items():
            if len(members) < 2 or not any(m["asset_id"] in target_set for m in members):
                continue
            keeper = mod.select_keeper_for_group(members, target_threshold)
            keeper_id = keeper["asset_id"]
            for m in members:
                mid = m["asset_id"]
                if mid == keeper_id or mid not in target_set:
                    continue
                ek = (mid, keeper_id) if mid < keeper_id else (keeper_id, mid)
                em = edge_meta.get(ek) or {"match_tier": "Moment Duplicate", "hamming_distance": 0, "similarity_pct": 98.0}
                dup_map[mid] = {
                    "is_duplicate_copy": True,
                    "duplicate_keeper_id": keeper_id,
                    "duplicate_keeper_filename": keeper["filename"],
                    "duplicate_keeper_moment": keeper["moment"],
                    "duplicate_match_tier": em["match_tier"],
                    "duplicate_similarity_pct": em["similarity_pct"],
                    "duplicate_enrichment_flags": mod.extract_enrichment_flags(m),
                }
        return dup_map
    except Exception:
        return {}


def _get_pipeline_python_and_dedup_script() -> tuple[str, Path]:
    python_bin = "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
    if not os.path.exists(python_bin):
        python_bin = sys.executable
    script_path = _media_mod.REPOS["media-organizer-pipeline"] / "scripts" / "dedup_unassigned_moments.py"
    return python_bin, script_path


@router.post("/mode-m/dedup-preview")
def preview_mode_m_intake_dedup():
    """Runs Media-Intake multi-tier dedup & visual comparison before Proposed Moment grouping (dry run)."""
    python_bin, script_path = _get_pipeline_python_and_dedup_script()
    if not script_path.exists():
        raise HTTPException(status_code=404, detail=f"Script not found: {script_path}")
    try:
        proc = subprocess.run(
            [python_bin, str(script_path), "--dry-run", "--json"],
            cwd=str(_media_mod.REPOS["media-organizer-pipeline"]),
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": proc.stderr.strip() or proc.stdout.strip() or f"Exit code {proc.returncode}"}
        data = json.loads(proc.stdout)
        _intake_dedup_cache["timestamp"] = time.time()
        _intake_dedup_cache["dup_ids"] = {d["duplicate_asset_id"] for d in data.get("duplicates", [])}
        return {"ok": True, **data}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@router.post("/mode-m/dedup-apply")
def apply_mode_m_intake_dedup(req: ModeMDedupApplyRequest):
    """Adds identified duplicate assets to Apple Photos 'Ignore' album & local DB so they leave Proposed Moment groups."""
    clean_ids = [aid.strip() for aid in (req.asset_ids or []) if aid and aid.strip()]
    if not clean_ids:
        return {"ok": False, "error": "No asset_ids provided"}
    python_bin, script_path = _get_pipeline_python_and_dedup_script()
    if not script_path.exists():
        raise HTTPException(status_code=404, detail=f"Script not found: {script_path}")
    try:
        proc = subprocess.run(
            [python_bin, str(script_path), "--apply", "--json", "--asset-ids", *clean_ids],
            cwd=str(_media_mod.REPOS["media-organizer-pipeline"]),
            capture_output=True,
            text=True,
            timeout=180,
        )
        if proc.returncode != 0:
            return {"ok": False, "error": proc.stderr.strip() or proc.stdout.strip() or f"Exit code {proc.returncode}"}
        data = json.loads(proc.stdout)
        _intake_dedup_cache["timestamp"] = 0.0
        _intake_dedup_cache["dup_ids"] = set()
        return data
    except Exception as e:
        return {"ok": False, "error": str(e)}


class GroupingRulesUpdateRequest(BaseModel):
    rules: Optional[dict[str, bool]] = None
    refuse_cluster: Optional[str] = None
    restore_cluster: Optional[str] = None
    split_asset_ids: Optional[list[str]] = None
    split_target_group: Optional[str] = None
    split_source_group: Optional[str] = None
    clear_split_group: Optional[str] = None
    clear_split_asset_ids: Optional[list[str]] = None
    reset_defaults: bool = False


@router.post("/mode-m/grouping-rules")
def update_mode_m_grouping_rules(req: GroupingRulesUpdateRequest):
    """Persist enabled/refused grouping rules, refused clusters, and per-asset event splits in media_organizer.db."""
    if not _media_mod.MEDIA_DB_PATH or not _media_mod.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}

    valid_ids = {r["id"] for r in _media_mod.DEFAULT_GROUPING_RULES}
    try:
        conn = sqlite3.connect(str(_media_mod.MEDIA_DB_PATH), timeout=30)
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            cur = conn.cursor()
            _media_mod._ensure_grouping_rule_tables(cur)

            if req.reset_defaults:
                cur.execute("DELETE FROM mode_m_grouping_rules")
                cur.execute("DELETE FROM mode_m_refused_clusters")
                cur.execute("DELETE FROM mode_m_asset_splits")
            else:
                if req.rules:
                    for rid, en in req.rules.items():
                        if rid in valid_ids:
                            cur.execute(
                                """
                                INSERT INTO mode_m_grouping_rules (rule_id, enabled, updated_at_utc)
                                VALUES (?, ?, datetime('now'))
                                ON CONFLICT(rule_id) DO UPDATE SET
                                    enabled = excluded.enabled,
                                    updated_at_utc = excluded.updated_at_utc
                                """,
                                (rid, 1 if en else 0),
                            )
                if req.refuse_cluster:
                    ck = req.refuse_cluster.strip()
                    if ck:
                        cur.execute(
                            """
                            INSERT OR REPLACE INTO mode_m_refused_clusters (cluster_key, refused_at_utc)
                            VALUES (?, datetime('now'))
                            """,
                            (ck,),
                        )
                if req.restore_cluster:
                    ck = req.restore_cluster.strip()
                    if ck:
                        cur.execute("DELETE FROM mode_m_refused_clusters WHERE cluster_key = ?", (ck,))
                        cur.execute(
                            "DELETE FROM mode_m_asset_splits WHERE source_group = ? AND target_group = '__INDIVIDUAL__'",
                            (ck,),
                        )
                if req.split_asset_ids and req.split_target_group:
                    tgt = req.split_target_group.strip()
                    src = (req.split_source_group or "").strip() or None
                    if tgt:
                        for raw_aid in req.split_asset_ids:
                            aid = (raw_aid or "").strip()
                            if aid:
                                cur.execute(
                                    """
                                    INSERT INTO mode_m_asset_splits (asset_id, target_group, source_group, updated_at_utc)
                                    VALUES (?, ?, ?, datetime('now'))
                                    ON CONFLICT(asset_id) DO UPDATE SET
                                        target_group = excluded.target_group,
                                        source_group = COALESCE(excluded.source_group, mode_m_asset_splits.source_group),
                                        updated_at_utc = excluded.updated_at_utc
                                    """,
                                    (aid, tgt, src),
                                )
                if req.clear_split_group:
                    cg = req.clear_split_group.strip()
                    if cg:
                        cur.execute("DELETE FROM mode_m_asset_splits WHERE target_group = ?", (cg,))
                if req.clear_split_asset_ids:
                    clean_clr = [(a or "").strip() for a in req.clear_split_asset_ids if (a or "").strip()]
                    if clean_clr:
                        ph = ",".join("?" for _ in clean_clr)
                        cur.execute(f"DELETE FROM mode_m_asset_splits WHERE asset_id IN ({ph})", clean_clr)

            conn.commit()
            rules_map, refused, splits = _media_mod._load_grouping_rules_state(cur)
            custom_split_groups = sorted({tgt for tgt, _src in splits.values() if tgt and tgt != "__INDIVIDUAL__"})
            return {
                "ok": True,
                "rules": rules_map,
                "refused_clusters": sorted(refused),
                "custom_split_groups": custom_split_groups,
            }
        finally:
            conn.close()
    except Exception as e:
        return {"ok": False, "error": str(e)}



def _allocate_synthetic_album_pk(cur: sqlite3.Cursor) -> int:
    row = cur.execute("SELECT COALESCE(MIN(album_pk), 0) FROM media_organizer_albums").fetchone()
    min_pk = int(row[0]) if row and row[0] is not None else 0
    return min(min_pk, -10000) - 1


def _insert_album_asset_row_if_missing(cur: sqlite3.Cursor, album_pk: int, aid: str) -> bool:
    """Insert an asset into media_organizer_album_assets with metadata and synced_at_utc if absent."""
    exists = cur.execute(
        "SELECT 1 FROM media_organizer_album_assets WHERE album_pk = ? AND asset_id = ? LIMIT 1",
        (album_pk, aid),
    ).fetchone()
    if exists:
        return False
    cur.execute(
        """
        INSERT INTO media_organizer_album_assets (album_pk, asset_id, original_filename, date_created_utc, synced_at_utc)
        SELECT ?, ?, a.original_filename, a.date_created_utc, datetime('now')
        FROM assets a
        WHERE a.asset_id = ?
        LIMIT 1
        """,
        (album_pk, aid, aid),
    )
    if cur.rowcount == 0:
        cur.execute(
            """
            INSERT INTO media_organizer_album_assets (album_pk, asset_id, synced_at_utc)
            VALUES (?, ?, datetime('now'))
            """,
            (album_pk, aid),
        )
    return True


def _bulk_insert_album_asset_rows_if_missing(
    cur: sqlite3.Cursor, album_pk: int, aids: list[str], chunk_size: int = 500
) -> int:
    """Bulk insert assets into media_organizer_album_assets in efficient chunks."""
    clean_aids = [s.strip() for s in aids if s and s.strip()]
    if not clean_aids:
        return 0
    total_inserted = 0
    for chunk in _media_mod._iter_id_chunks(clean_aids, chunk_size):
        ph = ",".join("?" for _ in chunk)
        existing_rows = cur.execute(
            f"SELECT asset_id FROM media_organizer_album_assets WHERE album_pk = ? AND asset_id IN ({ph})",
            [album_pk, *chunk],
        ).fetchall()
        existing_set = {r[0] for r in existing_rows if r[0]}
        needed_aids = [a for a in chunk if a not in existing_set]
        if not needed_aids:
            continue
        ph_needed = ",".join("?" for _ in needed_aids)
        _media_mod._execute_with_retry(
            cur,
            f"""
            INSERT INTO media_organizer_album_assets (album_pk, asset_id, original_filename, date_created_utc, synced_at_utc)
            SELECT ?, a.asset_id, a.original_filename, a.date_created_utc, datetime('now')
            FROM assets a
            WHERE a.asset_id IN ({ph_needed})
            """,
            [album_pk, *needed_aids],
        )
        if cur.rowcount < len(needed_aids):
            _media_mod._executemany_with_retry(
                cur,
                """
                INSERT OR IGNORE INTO media_organizer_album_assets (album_pk, asset_id, synced_at_utc)
                VALUES (?, ?, datetime('now'))
                """,
                [(album_pk, a) for a in needed_aids],
            )
        total_inserted += len(needed_aids)
    return total_inserted


