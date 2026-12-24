"""v5 Bad-Date Quarantine overrides, timestamp spike detection, and range thumbnail preview.

Cycle-free: imports only core helpers from `v5_story_queries`.
"""

from __future__ import annotations

import sqlite3
from typing import Optional

from backend.routers.media_modules.v5_story_queries import (
    _load_device_owner_lookup,
    _media_type_for_filename,
    _now_utc_str,
    _resolve_owner_for_asset,
    _table_exists,
    ensure_v5_story_tables,
    normalize_utc_timestamp,
)

VALID_DATE_OVERRIDE_STATUSES = ("incorrect_unknown", "approximate", "corrected")


def load_bad_date_overrides_map(conn: sqlite3.Connection) -> dict[str, dict]:
    """Return `{asset_id: override_info}` for assets marked `date_status = 'incorrect_unknown'`."""
    if not _table_exists(conn, "v5_asset_date_overrides"):
        return {}
    out: dict[str, dict] = {}
    try:
        for aid, status, corr_utc, corr_prec, reason, marked_at in conn.execute(
            """
            SELECT asset_id, date_status, corrected_utc, corrected_precision, reason, marked_at_utc
            FROM v5_asset_date_overrides
            WHERE date_status = 'incorrect_unknown'
            """
        ).fetchall():
            if not aid:
                continue
            out[str(aid)] = {
                "date_status": str(status or "incorrect_unknown"),
                "corrected_utc": corr_utc,
                "corrected_precision": str(corr_prec or "unknown"),
                "reason": str(reason or ""),
                "marked_at_utc": str(marked_at or ""),
            }
    except sqlite3.OperationalError:
        return {}
    return out


def mark_assets_date_override(
    conn: sqlite3.Connection,
    asset_ids: list[str],
    date_status: str = "incorrect_unknown",
    reason: str = "",
    corrected_utc: Optional[str] = None,
    corrected_precision: str = "unknown",
) -> dict:
    """Upsert `v5_asset_date_overrides` rows without modifying `assets.date_created_utc`."""
    status = (date_status or "incorrect_unknown").strip().lower()
    if status not in VALID_DATE_OVERRIDE_STATUSES:
        return {"ok": False, "error": f"Invalid date_status: {status}"}
    clean_ids = list(dict.fromkeys(str(a).strip() for a in (asset_ids or []) if str(a).strip()))
    if not clean_ids:
        return {"ok": True, "updated_count": 0, "date_status": status}

    ensure_v5_story_tables(conn)
    norm_corr = normalize_utc_timestamp(corrected_utc, end_of_day=False) if corrected_utc else None
    prec = (corrected_precision or "unknown").strip().lower()
    reason_s = (reason or "").strip()
    now_s = _now_utc_str()
    conn.executemany(
        """
        INSERT INTO v5_asset_date_overrides (
            asset_id, date_status, corrected_utc, corrected_precision,
            reason, marked_at_utc, updated_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id) DO UPDATE SET
            date_status = excluded.date_status,
            corrected_utc = excluded.corrected_utc,
            corrected_precision = excluded.corrected_precision,
            reason = excluded.reason,
            updated_at_utc = excluded.updated_at_utc
        """,
        [(aid, status, norm_corr, prec, reason_s, now_s, now_s) for aid in clean_ids],
    )
    return {"ok": True, "updated_count": len(clean_ids), "date_status": status}


def clear_assets_date_override(conn: sqlite3.Connection, asset_ids: list[str]) -> dict:
    """Remove date overrides for the given asset IDs."""
    clean_ids = list(dict.fromkeys(str(a).strip() for a in (asset_ids or []) if str(a).strip()))
    if not clean_ids or not _table_exists(conn, "v5_asset_date_overrides"):
        return {"ok": True, "cleared_count": 0}
    cleared = 0
    for i in range(0, len(clean_ids), 400):
        chunk = clean_ids[i : i + 400]
        ph = ",".join("?" for _ in chunk)
        cur = conn.execute(f"DELETE FROM v5_asset_date_overrides WHERE asset_id IN ({ph})", chunk)
        cleared += int(cur.rowcount or 0)
    return {"ok": True, "cleared_count": cleared}


def detect_timestamp_spikes_in_range(
    conn: sqlite3.Connection,
    start_utc: str,
    end_utc: str,
    min_count: int = 15,
) -> list[dict]:
    """Detect exact `YYYY-MM-DD HH:MM:SS` timestamps with >= `min_count` active non-quarantined assets."""
    if not start_utc or not end_utc or not _table_exists(conn, "assets"):
        return []
    has_ado = _table_exists(conn, "v5_asset_date_overrides")
    ado_join = "LEFT JOIN v5_asset_date_overrides ado ON ado.asset_id = a.asset_id" if has_ado else ""
    ado_filter = "AND COALESCE(ado.date_status, '') != 'incorrect_unknown'" if has_ado else ""
    safe_min = max(2, int(min_count or 15))

    try:
        spike_rows = conn.execute(
            f"""
            SELECT SUBSTR(a.date_created_utc, 1, 19) AS sec_utc,
                   COUNT(*) AS cnt,
                   COUNT(DISTINCT COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, 'Unknown')) AS cam_cnt
            FROM assets a
            {ado_join}
            WHERE a.date_created_utc BETWEEN ? AND ?
              AND COALESCE(a.removed_from_source, 0) = 0
              {ado_filter}
              AND LENGTH(TRIM(COALESCE(a.date_created_utc, ''))) >= 19
            GROUP BY sec_utc
            HAVING cnt >= ?
            ORDER BY cnt DESC, sec_utc ASC
            LIMIT 10
            """,
            (start_utc, end_utc, safe_min),
        ).fetchall()
    except sqlite3.OperationalError:
        return []

    spikes: list[dict] = []
    for sec_utc, cnt, cam_cnt in spike_rows:
        sec_s = str(sec_utc or "")
        if not sec_s:
            continue
        member_rows = conn.execute(
            f"""
            SELECT a.asset_id, COALESCE(a.original_filename, '')
            FROM assets a
            {ado_join}
            WHERE SUBSTR(a.date_created_utc, 1, 19) = ?
              AND COALESCE(a.removed_from_source, 0) = 0
              {ado_filter}
            ORDER BY a.original_filename ASC
            """,
            (sec_s,),
        ).fetchall()
        asset_ids = [str(r[0]) for r in member_rows if r[0]]
        sample_fns = [str(r[1]) for r in member_rows[:4] if r[1]]
        spikes.append(
            {
                "minute_utc": sec_s,
                "asset_count": int(cnt or len(asset_ids)),
                "camera_count": int(cam_cnt or 0),
                "sample_filenames": sample_fns,
                "asset_ids": asset_ids,
            }
        )
    return spikes


def load_v5_range_preview_assets(
    conn: sqlite3.Connection,
    start_utc: str = "",
    end_utc: str = "",
    anchor_utc: str = "",
    limit: int = 120,
    offset: int = 0,
) -> dict:
    """Return lightweight chronological asset thumbnails inside a raw UTC range (no deduplication)."""
    s_norm = normalize_utc_timestamp(start_utc, end_of_day=False)
    e_norm = normalize_utc_timestamp(end_utc, end_of_day=True)
    a_norm = normalize_utc_timestamp(anchor_utc, end_of_day=False)

    if s_norm and e_norm:
        eff_start, eff_end = (s_norm, e_norm) if s_norm <= e_norm else (e_norm, s_norm)
    elif s_norm:
        eff_start = s_norm
        eff_end = normalize_utc_timestamp(s_norm[:10], end_of_day=True) or s_norm
    elif e_norm:
        eff_start = normalize_utc_timestamp(e_norm[:10], end_of_day=False) or e_norm
        eff_end = e_norm
    elif a_norm:
        eff_start = normalize_utc_timestamp(a_norm[:10], end_of_day=False) or a_norm
        eff_end = normalize_utc_timestamp(a_norm[:10], end_of_day=True) or a_norm
    else:
        return {
            "ok": True,
            "start_utc": None,
            "end_utc": None,
            "total": 0,
            "shown": 0,
            "truncated": False,
            "assets": [],
        }

    if not _table_exists(conn, "assets"):
        return {
            "ok": True,
            "start_utc": eff_start,
            "end_utc": eff_end,
            "total": 0,
            "shown": 0,
            "truncated": False,
            "assets": [],
        }

    try:
        asset_cols = {r[1] for r in conn.execute("PRAGMA table_info(assets)").fetchall()}
    except sqlite3.OperationalError:
        asset_cols = set()

    if "score_normalized" in asset_cols:
        score_expr = "COALESCE(score_normalized, 0.0)"
    elif "aesthetic_score" in asset_cols:
        score_expr = "COALESCE(aesthetic_score, 0.0)"
    else:
        score_expr = "0.0"

    raw_limit = int(limit) if limit is not None else 120
    safe_limit = 5000 if raw_limit <= 0 else max(1, min(5000, raw_limit))
    safe_offset = max(0, int(offset or 0))
    has_ado = _table_exists(conn, "v5_asset_date_overrides")
    ado_join = "LEFT JOIN v5_asset_date_overrides ado ON ado.asset_id = a.asset_id" if has_ado else ""
    ado_filter = "AND COALESCE(ado.date_status, '') != 'incorrect_unknown'" if has_ado else ""

    bad_date_in_range_count = 0
    if has_ado:
        bd_row = conn.execute(
            """
            SELECT COUNT(*)
            FROM assets a
            JOIN v5_asset_date_overrides ado ON ado.asset_id = a.asset_id
            WHERE a.date_created_utc BETWEEN ? AND ?
              AND COALESCE(a.removed_from_source, 0) = 0
              AND ado.date_status = 'incorrect_unknown'
            """,
            (eff_start, eff_end),
        ).fetchone()
        bad_date_in_range_count = int(bd_row[0] if bd_row and bd_row[0] is not None else 0)

    total_row = conn.execute(
        f"""
        SELECT COUNT(*)
        FROM assets a
        {ado_join}
        WHERE a.date_created_utc BETWEEN ? AND ?
          AND COALESCE(a.removed_from_source, 0) = 0
          {ado_filter}
        """,
        (eff_start, eff_end),
    ).fetchone()
    total = int(total_row[0] if total_row and total_row[0] is not None else 0)

    owner_lookup = _load_device_owner_lookup(conn)
    assets_out: list[dict] = []
    day_counts: list[dict] = []
    if total > 0:
        day_rows = conn.execute(
            f"""
            SELECT SUBSTR(a.date_created_utc, 1, 10) AS day_str, COUNT(*) AS cnt
            FROM assets a
            {ado_join}
            WHERE a.date_created_utc BETWEEN ? AND ?
              AND COALESCE(a.removed_from_source, 0) = 0
              {ado_filter}
            GROUP BY day_str
            ORDER BY day_str ASC
            """,
            (eff_start, eff_end),
        ).fetchall()
        running_off = 0
        for d_str, d_cnt in day_rows:
            cnt_i = int(d_cnt or 0)
            day_counts.append({"day": str(d_str or ""), "count": cnt_i, "first_offset": running_off})
            running_off += cnt_i

        has_zasset = _table_exists(conn, "ZASSET")
        z_join = "LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id" if has_zasset else ""
        lat_col = "za.ZLATITUDE" if has_zasset else "NULL"
        lon_col = "za.ZLONGITUDE" if has_zasset else "NULL"
        rows = conn.execute(
            f"""
            SELECT a.asset_id, COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, ''),
                   COALESCE(NULLIF(TRIM(a.resolved_camera_model), ''), a.carrier_device, ''),
                   {score_expr.replace('score_normalized', 'a.score_normalized').replace('aesthetic_score', 'a.aesthetic_score')},
                   {lat_col}, {lon_col}
            FROM assets a
            {ado_join}
            {z_join}
            WHERE a.date_created_utc BETWEEN ? AND ?
              AND COALESCE(a.removed_from_source, 0) = 0
              {ado_filter}
            ORDER BY a.date_created_utc ASC, a.asset_id ASC
            LIMIT ? OFFSET ?
            """,
            (eff_start, eff_end, safe_limit, safe_offset),
        ).fetchall()
        from backend.routers.media_modules.v5_gis import is_valid_gps

        for aid, fn, dt_u, cam, score, lat_v, lon_v in rows:
            fn_s = str(fn or "")
            dt_s = str(dt_u or "")[:19]
            cam_s = str(cam or "Unknown").strip() or "Unknown"
            assets_out.append(
                {
                    "asset_id": str(aid),
                    "original_filename": fn_s,
                    "date_created_utc": dt_s,
                    "camera_model": cam_s,
                    "owner_name": _resolve_owner_for_asset(owner_lookup, cam_s, dt_s),
                    "score_normalized": round(float(score or 0.0), 4),
                    "media_type": _media_type_for_filename(fn_s),
                    "has_gps": bool(is_valid_gps(lat_v, lon_v)),
                }
            )

    timestamp_spikes = detect_timestamp_spikes_in_range(conn, eff_start, eff_end, min_count=15)

    return {
        "ok": True,
        "start_utc": eff_start,
        "end_utc": eff_end,
        "total": total,
        "shown": len(assets_out),
        "offset": safe_offset,
        "limit": safe_limit,
        "has_more": (safe_offset + len(assets_out)) < total,
        "truncated": len(assets_out) < total,
        "bad_date_in_range_count": bad_date_in_range_count,
        "timestamp_spikes": timestamp_spikes,
        "day_counts": day_counts,
        "assets": assets_out,
    }
