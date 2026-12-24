"""Offline-first GIS lookup, Apple reverse-location decoding, and optional OSM Nominatim lookup for v5 Stories."""

from __future__ import annotations

import json
import math
import plistlib
import re
import sqlite3
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from backend.routers.media_modules.media_core import _haversine_meters
from backend.routers.media_modules.v5_date_overrides import load_bad_date_overrides_map
from backend.routers.media_modules.v5_story_queries import (
    _table_exists,
    normalize_utc_timestamp,
)

_OSM_REVERSE_CACHE: dict[tuple[float, float], dict] = {}
_OSM_CACHE_MAX = 256
_MAX_GIS_ASSETS = 2000
_MAX_GIS_CLUSTERS = 25


def is_valid_gps(lat: Any, lon: Any) -> bool:
    """Return True iff lat/lon are finite WGS84 coordinates excluding (0, 0) and Apple's (-180, -180) sentinel."""
    if lat is None or lon is None:
        return False
    try:
        f_lat = float(lat)
        f_lon = float(lon)
    except (TypeError, ValueError):
        return False
    if not (math.isfinite(f_lat) and math.isfinite(f_lon)):
        return False
    if not (-90.0 <= f_lat <= 90.0 and -180.0 <= f_lon <= 180.0):
        return False
    if f_lat == -180.0 and f_lon == -180.0:
        return False
    if f_lat == 0.0 and f_lon == 0.0:
        return False
    return True


def _clean_str(val: Any) -> str:
    if not isinstance(val, str):
        return ""
    s = re.sub(r"\s+", " ", val.replace("\xa0", " ")).strip()
    return "" if s == "$null" else s


def _append_unique(target: list[str], seen_lc: set[str], val: str, limit: int) -> None:
    s = _clean_str(val)
    if not s or len(target) >= limit:
        return
    lc = s.lower()
    if lc in seen_lc:
        return
    seen_lc.add(lc)
    target.append(s)


def decode_apple_reverse_location(blob: bytes | None) -> dict:
    """Decode Apple Photos `ZADDITIONALASSETATTRIBUTES.ZREVERSELOCATIONDATA` NSKeyedArchiver plist offline."""
    empty: dict[str, Any] = {
        "has_reverse_geo": False,
        "is_home": False,
        "address": "",
        "street": "",
        "sub_locality": "",
        "city": "",
        "county": "",
        "state": "",
        "postal_code": "",
        "country": "",
        "country_code": "",
        "pois": [],
        "place_suggestions": [],
    }
    if not blob:
        return empty
    try:
        plist_obj = plistlib.loads(blob)
    except Exception:
        return empty
    if not isinstance(plist_obj, dict):
        return empty

    objs = plist_obj.get("$objects")
    top = plist_obj.get("$top")
    if not isinstance(objs, list) or not isinstance(top, dict):
        return empty

    def _deref(v: Any, depth: int = 0) -> Any:
        if depth > 16:
            return None
        if isinstance(v, plistlib.UID):
            idx = v.data
            if 0 <= idx < len(objs):
                return _deref(objs[idx], depth + 1)
            return None
        if isinstance(v, dict):
            return {k: _deref(val, depth + 1) for k, val in v.items() if k != "$class"}
        if isinstance(v, list):
            return [_deref(x, depth + 1) for x in v]
        if isinstance(v, bytes):
            return None
        return v

    root = _deref(top.get("root"))
    if not isinstance(root, dict):
        return empty

    is_home = bool(root.get("isHome"))
    address = _clean_str(root.get("addressString"))
    pa = root.get("postalAddress") if isinstance(root.get("postalAddress"), dict) else {}
    street = _clean_str(pa.get("_street"))
    sub_locality = _clean_str(pa.get("_subLocality"))
    city = _clean_str(pa.get("_city"))
    county = _clean_str(pa.get("_subAdministrativeArea"))
    state = _clean_str(pa.get("_state"))
    postal_code = _clean_str(pa.get("_postalCode"))
    country = _clean_str(pa.get("_country"))
    country_code = _clean_str(pa.get("_ISOCountryCode") or root.get("countryCode")).upper()

    skip_lc: set[str] = {
        x.lower()
        for x in (state, country, country_code, postal_code, county)
        if x
    }

    pois: list[str] = []
    seen_pois_lc: set[str] = set()

    # Leading landmark/park segment of addressString (e.g. "One World Trade Center, 1 WTC, New York...")
    if address:
        first_seg = _clean_str(address.split(",")[0])
        if (
            first_seg
            and len(first_seg) > 2
            and first_seg.lower() not in skip_lc
            and first_seg.lower() not in {street.lower(), city.lower(), sub_locality.lower()}
            and not re.match(r"^\d", first_seg)
        ):
            _append_unique(pois, seen_pois_lc, first_seg, 6)

    # Extract meaningful POIs / localized natural features from mapItem place infos
    map_item = root.get("mapItem") if isinstance(root.get("mapItem"), dict) else {}
    info_lists: list[Any] = []
    for key in ("sortedPlaceInfos", "finalPlaceInfos"):
        bucket = map_item.get(key)
        if isinstance(bucket, dict) and isinstance(bucket.get("NS.objects"), list):
            info_lists.extend(bucket["NS.objects"])
        elif isinstance(bucket, list):
            info_lists.extend(bucket)

    for info in info_lists:
        if not isinstance(info, dict):
            continue
        name = _clean_str(info.get("name"))
        if not name or len(name) <= 2:
            continue
        name_lc = name.lower()
        if name_lc in skip_lc or name_lc in {city.lower(), street.lower(), sub_locality.lower()}:
            continue
        try:
            p_type = int(info.get("placeType")) if info.get("placeType") is not None else -1
        except (TypeError, ValueError):
            p_type = -1
        try:
            area = float(info.get("area") or 0.0)
        except (TypeError, ValueError):
            area = 0.0
        # Include specific POIs/features (types 10-16) or regional water/park features (< 12,000 km^2)
        if p_type in (10, 11, 12, 13, 14, 15, 16) or (p_type == 2 and 0.0 < area < 1.2e10):
            _append_unique(pois, seen_pois_lc, name, 6)

    # Build clean `+ Place` suggestions prioritizing landmarks/features, then city/state, street, city
    suggestions: list[str] = []
    seen_sugg_lc: set[str] = set()
    for poi in pois:
        _append_unique(suggestions, seen_sugg_lc, poi, 6)
    if sub_locality and sub_locality.lower() != city.lower():
        _append_unique(suggestions, seen_sugg_lc, sub_locality, 6)
    if city:
        if country_code in ("US", "CA") and state:
            _append_unique(suggestions, seen_sugg_lc, f"{city}, {state}", 6)
        elif country:
            _append_unique(suggestions, seen_sugg_lc, f"{city}, {country}", 6)
        elif state:
            _append_unique(suggestions, seen_sugg_lc, f"{city}, {state}", 6)
    if street:
        _append_unique(suggestions, seen_sugg_lc, street, 6)
    if city:
        _append_unique(suggestions, seen_sugg_lc, city, 6)

    has_any = bool(address or city or state or country or pois or street)
    return {
        "has_reverse_geo": has_any,
        "is_home": is_home,
        "address": address,
        "street": street,
        "sub_locality": sub_locality,
        "city": city,
        "county": county,
        "state": state,
        "postal_code": postal_code,
        "country": country,
        "country_code": country_code,
        "pois": pois,
        "place_suggestions": suggestions,
    }


def _build_map_links(lat: float, lon: float, label: str) -> dict[str, str]:
    q_label = urllib.parse.quote_plus(label or f"{lat:.5f}, {lon:.5f}")
    return {
        "apple_maps_url": f"https://maps.apple.com/?ll={lat:.6f},{lon:.6f}&q={q_label}",
        "google_maps_url": f"https://www.google.com/maps/search/?api=1&query={lat:.6f},{lon:.6f}",
        "osm_url": f"https://www.openstreetmap.org/?mlat={lat:.6f}&mlon={lon:.6f}#map=15/{lat:.6f}/{lon:.6f}",
    }


def lookup_v5_assets_gis(
    conn: sqlite3.Connection,
    asset_ids: list[str] | None = None,
    start_utc: str = "",
    end_utc: str = "",
    anchor_utc: str = "",
    cluster_radius_m: float = 500.0,
) -> dict:
    """Cluster GPS coordinates and decode offline Apple reverse-location data for selected assets or a UTC window."""
    if not _table_exists(conn, "assets"):
        return {
            "ok": True,
            "scope": "empty",
            "total_assets": 0,
            "with_gps_count": 0,
            "without_gps_count": 0,
            "clusters": [],
            "bounds": None,
            "place_suggestions": [],
        }

    has_zasset = _table_exists(conn, "ZASSET")
    has_aaa = _table_exists(conn, "ZADDITIONALASSETATTRIBUTES") and has_zasset
    lat_expr = "za.ZLATITUDE" if has_zasset else "NULL"
    lon_expr = "za.ZLONGITUDE" if has_zasset else "NULL"
    rev_expr = "aaa.ZREVERSELOCATIONDATA" if has_aaa else "NULL"
    z_join = "LEFT JOIN ZASSET za ON za.ZUUID = a.asset_id" if has_zasset else ""
    aaa_join = (
        "LEFT JOIN ZADDITIONALASSETATTRIBUTES aaa ON aaa.Z_PK = za.ZADDITIONALATTRIBUTES"
        if has_aaa
        else ""
    )

    try:
        asset_cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(assets)").fetchall()}
    except sqlite3.OperationalError:
        asset_cols = set()
    rem_clause = "AND COALESCE(a.removed_from_source, 0) = 0" if "removed_from_source" in asset_cols else ""

    clean_ids = list(dict.fromkeys(str(a).strip() for a in (asset_ids or []) if str(a).strip()))
    rows: list[tuple] = []
    scope = "range"

    if clean_ids:
        scope = "selection"
        capped_ids = clean_ids[:_MAX_GIS_ASSETS]
        for i in range(0, len(capped_ids), 400):
            chunk = capped_ids[i : i + 400]
            ph = ",".join("?" for _ in chunk)
            rows.extend(
                conn.execute(
                    f"""
                    SELECT a.asset_id, COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, ''),
                           {lat_expr}, {lon_expr}, {rev_expr}
                    FROM assets a
                    {z_join}
                    {aaa_join}
                    WHERE a.asset_id IN ({ph})
                      {rem_clause}
                    """,
                    chunk,
                ).fetchall()
            )
    else:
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
                "scope": "empty",
                "total_assets": 0,
                "with_gps_count": 0,
                "without_gps_count": 0,
                "clusters": [],
                "bounds": None,
                "place_suggestions": [],
            }

        bad_date_ids = set(load_bad_date_overrides_map(conn).keys())
        raw_rows = conn.execute(
            f"""
            SELECT a.asset_id, COALESCE(a.original_filename, ''), COALESCE(a.date_created_utc, ''),
                   {lat_expr}, {lon_expr}, {rev_expr}
            FROM assets a
            {z_join}
            {aaa_join}
            WHERE a.date_created_utc BETWEEN ? AND ?
              {rem_clause}
            ORDER BY a.date_created_utc ASC
            LIMIT ?
            """,
            (eff_start, eff_end, _MAX_GIS_ASSETS),
        ).fetchall()
        rows = [r for r in raw_rows if str(r[0]) not in bad_date_ids]

    radius_m = max(50.0, min(50000.0, float(cluster_radius_m or 500.0)))
    raw_clusters: list[dict[str, Any]] = []
    with_gps = 0
    without_gps = 0

    for aid, fn, dt_u, lat_v, lon_v, rev_blob in rows:
        if not is_valid_gps(lat_v, lon_v):
            without_gps += 1
            continue
        with_gps += 1
        f_lat = float(lat_v)
        f_lon = float(lon_v)
        aid_s = str(aid)
        fn_s = str(fn or aid_s[:8])
        dt_s = str(dt_u or "")[:19]

        matched: dict[str, Any] | None = None
        for cl in raw_clusters:
            if _haversine_meters(cl["lat"], cl["lon"], f_lat, f_lon) <= radius_m:
                matched = cl
                break

        if matched is None:
            raw_clusters.append(
                {
                    "lat_sum": f_lat,
                    "lon_sum": f_lon,
                    "lat": f_lat,
                    "lon": f_lon,
                    "min_lat": f_lat,
                    "max_lat": f_lat,
                    "min_lon": f_lon,
                    "max_lon": f_lon,
                    "asset_count": 1,
                    "sample_asset_ids": [aid_s],
                    "sample_filenames": [fn_s],
                    "date_min": dt_s,
                    "date_max": dt_s,
                    "rev_blob": rev_blob if rev_blob else None,
                }
            )
        else:
            cnt = matched["asset_count"] + 1
            matched["asset_count"] = cnt
            matched["lat_sum"] += f_lat
            matched["lon_sum"] += f_lon
            matched["lat"] = matched["lat_sum"] / cnt
            matched["lon"] = matched["lon_sum"] / cnt
            matched["min_lat"] = min(matched["min_lat"], f_lat)
            matched["max_lat"] = max(matched["max_lat"], f_lat)
            matched["min_lon"] = min(matched["min_lon"], f_lon)
            matched["max_lon"] = max(matched["max_lon"], f_lon)
            if len(matched["sample_asset_ids"]) < 8:
                matched["sample_asset_ids"].append(aid_s)
            if len(matched["sample_filenames"]) < 4:
                matched["sample_filenames"].append(fn_s)
            if dt_s:
                if not matched["date_min"] or dt_s < matched["date_min"]:
                    matched["date_min"] = dt_s
                if not matched["date_max"] or dt_s > matched["date_max"]:
                    matched["date_max"] = dt_s
            if not matched["rev_blob"] and rev_blob:
                matched["rev_blob"] = rev_blob

    rev_cache: dict[tuple[int, int], dict] = {}
    out_clusters: list[dict[str, Any]] = []
    agg_suggestions: list[str] = []
    seen_agg_lc: set[str] = set()

    min_lat_all = 90.0
    max_lat_all = -90.0
    min_lon_all = 180.0
    max_lon_all = -180.0

    for cl in sorted(raw_clusters, key=lambda c: (-c["asset_count"], c["date_min"] or "9999"))[:_MAX_GIS_CLUSTERS]:
        lat = round(float(cl["lat"]), 6)
        lon = round(float(cl["lon"]), 6)
        min_lat_all = min(min_lat_all, float(cl["min_lat"]))
        max_lat_all = max(max_lat_all, float(cl["max_lat"]))
        min_lon_all = min(min_lon_all, float(cl["min_lon"]))
        max_lon_all = max(max_lon_all, float(cl["max_lon"]))

        blob = cl["rev_blob"]
        if blob:
            ck = (len(blob), hash(blob))
            decoded = rev_cache.get(ck)
            if decoded is None:
                decoded = decode_apple_reverse_location(blob)
                rev_cache[ck] = decoded
        else:
            decoded = decode_apple_reverse_location(None)

        city_state = ""
        if decoded["city"]:
            if decoded["country_code"] in ("US", "CA") and decoded["state"]:
                city_state = f"{decoded['city']}, {decoded['state']}"
            elif decoded["country"]:
                city_state = f"{decoded['city']}, {decoded['country']}"
            else:
                city_state = decoded["city"]

        pois = decoded["pois"]
        if pois and city_state and pois[0].lower() != city_state.lower() and pois[0].lower() != decoded["city"].lower():
            primary_label = f"{pois[0]} · {city_state}"
        elif pois:
            primary_label = pois[0]
        elif city_state:
            primary_label = city_state
        elif decoded["address"]:
            primary_label = decoded["address"]
        else:
            primary_label = f"{lat:.5f}, {lon:.5f}"

        for s in decoded["place_suggestions"]:
            _append_unique(agg_suggestions, seen_agg_lc, s, 10)

        links = _build_map_links(lat, lon, primary_label)
        out_clusters.append(
            {
                "lat": lat,
                "lon": lon,
                "asset_count": int(cl["asset_count"]),
                "sample_asset_ids": cl["sample_asset_ids"],
                "sample_filenames": cl["sample_filenames"],
                "date_min": cl["date_min"],
                "date_max": cl["date_max"],
                "primary_label": primary_label,
                "address": decoded["address"],
                "city": decoded["city"],
                "state": decoded["state"],
                "country": decoded["country"],
                "country_code": decoded["country_code"],
                "is_home": bool(decoded["is_home"]),
                "has_reverse_geo": bool(decoded["has_reverse_geo"]),
                "place_suggestions": decoded["place_suggestions"],
                **links,
            }
        )

    bounds = (
        {
            "min_lat": round(min_lat_all, 6),
            "max_lat": round(max_lat_all, 6),
            "min_lon": round(min_lon_all, 6),
            "max_lon": round(max_lon_all, 6),
        }
        if out_clusters
        else None
    )

    return {
        "ok": True,
        "scope": scope,
        "total_assets": len(rows),
        "with_gps_count": with_gps,
        "without_gps_count": without_gps,
        "clusters": out_clusters,
        "bounds": bounds,
        "place_suggestions": agg_suggestions,
    }


def reverse_geocode_osm_nominatim(lat: float, lon: float) -> dict:
    """Optional on-demand OpenStreetMap Nominatim reverse lookup with in-memory cache."""
    if not is_valid_gps(lat, lon):
        return {"ok": False, "error": "Invalid GPS coordinates"}

    f_lat = float(lat)
    f_lon = float(lon)
    cache_key = (round(f_lat, 4), round(f_lon, 4))
    cached = _OSM_REVERSE_CACHE.get(cache_key)
    if cached is not None:
        return {**cached, "cached": True}

    url = (
        f"https://nominatim.openstreetmap.org/reverse"
        f"?format=jsonv2&lat={f_lat:.6f}&lon={f_lon:.6f}&zoom=16&addressdetails=1"
    )
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "DataOrchestrator-MediaOrganizer/1.0",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=6) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as exc:
        return {"ok": False, "error": f"OSM lookup unavailable: {exc.reason}"}
    except Exception as exc:
        return {"ok": False, "error": f"OSM lookup failed: {exc}"}

    display_name = _clean_str(payload.get("display_name"))
    addr = payload.get("address") if isinstance(payload.get("address"), dict) else {}
    poi = _clean_str(payload.get("name"))
    city = _clean_str(
        addr.get("city")
        or addr.get("town")
        or addr.get("village")
        or addr.get("hamlet")
        or addr.get("municipality")
    )
    state = _clean_str(addr.get("state"))
    country = _clean_str(addr.get("country"))
    cc = _clean_str(addr.get("country_code")).upper()
    road = _clean_str(addr.get("road"))

    suggestions: list[str] = []
    seen_lc: set[str] = set()
    if poi:
        _append_unique(suggestions, seen_lc, poi, 6)
    for k in ("tourism", "leisure", "natural", "water", "amenity", "historic", "neighbourhood", "suburb"):
        val = _clean_str(addr.get(k))
        if val:
            _append_unique(suggestions, seen_lc, val, 6)
    if city:
        if cc in ("US", "CA") and state:
            _append_unique(suggestions, seen_lc, f"{city}, {state}", 6)
        elif country:
            _append_unique(suggestions, seen_lc, f"{city}, {country}", 6)
        _append_unique(suggestions, seen_lc, city, 6)
    if road:
        _append_unique(suggestions, seen_lc, road, 6)

    result = {
        "ok": True,
        "lat": round(f_lat, 6),
        "lon": round(f_lon, 6),
        "display_name": display_name,
        "place_suggestions": suggestions,
        "cached": False,
    }
    if len(_OSM_REVERSE_CACHE) >= _OSM_CACHE_MAX:
        oldest_key = next(iter(_OSM_REVERSE_CACHE))
        _OSM_REVERSE_CACHE.pop(oldest_key, None)
    _OSM_REVERSE_CACHE[cache_key] = result
    return result
