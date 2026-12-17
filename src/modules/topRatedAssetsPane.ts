import type { TopRatedAssetsResponse } from '../types/api.ts';
import { escapeHtml, renderPaneLoadingProgress } from '../utils/formatters.ts';
import { openPersonalOutboxFolder, renderAssetStatusList, type OpenResolveDisjointModalFn } from './assetStatusList.ts';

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

  document.getElementById('btn-top-rated-open-personal-outbox')?.addEventListener('click', () => {
    const btn = document.getElementById('btn-top-rated-open-personal-outbox') as HTMLButtonElement | null;
    void openPersonalOutboxFolder(null, btn);
  });

  document.getElementById('btn-top-rated-push-mbp')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-top-rated-push-mbp') as HTMLButtonElement | null;
    const origTxt = btn?.textContent || '🚀 Push to MBP';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ Pushing to MBP...';
    }
    try {
      const res = await fetch('/api/media/personal/push-mbp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false, dry_run: false }),
      });
      const d = await res.json();
      if (!res.ok || !d?.ok) {
        alert(`Push to MBP failed:\n\n${d?.error || `HTTP ${res.status}`}`);
        return;
      }
      const rec = d.reconcile || {};
      const lines = [
        d.stdout || 'MBP import completed.',
        rec.ok ? `DB Reconciled: ${rec.reconciled_count ?? 0} asset(s)` : '',
      ].filter(Boolean);
      alert(`✅ MBP Import Complete (${d.ssh_target}):\n\n${lines.join('\n\n')}`);
      await refreshPersonalOutboxSummary();
      await fetchTopRatedAssets(true);
      if (topRatedOnRefreshGroupings) void topRatedOnRefreshGroupings();
    } catch (err: any) {
      alert(`Network error pushing to MBP: ${err?.message || 'Unknown error'}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = origTxt;
      }
    }
  });

  document.getElementById('btn-top-rated-reconcile-personal')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-top-rated-reconcile-personal') as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      let markAll = false;
      const sumRes = await fetch('/api/media/personal/summary');
      const sumData = await sumRes.json().catch(() => null);
      if (sumData?.ok && !sumData.mbp_library_online && !sumData.receipt_pending_count && sumData.exported_count > 0) {
        markAll = window.confirm(
          `MBP Private.photoslibrary is not mounted and no new imported_receipt.json entries were found, but ${sumData.exported_count} exported asset(s) are staged.\n\nClick OK to mark all exported assets as imported into Personal (or Cancel to skip).`
        );
        if (!markAll) return;
      }
      const res = await fetch('/api/media/personal/reconcile-imported', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mark_all_exported: markAll }),
      });
      const d = await res.json();
      if (!res.ok || !d?.ok) {
        alert(`Reconcile failed: ${d?.error || `HTTP ${res.status}`}`);
        return;
      }
      const details = [
        `Total reconciled: ${d.reconciled_count ?? 0}`,
        d.seeded_from_mbp ? `Seeded from MBP Private.photoslibrary: ${d.seeded_from_mbp}` : '',
        d.updated_existing ? `Updated existing staged: ${d.updated_existing}` : '',
      ].filter(Boolean);
      alert(`Personal Library reconciliation complete.\n\n• ${details.join('\n• ')}`);
      await refreshPersonalOutboxSummary();
      await fetchTopRatedAssets(true);
      if (topRatedOnRefreshGroupings) void topRatedOnRefreshGroupings();
    } catch (err: any) {
      alert(`Network error: ${err?.message || 'Unknown error'}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

export async function refreshPersonalOutboxSummary(): Promise<void> {
  const barEl = document.getElementById('top-rated-personal-outbox-bar');
  const pillEl = document.getElementById('top-rated-personal-outbox-pill');
  const pushBtn = document.getElementById('btn-top-rated-push-mbp') as HTMLButtonElement | null;
  const recBtn = document.getElementById('btn-top-rated-reconcile-personal') as HTMLButtonElement | null;
  if (!barEl || !pillEl) return;
  try {
    const res = await fetch('/api/media/personal/summary');
    const d = await res.json();
    if (!res.ok || !d?.ok) return;
    const tot = Number(d.total_assets || 0);
    const exp = Number(d.exported_count || 0);
    const q = Number(d.queued_count || 0);
    const imp = Number(d.imported_count || 0);
    const recPend = Number(d.receipt_pending_count || 0);
    const mbpOnline = Boolean(d.mbp_library_online);
    const mbpAssets = Number(d.mbp_library_assets || 0);
    const outboxOnMbp = Boolean(d.outbox_on_mbp);
    barEl.style.display = tot > 0 || mbpOnline || topRatedExpanded ? 'flex' : 'none';
    const parts: string[] = [];
    if (exp > 0) parts.push(`${exp} staged`);
    if (q > 0) parts.push(`${q} queued`);
    if (imp > 0) parts.push(`${imp} imported`);
    pillEl.textContent = `🔒 Personal: ${parts.length ? parts.join(' · ') : '0'}`;
    pillEl.title = `Outbox: ${d.outbox_root || ''}${d.outbox_exists ? '' : ' (offline)'}\nMBP Library: ${d.mbp_library_path || ''} (${mbpOnline ? `online, ${mbpAssets} assets` : 'offline'})`;
    if (pushBtn) {
      const pendingPush = exp + q;
      pushBtn.style.display = outboxOnMbp && pendingPush > 0 ? 'inline-flex' : 'none';
      pushBtn.textContent = `🚀 Push to MBP (${pendingPush})`;
      pushBtn.title = `Run import_to_personal_photos.py on ${d.mbp_ssh_target || 'MBP'} over SSH (${pendingPush} pending) and auto-reconcile`;
    }
    if (recBtn) {
      recBtn.style.display = mbpOnline || exp > 0 || recPend > 0 ? 'inline-flex' : 'none';
      recBtn.classList.toggle('btn-green', recPend > 0 || (mbpOnline && tot === 0));
      recBtn.classList.toggle('btn-outline', recPend === 0 && !(mbpOnline && tot === 0));
      recBtn.textContent =
        recPend > 0
          ? `✅ Reconcile (${recPend})`
          : mbpOnline
            ? `✅ Sync MBP (${mbpAssets})`
            : '✅ Reconcile MBP';
      recBtn.title = mbpOnline
        ? `Scan mounted MBP Private.photoslibrary (${mbpAssets} assets at ${d.mbp_library_path || ''}) read-only and seed/reconcile matching assets in DB`
        : 'Reconcile imported_receipt.json / personal_inventory.json from Outbox';
    }
  } catch {
    // non-fatal
  }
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
