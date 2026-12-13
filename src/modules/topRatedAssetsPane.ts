import type { TopRatedAssetsResponse } from '../types/api.ts';
import { escapeHtml, renderPaneLoadingProgress } from '../utils/formatters.ts';
import { renderAssetStatusList, type OpenResolveDisjointModalFn } from './assetStatusList.ts';

let topRatedExpanded = false;
let topRatedLoaded = false;
let isFetchingTopRated = false;
let topRatedFilter: 'all' | 'assigned' | 'subevent' | 'umbrella_only' | 'unassigned' = 'all';
let topRatedPipelineFilter: 'all' | 'v4' | 'non_v4' | 'v3' | 'non_v3' = 'all';
let topRatedStageFilter: 'all' | 'M500' | 'non_M500' = 'all';
let topRatedLimit = 100;
let topRatedSearchQuery = '';
let topRatedSearchTimer: number | null = null;
let lastTopRatedData: TopRatedAssetsResponse | null = null;

let topRatedOpenResolveDisjointModal: OpenResolveDisjointModalFn | null = null;

let topRatedFocusGroupingByName: ((momentName: string) => void) | null = null;
let topRatedOnRefreshGroupings: (() => Promise<void> | void) | null = null;

export function setupTopRatedAssetsPane(
  openResolveDisjointModal?: (
    momentName: string,
    suggestedTarget?: string,
    options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
  ) => Promise<void>,
  focusUnifiedGroupingByName?: (momentName: string) => void,
  onRefreshGroupings?: (() => Promise<void> | void) | null
): void {
  topRatedOpenResolveDisjointModal = openResolveDisjointModal || null;
  topRatedFocusGroupingByName = focusUnifiedGroupingByName || null;
  topRatedOnRefreshGroupings = onRefreshGroupings || null;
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
  let stopProg = () => {};
  if (listEl) {
    if (!lastTopRatedData) {
      stopProg = renderPaneLoadingProgress(listEl, 'Querying ranked assets & organizer assignments...', 98399);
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
    stopProg();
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
  renderAssetStatusList({
    listEl,
    items: data.assets || [],
    emptyMessage: 'No ranked assets match the active filter/search.',
    groupLabel: 'Top Rated Assets',
    singleAssetPreview: true,
    openResolveDisjointModal: topRatedOpenResolveDisjointModal,
    focusGroupingByName: topRatedFocusGroupingByName,
    onRefresh: () => {
      void fetchTopRatedAssets(true).then(() => {
        if (topRatedOnRefreshGroupings) void topRatedOnRefreshGroupings();
      });
    },
  });
}
