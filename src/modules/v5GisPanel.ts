import type { V5GisLookupResponse } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';

export interface V5GisPanelCallbacks {
  panelElementId?: string;
  onAddPlace: (place: string) => void;
  setStatus: (msg: string, tone?: 'muted' | 'ok' | 'err') => void;
}

export interface V5GisLookupPayload {
  asset_ids?: string[];
  start_utc?: string;
  end_utc?: string;
  anchor_utc?: string;
}

const DEFAULT_PANEL_ID = 'v5-editor-gis-panel';
const GIS_ZOOM_STEPS = [0.003, 0.012, 0.045, 0.16];

let gisLookupAbort: AbortController | null = null;
let gisLastResult: V5GisLookupResponse | null = null;
let gisActiveClusterIdx = 0;
let gisMapZoomDelta = 0.012;
const gisExtraOsmSuggestions = new Map<string, { display_name: string; suggestions: string[] }>();

export function resetV5GisPanelState(): void {
  gisLookupAbort?.abort();
  gisLookupAbort = null;
  gisLastResult = null;
  gisActiveClusterIdx = 0;
  gisMapZoomDelta = 0.012;
  gisExtraOsmSuggestions.clear();
}

export function hasActiveV5GisResult(): boolean {
  return gisLastResult !== null;
}

export function renderV5GisPanel(callbacks: V5GisPanelCallbacks): void {
  const panelId = callbacks.panelElementId || DEFAULT_PANEL_ID;
  const panel = document.getElementById(panelId);
  if (!panel) return;
  const res = gisLastResult;
  if (!res) {
    panel.style.display = 'none';
    panel.innerHTML = '';
    return;
  }

  panel.style.display = 'block';
  if (!res.ok) {
    panel.innerHTML = `
      <div style="padding: 0.5rem 0.65rem; border-radius: 6px; background: rgba(127, 29, 29, 0.25); border: 1px solid rgba(248, 113, 113, 0.35); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem;">
        <span class="font-mono" style="font-size: 0.68rem; color: #fca5a5;">❌ GIS lookup failed: ${escapeHtml(res.error || 'Unknown error')}</span>
        <button type="button" class="btn btn-xs btn-outline" id="v5-gis-close-btn">✕ Close</button>
      </div>
    `;
    document.getElementById('v5-gis-close-btn')?.addEventListener('click', () => {
      gisLastResult = null;
      renderV5GisPanel(callbacks);
    });
    return;
  }

  const scopeLabel =
    res.scope === 'selection'
      ? `Selected (${res.total_assets})`
      : res.scope === 'range'
        ? `Range (${res.total_assets})`
        : 'Empty';

  if (!res.clusters.length) {
    panel.innerHTML = `
      <div style="padding: 0.55rem 0.7rem; border-radius: 6px; background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(56, 189, 248, 0.3); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.69rem;">📍 GIS Location Lookup · <strong style="color: #cbd5e1;">0 / ${res.total_assets}</strong> assets have GPS coordinates in ${escapeHtml(scopeLabel)}.</span>
        <button type="button" class="btn btn-xs btn-outline" id="v5-gis-close-btn">✕ Close</button>
      </div>
    `;
    document.getElementById('v5-gis-close-btn')?.addEventListener('click', () => {
      gisLastResult = null;
      renderV5GisPanel(callbacks);
    });
    return;
  }

  if (gisActiveClusterIdx < 0 || gisActiveClusterIdx >= res.clusters.length) {
    gisActiveClusterIdx = 0;
  }
  const activeCl = res.clusters[gisActiveClusterIdx];
  const dLat = Math.max(0.0015, Math.min(2.0, gisMapZoomDelta));
  const cosLat = Math.max(0.25, Math.cos((activeCl.lat * Math.PI) / 180));
  const dLon = dLat / cosLat;
  const minLat = Math.max(-85, activeCl.lat - dLat).toFixed(6);
  const maxLat = Math.min(85, activeCl.lat + dLat).toFixed(6);
  const minLon = Math.max(-180, activeCl.lon - dLon).toFixed(6);
  const maxLon = Math.min(180, activeCl.lon + dLon).toFixed(6);
  const embedUrl = `https://www.openstreetmap.org/export/embed.html?bbox=${minLon},${minLat},${maxLon},${maxLat}&layer=mapnik&marker=${activeCl.lat.toFixed(6)},${activeCl.lon.toFixed(6)}`;

  const clustersHtml = res.clusters
    .map((cl, idx) => {
      const isAct = idx === gisActiveClusterIdx;
      const osmKey = `${cl.lat.toFixed(4)},${cl.lon.toFixed(4)}`;
      const osmExtra = gisExtraOsmSuggestions.get(osmKey);
      const mergedSuggestions = Array.from(
        new Set([...(cl.place_suggestions || []), ...(osmExtra?.suggestions || [])])
      );
      const dateStr = cl.date_min
        ? cl.date_max && cl.date_max.slice(0, 10) !== cl.date_min.slice(0, 10)
          ? `${cl.date_min.slice(0, 10)}..${cl.date_max.slice(0, 10)}`
          : cl.date_min.slice(0, 16)
        : '';
      const chipsHtml = mergedSuggestions.length
        ? `<div style="display: flex; gap: 0.25rem; flex-wrap: wrap; margin-top: 0.28rem;">
            ${mergedSuggestions
              .map(
                sg =>
                  `<button type="button" class="btn btn-xs btn-outline v5-gis-add-place" data-place="${escapeHtml(sg)}" style="font-size: 0.59rem; padding: 0.08rem 0.34rem; border-color: rgba(52, 211, 153, 0.45); color: #a7f3d0;" title="Append '${escapeHtml(sg)}' to Place field">+ ${escapeHtml(sg)}</button>`
              )
              .join('')}
          </div>`
        : '';
      const osmAddrLine = osmExtra?.display_name
        ? `<div class="font-mono" style="font-size: 0.6rem; color: #7dd3fc; margin-top: 0.18rem; line-height: 1.3;">🌐 ${escapeHtml(osmExtra.display_name)}</div>`
        : '';

      return `
        <div class="v5-gis-cluster-card" data-cidx="${idx}" style="padding: 0.45rem 0.55rem; border-radius: 6px; cursor: pointer; background: ${isAct ? 'rgba(56, 189, 248, 0.14)' : 'rgba(15, 23, 42, 0.68)'}; border: 1px solid ${isAct ? 'rgba(56, 189, 248, 0.72)' : 'rgba(148, 163, 184, 0.22)'}; display: flex; flex-direction: column; gap: 0.14rem;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; flex-wrap: wrap;">
            <strong style="font-size: 0.72rem; color: ${isAct ? '#f0f9ff' : '#e2e8f0'};">${isAct ? '📌 ' : '📍 '}${escapeHtml(cl.primary_label)}</strong>
            <div style="display: inline-flex; align-items: center; gap: 0.22rem;">
              ${cl.is_home ? '<span class="badge badge-xs badge-amber font-mono" style="font-size: 0.56rem;">🏠 Home</span>' : ''}
              <span class="badge badge-xs badge-purple font-mono" style="font-size: 0.57rem;">${cl.asset_count} asset${cl.asset_count === 1 ? '' : 's'}</span>
            </div>
          </div>
          <div class="font-mono text-muted" style="font-size: 0.6rem;">
            ${cl.lat.toFixed(5)}, ${cl.lon.toFixed(5)}${dateStr ? ` · ${escapeHtml(dateStr)}` : ''}
          </div>
          ${cl.address ? `<div class="text-muted" style="font-size: 0.62rem; line-height: 1.3;">${escapeHtml(cl.address)}</div>` : ''}
          ${osmAddrLine}
          ${chipsHtml}
          <div style="display: flex; align-items: center; gap: 0.28rem; flex-wrap: wrap; margin-top: 0.24rem;">
            <button type="button" class="btn btn-xs btn-outline v5-gis-osm-btn" data-cidx="${idx}" style="font-size: 0.58rem; padding: 0.08rem 0.34rem; border-color: rgba(56, 189, 248, 0.4); color: #bae6fd;" title="Optional online reverse geocode via OpenStreetMap Nominatim">🌐 OSM Lookup</button>
            <a href="${escapeHtml(cl.apple_maps_url)}" target="_blank" rel="noopener" class="btn btn-xs btn-outline v5-gis-ext-link" style="font-size: 0.58rem; padding: 0.08rem 0.34rem; text-decoration: none;">🗺️ Apple Maps ↗</a>
            <a href="${escapeHtml(cl.google_maps_url)}" target="_blank" rel="noopener" class="btn btn-xs btn-outline v5-gis-ext-link" style="font-size: 0.58rem; padding: 0.08rem 0.34rem; text-decoration: none;">🗺️ Google Maps ↗</a>
          </div>
        </div>
      `;
    })
    .join('');

  panel.innerHTML = `
    <div style="padding: 0.55rem 0.68rem; border-radius: 6px; background: rgba(2, 6, 23, 0.58); border: 1px solid rgba(56, 189, 248, 0.38); display: flex; flex-direction: column; gap: 0.45rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.38rem; flex-wrap: wrap;">
          <span class="font-mono" style="font-size: 0.7rem; font-weight: 600; color: #bae6fd;">📍 GIS Location Lookup</span>
          <span class="badge badge-xs badge-cyan font-mono" style="font-size: 0.59rem;">${res.with_gps_count} / ${res.total_assets} GPS</span>
          <span class="badge badge-xs badge-outline font-mono" style="font-size: 0.58rem;">${escapeHtml(scopeLabel)} · ${res.clusters.length} stop${res.clusters.length === 1 ? '' : 's'}</span>
        </div>
        <button type="button" class="btn btn-xs btn-outline" id="v5-gis-close-btn" style="font-size: 0.6rem;">✕ Close</button>
      </div>
      <div style="display: grid; grid-template-columns: minmax(220px, 1.15fr) minmax(240px, 1fr); gap: 0.55rem; align-items: stretch;">
        <div style="display: flex; flex-direction: column; gap: 0.38rem; max-height: 240px; overflow-y: auto; padding-right: 2px;">
          ${clustersHtml}
        </div>
        <div style="display: flex; flex-direction: column; border-radius: 6px; overflow: hidden; border: 1px solid rgba(148, 163, 184, 0.25); background: rgba(15, 23, 42, 0.85); min-height: 215px;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.3rem; padding: 0.24rem 0.45rem; background: rgba(2, 6, 23, 0.72); border-bottom: 1px solid rgba(148, 163, 184, 0.2);">
            <span class="font-mono" style="font-size: 0.6rem; color: #e2e8f0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(activeCl.primary_label)}</span>
            <div style="display: inline-flex; align-items: center; gap: 0.2rem; flex-shrink: 0;">
              <button type="button" class="btn btn-xs btn-outline" id="v5-gis-zoom-in" style="font-size: 0.58rem; padding: 0.04rem 0.28rem;" title="Zoom in">+</button>
              <button type="button" class="btn btn-xs btn-outline" id="v5-gis-zoom-out" style="font-size: 0.58rem; padding: 0.04rem 0.28rem;" title="Zoom out">−</button>
              <a href="${escapeHtml(activeCl.osm_url)}" target="_blank" rel="noopener" class="btn btn-xs btn-outline" style="font-size: 0.58rem; padding: 0.04rem 0.28rem; text-decoration: none;">OSM ↗</a>
            </div>
          </div>
          <iframe
            src="${escapeHtml(embedUrl)}"
            loading="lazy"
            referrerpolicy="no-referrer"
            title="GIS Minimap Preview for ${escapeHtml(activeCl.primary_label)}"
            style="width: 100%; flex: 1; min-height: 190px; border: 0; display: block; background: #0f172a;"
          ></iframe>
        </div>
      </div>
    </div>
  `;

  document.getElementById('v5-gis-close-btn')?.addEventListener('click', () => {
    gisLastResult = null;
    renderV5GisPanel(callbacks);
  });

  document.getElementById('v5-gis-zoom-in')?.addEventListener('click', () => {
    const curIdx = GIS_ZOOM_STEPS.indexOf(gisMapZoomDelta);
    const nextIdx = curIdx > 0 ? curIdx - 1 : 0;
    gisMapZoomDelta = GIS_ZOOM_STEPS[nextIdx];
    renderV5GisPanel(callbacks);
  });

  document.getElementById('v5-gis-zoom-out')?.addEventListener('click', () => {
    const curIdx = GIS_ZOOM_STEPS.indexOf(gisMapZoomDelta);
    const nextIdx = curIdx >= 0 && curIdx < GIS_ZOOM_STEPS.length - 1 ? curIdx + 1 : GIS_ZOOM_STEPS.length - 1;
    gisMapZoomDelta = GIS_ZOOM_STEPS[nextIdx];
    renderV5GisPanel(callbacks);
  });

  panel.querySelectorAll<HTMLElement>('.v5-gis-ext-link').forEach(a => {
    a.addEventListener('click', e => e.stopPropagation());
  });

  panel.querySelectorAll<HTMLButtonElement>('.v5-gis-add-place').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const val = btn.dataset.place || '';
      callbacks.onAddPlace(val);
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('.v5-gis-osm-btn').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const cIdx = Number(btn.dataset.cidx ?? '-1');
      const cl = res.clusters[cIdx];
      if (!cl) return;
      btn.disabled = true;
      btn.textContent = '⏳ Looking up...';
      try {
        const qs = new URLSearchParams({ lat: String(cl.lat), lon: String(cl.lon) });
        const oRes = await fetch(`/api/media/v5/gis-reverse-osm?${qs.toString()}`);
        const od = await oRes.json().catch(() => null);
        if (!oRes.ok || !od?.ok) {
          callbacks.setStatus(`OSM lookup failed: ${od?.error || `HTTP ${oRes.status}`}`, 'err');
          btn.disabled = false;
          btn.textContent = '🌐 OSM Lookup';
          return;
        }
        const osmKey = `${cl.lat.toFixed(4)},${cl.lon.toFixed(4)}`;
        gisExtraOsmSuggestions.set(osmKey, {
          display_name: od.display_name || '',
          suggestions: Array.isArray(od.place_suggestions) ? od.place_suggestions : [],
        });
        gisActiveClusterIdx = cIdx;
        renderV5GisPanel(callbacks);
      } catch (err: any) {
        callbacks.setStatus(`OSM lookup error: ${err?.message || 'Network error'}`, 'err');
        btn.disabled = false;
        btn.textContent = '🌐 OSM Lookup';
      }
    });
  });

  panel.querySelectorAll<HTMLElement>('.v5-gis-cluster-card').forEach(card => {
    card.addEventListener('click', () => {
      const cIdx = Number(card.dataset.cidx ?? '0');
      if (cIdx === gisActiveClusterIdx) return;
      gisActiveClusterIdx = cIdx;
      renderV5GisPanel(callbacks);
    });
  });
}

export async function runV5GisLookupRequest(
  payload: V5GisLookupPayload,
  callbacks: V5GisPanelCallbacks
): Promise<void> {
  const panelId = callbacks.panelElementId || DEFAULT_PANEL_ID;
  const panel = document.getElementById(panelId);
  if (!panel) return;

  gisLookupAbort?.abort();
  const ctrl = new AbortController();
  gisLookupAbort = ctrl;
  panel.style.display = 'block';
  panel.innerHTML = `
    <div class="font-mono text-muted" style="font-size: 0.68rem; padding: 0.5rem 0.65rem; border-radius: 6px; background: rgba(2, 6, 23, 0.5); border: 1px solid rgba(56, 189, 248, 0.3);">
      ⏳ Looking up GPS coordinates &amp; offline reverse-geocoded places...
    </div>
  `;

  try {
    const res = await fetch('/api/media/v5/gis-lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const data: V5GisLookupResponse | null = await res.json().catch(() => null);
    if (ctrl.signal.aborted) return;
    if (!res.ok || !data) {
      gisLastResult = {
        ok: false,
        error: data?.error || `HTTP ${res.status}`,
        scope: 'empty',
        total_assets: 0,
        with_gps_count: 0,
        without_gps_count: 0,
        clusters: [],
        bounds: null,
        place_suggestions: [],
      };
    } else {
      gisLastResult = data;
    }
    gisActiveClusterIdx = 0;
    renderV5GisPanel(callbacks);
  } catch (err: any) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
    gisLastResult = {
      ok: false,
      error: err?.message || 'Network error',
      scope: 'empty',
      total_assets: 0,
      with_gps_count: 0,
      without_gps_count: 0,
      clusters: [],
      bounds: null,
      place_suggestions: [],
    };
    renderV5GisPanel(callbacks);
  }
}
