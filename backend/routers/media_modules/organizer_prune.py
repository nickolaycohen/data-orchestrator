"""Media Organizer Library — Prune Unalbumed Non-Favorite Assets endpoints."""

import contextlib
import os
import sqlite3
import subprocess
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse
from pydantic import BaseModel

router = APIRouter()

PRUNE_QUEUE_ALBUM_NAME = "🗑️ Prune Queue"


def _query_organizer_unalbumed_non_favorites(org_path: Path) -> dict:
    """Inspect Media Organizer.photoslibrary (read-only) for active non-favorite assets not in any user album."""
    org_db = org_path / "database" / "Photos.sqlite"
    if not org_db.exists():
        return {"ok": False, "error": f"Photos.sqlite not found at {org_db}"}

    c_org = sqlite3.connect(f"file:{org_db}?mode=ro", uri=True, timeout=10)
    try:
        ja_cols = [r[1] for r in c_org.execute("PRAGMA table_info(Z_30ASSETS)").fetchall()]
        asset_col = next((c for c in ja_cols if "ASSETS" in c and "FOK" not in c), "Z_3ASSETS")
        alb_col = next((c for c in ja_cols if "ALBUMS" in c), "Z_30ALBUMS")

        total_active = int(
            c_org.execute("SELECT COUNT(*) FROM ZASSET WHERE COALESCE(ZTRASHEDSTATE, 0) = 0").fetchone()[0] or 0
        )
        favs_protected = int(
            c_org.execute(
                "SELECT COUNT(*) FROM ZASSET WHERE COALESCE(ZTRASHEDSTATE, 0) = 0 AND COALESCE(ZFAVORITE, 0) = 1"
            ).fetchone()[0]
            or 0
        )
        in_albums_count = int(
            c_org.execute(
                f"""
                SELECT COUNT(DISTINCT z.Z_PK)
                FROM ZASSET z
                JOIN Z_30ASSETS ja ON ja.{asset_col} = z.Z_PK
                JOIN ZGENERICALBUM a ON a.Z_PK = ja.{alb_col}
                WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0
                  AND COALESCE(a.ZTRASHEDSTATE, 0) = 0
                  AND a.Z_ENT = 30
                  AND COALESCE(a.ZTITLE, '') != ?
                """,
                (PRUNE_QUEUE_ALBUM_NAME,),
            ).fetchone()[0]
            or 0
        )

        people_sel_cnt = 0
        hist_feat_cnt = 0
        for title in ("People Selection", "Historical Featured Photos"):
            cnt = int(
                c_org.execute(
                    f"""
                    SELECT COUNT(DISTINCT ja.{asset_col})
                    FROM Z_30ASSETS ja
                    JOIN ZGENERICALBUM a ON a.Z_PK = ja.{alb_col}
                    JOIN ZASSET z ON z.Z_PK = ja.{asset_col}
                    WHERE a.ZTITLE = ? AND COALESCE(a.ZTRASHEDSTATE, 0) = 0 AND COALESCE(z.ZTRASHEDSTATE, 0) = 0
                    """,
                    (title,),
                ).fetchone()[0]
                or 0
            )
            if title == "People Selection":
                people_sel_cnt = cnt
            else:
                hist_feat_cnt = cnt

        rows = c_org.execute(
            f"""
            SELECT
                z.ZUUID,
                COALESCE(aaa.ZORIGINALFILENAME, z.ZFILENAME, ''),
                datetime(z.ZDATECREATED + 978307200, 'unixepoch'),
                COALESCE(aaa.ZORIGINALFILESIZE, 0),
                COALESCE(z.ZKIND, 0),
                COALESCE(z.ZDURATION, 0.0),
                COALESCE(z.ZDIRECTORY, ''),
                COALESCE(z.ZFILENAME, ''),
                datetime(z.ZADDEDDATE + 978307200, 'unixepoch'),
                COALESCE(julianday('now') - julianday(datetime(z.ZADDEDDATE + 978307200, 'unixepoch')), 0.0)
            FROM ZASSET z
            LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
            WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0
              AND COALESCE(z.ZFAVORITE, 0) = 0
              AND z.ZUUID IS NOT NULL
              AND z.Z_PK NOT IN (
                  SELECT ja.{asset_col}
                  FROM Z_30ASSETS ja
                  JOIN ZGENERICALBUM a ON a.Z_PK = ja.{alb_col}
                  WHERE COALESCE(a.ZTRASHEDSTATE, 0) = 0
                    AND a.Z_ENT = 30
                    AND COALESCE(a.ZTITLE, '') != ?
              )
            ORDER BY COALESCE(aaa.ZORIGINALFILESIZE, 0) DESC, z.ZDATECREATED DESC
            """,
            (PRUNE_QUEUE_ALBUM_NAME,),
        ).fetchall()

        people_by_uuid: dict[str, list[str]] = {}
        try:
            ppl_map: dict[str, set[str]] = {}
            for zu, pname in c_org.execute(
                """
                SELECT DISTINCT
                    z.ZUUID,
                    COALESCE(NULLIF(TRIM(p.ZDISPLAYNAME), ''), TRIM(p.ZFULLNAME))
                FROM ZDETECTEDFACE df
                JOIN ZPERSON p ON p.Z_PK = df.ZPERSONFORFACE
                JOIN ZASSET z ON z.Z_PK = df.ZASSETFORFACE
                WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0
                  AND COALESCE(df.ZHIDDEN, 0) = 0
                  AND z.ZUUID IS NOT NULL
                  AND COALESCE(NULLIF(TRIM(p.ZDISPLAYNAME), ''), TRIM(p.ZFULLNAME), '') != ''
                """
            ).fetchall():
                cu = str(zu or "").strip().split("/")[0]
                pn = str(pname or "").strip()
                if cu and pn:
                    ppl_map.setdefault(cu, set()).add(pn)
            people_by_uuid = {k: sorted(v) for k, v in ppl_map.items()}
        except sqlite3.OperationalError:
            people_by_uuid = {}

        memory_key_uuids: set[str] = set()
        try:
            for (zu,) in c_org.execute(
                """
                SELECT DISTINCT z.ZUUID
                FROM ZMEMORY mem
                JOIN ZASSET z ON z.Z_PK = mem.ZKEYASSET
                WHERE COALESCE(z.ZTRASHEDSTATE, 0) = 0 AND z.ZUUID IS NOT NULL
                """
            ).fetchall():
                cu = str(zu or "").strip().split("/")[0]
                if cu:
                    memory_key_uuids.add(cu)
        except sqlite3.OperationalError:
            memory_key_uuids = set()

        return {
            "ok": True,
            "summary": {
                "total_active": total_active,
                "in_albums_count": in_albums_count,
                "favorites_protected": favs_protected,
                "people_selection_count": people_sel_cnt,
                "historical_featured_count": hist_feat_cnt,
            },
            "rows": rows,
            "people_by_uuid": people_by_uuid,
            "memory_key_uuids": memory_key_uuids,
        }
    finally:
        c_org.close()


@router.get("/organizer/thumbnail/{organizer_uuid}")
def get_organizer_thumbnail(organizer_uuid: str):
    """Serve thumbnail derivative directly from Media Organizer.photoslibrary."""
    from backend.routers import media as m

    clean_uuid = (organizer_uuid or "").strip().split("/")[0]
    if not clean_uuid:
        return m._placeholder_svg_response("MEDIA")
    org_path = m._resolve_organizer_library_path()
    org_db = org_path / "database" / "Photos.sqlite"
    if not org_db.exists():
        return m._placeholder_svg_response("MEDIA")

    zdir = ""
    zfn = ""
    orig_fn = ""
    try:
        c_org = sqlite3.connect(f"file:{org_db}?mode=ro", uri=True, timeout=5)
        try:
            row = c_org.execute(
                """
                SELECT COALESCE(z.ZDIRECTORY, ''), COALESCE(z.ZFILENAME, ''), COALESCE(aaa.ZORIGINALFILENAME, z.ZFILENAME, '')
                FROM ZASSET z
                LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.ZASSET = z.Z_PK
                WHERE z.ZUUID = ? LIMIT 1
                """,
                (clean_uuid,),
            ).fetchone()
            if row:
                zdir, zfn, orig_fn = str(row[0] or ""), str(row[1] or ""), str(row[2] or "")
        finally:
            c_org.close()
    except Exception:
        pass

    ext = (orig_fn.split(".")[-1] if "." in orig_fn else "").upper() or "MEDIA"
    if zdir:
        deriv_dir = org_path / "resources" / "derivatives" / zdir
        for suffix in ("_1_105_c.jpeg", "_1_102_o.jpeg", "_1_100_o.jpeg"):
            cand = deriv_dir / f"{clean_uuid}{suffix}"
            if cand.exists():
                return FileResponse(str(cand), media_type="image/jpeg", headers={"Cache-Control": "public, max-age=3600"})
        if deriv_dir.exists():
            for p in deriv_dir.glob(f"{clean_uuid}*.jpeg"):
                return FileResponse(str(p), media_type="image/jpeg", headers={"Cache-Control": "public, max-age=3600"})
        if zfn and zfn.lower().endswith((".jpg", ".jpeg", ".png")):
            orig_file = org_path / "originals" / zdir / zfn
            if orig_file.exists():
                mtype = "image/png" if zfn.lower().endswith(".png") else "image/jpeg"
                return FileResponse(str(orig_file), media_type=mtype, headers={"Cache-Control": "public, max-age=3600"})

    return m._placeholder_svg_response(ext)


@router.get("/organizer/prune-unalbumed/preview")
def preview_prune_unalbumed_organizer():
    """Return all active non-favorite assets in Media Organizer.photoslibrary that do not belong to any user album."""
    from backend.routers import media as m

    org_path = m._resolve_organizer_library_path()
    if not m._is_valid_photos_library(org_path):
        return {"ok": False, "error": f"Media Organizer library not found at {org_path}"}

    try:
        scan = _query_organizer_unalbumed_non_favorites(org_path)
        if not scan.get("ok"):
            return scan

        rows = scan["rows"]
        org_uuids = [str(r[0]).strip().split("/")[0] for r in rows if r[0]]

        map_by_org: dict[str, dict] = {}
        if m.MEDIA_DB_PATH and m.MEDIA_DB_PATH.exists() and org_uuids:
            with contextlib.closing(sqlite3.connect(str(m.MEDIA_DB_PATH), timeout=10)) as conn:
                cur = conn.cursor()
                for u_batch in m._iter_id_chunks(org_uuids, 800):
                    ph = ",".join("?" for _ in u_batch)
                    for o_uuid, src_id, mom_name, rem_flag, score_norm, map_imp_at in cur.execute(
                        f"""
                        SELECT
                            oam.organizer_asset_uuid,
                            oam.source_asset_id,
                            COALESCE(a.MomentsAlbumName, ''),
                            COALESCE(a.removed_from_source, 0),
                            COALESCE(v.score_normalized, 0.0),
                            COALESCE(oam.imported_at_utc, '')
                        FROM organizer_asset_map oam
                        LEFT JOIN assets a ON a.asset_id = oam.source_asset_id
                        LEFT JOIN ranked_assets_view v ON v.asset_id = oam.source_asset_id
                        WHERE oam.organizer_asset_uuid IN ({ph})
                        """,
                        u_batch,
                    ).fetchall():
                        clean_ou = str(o_uuid or "").strip().split("/")[0]
                        if clean_ou:
                            map_by_org[clean_ou] = {
                                "source_asset_id": str(src_id or ""),
                                "moment_name": str(mom_name or ""),
                                "backed_in_all_media": bool(src_id) and int(rem_flag or 0) == 0,
                                "score_normalized": round(float(score_norm or 0.0), 4),
                                "imported_at_utc": str(map_imp_at or "")[:19],
                            }

        people_by_uuid = scan.get("people_by_uuid") or {}
        memory_key_uuids = scan.get("memory_key_uuids") or set()

        # Best-effort persist recognized People & Featured flags into media_organizer.db before pruning
        harvested_summary = {"people_assets": 0, "featured_assets": 0}
        try:
            import sys
            pipe_root = m.REPOS.get("media")
            if pipe_root and str(pipe_root) not in sys.path:
                sys.path.insert(0, str(pipe_root))
            from scripts.harvest_organizer_ai import harvest_from_organizer_sqlite
            org_db_p = org_path / "database" / "Photos.sqlite"
            if org_db_p.exists():
                with contextlib.closing(m._open_rw_media_db(10.0)) as rw_conn:
                    harvested_summary = harvest_from_organizer_sqlite(rw_conn.cursor(), str(org_db_p))
                    m._commit_with_retry(rw_conn)
        except Exception:
            pass

        assets_out: list[dict] = []
        prunable_bytes = 0
        backed_count = 0
        local_only_count = 0
        people_recognized_count = 0
        featured_ai_count = 0
        for ou, fn, dt_s, fbytes, zkind, dur, _zdir, zfn, added_dt_s, age_days in rows:
            clean_ou = str(ou or "").strip().split("/")[0]
            if not clean_ou:
                continue
            fsize = int(fbytes or 0)
            prunable_bytes += fsize
            m_info = map_by_org.get(clean_ou, {})
            backed = bool(m_info.get("backed_in_all_media", False))
            if backed:
                backed_count += 1
            else:
                local_only_count += 1
            ext = os.path.splitext(fn or zfn or "")[1].lower()
            m_type = "video" if (int(zkind or 0) == 1 or ext in m.VIDEO_EXTENSIONS) else "photo"
            added_utc = m_info.get("imported_at_utc") or str(added_dt_s or "")[:19]
            if added_utc:
                try:
                    dt_added = datetime.strptime(added_utc[:19], "%Y-%m-%d %H:%M:%S")
                    computed_age = max(0, int((datetime.utcnow() - dt_added).total_seconds() // 86400))
                except Exception:
                    computed_age = max(0, int(float(age_days or 0.0)))
            else:
                computed_age = max(0, int(float(age_days or 0.0)))
            ppl_list = people_by_uuid.get(clean_ou) or []
            is_ppl = len(ppl_list) > 0
            is_feat = clean_ou in memory_key_uuids
            if is_ppl:
                people_recognized_count += 1
            if is_feat:
                featured_ai_count += 1
            assets_out.append(
                {
                    "organizer_uuid": clean_ou,
                    "source_asset_id": m_info.get("source_asset_id") or None,
                    "original_filename": str(fn or zfn or clean_ou),
                    "date_created_utc": str(dt_s or "")[:19],
                    "added_to_organizer_utc": added_utc,
                    "days_in_organizer": computed_age,
                    "file_size_bytes": fsize,
                    "media_type": m_type,
                    "duration": float(dur or 0.0),
                    "backed_in_all_media": backed,
                    "moment_name": m_info.get("moment_name") or "",
                    "score_normalized": float(m_info.get("score_normalized") or 0.0),
                    "recognized_people": ", ".join(ppl_list),
                    "is_people_recognized": is_ppl,
                    "is_featured_in_organizer": is_feat,
                }
            )

        summary = dict(scan["summary"])
        summary["prunable_count"] = len(assets_out)
        summary["prunable_bytes"] = prunable_bytes
        summary["backed_count"] = backed_count
        summary["local_only_count"] = local_only_count
        summary["people_recognized_count"] = people_recognized_count
        summary["featured_ai_count"] = featured_ai_count
        summary["harvested_people_total"] = int(harvested_summary.get("people_assets") or 0)
        summary["harvested_featured_total"] = int(harvested_summary.get("featured_assets") or 0)

        return {
            "ok": True,
            "organizer_library_path": str(org_path),
            "summary": summary,
            "assets": assets_out,
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class PruneUnalbumedExecuteRequest(BaseModel):
    organizer_uuids: list[str]


@router.post("/organizer/prune-unalbumed/execute")
def execute_prune_unalbumed_organizer(req: PruneUnalbumedExecuteRequest):
    """Stage selected unalbumed non-favorite media items into '🗑️ Prune Queue' in Media Organizer.photoslibrary."""
    from backend.routers import media as m

    requested_uuids: list[str] = []
    seen: set[str] = set()
    for raw_u in req.organizer_uuids or []:
        cu = (raw_u or "").strip().split("/")[0]
        if cu and cu not in seen:
            seen.add(cu)
            requested_uuids.append(cu)

    if not requested_uuids:
        return {"ok": False, "error": "No assets selected to prune."}

    try:
        with m._planner_db_lock("Prune Unalbumed Assets from Media Organizer"):
            ok_active, err_active, org_path = m._ensure_organizer_library_active_in_photos()
            if not ok_active:
                return {"ok": False, "error": err_active or "Media Organizer library unavailable"}

            # Re-verify against live Photos.sqlite right before staging so protected/albumed/favorite items are never touched
            scan = _query_organizer_unalbumed_non_favorites(org_path)
            if not scan.get("ok"):
                return scan

            eligible_by_uuid: dict[str, int] = {}
            for row in scan["rows"]:
                cu = str(row[0] or "").strip().split("/")[0]
                if cu:
                    eligible_by_uuid[cu] = int(row[3] or 0)

            to_delete: list[str] = [u for u in requested_uuids if u in eligible_by_uuid]
            skipped_protected = len(requested_uuids) - len(to_delete)

            if not to_delete:
                return {
                    "ok": False,
                    "error": "None of the selected assets are eligible (all belong to an album or are marked Favorite).",
                }

            reset_script = f'''
tell application "Photos"
    try
        delete album "{PRUNE_QUEUE_ALBUM_NAME}"
    end try
    make new album named "{PRUNE_QUEUE_ALBUM_NAME}"
end tell
'''
            reset_proc = subprocess.run(
                ["osascript", "-e", reset_script],
                capture_output=True,
                text=True,
                timeout=60,
            )
            if reset_proc.returncode != 0:
                return {
                    "ok": False,
                    "error": f"Failed to create '{PRUNE_QUEUE_ALBUM_NAME}' album in Photos: {(reset_proc.stderr or reset_proc.stdout).strip()}",
                }

            staged_uuids: list[str] = []
            errors: list[str] = []
            for chunk in m._iter_id_chunks(to_delete, 40):
                id_list_as = ", ".join(f'"{u}"' for u in chunk)
                script = f'''
tell application "Photos"
    set targetAlb to album "{PRUNE_QUEUE_ALBUM_NAME}"
    set itemsToAdd to {{}}
    set matchedIds to {{}}
    repeat with uStr in {{{id_list_as}}}
        try
            set targetItem to missing value
            try
                set targetItem to media item id (uStr & "/L0/001")
            on error
                try
                    set targetItem to media item id uStr
                end try
            end try
            if targetItem is not missing value then
                set end of itemsToAdd to targetItem
                set end of matchedIds to (uStr as text)
            end if
        end try
    end repeat
    if (count of itemsToAdd) > 0 then
        add itemsToAdd to targetAlb
    end if
    return matchedIds
end tell
'''
                proc = subprocess.run(
                    ["osascript", "-e", script],
                    capture_output=True,
                    text=True,
                    timeout=180,
                )
                if proc.returncode != 0:
                    err_msg = (proc.stderr or proc.stdout or "AppleScript error").strip()
                    errors.append(err_msg)
                else:
                    raw_out = (proc.stdout or "").strip()
                    if raw_out:
                        for item in raw_out.split(","):
                            cu = item.strip().split("/")[0]
                            if cu and cu in eligible_by_uuid:
                                staged_uuids.append(cu)

            if staged_uuids:
                try:
                    subprocess.run(
                        ["osascript", "-e", 'tell application "Photos" to activate'],
                        capture_output=True,
                        text=True,
                        timeout=15,
                    )
                except Exception:
                    pass

            freed_bytes = sum(eligible_by_uuid.get(u, 0) for u in staged_uuids)

            return {
                "ok": len(staged_uuids) > 0,
                "deleted_count": len(staged_uuids),
                "staged_count": len(staged_uuids),
                "album_name": PRUNE_QUEUE_ALBUM_NAME,
                "skipped_protected_count": skipped_protected,
                "freed_bytes": freed_bytes,
                "errors": errors,
                "message": (
                    f"Staged {len(staged_uuids)} unalbumed non-favorite asset(s) into album '{PRUNE_QUEUE_ALBUM_NAME}' in Media Organizer.photoslibrary. "
                    f"Apple Photos does not allow scripts to delete media items directly — open '{PRUNE_QUEUE_ALBUM_NAME}' in Photos.app, press ⌘A (Select All) ➜ ⌘⌫ (Delete from Library), then empty Recently Deleted."
                ),
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}
