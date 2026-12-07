import type { TopRatedAssetStatusItem, TopRatedAssetsResponse } from '../types/api.ts';
import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

let topRatedExpanded = false;
let topRatedLoaded = false;
let isFetchingTopRated = false;
let topRatedFilter: 'all' | 'assigned' | 'subevent' | 'umbrella_only' | 'unassigned' = 'all';
let topRatedPipelineFilter: 'all' | 'v3' | 'non_v3' = 'all';
let topRatedStageFilter: 'all' | 'M500' | 'non_M500' = 'all';
let topRatedLimit = 100;
let topRatedSearchQuery = '';
let topRatedSearchTimer: number | null = null;
let lastTopRatedData: TopRatedAssetsResponse | null = null;

let topRatedOpenResolveDisjointModal:
  | ((
      momentName: string,
      suggestedTarget?: string,
      options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
    ) => Promise<void>)
  | null = null;

let topRatedFocusGroupingByName: ((momentName: string) => void) | null = null;

export function setupTopRatedAssetsPane(
  openResolveDisjointModal?: (
    momentName: string,
    suggestedTarget?: string,
    options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
  ) => Promise<void>,
  focusUnifiedGroupingByName?: (momentName: string) => void
): void {
  topRatedOpenResolveDisjointModal = openResolveDisjointModal || null;
  topRatedFocusGroupingByName = focusUnifiedGroupingByName || null;
  const toggleBtn = document.getElementById('btn-toggle-top-rated-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-top-rated') as HTMLButtonElement | null;
  const limitSel = document.getElementById('top-rated-limit-select') as HTMLSelectElement | null;
  const searchInp = document.getElementById('top-rated-search-input') as HTMLInputElement | null;

  toggleBtn?.addEventListener('click', () => {
    topRatedExpanded = !topRatedExpanded;
    syncTopRatedPaneVisibility();
    if (topRatedExpanded && !topRatedLoaded && !isFetchingTopRated) {
      void fetchTopRatedAssets(false);
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void fetchTopRatedAssets(true);
  });

  document.querySelectorAll<HTMLButtonElement>('.top-rated-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.trFilter || 'all') as typeof topRatedFilter;
      topRatedFilter = f;
      document.querySelectorAll<HTMLButtonElement>('.top-rated-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.trFilter === f);
      });
      void fetchTopRatedAssets(false);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.top-rated-pipeline-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = (btn.dataset.trPipeline || 'all') as typeof topRatedPipelineFilter;
      topRatedPipelineFilter = p;
      document.querySelectorAll<HTMLButtonElement>('.top-rated-pipeline-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.trPipeline === p);
      });
      void fetchTopRatedAssets(false);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.top-rated-stage-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = (btn.dataset.trStage || 'all') as typeof topRatedStageFilter;
      topRatedStageFilter = s;
      document.querySelectorAll<HTMLButtonElement>('.top-rated-stage-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.trStage === s);
      });
      void fetchTopRatedAssets(false);
    });
  });

  limitSel?.addEventListener('change', () => {
    topRatedLimit = Number(limitSel.value || '100') || 100;
    void fetchTopRatedAssets(false);
  });

  searchInp?.addEventListener('input', () => {
    topRatedSearchQuery = (searchInp.value || '').trim();
    if (topRatedSearchTimer !== null) window.clearTimeout(topRatedSearchTimer);
    topRatedSearchTimer = window.setTimeout(() => {
      void fetchTopRatedAssets(false);
    }, 220);
  });
}

function syncTopRatedPaneVisibility(): void {
  const bodyEl = document.getElementById('top-rated-assets-body');
  const toggleBtn = document.getElementById('btn-toggle-top-rated-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-top-rated') as HTMLButtonElement | null;
  if (bodyEl) bodyEl.style.display = topRatedExpanded ? 'flex' : 'none';
  if (toggleBtn) toggleBtn.textContent = topRatedExpanded ? '▴ Collapse' : '▾ Expand Top Rated';
  if (refreshBtn) refreshBtn.style.display = topRatedExpanded ? 'inline-flex' : 'none';
}

let topRatedAbortCtrl: AbortController | null = null;

export async function fetchTopRatedAssets(refresh = false): Promise<void> {
  topRatedAbortCtrl?.abort();
  const ctrl = new AbortController();
  topRatedAbortCtrl = ctrl;

  const listEl = document.getElementById('top-rated-assets-list');
  const totalBadge = document.getElementById('top-rated-badge-total');
  const visPill = document.getElementById('top-rated-visible-pill');
  isFetchingTopRated = true;
  if (listEl) {
    if (!lastTopRatedData) {
      listEl.innerHTML =
        '<div class="text-center text-muted font-mono" style="padding: 1.5rem; font-size: 0.76rem;">Querying ranked assets &amp; organizer assignments...</div>';
    } else {
      listEl.style.transition = 'opacity 120ms ease';
      listEl.style.opacity = '0.42';
      listEl.style.pointerEvents = 'none';
    }
  }
  if (visPill) visPill.textContent = '⏳ Querying...';
  if (totalBadge && refresh) totalBadge.textContent = 'Refreshing...';

  try {
    const qs = new URLSearchParams({
      limit: String(topRatedLimit),
      offset: '0',
      filter_status: topRatedFilter,
      pipeline_filter: topRatedPipelineFilter,
      stage_filter: topRatedStageFilter,
      search: topRatedSearchQuery,
      refresh: refresh ? 'true' : 'false',
    });
    const res = await fetch(`/api/media/planner/top-rated-assets?${qs.toString()}`, {
      signal: ctrl.signal,
    });
    const data: TopRatedAssetsResponse = await res.json();
    if (ctrl.signal.aborted) return;
    if (!res.ok || !data.ok) {
      if (listEl) {
        listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.25rem;">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    lastTopRatedData = data;
    topRatedLoaded = true;
    renderTopRatedAssets(data);
  } catch (err: any) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
    if (listEl) {
      listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.25rem;">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  } finally {
    if (topRatedAbortCtrl === ctrl) {
      isFetchingTopRated = false;
      if (listEl) {
        listEl.style.opacity = '';
        listEl.style.pointerEvents = '';
      }
    }
  }
}

function renderTopRatedAssets(data: TopRatedAssetsResponse): void {
  const listEl = document.getElementById('top-rated-assets-list');
  const totalBadge = document.getElementById('top-rated-badge-total');
  const assBadge = document.getElementById('top-rated-badge-assigned');
  const subBadge = document.getElementById('top-rated-badge-subevent');
  const unassBadge = document.getElementById('top-rated-badge-unassigned');
  const visPill = document.getElementById('top-rated-visible-pill');

  const s = data.summary;
  if (s) {
    if (totalBadge) totalBadge.textContent = `${s.total_ranked.toLocaleString()} ranked`;
    if (assBadge) {
      assBadge.style.display = 'inline-flex';
      assBadge.textContent = `✅ ${s.assigned_count.toLocaleString()} assigned`;
    }
    if (subBadge) {
      subBadge.style.display = 'inline-flex';
      subBadge.textContent = `🌿 ${s.subevent_count.toLocaleString()} subevent`;
    }
    if (unassBadge) {
      unassBadge.style.display = 'inline-flex';
      unassBadge.textContent = `⚠️ ${s.unassigned_count.toLocaleString()} unassigned`;
    }
    if (visPill) {
      const items = data.assets || [];
      visPill.textContent = `${items.length} of ${s.filtered_total.toLocaleString()} shown`;
    }
  }

  if (!listEl) return;
  const items: TopRatedAssetStatusItem[] = data.assets || [];
  if (!items.length) {
    listEl.innerHTML =
      '<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.76rem;">No ranked assets match the active filter/search.</div>';
    return;
  }

  const groupIds = items.map(x => x.asset_id).filter(Boolean);
  items.forEach(a => {
    if (!a.asset_id) return;
    candidateAssetMeta.set(a.asset_id, {
      asset_id: a.asset_id,
      filename: a.original_filename,
      original_filename: a.original_filename,
      camera_model: a.device || 'Library',
      primary_owner: '',
      month: a.month || (a.date_created_utc || '').slice(0, 7),
      date_created_utc: a.date_created_utc || '',
      capture_timestamp: a.date_created_utc || '',
      file_size_bytes: 0,
      bytes: 0,
      file_size_mb: 0,
      score_normalized: a.score_normalized,
      score_quartile: '',
      assigned_moment: a.subevent || a.organizer_moment_name || a.moment_name || '',
      media_type: /\.(mov|mp4|m4v|avi|mpg)$/i.test(a.original_filename) ? 'video' : 'photo',
      duration_sec: 0,
      width: 0,
      height: 0,
      fps: 0,
    });
  });

  listEl.innerHTML = items
    .map(a => {
      const hasSub = Boolean(a.subevent);
      const hasUmb = Boolean(a.umbrella_event);
      const eventName = a.organizer_moment_name || a.moment_name || '';
      const hasEvent = Boolean(eventName);

      const umbPill = hasUmb
        ? `<button type="button" class="badge badge-xs badge-cyan font-mono btn-focus-moment-pill" data-moment-name="${escapeHtml(a.umbrella_event || '')}" title="Filter Unified Groupings Explorer to Umbrella Event '${escapeHtml(a.umbrella_event || '')}'" style="cursor: pointer; border: none;">☂️ ${escapeHtml(a.umbrella_event || '')}</button>`
        : '';
      const subPill = hasSub
        ? `<button type="button" class="badge badge-xs badge-purple font-mono btn-focus-moment-pill" data-moment-name="${escapeHtml(a.subevent || '')}" title="Filter Unified Groupings Explorer to Subevent '${escapeHtml(a.subevent || '')}'" style="cursor: pointer; border: none;">🌿 ${escapeHtml(a.subevent || '')}</button>`
        : '';
      const evPill =
        hasEvent && a.moment_name !== a.subevent
          ? `<button type="button" class="badge badge-xs badge-blue font-mono btn-focus-moment-pill" data-moment-name="${escapeHtml(eventName)}" title="Filter Unified Groupings Explorer to Event / Moment '${escapeHtml(eventName)}'" style="cursor: pointer; border: none;">🏷️ ${escapeHtml(eventName)}</button>`
          : '';
      const statusPill = a.organizer_moment_status
        ? `<span class="badge badge-xs ${
            a.organizer_moment_status.startsWith('M500')
              ? 'badge-green'
              : a.organizer_moment_status.startsWith('M400')
                ? 'badge-purple'
                : 'badge-amber'
          } font-mono">${escapeHtml(a.organizer_moment_status)}</span>`
        : '';
      const unassignedPill =
        !hasEvent && !hasSub && !hasUmb
          ? '<span class="badge badge-xs badge-red font-mono">⚠️ Unassigned</span>'
          : '';
      const tagMomentBtn =
        !hasEvent && !hasSub && !hasUmb && topRatedOpenResolveDisjointModal
          ? `<button type="button" class="btn btn-xs btn-cyan btn-tag-unassigned-top-rated" data-asset-id="${escapeHtml(a.asset_id)}" data-filename="${escapeHtml(a.original_filename)}" data-date="${escapeHtml((a.date_created_utc || '').slice(0, 10))}" title="Open Moment Tagging dialog for this asset and nearby unassigned assets" style="padding: 0.1rem 0.45rem; font-size: 0.67rem;">🏷️ Tag Moment</button>`
          : '';
      const orgFolders = a.media_organizer_folders
        ? `<span class="font-mono text-muted" style="font-size: 0.67rem;" title="${escapeHtml(a.media_organizer_folders)}">⚡ ${escapeHtml(a.media_organizer_folders)}</span>`
        : '';
      const pipelinePill = a.pipeline_version
        ? a.pipeline_version === 'v1'
          ? `<span class="badge badge-xs badge-amber font-mono" title="Legacy v1 (All-Media Library) pipeline — needs re-curation &amp; republishing">⚠️ v1 · All-Media</span>`
          : a.pipeline_version === 'v2'
            ? `<span class="badge badge-xs badge-blue font-mono" title="v2 (Media Organizer Photos Library) pipeline">📦 v2 · Media Organizer Lib</span>`
            : `<span class="badge badge-xs badge-green font-mono" title="v3 (Media Organizer DB-first) pipeline">🗄️ v3 · Media Organizer DB</span>`
        : '';
      const thirdLineHtml =
        pipelinePill || orgFolders
          ? `<div style="margin-top: 0.12rem; display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">${pipelinePill}${orgFolders}</div>`
          : '';

      return `
        <div class="publish-asset-row${hasEvent || hasSub || hasUmb ? ' is-selected' : ' is-unselected-grey'}">
          <div class="publish-asset-left">
            <button type="button" class="disjoint-row-thumb-btn btn-preview-top-rated-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Asset Preview" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${a.rank} · ${escapeHtml(a.original_filename)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                <span class="font-mono text-amber" style="font-size: 0.7rem; font-weight: 700;">⭐ ${a.score_normalized.toFixed(4)}</span>
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(a.date_created_utc)}</span>
                ${a.device ? `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(a.device)}</span>` : ''}
                ${statusPill}
                ${umbPill}
                ${subPill}
                ${evPill}
                ${unassignedPill}
                ${tagMomentBtn}
              </div>
              ${thirdLineHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLButtonElement>('.btn-preview-top-rated-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (aid) {
        openCleanupPreviewModal(aid, {
          assetIds: groupIds,
          groupLabel: 'Top Rated Assets',
          hideMarkRemoved: true,
        });
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-focus-moment-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.dataset.momentName || '';
      if (mName && topRatedFocusGroupingByName) {
        topRatedFocusGroupingByName(mName);
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-tag-unassigned-top-rated').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.assetId || '';
      const fn = btn.dataset.filename || '';
      const dt = btn.dataset.date || 'Event';
      if (!aid || !topRatedOpenResolveDisjointModal) return;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '🏷️ Finding nearby...';
      try {
        const qs = new URLSearchParams({ asset_id: aid, hours: '24' });
        const res = await fetch(`/api/media/planner/unassigned-nearby?${qs.toString()}`);
        const d = await res.json();
        const assetIds: string[] = Array.isArray(d?.asset_ids) && d.asset_ids.length ? d.asset_ids : [aid];
        const title = d?.suggested_title || `Unassigned ${dt} (${fn || aid.slice(0, 8)})`;
        await topRatedOpenResolveDisjointModal(title, '', {
          assetIds,
          isUnassignedCluster: true,
        });
      } catch {
        await topRatedOpenResolveDisjointModal(`Unassigned ${dt} (${fn || aid.slice(0, 8)})`, '', {
          assetIds: [aid],
          isUnassignedCluster: true,
        });
      } finally {
        btn.disabled = false;
        if (origText) btn.textContent = origText;
      }
    });
  });
}
