import type { NextUnfeaturedAssetSummary, TopRatedAssetsResponse } from '../types/api.ts';
import { escapeHtml, renderPaneLoadingProgress } from '../utils/formatters.ts';
import { renderAssetStatusList, type OpenResolveDisjointModalFn } from './assetStatusList.ts';
import {
  type PersonalOutboxBarIds,
  refreshPersonalOutboxBar,
  wirePersonalOutboxBar,
} from './personalOutboxBar.ts';

const TOP_RATED_PERSONAL_BAR_IDS: PersonalOutboxBarIds = {
  barId: 'top-rated-personal-outbox-bar',
  pillId: 'top-rated-personal-outbox-pill',
  openBtnId: 'btn-top-rated-open-personal-outbox',
  pushBtnId: 'btn-top-rated-push-mbp',
  reconcileBtnId: 'btn-top-rated-reconcile-personal',
};

let topRatedExpanded = false;
let topRatedLoaded = false;
let isFetchingTopRated = false;
let topRatedFilter: 'all' | 'assigned' | 'subevent' | 'umbrella_only' | 'unassigned' = 'all';
let topRatedPipelineFilter: 'all' | 'v4' | 'personal' | 'non_v4' | 'v3' | 'non_v3' = 'all';
let topRatedStageFilter: 'all' | 'M500' | 'non_M500' = 'all';
let topRatedLimit = 100;
let topRatedSearchQuery = '';
let topRatedSearchTimer: number | null = null;
let lastTopRatedData: TopRatedAssetsResponse | null = null;
let currentNextUnfeatured: NextUnfeaturedAssetSummary | null = null;
let nextUnfeaturedLoaded = false;

let topRatedOpenResolveDisjointModal: OpenResolveDisjointModalFn | null = null;

let topRatedFocusGroupingByName: ((momentName: string) => void) | null = null;
let topRatedOnRefreshGroupings: (() => Promise<void> | void) | null = null;

export function setupTopRatedAssetsPane(
  openResolveDisjointModal?: (
    momentName: string,
    suggestedTarget?: string,
    options?: {
      assetIds?: string[];
      isUnassignedCluster?: boolean;
      isHistoricalMoment?: boolean;
      isCurateM200?: boolean;
      defaultTimeframeDays?: number;
    }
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

  document.getElementById('btn-top-rated-next-unfeatured')?.addEventListener('click', () => {
    void jumpToNextUnfeaturedAsset();
  });

  wirePersonalOutboxBar(TOP_RATED_PERSONAL_BAR_IDS, {
    isExpanded: () => topRatedExpanded,
    onAfterMutation: async () => {
      await fetchTopRatedAssets(true);
      if (topRatedOnRefreshGroupings) void topRatedOnRefreshGroupings();
    },
  });
}

export async function refreshPersonalOutboxSummary(forceProbe = false): Promise<void> {
  await refreshPersonalOutboxBar(TOP_RATED_PERSONAL_BAR_IDS, topRatedExpanded, forceProbe);
}

function syncTopRatedPaneVisibility(): void {
  const bodyEl = document.getElementById('top-rated-assets-body');
  const toggleBtn = document.getElementById('btn-toggle-top-rated-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-top-rated') as HTMLButtonElement | null;
  if (bodyEl) bodyEl.style.display = topRatedExpanded ? 'flex' : 'none';
  if (toggleBtn) toggleBtn.textContent = topRatedExpanded ? '▴ Collapse' : '▾ Expand Top Rated';
  if (refreshBtn) refreshBtn.style.display = topRatedExpanded ? 'inline-flex' : 'none';
  if (topRatedExpanded) void refreshPersonalOutboxSummary();
}

let topRatedAbortCtrl: AbortController | null = null;

function renderNextUnfeaturedBadge(nextAsset: NextUnfeaturedAssetSummary | null, loaded: boolean): void {
  const btn = document.getElementById('btn-top-rated-next-unfeatured') as HTMLButtonElement | null;
  currentNextUnfeatured = nextAsset;
  if (!btn) return;
  if (nextAsset) {
    btn.style.display = 'inline-flex';
    btn.disabled = false;
    btn.className = 'badge badge-xs badge-purple font-mono';
    btn.textContent = `⏭️ Next: #${nextAsset.rank} · ${nextAsset.original_filename} · ⭐ ${nextAsset.score_normalized.toFixed(4)}`;
    const tipParts = [
      `First ranked asset not yet Featured or completed in v4 pipeline`,
      `Position: #${nextAsset.rank}`,
      `Asset: ${nextAsset.original_filename}`,
      `Score: ${nextAsset.score_normalized.toFixed(4)}`,
      nextAsset.moment_name ? `Moment: ${nextAsset.moment_name}` : '',
      nextAsset.pipeline_label ? `Current Pipeline: ${nextAsset.pipeline_label}` : '',
      `Click to jump to this asset in Top Rated Assets`,
    ].filter(Boolean);
    btn.title = tipParts.join('\n');
  } else if (loaded) {
    btn.style.display = 'inline-flex';
    btn.disabled = true;
    btn.className = 'badge badge-xs badge-green font-mono';
    btn.textContent = '✅ All v4 Featured';
    btn.title = 'All ranked assets are already Featured in v4 or routed to Personal';
  } else {
    btn.style.display = 'none';
  }
}

export async function refreshTopRatedNextUnfeatured(refresh = false): Promise<void> {
  if (!refresh && (topRatedLoaded || nextUnfeaturedLoaded)) return;
  try {
    const res = await fetch(`/api/media/planner/top-rated-next-unfeatured?refresh=${refresh ? 'true' : 'false'}`);
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      nextUnfeaturedLoaded = true;
      renderNextUnfeaturedBadge(data.next_unfeatured_asset ?? null, true);
    }
  } catch {
    // non-fatal
  }
}

async function jumpToNextUnfeaturedAsset(): Promise<void> {
  const target = currentNextUnfeatured;
  if (!target) return;

  if (!topRatedExpanded) {
    topRatedExpanded = true;
    syncTopRatedPaneVisibility();
  }

  let filtersReset = false;
  if (topRatedFilter !== 'all') {
    topRatedFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.top-rated-filter-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.trFilter === 'all');
    });
    filtersReset = true;
  }
  if (topRatedPipelineFilter !== 'all' && topRatedPipelineFilter !== 'non_v4') {
    topRatedPipelineFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.top-rated-pipeline-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.trPipeline === 'all');
    });
    filtersReset = true;
  }
  if (topRatedStageFilter !== 'all') {
    topRatedStageFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.top-rated-stage-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.trStage === 'all');
    });
    filtersReset = true;
  }
  if (topRatedSearchQuery !== '') {
    topRatedSearchQuery = '';
    const searchInp = document.getElementById('top-rated-search-input') as HTMLInputElement | null;
    if (searchInp) searchInp.value = '';
    filtersReset = true;
  }

  let neededOffset = 0;
  if (target.rank <= 500) {
    if (topRatedLimit < target.rank) {
      const nextLimit = [50, 100, 250, 500].find(l => l >= target.rank) || 500;
      topRatedLimit = nextLimit;
      const limitSel = document.getElementById('top-rated-limit-select') as HTMLSelectElement | null;
      if (limitSel) limitSel.value = String(nextLimit);
    }
    neededOffset = 0;
  } else {
    neededOffset = Math.max(0, target.rank - 10);
  }

  const findTargetRow = (): HTMLElement | undefined => {
    const listEl = document.getElementById('top-rated-assets-list');
    if (!listEl) return undefined;
    return Array.from(listEl.querySelectorAll<HTMLElement>('.publish-asset-row')).find(
      el => el.dataset.assetId === target.asset_id
    );
  };

  let row = filtersReset || !topRatedLoaded ? undefined : findTargetRow();
  if (!row) {
    await fetchTopRatedAssets(false, neededOffset);
    row = findTargetRow();
  }
  if (row) {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevBorder = row.style.borderColor;
    const prevShadow = row.style.boxShadow;
    row.style.borderColor = '#a855f7';
    row.style.boxShadow = '0 0 0 2px rgba(168, 85, 247, 0.8), 0 0 18px rgba(168, 85, 247, 0.35)';
    window.setTimeout(() => {
      row!.style.borderColor = prevBorder;
      row!.style.boxShadow = prevShadow;
    }, 2400);
  }
}

export async function fetchTopRatedAssets(refresh = false, offset = 0): Promise<void> {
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
      offset: String(Math.max(0, offset)),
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
    void refreshPersonalOutboxSummary();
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

export function refreshTopRatedAssetsIfActive(): void {
  void refreshPersonalOutboxSummary();
  if (topRatedExpanded || topRatedLoaded) {
    void fetchTopRatedAssets(true);
  } else if (nextUnfeaturedLoaded) {
    void refreshTopRatedNextUnfeatured(true);
  }
}

export function renderTopRatedAssets(data: TopRatedAssetsResponse): void {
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
    nextUnfeaturedLoaded = true;
    renderNextUnfeaturedBadge(s.next_unfeatured_asset ?? null, true);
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
