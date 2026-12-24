import type {
  V5DeviceFilterEntry,
  V5RangePreviewResponse,
  V5StoryCandidatesResponse,
  V5StoryItem,
} from '../types/api.ts';
import { escapeHtml, upsertCandidateAssetMeta } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import {
  hasActiveV5GisResult,
  renderV5GisPanel,
  resetV5GisPanelState,
  runV5GisLookupRequest,
  type V5GisLookupPayload,
  type V5GisPanelCallbacks,
} from './v5GisPanel.ts';
import {
  type V5BindingRole,
  type V5StoryEditorOptions,
  type V5StoryFormDraft,
  computeSeasonFromUtc,
  formFieldsToSlots,
  renderHighlightedSlots,
} from './v5StoryModalHelpers.ts';

let rangePreviewAbort: AbortController | null = null;
let rangePreviewTimer: ReturnType<typeof setTimeout> | null = null;
let rangePreviewLimit = 120;
let rangePreviewOffset = 0;
let lastRangeKey = '';
const selectedRangeAssetIds = new Set<string>();

export function cancelRangePreviewFetch(): void {
  if (rangePreviewTimer !== null) {
    clearTimeout(rangePreviewTimer);
    rangePreviewTimer = null;
  }
  rangePreviewAbort?.abort();
  rangePreviewAbort = null;
  resetV5GisPanelState();
  lastRangeKey = '';
  rangePreviewLimit = 120;
  rangePreviewOffset = 0;
  selectedRangeAssetIds.clear();
}

function appendPlaceSuggestion(dr: V5StoryFormDraft, placeVal: string): void {
  const clean = (placeVal || '').trim();
  if (!clean) return;
  const inp = document.getElementById('v5-slot-place') as HTMLInputElement | null;
  const curRaw = (inp ? inp.value : dr.place) || '';
  const parts = curRaw.split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.some(p => p.toLowerCase() === clean.toLowerCase())) {
    parts.push(clean);
  }
  const nextVal = parts.join(', ');
  dr.place = nextVal;
  if (inp) inp.value = nextVal;
}

function syncRangeSelectionControls(): void {
  const n = selectedRangeAssetIds.size;
  const gisBtn = document.getElementById('v5-range-gis-lookup-btn');
  if (gisBtn) {
    gisBtn.textContent = n > 0 ? `📍 GIS Lookup (${n} selected)` : '📍 GIS Lookup';
  }
  const clrBtn = document.getElementById('v5-range-sel-clear');
  if (clrBtn) {
    clrBtn.style.display = n > 0 ? 'inline-flex' : 'none';
    clrBtn.textContent = `Clear (${n})`;
  }
  const placeGisBtn = document.getElementById('v5-place-gis-btn');
  if (placeGisBtn) {
    placeGisBtn.textContent = n > 0 ? `📍 GIS (${n})` : '📍 GIS';
  }
}

function makeGisCallbacks(ctx: V5EditorTabContext): V5GisPanelCallbacks {
  return {
    onAddPlace: (val: string) => {
      appendPlaceSuggestion(ctx.draft, val);
      ctx.setStatus(`Added "${val}" to Place.`, 'ok');
    },
    setStatus: ctx.setStatus,
  };
}

async function runV5GisLookup(ctx: V5EditorTabContext): Promise<void> {
  const dr = ctx.draft;

  let payload: V5GisLookupPayload | null = null;
  if (selectedRangeAssetIds.size > 0) {
    payload = { asset_ids: Array.from(selectedRangeAssetIds) };
  } else if (dr.story_kind !== 'theme' && (dr.start_utc.trim() || dr.end_utc.trim() || dr.anchor_utc.trim())) {
    payload = {
      start_utc: dr.start_utc.trim(),
      end_utc: dr.end_utc.trim(),
      anchor_utc: dr.anchor_utc.trim(),
    };
  } else if (ctx.editingBoundAssets.length > 0) {
    payload = { asset_ids: ctx.editingBoundAssets.map(b => b.asset_id) };
  } else if (ctx.editorOpts.initialAssetId) {
    payload = { asset_ids: [ctx.editorOpts.initialAssetId] };
  }

  if (!payload) {
    ctx.setStatus('Select asset(s) or enter UTC dates before running GIS lookup.', 'err');
    return;
  }

  await runV5GisLookupRequest(payload, makeGisCallbacks(ctx));
}

function scheduleRangePreviewFetch(
  dr: V5StoryFormDraft,
  initialAssetId?: string,
  immediate = false,
  ctxRef?: V5EditorTabContext
): void {
  if (rangePreviewTimer !== null) {
    clearTimeout(rangePreviewTimer);
    rangePreviewTimer = null;
  }
  rangePreviewAbort?.abort();
  rangePreviewAbort = null;

  const container = document.getElementById('v5-editor-range-preview');
  if (!container) return;

  if (dr.story_kind === 'theme') {
    container.innerHTML = '';
    return;
  }

  const startVal = (dr.start_utc || '').trim();
  const endVal = (dr.end_utc || '').trim();
  const anchorVal = (dr.anchor_utc || '').trim();
  if (!startVal && !endVal && !anchorVal) {
    container.innerHTML = `
      <div class="font-mono text-muted" style="font-size: 0.68rem; padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.35); border: 1px solid rgba(148, 163, 184, 0.16);">
        🖼️ Enter <code>start_utc</code> / <code>end_utc</code> (or <code>anchor_utc</code>) to preview assets in this range.
      </div>
    `;
    return;
  }

  const rangeKey = `${startVal}|${endVal}|${anchorVal}`;
  if (rangeKey !== lastRangeKey) {
    lastRangeKey = rangeKey;
    rangePreviewLimit = 120;
    rangePreviewOffset = 0;
    selectedRangeAssetIds.clear();
    syncRangeSelectionControls();
  }

  const runFetch = async () => {
    const host = document.getElementById('v5-editor-range-preview');
    if (!host) return;
    const ctrl = new AbortController();
    rangePreviewAbort = ctrl;
    host.innerHTML = `
      <div class="font-mono text-muted" style="font-size: 0.68rem; padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.4); border: 1px solid rgba(148, 163, 184, 0.18);">
        ⏳ Loading thumbnails for selected range...
      </div>
    `;

    try {
      const qs = new URLSearchParams({
        start_utc: startVal,
        end_utc: endVal,
        anchor_utc: anchorVal,
        limit: String(rangePreviewLimit),
        offset: String(rangePreviewOffset),
      });
      const res = await fetch(`/api/media/v5/range-preview?${qs.toString()}`, {
        signal: ctrl.signal,
      });
      const data: V5RangePreviewResponse = await res.json();
      if (ctrl.signal.aborted) return;
      const target = document.getElementById('v5-editor-range-preview');
      if (!target) return;

      if (!res.ok || !data?.ok) {
        target.innerHTML = `
          <div class="font-mono" style="font-size: 0.68rem; color: #fca5a5; padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(127, 29, 29, 0.25); border: 1px solid rgba(248, 113, 113, 0.3);">
            ❌ Failed to load range preview: ${escapeHtml(data?.error || `HTTP ${res.status}`)}
          </div>
        `;
        return;
      }

      if (!data.start_utc && !data.end_utc) {
        target.innerHTML = `
          <div class="font-mono text-muted" style="font-size: 0.68rem; padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.35); border: 1px solid rgba(148, 163, 184, 0.16);">
            🖼️ Enter valid UTC dates (e.g. <code>2014-01-05 00:00:00</code>) to preview assets.
          </div>
        `;
        return;
      }

      const effS = (data.start_utc || '').slice(0, 16);
      const effE = (data.end_utc || '').slice(0, 16);
      const sameDay = Boolean(data.start_utc && data.end_utc && data.start_utc.slice(0, 10) === data.end_utc.slice(0, 10));
      const rangeLabel = sameDay ? `${data.start_utc!.slice(0, 10)} ${data.start_utc!.slice(11, 16)}..${data.end_utc!.slice(11, 16)}` : `${effS}..${effE}`;
      const viewStart = data.offset ?? rangePreviewOffset;
      const viewEnd = viewStart + data.shown;
      const countLabel = data.shown >= data.total
        ? `${data.total.toLocaleString()} asset${data.total === 1 ? '' : 's'}`
        : `showing ${(viewStart + 1).toLocaleString()}–${viewEnd.toLocaleString()} of ${data.total.toLocaleString()}`;
      const canPrev = viewStart > 0;
      const canNext = Boolean(data.has_more ?? viewEnd < data.total);
      const loadAllTarget = Math.min(5000, data.total);
      const controlsHtml = data.total > data.shown
        ? `
          <div style="display: inline-flex; align-items: center; gap: 0.25rem; flex-wrap: wrap;">
            <button type="button" class="btn btn-xs btn-outline" id="v5-range-prev-page-back" ${canPrev ? '' : 'disabled'}>‹ Prev</button>
            <button type="button" class="btn btn-xs btn-outline" id="v5-range-prev-page-next" ${canNext ? '' : 'disabled'}>Next ›</button>
            ${rangePreviewOffset + rangePreviewLimit < data.total ? `<button type="button" class="btn btn-xs btn-outline" id="v5-range-prev-load-more">+240</button>` : ''}
            <button type="button" class="btn btn-xs btn-purple" id="v5-range-prev-load-all" title="Load ${loadAllTarget === data.total ? 'all' : 'first'} ${loadAllTarget.toLocaleString()} assets in this range">Load ${loadAllTarget === data.total ? `All (${data.total.toLocaleString()})` : loadAllTarget.toLocaleString()}</button>
          </div>
        `
        : '';

      const dayCounts = data.day_counts || [];
      const dayJumpHtml = dayCounts.length > 1
        ? `
          <div style="display: flex; align-items: center; gap: 0.25rem; overflow-x: auto; padding-bottom: 2px;">
            <span class="font-mono text-muted" style="font-size: 0.6rem; flex-shrink: 0;">DAYS:</span>
            ${dayCounts
              .map(dc => {
                const inView = dc.first_offset < viewEnd && dc.first_offset + dc.count > viewStart;
                const shortD = (dc.day || '').slice(5, 10) || dc.day;
                return `<button type="button" class="btn btn-xs ${inView ? 'btn-cyan' : 'btn-outline'} v5-range-day-jump" data-offset="${dc.first_offset}" style="font-size: 0.59rem; padding: 0.08rem 0.34rem; flex-shrink: 0;" title="Jump to ${escapeHtml(dc.day)} (${dc.count.toLocaleString()} assets)">${escapeHtml(shortD)} (${dc.count.toLocaleString()})</button>`;
              })
              .join('')}
          </div>
        `
        : '';

      const spikes = data.timestamp_spikes || [];
      const totalSpikeAssets = spikes.reduce((acc, sp) => acc + (sp.asset_count || 0), 0);
      const badDateHidden = data.bad_date_in_range_count || 0;
      const spikesTogglePill = spikes.length
        ? `<button type="button" class="btn btn-xs btn-amber" id="v5-range-spikes-toggle" style="font-size: 0.6rem; padding: 0.08rem 0.36rem;" title="Inspect exact-second timestamp spikes (likely bulk copy/corrupt dates)">⚠️ ${spikes.length} spike${spikes.length === 1 ? '' : 's'} (${totalSpikeAssets.toLocaleString()}) ▾</button>`
        : '';
      const spikesHtml = spikes.length
        ? `
          <div id="v5-range-spikes-panel" style="display: none; padding: 0.42rem 0.55rem; border-radius: 5px; background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(251, 191, 36, 0.42); flex-direction: column; gap: 0.3rem;">
            ${spikes
              .map(
                (sp, i) => `
                  <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
                    <span class="font-mono" style="font-size: 0.65rem; color: #fde68a;">
                      ⚠️ <strong>${sp.asset_count}</strong> assets share <strong>${escapeHtml(sp.minute_utc)}</strong> (${sp.camera_count} cam${sp.camera_count === 1 ? '' : 's'})${sp.sample_filenames.length ? ` · ${escapeHtml(sp.sample_filenames.slice(0, 2).join(', '))}` : ''}
                    </span>
                    <button type="button" class="btn btn-xs btn-amber v5-range-mark-spike" data-spike-idx="${i}" style="font-size: 0.62rem;">📅⚠️ Mark all ${sp.asset_count} Bad Date</button>
                  </div>
                `
              )
              .join('')}
          </div>
        `
        : '';
      const badDateBadge = badDateHidden > 0
        ? `<span class="badge badge-xs badge-amber font-mono" style="font-size: 0.58rem;" title="Hidden from this range preview, Top Assets & Timeline">📅⚠️ ${badDateHidden} bad-date hidden</span>`
        : '';

      if (!data.assets.length) {
        target.innerHTML = `
          <div style="padding: 0.5rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.4); border: 1px solid rgba(148, 163, 184, 0.2); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
            <span class="font-mono text-muted" style="font-size: 0.68rem;">🖼️ Assets in Selected Range · <strong style="color: #cbd5e1;">0 assets</strong> ${badDateBadge}</span>
            <span class="badge badge-xs badge-outline font-mono" style="font-size: 0.6rem;">${escapeHtml(rangeLabel)} UTC</span>
          </div>
        `;
        return;
      }

      const selCount = selectedRangeAssetIds.size;
      const gisControlsHtml = `
        <div style="display: inline-flex; align-items: center; gap: 0.25rem; flex-wrap: wrap;">
          <button type="button" class="btn btn-xs btn-cyan" id="v5-range-gis-lookup-btn" style="font-size: 0.6rem;" title="Lookup GPS coordinates, place suggestions &amp; inline minimap for selected assets (or full range if none selected)">${selCount > 0 ? `📍 GIS Lookup (${selCount} selected)` : '📍 GIS Lookup'}</button>
          <button type="button" class="btn btn-xs btn-outline" id="v5-range-sel-clear" style="display: ${selCount > 0 ? 'inline-flex' : 'none'}; font-size: 0.6rem;">Clear (${selCount})</button>
        </div>
      `;

      const thumbsHtml = data.assets
        .map(a => {
          const isInit = Boolean(initialAssetId && a.asset_id === initialAssetId);
          const isSel = selectedRangeAssetIds.has(a.asset_id);
          const timeChip = sameDay ? (a.date_created_utc || '').slice(11, 16) : (a.date_created_utc || '').slice(5, 10);
          const tip = `${a.original_filename} · ${a.date_created_utc} · ${a.owner_name} · ★ ${a.score_normalized.toFixed(3)}${a.has_gps ? ' · 📍 GPS' : ''}`;
          const tileBorder = isSel
            ? '2px solid #38bdf8; box-shadow: 0 0 0 1px rgba(56,189,248,0.55)'
            : isInit
              ? '2px solid #34d399'
              : '1px solid rgba(148, 163, 184, 0.22)';
          return `
            <div class="v5-range-prev-tile" data-aid="${escapeHtml(a.asset_id)}" title="${escapeHtml(tip)}" style="position: relative; aspect-ratio: 1; border-radius: 4px; overflow: hidden; cursor: pointer; background: rgba(15, 23, 42, 0.85); border: ${tileBorder};">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
              <input type="checkbox" class="v5-range-select-cb" data-aid="${escapeHtml(a.asset_id)}" ${isSel ? 'checked' : ''} title="Select for GIS lookup" style="position: absolute; top: 2px; left: 2px; margin: 0; width: 13px; height: 13px; cursor: pointer; accent-color: #38bdf8; z-index: 2;" />
              ${a.media_type === 'video' ? '<span style="position: absolute; top: 2px; right: 2px; padding: 0 3px; border-radius: 3px; background: rgba(2,6,23,0.82); color: #e2e8f0; font-size: 0.54rem; line-height: 1.3;">🎬</span>' : ''}
              ${timeChip ? `<span class="font-mono" style="position: absolute; bottom: 2px; left: 2px; padding: 0 3px; border-radius: 3px; background: rgba(2,6,23,0.82); color: #cbd5e1; font-size: 0.52rem; line-height: 1.35;">${escapeHtml(timeChip)}</span>` : ''}
              ${a.has_gps ? '<span style="position: absolute; bottom: 2px; right: 2px; padding: 0 2px; border-radius: 3px; background: rgba(2,6,23,0.78); font-size: 0.52rem; line-height: 1.3;" title="Has GPS coordinates">📍</span>' : ''}
            </div>
          `;
        })
        .join('');

      target.innerHTML = `
        <div style="padding: 0.5rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.42); border: 1px solid rgba(148, 163, 184, 0.22); display: flex; flex-direction: column; gap: 0.4rem;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
            <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
              <span class="font-mono" style="font-size: 0.69rem; font-weight: 600; color: #e2e8f0;">🖼️ Assets in Selected Range</span>
              <span class="badge badge-xs badge-purple font-mono">${escapeHtml(countLabel)}</span>
              <span class="badge badge-xs badge-outline font-mono" style="font-size: 0.59rem;">${escapeHtml(rangeLabel)} UTC</span>
              ${spikesTogglePill}
              ${badDateBadge}
            </div>
            <div style="display: inline-flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
              ${gisControlsHtml}
              ${controlsHtml}
            </div>
          </div>
          ${spikesHtml}
          ${dayJumpHtml}
          <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(64px, 1fr)); gap: 0.3rem; max-height: ${data.shown > 240 ? '280px' : '200px'}; overflow-y: auto; padding-right: 2px;">
            ${thumbsHtml}
          </div>
        </div>
      `;

      document.getElementById('v5-range-gis-lookup-btn')?.addEventListener('click', () => {
        if (ctxRef) void runV5GisLookup(ctxRef);
      });
      document.getElementById('v5-range-sel-clear')?.addEventListener('click', () => {
        selectedRangeAssetIds.clear();
        target.querySelectorAll<HTMLInputElement>('.v5-range-select-cb').forEach(cb => {
          cb.checked = false;
          const tile = cb.closest<HTMLElement>('.v5-range-prev-tile');
          if (tile) {
            const isInit = Boolean(initialAssetId && cb.dataset.aid === initialAssetId);
            tile.style.border = isInit ? '2px solid #34d399' : '1px solid rgba(148, 163, 184, 0.22)';
            tile.style.boxShadow = '';
          }
        });
        syncRangeSelectionControls();
      });

      target.querySelectorAll<HTMLInputElement>('.v5-range-select-cb').forEach(cb => {
        cb.addEventListener('click', e => e.stopPropagation());
        cb.addEventListener('change', e => {
          e.stopPropagation();
          const aid = cb.dataset.aid || '';
          if (!aid) return;
          const tile = cb.closest<HTMLElement>('.v5-range-prev-tile');
          if (cb.checked) {
            selectedRangeAssetIds.add(aid);
            if (tile) {
              tile.style.border = '2px solid #38bdf8';
              tile.style.boxShadow = '0 0 0 1px rgba(56,189,248,0.55)';
            }
          } else {
            selectedRangeAssetIds.delete(aid);
            if (tile) {
              const isInit = Boolean(initialAssetId && aid === initialAssetId);
              tile.style.border = isInit ? '2px solid #34d399' : '1px solid rgba(148, 163, 184, 0.22)';
              tile.style.boxShadow = '';
            }
          }
          syncRangeSelectionControls();
        });
      });

      document.getElementById('v5-range-spikes-toggle')?.addEventListener('click', () => {
        const panel = document.getElementById('v5-range-spikes-panel');
        const btn = document.getElementById('v5-range-spikes-toggle');
        if (!panel || !btn) return;
        const isOpen = panel.style.display === 'flex';
        panel.style.display = isOpen ? 'none' : 'flex';
        btn.textContent = `⚠️ ${spikes.length} spike${spikes.length === 1 ? '' : 's'} (${totalSpikeAssets.toLocaleString()}) ${isOpen ? '▾' : '▴'}`;
      });

      target.querySelectorAll<HTMLButtonElement>('.v5-range-mark-spike').forEach(btn => {
        btn.addEventListener('click', async () => {
          const idx = Number(btn.dataset.spikeIdx ?? '-1');
          const sp = spikes[idx];
          if (!sp || !sp.asset_ids.length) return;
          if (!window.confirm(`Mark all ${sp.asset_count} assets at ${sp.minute_utc} UTC as Incorrect Date?\n\nThey will be hidden from Top Assets, Timeline, and this range preview until restored.`)) return;
          btn.disabled = true;
          btn.textContent = '⏳ Marking...';
          try {
            const mRes = await fetch('/api/media/v5/date-overrides/mark', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                asset_ids: sp.asset_ids,
                date_status: 'incorrect_unknown',
                reason: `Timestamp spike ${sp.minute_utc}`,
              }),
            });
            const md = await mRes.json().catch(() => null);
            if (!mRes.ok || !md?.ok) {
              window.alert(`Failed: ${md?.error || `HTTP ${mRes.status}`}`);
              btn.disabled = false;
              btn.textContent = `📅⚠️ Mark all ${sp.asset_count} Bad Date`;
              return;
            }
            window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
            scheduleRangePreviewFetch(dr, initialAssetId, true, ctxRef);
          } catch (err: any) {
            window.alert(`Network error: ${err?.message || 'Unknown error'}`);
            btn.disabled = false;
            btn.textContent = `📅⚠️ Mark all ${sp.asset_count} Bad Date`;
          }
        });
      });

      document.getElementById('v5-range-prev-page-back')?.addEventListener('click', () => {
        rangePreviewOffset = Math.max(0, rangePreviewOffset - rangePreviewLimit);
        scheduleRangePreviewFetch(dr, initialAssetId, true, ctxRef);
      });
      document.getElementById('v5-range-prev-page-next')?.addEventListener('click', () => {
        rangePreviewOffset = rangePreviewOffset + rangePreviewLimit;
        scheduleRangePreviewFetch(dr, initialAssetId, true, ctxRef);
      });
      document.getElementById('v5-range-prev-load-more')?.addEventListener('click', () => {
        rangePreviewLimit = Math.min(5000, rangePreviewLimit + 240);
        scheduleRangePreviewFetch(dr, initialAssetId, true, ctxRef);
      });
      document.getElementById('v5-range-prev-load-all')?.addEventListener('click', () => {
        rangePreviewOffset = 0;
        rangePreviewLimit = Math.min(5000, Math.max(120, data.total));
        scheduleRangePreviewFetch(dr, initialAssetId, true, ctxRef);
      });
      target.querySelectorAll<HTMLButtonElement>('.v5-range-day-jump').forEach(btn => {
        btn.addEventListener('click', () => {
          const nextOff = Number(btn.dataset.offset || '0');
          if (Number.isNaN(nextOff)) return;
          rangePreviewOffset = nextOff;
          scheduleRangePreviewFetch(dr, initialAssetId, true, ctxRef);
        });
      });

      const allIds = data.assets.map(x => x.asset_id);
      target.querySelectorAll<HTMLElement>('.v5-range-prev-tile').forEach(tile => {
        tile.addEventListener('click', () => {
          const aid = tile.dataset.aid || '';
          if (!aid) return;
          data.assets.forEach(a => {
            upsertCandidateAssetMeta({
              asset_id: a.asset_id,
              original_filename: a.original_filename,
              camera_model: a.camera_model || 'Library',
              month: (a.date_created_utc || '').slice(0, 7),
              date_created_utc: a.date_created_utc || '',
              score_normalized: a.score_normalized,
              score_quartile: '',
              media_type: a.media_type || 'photo',
            });
          });
          openCleanupPreviewModal(aid, {
            assetIds: allIds,
            groupLabel: `Assets in Range (${data.total.toLocaleString()})`,
            hideMarkRemoved: true,
          });
        });
      });
    } catch (err: any) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
      const target = document.getElementById('v5-editor-range-preview');
      if (target) {
        target.innerHTML = `
          <div class="font-mono" style="font-size: 0.68rem; color: #fca5a5; padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(127, 29, 29, 0.25); border: 1px solid rgba(248, 113, 113, 0.3);">
            ❌ Range preview error: ${escapeHtml(err?.message || 'Network error')}
          </div>
        `;
      }
    }
  };

  if (immediate) {
    void runFetch();
  } else {
    rangePreviewTimer = setTimeout(() => {
      rangePreviewTimer = null;
      void runFetch();
    }, 350);
  }
}

export interface V5EditorTabContext {
  editingStoryId: number | null;
  editingStoryData: V5StoryItem | null;
  editingBoundAssets: Array<any>;
  editingCandidates: V5StoryCandidatesResponse | null;
  allStories: V5StoryItem[];
  allMilestones: V5StoryItem[];
  editorOpts: V5StoryEditorOptions;
  draft: V5StoryFormDraft;
  setStatus: (msg: string, tone?: 'muted' | 'ok' | 'err') => void;
  notifyMutated: () => void;
  onStorySaved: (createdOrUpdatedId: number, isNew: boolean) => Promise<void>;
  onStoryDeleted: () => Promise<void>;
  onReloadStory: (storyId: number) => Promise<void>;
}

export function renderStoryEditorTab(bodyEl: HTMLElement, ctx: V5EditorTabContext): void {
  const dr = ctx.draft;
  const editingStoryId = ctx.editingStoryId;
  const isTemporal = dr.story_kind !== 'theme';
  const parentOpts = ctx.allStories
    .filter(s => s.story_id !== editingStoryId)
    .map(
      s =>
        `<option value="${s.story_id}"${s.story_id === dr.parent_story_id ? ' selected' : ''}>[${escapeHtml(s.story_kind)}] ${escapeHtml(s.title)}</option>`
    )
    .join('');
  const milestoneOpts = ctx.allMilestones
    .filter(s => s.story_id !== editingStoryId)
    .map(
      s =>
        `<option value="${s.story_id}"${s.story_id === dr.since_milestone_id ? ' selected' : ''}>${escapeHtml(s.title)}${s.anchor_utc ? ` (${s.anchor_utc.slice(0, 10)})` : ''}</option>`
    )
    .join('');

  const devicesSection = editingStoryId && ctx.editingCandidates && isTemporal
    ? `
      <div style="padding: 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.45); border: 1px solid rgba(56, 189, 248, 0.28); display: flex; flex-direction: column; gap: 0.4rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <span class="font-mono" style="font-size: 0.7rem; color: #bae6fd; font-weight: 600;">
            📱 Parallel Events — Device / Owner Scope (${ctx.editingCandidates.effective_total} of ${ctx.editingCandidates.window_total} in UTC window${ctx.editingCandidates.filtered_out_by_device ? ` · ${ctx.editingCandidates.filtered_out_by_device} filtered out` : ''})
          </span>
          <label class="font-mono text-muted" style="font-size: 0.68rem; display: inline-flex; align-items: center; gap: 0.3rem; cursor: pointer;">
            <input type="checkbox" id="v5-use-all-devices" ${dr.use_all_devices ? 'checked' : ''} />
            Default: All devices in window
          </label>
        </div>
        ${
          ctx.editingCandidates.devices_in_window.length
            ? `<div style="display: flex; gap: 0.45rem; flex-wrap: wrap;">
                ${ctx.editingCandidates.devices_in_window
                  .map(
                    dv => `
                  <label class="font-mono" style="font-size: 0.68rem; padding: 0.2rem 0.45rem; border-radius: 5px; background: rgba(30, 41, 59, 0.7); border: 1px solid rgba(148, 163, 184, 0.25); display: inline-flex; align-items: center; gap: 0.3rem; cursor: pointer;">
                    <input type="checkbox" class="v5-device-filter-cb" data-owner="${escapeHtml(dv.owner_name)}" data-cam="${escapeHtml(dv.camera_model)}" ${dr.use_all_devices || dv.selected ? 'checked' : ''} ${dr.use_all_devices ? 'disabled' : ''} />
                    <span><strong>${escapeHtml(dv.owner_name)}</strong> · ${escapeHtml(dv.camera_model)} (${dv.asset_count})</span>
                  </label>
                `
                  )
                  .join('')}
              </div>`
            : '<div class="text-muted font-mono" style="font-size: 0.68rem;">No assets currently fall inside this UTC window.</div>'
        }
      </div>
    `
    : '';

  const boundSection = editingStoryId && ctx.editingBoundAssets.length
    ? `
      <div style="display: flex; flex-direction: column; gap: 0.3rem;">
        <div class="font-mono text-muted" style="font-size: 0.69rem; font-weight: 600;">BOUND ASSETS (${ctx.editingBoundAssets.length})</div>
        <div style="display: flex; flex-direction: column; gap: 0.28rem; max-height: 170px; overflow-y: auto;">
          ${ctx.editingBoundAssets
            .map(
              ba => `
            <div style="display: flex; align-items: center; gap: 0.5rem; padding: 0.3rem 0.45rem; border-radius: 5px; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(148, 163, 184, 0.16);">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(ba.asset_id)}" alt="" style="width: 32px; height: 32px; object-fit: cover; border-radius: 4px; cursor: pointer;" class="v5-bound-preview" data-aid="${escapeHtml(ba.asset_id)}" />
              <div style="min-width: 0; flex: 1;">
                <div class="font-mono" style="font-size: 0.7rem; color: #f8fafc;">${escapeHtml(ba.original_filename)} <span class="badge badge-xs badge-green">${escapeHtml(ba.binding_role)}</span>${ba.asset_detail ? ` · <span style="color:#7dd3fc;">${escapeHtml(ba.asset_detail)}</span>` : ''}</div>
                <div class="text-muted" style="font-size: 0.66rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(ba.rendered_story)}</div>
              </div>
              <button type="button" class="btn btn-xs btn-red v5-editor-unbind" data-aid="${escapeHtml(ba.asset_id)}">✕</button>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `
    : '';

  const initAssetSection = !editingStoryId && ctx.editorOpts.initialAssetId
    ? `
      <div style="padding: 0.55rem 0.65rem; border-radius: 6px; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(52, 211, 153, 0.28); display: grid; grid-template-columns: 1fr 1fr 2fr; gap: 0.45rem;">
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          Initial Asset Role
          <select id="v5-init-role" class="form-control" style="margin-top: 0.18rem; font-size: 0.72rem;">
            <option value="featured"${dr.initial_binding_role === 'featured' ? ' selected' : ''}>🌟 featured</option>
            <option value="example"${dr.initial_binding_role === 'example' ? ' selected' : ''}>💫 example</option>
            <option value="curated"${dr.initial_binding_role === 'curated' ? ' selected' : ''}>✅ curated</option>
          </select>
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          When Label
          <input type="text" id="v5-init-when" class="form-control" value="${escapeHtml(dr.initial_asset_when)}" placeholder="Summer 2026" style="margin-top: 0.18rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          Asset Detail (${escapeHtml(ctx.editorOpts.initialAssetFilename || ctx.editorOpts.initialAssetId.slice(0, 8))})
          <input type="text" id="v5-init-detail" class="form-control" value="${escapeHtml(dr.initial_asset_detail)}" placeholder="e.g. Horseshoe Falls" style="margin-top: 0.18rem; font-size: 0.72rem;" />
        </label>
      </div>
    `
    : '';

  bodyEl.innerHTML = `
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
      <div class="cleanup-filter-group" style="padding: 0.12rem 0.25rem;">
        ${(['event', 'umbrella', 'theme', 'milestone'] as const)
          .map(
            k =>
              `<button type="button" class="cleanup-preview-sort-btn v5-kind-btn ${dr.story_kind === k ? 'active' : ''}" data-kind="${k}">${
                k === 'event' ? '📅 Event' : k === 'umbrella' ? '☂️ Umbrella' : k === 'theme' ? '💫 Ongoing Theme' : '🚩 Milestone'
              }</button>`
          )
          .join('')}
      </div>
      <div class="cleanup-filter-group" style="padding: 0.12rem 0.25rem;" title="Timeline significance">
        <span class="font-mono text-muted" style="font-size: 0.64rem; padding: 0 0.25rem;">SIG:</span>
        ${(['high', 'medium', 'low'] as const)
          .map(
            s =>
              `<button type="button" class="cleanup-preview-sort-btn v5-sig-btn ${dr.timeline_significance === s ? 'active' : ''}" data-sig="${s}">${
                s === 'high' ? 'High' : s === 'medium' ? 'Medium' : 'Low (All-time)'
              }</button>`
          )
          .join('')}
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 0.5rem;">
      <label class="font-mono text-muted" style="font-size: 0.68rem;">
        Story Title *
        <input type="text" id="v5-story-title" class="form-control" value="${escapeHtml(dr.title)}" placeholder="e.g. Benny's Live Flowers, or Canadian Niagara Falls" style="margin-top: 0.2rem; font-size: 0.76rem;" />
      </label>
      <label class="font-mono text-muted" style="font-size: 0.68rem;">
        Parent Story (Theme / Umbrella)
        <select id="v5-story-parent" class="form-control" style="margin-top: 0.2rem; font-size: 0.72rem;">
          <option value="">— None —</option>
          ${parentOpts}
        </select>
      </label>
      <label class="font-mono text-muted" style="font-size: 0.68rem;">
        Since Milestone (optional)
        <select id="v5-story-since" class="form-control" style="margin-top: 0.2rem; font-size: 0.72rem;">
          <option value="">— None —</option>
          ${milestoneOpts}
        </select>
      </label>
    </div>

    ${
      isTemporal
        ? `
      <div style="display: grid; grid-template-columns: 1fr 1fr 1fr 0.75fr; gap: 0.5rem;">
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          start_utc (UTC)
          <input type="text" id="v5-story-start" class="form-control font-mono" value="${escapeHtml(dr.start_utc)}" placeholder="YYYY-MM-DD HH:MM:SS" style="margin-top: 0.2rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          end_utc (UTC)
          <input type="text" id="v5-story-end" class="form-control font-mono" value="${escapeHtml(dr.end_utc)}" placeholder="YYYY-MM-DD HH:MM:SS" style="margin-top: 0.2rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          anchor_utc (Milestone/point)
          <input type="text" id="v5-story-anchor" class="form-control font-mono" value="${escapeHtml(dr.anchor_utc)}" placeholder="YYYY-MM-DD HH:MM:SS" style="margin-top: 0.2rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          Precision
          <select id="v5-story-prec" class="form-control" style="margin-top: 0.2rem; font-size: 0.72rem;">
            ${(['exact', 'day', 'month', 'season', 'year'] as const)
              .map(p => `<option value="${p}"${dr.date_precision === p ? ' selected' : ''}>${p}</option>`)
              .join('')}
          </select>
        </label>
      </div>
    `
        : '<div class="font-mono text-muted" style="font-size: 0.69rem; padding: 0.3rem 0.5rem; border-radius: 5px; background: rgba(168, 85, 247, 0.08); border: 1px solid rgba(168, 85, 247, 0.22);">💫 Ongoing Theme (low timeline significance) — does not stretch a bar across the timeline. Bound example assets pin to their capture dates.</div>'
    }

    <div style="display: flex; flex-direction: column; gap: 0.35rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.68rem;">NARRATIVE TEMPLATE (use <code>[slot]</code> brackets for structured story highlights)</span>
        <div style="display: flex; gap: 0.3rem; flex-wrap: wrap;">
          <button type="button" class="btn btn-xs btn-outline v5-preset-btn" data-preset="passion">💫 Passion Preset</button>
          <button type="button" class="btn btn-xs btn-outline v5-preset-btn" data-preset="trip">📅 Event / Trip Preset</button>
          <button type="button" class="btn btn-xs btn-outline v5-preset-btn" data-preset="milestone">🚩 Milestone Preset</button>
        </div>
      </div>
      <textarea id="v5-story-template" class="form-control" rows="3" placeholder="[Who] loves [passion] in [place] [all the time]. Since [milestone], ..." style="margin-top: 0; font-size: 0.75rem;">${escapeHtml(dr.narrative_template)}</textarea>
      <div id="v5-story-live-preview" style="padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.5); border: 1px solid rgba(52, 211, 153, 0.24); font-size: 0.74rem; color: #f8fafc; line-height: 1.45;">${renderHighlightedSlots(dr.narrative_template || dr.title || 'Story preview will appear here...')}</div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.45rem;">
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Who (comma-sep)<input type="text" id="v5-slot-who" class="form-control" value="${escapeHtml(dr.who)}" placeholder="Benny, Roberto" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Passion / Activity<input type="text" id="v5-slot-passion" class="form-control" value="${escapeHtml(dr.passion)}" placeholder="fishing, plant flowers" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">
        <span style="display: inline-flex; align-items: center; gap: 0.3rem; width: 100%; justify-content: space-between;">
          <span>Place</span>
          <button type="button" class="btn btn-xs btn-outline" id="v5-place-gis-btn" style="font-size: 0.56rem; padding: 0.02rem 0.3rem; border-color: rgba(56, 189, 248, 0.45); color: #bae6fd;" title="Lookup GPS location, place chips &amp; inline minimap">${selectedRangeAssetIds.size > 0 ? `📍 GIS (${selectedRangeAssetIds.size})` : '📍 GIS'}</button>
        </span>
        <input type="text" id="v5-slot-place" class="form-control" value="${escapeHtml(dr.place)}" placeholder="our Garden, Colonial Lake" style="margin-top: 0.16rem; font-size: 0.72rem;" />
      </label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Context / When<input type="text" id="v5-slot-context" class="form-control" value="${escapeHtml(dr.context)}" placeholder="Summer 2022, visiting USA" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Qualifiers<input type="text" id="v5-slot-qualifier" class="form-control" value="${escapeHtml(dr.qualifier)}" placeholder="multiday, four of us" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
    </div>

    ${devicesSection}
    ${initAssetSection}
    ${boundSection}

    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; padding-top: 0.3rem; border-top: 1px solid var(--border-subtle);">
      ${editingStoryId ? '<button type="button" class="btn btn-sm btn-red" id="v5-btn-delete-story">🗑️ Delete Story</button>' : '<span></span>'}
      <button type="button" class="btn btn-sm btn-purple" id="v5-btn-save-story">${editingStoryId ? '💾 Save Changes' : '✨ Create v5 Story'}</button>
    </div>

    <div id="v5-editor-gis-panel" style="display: none;"></div>
    ${isTemporal ? '<div id="v5-editor-range-preview"></div>' : ''}
  `;

  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-kind-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      dr.story_kind = (btn.dataset.kind || 'event') as V5StoryFormDraft['story_kind'];
      if (dr.story_kind === 'theme') dr.timeline_significance = 'low';
      else if (dr.timeline_significance === 'low') dr.timeline_significance = 'high';
      renderStoryEditorTab(bodyEl, ctx);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-sig-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      dr.timeline_significance = (btn.dataset.sig || 'high') as V5StoryFormDraft['timeline_significance'];
      renderStoryEditorTab(bodyEl, ctx);
    });
  });
  document.getElementById('v5-story-title')?.addEventListener('input', e => {
    dr.title = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-story-parent')?.addEventListener('change', e => {
    const v = Number((e.target as HTMLSelectElement).value || '0');
    dr.parent_story_id = v > 0 ? v : null;
  });
  document.getElementById('v5-story-since')?.addEventListener('change', e => {
    const v = Number((e.target as HTMLSelectElement).value || '0');
    dr.since_milestone_id = v > 0 ? v : null;
  });
  document.getElementById('v5-story-start')?.addEventListener('input', e => {
    dr.start_utc = (e.target as HTMLInputElement).value;
    scheduleRangePreviewFetch(dr, ctx.editorOpts.initialAssetId, false, ctx);
  });
  document.getElementById('v5-story-end')?.addEventListener('input', e => {
    dr.end_utc = (e.target as HTMLInputElement).value;
    scheduleRangePreviewFetch(dr, ctx.editorOpts.initialAssetId, false, ctx);
  });
  document.getElementById('v5-story-anchor')?.addEventListener('input', e => {
    dr.anchor_utc = (e.target as HTMLInputElement).value;
    scheduleRangePreviewFetch(dr, ctx.editorOpts.initialAssetId, false, ctx);
  });
  document.getElementById('v5-place-gis-btn')?.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    void runV5GisLookup(ctx);
  });
  document.getElementById('v5-story-prec')?.addEventListener('change', e => {
    dr.date_precision = (e.target as HTMLSelectElement).value as V5StoryFormDraft['date_precision'];
  });
  document.getElementById('v5-story-template')?.addEventListener('input', e => {
    dr.narrative_template = (e.target as HTMLTextAreaElement).value;
    const prev = document.getElementById('v5-story-live-preview');
    if (prev) prev.innerHTML = renderHighlightedSlots(dr.narrative_template || dr.title || 'Story preview will appear here...');
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.preset;
      const who = dr.who || 'Who';
      const place = dr.place || 'place';
      if (p === 'passion') {
        dr.story_kind = 'theme';
        dr.timeline_significance = 'low';
        dr.narrative_template = `[${who}] is passionate about [${dr.passion || 'passion'}] in [${place}] [all the time]. Since [milestone], they love to revisit it.`;
      } else if (p === 'trip') {
        dr.story_kind = 'event';
        dr.timeline_significance = 'high';
        dr.narrative_template = `In [${dr.context || computeSeasonFromUtc(dr.start_utc) || 'Season Year'}] when [context], [${who}] travelled to [${place}] for [multiday] to [${dr.passion || 'explore'}].`;
      } else {
        dr.story_kind = 'milestone';
        dr.timeline_significance = 'high';
        dr.narrative_template = `[${who}] marked [${dr.title || 'milestone'}] at [${place}].`;
      }
      renderStoryEditorTab(bodyEl, ctx);
    });
  });

  (['who', 'passion', 'place', 'context', 'qualifier'] as const).forEach(k => {
    document.getElementById(`v5-slot-${k}`)?.addEventListener('input', e => {
      dr[k] = (e.target as HTMLInputElement).value;
    });
  });

  document.getElementById('v5-use-all-devices')?.addEventListener('change', e => {
    dr.use_all_devices = (e.target as HTMLInputElement).checked;
    if (dr.use_all_devices) dr.device_filter = [];
    else if (ctx.editingCandidates) {
      dr.device_filter = ctx.editingCandidates.devices_in_window.map(d => ({
        owner_name: d.owner_name,
        camera_model: d.camera_model,
      }));
    }
    renderStoryEditorTab(bodyEl, ctx);
  });
  bodyEl.querySelectorAll<HTMLInputElement>('.v5-device-filter-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const checked: V5DeviceFilterEntry[] = [];
      bodyEl.querySelectorAll<HTMLInputElement>('.v5-device-filter-cb').forEach(c => {
        if (c.checked) {
          checked.push({ owner_name: c.dataset.owner || '', camera_model: c.dataset.cam || '' });
        }
      });
      dr.device_filter = checked;
    });
  });

  document.getElementById('v5-init-role')?.addEventListener('change', e => {
    dr.initial_binding_role = (e.target as HTMLSelectElement).value as V5BindingRole;
  });
  document.getElementById('v5-init-when')?.addEventListener('input', e => {
    dr.initial_asset_when = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-init-detail')?.addEventListener('input', e => {
    dr.initial_asset_detail = (e.target as HTMLInputElement).value;
  });

  bodyEl.querySelectorAll<HTMLElement>('.v5-bound-preview').forEach(img => {
    img.addEventListener('click', () => {
      const aid = img.dataset.aid || '';
      if (!aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: ctx.editingBoundAssets.map(x => x.asset_id),
        groupLabel: ctx.editingStoryData?.title || 'v5 Story Assets',
        hideMarkRemoved: true,
      });
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-editor-unbind').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.aid || '';
      if (!editingStoryId || !aid || !window.confirm('Unbind this asset from the v5 Story?')) return;
      const res = await fetch(`/api/media/v5/stories/${editingStoryId}/assets/${encodeURIComponent(aid)}`, {
        method: 'DELETE',
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        ctx.setStatus(`Unbind failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
        return;
      }
      ctx.notifyMutated();
      await ctx.onReloadStory(editingStoryId);
    });
  });

  document.getElementById('v5-btn-save-story')?.addEventListener('click', async () => {
    const saveBtn = document.getElementById('v5-btn-save-story') as HTMLButtonElement | null;
    if (saveBtn?.disabled) return;
    if (!dr.title.trim()) {
      ctx.setStatus('Story title is required.', 'err');
      return;
    }
    const payload: Record<string, any> = {
      title: dr.title.trim(),
      story_kind: dr.story_kind,
      timeline_significance: dr.timeline_significance,
      parent_story_id: dr.parent_story_id,
      since_milestone_id: dr.since_milestone_id,
      narrative_template: dr.narrative_template,
      story_prose: dr.story_prose,
      start_utc: isTemporal ? dr.start_utc.trim() || null : null,
      end_utc: isTemporal ? dr.end_utc.trim() || null : null,
      anchor_utc: isTemporal ? dr.anchor_utc.trim() || null : null,
      date_precision: dr.date_precision,
      device_filter: dr.use_all_devices ? [] : dr.device_filter,
      slots: formFieldsToSlots(dr),
    };
    const origBtnText = saveBtn?.textContent || '';
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = editingStoryId ? '⏳ Saving...' : '⏳ Creating...';
    }
    ctx.setStatus('Saving v5 Story...', 'muted');
    try {
      if (editingStoryId) {
        const res = await fetch(`/api/media/v5/stories/${editingStoryId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          ctx.setStatus(`Save failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
          return;
        }
        ctx.notifyMutated();
        await ctx.onStorySaved(editingStoryId, false);
      } else {
        if (ctx.editorOpts.initialAssetId) {
          payload.initial_asset_id = ctx.editorOpts.initialAssetId;
          payload.initial_binding_role = dr.initial_binding_role;
          payload.initial_asset_when_label = dr.initial_asset_when.trim();
          payload.initial_asset_detail = dr.initial_asset_detail.trim();
          payload.initial_provenance = ctx.editorOpts.initialProvenance || {};
        }
        const res = await fetch('/api/media/v5/stories', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          ctx.setStatus(`Create failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
          return;
        }
        const createdId = Number(d.story?.story_id || 0);
        ctx.notifyMutated();
        if (createdId > 0) {
          await ctx.onStorySaved(createdId, true);
        }
      }
    } finally {
      const liveBtn = document.getElementById('v5-btn-save-story') as HTMLButtonElement | null;
      if (liveBtn && liveBtn === saveBtn) {
        liveBtn.disabled = false;
        liveBtn.textContent = origBtnText;
      }
    }
  });

  document.getElementById('v5-btn-delete-story')?.addEventListener('click', async () => {
    if (!editingStoryId) return;
    if (!window.confirm(`Delete v5 Story "${dr.title}" and all its asset bindings? (All-Media & v1-v4 are untouched.)`)) return;
    const res = await fetch(`/api/media/v5/stories/${editingStoryId}`, { method: 'DELETE' });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d?.ok) {
      ctx.setStatus(`Delete failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
      return;
    }
    ctx.notifyMutated();
    await ctx.onStoryDeleted();
  });

  if (hasActiveV5GisResult()) {
    renderV5GisPanel(makeGisCallbacks(ctx));
  }
  if (isTemporal) {
    scheduleRangePreviewFetch(dr, ctx.editorOpts.initialAssetId, true, ctx);
  }
}
