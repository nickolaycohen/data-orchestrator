"""v5 Timeline Stories, Events, Themes, Milestones & Asset Bindings FastAPI Router (DB-only).

Schema, loaders, and narrative rendering live in `v5_story_queries.py`;
candidate resolution lives in `v5_candidates.py`; bad-date quarantine, spike detection,
and range thumbnail previews live in `v5_date_overrides.py`.
Public symbols are re-exported here for backwards compatibility.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field

from backend.routers.media_modules.media_core import MEDIA_DB_PATH
from backend.routers.media_modules.v5_candidates import resolve_v5_story_candidates
from backend.routers.media_modules.v5_date_overrides import (
    clear_assets_date_override,
    detect_timestamp_spikes_in_range,
    load_bad_date_overrides_map,
    load_v5_range_preview_assets,
    mark_assets_date_override,
)
from backend.routers.media_modules.v5_gis import (
    lookup_v5_assets_gis,
    reverse_geocode_osm_nominatim,
)
from backend.routers.media_modules.v5_story_queries import (
    VALID_BINDING_ROLES,
    VALID_DATE_PRECISION,
    VALID_SIGNIFICANCE,
    VALID_STORY_KINDS,
    _STORY_SELECT_COLS,
    _load_device_owner_lookup,
    _load_parent_and_since,
    _load_slots_by_story,
    _list_compact_stories,
    _now_utc_str,
    _replace_story_slots,
    _resolve_owner_for_asset,
    _safe_json_loads,
    _story_row_to_dict,
    _table_exists,
    compute_season_label,
    ensure_v5_story_tables,
    find_duplicate_v5_story,
    load_v5_bound_asset_ids,
    load_v5_matching_events_for_assets,
    load_v5_monthly_event_counts,
    load_v5_ongoing_stories,
    load_v5_stories_for_period,
    load_v5_story_badges_for_assets,
    load_v5_timeline_events,
    normalize_utc_timestamp,
    render_v5_story_text,
)

router = APIRouter()


# ---------------------------------------------------------------------------
# Pydantic Models
# ---------------------------------------------------------------------------


class V5StorySlotInput(BaseModel):
    slot_type: str
    slot_value: str


class V5DeviceFilterItem(BaseModel):
    owner_name: str = ""
    camera_model: str = ""


class V5StoryCreateRequest(BaseModel):
    title: str
    story_kind: str = "event"
    timeline_significance: str = "high"
    parent_story_id: Optional[int] = None
    since_milestone_id: Optional[int] = None
    narrative_template: str = ""
    story_prose: str = ""
    start_utc: Optional[str] = None
    end_utc: Optional[str] = None
    anchor_utc: Optional[str] = None
    date_precision: str = "day"
    device_filter: list[V5DeviceFilterItem] = Field(default_factory=list)
    curation_rules: dict[str, Any] = Field(default_factory=dict)
    slots: list[V5StorySlotInput] = Field(default_factory=list)
    # Optional initial asset binding when creating straight from Top Assets or Cluster
    initial_asset_id: Optional[str] = None
    initial_binding_role: str = "featured"
    initial_asset_when_label: str = ""
    initial_asset_detail: str = ""
    initial_rendered_story_override: str = ""
    initial_provenance: dict[str, Any] = Field(default_factory=dict)


class V5StoryUpdateRequest(BaseModel):
    title: Optional[str] = None
    story_kind: Optional[str] = None
    timeline_significance: Optional[str] = None
    parent_story_id: Optional[int] = None
    since_milestone_id: Optional[int] = None
    narrative_template: Optional[str] = None
    story_prose: Optional[str] = None
    start_utc: Optional[str] = None
    end_utc: Optional[str] = None
    anchor_utc: Optional[str] = None
    date_precision: Optional[str] = None
    device_filter: Optional[list[V5DeviceFilterItem]] = None
    curation_rules: Optional[dict[str, Any]] = None
    slots: Optional[list[V5StorySlotInput]] = None


class V5BindAssetRequest(BaseModel):
    asset_id: str
    binding_role: str = "featured"
    asset_when_label: str = ""
    asset_detail: str = ""
    rendered_story_override: str = ""
    selection_provenance: dict[str, Any] = Field(default_factory=dict)


class V5BatchBindAssetsRequest(BaseModel):
    asset_ids: list[str]
    binding_role: str = "exclude"


class V5MarkBadDateRequest(BaseModel):
    asset_ids: list[str]
    date_status: str = "incorrect_unknown"
    reason: str = ""
    corrected_utc: Optional[str] = None
    corrected_precision: str = "unknown"


class V5ClearBadDateRequest(BaseModel):
    asset_ids: list[str]


@router.get("/v5/date-overrides")
def list_v5_date_overrides():
    """List quarantined incorrect-date assets with basic metadata for later triage."""
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        has_assets = _table_exists(conn, "assets")
        items = []
        if has_assets:
            rows = conn.execute(
                """
                SELECT ado.asset_id, ado.date_status, ado.corrected_utc, ado.corrected_precision,
                       ado.reason, ado.marked_at_utc,
                       COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, 'Unknown')
                FROM v5_asset_date_overrides ado
                LEFT JOIN assets a ON a.asset_id = ado.asset_id
                ORDER BY ado.marked_at_utc DESC, ado.asset_id ASC
                """
            ).fetchall()
            for aid, status, corr_utc, corr_prec, reason, marked_at, fn, dt_u, cam in rows:
                items.append(
                    {
                        "asset_id": str(aid),
                        "date_status": str(status or "incorrect_unknown"),
                        "corrected_utc": corr_utc,
                        "corrected_precision": str(corr_prec or "unknown"),
                        "reason": str(reason or ""),
                        "marked_at_utc": str(marked_at or ""),
                        "original_filename": str(fn or aid),
                        "date_created_utc": str(dt_u or "")[:19],
                        "camera_model": str(cam or "Unknown"),
                    }
                )
        return {"ok": True, "total": len(items), "items": items}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/date-overrides/mark")
def mark_v5_date_overrides(req: V5MarkBadDateRequest):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        res = mark_assets_date_override(
            conn,
            req.asset_ids,
            date_status=req.date_status,
            reason=req.reason,
            corrected_utc=req.corrected_utc,
            corrected_precision=req.corrected_precision,
        )
        if res.get("ok"):
            conn.commit()
        return res
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/date-overrides/clear")
def clear_v5_date_overrides(req: V5ClearBadDateRequest):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        res = clear_assets_date_override(conn, req.asset_ids)
        if res.get("ok"):
            conn.commit()
        return res
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


def _open_rw_conn() -> tuple[Optional[sqlite3.Connection], Optional[str]]:
    db_path = MEDIA_DB_PATH
    if not db_path or not db_path.exists():
        return None, "Media database unavailable"
    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn, None





# ---------------------------------------------------------------------------
# FastAPI Routes
# ---------------------------------------------------------------------------


@router.get("/v5/range-preview")
def get_v5_range_preview(
    start_utc: str = "",
    end_utc: str = "",
    anchor_utc: str = "",
    limit: int = 120,
    offset: int = 0,
):
    """Lightweight chronological thumbnail preview for assets inside the selected UTC range (no dedup)."""
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        return load_v5_range_preview_assets(
            conn,
            start_utc=start_utc,
            end_utc=end_utc,
            anchor_utc=anchor_utc,
            limit=limit,
            offset=offset,
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/stories")
def list_v5_stories(
    start_utc: str = "",
    end_utc: str = "",
    story_kind: str = "",
    significance: str = "",
    slot_value: str = "",
    q: str = "",
):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        conn.commit()
        where: list[str] = []
        params: list[Any] = []
        s_norm = normalize_utc_timestamp(start_utc, end_of_day=False) if start_utc else None
        e_norm = normalize_utc_timestamp(end_utc, end_of_day=True) if end_utc else None
        if s_norm and e_norm:
            where.append(
                "((start_utc IS NOT NULL AND COALESCE(end_utc, start_utc) >= ? AND start_utc <= ?) "
                "OR (anchor_utc IS NOT NULL AND anchor_utc BETWEEN ? AND ?))"
            )
            params.extend([s_norm, e_norm, s_norm, e_norm])
        if story_kind and story_kind.strip().lower() in VALID_STORY_KINDS:
            where.append("story_kind = ?")
            params.append(story_kind.strip().lower())
        if significance and significance.strip().lower() in VALID_SIGNIFICANCE:
            where.append("timeline_significance = ?")
            params.append(significance.strip().lower())
        if slot_value.strip():
            where.append(
                "EXISTS (SELECT 1 FROM v5_story_slots sl WHERE sl.story_id = v5_stories.story_id AND LOWER(sl.slot_value) LIKE ?)"
            )
            params.append(f"%{slot_value.strip().lower()}%")
        if q.strip():
            ql = f"%{q.strip().lower()}%"
            where.append(
                "(LOWER(title) LIKE ? OR LOWER(narrative_template) LIKE ? OR LOWER(story_prose) LIKE ?)"
            )
            params.extend([ql, ql, ql])

        sql = f"SELECT {_STORY_SELECT_COLS} FROM v5_stories"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY COALESCE(start_utc, anchor_utc, '9999') DESC, story_id DESC"

        rows = conn.execute(sql, params).fetchall()
        sids = [int(r[0]) for r in rows]
        slots_map = _load_slots_by_story(conn, sids)
        bound_counts: dict[int, int] = {}
        if sids:
            ph = ",".join("?" for _ in sids)
            for sid, cnt in conn.execute(
                f"SELECT story_id, COUNT(*) FROM v5_story_assets WHERE story_id IN ({ph}) AND binding_role != 'exclude' GROUP BY story_id",
                sids,
            ).fetchall():
                bound_counts[int(sid)] = int(cnt)

        stories_out = []
        for r in rows:
            d = _story_row_to_dict(r, slots=slots_map.get(int(r[0]), []))
            d["bound_assets_count"] = bound_counts.get(d["story_id"], 0)
            stories_out.append(d)

        known_slots: dict[str, list[str]] = {}
        for stype, sval in conn.execute(
            "SELECT DISTINCT slot_type, slot_value FROM v5_story_slots ORDER BY slot_type ASC, slot_value ASC LIMIT 300"
        ).fetchall():
            known_slots.setdefault(str(stype), []).append(str(sval))

        all_s, milestones = _list_compact_stories(conn)
        themes = [s for s in all_s if s["story_kind"] == "theme" or s["timeline_significance"] == "low"]
        return {
            "ok": True,
            "stories": stories_out,
            "all_stories": all_s,
            "milestones": milestones,
            "themes": themes,
            "known_slots": known_slots,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/stories/{story_id}")
def get_v5_story_detail(story_id: int):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        row = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story_id,),
        ).fetchone()
        if not row:
            return {"ok": False, "error": f"Story #{story_id} not found"}
        slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
        story = _story_row_to_dict(row, slots=slots)
        parent_s, since_s = _load_parent_and_since(conn, story)

        bound_assets = []
        if _table_exists(conn, "assets"):
            b_rows = conn.execute(
                """
                SELECT sa.asset_id, sa.binding_role, sa.asset_when_label, sa.asset_detail,
                       sa.rendered_story_override, sa.selection_provenance_json,
                       sa.bound_at_utc, sa.updated_at_utc,
                       COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, '')
                FROM v5_story_assets sa
                LEFT JOIN assets a ON a.asset_id = sa.asset_id
                WHERE sa.story_id = ?
                ORDER BY sa.updated_at_utc DESC, sa.id DESC
                """,
                (story_id,),
            ).fetchall()
        else:
            b_rows = []
        for aid, role, when_lbl, detail, ovr, prov_json, b_at, u_at, fn, dt_u in b_rows:
            b_obj = {
                "asset_id": str(aid),
                "original_filename": str(fn or aid),
                "date_created_utc": str(dt_u or "")[:19],
                "binding_role": str(role or "featured"),
                "asset_when_label": str(when_lbl or ""),
                "asset_detail": str(detail or ""),
                "rendered_story_override": str(ovr or ""),
                "selection_provenance": _safe_json_loads(prov_json, {}),
                "bound_at_utc": str(b_at or ""),
                "updated_at_utc": str(u_at or ""),
            }
            plain, marked = render_v5_story_text(
                story, b_obj, b_obj["original_filename"], parent_s, since_s
            )
            b_obj["rendered_story"] = plain
            b_obj["rendered_story_marked"] = marked
            bound_assets.append(b_obj)

        all_s, milestones = _list_compact_stories(conn)
        return {
            "ok": True,
            "story": story,
            "slots": slots,
            "bound_assets": bound_assets,
            "all_stories": all_s,
            "all_milestones": milestones,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/stories")
def create_v5_story(req: V5StoryCreateRequest):
    title = (req.title or "").strip()
    if not title:
        return {"ok": False, "error": "Story title is required"}
    kind = (req.story_kind or "event").strip().lower()
    if kind not in VALID_STORY_KINDS:
        return {"ok": False, "error": f"Invalid story_kind: {kind}"}
    sig = (req.timeline_significance or ("low" if kind == "theme" else "high")).strip().lower()
    if sig not in VALID_SIGNIFICANCE:
        return {"ok": False, "error": f"Invalid timeline_significance: {sig}"}
    prec = (req.date_precision or "day").strip().lower()
    if prec not in VALID_DATE_PRECISION:
        prec = "day"

    start_utc = normalize_utc_timestamp(req.start_utc, end_of_day=False)
    end_utc = normalize_utc_timestamp(req.end_utc, end_of_day=True)
    anchor_utc = normalize_utc_timestamp(req.anchor_utc, end_of_day=False)
    if start_utc and end_utc and start_utc > end_utc:
        start_utc, end_utc = end_utc, start_utc

    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        dup = find_duplicate_v5_story(conn, title, kind, start_utc, end_utc, anchor_utc)
        if dup:
            return {
                "ok": False,
                "error": (
                    f"A v5 {kind} named '{dup['title']}' already exists for this timeframe "
                    f"(Story #{dup['story_id']}). Edit the existing story or use a distinct title/date range."
                ),
            }
        now_s = _now_utc_str()
        dev_filter = [e.model_dump() for e in req.device_filter if (e.owner_name or e.camera_model)]
        cur = conn.execute(
            """
            INSERT INTO v5_stories (
                parent_story_id, since_milestone_id, story_kind, timeline_significance,
                title, narrative_template, story_prose, start_utc, end_utc, anchor_utc,
                date_precision, device_filter_json, curation_rules_json,
                created_at_utc, updated_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                req.parent_story_id,
                req.since_milestone_id,
                kind,
                sig,
                title,
                req.narrative_template or "",
                req.story_prose or "",
                start_utc,
                end_utc,
                anchor_utc,
                prec,
                json.dumps(dev_filter),
                json.dumps(req.curation_rules or {}),
                now_s,
                now_s,
            ),
        )
        story_id = int(cur.lastrowid)
        _replace_story_slots(conn, story_id, [s.model_dump() for s in req.slots])

        initial_binding = None
        if req.initial_asset_id and req.initial_asset_id.strip():
            aid_s = req.initial_asset_id.strip()
            role = (req.initial_binding_role or "featured").strip().lower()
            if role not in VALID_BINDING_ROLES:
                role = "featured"
            when_lbl = (req.initial_asset_when_label or "").strip()
            if not when_lbl and _table_exists(conn, "assets"):
                ar = conn.execute("SELECT date_created_utc FROM assets WHERE asset_id = ? LIMIT 1", (aid_s,)).fetchone()
                if ar and ar[0]:
                    when_lbl = compute_season_label(str(ar[0]))
            conn.execute(
                """
                INSERT INTO v5_story_assets (
                    story_id, asset_id, binding_role, asset_when_label, asset_detail,
                    rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(story_id, asset_id) DO UPDATE SET
                    binding_role = excluded.binding_role,
                    asset_when_label = excluded.asset_when_label,
                    asset_detail = excluded.asset_detail,
                    rendered_story_override = excluded.rendered_story_override,
                    selection_provenance_json = excluded.selection_provenance_json,
                    updated_at_utc = excluded.updated_at_utc
                """,
                (
                    story_id,
                    aid_s,
                    role,
                    when_lbl,
                    req.initial_asset_detail or "",
                    req.initial_rendered_story_override or "",
                    json.dumps(req.initial_provenance or {}),
                    now_s,
                    now_s,
                ),
            )
            initial_binding = {"asset_id": aid_s, "binding_role": role, "asset_when_label": when_lbl}

        conn.commit()
        row = conn.execute(f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?", (story_id,)).fetchone()
        slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
        return {
            "ok": True,
            "story": _story_row_to_dict(row, slots=slots),
            "initial_binding": initial_binding,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.put("/v5/stories/{story_id}")
def update_v5_story(story_id: int, req: V5StoryUpdateRequest):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        existing = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story_id,),
        ).fetchone()
        if not existing:
            return {"ok": False, "error": f"Story #{story_id} not found"}

        fields_set = req.model_fields_set
        updates: dict[str, Any] = {"updated_at_utc": _now_utc_str()}

        if "title" in fields_set and req.title is not None:
            t_clean = req.title.strip()
            if not t_clean:
                return {"ok": False, "error": "Title cannot be empty"}
            updates["title"] = t_clean
        if "story_kind" in fields_set and req.story_kind is not None:
            k = req.story_kind.strip().lower()
            if k not in VALID_STORY_KINDS:
                return {"ok": False, "error": f"Invalid story_kind: {k}"}
            updates["story_kind"] = k
        if "timeline_significance" in fields_set and req.timeline_significance is not None:
            sig = req.timeline_significance.strip().lower()
            if sig not in VALID_SIGNIFICANCE:
                return {"ok": False, "error": f"Invalid timeline_significance: {sig}"}
            updates["timeline_significance"] = sig
        if "parent_story_id" in fields_set:
            if req.parent_story_id == story_id:
                return {"ok": False, "error": "A story cannot be its own parent"}
            updates["parent_story_id"] = req.parent_story_id
        if "since_milestone_id" in fields_set:
            if req.since_milestone_id == story_id:
                return {"ok": False, "error": "A story cannot reference itself as since_milestone"}
            updates["since_milestone_id"] = req.since_milestone_id
        if "narrative_template" in fields_set and req.narrative_template is not None:
            updates["narrative_template"] = req.narrative_template
        if "story_prose" in fields_set and req.story_prose is not None:
            updates["story_prose"] = req.story_prose
        if "start_utc" in fields_set:
            updates["start_utc"] = normalize_utc_timestamp(req.start_utc, end_of_day=False)
        if "end_utc" in fields_set:
            updates["end_utc"] = normalize_utc_timestamp(req.end_utc, end_of_day=True)
        if "anchor_utc" in fields_set:
            updates["anchor_utc"] = normalize_utc_timestamp(req.anchor_utc, end_of_day=False)
        if "date_precision" in fields_set and req.date_precision is not None:
            p = req.date_precision.strip().lower()
            updates["date_precision"] = p if p in VALID_DATE_PRECISION else "day"
        if "device_filter" in fields_set and req.device_filter is not None:
            updates["device_filter_json"] = json.dumps(
                [e.model_dump() for e in req.device_filter if (e.owner_name or e.camera_model)]
            )
        if "curation_rules" in fields_set and req.curation_rules is not None:
            updates["curation_rules_json"] = json.dumps(req.curation_rules)

        # Ensure start <= end when both exist
        eff_start = updates.get("start_utc", existing[8])
        eff_end = updates.get("end_utc", existing[9])
        if eff_start and eff_end and eff_start > eff_end:
            updates["start_utc"], updates["end_utc"] = eff_end, eff_start
            eff_start, eff_end = eff_end, eff_start

        eff_title = str(updates.get("title", existing[5]) or "")
        eff_kind = str(updates.get("story_kind", existing[3]) or "event")
        eff_anchor = updates.get("anchor_utc", existing[10])
        dup = find_duplicate_v5_story(
            conn,
            eff_title,
            eff_kind,
            eff_start,
            eff_end,
            eff_anchor,
            exclude_story_id=story_id,
        )
        if dup:
            return {
                "ok": False,
                "error": (
                    f"A v5 {eff_kind} named '{dup['title']}' already exists for this timeframe "
                    f"(Story #{dup['story_id']}). Edit the existing story or use a distinct title/date range."
                ),
            }

        set_clause = ", ".join(f"{col} = ?" for col in updates)
        conn.execute(
            f"UPDATE v5_stories SET {set_clause} WHERE story_id = ?",
            [*updates.values(), story_id],
        )
        if "slots" in fields_set and req.slots is not None:
            _replace_story_slots(conn, story_id, [s.model_dump() for s in req.slots])
        conn.commit()

        row = conn.execute(f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?", (story_id,)).fetchone()
        slots = _load_slots_by_story(conn, [story_id]).get(story_id, [])
        return {"ok": True, "story": _story_row_to_dict(row, slots=slots)}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.delete("/v5/stories/{story_id}")
def delete_v5_story(story_id: int):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        conn.execute("UPDATE v5_stories SET parent_story_id = NULL WHERE parent_story_id = ?", (story_id,))
        conn.execute("UPDATE v5_stories SET since_milestone_id = NULL WHERE since_milestone_id = ?", (story_id,))
        conn.execute("DELETE FROM v5_story_slots WHERE story_id = ?", (story_id,))
        conn.execute("DELETE FROM v5_story_assets WHERE story_id = ?", (story_id,))
        cur = conn.execute("DELETE FROM v5_stories WHERE story_id = ?", (story_id,))
        conn.commit()
        if cur.rowcount == 0:
            return {"ok": False, "error": f"Story #{story_id} not found"}
        return {"ok": True, "deleted_story_id": story_id}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/stories/{story_id}/candidates")
def get_v5_story_candidates(
    story_id: int,
    limit: int = 60,
    offset: int = 0,
    sort_by: str = "score",
    filter_mode: str = "all",
    device_key: str = "",
    stack_similar: bool = False,
    similarity_level: str = "balanced",
):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        return resolve_v5_story_candidates(
            conn,
            story_id,
            limit=limit,
            offset=offset,
            sort_by=sort_by,
            filter_mode=filter_mode,
            device_key=device_key,
            stack_similar=stack_similar,
            similarity_level=similarity_level,
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/stories/{story_id}/batch-bind-assets")
def batch_bind_assets_to_v5_story(story_id: int, req: V5BatchBindAssetsRequest):
    role = (req.binding_role or "exclude").strip().lower()
    if role not in VALID_BINDING_ROLES:
        return {"ok": False, "error": f"Invalid binding_role: {role}"}
    clean_ids = list(dict.fromkeys(str(a).strip() for a in (req.asset_ids or []) if str(a).strip()))
    if not clean_ids:
        return {"ok": True, "story_id": story_id, "binding_role": role, "updated_count": 0}

    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        exists = conn.execute(
            "SELECT 1 FROM v5_stories WHERE story_id = ? LIMIT 1",
            (story_id,),
        ).fetchone()
        if not exists:
            return {"ok": False, "error": f"Story #{story_id} not found"}

        now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        conn.executemany(
            """
            INSERT INTO v5_story_assets (
                story_id, asset_id, binding_role, asset_when_label, asset_detail,
                rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
            ) VALUES (?, ?, ?, '', '', '', '{}', ?, ?)
            ON CONFLICT(story_id, asset_id) DO UPDATE SET
                binding_role = excluded.binding_role,
                updated_at_utc = excluded.updated_at_utc
            """,
            [(story_id, aid, role, now_utc, now_utc) for aid in clean_ids],
        )
        conn.commit()
        return {
            "ok": True,
            "story_id": story_id,
            "binding_role": role,
            "updated_count": len(clean_ids),
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.post("/v5/stories/{story_id}/bind-asset")
def bind_asset_to_v5_story(story_id: int, req: V5BindAssetRequest):
    aid = (req.asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    role = (req.binding_role or "featured").strip().lower()
    if role not in VALID_BINDING_ROLES:
        return {"ok": False, "error": f"Invalid binding_role: {role}"}

    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        row = conn.execute(
            f"SELECT {_STORY_SELECT_COLS} FROM v5_stories WHERE story_id = ?",
            (story_id,),
        ).fetchone()
        if not row:
            return {"ok": False, "error": f"Story #{story_id} not found"}

        fn = ""
        dt_u = ""
        if _table_exists(conn, "assets"):
            ar = conn.execute(
                "SELECT COALESCE(original_filename, ''), COALESCE(date_created_utc, '') FROM assets WHERE asset_id = ? LIMIT 1",
                (aid,),
            ).fetchone()
            if ar:
                fn, dt_u = str(ar[0] or ""), str(ar[1] or "")

        when_lbl = (req.asset_when_label or "").strip() or compute_season_label(dt_u)
        now_s = _now_utc_str()
        conn.execute(
            """
            INSERT INTO v5_story_assets (
                story_id, asset_id, binding_role, asset_when_label, asset_detail,
                rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(story_id, asset_id) DO UPDATE SET
                binding_role = excluded.binding_role,
                asset_when_label = excluded.asset_when_label,
                asset_detail = excluded.asset_detail,
                rendered_story_override = excluded.rendered_story_override,
                selection_provenance_json = CASE
                    WHEN excluded.selection_provenance_json != '{}' THEN excluded.selection_provenance_json
                    ELSE v5_story_assets.selection_provenance_json
                END,
                updated_at_utc = excluded.updated_at_utc
            """,
            (
                story_id,
                aid,
                role,
                when_lbl,
                req.asset_detail or "",
                req.rendered_story_override or "",
                json.dumps(req.selection_provenance or {}),
                now_s,
                now_s,
            ),
        )
        conn.commit()

        story = _story_row_to_dict(row)
        parent_s, since_s = _load_parent_and_since(conn, story)
        binding = {
            "story_id": story_id,
            "asset_id": aid,
            "binding_role": role,
            "asset_when_label": when_lbl,
            "asset_detail": req.asset_detail or "",
            "rendered_story_override": req.rendered_story_override or "",
            "selection_provenance": req.selection_provenance or {},
            "updated_at_utc": now_s,
        }
        plain, marked = render_v5_story_text(story, binding, fn or aid, parent_s, since_s)
        binding["rendered_story"] = plain
        binding["rendered_story_marked"] = marked
        return {
            "ok": True,
            "binding": binding,
            "rendered_story": plain,
            "rendered_story_marked": marked,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.delete("/v5/stories/{story_id}/assets/{asset_id}")
def unbind_asset_from_v5_story(story_id: int, asset_id: str):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        cur = conn.execute(
            "DELETE FROM v5_story_assets WHERE story_id = ? AND asset_id = ?",
            (story_id, asset_id.strip()),
        )
        conn.commit()
        return {"ok": True, "removed": cur.rowcount > 0, "story_id": story_id, "asset_id": asset_id.strip()}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/asset/{asset_id}/stories")
def get_v5_stories_for_asset(asset_id: str):
    aid = (asset_id or "").strip()
    if not aid:
        return {"ok": False, "error": "asset_id is required"}
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        ensure_v5_story_tables(conn)
        conn.commit()

        fn = aid
        dt_u = ""
        cam = ""
        score = 0.0
        if _table_exists(conn, "assets"):
            ar = conn.execute(
                """
                SELECT COALESCE(original_filename, ''), COALESCE(date_created_utc, ''),
                       COALESCE(NULLIF(TRIM(resolved_camera_model), ''), carrier_device, ''),
                       COALESCE(aesthetic_score, 0.0)
                FROM assets WHERE asset_id = ? LIMIT 1
                """,
                (aid,),
            ).fetchone()
            if ar:
                fn, dt_u, cam, score = str(ar[0] or aid), str(ar[1] or "")[:19], str(ar[2] or ""), float(ar[3] or 0.0)

        owner_lookup = _load_device_owner_lookup(conn)
        owner = _resolve_owner_for_asset(owner_lookup, cam, dt_u)
        default_when = compute_season_label(dt_u)

        # Detected people from InsightFace + Apple Photos
        people_set: dict[str, str] = {}
        if _table_exists(conn, "asset_faces"):
            for (pn,) in conn.execute(
                "SELECT DISTINCT TRIM(person_name) FROM asset_faces WHERE asset_id = ? AND TRIM(COALESCE(person_name, '')) != ''",
                (aid,),
            ).fetchall():
                if pn:
                    people_set[str(pn).lower()] = str(pn)
        if _table_exists(conn, "asset_people"):
            for (pn,) in conn.execute(
                "SELECT DISTINCT TRIM(person_name) FROM asset_people WHERE asset_id = ? AND TRIM(COALESCE(person_name, '')) != ''",
                (aid,),
            ).fetchall():
                if pn:
                    people_set.setdefault(str(pn).lower(), str(pn))
        detected_people = sorted(people_set.values())

        all_s, milestones = _list_compact_stories(conn)
        stories_by_id = {s["story_id"]: s for s in all_s}

        bindings = []
        bound_sids: set[int] = set()
        for sid, role, when_lbl, detail, ovr, prov_json, b_at, u_at in conn.execute(
            """
            SELECT story_id, binding_role, asset_when_label, asset_detail,
                   rendered_story_override, selection_provenance_json, bound_at_utc, updated_at_utc
            FROM v5_story_assets
            WHERE asset_id = ?
            ORDER BY updated_at_utc DESC, id DESC
            """,
            (aid,),
        ).fetchall():
            sid_i = int(sid)
            s_obj = stories_by_id.get(sid_i)
            if not s_obj:
                continue
            bound_sids.add(sid_i)
            parent_s = stories_by_id.get(s_obj["parent_story_id"]) if s_obj.get("parent_story_id") else None
            since_s = stories_by_id.get(s_obj["since_milestone_id"]) if s_obj.get("since_milestone_id") else None
            b_obj = {
                "story_id": sid_i,
                "story_title": s_obj["title"],
                "story_kind": s_obj["story_kind"],
                "timeline_significance": s_obj["timeline_significance"],
                "narrative_template": s_obj["narrative_template"],
                "story_prose": s_obj["story_prose"],
                "start_utc": s_obj["start_utc"],
                "end_utc": s_obj["end_utc"],
                "binding_role": str(role or "featured"),
                "asset_when_label": str(when_lbl or ""),
                "asset_detail": str(detail or ""),
                "rendered_story_override": str(ovr or ""),
                "selection_provenance": _safe_json_loads(prov_json, {}),
                "bound_at_utc": str(b_at or ""),
                "updated_at_utc": str(u_at or ""),
            }
            plain, marked = render_v5_story_text(s_obj, b_obj, fn, parent_s, since_s)
            b_obj["rendered_story"] = plain
            b_obj["rendered_story_marked"] = marked
            bindings.append(b_obj)

        # Suggestions: overlapping Events (+-1 day) and face-matched Ongoing Themes
        suggested_events = []
        suggested_themes = []
        dt_day = dt_u[:10] if len(dt_u) >= 10 else ""
        win_lo = None
        win_hi = None
        if dt_day:
            try:
                d_obj = datetime.strptime(dt_day, "%Y-%m-%d").date()
                win_lo = f"{(d_obj - timedelta(days=1)).isoformat()} 00:00:00"
                win_hi = f"{(d_obj + timedelta(days=1)).isoformat()} 23:59:59"
            except ValueError:
                pass

        people_lc = set(people_set.keys())
        for s in all_s:
            if s["story_id"] in bound_sids:
                continue
            if s["story_kind"] in ("event", "umbrella") and win_lo and win_hi:
                su = s["start_utc"]
                eu = s["end_utc"] or s["start_utc"]
                if su and eu and su <= win_hi and eu >= win_lo:
                    suggested_events.append(s)
            elif s["story_kind"] == "theme" or s["timeline_significance"] == "low":
                if people_lc:
                    slot_who = {
                        sl["slot_value"].lower()
                        for sl in (s.get("slots") or [])
                        if sl["slot_type"] == "who"
                    }
                    title_lc = s["title"].lower()
                    if (slot_who & people_lc) or any(p in title_lc for p in people_lc):
                        suggested_themes.append(s)
                else:
                    suggested_themes.append(s)

        return {
            "ok": True,
            "asset": {
                "asset_id": aid,
                "original_filename": fn,
                "date_created_utc": dt_u,
                "camera_model": cam,
                "owner_name": owner,
                "aesthetic_score": round(score, 4),
                "default_when_label": default_when,
                "detected_people": detected_people,
            },
            "bindings": bindings,
            "suggested_events": suggested_events[:8],
            "suggested_themes": suggested_themes[:8],
            "all_stories": all_s,
            "all_milestones": milestones,
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


class V5GisLookupRequest(BaseModel):
    asset_ids: list[str] = Field(default_factory=list)
    start_utc: str = ""
    end_utc: str = ""
    anchor_utc: str = ""
    cluster_radius_m: float = 500.0


@router.post("/v5/gis-lookup")
def post_v5_gis_lookup(req: V5GisLookupRequest):
    conn, err = _open_rw_conn()
    if not conn:
        return {"ok": False, "error": err}
    try:
        return lookup_v5_assets_gis(
            conn,
            asset_ids=req.asset_ids,
            start_utc=req.start_utc,
            end_utc=req.end_utc,
            anchor_utc=req.anchor_utc,
            cluster_radius_m=req.cluster_radius_m,
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        conn.close()


@router.get("/v5/gis-reverse-osm")
def get_v5_gis_reverse_osm(lat: float, lon: float):
    return reverse_geocode_osm_nominatim(lat, lon)
