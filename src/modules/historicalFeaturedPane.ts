import type { NextUnfeaturedAssetSummary, TopRatedAssetsResponse } from '../types/api.ts';
import { escapeHtml, renderPaneLoadingProgress } from '../utils/formatters.ts';
import { renderAssetStatusList, type OpenResolveDisjointModalFn } from './assetStatusList.ts';

let histFeatExpanded = false;
let histFeatLoaded = false;
let histFeatAbortCtrl: AbortController | null = null;
let histFeatFilter: 'all' | 'assigned' | 'subevent' | 'umbrella_only' | 'unassigned' = 'all';
let histFeatFolderFilter: 'all' | 'historical_featured' | 'people_selection' = 'all';
let histFeatSearchQuery = '';
let histFeatSearchTimer: number | null = null;
let lastHistFeatData: TopRatedAssetsResponse | null = null;
let currentNextHistUnpublished: NextUnfeaturedAssetSummary | null = null;
let histNextUnpublishedLoaded = false;

let histFeatOpenResolveDisjointModal: OpenResolveDisjointModalFn | null = null;
let histFeatFocusGroupingByName: ((momentName: string) => void) | null = null;
let histFeatOnRefreshGroupings: (() => Promise<void> | void) | null = null;

export function setupHistoricalFeaturedPane(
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
  histFeatOpenResolveDisjointModal = openResolveDisjointModal || null;
  histFeatFocusGroupingByName = focusUnifiedGroupingByName || null;
  histFeatOnRefreshGroupings = onRefreshGroupings || null;

  const toggleBtn = document.getElementById('btn-toggle-historical-featured-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-historical-featured') as HTMLButtonElement | null;
  const searchInp = document.getElementById('historical-featured-search-input') as HTMLInputElement | null;

  toggleBtn?.addEventListener('click', () => {
    histFeatExpanded = !histFeatExpanded;
    syncHistoricalFeaturedVisibility();
    if (histFeatExpanded && !histFeatLoaded) {
      void fetchHistoricalFeaturedAssets(false);
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void fetchHistoricalFeaturedAssets(true);
  });

  document.getElementById('btn-historical-featured-next-unpublished')?.addEventListener('click', () => {
    void jumpToNextHistoricalFeaturedAsset();
  });

  document.querySelectorAll<HTMLButtonElement>('.hist-feat-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.hfFilter || 'all') as typeof histFeatFilter;
      histFeatFilter = f;
      document.querySelectorAll<HTMLButtonElement>('.hist-feat-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.hfFilter === f);
      });
      void fetchHistoricalFeaturedAssets(false);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.hist-feat-folder-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const fld = (btn.dataset.hfFolder || 'all') as typeof histFeatFolderFilter;
      histFeatFolderFilter = fld;
      document.querySelectorAll<HTMLButtonElement>('.hist-feat-folder-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.hfFolder === fld);
      });
      void fetchHistoricalFeaturedAssets(false);
    });
  });

  searchInp?.addEventListener('input', () => {
    histFeatSearchQuery = (searchInp.value || '').trim();
    if (histFeatSearchTimer !== null) window.clearTimeout(histFeatSearchTimer);
    histFeatSearchTimer = window.setTimeout(() => {
      void fetchHistoricalFeaturedAssets(false);
    }, 200);
  });
}

function syncHistoricalFeaturedVisibility(): void {
  const bodyEl = document.getElementById('historical-featured-body');
  const toggleBtn = document.getElementById('btn-toggle-historical-featured-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-historical-featured') as HTMLButtonElement | null;
  if (bodyEl) bodyEl.style.display = histFeatExpanded ? 'flex' : 'none';
  if (toggleBtn) toggleBtn.textContent = histFeatExpanded ? '▴ Collapse' : '▾ Expand Featured & People';
  if (refreshBtn) refreshBtn.style.display = histFeatExpanded ? 'inline-flex' : 'none';
}

function renderNextHistoricalUnpublishedBadge(
  nextAsset: NextUnfeaturedAssetSummary | null,
  loaded: boolean
): void {
  const btn = document.getElementById('btn-historical-featured-next-unpublished') as HTMLButtonElement | null;
  currentNextHistUnpublished = nextAsset;
  if (!btn) return;
  if (nextAsset) {
    const fldsLc = (nextAsset.featured_folders || []).map(f => f.toLowerCase());
    const hasHist = fldsLc.includes('historical featured photos');
    const hasPeople = fldsLc.includes('people selection');
    const folderTag =
      hasHist && hasPeople
        ? '🏛️+👥'
        : hasPeople
          ? '👥 People'
          : hasHist
            ? '🏛️ Featured'
            : '';
    btn.style.display = 'inline-flex';
    btn.disabled = false;
    btn.className = 'badge badge-xs badge-blue font-mono';
    btn.textContent = `⏭️ Next: #${nextAsset.rank} · ${nextAsset.original_filename} · ⭐ ${nextAsset.score_normalized.toFixed(4)}${folderTag ? ` · ${folderTag}` : ''}`;
    btn.title = [
      `First unpublished asset in Historical Featured Photos or People Selection`,
      `Position: #${nextAsset.rank}`,
      `Asset: ${nextAsset.original_filename}`,
      `Score: ${nextAsset.score_normalized.toFixed(4)}`,
      (nextAsset.featured_folders || []).length
        ? `Folder(s): ${(nextAsset.featured_folders || []).join(', ')}`
        : '',
      nextAsset.moment_name ? `Moment: ${nextAsset.moment_name}` : '',
      nextAsset.pipeline_label ? `Current Pipeline: ${nextAsset.pipeline_label}` : '',
      `Click to jump to this asset in Historical Featured Photos & People Selection`,
    ]
      .filter(Boolean)
      .join('\n');
  } else if (loaded) {
    btn.style.display = 'inline-flex';
    btn.disabled = true;
    btn.className = 'badge badge-xs badge-green font-mono';
    btn.textContent = '✅ All Published';
    btn.title = 'All assets in Historical Featured Photos & People Selection are published or routed';
  } else {
    btn.style.display = 'none';
  }
}

export async function refreshHistoricalFeaturedNextUnpublished(refresh = false): Promise<void> {
  if (!refresh && (histFeatLoaded || histNextUnpublishedLoaded)) return;
  try {
    const res = await fetch(
      `/api/media/planner/historical-featured-next-unpublished?refresh=${refresh ? 'true' : 'false'}`
    );
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      histNextUnpublishedLoaded = true;
      renderNextHistoricalUnpublishedBadge(data.next_unfeatured_asset ?? null, true);
    }
  } catch {
    // non-fatal
  }
}

export function refreshHistoricalFeaturedIfActive(): void {
  if (histFeatExpanded || histFeatLoaded) {
    void fetchHistoricalFeaturedAssets(true);
  } else if (histNextUnpublishedLoaded) {
    void refreshHistoricalFeaturedNextUnpublished(true);
  }
}

async function jumpToNextHistoricalFeaturedAsset(): Promise<void> {
  const target = currentNextHistUnpublished;
  if (!target) return;

  if (!histFeatExpanded) {
    histFeatExpanded = true;
    syncHistoricalFeaturedVisibility();
  }

  let filtersReset = false;
  if (histFeatFilter !== 'all') {
    histFeatFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.hist-feat-filter-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.hfFilter === 'all');
    });
    filtersReset = true;
  }
  if (histFeatFolderFilter !== 'all') {
    histFeatFolderFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.hist-feat-folder-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.hfFolder === 'all');
    });
    filtersReset = true;
  }
  if (histFeatSearchQuery !== '') {
    histFeatSearchQuery = '';
    const searchInp = document.getElementById('historical-featured-search-input') as HTMLInputElement | null;
    if (searchInp) searchInp.value = '';
    filtersReset = true;
  }

  const findTargetRow = (): HTMLElement | undefined => {
    const listEl = document.getElementById('historical-featured-list');
    if (!listEl) return undefined;
    return Array.from(listEl.querySelectorAll<HTMLElement>('.publish-asset-row')).find(
      el => el.dataset.assetId === target.asset_id
    );
  };

  let row = filtersReset || !histFeatLoaded ? undefined : findTargetRow();
  if (!row) {
    await fetchHistoricalFeaturedAssets(false);
    row = findTargetRow();
  }
  if (row) {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevBorder = row.style.borderColor;
    const prevShadow = row.style.boxShadow;
    row.style.borderColor = '#3b82f6';
    row.style.boxShadow = '0 0 0 2px rgba(59, 130, 246, 0.85), 0 0 18px rgba(59, 130, 246, 0.35)';
    window.setTimeout(() => {
      row!.style.borderColor = prevBorder;
      row!.style.boxShadow = prevShadow;
    }, 2400);
  }
}

export async function fetchHistoricalFeaturedAssets(refresh = false): Promise<void> {
  histFeatAbortCtrl?.abort();
  const ctrl = new AbortController();
  histFeatAbortCtrl = ctrl;

  const listEl = document.getElementById('historical-featured-list');
  const totalBadge = document.getElementById('historical-featured-badge-total');
  const visPill = document.getElementById('historical-featured-visible-pill');

  let stopProg = () => {};
  if (listEl) {
    if (!lastHistFeatData) {
      stopProg = renderPaneLoadingProgress(listEl, 'Loading Historical Featured Photos & Event status...', 1500);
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
      filter_status: histFeatFilter,
      folder_filter: histFeatFolderFilter,
      search: histFeatSearchQuery,
      refresh: refresh ? 'true' : 'false',
    });
    const res = await fetch(`/api/media/planner/historical-featured-assets?${qs.toString()}`, {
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
    lastHistFeatData = data;
    histFeatLoaded = true;
    renderHistoricalFeaturedAssets(data);
  } catch (err: any) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
    if (listEl) {
      listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.25rem;">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  } finally {
    stopProg();
    if (histFeatAbortCtrl === ctrl) {
      if (listEl) {
        listEl.style.opacity = '';
        listEl.style.pointerEvents = '';
      }
    }
  }
}

function renderHistoricalFeaturedAssets(data: TopRatedAssetsResponse): void {
  const listEl = document.getElementById('historical-featured-list');
  const totalBadge = document.getElementById('historical-featured-badge-total');
  const assBadge = document.getElementById('historical-featured-badge-assigned');
  const subBadge = document.getElementById('historical-featured-badge-subevent');
  const unassBadge = document.getElementById('historical-featured-badge-unassigned');
  const visPill = document.getElementById('historical-featured-visible-pill');

  const s = data.summary;
  if (s) {
    if (totalBadge) totalBadge.textContent = `${s.total_ranked.toLocaleString()} featured`;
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
      visPill.textContent = `${(data.assets || []).length.toLocaleString()} of ${s.filtered_total.toLocaleString()} shown`;
    }
    histNextUnpublishedLoaded = true;
    renderNextHistoricalUnpublishedBadge(s.next_unfeatured_asset ?? null, true);
  }

  if (!listEl) return;
  renderAssetStatusList({
    listEl,
    items: data.assets || [],
    emptyMessage: 'No Historical Featured Photos / People Selection assets match the active filter/search.',
    groupLabel: 'Historical Featured Photos & People Selection',
    showFeaturedFolders: true,
    openResolveDisjointModal: histFeatOpenResolveDisjointModal,
    focusGroupingByName: histFeatFocusGroupingByName,
    onRefresh: () => {
      void fetchHistoricalFeaturedAssets(true).then(() => {
        if (histFeatOnRefreshGroupings) void histFeatOnRefreshGroupings();
      });
    },
  });
}
