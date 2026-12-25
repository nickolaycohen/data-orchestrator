import type { NextUnfeaturedAssetSummary, TopRatedAssetsResponse } from '../types/api.ts';
import { escapeHtml, renderPaneLoadingProgress } from '../utils/formatters.ts';
import {
  renderAssetStatusList,
  type OpenResolveDisjointModalFn,
} from './assetStatusList.ts';
import {
  type PersonalOutboxBarIds,
  refreshPersonalOutboxBar,
  wirePersonalOutboxBar,
} from './personalOutboxBar.ts';
import { openV5AssetBindModal } from './v5StoryModal.ts';

const MERGED_PERSONAL_BAR_IDS: PersonalOutboxBarIds = {
  barId: 'merged-ranked-personal-outbox-bar',
  pillId: 'merged-ranked-personal-outbox-pill',
  openBtnId: 'btn-merged-ranked-open-personal-outbox',
  pushBtnId: 'btn-merged-ranked-push-mbp',
  reconcileBtnId: 'btn-merged-ranked-reconcile-personal',
};

let mergedExpanded = false;
let mergedLoaded = false;
let isFetchingMerged = false;
let mergedSort: 'score' | 'people' = 'score';
let mergedFilter: 'all' | 'assigned' | 'subevent' | 'umbrella_only' | 'unassigned' = 'all';
let mergedPipelineFilter: 'all' | 'v5' | 'non_v5' | 'v4' | 'personal' | 'non_v4' | 'v3' | 'non_v3' | 'bad_date' = 'all';
let mergedHidePersonal = true;
let mergedCollapseDups = true;
let mergedStageFilter: 'all' | 'M500' | 'non_M500' = 'all';
let mergedFaceFilter: 'all' | 'with_faces' | 'named' | 'unnamed' | 'no_faces' | 'scanned' = 'all';
let mergedPerson = '';
let mergedOrientation: 'all' | 'portrait' | 'landscape' | 'square' = 'all';
let mergedLimit = 100;
let mergedOffset = 0;
let mergedSearchQuery = '';
let mergedSearchTimer: number | null = null;
let lastMergedData: TopRatedAssetsResponse | null = null;
let currentNextUnfeatured: NextUnfeaturedAssetSummary | null = null;
let nextUnfeaturedLoaded = false;
let mergedAbortCtrl: AbortController | null = null;

let mergedOpenResolveDisjointModal: OpenResolveDisjointModalFn | null = null;
let mergedFocusGroupingByName: ((momentName: string) => void) | null = null;
let mergedOnRefreshGroupings: (() => Promise<void> | void) | null = null;

export function setupMergedRankedAssetsPane(
  openResolveDisjointModal?: OpenResolveDisjointModalFn,
  focusUnifiedGroupingByName?: (momentName: string) => void,
  onRefreshGroupings?: (() => Promise<void> | void) | null
): void {
  mergedOpenResolveDisjointModal = openResolveDisjointModal || null;
  mergedFocusGroupingByName = focusUnifiedGroupingByName || null;
  mergedOnRefreshGroupings = onRefreshGroupings || null;

  const toggleBtn = document.getElementById('btn-toggle-merged-ranked-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-merged-ranked') as HTMLButtonElement | null;
  const personSel = document.getElementById('merged-ranked-person-select') as HTMLSelectElement | null;
  const orientSel = document.getElementById('merged-ranked-orientation-select') as HTMLSelectElement | null;
  const limitSel = document.getElementById('merged-ranked-limit-select') as HTMLSelectElement | null;
  const searchInp = document.getElementById('merged-ranked-search-input') as HTMLInputElement | null;

  toggleBtn?.addEventListener('click', () => {
    mergedExpanded = !mergedExpanded;
    syncMergedPaneVisibility();
    if (mergedExpanded && !mergedLoaded && !isFetchingMerged) {
      void fetchMergedRankedAssets(false);
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void fetchMergedRankedAssets(true);
  });

  document.querySelectorAll<HTMLButtonElement>('.merged-ranked-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = btn.dataset.mrSort === 'people' ? 'people' : 'score';
      if (mergedSort === s && mergedLoaded) return;
      mergedSort = s;
      mergedOffset = 0;
      document.querySelectorAll<HTMLButtonElement>('.merged-ranked-sort-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mrSort === s);
      });
      void fetchMergedRankedAssets(false, 0);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.merged-ranked-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.mrFilter || 'all') as typeof mergedFilter;
      mergedFilter = f;
      mergedOffset = 0;
      document.querySelectorAll<HTMLButtonElement>('.merged-ranked-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mrFilter === f);
      });
      void fetchMergedRankedAssets(false, 0);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.merged-ranked-pipeline-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = (btn.dataset.mrPipeline || 'all') as typeof mergedPipelineFilter;
      mergedPipelineFilter = p;
      mergedOffset = 0;
      document.querySelectorAll<HTMLButtonElement>('.merged-ranked-pipeline-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mrPipeline === p);
      });
      const hideWrap = document.getElementById('merged-ranked-hide-personal-wrap');
      if (hideWrap) hideWrap.style.opacity = p === 'personal' ? '0.52' : '1';
      void fetchMergedRankedAssets(false, 0);
    });
  });

  const hidePersonalChk = document.getElementById('merged-ranked-hide-personal-chk') as HTMLInputElement | null;
  if (hidePersonalChk) {
    hidePersonalChk.checked = mergedHidePersonal;
    hidePersonalChk.addEventListener('change', () => {
      mergedHidePersonal = hidePersonalChk.checked;
      mergedOffset = 0;
      nextUnfeaturedLoaded = false;
      void fetchMergedRankedAssets(false, 0);
    });
  }

  const collapseDupsChk = document.getElementById('merged-ranked-collapse-dups-chk') as HTMLInputElement | null;
  if (collapseDupsChk) {
    collapseDupsChk.checked = mergedCollapseDups;
    collapseDupsChk.addEventListener('change', () => {
      mergedCollapseDups = collapseDupsChk.checked;
      mergedOffset = 0;
      void fetchMergedRankedAssets(false, 0);
    });
  }

  document.querySelectorAll<HTMLButtonElement>('.merged-ranked-stage-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = (btn.dataset.mrStage || 'all') as typeof mergedStageFilter;
      mergedStageFilter = s;
      mergedOffset = 0;
      document.querySelectorAll<HTMLButtonElement>('.merged-ranked-stage-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mrStage === s);
      });
      void fetchMergedRankedAssets(false, 0);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.merged-ranked-face-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.mrFace || 'all') as typeof mergedFaceFilter;
      mergedFaceFilter = f;
      mergedOffset = 0;
      document.querySelectorAll<HTMLButtonElement>('.merged-ranked-face-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mrFace === f);
      });
      void fetchMergedRankedAssets(false, 0);
    });
  });

  personSel?.addEventListener('change', () => {
    mergedPerson = personSel.value || '';
    mergedOffset = 0;
    void fetchMergedRankedAssets(false, 0);
  });

  orientSel?.addEventListener('change', () => {
    const v = orientSel.value;
    mergedOrientation = v === 'portrait' || v === 'landscape' || v === 'square' ? v : 'all';
    mergedOffset = 0;
    void fetchMergedRankedAssets(false, 0);
  });

  limitSel?.addEventListener('change', () => {
    mergedLimit = Number(limitSel.value || '100') || 100;
    mergedOffset = 0;
    void fetchMergedRankedAssets(false, 0);
  });

  searchInp?.addEventListener('input', () => {
    mergedSearchQuery = (searchInp.value || '').trim();
    mergedOffset = 0;
    if (mergedSearchTimer !== null) window.clearTimeout(mergedSearchTimer);
    mergedSearchTimer = window.setTimeout(() => {
      void fetchMergedRankedAssets(false, 0);
    }, 220);
  });

  document.getElementById('btn-merged-ranked-next-unfeatured')?.addEventListener('click', () => {
    void jumpToNextUnfeaturedAsset();
  });

  wirePersonalOutboxBar(MERGED_PERSONAL_BAR_IDS, {
    isExpanded: () => mergedExpanded,
    onAfterMutation: async () => {
      await fetchMergedRankedAssets(true);
      if (mergedOnRefreshGroupings) void mergedOnRefreshGroupings();
    },
  });
}

export async function refreshMergedPersonalOutboxSummary(forceProbe = false): Promise<void> {
  await refreshPersonalOutboxBar(MERGED_PERSONAL_BAR_IDS, mergedExpanded, forceProbe);
}

function syncMergedPaneVisibility(): void {
  const bodyEl = document.getElementById('merged-ranked-assets-body');
  const toggleBtn = document.getElementById('btn-toggle-merged-ranked-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-merged-ranked') as HTMLButtonElement | null;
  if (bodyEl) bodyEl.style.display = mergedExpanded ? 'flex' : 'none';
  if (toggleBtn) toggleBtn.textContent = mergedExpanded ? '▴ Collapse' : '▾ Expand Top Assets';
  if (refreshBtn) refreshBtn.style.display = mergedExpanded ? 'inline-flex' : 'none';
  if (mergedExpanded) void refreshMergedPersonalOutboxSummary();
}

function populatePersonSelect(peopleCounts: Array<{ name: string; count: number }>): void {
  const sel = document.getElementById('merged-ranked-person-select') as HTMLSelectElement | null;
  if (!sel) return;
  const current = mergedPerson;
  sel.innerHTML =
    '<option value="">All People</option>' +
    peopleCounts
      .map(
        p =>
          `<option value="${escapeHtml(p.name)}"${p.name.toLowerCase() === current.toLowerCase() ? ' selected' : ''}>${escapeHtml(p.name)} (${p.count})</option>`
      )
      .join('');
}

function renderNextUnfeaturedBadge(nextAsset: NextUnfeaturedAssetSummary | null, loaded: boolean): void {
  const btn = document.getElementById('btn-merged-ranked-next-unfeatured') as HTMLButtonElement | null;
  currentNextUnfeatured = nextAsset;
  if (!btn) return;
  if (nextAsset) {
    btn.style.display = 'inline-flex';
    btn.disabled = false;
    btn.className = 'badge badge-xs badge-purple font-mono';
    const scoreStr =
      mergedSort === 'people' && typeof nextAsset.people_rank_score === 'number'
        ? `👥 ${nextAsset.people_rank_score.toFixed(4)}`
        : `⭐ ${nextAsset.score_normalized.toFixed(4)}`;
    btn.textContent = `⏭️ Next: #${nextAsset.rank} · ${nextAsset.original_filename} · ${scoreStr}`;
    const tipParts = [
      mergedHidePersonal
        ? `First ranked asset (${mergedSort === 'people' ? 'People Rank' : 'AI Score'}) not yet Featured in v4 or routed to Personal`
        : `First ranked asset (${mergedSort === 'people' ? 'People Rank' : 'AI Score'}) not yet Featured in v4 (including Personal)`,
      `Position: #${nextAsset.rank}`,
      `Asset: ${nextAsset.original_filename}`,
      `AI Score: ${nextAsset.score_normalized.toFixed(4)}`,
      typeof nextAsset.people_rank_score === 'number'
        ? `People Rank: ${nextAsset.people_rank_score.toFixed(4)}`
        : '',
      nextAsset.recognized_people?.length ? `People: ${nextAsset.recognized_people.join(', ')}` : '',
      nextAsset.moment_name ? `Moment: ${nextAsset.moment_name}` : '',
      nextAsset.pipeline_label ? `Current Pipeline: ${nextAsset.pipeline_label}` : '',
      `Click to jump to this asset`,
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

export async function refreshMergedRankedNextUnfeatured(refresh = false): Promise<void> {
  if (!refresh && (mergedLoaded || nextUnfeaturedLoaded)) return;
  try {
    const qs = new URLSearchParams({
      refresh: refresh ? 'true' : 'false',
      sort_by: mergedSort,
      hide_personal: mergedHidePersonal ? 'true' : 'false',
    });
    const res = await fetch(`/api/media/planner/top-rated-next-unfeatured?${qs.toString()}`);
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

  if (!mergedExpanded) {
    mergedExpanded = true;
    syncMergedPaneVisibility();
  }

  let filtersReset = false;
  if (mergedFilter !== 'all') {
    mergedFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.merged-ranked-filter-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mrFilter === 'all');
    });
    filtersReset = true;
  }
  if (mergedPipelineFilter !== 'all' && mergedPipelineFilter !== 'non_v4') {
    mergedPipelineFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.merged-ranked-pipeline-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mrPipeline === 'all');
    });
    filtersReset = true;
  }
  if (mergedStageFilter !== 'all') {
    mergedStageFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.merged-ranked-stage-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mrStage === 'all');
    });
    filtersReset = true;
  }
  if (mergedFaceFilter !== 'all') {
    mergedFaceFilter = 'all';
    document.querySelectorAll<HTMLButtonElement>('.merged-ranked-face-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mrFace === 'all');
    });
    filtersReset = true;
  }
  if (mergedPerson !== '') {
    mergedPerson = '';
    const sel = document.getElementById('merged-ranked-person-select') as HTMLSelectElement | null;
    if (sel) sel.value = '';
    filtersReset = true;
  }
  if (mergedOrientation !== 'all') {
    mergedOrientation = 'all';
    const sel = document.getElementById('merged-ranked-orientation-select') as HTMLSelectElement | null;
    if (sel) sel.value = 'all';
    filtersReset = true;
  }
  if (mergedSearchQuery !== '') {
    mergedSearchQuery = '';
    const searchInp = document.getElementById('merged-ranked-search-input') as HTMLInputElement | null;
    if (searchInp) searchInp.value = '';
    filtersReset = true;
  }

  const neededOffset = Math.floor(Math.max(0, target.rank - 1) / mergedLimit) * mergedLimit;

  const findTargetRow = (): HTMLElement | undefined => {
    const listEl = document.getElementById('merged-ranked-assets-list');
    if (!listEl) return undefined;
    return Array.from(listEl.querySelectorAll<HTMLElement>('.publish-asset-row')).find(
      el => el.dataset.assetId === target.asset_id
    );
  };

  let row = filtersReset || !mergedLoaded || mergedOffset !== neededOffset ? undefined : findTargetRow();
  if (!row) {
    await fetchMergedRankedAssets(false, neededOffset);
    row = findTargetRow();
  }
  if (!row && neededOffset > 0) {
    const prevOffset = Math.max(0, neededOffset - mergedLimit);
    await fetchMergedRankedAssets(false, prevOffset);
    row = findTargetRow();
    if (!row && prevOffset > 0) {
      await fetchMergedRankedAssets(false, 0);
      row = findTargetRow();
    }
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

function renderPaginationBar(data: TopRatedAssetsResponse): void {
  const pagEl = document.getElementById('merged-ranked-pagination');
  if (!pagEl) return;
  const total = data.summary?.filtered_total || 0;
  const limit = data.limit || mergedLimit;
  const offset = data.offset || 0;
  const itemsLen = (data.assets || []).length;
  if (total <= limit) {
    pagEl.style.display = 'none';
    return;
  }
  const start = offset + 1;
  const end = Math.min(total, offset + itemsLen);
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  pagEl.style.display = 'flex';
  pagEl.innerHTML = `
    <span class="text-muted">Showing <strong class="text-primary">${start.toLocaleString()}–${end.toLocaleString()}</strong> of <strong class="text-primary">${total.toLocaleString()}</strong> (${mergedSort === 'people' ? 'People Rank' : 'AI Score'})</span>
    <div style="display: inline-flex; align-items: center; gap: 0.35rem;">
      <button type="button" class="btn btn-xs btn-outline btn-mr-page" data-offset="0" ${page <= 1 ? 'disabled' : ''}>« First</button>
      <button type="button" class="btn btn-xs btn-outline btn-mr-page" data-offset="${Math.max(0, offset - limit)}" ${page <= 1 ? 'disabled' : ''}>‹ Prev</button>
      <span style="padding: 0 0.25rem;">Page <strong>${page}</strong> / ${totalPages.toLocaleString()}</span>
      <button type="button" class="btn btn-xs btn-outline btn-mr-page" data-offset="${offset + limit}" ${page >= totalPages ? 'disabled' : ''}>Next ›</button>
      <button type="button" class="btn btn-xs btn-outline btn-mr-page" data-offset="${(totalPages - 1) * limit}" ${page >= totalPages ? 'disabled' : ''}>Last »</button>
    </div>
  `;
  pagEl.querySelectorAll<HTMLButtonElement>('.btn-mr-page').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextOff = Number(btn.dataset.offset || '0');
      if (Number.isNaN(nextOff) || nextOff === mergedOffset) return;
      void fetchMergedRankedAssets(false, nextOff);
    });
  });
}

export async function fetchMergedRankedAssets(refresh = false, offsetOverride?: number): Promise<void> {
  if (typeof offsetOverride === 'number') {
    mergedOffset = Math.max(0, offsetOverride);
  }
  mergedAbortCtrl?.abort();
  const ctrl = new AbortController();
  mergedAbortCtrl = ctrl;

  const listEl = document.getElementById('merged-ranked-assets-list');
  const totalBadge = document.getElementById('merged-ranked-badge-total');
  const visPill = document.getElementById('merged-ranked-visible-pill');
  isFetchingMerged = true;
  let stopProg = () => {};
  if (listEl) {
    if (!lastMergedData) {
      stopProg = renderPaneLoadingProgress(
        listEl,
        'Loading unified ranked assets, face recognition & organizer assignments...',
        mergedLimit
      );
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
      limit: String(mergedLimit),
      offset: String(Math.max(0, mergedOffset)),
      sort_by: mergedSort,
      filter_status: mergedFilter,
      pipeline_filter: mergedPipelineFilter,
      hide_personal: mergedHidePersonal ? 'true' : 'false',
      collapse_duplicates: mergedCollapseDups ? 'true' : 'false',
      stage_filter: mergedStageFilter,
      face_filter: mergedFaceFilter,
      orientation: mergedOrientation,
      search: mergedSearchQuery,
      refresh: refresh ? 'true' : 'false',
    });
    if (mergedPerson) qs.set('person', mergedPerson);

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
    lastMergedData = data;
    mergedLoaded = true;
    renderMergedRankedAssets(data);
    void refreshMergedPersonalOutboxSummary();
  } catch (err: any) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
    if (listEl) {
      listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.25rem;">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  } finally {
    stopProg();
    if (mergedAbortCtrl === ctrl) {
      isFetchingMerged = false;
      if (listEl) {
        listEl.style.opacity = '';
        listEl.style.pointerEvents = '';
      }
    }
  }
}

export function openMergedRankedBadDateTriage(): void {
  mergedExpanded = true;
  mergedPipelineFilter = 'bad_date';
  mergedOffset = 0;
  document.querySelectorAll<HTMLButtonElement>('.merged-ranked-pipeline-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.mrPipeline === 'bad_date');
  });
  syncMergedPaneVisibility();
  const pane = document.getElementById('merged-ranked-assets-pane') || document.getElementById('merged-ranked-bad-date-btn');
  pane?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  void fetchMergedRankedAssets(true, 0);
}

export function refreshMergedRankedAssetsIfActive(): void {
  void refreshMergedPersonalOutboxSummary();
  if (mergedExpanded || mergedLoaded) {
    void fetchMergedRankedAssets(true);
  } else if (nextUnfeaturedLoaded) {
    void refreshMergedRankedNextUnfeatured(true);
  }
}

export function renderMergedRankedAssets(data: TopRatedAssetsResponse): void {
  const listEl = document.getElementById('merged-ranked-assets-list');
  const totalBadge = document.getElementById('merged-ranked-badge-total');
  const assBadge = document.getElementById('merged-ranked-badge-assigned');
  const subBadge = document.getElementById('merged-ranked-badge-subevent');
  const unassBadge = document.getElementById('merged-ranked-badge-unassigned');
  const facesBadge = document.getElementById('merged-ranked-badge-faces');
  const namedBadge = document.getElementById('merged-ranked-badge-named');
  const visPill = document.getElementById('merged-ranked-visible-pill');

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
    if (facesBadge && typeof s.with_faces_total === 'number') {
      facesBadge.style.display = 'inline-flex';
      facesBadge.textContent = `👥 ${s.with_faces_total.toLocaleString()} w/ faces`;
    }
    if (namedBadge && typeof s.named_total === 'number') {
      namedBadge.style.display = 'inline-flex';
      namedBadge.textContent = `✓ ${s.named_total.toLocaleString()} named`;
    }
    if (visPill) {
      const items = data.assets || [];
      visPill.textContent = `${items.length} of ${s.filtered_total.toLocaleString()} shown`;
    }
    const badDateBtn = document.getElementById('merged-ranked-bad-date-btn');
    if (badDateBtn) {
      const bdCnt = s.total_bad_date_count ?? s.bad_date_count ?? 0;
      badDateBtn.textContent = bdCnt > 0 ? `📅⚠️ Bad Date (${bdCnt.toLocaleString()})` : '📅⚠️ Bad Date';
    }
    const hidePersLbl = document.getElementById('merged-ranked-hide-personal-label');
    if (hidePersLbl) {
      const pCnt = s.personal_count ?? 0;
      hidePersLbl.textContent = pCnt > 0 ? `🔒 Hide Personal (${pCnt.toLocaleString()})` : '🔒 Hide Personal';
    }
    const hidePersWrap = document.getElementById('merged-ranked-hide-personal-wrap');
    if (hidePersWrap) {
      hidePersWrap.style.opacity = mergedPipelineFilter === 'personal' ? '0.52' : '1';
    }
    const colDupsLbl = document.getElementById('merged-ranked-collapse-dups-label');
    if (colDupsLbl) {
      const cdCnt = s.collapsed_duplicates_count ?? 0;
      colDupsLbl.textContent = cdCnt > 0 ? `🃏 Collapse Dups (-${cdCnt.toLocaleString()})` : '🃏 Collapse Dups';
    }
    const colDupsWrap = document.getElementById('merged-ranked-collapse-dups-wrap');
    if (colDupsWrap) {
      colDupsWrap.style.opacity = mergedPipelineFilter === 'bad_date' ? '0.52' : '1';
    }
    nextUnfeaturedLoaded = true;
    renderNextUnfeaturedBadge(s.next_unfeatured_asset ?? null, true);
  }

  populatePersonSelect(data.people_counts || []);
  renderPaginationBar(data);

  if (!listEl) return;
  renderAssetStatusList({
    listEl,
    items: data.assets || [],
    emptyMessage: 'No assets match the active filters/search.',
    groupLabel: mergedSort === 'people' ? 'Top Assets (People Rank)' : 'Top Assets (AI Score)',
    singleAssetPreview: true,
    showFaceInfo: true,
    activeSort: mergedSort,
    onFilterPerson: (personName: string) => {
      mergedPerson = personName;
      mergedOffset = 0;
      const sel = document.getElementById('merged-ranked-person-select') as HTMLSelectElement | null;
      if (sel) sel.value = personName;
      void fetchMergedRankedAssets(false, 0);
    },
    onOpenV5Story: asset => {
      void openV5AssetBindModal(
        {
          asset_id: asset.asset_id,
          original_filename: asset.original_filename,
          date_created_utc: asset.date_created_utc,
          device: asset.device,
          score_normalized: asset.score_normalized,
          people_rank_score: asset.people_rank_score,
          recognized_people: asset.recognized_people,
          selection_provenance: {
            source: 'top_assets_merged',
            sort_by: mergedSort,
            rank: asset.rank,
            score_normalized: asset.score_normalized,
            people_rank_score: asset.people_rank_score,
            filter_status: mergedFilter,
            face_filter: mergedFaceFilter,
          },
        },
        () => {
          void fetchMergedRankedAssets(false);
        }
      );
    },
    onMarkBadDate: async (asset, btn) => {
      btn.disabled = true;
      try {
        const res = await fetch('/api/media/v5/date-overrides/mark', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            asset_ids: [asset.asset_id],
            date_status: 'incorrect_unknown',
            reason: 'Marked from Top Assets',
          }),
        });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          alert(`Could not mark bad date: ${d?.error || `HTTP ${res.status}`}`);
          return;
        }
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        await fetchMergedRankedAssets(true);
      } catch (err: any) {
        alert(`Network error: ${err?.message || 'Unknown error'}`);
      } finally {
        btn.disabled = false;
      }
    },
    onClearBadDate: async (asset, btn) => {
      btn.disabled = true;
      try {
        const res = await fetch('/api/media/v5/date-overrides/clear', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ asset_ids: [asset.asset_id] }),
        });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          alert(`Could not restore date: ${d?.error || `HTTP ${res.status}`}`);
          return;
        }
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        await fetchMergedRankedAssets(true);
      } catch (err: any) {
        alert(`Network error: ${err?.message || 'Unknown error'}`);
      } finally {
        btn.disabled = false;
      }
    },
    openResolveDisjointModal: mergedOpenResolveDisjointModal,
    focusGroupingByName: mergedFocusGroupingByName,
    onRefresh: () => {
      void fetchMergedRankedAssets(true).then(() => {
        if (mergedOnRefreshGroupings) void mergedOnRefreshGroupings();
      });
    },
  });
}
