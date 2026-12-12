import type {
  AllGroupingsResponse,
  GroupingAssetsResponse,
  RemoveMomentAssetsResponse,
  UnifiedGroupingAssetItem,
  UnifiedGroupingItem,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml, formatBytes, formatDuration, renderPaneLoadingProgress } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { setupPruneOrganizerModal } from './pruneOrganizerModal.ts';
import { openShareMomentModal } from './publishModal.ts';
import { openSplitSubeventsModal, removeSplitUmbrellaAlbum } from './splitSubeventsModal.ts';
import { setupTopRatedAssetsPane } from './topRatedAssetsPane.ts';
import { setupHistoricalFeaturedPane } from './historicalFeaturedPane.ts';

export interface AllGroupingsDeps {
  openResolveDisjointModal: (
    momentName: string,
    suggestedTarget?: string,
    options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
  ) => Promise<void>;
  openPublishMomentModal: (momentName: string) => Promise<void>;
  computeExpectedCuratedStats: (poolTotal: number) => { expected: number; lnRaw: number };
  fetchPlannerOverview: (force?: boolean, modeTarget?: 'b' | 'm' | 'all') => Promise<void>;
  fetchMemoriesFolders: () => Promise<void>;
  beginApplePhotosSyncLock: (msg: string) => void;
  cancelApplePhotosSyncLock: () => void;
  refreshMediaMetrics: () => void;
  renderMomentTaggedBadge: (isTagged?: boolean, paradigmConfirmed?: boolean, tagSummary?: string, extraLabel?: string) => string;
}

let deps!: AllGroupingsDeps;
let allGroupingsLoaded = false;
let isFetchingAllGroupings = false;
let allGroupingsData: AllGroupingsResponse | null = null;
let allGroupingsSortMode: 'avg_score' | 'qual_avg' | 'count' | 'rank_score' | 'date' = 'avg_score';
let allGroupingsStatusFilter = 'all';
let allGroupingsBatchFilter: 'all' | '600_plus' | 'under_600' = 'all';
let allGroupingsLibraryFilter: 'all' | 'organizer' | 'source_only' = 'all';
let allGroupingsPipelineFilter: 'all' | 'v4' | 'older' | 'v3' | 'v2' | 'v1' = 'all';
let allGroupingsFeaturedKindFilter: 'all' | 'asset' | 'moment' = 'all';
let allGroupingsCreatorFilter = 'all';
let allGroupingsSearchQuery = '';
const expandedUnifiedGroupingIds = new Set<string>();
const unifiedGroupingAssetsCache = new Map<string, UnifiedGroupingAssetItem[]>();
const unifiedGroupingSelectedIds = new Map<string, Set<string>>();
const unifiedGroupingCuratedOnly = new Set<string>();
let editingUnifiedGroupingPubUrlId: string | null = null;

export function getAllGroupingsData(): AllGroupingsResponse | null {
  return allGroupingsData;
}

export function isAllGroupingsLoaded(): boolean {
  return allGroupingsLoaded;
}

export function setAllGroupingsLoaded(val: boolean): void {
  allGroupingsLoaded = val;
}

export function invalidateAllGroupingsCache(clearSelected = false): void {
  unifiedGroupingAssetsCache.clear();
  if (clearSelected) unifiedGroupingSelectedIds.clear();
  allGroupingsLoaded = false;
}

// ==========================================================================
// Mode [G]: Unified All Groupings Explorer (Moments + Unassigned Clusters)
// ==========================================================================

let showAllMediaSourceLinks = localStorage.getItem('agy_show_all_media_source_links') !== '0';

export function setupAllGroupingsListeners(initDeps: AllGroupingsDeps): void {
  deps = initDeps;
  const showAmChk = document.getElementById('chk-show-all-media-links') as HTMLInputElement | null;
  if (showAmChk) {
    showAmChk.checked = showAllMediaSourceLinks;
    showAmChk.addEventListener('change', () => {
      showAllMediaSourceLinks = showAmChk.checked;
      try {
        localStorage.setItem('agy_show_all_media_source_links', showAllMediaSourceLinks ? '1' : '0');
      } catch {
        // ignore storage quota errors
      }
      renderAllUnifiedGroupings();
    });
  }

  document.getElementById('btn-refresh-all-groupings')?.addEventListener('click', () => {
    unifiedGroupingAssetsCache.clear();
    void fetchAllUnifiedGroupings(true);
  });

  document.getElementById('btn-collapse-all-groupings')?.addEventListener('click', () => {
    expandedUnifiedGroupingIds.clear();
    renderAllUnifiedGroupings();
  });

  document.querySelectorAll<HTMLElement>('.all-groupings-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLElement>('.all-groupings-sort-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const mode = btn.dataset.grpSort;
      if (mode === 'qual_avg' || mode === 'count' || mode === 'rank_score' || mode === 'date') {
        allGroupingsSortMode = mode;
      } else {
        allGroupingsSortMode = 'avg_score';
      }
      renderAllUnifiedGroupings();
    });
  });

  const batchSel = document.getElementById('all-groupings-batch-filter') as HTMLSelectElement | null;
  batchSel?.addEventListener('change', () => {
    const v = batchSel.value;
    allGroupingsBatchFilter = v === '600_plus' || v === 'under_600' ? v : 'all';
    renderAllUnifiedGroupings();
  });

  const libSel = document.getElementById('all-groupings-library-filter') as HTMLSelectElement | null;
  libSel?.addEventListener('change', () => {
    const v = libSel.value;
    allGroupingsLibraryFilter = v === 'organizer' || v === 'source_only' ? v : 'all';
    renderAllUnifiedGroupings();
  });

  const pipeSel = document.getElementById('all-groupings-pipeline-filter') as HTMLSelectElement | null;
  pipeSel?.addEventListener('change', () => {
    const v = pipeSel.value;
    allGroupingsPipelineFilter =
      v === 'v4' || v === 'older' || v === 'v3' || v === 'v2' || v === 'v1' ? v : 'all';
    renderAllUnifiedGroupings();
  });

  const creatorSel = document.getElementById('all-groupings-creator-filter') as HTMLSelectElement | null;
  creatorSel?.addEventListener('change', () => {
    allGroupingsCreatorFilter = creatorSel.value || 'all';
    renderAllUnifiedGroupings();
  });

  document.querySelectorAll<HTMLButtonElement>('.all-groupings-featured-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.featuredKind;
      allGroupingsFeaturedKindFilter = k === 'asset' || k === 'moment' ? k : 'all';
      document.querySelectorAll<HTMLButtonElement>('.all-groupings-featured-btn').forEach(b => {
        b.classList.toggle('active', (b.dataset.featuredKind || 'all') === allGroupingsFeaturedKindFilter);
      });
      renderAllUnifiedGroupings();
    });
  });

  document.getElementById('btn-activate-organizer-library')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-activate-organizer-library') as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ Connecting Photos.app...';
    }
    try {
      const res = await fetch('/api/media/photos-libraries/activate-organizer', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        alert(`Could not activate Media Organizer library:\n${data.error || `HTTP ${res.status}`}`);
      } else if (data.mode === 'chooser_launched') {
        alert(data.message);
      }
      await fetchAllUnifiedGroupings(true);
    } catch (err: any) {
      alert(`Network error: ${err?.message || 'Unknown error'}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  setupPruneOrganizerModal(() => void fetchAllUnifiedGroupings(true));
  setupTopRatedAssetsPane(
    deps.openResolveDisjointModal,
    focusUnifiedGroupingByName,
    () => fetchAllUnifiedGroupings(true)
  );
  setupHistoricalFeaturedPane(
    deps.openResolveDisjointModal,
    focusUnifiedGroupingByName,
    () => fetchAllUnifiedGroupings(true)
  );

  const searchInp = document.getElementById('all-groupings-search') as HTMLInputElement | null;
  searchInp?.addEventListener('input', () => {
    allGroupingsSearchQuery = (searchInp.value || '').trim().toLowerCase();
    renderAllUnifiedGroupings();
  });
}

export function focusUnifiedGroupingByName(momentName: string): void {
  const cleanName = (momentName || '').trim();
  if (!cleanName) return;

  allGroupingsStatusFilter = 'all';
  allGroupingsBatchFilter = 'all';
  allGroupingsCreatorFilter = 'all';
  allGroupingsSearchQuery = cleanName.toLowerCase();

  const searchInp = document.getElementById('all-groupings-search') as HTMLInputElement | null;
  if (searchInp) searchInp.value = cleanName;
  const batchSel = document.getElementById('all-groupings-batch-filter') as HTMLSelectElement | null;
  if (batchSel) batchSel.value = 'all';
  const creatorSel = document.getElementById('all-groupings-creator-filter') as HTMLSelectElement | null;
  if (creatorSel) creatorSel.value = 'all';

  renderAllUnifiedGroupings();

  const targetId = `moment::${cleanName}`;
  const cards = Array.from(document.querySelectorAll<HTMLElement>('.unified-grouping-card'));
  const targetCard =
    cards.find(el => (el.dataset.groupingId || '').toLowerCase() === targetId.toLowerCase()) ||
    cards[0] ||
    document.getElementById('all-groupings-list');

  if (targetCard) {
    targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevShadow = targetCard.style.boxShadow;
    const prevBorder = targetCard.style.borderColor;
    targetCard.style.borderColor = '#06b6d4';
    targetCard.style.boxShadow = '0 0 0 2px rgba(6, 182, 212, 0.75), 0 0 20px rgba(6, 182, 212, 0.3)';
    window.setTimeout(() => {
      targetCard.style.borderColor = prevBorder;
      targetCard.style.boxShadow = prevShadow;
    }, 2400);
  }
}

function batchStatusBadgeClass(code: string): string {
  const num = parseInt(code, 10);
  if (Number.isNaN(num)) return 'badge-outline';
  if (num >= 600) return 'badge-green';
  if (num >= 400) return 'badge-amber';
  return 'badge-purple';
}

function groupingMomentStatusBadgeClass(status: string): string {
  switch (status) {
    case 'M500':
      return 'badge-green';
    case 'M450':
    case 'M400':
      return 'badge-blue';
    case 'M300':
      return 'badge-purple';
    case 'M200':
      return 'badge-amber';
    case 'Unassigned':
      return 'badge-purple';
    default:
      return 'badge-outline';
  }
}

function registerUnifiedAssetsForPreview(assets: UnifiedGroupingAssetItem[], groupName: string, histMin: number): void {
  assets.forEach(a => {
    const bytes = a.file_size_bytes || 0;
    candidateAssetMeta.set(a.asset_id, {
      asset_id: a.asset_id,
      filename: a.original_filename,
      original_filename: a.original_filename,
      camera_model: a.camera_model || 'Library',
      primary_owner: a.primary_owner || '',
      month: a.month || (a.date_created_utc || '').slice(0, 7),
      date_created_utc: a.date_created_utc || '',
      capture_timestamp: a.date_created_utc || '',
      file_size_bytes: bytes,
      bytes,
      file_size_mb: bytes / (1024 * 1024),
      score_normalized: a.score_normalized,
      score_quartile: a.qualified ? `Qualified (>${histMin.toFixed(4)})` : 'Below Threshold',
      assigned_moment: groupName,
      asset_tags: a.asset_tags,
      media_type: a.media_type,
      duration_sec: a.duration || 0,
      width: a.width || 0,
      height: a.height || 0,
      fps: 0,
      is_duplicate_copy: Boolean(a.is_duplicate_copy)
    });
  });
}

export async function fetchAllUnifiedGroupings(force = false): Promise<void> {
  if (isFetchingAllGroupings) return;
  if (allGroupingsLoaded && !force && allGroupingsData) {
    renderAllUnifiedGroupings();
    return;
  }

  const listEl = document.getElementById('all-groupings-list');
  const totalBadge = document.getElementById('all-groupings-badge-total');
  isFetchingAllGroupings = true;
  if (totalBadge) totalBadge.textContent = 'Loading...';
  const stopProg =
    listEl && !allGroupingsData
      ? renderPaneLoadingProgress(listEl, 'Loading unified groupings across all Moment & Batch statuses...', 610)
      : () => {};

  try {
    const res = await fetch('/api/media/planner/all-groupings');
    const data: AllGroupingsResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (listEl) {
        listEl.innerHTML = `<div class="text-red font-mono" style="padding: 1rem;">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    allGroupingsData = data;
    allGroupingsLoaded = true;
    const histMin = data.historical_min || 0.5315;
    (data.groupings || []).forEach(g => {
      if (g.inline_assets?.length) {
        unifiedGroupingAssetsCache.set(g.grouping_id, g.inline_assets);
        registerUnifiedAssetsForPreview(g.inline_assets, g.name, histMin);
      } else if (g.preview_assets?.length) {
        g.preview_assets.forEach(pa => {
          if (!candidateAssetMeta.has(pa.asset_id)) {
            candidateAssetMeta.set(pa.asset_id, {
              asset_id: pa.asset_id,
              filename: pa.filename,
              original_filename: pa.filename,
              camera_model: 'Library',
              primary_owner: '',
              month: '',
              date_created_utc: '',
              capture_timestamp: '',
              file_size_bytes: 0,
              bytes: 0,
              file_size_mb: 0,
              score_normalized: pa.score,
              score_quartile: pa.score > histMin ? `Qualified (>${histMin.toFixed(4)})` : 'Below Threshold',
              assigned_moment: g.name,
              media_type: pa.media_type,
              duration_sec: 0,
              width: 0,
              height: 0,
              fps: 0
            });
          }
        });
      }
    });
    renderAllUnifiedGroupings();
  } catch (err: any) {
    if (listEl) {
      listEl.innerHTML = `<div class="text-red font-mono" style="padding: 1rem;">❌ Network error loading groupings: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  } finally {
    stopProg();
    isFetchingAllGroupings = false;
  }
}

async function ensureGroupingAssetsLoaded(g: UnifiedGroupingItem): Promise<UnifiedGroupingAssetItem[]> {
  if (unifiedGroupingAssetsCache.has(g.grouping_id)) {
    return unifiedGroupingAssetsCache.get(g.grouping_id) || [];
  }
  if (g.inline_assets) {
    unifiedGroupingAssetsCache.set(g.grouping_id, g.inline_assets);
    return g.inline_assets;
  }
  const qs = new URLSearchParams({ moment_name: g.name });
  const res = await fetch(`/api/media/planner/grouping-assets?${qs.toString()}`);
  const data: GroupingAssetsResponse = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const assets = data.assets || [];
  unifiedGroupingAssetsCache.set(g.grouping_id, assets);
  registerUnifiedAssetsForPreview(assets, g.name, data.historical_min || allGroupingsData?.historical_min || 0.5315);
  return assets;
}

function getOrInitGroupingSelectedSet(
  gid: string,
  assets: UnifiedGroupingAssetItem[],
  poolTotalHint?: number,
  isTaggingComplete = true,
  isUmbrella = false
): Set<string> {
  if (!unifiedGroupingSelectedIds.has(gid)) {
    const sel = new Set<string>();
    const nonDups = assets.filter(a => !a.is_duplicate_copy);
    if (isUmbrella) {
      // For Umbrella Events, check all current member assets so unchecking outliers lets you remove them in 1 click
      assets.forEach(a => sel.add(a.asset_id));
    } else if (!isTaggingComplete) {
      // Before Moment Tagging is complete, select ALL non-duplicate event assets for Step 1 Moment Creation
      (nonDups.length ? nonDups : assets).forEach(a => sel.add(a.asset_id));
    } else {
      const poolN = Math.max(poolTotalHint || 0, assets.length);
      const { expected } = deps.computeExpectedCuratedStats(poolN);
      const existingCurated = assets.filter(a => a.in_curated && a.in_organizer_library);
      if (existingCurated.length > 0 && existingCurated.length === expected) {
        existingCurated.forEach(a => sel.add(a.asset_id));
      } else {
        const ranked = [...(nonDups.length ? nonDups : assets)].sort(
          (a, b) => b.score_normalized - a.score_normalized
        );
        ranked.slice(0, expected).forEach(a => sel.add(a.asset_id));
      }
    }
    unifiedGroupingSelectedIds.set(gid, sel);
  }
  return unifiedGroupingSelectedIds.get(gid)!;
}

function renderExpandedGroupingBodyHtml(g: UnifiedGroupingItem, assets: UnifiedGroupingAssetItem[]): string {
  if (!assets.length) {
    return '<div class="text-muted font-mono" style="padding: 0.6rem;">No active assets found in this grouping.</div>';
  }
  const isTaggingCompleteExp = g.kind === 'moment' && Boolean(g.is_tagged);
  const selSet = getOrInitGroupingSelectedSet(
    g.grouping_id,
    assets,
    g.event_total_assets || g.total_assets,
    isTaggingCompleteExp,
    Boolean(g.has_subevents)
  );
  const curatedOnly = unifiedGroupingCuratedOnly.has(g.grouping_id);
  const keeperRankMap = new Map<string, number>();
  let kCounter = 0;
  assets.forEach(a => {
    if (selSet.has(a.asset_id)) {
      kCounter += 1;
      keeperRankMap.set(a.asset_id, kCounter);
    }
  });
  const selCount = keeperRankMap.size;
  const allChecked = assets.length > 0 && assets.every(a => selSet.has(a.asset_id));

  const evTotExp = g.event_total_assets || g.total_assets;
  const { expected: expCurExp, lnRaw: expLnExp } = deps.computeExpectedCuratedStats(evTotExp);
  const effectiveExpExp = g.expected_curated_count ?? expCurExp;
  const effectiveLnExp = g.expected_curated_ln ?? expLnExp;
  const isCuratedExp =
    Boolean(g.curation_matches_log) &&
    (g.moment_status === 'M300' ||
      g.moment_status === 'M400' ||
      g.moment_status === 'M450' ||
      g.moment_status === 'M500' ||
      g.curated_count > 0);
  const isCompletedM500Exp = g.moment_status === 'M500' && g.published_count > 0;
  const pendingPubExp = isCuratedExp ? (g.pending_publish_count ?? Math.max(0, g.curated_count - g.published_count)) : 0;

  const expAllMediaFolder =
    (g.photos_folders || []).find(pf => pf.library_scope !== 'organizer') || (g.source_all_media_folders || [])[0];
  const expRemoveAlbum = expAllMediaFolder?.album_name || g.name;
  const expRemovePath = expAllMediaFolder?.full_path || '';
  const expSampleAid = assets[0]?.asset_id || g.preview_assets?.[0]?.asset_id || '';
  const expDedupBtn =
    g.is_duplicate_group && !g.is_deduped_group && g.duplicate_of_moment
      ? `<button type="button" class="btn btn-xs btn-amber btn-ugrp-exp-dedup" data-grouping-id="${escapeHtml(g.grouping_id)}" title="${escapeHtml(`Deduplicate against '${g.duplicate_of_moment}' — merges DB tags & switches button to Remove (All-Media link)`)}">♻️ Dedup</button>`
      : '';

  const lockedCurateExpBtn = `<button type="button" class="btn btn-xs btn-outline" disabled style="opacity: 0.45; cursor: not-allowed;" title="Locked — complete Moment Tagging (Step 1: Tagging &amp; Moment Creation · Step 2: Merge Event Assets) first before Manual Curation">🔒 Curate (${effectiveExpExp})</button>`;
  const primaryActionBtn = g.is_deduped_group
    ? `<button type="button" class="btn btn-xs btn-red btn-ugrp-exp-open-photos" data-is-remove-link="1" data-library-scope="all_media" data-album-name="${escapeHtml(expRemoveAlbum)}" data-full-path="${escapeHtml(expRemovePath)}" data-sample-aid="${escapeHtml(expSampleAid)}" title="${escapeHtml(`Deduped into '${g.duplicate_of_moment || ''}' — open '${expRemoveAlbum}' in All-Media.photoslibrary to manually delete this Moment in Photos`)}">🗑️ Remove in All-Media ↗</button>`
    : g.has_subevents
      ? `${
          assets.length - selCount > 0 && g.in_organizer_library
            ? `<button type="button" class="btn btn-xs btn-red btn-ugrp-remove-unchecked" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Remove the ${assets.length - selCount} unchecked asset(s) from '${escapeHtml(g.name)}' (detaches from Media Organizer album &amp; restores to original All-Media Moment / Unassigned)">🚫 Remove Unchecked (${assets.length - selCount})</button>`
            : ''
        }
         <button type="button" class="btn btn-xs btn-cyan btn-ugrp-split-subevents" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Split Subevents dialog to inspect location/timestamp subgroupings &amp; their scores">🌿 Split Subevents</button>
         <button type="button" class="btn btn-xs btn-outline btn-ugrp-tag-merge" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Edit Umbrella Event tags or Subevents designation">🏷️ Moment Tagging</button>`
      : !isTaggingCompleteExp
      ? g.kind === 'unassigned'
        ? `<button type="button" class="btn btn-xs btn-cyan btn-ugrp-assign-selected" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Moment Tagging (Step 1: Tagging &amp; Moment Creation · Step 2: Merge Event Assets)">🏷️ Moment Tagging (${selCount})</button>
           ${lockedCurateExpBtn}`
        : `${expDedupBtn}
           <button type="button" class="btn btn-xs btn-cyan btn-ugrp-tag-merge" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Moment Tagging (Step 1: Tagging &amp; Moment Creation · Step 2: Merge Event Assets)">🏷️ Moment Tagging</button>
           ${lockedCurateExpBtn}`
      : isCuratedExp && pendingPubExp > 0
        ? `<button type="button" class="btn btn-xs ${g.published_count > 0 ? 'btn-purple' : 'btn-green'} btn-ugrp-publish" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Review & publish curated batch (Step 2B)">🚀 Publish (${g.propose_next_str || pendingPubExp})</button>${
            g.featured_kind === 'asset'
              ? ''
              : `
           <button type="button" class="btn btn-xs btn-outline btn-ugrp-curate" data-grouping-id="${escapeHtml(g.grouping_id)}">🎨 Re-Curate</button>`
          }`
        : isCompletedM500Exp
          ? `<button type="button" class="btn btn-xs btn-outline btn-ugrp-publish" data-grouping-id="${escapeHtml(g.grouping_id)}">🔄 Republish</button>${
              g.featured_kind === 'asset'
                ? ''
                : `
             <button type="button" class="btn btn-xs btn-outline btn-ugrp-curate" data-grouping-id="${escapeHtml(g.grouping_id)}">🎨 Re-Curate</button>`
            }`
          : `${expDedupBtn}
             <button type="button" class="btn btn-xs btn-purple btn-ugrp-curate" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Manual Curation (target ${effectiveExpExp} keepers; tagging collapsed by default)">🎨 Manual Curate (${effectiveExpExp})</button>`;

  const nonDupExp = assets.filter(a => !a.is_duplicate_copy);
  const rankedRecExp = [...(nonDupExp.length ? nonDupExp : assets)].sort(
    (a, b) => b.score_normalized - a.score_normalized
  );
  const expRecRankMap = new Map<string, number>();
  rankedRecExp.slice(0, effectiveExpExp).forEach((a, idx) => expRecRankMap.set(a.asset_id, idx + 1));

  const rowsHtml = assets
    .map((a, idx) => {
      const checked = selSet.has(a.asset_id);
      if (curatedOnly && !checked) return '';
      const kRank = keeperRankMap.get(a.asset_id) || 0;
      const expRecRank = expRecRankMap.get(a.asset_id) || 0;
      const recBadge =
        isTaggingCompleteExp && expRecRank > 0
          ? `<span class="badge badge-xs badge-purple font-mono" title="Top ${effectiveExpExp} recommended keeper by AI score: round(ln(${evTotExp})) = round(${effectiveLnExp.toFixed(2)}) = ${effectiveExpExp}">🎯 Rec #${expRecRank}/${effectiveExpExp} (ln ${evTotExp})</span>`
          : '';
      const expOverTarget = isTaggingCompleteExp && selCount > effectiveExpExp;
      const keeperBadge = checked
        ? isTaggingCompleteExp
          ? `<span class="badge badge-xs ${expOverTarget ? 'badge-amber' : 'badge-green'} font-mono" style="font-weight: 700;">${expOverTarget ? '⚠️' : '★'} Keeper ${kRank} / 🎯 ${effectiveExpExp}</span>`
          : `<span class="badge badge-xs badge-green font-mono" style="font-weight: 700;">★ Included ${kRank}/${selCount}</span>`
        : '<span class="badge badge-xs badge-amber font-mono">⏭️ Unselected</span>';
      const qualBadge = a.qualified
        ? '<span class="badge badge-xs badge-green font-mono">★ QUALIFIED</span>'
        : '<span class="badge badge-xs badge-outline font-mono">Below Thresh</span>';
      const typeBadge =
        a.media_type === 'video'
          ? `<span class="badge badge-xs badge-purple font-mono">VIDEO${a.duration ? ` ${formatDuration(a.duration)}` : ''}</span>`
          : '<span class="badge badge-xs badge-blue font-mono">PHOTO</span>';
      const batchBadge = a.month
        ? `<span class="badge badge-xs ${batchStatusBadgeClass(a.batch_status)} font-mono" title="Month batch ${escapeHtml(a.month)} · Status ${escapeHtml(a.batch_status)}">📅 ${escapeHtml(a.month)} [${escapeHtml(a.batch_status)}]</span>`
        : '';
      const folderChips: string[] = [];
      if (a.in_organizer_library || (a.organizer_folders && a.organizer_folders.length > 0)) {
        const orgPaths = a.organizer_folders && a.organizer_folders.length > 0 ? a.organizer_folders.join(' + ') : 'Media Organizer';
        folderChips.push(
          `<span class="badge badge-xs badge-green font-mono" title="Copied into Media Organizer.photoslibrary: ${escapeHtml(orgPaths)}">⚡ Media Organizer: ${escapeHtml(orgPaths)}</span>`
        );
      }
      if (a.is_published || a.in_published_folder) {
        folderChips.push('<span class="badge badge-xs badge-green font-mono">📢 Published</span>');
      }
      if (a.in_curated && !a.in_published_folder) {
        folderChips.push('<span class="badge badge-xs badge-blue font-mono">✅ Curated</span>');
      }
      if (a.in_to_be_curated) folderChips.push('<span class="badge badge-xs badge-amber font-mono">🟡 TBC</span>');
      if (a.in_moments && !a.in_curated && !a.in_to_be_curated) {
        folderChips.push('<span class="badge badge-xs badge-outline font-mono">📁 Moments</span>');
      }
      const dupBadge = a.is_duplicate_copy
        ? `<span class="badge badge-xs badge-amber font-mono" title="Duplicate of ${escapeHtml(a.duplicate_keeper_filename || 'keeper')}">♻️ Dup</span>`
        : '';
      const sizeStr = a.file_size_bytes ? ` · ${formatBytes(a.file_size_bytes)}` : '';
      const dateStr = a.date_created_utc ? a.date_created_utc.slice(0, 10) : '';
      const tagsHtml =
        a.asset_tags && a.asset_tags.length > 0
          ? `<div style="display: flex; align-items: center; gap: 0.25rem; margin-top: 0.16rem; flex-wrap: wrap;">${a.asset_tags
            .map(t => `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.6rem;">🏷️ ${escapeHtml(t.tag_value)}</span>`)
            .join('')}</div>`
          : '';
      const isSearchFileMatch = Boolean(
        allGroupingsSearchQuery &&
        ((a.original_filename || '').toLowerCase().includes(allGroupingsSearchQuery) ||
          (a.asset_id || '').toLowerCase().includes(allGroupingsSearchQuery))
      );
      const searchMatchBadge = isSearchFileMatch
        ? '<span class="badge badge-xs badge-blue font-mono" style="font-weight: 700;">🔍 Search Match</span>'
        : '';
      const rowStateCls = checked ? ' is-selected' : ' is-unselected-grey';
      return `
        <div class="publish-asset-row${rowStateCls}${a.is_duplicate_copy ? ' is-dup-copy' : ''}" ${isSearchFileMatch ? 'style="border-color: rgba(56, 189, 248, 0.75); box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25);"' : ''}>
          <div class="publish-asset-left">
            <input type="checkbox" class="ugrp-asset-cb" data-grouping-id="${escapeHtml(g.grouping_id)}" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer;" />
            <button type="button" class="disjoint-row-thumb-btn btn-ugrp-preview-asset" data-grouping-id="${escapeHtml(g.grouping_id)}" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Curation Lightbox (Space toggles selection)" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${idx + 1} · ${escapeHtml(a.original_filename || a.asset_id)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                ${searchMatchBadge}
                ${keeperBadge}
                ${recBadge}
                ${qualBadge}
                ${typeBadge}
                ${batchBadge}
                ${folderChips.join('')}
                ${dupBadge}
                ${a.primary_owner ? `<span class="badge badge-xs badge-outline font-mono" style="border-color: rgba(148, 163, 184, 0.35); color: #cbd5e1;" title="Asset Creator (device owner)">👤 ${escapeHtml(a.primary_owner)}</span>` : ''}
                <span class="font-mono text-amber" style="font-size: 0.69rem;">Score ${a.score_normalized.toFixed(4)}</span>
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(dateStr)}${escapeHtml(sizeStr)}</span>
              </div>
              ${tagsHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  const orgTargets = g.organizer_target_folders || [];
  const srcAllMedia = g.source_all_media_folders || [];
  const sampleAidExp = assets[0]?.asset_id || g.preview_assets?.[0]?.asset_id || '';
  const orgSummaryBannerHtml =
    orgTargets.length > 0 || srcAllMedia.length > 0
      ? `<div style="display: flex; flex-direction: column; gap: 0.35rem; padding: 0.45rem 0.65rem; margin-bottom: 0.45rem; border-radius: 6px; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.32);">
          ${orgTargets.length > 0
        ? `<div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
                  <div class="font-mono" style="font-size: 0.72rem; color: #6ee7b7; display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                    <strong>⚡ Media Organizer Library:</strong>
                    ${orgTargets
          .map(
            ot =>
              `<button type="button" class="badge badge-xs badge-green font-mono pub-badge-link btn-ugrp-exp-open-photos" data-library-scope="organizer" data-album-name="${escapeHtml(ot.album_name)}" data-full-path="${escapeHtml(ot.full_path)}" data-sample-aid="${escapeHtml(sampleAidExp)}" title="Spotlight ${escapeHtml(ot.full_path)} in Media Organizer.photoslibrary">📁 ${escapeHtml(ot.full_path)} (${ot.matched_count}/${g.total_assets}) ↗</button>`
          )
          .join('')}
                  </div>
                  <span class="font-mono text-muted" style="font-size: 0.67rem;">~/Pictures/Media Organizer.photoslibrary</span>
                </div>`
        : ''
      }
          ${showAllMediaSourceLinks && srcAllMedia.length > 0
        ? `<div class="font-mono" style="font-size: 0.69rem; color: var(--text-secondary); display: flex; align-items: center; gap: 0.38rem; flex-wrap: wrap; padding-top: 0.2rem; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                  <span class="text-muted">📀 Legacy in All-Media (read-only — delete manually in Photos):</span>
                  ${srcAllMedia
          .map(
            am =>
              `<button type="button" class="badge badge-xs badge-outline font-mono pub-badge-link btn-ugrp-exp-open-photos" data-library-scope="all_media" data-album-name="${escapeHtml(am.album_name)}" data-full-path="${escapeHtml(am.full_path)}" data-sample-aid="${escapeHtml(sampleAidExp)}" title="Read-only spotlight in All-Media.photoslibrary: ${escapeHtml(am.full_path)} (${am.all_migrated ? 'all active assets migrated — safe to delete manually in Photos' : `${am.matched_count}/${am.source_total_count} migrated`})">📀 ${escapeHtml(am.parent_folder)}/${escapeHtml(am.album_name)}${am.all_migrated ? ' ✓' : ` (${am.matched_count}/${am.source_total_count})`} ↗</button>`
          )
          .join('')}
                </div>`
        : ''
      }
        </div>`
      : '';

  return `
    ${orgSummaryBannerHtml}
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
      <div style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
        <label style="display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.74rem; cursor: pointer;" class="font-mono">
          <input type="checkbox" class="ugrp-select-all-cb" data-grouping-id="${escapeHtml(g.grouping_id)}" ${allChecked ? 'checked' : ''} />
          <span>Select All</span>
        </label>
        <span class="badge badge-xs badge-green font-mono">${selCount} / ${assets.length} selected</span>
        ${isTaggingCompleteExp
      ? `<span class="badge badge-xs badge-purple font-mono" title="Expected curated count = round(ln(${evTotExp})) = ${effectiveLnExp.toFixed(2)}">🎯 Expected Curated: ${effectiveExpExp} (ln ${evTotExp} = ${effectiveLnExp.toFixed(2)})</span>
               <button type="button" class="btn btn-xs ${curatedOnly ? 'btn-purple' : 'btn-outline'} btn-ugrp-curated-only" data-grouping-id="${escapeHtml(g.grouping_id)}">
                 ${curatedOnly ? `★ Curated Only (${selCount})` : '👁️ Curated Only'}
               </button>`
      : `<span class="badge badge-xs badge-outline font-mono" title="Complete Step 1 Moment Tagging first — Manual Curation unlocks afterward">🔒 Complete Moment Tagging before Curation</span>`
    }
      </div>
      <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
        ${primaryActionBtn}
      </div>
    </div>
    <div class="publish-asset-list" style="max-height: 360px;">
      ${rowsHtml || '<div class="text-center text-muted font-mono" style="padding: 0.75rem;">No selected assets match filter.</div>'}
    </div>
  `;
}

function wireExpandedGroupingBodyEvents(bodyEl: HTMLElement, g: UnifiedGroupingItem): void {
  const assets = unifiedGroupingAssetsCache.get(g.grouping_id) || [];
  const isTaggingComplete = g.kind === 'moment' && Boolean(g.is_tagged);
  const selSet = getOrInitGroupingSelectedSet(
    g.grouping_id,
    assets,
    g.event_total_assets || g.total_assets,
    isTaggingComplete,
    Boolean(g.has_subevents)
  );
  const rerenderBody = () => {
    bodyEl.innerHTML = renderExpandedGroupingBodyHtml(g, assets);
    wireExpandedGroupingBodyEvents(bodyEl, g);
  };

  bodyEl.querySelector<HTMLInputElement>('.ugrp-select-all-cb')?.addEventListener('change', e => {
    const checked = (e.target as HTMLInputElement).checked;
    selSet.clear();
    if (checked) assets.forEach(a => selSet.add(a.asset_id));
    rerenderBody();
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-curated-only')?.addEventListener('click', () => {
    if (unifiedGroupingCuratedOnly.has(g.grouping_id)) {
      unifiedGroupingCuratedOnly.delete(g.grouping_id);
    } else {
      unifiedGroupingCuratedOnly.add(g.grouping_id);
    }
    rerenderBody();
  });

  bodyEl.querySelectorAll<HTMLInputElement>('.ugrp-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      if (cb.checked) selSet.add(aid);
      else selSet.delete(aid);
      rerenderBody();
    });
  });

  bodyEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-preview-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (!aid) return;
      const poolN = Math.max(g.event_total_assets || g.total_assets, assets.length);
      const { expected: expCnt } = deps.computeExpectedCuratedStats(poolN);
      openCleanupPreviewModal(aid, {
        assetIds: assets.map(a => a.asset_id),
        groupLabel: `${g.name} (${g.moment_status})`,
        hideMarkRemoved: true,
        selectedIds: selSet,
        targetSelectionCount: isTaggingComplete ? expCnt : undefined,
        logPoolTotal: isTaggingComplete ? poolN : undefined,
        defaultSort: 'score',
        onSelectionChange: () => rerenderBody()
      });
    });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-assign-selected')?.addEventListener('click', () => {
    const ids = assets.filter(a => selSet.has(a.asset_id)).map(a => a.asset_id);
    if (!ids.length) return;
    const prefill = /uncategorized/i.test(g.name) ? '' : g.name;
    void deps.openResolveDisjointModal(g.name, prefill, { assetIds: ids, isUnassignedCluster: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-curate-selected')?.addEventListener('click', () => {
    const allIds = assets.map(a => a.asset_id);
    if (!allIds.length) return;
    const prefill = /uncategorized/i.test(g.name) ? '' : g.name;
    void deps.openResolveDisjointModal(g.name, prefill, { assetIds: allIds, isUnassignedCluster: true, isCurateM200: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-curate')?.addEventListener('click', () => {
    void deps.openResolveDisjointModal(g.name, '', { isHistoricalMoment: true, isCurateM200: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-split-subevents')?.addEventListener('click', () => {
    void openSplitSubeventsModal(g.name);
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-remove-unchecked')?.addEventListener('click', async e => {
    const uncheckedIds = assets.filter(a => !selSet.has(a.asset_id)).map(a => a.asset_id);
    if (!uncheckedIds.length) return;
    const ok = window.confirm(
      `Remove ${uncheckedIds.length} unchecked asset(s) from "${g.name}"?\n\n` +
        `• Removes them from Media Organizer / Moments / ${g.name}\n` +
        `• Restores them to their other active All-Media Moment (or Unassigned)\n` +
        `• Leaves All-Media.photoslibrary 100% untouched.`
    );
    if (!ok) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Removing...';
    deps.beginApplePhotosSyncLock(`🍎 Removing ${uncheckedIds.length} asset(s) from ${g.name}…`);
    try {
      const res = await fetch('/api/media/memories/remove-moment-assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ moment_name: g.name, remove_asset_ids: uncheckedIds })
      });
      const out: RemoveMomentAssetsResponse = await res.json();
      deps.cancelApplePhotosSyncLock();
      if (!res.ok || !out.ok) {
        alert(`Failed removing assets: ${out.error || `HTTP ${res.status}`}`);
        btn.disabled = false;
        rerenderBody();
        return;
      }
      unifiedGroupingAssetsCache.delete(g.grouping_id);
      unifiedGroupingSelectedIds.delete(g.grouping_id);
      allGroupingsLoaded = false;
      await Promise.all([
        fetchAllUnifiedGroupings(true),
        deps.fetchPlannerOverview(true, 'm'),
        deps.fetchMemoriesFolders()
      ]);
      if (deps.refreshMediaMetrics) deps.refreshMediaMetrics();
    } catch (err: any) {
      deps.cancelApplePhotosSyncLock();
      alert(`Network error removing assets: ${err?.message || 'Unknown error'}`);
      btn.disabled = false;
      rerenderBody();
    }
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-tag-merge')?.addEventListener('click', () => {
    void deps.openResolveDisjointModal(g.name, '', { isHistoricalMoment: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-publish')?.addEventListener('click', () => {
    void deps.openPublishMomentModal(g.name);
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-exp-dedup')?.addEventListener('click', async e => {
    const btn = e.currentTarget as HTMLButtonElement;
    await triggerDedupMomentGrouping(g, btn);
  });

  bodyEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-exp-open-photos').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const albName = btn.dataset.albumName || g.name;
      const fullPath = btn.dataset.fullPath || '';
      const sampleAid = btn.dataset.sampleAid || '';
      const libScope = btn.dataset.libraryScope || 'organizer';
      const isRemoveLink = btn.dataset.isRemoveLink === '1';
      const confirmMsg = isRemoveLink
        ? `Open All-Media.photoslibrary (Read-Only) and spotlight "${albName}" so you can manually delete this duplicate Moment in Apple Photos?\n\n(Data Orchestrator never deletes from All-Media directly — once you delete the album in Photos, switch back to Media Organizer.)`
        : `Switch Apple Photos to All-Media.photoslibrary (Read-Only) and spotlight "${albName}"?\n\nData Orchestrator never modifies All-Media — you can inspect or manually delete the legacy album in Photos, then switch back to Media Organizer when ready.`;
      if (libScope === 'all_media' && !window.confirm(confirmMsg)) {
        return;
      }
      btn.disabled = true;
      try {
        await fetch('/api/media/memories/open-photos-album', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            album_name: albName,
            full_path: fullPath,
            sample_asset_id: sampleAid,
            library_scope: libScope
          })
        });
      } finally {
        btn.disabled = false;
      }
    });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-tag-merge')?.addEventListener('click', () => {
    const ids = assets.filter(a => selSet.has(a.asset_id)).map(a => a.asset_id);
    void deps.openResolveDisjointModal(g.name, '', { assetIds: ids, isHistoricalMoment: true });
  });
}

function momentNameFormatTier(name: string): number {
  const s = (name || '').trim();
  if (!s) return 2;
  if (!/^\d/.test(s)) return 0;
  if (/^\d{4}(?:[-/\s]+(?:[A-Za-z]+|\d{1,2})(?:[-/\s]+\d{1,2})?)?$/.test(s)) return 2;
  return 1;
}

async function dismissDedupedMomentGrouping(g: UnifiedGroupingItem, btn?: HTMLButtonElement | null): Promise<void> {
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/media/memories/dismiss-deduped-grouping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ duplicate_moment: g.name })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert(`Failed dismissing "${g.name}": ${data.error || `HTTP ${res.status}`}`);
      return;
    }
    await fetchAllUnifiedGroupings(true);
  } catch (err: any) {
    alert(`Network error dismissing "${g.name}": ${err?.message || 'Unknown error'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function triggerDedupMomentGrouping(g: UnifiedGroupingItem, btn?: HTMLButtonElement | null): Promise<void> {
  const canonical = (g.duplicate_of_moment || '').trim();
  if (!canonical) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/media/memories/dedup-grouping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duplicate_moment: g.name,
        canonical_moment: canonical
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert(`Failed deduplicating "${g.name}": ${data.error || `HTTP ${res.status}`}`);
      return;
    }
    unifiedGroupingAssetsCache.clear();
    await fetchAllUnifiedGroupings(true);
  } catch (err: any) {
    alert(`Network error deduplicating "${g.name}": ${err?.message || 'Unknown error'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function renderAllUnifiedGroupings(): void {
  const listEl = document.getElementById('all-groupings-list');
  const pillsEl = document.getElementById('all-groupings-status-pills');
  const totalBadge = document.getElementById('all-groupings-badge-total');
  const assetsBadge = document.getElementById('all-groupings-badge-assets');
  const avgBadge = document.getElementById('all-groupings-badge-avg');
  const visiblePill = document.getElementById('all-groupings-visible-pill');
  if (!listEl || !allGroupingsData) return;

  const allItems = allGroupingsData.groupings || [];

  const creatorSel = document.getElementById('all-groupings-creator-filter') as HTMLSelectElement | null;
  if (creatorSel) {
    const availCreators = allGroupingsData.available_creators || [];
    const creatorGroupingCounts = new Map<string, number>();
    allItems.forEach(item => {
      (item.creators || []).forEach(c => {
        creatorGroupingCounts.set(c, (creatorGroupingCounts.get(c) || 0) + 1);
      });
    });
    if (allGroupingsCreatorFilter !== 'all' && !availCreators.includes(allGroupingsCreatorFilter)) {
      allGroupingsCreatorFilter = 'all';
    }
    const optsHtml = [
      `<option value="all">👤 All Creators (${allItems.length})</option>`,
      ...availCreators.map(c => {
        const cnt = creatorGroupingCounts.get(c) || 0;
        return `<option value="${escapeHtml(c)}">👤 ${escapeHtml(c)} (${cnt})</option>`;
      }),
    ].join('');
    creatorSel.innerHTML = optsHtml;
    creatorSel.value = allGroupingsCreatorFilter;
  }
  if (totalBadge) {
    totalBadge.textContent = `${allGroupingsData.total_groupings} groupings (${allGroupingsData.moments_count} Moments · ${allGroupingsData.unassigned_count} Unassigned)`;
  }
  if (assetsBadge) {
    assetsBadge.textContent = `${allGroupingsData.total_assets.toLocaleString()} assets`;
  }
  if (avgBadge) {
    avgBadge.textContent = `Overall Avg ${allGroupingsData.overall_avg_score.toFixed(4)}`;
  }

  const libStatus = allGroupingsData.library_status;
  const orgBadgeEl = document.getElementById('organizer-lib-status-badge');
  const orgCountsEl = document.getElementById('organizer-lib-counts-note');
  const orgBtnEl = document.getElementById('btn-activate-organizer-library') as HTMLButtonElement | null;
  if (libStatus && orgBadgeEl) {
    if (!libStatus.organizer_exists) {
      orgBadgeEl.className = 'badge badge-xs badge-amber font-mono';
      orgBadgeEl.textContent = '➕ Target: Media Organizer.photoslibrary Not Created Yet';
      orgBadgeEl.title = `Expected at ${libStatus.organizer_library_path}`;
      if (orgBtnEl) orgBtnEl.textContent = '➕ Create Media Organizer Library in Photos';
    } else if (libStatus.organizer_active_in_photos && !libStatus.all_media_open_in_photos) {
      orgBadgeEl.className = 'badge badge-xs badge-green font-mono';
      orgBadgeEl.textContent = '🟢 Target: Media Organizer Active in Photos';
      orgBadgeEl.title = libStatus.organizer_library_path;
      if (orgBtnEl) orgBtnEl.textContent = '⚡ Focus Media Organizer in Photos';
    } else {
      orgBadgeEl.className = 'badge badge-xs badge-blue font-mono';
      orgBadgeEl.textContent = libStatus.all_media_open_in_photos
        ? '⚠️ Photos Open on All-Media (Will Switch on Write)'
        : '🟡 Target: Media Organizer Ready on SSD';
      orgBadgeEl.title = libStatus.organizer_library_path;
      if (orgBtnEl) orgBtnEl.textContent = '⚡ Activate Media Organizer in Photos';
    }
    if (orgCountsEl) {
      orgCountsEl.textContent = `${allGroupingsData.in_organizer_count ?? 0} groupings · ${libStatus.mapped_assets_count} mapped assets`;
    }
    const pruneBtn = document.getElementById('btn-open-prune-unalbumed-modal') as HTMLButtonElement | null;
    if (pruneBtn) {
      if (libStatus.organizer_exists) {
        const uCnt = libStatus.unalbumed_non_fav_count ?? 0;
        const uBytes = libStatus.unalbumed_non_fav_bytes ?? 0;
        pruneBtn.style.display = 'inline-flex';
        pruneBtn.className = uCnt > 0 ? 'btn btn-xs btn-amber' : 'btn btn-xs btn-outline';
        pruneBtn.textContent = uCnt > 0 ? `🧹 Prune Unalbumed (${uCnt} · ${formatBytes(uBytes)})` : '🧹 Prune Unalbumed (0)';
      } else {
        pruneBtn.style.display = 'none';
      }
    }
  }

  const bySt = allGroupingsData.by_status || {};
  const statusPillsDef: Array<{ key: string; label: string }> = [
    { key: 'all', label: `All (${allItems.length})` },
    { key: 'ReadyToPublish', label: `🚀 Ready to Publish (${bySt['ReadyToPublish'] || 0})` },
    { key: 'Unassigned', label: `🟣 Unassigned (${bySt['Unassigned'] || 0})` },
    { key: 'M100', label: `📁 M100 (${bySt['M100'] || 0})` },
    { key: 'M200', label: `🟡 M200 TBC (${bySt['M200'] || 0})` },
    { key: 'M300', label: `📦 M300 (${bySt['M300'] || 0})` },
    { key: 'M400', label: `✅ M400 Curated (${bySt['M400'] || 0})` },
    { key: 'M450', label: `🚀 M450 Part-Pub (${bySt['M450'] || 0})` },
    { key: 'M500', label: `🏁 M500 Complete (${bySt['M500'] || 0})` },
    { key: 'M500_v1', label: `⚠️ M500 v1 All-Media (${bySt['M500_v1'] || 0})` },
    { key: 'Subevents', label: `🌿 Subevents (${bySt['Subevents'] || 0})` },
    { key: 'Duplicates', label: `♻️ Duplicates (${bySt['Duplicates'] || 0})` },
    { key: 'Disjoint', label: `🔀 Disjoint <2 (${bySt['Disjoint'] || 0})` }
  ];

  if (pillsEl) {
    pillsEl.innerHTML = statusPillsDef
      .map(
        p =>
          `<button type="button" class="disjoint-target-chip${allGroupingsStatusFilter === p.key ? ' active' : ''}" data-grp-status-filter="${escapeHtml(p.key)}">${escapeHtml(p.label)}</button>`
      )
      .join('');
    pillsEl.querySelectorAll<HTMLButtonElement>('[data-grp-status-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        allGroupingsStatusFilter = btn.dataset.grpStatusFilter || 'all';
        renderAllUnifiedGroupings();
      });
    });
  }

  const filtered = allItems.filter(g => {
    if (allGroupingsStatusFilter !== 'all') {
      if (allGroupingsStatusFilter === 'Disjoint') {
        if (!g.is_disjoint) return false;
      } else if (allGroupingsStatusFilter === 'Subevents') {
        if (!g.has_subevents && !g.parent_moment_name) return false;
      } else if (allGroupingsStatusFilter === 'Duplicates') {
        if (!g.is_duplicate_group && !g.is_deduped_group) return false;
      } else if (allGroupingsStatusFilter === 'ReadyToPublish') {
        const pend = g.pending_publish_count ?? 0;
        if (!g.curation_matches_log || !['M300', 'M400', 'M450'].includes(g.moment_status) || pend <= 0) return false;
      } else if (allGroupingsStatusFilter === 'M500_v1') {
        if (g.moment_status !== 'M500' || g.pipeline_version !== 'v1') return false;
      } else if (g.moment_status !== allGroupingsStatusFilter) {
        return false;
      }
    }
    if (allGroupingsBatchFilter !== 'all') {
      const has600 = g.batches.some(b => parseInt(b.status_code, 10) >= 600);
      const hasUnder600 = g.batches.some(b => {
        const n = parseInt(b.status_code, 10);
        return !Number.isNaN(n) && n < 600;
      });
      if (allGroupingsBatchFilter === '600_plus' && !has600) return false;
      if (allGroupingsBatchFilter === 'under_600' && !hasUnder600) return false;
    }
    const isFullyCopied =
      Boolean(g.in_organizer_library) ||
      ((g.organizer_mapped_count || 0) >= g.total_assets && g.total_assets > 0);
    if (allGroupingsLibraryFilter === 'organizer' && !g.in_organizer_library && !(g.organizer_target_folders || []).length) {
      return false;
    }
    if (allGroupingsLibraryFilter === 'source_only' && isFullyCopied) {
      return false;
    }
    if (allGroupingsPipelineFilter !== 'all') {
      const pv = g.pipeline_version || '';
      if (allGroupingsPipelineFilter === 'older') {
        if (!pv || pv === 'v4') return false;
      } else if (pv !== allGroupingsPipelineFilter) {
        return false;
      }
    }
    if (allGroupingsFeaturedKindFilter !== 'all') {
      const fk = g.featured_kind || '';
      if (fk !== allGroupingsFeaturedKindFilter && fk !== 'both') {
        return false;
      }
    }
    if (allGroupingsCreatorFilter !== 'all') {
      if (!(g.creators || []).includes(allGroupingsCreatorFilter)) {
        return false;
      }
    }
    if (allGroupingsSearchQuery) {
      const cachedGrpAssets = unifiedGroupingAssetsCache.get(g.grouping_id) || [];
      const hay = [
        g.name,
        g.moment_status,
        g.status_detail,
        g.tag_summary,
        ...(g.creators || []),
        g.rule_reason || '',
        g.shutterfly_url || '',
        g.youtube_url || '',
        g.parent_moment_name || '',
        ...(g.subevents || []).map(sb => sb.name),
        ...(g.photos_folders || []).map(pf => `${pf.parent_folder} ${pf.full_path}`),
        ...(g.organizer_target_folders || []).map(ot => `${ot.album_name} ${ot.full_path}`),
        ...(g.source_all_media_folders || []).map(am => `${am.album_name} ${am.parent_folder} ${am.full_path}`),
        ...g.batches.map(b => `${b.month} ${b.status_code}`),
        ...(g.asset_filenames || []),
        ...(g.asset_ids || []),
        ...(g.preview_assets || []).map(pa => `${pa.filename} ${pa.asset_id}`),
        ...(g.inline_assets || []).map(ia => `${ia.original_filename} ${ia.asset_id}`),
        ...cachedGrpAssets.map(ca => `${ca.original_filename} ${ca.asset_id}`)
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(allGroupingsSearchQuery)) return false;
    }
    return true;
  });

  const tieBreakGroupOrder = (a: UnifiedGroupingItem, b: UnifiedGroupingItem): number =>
    (a.is_deduped_group ? 1 : 0) - (b.is_deduped_group ? 1 : 0) ||
    (a.is_duplicate_group ? 1 : 0) - (b.is_duplicate_group ? 1 : 0) ||
    (a.in_organizer_library ? 0 : 1) - (b.in_organizer_library ? 0 : 1) ||
    b.total_assets - a.total_assets ||
    momentNameFormatTier(a.name) - momentNameFormatTier(b.name) ||
    (a.paradigm_confirmed ? 0 : 1) - (b.paradigm_confirmed ? 0 : 1) ||
    ((a.photos_folders?.length ? 0 : 1) - (b.photos_folders?.length ? 0 : 1)) ||
    a.name.localeCompare(b.name);

  filtered.sort((a, b) => {
    if (allGroupingsSortMode === 'qual_avg') {
      return b.qualified_avg_score - a.qualified_avg_score || b.avg_score - a.avg_score || tieBreakGroupOrder(a, b);
    }
    if (allGroupingsSortMode === 'count') {
      return b.total_assets - a.total_assets || b.avg_score - a.avg_score || tieBreakGroupOrder(a, b);
    }
    if (allGroupingsSortMode === 'rank_score') {
      return b.rank_score - a.rank_score || b.avg_score - a.avg_score || tieBreakGroupOrder(a, b);
    }
    if (allGroupingsSortMode === 'date') {
      return (b.earliest_date || '').localeCompare(a.earliest_date || '') || b.avg_score - a.avg_score || tieBreakGroupOrder(a, b);
    }
    return b.avg_score - a.avg_score || tieBreakGroupOrder(a, b);
  });

  if (visiblePill) {
    visiblePill.textContent = `${filtered.length} / ${allItems.length} shown`;
  }

  if (!filtered.length) {
    listEl.innerHTML =
      '<div class="text-center text-muted font-mono" style="padding: 1.5rem;">No groupings match the current filters.</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((g, idx) => {
      const isExpanded = expandedUnifiedGroupingIds.has(g.grouping_id);
      const stCls = groupingMomentStatusBadgeClass(g.moment_status);
      const taggedHtml = deps.renderMomentTaggedBadge(g.is_tagged, g.paradigm_confirmed, g.tag_summary);
      const disjHtml = g.is_disjoint
        ? '<span class="badge badge-xs badge-red font-mono" title="Fewer than 2 qualified assets">🔀 &lt;2 Qual</span>'
        : '';

      const batchesHtml =
        g.batches.length <= 3
          ? g.batches
            .map(
              b =>
                `<span class="badge badge-xs ${batchStatusBadgeClass(b.status_code)} font-mono" title="${b.count} asset(s) in batch ${escapeHtml(b.month)} (status ${escapeHtml(b.status_code)})">📅 ${escapeHtml(b.month)} · ${escapeHtml(b.status_code)}</span>`
            )
            .join('')
          : `<span class="badge badge-xs ${batchStatusBadgeClass(g.batches[0].status_code)} font-mono" title="${escapeHtml(
            g.batches.map(b => `${b.month} [${b.status_code}] (${b.count})`).join(', ')
          )}">📅 ${escapeHtml(g.batches[0].month)}..${escapeHtml(g.batches[g.batches.length - 1].month)} (${g.batches.length} batches)</span>`;

      const photosFolders = g.photos_folders || [];
      const orgFolders = photosFolders.filter(pf => pf.library_scope === 'organizer');
      const legacyFolders = photosFolders.filter(pf => pf.library_scope !== 'organizer');
      const orgTargets = g.organizer_target_folders || [];
      const srcAllMedia = g.source_all_media_folders || [];
      const sampleAid = g.preview_assets?.[0]?.asset_id || '';
      let photosFolderPillHtml = '';
      if (orgFolders.length > 0) {
        const primaryOrg = orgFolders[0];
        const primaryOrgPath = primaryOrg?.full_path || '';
        const primaryOrgAlbum = primaryOrg?.album_name || g.name;
        const pathLabel = orgFolders.map(pf => pf.full_path).join(' + ');
        photosFolderPillHtml = `<button type="button" class="badge badge-xs badge-green font-mono pub-badge-link btn-ugrp-open-photos" data-grouping-id="${escapeHtml(g.grouping_id)}" data-library-scope="organizer" data-album-name="${escapeHtml(primaryOrgAlbum)}" data-full-path="${escapeHtml(primaryOrgPath)}" data-sample-aid="${escapeHtml(sampleAid)}" title="${escapeHtml(
          `In Media Organizer.photoslibrary:\n${orgFolders.map(pf => `• ${pf.full_path}${pf.asset_count ? ` (${pf.asset_count})` : ''}`).join('\n')}\nClick to open in Media Organizer Photos`
        )}">⚡ Media Organizer: ${escapeHtml(pathLabel)} ↗</button>`;
        if (showAllMediaSourceLinks && srcAllMedia.length > 0) {
          const topSrc = srcAllMedia[0];
          const extraSrcCnt = srcAllMedia.length - 1;
          const srcLabel = `${topSrc.parent_folder}/${topSrc.album_name}${topSrc.all_migrated ? ' ✓' : ` (${topSrc.matched_count}/${topSrc.source_total_count})`}${extraSrcCnt > 0 ? ` +${extraSrcCnt}` : ''}`;
          photosFolderPillHtml += ` <button type="button" class="badge badge-xs badge-outline font-mono pub-badge-link btn-ugrp-open-photos" data-grouping-id="${escapeHtml(g.grouping_id)}" data-library-scope="all_media" data-album-name="${escapeHtml(topSrc.album_name)}" data-full-path="${escapeHtml(topSrc.full_path)}" data-sample-aid="${escapeHtml(sampleAid)}" title="${escapeHtml(
            `Legacy source folder(s) still in All-Media.photoslibrary (Read-Only):\n${srcAllMedia.map(am => `• ${am.parent_folder}/${am.album_name} — ${am.all_migrated ? 'all active assets migrated (can be manually deleted in Photos)' : `${am.matched_count}/${am.source_total_count} migrated`}`).join('\n')}\nClick to spotlight in All-Media Photos if you want to delete manually`
          )}">📀 All-Media: ${escapeHtml(srcLabel)} ↗</button>`;
        }
      } else {
        if (legacyFolders.length > 0) {
          photosFolderPillHtml = `<span class="badge badge-xs badge-outline font-mono" title="${escapeHtml(
            `Source library (All-Media — read-only):\n${legacyFolders.map(pf => `• ${pf.full_path}${pf.asset_count ? ` (${pf.asset_count})` : ''}`).join('\n')}`
          )}">📀 All-Media: ${escapeHtml(
            Array.from(new Set(legacyFolders.map(pf => pf.parent_folder))).join(' + ')
          )}</span>`;
        } else if (g.parent_folders.length) {
          photosFolderPillHtml = `<span class="badge badge-xs badge-outline font-mono">📀 All-Media: ${escapeHtml(g.parent_folders.join(' + '))}</span>`;
        }
        if (orgTargets.length > 0) {
          const topTarget = orgTargets[0];
          const extraTargetsCnt = orgTargets.length - 1;
          const targetSummary = `${topTarget.full_path} (${topTarget.matched_count}/${g.total_assets})${extraTargetsCnt > 0 ? ` +${extraTargetsCnt}` : ''}`;
          photosFolderPillHtml += `${photosFolderPillHtml ? ' ' : ''}<button type="button" class="badge badge-xs badge-green font-mono pub-badge-link btn-ugrp-open-photos" data-grouping-id="${escapeHtml(g.grouping_id)}" data-library-scope="organizer" data-album-name="${escapeHtml(topTarget.album_name)}" data-full-path="${escapeHtml(topTarget.full_path)}" data-sample-aid="${escapeHtml(sampleAid)}" title="${escapeHtml(
            `Asset(s) copied into Media Organizer.photoslibrary:\n${orgTargets.map(ot => `• ${ot.full_path} (${ot.matched_count}/${g.total_assets})`).join('\n')}\nClick to open folder in Media Organizer Photos`
          )}">⚡ Media Organizer → ${escapeHtml(targetSummary)} ↗</button>`;
        }
      }

      const curatedFinderPillHtml = [
        g.published_folder_exists
          ? `<button type="button" class="badge badge-xs badge-green font-mono pub-badge-link btn-ugrp-open-curated" data-moment-name="${escapeHtml(g.name)}" data-folder-kind="published" title="Open Published folder on LaCie in Finder">📦 Published ↗</button>`
          : '',
        g.curated_folder_exists
          ? `<button type="button" class="badge badge-xs badge-outline font-mono pub-badge-link btn-ugrp-open-curated" data-moment-name="${escapeHtml(g.name)}" data-folder-kind="curated" title="Open exported Curated folder on LaCie in Finder">📂 Curated ↗</button>`
          : ''
      ]
        .filter(Boolean)
        .join(' ');

      const sfCnt = g.shutterfly_count || 0;
      const ytCnt = g.youtube_count || 0;
      const sfUrl = (g.shutterfly_url || '').trim();
      const ytUrl = (g.youtube_url || '').trim();
      const isPublishedOrLinked = g.published_count > 0 || Boolean(sfUrl) || Boolean(ytUrl);

      let sfLinkHtml = '';
      if (sfUrl) {
        sfLinkHtml = `<a href="${escapeHtml(sfUrl)}" target="_blank" rel="noopener noreferrer" class="badge badge-xs badge-amber font-mono pub-badge-link" title="Open Shutterfly Album: ${escapeHtml(sfUrl)}">📷 Shutterfly${sfCnt > 0 ? `: ${sfCnt}` : ''} ↗</a>`;
      } else if (sfCnt > 0) {
        sfLinkHtml = `<button type="button" class="badge badge-xs badge-amber font-mono pub-badge-link pub-badge-unset btn-ugrp-edit-pub-urls" data-grouping-id="${escapeHtml(g.grouping_id)}" title="No Shutterfly Album URL saved yet — click to enter album link">📷 Shutterfly: ${sfCnt} +Link</button>`;
      }

      let ytLinkHtml = '';
      if (ytUrl) {
        ytLinkHtml = `<a href="${escapeHtml(ytUrl)}" target="_blank" rel="noopener noreferrer" class="badge badge-xs badge-purple font-mono pub-badge-link" title="Open YouTube Video: ${escapeHtml(ytUrl)}">🎥 YouTube${ytCnt > 0 ? `: ${ytCnt}` : ''} ↗</a>`;
      } else if (ytCnt > 0) {
        ytLinkHtml = `<button type="button" class="badge badge-xs badge-purple font-mono pub-badge-link pub-badge-unset btn-ugrp-edit-pub-urls" data-grouping-id="${escapeHtml(g.grouping_id)}" title="No YouTube Video URL saved yet — click to enter video link">🎥 YouTube: ${ytCnt} +Link</button>`;
      }

      const editPubLinksBtnHtml = isPublishedOrLinked
        ? `<button type="button" class="pub-edit-url-btn btn-ugrp-edit-pub-urls" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Set or Edit Shutterfly Album / YouTube Video URLs">🔗</button>`
        : '';

      const isEditingUrls = editingUnifiedGroupingPubUrlId === g.grouping_id;
      const pubUrlEditorHtml = isEditingUrls
        ? `
          <div class="pub-url-editor" data-ugrp-url-editor="${escapeHtml(g.grouping_id)}" style="padding: 0.55rem 0.85rem 0.65rem; margin-top: 0; background: rgba(15, 23, 42, 0.92);">
            <div class="pub-url-row">
              <span class="pub-url-label">📷 Shutterfly:</span>
              <input type="url" class="pub-url-input" data-ugrp-sf-input="${escapeHtml(g.grouping_id)}" placeholder="https://photos.shutterfly.com/album/..." value="${escapeHtml(sfUrl)}" />
              <a href="https://photos.shutterfly.com/" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-outline" title="Open Shutterfly to copy album link">Open ↗</a>
            </div>
            <div class="pub-url-row">
              <span class="pub-url-label">🎥 YouTube:</span>
              <input type="url" class="pub-url-input" data-ugrp-yt-input="${escapeHtml(g.grouping_id)}" placeholder="https://youtu.be/... or https://www.youtube.com/watch?v=..." value="${escapeHtml(ytUrl)}" />
              <a href="https://studio.youtube.com/" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-outline" title="Open YouTube Studio to copy video link">Studio ↗</a>
            </div>
            <div style="display: flex; justify-content: flex-end; gap: 0.4rem; margin-top: 0.15rem;">
              <button type="button" class="btn btn-xs btn-outline btn-ugrp-cancel-pub-urls" data-grouping-id="${escapeHtml(g.grouping_id)}">Cancel</button>
              <button type="button" class="btn btn-xs btn-green btn-ugrp-save-pub-urls" data-grouping-id="${escapeHtml(g.grouping_id)}">Save Links</button>
            </div>
          </div>
        `
        : '';

      const statusDetailNote = `<span class="text-muted">${escapeHtml(g.status_detail)}</span>`;

      const evTot = g.event_total_assets || g.total_assets;
      const fallbackExp = deps.computeExpectedCuratedStats(evTot);
      const expCurCnt = g.expected_curated_count ?? fallbackExp.expected;
      const expCurLn = g.expected_curated_ln ?? fallbackExp.lnRaw;
      const isCuratedRow =
        Boolean(g.curation_matches_log) &&
        (g.moment_status === 'M300' ||
          g.moment_status === 'M400' ||
          g.moment_status === 'M450' ||
          g.moment_status === 'M500' ||
          g.curated_count > 0);
      const isCompletedM500Row = g.moment_status === 'M500' && g.published_count > 0;
      const isUmbrellaRow = Boolean(g.has_subevents);
      const childSubs = g.subevents || [];
      const unsplitCntRow = g.unsplit_assets_count ?? g.total_assets;
      const mismatchCurCnt = g.curation_mismatch_count || 0;
      const expCurPillHtml = isUmbrellaRow
        ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml(
            `Umbrella Multi-Day / Composite Event — locked from advancing to Curation/Publishing directly.\nClick '🌿 Split Subevents' to curate Subevents individually (${childSubs.length} Subevent(s) created · ${unsplitCntRow}/${g.total_assets} assets unsplit).`
          )}">🗂️ Umbrella · Subevents (${childSubs.length})</span>`
        : g.featured_kind === 'asset'
          ? `<span class="badge badge-xs badge-purple font-mono" title="Asset Featured Category — Logarithmic Curation Rule does not apply (${g.total_assets} featured asset(s))">🌟 Featured Assets: ${g.total_assets}</span>`
          : isCuratedRow
            ? `<span class="badge badge-xs badge-blue font-mono" title="${escapeHtml(
                `${g.total_assets} total asset(s) in this Moment · ${g.curated_count} curated keeper(s) matching logarithmic target round(ln(${evTot})) = ${expCurCnt} (ln(${evTot}) = ${expCurLn.toFixed(2)})`
              )}">✅ Curated: ${g.curated_count} / ${g.total_assets} (🎯 ln ${evTot}=${expCurCnt})</span>`
            : `<span class="badge badge-xs badge-purple font-mono" title="${escapeHtml(
                `Expected curated count = round(ln(${evTot})) = ${expCurCnt} (ln(${evTot}) = ${expCurLn.toFixed(2)})`
              )}">🎯 Exp Cur: ${expCurCnt} (ln ${evTot})</span>`;
      const subeventLineagePillHtml = g.parent_moment_name
        ? `<button type="button" class="badge badge-xs badge-cyan font-mono pub-badge-link btn-ugrp-open-parent-subevents" data-parent-moment="${escapeHtml(g.parent_moment_name)}" title="${escapeHtml(
            `Subevent split from Umbrella Event '${g.parent_moment_name}' — click to view all sibling Subevents & remaining subgroupings`
          )}">↳ Subevent of: ${escapeHtml(g.parent_moment_name)}</button>`
        : isUmbrellaRow && childSubs.length > 0
          ? childSubs
              .slice(0, 3)
              .map(
                sb =>
                  `<span class="badge badge-xs badge-outline font-mono" style="border-color: rgba(6, 182, 212, 0.45); color: #a5f3fc;" title="${escapeHtml(
                    `Child Subevent: ${sb.name} (${sb.moment_status} · ${sb.total_assets} assets · Avg ${sb.avg_score.toFixed(4)})`
                  )}">↳ ${escapeHtml(sb.name)} (${escapeHtml(sb.moment_status)})</span>`
              )
              .join(' ') + (childSubs.length > 3 ? ` <span class="badge badge-xs badge-outline font-mono">+${childSubs.length - 3} more</span>` : '')
          : '';
      const pubProgressPillHtml =
        g.kind === 'moment' && !g.is_deduped_group
          ? g.published_count > 0
            ? `<span class="badge badge-xs ${isCompletedM500Row ? 'badge-green' : 'badge-amber'} font-mono" title="${escapeHtml(
                `${g.published_count} asset(s) published so far${isCuratedRow ? ` out of ${g.curated_count} curated keeper(s)` : ''}`
              )}">📢 Published: ${g.published_count}${isCuratedRow ? ` / ${g.curated_count}` : ''}</span>`
            : isCuratedRow
              ? `<span class="badge badge-xs badge-outline font-mono" style="border-color: rgba(148, 163, 184, 0.45); color: #cbd5e1;" title="0 of ${g.curated_count} curated keeper(s) published so far — ready to publish">📤 Published: 0 / ${g.curated_count}</span>`
              : ''
          : '';
      const pipelineBadgeHtml =
        g.kind === 'moment' && g.pipeline_version
          ? g.pipeline_version === 'v1'
            ? `<span class="badge badge-xs badge-amber font-mono" title="Published with legacy v1 (All-Media) pipeline — re-curate &amp; republish with the new pipeline">⚠️ v1 · All-Media${isCompletedM500Row ? ' (Re-curate)' : ''}</span>`
            : g.pipeline_version === 'v2'
              ? `<span class="badge badge-xs badge-blue font-mono" title="Curated/Published via v2 (Media Organizer Photos Library)">📦 v2 · Media Organizer Lib</span>`
              : g.pipeline_version === 'v4'
                ? `<span class="badge badge-xs badge-purple font-mono" title="Published via v4 (Featured DB)">🚀 v4 · Featured DB</span>${
                    g.featured_kind === 'both'
                      ? ` <span class="badge badge-xs badge-cyan font-mono" title="Moment Featured (Featured/[Moment])">🏛️ Moment Featured</span> <span class="badge badge-xs badge-purple font-mono" title="Asset Featured (Featured/[Category])">🌟 Asset Featured</span>`
                      : g.featured_kind === 'asset'
                        ? ` <span class="badge badge-xs badge-purple font-mono" title="Asset Featured (Featured/[Category])">🌟 Asset Featured</span>`
                        : g.featured_kind === 'moment'
                          ? ` <span class="badge badge-xs badge-cyan font-mono" title="Moment Featured (Featured/[Moment])">🏛️ Moment Featured</span>`
                          : ''
                  }`
                : `<span class="badge badge-xs badge-green font-mono" title="Curated/Published via v3 (Media Organizer DB-first)">🗄️ v3 · Media Organizer DB</span>`
          : '';
      const mismatchPillHtml =
        !isCuratedRow && !isCompletedM500Row && mismatchCurCnt > 0
          ? `<span class="badge badge-xs badge-amber font-mono" title="${escapeHtml(
            `Prior curation has ${mismatchCurCnt} item(s), which does not match logarithmic expectation ln(${evTot}) = ${expCurCnt}. Treated as uncurated — Publish is locked until curated to ${expCurCnt} keeper(s).`
          )}">⚠️ Uncurated (${mismatchCurCnt} cur ≠ 🎯 ${expCurCnt})</span>`
          : '';
      const pendingPubCnt = isCuratedRow ? (g.pending_publish_count ?? Math.max(0, g.curated_count - g.published_count)) : 0;
      const propPreview = g.proposed_publish_preview || [];
      const propTooltip = propPreview.length
        ? `Step 2B Pending Publishing:\n• Total in Moment: ${g.total_assets} · Curated: ${g.curated_count} · Published: ${g.published_count} · Pending: ${pendingPubCnt}\n• Can Publish: ${g.can_publish_str}\n• Proposed Next (${g.propose_next_str || '—'}): ${propPreview
          .slice(0, 5)
          .map(p => `${p.filename} [${p.score.toFixed(4)}]`)
          .join(', ')}${propPreview.length > 5 ? ` (+${propPreview.length - 5})` : ''}`
        : '';
      const step2bPubPillHtml =
        isCuratedRow && pendingPubCnt > 0
          ? `<span class="badge badge-xs ${g.can_publish_ok ? 'badge-green' : 'badge-amber'} font-mono" title="${escapeHtml(propTooltip)}">${g.can_publish_ok ? '🚀 Can Publish: Yes' : `⏳ Publish: ${escapeHtml(g.can_publish_str)}`
          } · Pending ${pendingPubCnt}${g.propose_next_str && g.propose_next_str !== '—' ? ` · Next: ${escapeHtml(g.propose_next_str)}` : ''}</span>`
          : '';

      const hasFeaturedStats = Boolean(
        g.featured_count && g.featured_count > 0 && (g.pipeline_version === 'v4' || g.published_count > 0)
      );
      const countsParts: string[] = [
        `<strong>${g.total_assets}</strong> ${g.kind === 'moment' ? 'in moment' : 'total'}`,
        `<span class="text-green">★ ${g.qualified_assets} qual</span>`
      ];
      if (isUmbrellaRow) {
        countsParts.push(
          `<span style="color:#67e8f9;" title="Umbrella Event: ${unsplitCntRow} of ${g.total_assets} asset(s) not yet assigned to a Subevent">🌿 <strong>${unsplitCntRow}</strong>/${g.total_assets} unsplit</span>`
        );
      } else if (isCuratedRow && g.curated_count > 0) {
        countsParts.push(
          `<span style="color:#93c5fd;" title="Curated ${g.curated_count} out of ${g.total_assets} Moment asset(s) (matches ln(${evTot}) = ${expCurCnt})">✅ <strong>${g.curated_count}</strong>/${g.total_assets} curated ✓</span>`
        );
      } else if (mismatchCurCnt > 0) {
        countsParts.push(
          `<span class="text-amber" title="Legacy/prior curated count (${mismatchCurCnt}) does not match expected ln(${evTot}) = ${expCurCnt}">⚠️ ${mismatchCurCnt} prior cur ≠ 🎯 ${expCurCnt} exp</span>`
        );
      } else if (hasFeaturedStats && g.published_count > 0) {
        countsParts.push(
          `<span style="color:#6ee7b7;" title="Featured/published keepers out of ${g.total_assets} total Moment asset(s)">🌟 <strong>${g.featured_count}</strong>/${g.total_assets} featured</span>`
        );
      } else {
        countsParts.push(
          `<span style="color:#c4b5fd;" title="0 curated so far · expected round(ln(${evTot})) = ${expCurCnt} (ln=${expCurLn.toFixed(2)})">🎯 <strong>0</strong>/${expCurCnt} curated</span>`
        );
      }
      if ((isCuratedRow || mismatchCurCnt > 0) && hasFeaturedStats && g.pipeline_version === 'v4') {
        countsParts.push(
          `<span style="color:#6ee7b7;" title="Featured/published keepers (${g.featured_count} asset(s))">🌟 <strong>${g.featured_count}</strong> featured</span>`
        );
      }
      if (g.to_be_curated_count > 0) countsParts.push(`<span class="text-amber">🟡 ${g.to_be_curated_count} TBC</span>`);
      if (g.published_count > 0) {
        countsParts.push(
          `<span class="text-green">📢 <strong>${g.published_count}</strong>${isCuratedRow ? `/${g.curated_count}` : ''} published</span>`
        );
      } else if (g.kind === 'moment' && !g.is_deduped_group && !isUmbrellaRow) {
        countsParts.push(
          `<span class="text-muted">📤 <strong>0</strong> published${pendingPubCnt > 0 && isCuratedRow ? ` (${pendingPubCnt} pending)` : ''}</span>`
        );
      } else if (isUmbrellaRow) {
        countsParts.push('<span class="text-muted">🔒 Subevents publish only</span>');
      }
      if (g.published_count > 0 && pendingPubCnt > 0 && isCuratedRow) {
        countsParts.push(`<span class="text-green">📤 ${pendingPubCnt} pending</span>`);
      }
      if (g.duplicate_count > 0) countsParts.push(`<span class="text-amber">♻️ ${g.duplicate_count} dup</span>`);

      const thumbsHtml = (g.preview_assets || [])
        .slice(0, 5)
        .map(pa => {
          const isCurThumb = Boolean(isCuratedRow && pa.is_curated);
          const isUncurInCuratedRow = Boolean(isCuratedRow && !pa.is_curated);
          const thumbStyle = isCurThumb
            ? 'border: 2px solid #10b981; box-shadow: 0 0 0 1px rgba(16, 185, 129, 0.35);'
            : isUncurInCuratedRow
              ? 'opacity: 0.48; filter: saturate(0.75); border: 1px dashed rgba(148, 163, 184, 0.5);'
              : '';
          const statePrefix = isCurThumb
            ? pa.is_published
              ? '✅ Curated & Published · '
              : '✅ Curated Keeper (Unpublished) · '
            : isUncurInCuratedRow
              ? '📁 In Moment (Not Curated) · '
              : '';
          const cornerBadge = isCurThumb
            ? `<span style="position:absolute; right:-3px; bottom:-3px; background:${pa.is_published ? '#059669' : '#2563eb'}; color:#fff; font-size:0.52rem; line-height:1; padding:1px 3px; border-radius:4px; pointer-events:none; font-weight:700;">${pa.is_published ? '📢' : '✓'}</span>`
            : '';
          return `<span style="position:relative; display:inline-flex;">
            <img class="ugrp-inline-thumb" style="${thumbStyle}" data-grouping-id="${escapeHtml(g.grouping_id)}" data-asset-id="${escapeHtml(pa.asset_id)}" src="/api/media/cleanup/thumbnail/${encodeURIComponent(pa.asset_id)}" alt="${escapeHtml(pa.filename)}" title="${escapeHtml(`${statePrefix}${pa.filename} · Score ${pa.score.toFixed(4)}`)}" loading="lazy" />
            ${cornerBadge}
          </span>`;
        })
        .join('');
      const extraThumbCnt = Math.max(0, g.total_assets - 5);

      const allCopiedToOrganizer =
        Boolean(g.in_organizer_library) &&
        ((g.organizer_mapped_count || 0) >= g.total_assets && g.total_assets > 0);
      const isTaggingCompleteRow = g.kind === 'moment' && Boolean(g.is_tagged);
      const tagBtnLabel = allCopiedToOrganizer ? '🏷️ Moment Tagging' : '🏷️ Tag &amp; Copy';
      const lockedCurateRowBtn = `<button type="button" class="btn btn-xs btn-outline" disabled style="opacity: 0.45; cursor: not-allowed;" title="Locked — complete Moment Tagging (Step 1 &amp; Step 2) first before Manual Curation">🔒 Curate (${expCurCnt})</button>`;
      const dupGroupPillHtml = g.is_deduped_group
        ? `<span class="badge badge-xs badge-amber font-mono" title="${escapeHtml(
          `Deduplicated into '${g.duplicate_of_moment || ''}' — click Remove on the right to open All-Media.photoslibrary and manually delete this legacy Moment in Photos`
        )}">♻️ Deduped → ${escapeHtml(g.duplicate_of_moment || 'Primary')}</span>`
        : g.is_duplicate_group && g.duplicate_of_moment
          ? `<span class="badge badge-xs badge-amber font-mono" title="${escapeHtml(
            `100% of this group's active assets already belong to '${g.duplicate_of_moment}' — click Dedup to reconcile DB tags & switch button to Remove (All-Media link)`
          )}">♻️ Dup of: ${escapeHtml(g.duplicate_of_moment)}</span>`
          : '';
      const removeTargetFolder = legacyFolders[0] || srcAllMedia[0];
      const removeAlbumName = removeTargetFolder?.album_name || g.name;
      const removeFullPath = removeTargetFolder?.full_path || '';
      const dedupRowBtnHtml =
        g.is_duplicate_group && !g.is_deduped_group && g.duplicate_of_moment
          ? `<button type="button" class="btn btn-xs btn-amber btn-ugrp-row-action" data-action="dedup" data-grouping-id="${escapeHtml(g.grouping_id)}" title="${escapeHtml(
            `Deduplicate '${g.name}' into '${g.duplicate_of_moment}' — merges DB tags & changes button to Remove (All-Media link)`
          )}">♻️ Dedup</button>`
          : '';
      const quickActionHtml = g.is_deduped_group
        ? `<button type="button" class="btn btn-xs btn-red btn-ugrp-open-photos" data-grouping-id="${escapeHtml(g.grouping_id)}" data-is-remove-link="1" data-library-scope="all_media" data-album-name="${escapeHtml(removeAlbumName)}" data-full-path="${escapeHtml(removeFullPath)}" data-sample-aid="${escapeHtml(sampleAid)}" title="${escapeHtml(
          `Deduped into '${g.duplicate_of_moment || ''}' — click to open '${removeAlbumName}' in All-Media.photoslibrary (Read-Only) so you can manually delete the Moment from Apple Photos`
        )}">🗑️ Remove</button>
           <button type="button" class="btn btn-xs btn-icon btn-ugrp-row-action" data-action="dismiss_dedup" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Already deleted from All-Media in Photos? Click to dismiss this row">✕</button>`
        : isUmbrellaRow
          ? `<button type="button" class="btn btn-xs btn-cyan btn-ugrp-row-action" data-action="split_subevents" data-grouping-id="${escapeHtml(g.grouping_id)}" title="${escapeHtml(
              `Open Split Subevents for '${g.name}' — view suggested location/timestamp subgroupings with scores & create Subevents in Moments`
            )}">🌿 Split Subevents${childSubs.length > 0 ? ` (${unsplitCntRow} left)` : ''}</button>${
              childSubs.length > 0 && unsplitCntRow === 0 && g.in_organizer_library
                ? ` <button type="button" class="btn btn-xs btn-red btn-ugrp-row-action" data-action="remove_umbrella_album" data-grouping-id="${escapeHtml(g.grouping_id)}" title="All assets are split into Subevents — remove redundant Moments/${escapeHtml(g.name)} album from Media Organizer.photoslibrary so unselected Subevent assets can be pruned">🗑️ Remove Umbrella Album</button>`
                : ''
            }`
          : !isTaggingCompleteRow
          ? g.kind === 'unassigned'
            ? `<button type="button" class="btn btn-xs btn-cyan btn-ugrp-row-action" data-action="assign" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Step 1: Tagging &amp; Moment Creation · Step 2: Merge Same-Event Assets">🏷️ Moment Tagging</button>
               ${lockedCurateRowBtn}`
            : `${dedupRowBtnHtml}
               <button type="button" class="btn btn-xs ${allCopiedToOrganizer ? 'btn-outline' : 'btn-cyan'} btn-ugrp-row-action" data-action="tag" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Step 1: Tagging &amp; Moment Creation · Step 2: Merge Same-Event Assets">${tagBtnLabel}</button>
               ${lockedCurateRowBtn}`
          : isCuratedRow && pendingPubCnt > 0
            ? `<button type="button" class="btn btn-xs ${g.published_count > 0 ? 'btn-purple' : 'btn-green'} btn-ugrp-row-action" data-action="publish" data-grouping-id="${escapeHtml(g.grouping_id)}" title="${escapeHtml(propTooltip || `Review & publish ${pendingPubCnt} curated asset(s) for '${g.name}'`)}">🚀 Publish (${pendingPubCnt})</button>${
                g.featured_kind === 'asset'
                  ? ''
                  : `
               <button type="button" class="btn btn-xs btn-outline btn-ugrp-row-action" data-action="curate" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Adjust manual curation (or expand Retag to reset pipeline)">🎨 Curate</button>`
              }`
            : isCompletedM500Row
              ? `<button type="button" class="btn btn-xs btn-outline btn-ugrp-row-action" data-action="publish" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Publish / Republish dialog">🔄 Republish</button>${
                  g.featured_kind === 'asset'
                    ? ''
                    : `
                 <button type="button" class="btn btn-xs btn-outline btn-ugrp-row-action" data-action="curate" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Adjust manual curation (or expand Retag to reset pipeline)">🎨 Curate</button>`
                }`
              : `${dedupRowBtnHtml}
                 <button type="button" class="btn btn-xs btn-purple btn-ugrp-row-action" data-action="curate" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Manually curate ${expCurCnt} keepers (ln ${evTot}) into Curated &amp; Ready to Publish">🎨 Curate (${expCurCnt})</button>`;
      const deleteMomentBtnHtml =
        g.kind === 'moment' && !g.is_deduped_group && g.in_organizer_library
          ? ` <button type="button" class="btn btn-xs btn-icon btn-red btn-ugrp-row-action" data-action="delete_moment" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Delete '${escapeHtml(g.name)}' from Media Organizer Photos Library &amp; DB">🗑️</button>`
          : '';
      const sharedList = g.shared_with || [];
      const shareMomentBtnHtml =
        g.kind === 'moment' && (isCompletedM500Row || g.published_count > 0 || g.pipeline_version === 'v4')
          ? ` <button type="button" class="btn btn-xs ${sharedList.length ? 'btn-green' : 'btn-outline'} btn-ugrp-row-action" data-action="share" data-grouping-id="${escapeHtml(g.grouping_id)}" title="${escapeHtml(
              sharedList.length
                ? `Shared with: ${sharedList.join(', ')} (click to edit)`
                : 'Share Moment — first suggested with participants in the Moment and optionally other subjects'
            )}">🤝 ${sharedList.length ? `Shared (${sharedList.length})` : 'Share'}</button>`
          : '';

      let matchedAssetPillHtml = '';
      if (allGroupingsSearchQuery) {
        const seenFnLc = new Set<string>();
        const matchedFns: string[] = [];
        const pushIfMatch = (fn?: string, aid?: string) => {
          const cleanFn = (fn || '').trim();
          const cleanAid = (aid || '').trim();
          if (
            (cleanFn && cleanFn.toLowerCase().includes(allGroupingsSearchQuery)) ||
            (cleanAid && cleanAid.toLowerCase().includes(allGroupingsSearchQuery))
          ) {
            const label = cleanFn || cleanAid;
            const k = label.toLowerCase();
            if (!seenFnLc.has(k)) {
              seenFnLc.add(k);
              matchedFns.push(label);
            }
          }
        };
        const fns = g.asset_filenames || [];
        const aids = g.asset_ids || [];
        const maxLen = Math.max(fns.length, aids.length);
        for (let i = 0; i < maxLen; i++) {
          pushIfMatch(fns[i], aids[i]);
        }
        (g.preview_assets || []).forEach(pa => pushIfMatch(pa.filename, pa.asset_id));
        (g.inline_assets || []).forEach(ia => pushIfMatch(ia.original_filename, ia.asset_id));
        (unifiedGroupingAssetsCache.get(g.grouping_id) || []).forEach(ca => pushIfMatch(ca.original_filename, ca.asset_id));
        if (matchedFns.length > 0) {
          const previewText =
            matchedFns.length === 1
              ? `📄 ${matchedFns[0]}`
              : `📄 ${matchedFns[0]} (+${matchedFns.length - 1} file${matchedFns.length === 2 ? '' : 's'})`;
          matchedAssetPillHtml = `<span class="badge badge-xs badge-blue font-mono" title="${escapeHtml(
            `Matching asset(s) in this grouping:\n${matchedFns.slice(0, 15).join('\n')}${matchedFns.length > 15 ? `\n(+${matchedFns.length - 15} more)` : ''}`
          )}">${escapeHtml(previewText)}</span>`;
        }
      }

      const creatorsList = g.creators || [];
      const creatorCountsMap = g.creator_counts || {};
      let creatorBadgeHtml = '';
      if (creatorsList.length > 0) {
        const primaryCreator = creatorsList[0];
        const previewCreators = creatorsList.slice(0, 2).join(', ');
        const extraCreatorsCnt = creatorsList.length - 2;
        const creatorLabel = extraCreatorsCnt > 0 ? `${previewCreators} +${extraCreatorsCnt}` : previewCreators;
        const creatorTooltip = `Asset Creator(s): ${creatorsList
          .map(c => `${c}${creatorCountsMap[c] ? ` (${creatorCountsMap[c]})` : ''}`)
          .join(', ')}\nClick to filter by ${primaryCreator}`;
        const isCreatorActive = allGroupingsCreatorFilter === primaryCreator;
        creatorBadgeHtml = `<button type="button" class="badge badge-xs ${isCreatorActive ? 'badge-cyan' : 'badge-outline'} font-mono btn-ugrp-filter-creator" data-creator="${escapeHtml(primaryCreator)}" title="${escapeHtml(creatorTooltip)}">👤 ${escapeHtml(creatorLabel)}</button>`;
      }

      const cachedAssets = unifiedGroupingAssetsCache.get(g.grouping_id);
      const bodyInnerHtml = isExpanded
        ? cachedAssets
          ? renderExpandedGroupingBodyHtml(g, cachedAssets)
          : '<div class="text-muted font-mono" style="padding: 0.6rem;"><div class="spinner-sm" style="display:inline-block;margin-right:0.4rem;"></div>Loading grouping assets...</div>'
        : '';

      return `
        <div class="unified-grouping-card${isExpanded ? ' expanded' : ''}" data-grouping-id="${escapeHtml(g.grouping_id)}">
          <div class="unified-grouping-header" data-toggle-grouping-id="${escapeHtml(g.grouping_id)}">
            <div class="unified-grouping-left">
              <span class="font-mono text-muted" style="font-size: 0.72rem; min-width: 34px; padding-top: 0.1rem;">${isExpanded ? '▾' : '▸'} #${idx + 1}</span>
              <div style="min-width: 0; flex: 1;">
                <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                  <strong style="font-size: 0.85rem; color: var(--text-primary);">${escapeHtml(g.name)}</strong>
                  <span class="badge badge-xs ${stCls} font-mono">${escapeHtml(g.moment_status)}</span>
                  ${pipelineBadgeHtml}
                  ${creatorBadgeHtml}
                  ${matchedAssetPillHtml}
                  ${expCurPillHtml}
                  ${subeventLineagePillHtml}
                  ${pubProgressPillHtml}
                  ${dupGroupPillHtml}
                  ${mismatchPillHtml}
                  ${disjHtml}
                  ${batchesHtml}
                  ${taggedHtml}
                  ${photosFolderPillHtml}
                  ${curatedFinderPillHtml}
                  ${step2bPubPillHtml}
                  ${sfLinkHtml}
                  ${ytLinkHtml}
                  ${editPubLinksBtnHtml}
                </div>
                <div class="unified-grouping-metrics" style="margin-top: 0.24rem; color: var(--text-secondary);">
                  <span>${countsParts.join(' · ')}</span>
                  <span>·</span>
                  ${statusDetailNote}
                  <span>·</span>
                  <span class="text-muted">${escapeHtml(g.date_range)}</span>
                </div>
              </div>
            </div>
            <div class="unified-grouping-right">
              <div style="text-align: right;" class="font-mono">
                ${hasFeaturedStats
                  ? `<div style="font-size: 0.78rem; font-weight: 700; color: #34d399;" title="Featured/published keeper stats (${g.featured_count} asset(s))">★ Featured ${(g.featured_avg_score ?? 0).toFixed(4)} <span class="text-muted" style="font-weight: 500; font-size: 0.64rem;">(${g.featured_count} · ${(g.featured_min_score ?? 0).toFixed(3)}..${(g.featured_max_score ?? 0).toFixed(3)})</span></div>
                     <div style="font-size: 0.74rem; font-weight: 600; color: #fbbf24;" title="Full Moment pool stats (${g.total_assets} asset(s))">Moment Avg ${g.avg_score.toFixed(4)}</div>
                     <div class="text-muted" style="font-size: 0.64rem;">${g.total_assets} in moment · ${g.min_score.toFixed(3)}..${g.max_score.toFixed(3)} · Rank ${g.rank_score.toFixed(2)}</div>`
                  : `<div style="font-size: 0.82rem; font-weight: 700; color: #fbbf24;">Avg ${g.avg_score.toFixed(4)}</div>
                     <div class="text-muted" style="font-size: 0.65rem;">
                       ${isCuratedRow && g.curated_avg_score && g.curated_count < g.total_assets ? `<span style="color:#6ee7b7;" title="Average score of curated keeper(s)">Cur ${g.curated_avg_score.toFixed(4)}</span> · ` : ''}${g.min_score.toFixed(3)}..${g.max_score.toFixed(3)} · Rank ${g.rank_score.toFixed(2)}
                     </div>`}
              </div>
              <div class="unified-grouping-thumbs">
                ${thumbsHtml}
                ${extraThumbCnt > 0 ? `<span class="badge badge-xs badge-outline font-mono">+${extraThumbCnt}</span>` : ''}
              </div>
              ${quickActionHtml}${shareMomentBtnHtml}${deleteMomentBtnHtml}
            </div>
          </div>
          ${pubUrlEditorHtml}
          <div class="unified-grouping-body" data-grouping-body-id="${escapeHtml(g.grouping_id)}">${bodyInnerHtml}</div>
        </div>
      `;
    })
    .join('');

  const itemById = new Map<string, UnifiedGroupingItem>();
  filtered.forEach(g => itemById.set(g.grouping_id, g));

  filtered.forEach(g => {
    if (expandedUnifiedGroupingIds.has(g.grouping_id) && unifiedGroupingAssetsCache.has(g.grouping_id)) {
      const bodyEl = listEl.querySelector<HTMLElement>(
        `.unified-grouping-body[data-grouping-body-id="${CSS.escape(g.grouping_id)}"]`
      );
      if (bodyEl) wireExpandedGroupingBodyEvents(bodyEl, g);
    }
  });

  listEl.querySelectorAll<HTMLElement>('[data-toggle-grouping-id]').forEach(hdrEl => {
    hdrEl.addEventListener('click', async e => {
      if (
        (e.target as HTMLElement).closest(
          '.btn-ugrp-row-action, .ugrp-inline-thumb, .pub-badge-link, .btn-ugrp-edit-pub-urls, .btn-ugrp-open-photos, .btn-ugrp-open-curated, .btn-ugrp-open-parent-subevents, .btn-ugrp-filter-creator, a'
        )
      ) {
        return;
      }
      const gid = hdrEl.dataset.toggleGroupingId || '';
      const g = itemById.get(gid);
      if (!g) return;
      const cardEl = hdrEl.closest<HTMLElement>('.unified-grouping-card');
      const bodyEl = cardEl?.querySelector<HTMLElement>('.unified-grouping-body');
      if (!cardEl || !bodyEl) return;

      if (expandedUnifiedGroupingIds.has(gid)) {
        expandedUnifiedGroupingIds.delete(gid);
        cardEl.classList.remove('expanded');
        const chev = hdrEl.querySelector('span.font-mono');
        if (chev) chev.textContent = chev.textContent?.replace('▾', '▸') || '';
        return;
      }

      expandedUnifiedGroupingIds.add(gid);
      cardEl.classList.add('expanded');
      const chev = hdrEl.querySelector('span.font-mono');
      if (chev) chev.textContent = chev.textContent?.replace('▸', '▾') || '';
      bodyEl.innerHTML =
        '<div class="text-muted font-mono" style="padding: 0.6rem;"><div class="spinner-sm" style="display:inline-block;margin-right:0.4rem;"></div>Loading grouping assets...</div>';
      try {
        const assets = await ensureGroupingAssetsLoaded(g);
        bodyEl.innerHTML = renderExpandedGroupingBodyHtml(g, assets);
        wireExpandedGroupingBodyEvents(bodyEl, g);
      } catch (err: any) {
        bodyEl.innerHTML = `<div class="text-red font-mono" style="padding: 0.6rem;">❌ ${escapeHtml(err?.message || 'Failed loading assets')}</div>`;
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.ugrp-inline-thumb').forEach(imgEl => {
    imgEl.addEventListener('click', async e => {
      e.stopPropagation();
      const gid = imgEl.dataset.groupingId || '';
      const aid = imgEl.dataset.assetId || '';
      const g = itemById.get(gid);
      if (!g || !aid) return;
      try {
        const assets = await ensureGroupingAssetsLoaded(g);
        const isTaggingCompleteThumb = g.kind === 'moment' && Boolean(g.is_tagged);
        const poolN = Math.max(g.event_total_assets || g.total_assets, assets.length);
        const { expected: expCnt } = deps.computeExpectedCuratedStats(poolN);
        const selSet = getOrInitGroupingSelectedSet(gid, assets, poolN, isTaggingCompleteThumb);
        openCleanupPreviewModal(aid, {
          assetIds: assets.map(x => x.asset_id),
          groupLabel: `${g.name} (${g.moment_status})`,
          hideMarkRemoved: true,
          selectedIds: selSet,
          targetSelectionCount: isTaggingCompleteThumb ? expCnt : undefined,
          logPoolTotal: isTaggingCompleteThumb ? poolN : undefined,
          defaultSort: 'score',
          onSelectionChange: () => {
            if (expandedUnifiedGroupingIds.has(gid)) {
              const bodyEl = listEl.querySelector<HTMLElement>(
                `.unified-grouping-body[data-grouping-body-id="${CSS.escape(gid)}"]`
              );
              if (bodyEl) {
                bodyEl.innerHTML = renderExpandedGroupingBodyHtml(g, assets);
                wireExpandedGroupingBodyEvents(bodyEl, g);
              }
            }
          }
        });
      } catch {
        openCleanupPreviewModal(aid, { assetIds: [aid], groupLabel: g.name, hideMarkRemoved: true });
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-row-action').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const gid = btn.dataset.groupingId || '';
      const act = btn.dataset.action || '';
      const g = itemById.get(gid);
      if (!g) return;
      if (act === 'dedup') {
        void triggerDedupMomentGrouping(g, btn);
      } else if (act === 'dismiss_dedup') {
        void dismissDedupedMomentGrouping(g, btn);
      } else if (act === 'assign') {
        const assets = g.inline_assets || unifiedGroupingAssetsCache.get(gid) || [];
        const allIds = assets.map(a => a.asset_id);
        const prefill = /uncategorized/i.test(g.name) ? '' : g.name;
        void deps.openResolveDisjointModal(g.name, prefill, { assetIds: allIds, isUnassignedCluster: true });
      } else if (act === 'split_subevents') {
        void openSplitSubeventsModal(g.name);
      } else if (act === 'remove_umbrella_album') {
        void removeSplitUmbrellaAlbum(g.name, btn);
      } else if (act === 'delete_moment') {
        void deleteOrganizerMomentGrouping(g, btn);
      } else if (act === 'share') {
        void openShareMomentModal(g.name, updated => {
          g.shared_with = updated;
          renderAllUnifiedGroupings();
        });
      } else if (act === 'curate') {
        if (g.kind === 'unassigned' || !g.is_tagged || g.has_subevents) {
          return;
        }
        void deps.openResolveDisjointModal(g.name, '', { isHistoricalMoment: true, isCurateM200: true });
      } else if (act === 'publish') {
        if (g.has_subevents) return;
        void deps.openPublishMomentModal(g.name);
      } else {
        void deps.openResolveDisjointModal(g.name, '', { isHistoricalMoment: true });
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-open-photos').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const gid = btn.dataset.groupingId || '';
      const g = itemById.get(gid);
      if (!g) return;
      const albName = btn.dataset.albumName || g.name;
      const fullPath = btn.dataset.fullPath || '';
      const sampleAid = btn.dataset.sampleAid || '';
      const libScope = btn.dataset.libraryScope || 'organizer';
      const isRemoveLink = btn.dataset.isRemoveLink === '1';
      const confirmMsg = isRemoveLink
        ? `Open All-Media.photoslibrary (Read-Only) and spotlight "${albName}" so you can manually delete this duplicate Moment in Apple Photos?\n\n(Data Orchestrator never deletes from All-Media directly — once you delete the album in Photos, switch back to Media Organizer.)`
        : `Switch Apple Photos to All-Media.photoslibrary (Read-Only) and spotlight "${albName}"?\n\nData Orchestrator never modifies All-Media — you can inspect or manually delete the legacy album in Photos, then switch back to Media Organizer when ready.`;
      if (libScope === 'all_media' && !window.confirm(confirmMsg)) {
        return;
      }
      btn.disabled = true;
      try {
        await fetch('/api/media/memories/open-photos-album', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            album_name: albName,
            full_path: fullPath,
            sample_asset_id: sampleAid,
            library_scope: libScope
          })
        });
      } finally {
        btn.disabled = false;
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-open-curated').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const mName = btn.dataset.momentName || '';
      const fKind = btn.dataset.folderKind || 'curated';
      if (!mName) return;
      btn.disabled = true;
      try {
        await fetch('/api/media/memories/open-curated-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ moment_name: mName, folder_kind: fKind })
        });
      } finally {
        btn.disabled = false;
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-open-parent-subevents').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const pName = btn.dataset.parentMoment || '';
      if (pName) void openSplitSubeventsModal(pName);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-filter-creator').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const creator = btn.dataset.creator || '';
      if (!creator) return;
      allGroupingsCreatorFilter = allGroupingsCreatorFilter === creator ? 'all' : creator;
      const sel = document.getElementById('all-groupings-creator-filter') as HTMLSelectElement | null;
      if (sel) sel.value = allGroupingsCreatorFilter;
      renderAllUnifiedGroupings();
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-edit-pub-urls').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const gid = btn.dataset.groupingId || '';
      if (!gid) return;
      editingUnifiedGroupingPubUrlId = editingUnifiedGroupingPubUrlId === gid ? null : gid;
      renderAllUnifiedGroupings();
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-cancel-pub-urls').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      editingUnifiedGroupingPubUrlId = null;
      renderAllUnifiedGroupings();
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-save-pub-urls').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const gid = btn.dataset.groupingId || '';
      const g = itemById.get(gid);
      if (!g) return;
      const sfInp = listEl.querySelector<HTMLInputElement>(`[data-ugrp-sf-input="${CSS.escape(gid)}"]`);
      const ytInp = listEl.querySelector<HTMLInputElement>(`[data-ugrp-yt-input="${CSS.escape(gid)}"]`);
      const sfVal = (sfInp?.value || '').trim();
      const ytVal = (ytInp?.value || '').trim();
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const res = await fetch('/api/media/published-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            moment_name: g.name,
            shutterfly_url: sfVal,
            youtube_url: ytVal
          })
        });
        const out = await res.json();
        if (!res.ok || !out.ok) {
          alert(`Failed to save URL: ${out.error || `HTTP ${res.status}`}`);
          btn.disabled = false;
          btn.textContent = 'Save Links';
          return;
        }
        g.shutterfly_url = sfVal;
        g.youtube_url = ytVal;
        editingUnifiedGroupingPubUrlId = null;
        renderAllUnifiedGroupings();
      } catch (err: any) {
        alert(`Error saving URL: ${err?.message || 'Unknown error'}`);
        btn.disabled = false;
        btn.textContent = 'Save Links';
      }
    });
  });
}

async function deleteOrganizerMomentGrouping(g: UnifiedGroupingItem, btn: HTMLButtonElement): Promise<void> {
  const mName = (g.name || '').trim();
  if (!mName) return;
  if (
    !window.confirm(
      `Delete "${mName}" from Media Organizer Photos Library and DB?\n\n(Underlying assets in All-Media are NOT deleted — only the '${mName}' album, DB moment tags/stage, and its links.)`
    )
  ) {
    return;
  }
  const typedConfirm = window.prompt(
    `Double confirmation required.\n\nType DELETE (or "${mName}") to permanently remove "${mName}" from Media Organizer & DB:`
  );
  if (!typedConfirm || (typedConfirm.trim().toUpperCase() !== 'DELETE' && typedConfirm.trim().toLowerCase() !== mName.toLowerCase())) {
    return;
  }
  const origText = btn.textContent || '🗑️';
  btn.disabled = true;
  btn.textContent = '⏳';
  try {
    const res = await fetch('/api/media/memories/delete-organizer-moment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moment_name: mName, sync_to_photos: true })
    });
    const out = await res.json();
    if (!res.ok || !out.ok) {
      alert(`Failed to delete "${mName}": ${out.error || `HTTP ${res.status}`}`);
      return;
    }
    await fetchAllUnifiedGroupings(true);
  } catch (err: any) {
    alert(`Network error deleting "${mName}": ${err?.message || 'Unknown error'}`);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
}

