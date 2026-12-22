"""v4 Featured DB Publishing & Asset Republishing endpoints (extracted from publishing.py)."""

import contextlib
import os
import re
import shutil
import sqlite3
from pathlib import Path
from typing import Optional

from fastapi import APIRouter

router = APIRouter()

from pydantic import BaseModel

from backend.routers.media_modules.media_core import media_facade as m


def _ensure_v4_pipeline_schema(cur: sqlite3.Cursor) -> None:
    """Idempotently add pipeline_version and shared_with_json columns to curated_moments."""
    cols = {r[1] for r in cur.execute("PRAGMA table_info(curated_moments)").fetchall()}
    if "pipeline_version" not in cols:
        cur.execute("ALTER TABLE curated_moments ADD COLUMN pipeline_version TEXT")
    if "shared_with_json" not in cols:
        cur.execute("ALTER TABLE curated_moments ADD COLUMN shared_with_json TEXT")


def _asset_has_people_recognized(cur: sqlite3.Cursor, asset_id: str, moment_name: str = "") -> bool:
    """Return True if asset has People AI recognition (asset_people / recognized_people) or People/Family tags."""
    if not asset_id:
        return False
    row = cur.execute(
        "SELECT COALESCE(TRIM(recognized_people), '') FROM assets WHERE asset_id = ? LIMIT 1",
        (asset_id,),
    ).fetchone()
    if row and row[0]:
        return True
    try:
        if cur.execute("SELECT 1 FROM asset_people WHERE asset_id = ? LIMIT 1", (asset_id,)).fetchone():
            return True
    except sqlite3.OperationalError:
        pass
    if cur.execute(
        "SELECT 1 FROM moment_tags WHERE asset_id = ? AND LOWER(category) IN ('people', 'family_member') LIMIT 1",
        (asset_id,),
    ).fetchone():
        return True
    if moment_name and cur.execute(
        """
        SELECT 1 FROM moment_tags
        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
          AND asset_id = ''
          AND LOWER(category) IN ('people', 'family_member')
        LIMIT 1
        """,
        (moment_name.strip(),),
    ).fetchone():
        return True
    return False


def _ensure_featured_tag_on_asset(
    cur: sqlite3.Cursor,
    asset_id: str,
    m_name: str,
    default_featured_cat: str,
) -> list[str]:
    """Ensure asset has a 'featured' tag in moment_tags & tags_metadata_json; return all featured category names."""
    rows = cur.execute(
        """
        SELECT DISTINCT TRIM(tag_value)
        FROM moment_tags
        WHERE asset_id = ? AND LOWER(category) = 'featured' AND TRIM(COALESCE(tag_value, '')) != ''
        """,
        (asset_id,),
    ).fetchall()
    feat_cats = [str(r[0]).strip() for r in rows if r and r[0]]
    if not feat_cats:
        cat_val = (default_featured_cat or "Highrated").strip()
        cur.execute(
            """
            INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
            VALUES (?, ?, 'featured', ?, 0, NULL, datetime('now'))
            ON CONFLICT(LOWER(moment_name), asset_id, LOWER(category), LOWER(tag_value))
            DO UPDATE SET category = excluded.category, include_in_name = excluded.include_in_name, updated_at_utc = datetime('now')
            """,
            (m_name, asset_id, cat_val),
        )
        active_tags = m._load_per_asset_tags_map(cur, [asset_id]).get(asset_id, [])
        if not any(str(t.get("category") or "").lower() == "featured" for t in active_tags):
            active_tags.append({"category": "featured", "tag_value": cat_val, "include_in_name": False})
        m._sync_asset_metadata_json(cur, asset_id, m_name, active_tags, session_id=None)
        feat_cats = [cat_val]
    return feat_cats


def _sync_or_upsert_featured_album(
    cur: sqlite3.Cursor,
    album_name: str,
    asset_ids: list[str],
    sync_to_photos: bool,
    warnings_out: list[str],
) -> str:
    """Record album under Featured/ in DB and optionally sync into Apple Photos Media Organizer library."""
    clean_nm = (album_name or "").strip()
    if not clean_nm or not asset_ids:
        return ""
    if sync_to_photos:
        res = m._sync_assets_to_organizer_library(
            cur,
            "Featured",
            clean_nm,
            asset_ids,
            allow_existing=True,
            replace_existing=False,
            sync_to_photos=True,
        )
        if res.get("ok"):
            return str(res.get("full_path") or f"Featured/{clean_nm}")
        if res.get("error"):
            warnings_out.append(str(res["error"]))
    _, fp = m._upsert_organizer_album_in_db(cur, "Featured", clean_nm, asset_ids, replace_members=False)
    return fp


def _record_v4_featured_publishing(
    cur: sqlite3.Cursor,
    m_name: str,
    published_ids: list[str],
    highrated_ids: Optional[list[str]] = None,
    sync_to_photos: bool = False,
) -> dict:
    """Record v4 publishing under Featured root with only two locations per Featured category:
    - Featured/<Category> — <Event Name>
    - Featured/<Category>
    Also ensures every high-rated / published asset has a 'featured' asset tag.
    """
    _ensure_v4_pipeline_schema(cur)
    m._ensure_organizer_library_tables(cur)

    clean_pub = [s.strip() for s in (published_ids or []) if s and s.strip()]
    pub_set = set(clean_pub)

    # Include any existing Highrated assets/<m_name> members + high-scoring event assets
    hr_set: set[str] = {s.strip() for s in (highrated_ids or []) if s and s.strip()}
    for (hr_aid,) in cur.execute(
        """
        SELECT DISTINCT moaa.asset_id
        FROM media_organizer_album_assets moaa
        JOIN media_organizer_albums moa ON moa.album_pk = moaa.album_pk
        WHERE moa.is_folder = 0
          AND COALESCE(moa.library_scope, 'all_media') = 'organizer'
          AND LOWER(TRIM(COALESCE(moa.parent_folder_name, ''))) = 'highrated assets'
          AND LOWER(TRIM(moa.album_name)) = LOWER(?)
          AND moaa.asset_id IS NOT NULL
        """,
        (m_name,),
    ).fetchall():
        if hr_aid:
            hr_set.add(str(hr_aid))

    try:
        hist_row = cur.execute("SELECT MIN(threshold_score) FROM threshold_history WHERE threshold_score > 0.0").fetchone()
        hist_min = float(hist_row[0]) if hist_row and hist_row[0] else 0.5315
        for (q_aid,) in cur.execute(
            """
            SELECT v.asset_id
            FROM ranked_assets_view v
            JOIN assets a ON a.asset_id = v.asset_id
            WHERE LOWER(TRIM(COALESCE(a.MomentsAlbumName, ''))) = LOWER(?)
              AND COALESCE(a.removed_from_source, 0) = 0
              AND v.score_normalized >= ?
            """,
            (m_name, hist_min),
        ).fetchall():
            if q_aid:
                hr_set.add(str(q_aid))
    except Exception:
        pass

    all_target_ids = list(dict.fromkeys([*clean_pub, *sorted(hr_set)]))
    people_aids: list[str] = []
    by_feat_cat: dict[str, list[str]] = {}
    tagged_featured_cnt = 0

    for aid in all_target_ids:
        has_people = _asset_has_people_recognized(cur, aid, m_name)
        if has_people:
            # For People/Family assets: do not use Featured category; publish under Featured/[Event Name]
            people_aids.append(aid)
            continue
        default_cat = "Featured Photos" if aid in pub_set else "Highrated"
        _ensure_featured_tag_on_asset(cur, aid, m_name, default_cat)
        tagged_featured_cnt += 1
        # Only create Featured folders for Featured tags that are selected (include_in_name = 1)
        sel_rows = cur.execute(
            """
            SELECT DISTINCT TRIM(tag_value)
            FROM moment_tags
            WHERE asset_id = ?
              AND LOWER(COALESCE(category, '')) = 'featured'
              AND COALESCE(include_in_name, 0) = 1
              AND TRIM(COALESCE(tag_value, '')) != ''
            ORDER BY id ASC
            """,
            (aid,),
        ).fetchall()
        sel_cats = [str(r[0]).strip() for r in sel_rows if r and r[0]]
        for fc in sel_cats[:1]:
            by_feat_cat.setdefault(fc, []).append(aid)

    created_paths: list[str] = []
    photos_warnings: list[str] = []
    if people_aids and m_name:
        fp_ppl = _sync_or_upsert_featured_album(cur, m_name, people_aids, sync_to_photos, photos_warnings)
        if fp_ppl:
            created_paths.append(fp_ppl)
    for fc, fc_aids in by_feat_cat.items():
        fp_cat = _sync_or_upsert_featured_album(cur, fc, fc_aids, sync_to_photos, photos_warnings)
        if fp_cat:
            created_paths.append(fp_cat)
        break

    return {
        "people_count": len(people_aids),
        "featured_tagged_count": tagged_featured_cnt,
        "featured_paths": created_paths,
        "photos_warning": " | ".join(dict.fromkeys(photos_warnings)) if photos_warnings else None,
    }


class RepublishAssetV4Request(BaseModel):
    asset_id: str
    moment_name: Optional[str] = None
    sync_to_photos: bool = True


@router.post("/memories/republish-asset-v4")
def republish_single_asset_v4(req: RepublishAssetV4Request):
    """Republish a single selected asset using the v4 Pipeline into Photos under Featured/[Category] — [Moment] and Featured/[Category]."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}

    try:
        with m._planner_db_lock(f"Republish Asset v4: {aid}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            m._ensure_organizer_library_tables(cur)

            row = cur.execute("SELECT MomentsAlbumName, original_filename FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            m_name = (req.moment_name or str(row[0] or "")).strip()
            orig_fn = str(row[1] or "").strip()

            created_paths: list[str] = []
            photos_warnings: list[str] = []
            sel_rows = cur.execute(
                """
                SELECT DISTINCT TRIM(tag_value)
                FROM moment_tags
                WHERE asset_id = ?
                  AND LOWER(COALESCE(category, '')) = 'featured'
                  AND COALESCE(include_in_name, 0) = 1
                  AND TRIM(COALESCE(tag_value, '')) != ''
                ORDER BY id ASC
                """,
                (aid,),
            ).fetchall()
            eff_cats = [str(r[0]).strip() for r in sel_rows if r and r[0]]

            for fc in eff_cats[:1]:
                fp_cat = _sync_or_upsert_featured_album(cur, fc, [aid], req.sync_to_photos, photos_warnings)
                if fp_cat:
                    created_paths.append(fp_cat)

            m._commit_with_retry(conn)
            try:
                from .all_groupings import _invalidate_all_groupings_cache
                _invalidate_all_groupings_cache(invalidate_top_rated=True)
            except Exception:
                pass

            return {
                "ok": True,
                "asset_id": aid,
                "moment_name": m_name,
                "featured_categories": eff_cats,
                "albums_synced": created_paths,
                "photos_warning": " | ".join(dict.fromkeys(photos_warnings)) if photos_warnings else None,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _detect_legacy_moment_collision(cur: sqlite3.Cursor, category_name: str) -> Optional[dict]:
    """Return collision details if category_name already exists as an All-Media / legacy Moment."""
    cat = (category_name or "").strip()
    if not cat:
        return None
    existing_featured_org = cur.execute(
        """
        SELECT 1 FROM media_organizer_albums
        WHERE is_folder = 0
          AND COALESCE(library_scope, 'all_media') = 'organizer'
          AND (parent_folder_name = 'Featured' OR parent_folder_name LIKE 'Featured/%')
          AND LOWER(TRIM(album_name)) = LOWER(TRIM(?))
        LIMIT 1
        """,
        (cat,),
    ).fetchone()
    if existing_featured_org is not None:
        return None
    assets_count = int(
        cur.execute(
            """
            SELECT COUNT(*) FROM assets
            WHERE LOWER(TRIM(COALESCE(MomentsAlbumName, ''))) = LOWER(TRIM(?))
              AND COALESCE(removed_from_source, 0) = 0
            """,
            (cat,),
        ).fetchone()[0]
        or 0
    )
    if assets_count == 0:
        legacy_split_name = f"{cat} (Legacy)"
        legacy_already_split = cur.execute(
            """
            SELECT 1 FROM curated_moments
            WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))
            UNION ALL
            SELECT 1 FROM assets
            WHERE LOWER(TRIM(COALESCE(MomentsAlbumName, ''))) = LOWER(TRIM(?))
              AND COALESCE(removed_from_source, 0) = 0
            LIMIT 1
            """,
            (legacy_split_name, legacy_split_name),
        ).fetchone()
        if legacy_already_split is not None:
            return None
    am_row = cur.execute(
        """
        SELECT album_name FROM media_organizer_albums
        WHERE is_folder = 0
          AND COALESCE(library_scope, 'all_media') != 'organizer'
          AND LOWER(TRIM(album_name)) = LOWER(TRIM(?))
        LIMIT 1
        """,
        (cat,),
    ).fetchone()
    cm_row = cur.execute(
        """
        SELECT moment_name, COALESCE(memory_stage, ''), COALESCE(pipeline_version, '')
        FROM curated_moments
        WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))
        LIMIT 1
        """,
        (cat,),
    ).fetchone()
    pub_count = int(
        cur.execute(
            "SELECT COUNT(*) FROM publications WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))",
            (cat,),
        ).fetchone()[0]
        or 0
    )
    if assets_count > 0 or am_row is not None:
        legacy_name = str(
            (cm_row[0] if cm_row and cm_row[0] else None)
            or (am_row[0] if am_row and am_row[0] else None)
            or cat
        ).strip()
        return {
            "legacy_moment_name": legacy_name,
            "suggested_rename": f"{legacy_name} (Legacy)",
            "assets_count": assets_count,
            "pub_count": pub_count,
            "has_all_media_album": bool(am_row),
            "memory_stage": str(cm_row[1] or "") if cm_row else "",
            "pipeline_version": str(cm_row[2] or "") if cm_row else "",
        }
    return None


def _rename_legacy_moment_in_db(
    cur: sqlite3.Cursor,
    old_name: str,
    new_name: str,
    exclude_asset_ids: Optional[set[str]] = None,
) -> dict:
    """Rename an All-Media / legacy Moment in SQLite (keeping All-Media.photoslibrary read-only)."""
    old_clean = (old_name or "").strip()
    new_clean = (new_name or "").strip()
    if not old_clean or not new_clean or old_clean.lower() == new_clean.lower():
        return {"ok": False, "error": "Distinct old_name and new_name are required"}

    cur.execute(
        """
        UPDATE assets
        SET MomentsAlbumName = ?, updated_at_utc = datetime('now')
        WHERE LOWER(TRIM(COALESCE(MomentsAlbumName, ''))) = LOWER(TRIM(?))
        """,
        (new_clean, old_clean),
    )
    assets_updated = cur.rowcount

    moa_rows = cur.execute(
        """
        SELECT album_pk, album_name, COALESCE(parent_folder_name, ''), COALESCE(full_path, '')
        FROM media_organizer_albums
        WHERE is_folder = 0
          AND COALESCE(library_scope, 'all_media') != 'organizer'
          AND LOWER(TRIM(album_name)) = LOWER(TRIM(?))
        """,
        (old_clean,),
    ).fetchall()
    albums_updated = 0
    for alb_pk, _alb_nm, par_nm, fp in moa_rows:
        fp_str = str(fp or "").strip()
        if fp_str and "/" in fp_str:
            prefix = fp_str.rsplit("/", 1)[0]
            new_fp = f"{prefix}/{new_clean}"
        elif par_nm:
            new_fp = f"{par_nm}/{new_clean}"
        else:
            new_fp = new_clean
        cur.execute(
            "UPDATE media_organizer_albums SET album_name = ?, full_path = ?, synced_at_utc = datetime('now') WHERE album_pk = ?",
            (new_clean, new_fp, alb_pk),
        )
        albums_updated += 1

    cm_updated = 0
    exists_new_cm = cur.execute(
        "SELECT 1 FROM curated_moments WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?)) LIMIT 1",
        (new_clean,),
    ).fetchone()
    if not exists_new_cm:
        cur.execute(
            """
            UPDATE curated_moments
            SET moment_name = ?,
                pipeline_version = CASE
                    WHEN LOWER(COALESCE(pipeline_version, '')) = 'v4' THEN NULL
                    ELSE pipeline_version
                END
            WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))
            """,
            (new_clean, old_clean),
        )
        cm_updated = cur.rowcount

    excl_clean = [str(x).strip() for x in (exclude_asset_ids or set()) if str(x).strip()]
    if excl_clean:
        ph = ",".join("?" for _ in excl_clean)
        cur.execute(
            f"""
            UPDATE publications
            SET moment_name = ?
            WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))
              AND COALESCE(asset_uuid, '') NOT IN ({ph})
            """,
            [new_clean, old_clean, *excl_clean],
        )
    else:
        cur.execute(
            "UPDATE publications SET moment_name = ? WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))",
            (new_clean, old_clean),
        )
    pubs_updated = cur.rowcount

    tags_updated = 0
    try:
        cur.execute(
            """
            INSERT OR IGNORE INTO moment_tags
                (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
            SELECT ?, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc
            FROM moment_tags
            WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))
            """,
            (new_clean, old_clean),
        )
        tags_migrated = cur.rowcount
        cur.execute("DELETE FROM moment_tags WHERE LOWER(TRIM(moment_name)) = LOWER(TRIM(?))", (old_clean,))
        tags_updated = max(tags_migrated, cur.rowcount)
    except sqlite3.OperationalError:
        pass

    exports_updated = 0
    try:
        cur.execute(
            "UPDATE moment_exports SET album_name = ? WHERE LOWER(TRIM(album_name)) = LOWER(TRIM(?))",
            (new_clean, old_clean),
        )
        exports_updated = cur.rowcount
    except sqlite3.OperationalError:
        pass

    disk_dirs_renamed: list[str] = []
    for base_dir in (m.CURATED_LACIE_DIR, m._get_published_lacie_dir(), m.PUBLISHING_RECOMMENDATION_DIR):
        try:
            old_dir = base_dir / old_clean
            new_dir = base_dir / new_clean
            if m._safe_is_dir(old_dir) and not m._safe_path_exists(new_dir):
                old_dir.rename(new_dir)
                disk_dirs_renamed.append(str(new_dir))
        except Exception:
            pass

    return {
        "ok": True,
        "old_name": old_clean,
        "new_name": new_clean,
        "assets_updated": assets_updated,
        "albums_updated": albums_updated,
        "curated_moments_updated": cm_updated,
        "publications_updated": pubs_updated,
        "tags_updated": tags_updated,
        "exports_updated": exports_updated,
        "disk_dirs_renamed": disk_dirs_renamed,
    }


class PublishSingleV4Request(BaseModel):
    asset_id: str
    mode: str = "asset"  # "asset" | "moment"
    moment_name: Optional[str] = None
    featured_category: Optional[str] = None
    sync_to_photos: bool = True
    rename_legacy_moment: bool = False
    legacy_rename_target: Optional[str] = None


@router.post("/memories/v4-publish-single")
def publish_single_v4(req: PublishSingleV4Request):
    """Create a single Featured/<Category> (asset mode) or Featured/<Moment> (moment mode) folder in Photos & DB."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    mode = (req.mode or "asset").strip().lower()
    if mode not in ("asset", "moment"):
        mode = "asset"

    try:
        with m._planner_db_lock(f"v4 Publish ({mode}): {aid}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            m._ensure_organizer_library_tables(cur)

            row = cur.execute("SELECT MomentsAlbumName, original_filename FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            m_name = (req.moment_name or str(row[0] or "")).strip()
            orig_fn = str(row[1] or "").strip()

            target_album = ""
            if mode == "asset":
                req_cat = re.sub(r"\s+", " ", (req.featured_category or "").strip())
                if req_cat:
                    cur.execute(
                        """
                        INSERT INTO moment_tags (moment_name, asset_id, category, tag_value, include_in_name, session_id, updated_at_utc)
                        VALUES (?, ?, 'featured', ?, 1, NULL, datetime('now'))
                        ON CONFLICT(LOWER(moment_name), asset_id, LOWER(category), LOWER(tag_value))
                        DO UPDATE SET category = 'featured', include_in_name = 1, updated_at_utc = datetime('now')
                        """,
                        (m_name, aid, req_cat),
                    )
                    target_album = req_cat
                else:
                    cat_row = cur.execute(
                        """
                        SELECT TRIM(tag_value)
                        FROM moment_tags
                        WHERE asset_id = ?
                          AND LOWER(COALESCE(category, '')) = 'featured'
                          AND TRIM(COALESCE(tag_value, '')) != ''
                        ORDER BY COALESCE(include_in_name, 0) DESC, id ASC
                        LIMIT 1
                        """,
                        (aid,),
                    ).fetchone()
                    target_album = str(cat_row[0]).strip() if cat_row and cat_row[0] else ""
                if not target_album:
                    return {
                        "ok": False,
                        "needs_featured_category": True,
                        "error": "No Featured category tag on this asset.",
                    }
                collision = _detect_legacy_moment_collision(cur, target_album)
                if collision:
                    if req.rename_legacy_moment:
                        rename_to = (req.legacy_rename_target or collision["suggested_rename"]).strip()
                        _rename_legacy_moment_in_db(cur, collision["legacy_moment_name"], rename_to)
                    else:
                        return {
                            "ok": False,
                            "legacy_moment_collision": True,
                            "collision": collision,
                            "error": (
                                f"Legacy Moment '{collision['legacy_moment_name']}' already exists "
                                f"({collision['assets_count']} asset(s), {collision['pub_count']} publication(s)). "
                                f"Rename it to '{collision['suggested_rename']}' or pick a different Featured category name."
                            ),
                        }
            else:
                target_album = m_name
                if not target_album:
                    return {"ok": False, "error": "Asset is not assigned to a Moment yet."}

            photos_warnings: list[str] = []
            fp = _sync_or_upsert_featured_album(cur, target_album, [aid], req.sync_to_photos, photos_warnings)

            if m_name and mode == "moment":
                cur.execute(
                    """
                    UPDATE curated_moments
                    SET pipeline_version = 'v4'
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (m_name,),
                )

            existing_sf = ""
            existing_yt = ""
            link_lookup_name = target_album if mode == "asset" else m_name
            if link_lookup_name:
                cm_row = cur.execute(
                    "SELECT COALESCE(shutterfly_url, ''), COALESCE(youtube_url, '') FROM curated_moments WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?)) LIMIT 1",
                    (link_lookup_name,),
                ).fetchone()
                if cm_row:
                    existing_sf = str(cm_row[0] or "").strip()
                    existing_yt = str(cm_row[1] or "").strip()
                if not existing_sf:
                    pub_sf_row = cur.execute(
                        """
                        SELECT COALESCE(published_url, '')
                        FROM publications
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                          AND LOWER(COALESCE(platform, '')) LIKE '%shutterfly%'
                          AND TRIM(COALESCE(published_url, '')) != ''
                        ORDER BY id DESC
                        LIMIT 1
                        """,
                        (link_lookup_name,),
                    ).fetchone()
                    if pub_sf_row and pub_sf_row[0]:
                        existing_sf = str(pub_sf_row[0]).strip()
                if not existing_yt:
                    pub_yt_row = cur.execute(
                        """
                        SELECT COALESCE(published_url, '')
                        FROM publications
                        WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                          AND LOWER(COALESCE(platform, '')) LIKE '%youtube%'
                          AND TRIM(COALESCE(published_url, '')) != ''
                        ORDER BY id DESC
                        LIMIT 1
                        """,
                        (link_lookup_name,),
                    ).fetchone()
                    if pub_yt_row and pub_yt_row[0]:
                        existing_yt = str(pub_yt_row[0]).strip()

            pub_rec_dir = m.PUBLISHING_RECOMMENDATION_DIR / m_name if m_name else None
            moment_dir = m.CURATED_LACIE_DIR / m_name if m_name else None
            pub_moment_dir = m._get_published_lacie_dir() / m_name if m_name else None
            pub_rec_exists = bool(pub_rec_dir and m._safe_is_dir(pub_rec_dir))
            cur_exists = bool(moment_dir and m._safe_is_dir(moment_dir))
            pub_dir_exists = bool(pub_moment_dir and m._safe_is_dir(pub_moment_dir))
            eff_disk_dir = (
                str(pub_moment_dir) if (pub_dir_exists and not cur_exists)
                else (str(moment_dir) if moment_dir else "")
            )

            # For single-asset v4 publish, stage ONLY the selected asset into LaCie/Featured/<target_album>
            feat_disk_dir = m._get_published_lacie_dir().parent / "Featured" / target_album
            feat_disk_exists = False
            if mode == "asset" and m._get_published_lacie_dir().parent.exists():
                try:
                    import shutil
                    stem_lc = os.path.splitext(orig_fn)[0].lower() if orig_fn else ""
                    src_candidate = None
                    fallback_dst_name: Optional[str] = None
                    for scan_d in (pub_moment_dir, moment_dir, pub_rec_dir):
                        if scan_d and m._safe_is_dir(scan_d):
                            for entry in os.listdir(scan_d):
                                if entry.startswith("."):
                                    continue
                                ep = scan_d / entry
                                if ep.is_file() and stem_lc and os.path.splitext(entry)[0].lower() == stem_lc:
                                    src_candidate = ep
                                    break
                        if src_candidate:
                            break
                    if not src_candidate and aid and hasattr(m, "_resolve_source_originals_map"):
                        orig_map = m._resolve_source_originals_map(cur, [aid])
                        resolved = orig_map.get(aid)
                        if resolved:
                            src_candidate, resolved_fn = resolved
                            fallback_dst_name = resolved_fn or orig_fn or src_candidate.name
                    if src_candidate:
                        feat_disk_dir.mkdir(parents=True, exist_ok=True)
                        dst_file = feat_disk_dir / (fallback_dst_name or src_candidate.name)
                        if not dst_file.exists():
                            shutil.copy2(src_candidate, dst_file)
                    feat_disk_exists = m._safe_is_dir(feat_disk_dir)
                except Exception:
                    feat_disk_exists = m._safe_is_dir(feat_disk_dir)

            m._commit_with_retry(conn)
            return {
                "ok": True,
                "asset_id": aid,
                "mode": mode,
                "moment_name": m_name,
                "album_name": target_album,
                "folder_path": fp or f"Featured/{target_album}",
                "featured_disk_dir": str(feat_disk_dir),
                "featured_disk_dir_exists": feat_disk_exists,
                "pub_rec_dir": str(pub_rec_dir) if pub_rec_dir else "",
                "pub_rec_dir_exists": pub_rec_exists,
                "curated_dir": eff_disk_dir,
                "curated_dir_exists": cur_exists or pub_dir_exists,
                "shutterfly_url": existing_sf,
                "youtube_url": existing_yt,
                "photos_warning": " | ".join(dict.fromkeys(photos_warnings)) if photos_warnings else None,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


class SaveV4PublishLinksRequest(BaseModel):
    asset_id: str
    moment_name: Optional[str] = None
    shutterfly_url: Optional[str] = None
    youtube_url: Optional[str] = None
    account: str = "nickolay.cohen@gmail.com"


@router.post("/memories/v4-publish-links")
def save_v4_publish_links(req: SaveV4PublishLinksRequest):
    """Save Shutterfly / YouTube publishing links for a v4-published asset / Moment."""
    if not m.MEDIA_DB_PATH or not m.MEDIA_DB_PATH.exists():
        return {"ok": False, "error": "Media database unavailable"}
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    sf = (req.shutterfly_url or "").strip()
    yt = (req.youtube_url or "").strip()
    acc = (req.account or "nickolay.cohen@gmail.com").strip() or "nickolay.cohen@gmail.com"

    try:
        with m._planner_db_lock(f"v4 Publish Links: {aid}"), contextlib.closing(
            m._open_rw_media_db(60.0)
        ) as conn:
            cur = conn.cursor()
            _ensure_v4_pipeline_schema(cur)
            row = cur.execute("SELECT original_filename, MomentsAlbumName FROM assets WHERE asset_id = ?", (aid,)).fetchone()
            if not row:
                return {"ok": False, "error": f"Asset '{aid}' not found"}
            fn = str(row[0] or "").strip()
            m_name = (req.moment_name or str(row[1] or "")).strip()

            if m_name:
                has_any_link = bool(sf or yt)
                cur.execute(
                    """
                    UPDATE curated_moments
                    SET shutterfly_url = COALESCE(NULLIF(?, ''), shutterfly_url),
                        youtube_url = COALESCE(NULLIF(?, ''), youtube_url),
                        pipeline_version = 'v4',
                        memory_stage = CASE
                            WHEN ? THEN 'M500'
                            ELSE COALESCE(NULLIF(TRIM(memory_stage), ''), 'M400')
                        END,
                        last_pipeline_sync = datetime('now')
                    WHERE TRIM(LOWER(moment_name)) = TRIM(LOWER(?))
                    """,
                    (sf, yt, 1 if has_any_link else 0, m_name),
                )
                if cur.rowcount == 0:
                    cur.execute(
                        """
                        INSERT INTO curated_moments
                            (moment_name, memory_stage, pipeline_version, shutterfly_url, youtube_url, manually_curated, curated_count, last_pipeline_sync)
                        VALUES (?, ?, 'v4', NULLIF(?, ''), NULLIF(?, ''), 1, 1, datetime('now'))
                        """,
                        (m_name, "M500" if has_any_link else "M400", sf, yt),
                    )

            for plat, url_val in (("shutterfly", sf), ("youtube", yt)):
                if not url_val:
                    continue
                ex = cur.execute(
                    """
                    SELECT id FROM publications
                    WHERE asset_uuid = ?
                      AND LOWER(platform) = ?
                      AND LOWER(TRIM(COALESCE(moment_name, ''))) = LOWER(TRIM(?))
                    LIMIT 1
                    """,
                    (aid, plat, m_name),
                ).fetchone()
                if ex:
                    cur.execute(
                        "UPDATE publications SET published_url = ?, account = ?, moment_name = COALESCE(NULLIF(?, ''), moment_name), published_at_utc = datetime('now') WHERE id = ?",
                        (url_val, acc, m_name, ex[0]),
                    )
                else:
                    cur.execute(
                        """
                        INSERT INTO publications (asset_uuid, filename, moment_name, platform, account, published_url, published_at_utc)
                        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
                        """,
                        (aid, fn, m_name, plat, acc, url_val),
                    )

            m._commit_with_retry(conn)
            try:
                from .all_groupings import _invalidate_all_groupings_cache
                _invalidate_all_groupings_cache(invalidate_top_rated=True)
            except Exception:
                pass
            try:
                from .top_rated_assets import _top_rated_assets_cache
                _top_rated_assets_cache["ts"] = 0.0
            except Exception:
                pass
            return {
                "ok": True,
                "asset_id": aid,
                "moment_name": m_name,
                "shutterfly_url": sf,
                "youtube_url": yt,
            }
    except Exception as e:
        return {"ok": False, "error": str(e)}


