import type {
  AllGroupingsResponse,
  CreateMomentResponse,
  DisjointDetailAsset,
  DisjointDetailResponse,
  DisjointNameSuggestion,
  MomentAssetsPreviewResponse,
  MomentTagItem,
  MomentTagSessionSummary,
  ResolveDisjointResponse,
  SaveMomentTagsResponse,
  SearchMomentItem,
  SearchMomentsResponse,
  TagCatalogItem,
  TagLookupResponse,
  TimeframeDeviceAssetItem,
  TimeframeDevicesResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml, formatBytes, formatDuration } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

export interface DisjointModalDeps {
  computeExpectedCuratedStats: (poolTotal: number) => { expected: number; lnRaw: number };
  getAllGroupingsData: () => AllGroupingsResponse | null;
  invalidateAllGroupingsCache: (clearSelected?: boolean) => void;
  fetchAllUnifiedGroupings: (force?: boolean) => Promise<void>;
  fetchPlannerOverview: (force?: boolean, modeTarget?: 'b' | 'm' | 'all') => Promise<void>;
  fetchMemoriesFolders: () => Promise<void>;
  isModeGActive: () => boolean;
  refreshMediaMetrics: () => void;
  beginApplePhotosSyncLock: (msg: string) => void;
  finishApplePhotosActionSyncLock: (awaitingMessage: string) => void;
  cancelApplePhotosSyncLock: () => void;
  getPublishTagState: () => { tags: MomentTagItem[]; [key: string]: any } | null;
  clearPublishTagsDirty: () => void;
  onOptimisticClusterRemoval: (removedIds: Set<string>, momentName: string) => void;
  stopPhotosUploadProgressPolling: () => void;
}

let deps!: DisjointModalDeps;

export function setupDisjointModal(initDeps: DisjointModalDeps): void {
  deps = initDeps;
  document.getElementById('btn-disjoint-hide-unselected')?.addEventListener('click', () => {
    disjointFilterCuratedOnly = !disjointFilterCuratedOnly;
    renderResolveDisjointAssets();
  });
  document.getElementById('btn-disjoint-toggle-duplicates')?.addEventListener('click', () => {
    disjointFilterHideDuplicates = !disjointFilterHideDuplicates;
    syncResolveDisjointWorkflowStepUI();
    renderResolveDisjointAssets();
    updateResolveDisjointSelectionSummary();
  });
  // Resolve Disjoint Moment Modal wiring
  document.querySelectorAll<HTMLElement>('.btn-close-resolve-disjoint-modal').forEach(btn => {
    btn.addEventListener('click', () => closeResolveDisjointModal());
  });
  document.getElementById('modal-resolve-disjoint')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'modal-resolve-disjoint') {
      closeResolveDisjointModal();
    }
  });
  document.getElementById('resolve-disjoint-target-input')?.addEventListener('input', (e) => {
    const curVal = ((e.target as HTMLInputElement)?.value || '').trim();
    targetNameManuallyEdited = curVal !== '' && curVal !== lastAutoSyncedTargetName;
    updateResolveDisjointTargetPreview();
    updateSingleAssetWarningVisibility();
  });
  document.getElementById('resolve-disjoint-parent-select')?.addEventListener('change', () => {
    updateResolveDisjointTargetPreview();
  });
  document.getElementById('resolve-disjoint-save-per-source-tags')?.addEventListener('change', () => {
    renderPropagateTagsPreview();
  });
  document.getElementById('resolve-disjoint-share-disjoint-tags')?.addEventListener('change', () => {
    renderPropagateTagsPreview();
  });
  document.getElementById('btn-submit-resolve-disjoint')?.addEventListener('click', () => {
    if (resolveDisjointCompleted) {
      closeResolveDisjointModal();
      return;
    }
    openResolveActionConfirmDialog(resolveDisjointIsCurateM200 ? 'curate' : 'merge_new');
  });
  document.getElementById('btn-expand-retag-reset')?.addEventListener('click', () => {
    expandRetagResetInCurationModal();
  });
  document.getElementById('btn-cancel-retag-reset')?.addEventListener('click', () => {
    collapseRetagResetBackToCuration();
  });
  document.getElementById('resolve-disjoint-step3-has-subevents')?.addEventListener('change', (e) => {
    const chk = e.target as HTMLInputElement | null;
    resolveDisjointStep3UserManuallyToggled = true;
    resolveDisjointStep3HasSubevents = Boolean(chk?.checked);
    refreshResolveDisjointStep3SubeventsUI();
    updateResolveDisjointTargetPreview();
  });
  document.getElementById('resolve-disjoint-manual-curate-toggle')?.addEventListener('change', (e) => {
    const chk = e.target as HTMLInputElement | null;
    resolveDisjointIsCurateM200 = Boolean(chk?.checked);
    syncResolveDisjointWorkflowStepUI();
    renderResolveDisjointAssets();
    updateResolveDisjointSelectionSummary();
    updateResolveDisjointTargetPreview();
  });
  document.getElementById('btn-disjoint-select-expected')?.addEventListener('click', () => {
    selectTopExpectedKeepersInDialog();
  });
  document.getElementById('btn-disjoint-select-qualified')?.addEventListener('click', () => {
    selectAllQualifiedKeepersInDialog();
  });
  document.getElementById('curate-m200-export-lacie')?.addEventListener('change', () => {
    if (resolveDisjointIsCurateM200) updateResolveDisjointTargetPreview();
  });
  document.getElementById('curate-m200-handle-unselected')?.addEventListener('change', () => {
    if (resolveDisjointIsCurateM200) updateResolveDisjointSelectionSummary();
  });
  document.getElementById('btn-resolve-disjoint-legacy-merge')?.addEventListener('click', () => {
    openResolveActionConfirmDialog('merge_legacy');
  });
  document.getElementById('btn-resolve-disjoint-skip')?.addEventListener('click', () => {
    openResolveActionConfirmDialog('skip_publishing');
  });
  document.getElementById('btn-resolve-disjoint-ignore')?.addEventListener('click', () => {
    openResolveActionConfirmDialog('ignore');
  });
  document.querySelectorAll<HTMLElement>('.btn-close-resolve-confirm-modal').forEach(btn => {
    btn.addEventListener('click', () => closeResolveActionConfirmDialog());
  });
  document.getElementById('modal-resolve-action-confirm')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'modal-resolve-action-confirm') {
      closeResolveActionConfirmDialog();
    }
  });
  document.getElementById('btn-resolve-confirm-proceed')?.addEventListener('click', () => {
    const act = pendingResolveConfirmAction;
    closeResolveActionConfirmDialog();
    if (act) {
      void submitResolveDisjoint(act);
    }
  });
  document.getElementById('resolve-disjoint-moment-search')?.addEventListener('input', (e) => {
    const q = ((e.target as HTMLInputElement)?.value || '').trim();
    if (momentSearchTimer !== null) window.clearTimeout(momentSearchTimer);
    momentSearchTimer = window.setTimeout(() => {
      void searchMomentsForConsolidationUI(q);
    }, 200);
  });
  document.getElementById('btn-close-candidate-preview-panel')?.addEventListener('click', () => {
    previewedCandidateMomentName = '';
    const panel = document.getElementById('resolve-disjoint-candidate-preview-panel');
    if (panel) panel.style.display = 'none';
    renderCandidateMomentChips(displayedCandidateMomentsList);
  });

  document.querySelectorAll<HTMLButtonElement>('.disjoint-tf-window-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLButtonElement>('.disjoint-tf-window-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      disjointTimeframeWindowDays = Number(btn.dataset.tfDays || '1');
      void fetchDisjointTimeframeDevices();
    });
  });

  document.getElementById('btn-disjoint-device-select-all')?.addEventListener('click', () => {
    toggleSelectAllVisibleTimeframeDeviceAssets();
  });

  document.getElementById('btn-disjoint-device-qual-toggle')?.addEventListener('click', () => {
    disjointTimeframeQualOnly = !disjointTimeframeQualOnly;
    renderDisjointTimeframeDevicesUI();
  });

  document.getElementById('btn-close-disjoint-device-panel')?.addEventListener('click', () => {
    disjointTimeframeActiveDeviceKey = null;
    renderDisjointTimeframeDevicesUI();
  });

  document.getElementById('btn-disjoint-device-add-checked')?.addEventListener('click', () => {
    addCheckedTimeframeDeviceAssetsToConsolidation();
  });
  document.getElementById('btn-candidate-add-combine')?.addEventListener('click', () => {
    addPreviewedCandidateToCombined();
  });
  document.getElementById('btn-candidate-use-legacy-target')?.addEventListener('click', () => {
    if (!previewedCandidateMomentName) return;
    applyTargetMomentName(previewedCandidateMomentName, true);
  });

}

let disjointFilterCuratedOnly = false;
let disjointFilterHideDuplicates = true;

export interface TaggingEngineState {
  mountId: string;
  momentName: string;
  titleLabel: string;
  tags: MomentTagItem[];
  lastSession: MomentTagSessionSummary | null;
  tagDbCounts: Record<string, { assets: number; moments: number }>;
  tagCatalogByCategory: Record<string, TagCatalogItem[]>;
  familyPool: string[];
  removedTagValues: Set<string>;
  activeQueriedTagKey: string;
  isSaving: boolean;
  saveStatusMsg: string;
  saveStatusOk: boolean;
  queryTitle: string;
  queryData: TagLookupResponse | null;
  isQueryOpen: boolean;
  showCopyFromDisjointBtn: boolean;
  hideSaveUseBtn?: boolean;
  saveOnlyLabel?: string;
  isAssetLevel?: boolean;
  momentTagsLocked?: boolean;
  allowFeaturedCategory?: boolean;
  hasPeopleTags?: boolean;
  republishV4Label?: string;
  onRepublishAssetV4?: () => Promise<void>;
  onSavedTags?: (savedTags: MomentTagItem[]) => void;
  getSelectedAssetIds: () => string[];
  onTagsChanged: () => void;
  onUseForName: (composedName: string) => void;
  onCopyFromDisjoint?: () => void;
}

let resolveDisjointMomentName = '';
let resolveDisjointIsUnassignedCluster = false;
let resolveDisjointIsHistoricalMoment = false;
let resolveDisjointIsCurateM200 = false;
let resolveDisjointExplicitAssetIds: string[] = [];
let resolveDisjointAssets: DisjointDetailAsset[] = [];
const resolveDisjointSelectedIds = new Set<string>();
let isSubmittingResolveDisjoint = false;
let resolveDisjointCompleted = false;
let combinedExtraMoments = new Map<
  string,
  {
    momentName: string;
    assetIds: Set<string>;
    totalAssets: number;
    tags: MomentTagItem[];
    isTimeframeDeviceSelection?: boolean;
    allAssets?: Array<{ asset_id: string; score_normalized: number; original_filename?: string; is_duplicate_copy?: boolean }>;
  }
>();
const candidateTagsCache = new Map<string, { tags: MomentTagItem[]; lastSession: MomentTagSessionSummary | null }>();
let previewedCandidateMomentName = '';
let previewedCandidateAssets: DisjointDetailAsset[] = [];
const previewedCandidateSelectedIds = new Set<string>();
let nearbyMomentCandidatesList: Array<{ moment_name: string; qualified_count: number; rel_label: string; is_suggested: boolean }> = [];
let displayedCandidateMomentsList: Array<{ moment_name: string; qualified_count: number; total_count?: number; rel_label: string; is_suggested?: boolean }> = [];
let momentSearchTimer: number | null = null;
let disjointTimeframeWindowDays = 1;
let disjointTimeframeData: TimeframeDevicesResponse | null = null;
let disjointTimeframeActiveDeviceKey: string | null = null;
let disjointTimeframeQualOnly = false;
const disjointTimeframeCheckedIds = new Set<string>();
let lastAutoSyncedTargetName = '';
let targetNameManuallyEdited = false;
const existingTargetAlbumsMap = new Map<string, number>();
let existingAlbumsList: Array<{ album_name: string; parent_folder_name: string; asset_count: number }> = [];

function getExistingTargetAlbumInfo(parentFolder: string, targetName: string): { exists: boolean; assetCount: number } {
  const cleanName = targetName.trim().toLowerCase();
  if (!cleanName) return { exists: false, assetCount: 0 };
  const key = `${(parentFolder || 'Moments').trim().toLowerCase()}::${cleanName}`;
  if (existingTargetAlbumsMap.has(key)) {
    return { exists: true, assetCount: existingTargetAlbumsMap.get(key) ?? 0 };
  }
  return { exists: false, assetCount: 0 };
}

function applyTargetMomentName(name: string, manualOverride: boolean): void {
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  if (targetInp) {
    targetInp.value = name;
  }
  targetNameManuallyEdited = manualOverride;
  if (!manualOverride) {
    lastAutoSyncedTargetName = name;
  }
  updateResolveDisjointTargetPreview();
  updateSingleAssetWarningVisibility();
  refreshExpectedCuratedUI();
  refreshResolveDisjointStep3SubeventsUI();
}

export function createEmptyTaggingState(
  mountId: string,
  titleLabel: string,
  showCopyFromDisjointBtn: boolean,
  getSelectedAssetIds: () => string[]
): TaggingEngineState {
  return {
    mountId,
    momentName: '',
    titleLabel,
    tags: [],
    lastSession: null,
    tagDbCounts: {},
    tagCatalogByCategory: {},
    familyPool: ['Niki', 'Milena', 'Roberto', 'Eva', 'Benny'],
    removedTagValues: new Set<string>(),
    activeQueriedTagKey: '',
    isSaving: false,
    saveStatusMsg: '',
    saveStatusOk: true,
    queryTitle: '',
    queryData: null,
    isQueryOpen: false,
    showCopyFromDisjointBtn,
    getSelectedAssetIds,
    onTagsChanged: () => renderPropagateTagsPreview(),
    onUseForName: (composedName: string) => {
      if (composedName) {
        applyTargetMomentName(composedName, false);
      }
    }
  };
}

const sourceTagState: TaggingEngineState = createEmptyTaggingState(
  'resolve-disjoint-source-tagging-mount',
  '🏷️ Memory Tagging & Naming Engine',
  false,
  () => Array.from(resolveDisjointSelectedIds)
);
sourceTagState.onTagsChanged = () => {
  renderPropagateTagsPreview();
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const curVal = (targetInp?.value || '').trim();
  if (!targetNameManuallyEdited || curVal === '' || curVal === lastAutoSyncedTargetName) {
    const fallback = resolveDisjointIsUnassignedCluster && /uncategorized/i.test(resolveDisjointMomentName)
      ? ''
      : resolveDisjointMomentName;
    const composed = composeMomentNameFromTags(sourceTagState.tags, fallback);
    if (composed) {
      applyTargetMomentName(composed, false);
    }
  }
};

const candidateTagState: TaggingEngineState = createEmptyTaggingState(
  'resolve-disjoint-candidate-tagging-mount',
  '🏷️ Existing Moment Tagging & Naming Engine',
  true,
  () => Array.from(previewedCandidateSelectedIds)
);
candidateTagState.onCopyFromDisjoint = () => {
  let skippedDups = 0;
  sourceTagState.tags.forEach(srcT => {
    const exists = candidateTagState.tags.some(
      ct => ct.tag_value.toLowerCase() === srcT.tag_value.toLowerCase()
    );
    if (!exists) {
      candidateTagState.removedTagValues.delete(srcT.tag_value.toLowerCase());
      candidateTagState.tags.push({ ...srcT });
    } else {
      skippedDups += 1;
    }
  });
  candidateTagState.saveStatusOk = true;
  candidateTagState.saveStatusMsg =
    skippedDups > 0
      ? `ℹ️ Copied new tags from Disjoint (${skippedDups} duplicate tag(s) skipped).`
      : 'ℹ️ Copied tags from Disjoint Moment.';
  candidateTagState.onTagsChanged();
  renderTaggingEngineCard(candidateTagState);
};
candidateTagState.onTagsChanged = () => {
  if (candidateTagState.momentName) {
    candidateTagsCache.set(candidateTagState.momentName, {
      tags: candidateTagState.tags.map(t => ({ ...t })),
      lastSession: candidateTagState.lastSession
    });
    const combined = combinedExtraMoments.get(candidateTagState.momentName);
    if (combined) {
      combined.tags = candidateTagState.tags.map(t => ({ ...t }));
    }
  }
  renderPropagateTagsPreview();
};


// ==========================================================================
// Resolve Disjoint Moment Modal (Merge / SkipPublishing / Ignore)
// ==========================================================================

export function closeResolveDisjointModal(): void {
  document.getElementById('modal-resolve-disjoint')?.classList.remove('open');
}

function setResolveDisjointCompletedState(completed: boolean): void {
  resolveDisjointCompleted = completed;
  const btnCancel = document.getElementById('btn-cancel-resolve-disjoint') as HTMLButtonElement | null;
  const btnSubmit = document.getElementById('btn-submit-resolve-disjoint') as HTMLButtonElement | null;
  const btnLegacy = document.getElementById('btn-resolve-disjoint-legacy-merge') as HTMLButtonElement | null;
  const btnSkip = document.getElementById('btn-resolve-disjoint-skip') as HTMLButtonElement | null;
  const btnIgnore = document.getElementById('btn-resolve-disjoint-ignore') as HTMLButtonElement | null;
  if (btnCancel) {
    btnCancel.style.display = completed ? 'none' : '';
    btnCancel.disabled = false;
  }
  if (btnLegacy) {
    btnLegacy.style.display = completed || resolveDisjointIsCurateM200 ? 'none' : '';
    btnLegacy.disabled = false;
  }
  if (btnSkip) {
    btnSkip.style.display = completed ? 'none' : '';
    btnSkip.disabled = false;
  }
  if (btnIgnore) {
    btnIgnore.style.display = completed ? 'none' : '';
    btnIgnore.disabled = false;
  }
  if (btnSubmit) {
    btnSubmit.disabled = false;
    if (completed) {
      btnSubmit.className = 'btn btn-green';
      btnSubmit.textContent = '✅ Done · Close';
    } else {
      btnSubmit.className = 'btn btn-purple';
      updateResolveDisjointTargetPreview();
    }
  }
}

function getCombinedPoolTotalCount(onlyUnique = true): number {
  const baseAssets = onlyUnique
    ? resolveDisjointAssets.filter(a => !a.is_duplicate_copy)
    : resolveDisjointAssets;
  let pool = baseAssets.length > 0 ? baseAssets.length : resolveDisjointAssets.length;
  combinedExtraMoments.forEach(entry => {
    if (onlyUnique && entry.allAssets?.length) {
      const nonDupExtra = entry.allAssets.filter(a => !a.is_duplicate_copy).length;
      pool += nonDupExtra > 0 ? nonDupExtra : (entry.totalAssets || entry.assetIds.size);
    } else {
      pool += Math.max(entry.totalAssets || 0, entry.assetIds.size);
    }
  });
  return pool;
}

function selectTopExpectedKeepersInDialog(): void {
  if (!resolveDisjointAssets.length) return;
  const poolTotal = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const { expected } = deps.computeExpectedCuratedStats(poolTotal);
  let extraSelected = 0;
  combinedExtraMoments.forEach(entry => {
    extraSelected += entry.assetIds.size;
  });
  const primaryQuota = Math.max(1, expected - extraSelected);
  const nonDups = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
  const ranked = [...(nonDups.length ? nonDups : resolveDisjointAssets)].sort(
    (a, b) => b.score_normalized - a.score_normalized
  );
  resolveDisjointSelectedIds.clear();
  ranked.slice(0, primaryQuota).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
  renderResolveDisjointAssets();
  updateResolveDisjointSelectionSummary();
}

function selectAllQualifiedKeepersInDialog(): void {
  if (!resolveDisjointAssets.length) return;
  resolveDisjointSelectedIds.clear();
  resolveDisjointAssets.forEach(a => {
    if (a.qualified && !a.is_duplicate_copy) {
      resolveDisjointSelectedIds.add(a.asset_id);
    }
  });
  if (resolveDisjointSelectedIds.size === 0) {
    const nonDups = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
    (nonDups.length ? nonDups : resolveDisjointAssets).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
  }
  renderResolveDisjointAssets();
  updateResolveDisjointSelectionSummary();
}

function computeHighratedUnselectedPreview(): {
  maxKeeperScore: number;
  highratedIds: Set<string>;
  highratedAssets: Array<{ asset_id: string; score_normalized: number; original_filename?: string }>;
  otherUnselectedCount: number;
  allUnselectedIds: string[];
} {
  const selectedScores: number[] = [];
  const unselectedItems: Array<{ asset_id: string; score_normalized: number; original_filename?: string }> = [];
  const seenUnsel = new Set<string>();

  resolveDisjointAssets.forEach(a => {
    if (resolveDisjointSelectedIds.has(a.asset_id)) {
      selectedScores.push(a.score_normalized ?? 0);
    } else if (!seenUnsel.has(a.asset_id)) {
      seenUnsel.add(a.asset_id);
      unselectedItems.push({
        asset_id: a.asset_id,
        score_normalized: a.score_normalized ?? 0,
        original_filename: a.original_filename
      });
    }
  });

  combinedExtraMoments.forEach(entry => {
    (entry.allAssets || []).forEach(a => {
      if (entry.assetIds.has(a.asset_id)) {
        selectedScores.push(a.score_normalized ?? 0);
      } else if (!entry.isTimeframeDeviceSelection && !seenUnsel.has(a.asset_id)) {
        seenUnsel.add(a.asset_id);
        unselectedItems.push({
          asset_id: a.asset_id,
          score_normalized: a.score_normalized ?? 0,
          original_filename: a.original_filename
        });
      }
    });
  });

  const poolTotal = getCombinedPoolTotalCount();
  if (!selectedScores.length || !unselectedItems.length || poolTotal < 2) {
    return {
      maxKeeperScore: selectedScores.length ? Math.max(...selectedScores) : 0,
      highratedIds: new Set<string>(),
      highratedAssets: [],
      otherUnselectedCount: unselectedItems.length,
      allUnselectedIds: unselectedItems.map(x => x.asset_id)
    };
  }

  const maxKeeperScore = Math.max(...selectedScores);
  const highratedAssets = unselectedItems
    .filter(a => a.score_normalized > maxKeeperScore)
    .sort((a, b) => b.score_normalized - a.score_normalized);
  const highratedIds = new Set(highratedAssets.map(a => a.asset_id));
  return {
    maxKeeperScore,
    highratedIds,
    highratedAssets,
    otherUnselectedCount: Math.max(0, unselectedItems.length - highratedAssets.length),
    allUnselectedIds: unselectedItems.map(x => x.asset_id)
  };
}

function refreshExpectedCuratedUI(): void {
  const pill = document.getElementById('resolve-disjoint-selected-pill');
  const selectedCount = resolveDisjointAssets.filter(a => resolveDisjointSelectedIds.has(a.asset_id)).length;
  const unselectedCount = Math.max(0, resolveDisjointAssets.length - selectedCount);
  let extraSel = 0;
  combinedExtraMoments.forEach(entry => {
    extraSel += entry.assetIds.size;
  });
  const totalSel = selectedCount + extraSel;
  const poolTotal = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const rawTotal = getCombinedPoolTotalCount(false);
  const totalDups = Math.max(0, rawTotal - poolTotal);
  const { expected, lnRaw } = deps.computeExpectedCuratedStats(poolTotal);
  const targetNamePreview =
    ((document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null)?.value || '').trim() ||
    resolveDisjointMomentName ||
    'Moment';
  const hrTargetLabel = `Highrated assets/${targetNamePreview}`;
  const hrPreview = computeHighratedUnselectedPreview();

  if (pill) {
    pill.textContent = resolveDisjointIsCurateM200
      ? `${selectedCount} / 🎯 ${expected} recommended (${poolTotal} unique${totalDups > 0 ? ` · ${totalDups} dups` : ''})`
      : `${selectedCount} / ${resolveDisjointAssets.length} event asset(s) included`;
  }

  const expTextEl = document.getElementById('resolve-disjoint-expected-curated-text');
  if (expTextEl) {
    const diff = totalSel - expected;
    const matchCls =
      totalSel === 0
        ? 'badge-red'
        : diff === 0
          ? 'badge-green'
          : resolveDisjointIsCurateM200
            ? 'badge-red'
            : 'badge-amber';
    const mismatchNote =
      resolveDisjointIsCurateM200 && diff !== 0 && poolTotal > 0
        ? `<div class="text-amber" style="width: 100%; font-size: 0.71rem;">⚠️ Must select exactly <strong>${expected}</strong> keeper${expected === 1 ? '' : 's'} (<code>round(ln(${poolTotal})) = ${expected}</code>) to mark Curated &amp; unlock Publish — ${diff > 0 ? `uncheck ${diff} item(s) or click "Select Top ${expected}"` : `check ${Math.abs(diff)} more item(s)`
        }.</div>`
        : '';
    const hrNote =
      resolveDisjointIsCurateM200 && hrPreview.highratedAssets.length > 0
        ? `<span class="badge badge-xs badge-purple font-mono" title="Unselected event assets scoring higher than highest curated keeper (${hrPreview.maxKeeperScore.toFixed(4)}) will be copied to ${escapeHtml(hrTargetLabel)} in Media Organizer">⚡ ${hrPreview.highratedAssets.length} (&gt; ${hrPreview.maxKeeperScore.toFixed(3)}) ➜ ${escapeHtml(hrTargetLabel)}</span>`
        : '';
    const dupPill =
      totalDups > 0
        ? `<span class="badge badge-xs badge-amber font-mono" title="${totalDups} duplicate copy asset(s) auto-excluded from recommendation scale">♻️ ${totalDups} dups excluded</span>`
        : '';
    expTextEl.innerHTML =
      poolTotal > 0
        ? `<div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; width: 100%;">
             <span>📐 <strong>Logarithmic Curation Rule:</strong> <code>round(ln(${poolTotal})) = round(${lnRaw.toFixed(2)}) = ${expected}</code> Recommended Keeper${expected === 1 ? '' : 's'}</span>
             <span class="badge badge-xs ${matchCls} font-mono">${diff === 0
          ? `✅ ${totalSel} / 🎯 ${expected} Selected (Matches ln(${poolTotal}) ✓)`
          : diff > 0
            ? `⚠️ ${totalSel} / 🎯 ${expected} Selected (+${diff} over ln target)`
            : `⚠️ ${totalSel} / 🎯 ${expected} Selected (${diff} vs ln target)`
        }</span>
             ${hrNote}
             ${dupPill}
           </div>
           <div class="text-muted" style="font-size: 0.67rem; width: 100%;">
             📊 <strong>ln(N) Reference Scale:</strong> 1–4 assets ➜ <strong>1</strong> · 5–12 ➜ <strong>2</strong> · 13–33 ➜ <strong>3</strong> · 34–90 ➜ <strong>4</strong> · 91–244 ➜ <strong>5</strong> · 245+ ➜ <strong>6+</strong>
           </div>
           ${mismatchNote}`
        : '<span>🎯 <strong>Expected Curated Target (ln N):</strong> —</span>';
  }

  const selExpBtn = document.getElementById('btn-disjoint-select-expected');
  if (selExpBtn) {
    selExpBtn.textContent = expected > 0 ? `🎯 Select Top ${expected} (ln ${poolTotal})` : '🎯 Select Top ln(N)';
  }

  const manCurTargetPill = document.getElementById('resolve-disjoint-manual-curate-target-pill');
  if (manCurTargetPill) {
    manCurTargetPill.textContent =
      poolTotal > 0
        ? `🎯 Exp: ${expected} (ln ${poolTotal}) · Selected: ${totalSel}`
        : `Selected: ${totalSel}`;
  }

  const curateCountsEl = document.getElementById('curate-m200-counts-summary');
  if (curateCountsEl) {
    const destLabel = resolveDisjointIsCurateM200 ? 'Curated' : 'Moments (M100)';
    if (resolveDisjointIsCurateM200 && hrPreview.highratedAssets.length > 0) {
      curateCountsEl.textContent = `${totalSel} keeper(s) (🎯 exp ${expected}) ➜ ${destLabel} · ⚡ ${hrPreview.highratedAssets.length} (> ${hrPreview.maxKeeperScore.toFixed(3)}) ➜ ${hrTargetLabel} · ${hrPreview.otherUnselectedCount} other unselected`;
    } else {
      curateCountsEl.textContent = `${totalSel} keeper(s) (🎯 exp ${expected}) ➜ ${destLabel} · ${unselectedCount} unselected`;
    }
  }
}

function updateResolveDisjointSelectionSummary(): void {
  refreshExpectedCuratedUI();
  renderResolveDisjointCombineTray();
  if (!resolveDisjointCompleted) {
    updateResolveDisjointTargetPreview();
  }
}

function renderResolveDisjointAssets(): void {
  const listEl = document.getElementById('resolve-disjoint-asset-list');
  if (!listEl) return;

  if (!resolveDisjointAssets.length) {
    listEl.innerHTML = '<div class="text-center text-muted" style="padding: 1rem;">No active assets found in DB for this Moment.</div>';
    updateResolveDisjointSelectionSummary();
    return;
  }

  const allAssetIds = resolveDisjointAssets.map(a => a.asset_id);
  const keeperRankMap = new Map<string, number>();
  let kCounter = 0;
  resolveDisjointAssets.forEach(a => {
    if (resolveDisjointSelectedIds.has(a.asset_id)) {
      kCounter += 1;
      keeperRankMap.set(a.asset_id, kCounter);
    }
  });
  const totalSelected = keeperRankMap.size;

  const disjFilterBtn = document.getElementById('btn-disjoint-hide-unselected');
  if (disjFilterBtn) {
    disjFilterBtn.classList.toggle('btn-purple', disjointFilterCuratedOnly);
    disjFilterBtn.classList.toggle('btn-outline', !disjointFilterCuratedOnly);
    disjFilterBtn.textContent = disjointFilterCuratedOnly
      ? `★ Curated Only (${totalSelected})`
      : '👁️ Curated Only';
  }

  const dupCount = resolveDisjointAssets.filter(a => a.is_duplicate_copy).length;
  const disjDupBtn = document.getElementById('btn-disjoint-toggle-duplicates') as HTMLButtonElement | null;
  if (disjDupBtn) {
    if (dupCount > 0) {
      disjDupBtn.style.display = 'inline-flex';
      disjDupBtn.classList.toggle('btn-amber', disjointFilterHideDuplicates);
      disjDupBtn.classList.toggle('btn-outline', !disjointFilterHideDuplicates);
      disjDupBtn.textContent = disjointFilterHideDuplicates
        ? `♻️ Auto-Dedup: ${dupCount} Hidden`
        : `♻️ Show All (${dupCount} Dups)`;
      disjDupBtn.title = disjointFilterHideDuplicates
        ? `${dupCount} duplicate copy assets hidden by auto-deduplication. Click to show all assets.`
        : 'Click to hide duplicate copy assets from manual curation list.';
    } else {
      disjDupBtn.style.display = 'none';
    }
  }

  const poolForCards = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const { expected: expForCards, lnRaw: lnForCards } = deps.computeExpectedCuratedStats(poolForCards);
  const nonDupCards = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
  const rankedRecCards = [...(nonDupCards.length ? nonDupCards : resolveDisjointAssets)].sort(
    (a, b) => b.score_normalized - a.score_normalized
  );
  const recommendedCardRank = new Map<string, number>();
  rankedRecCards.slice(0, expForCards).forEach((a, idx) => recommendedCardRank.set(a.asset_id, idx + 1));

  const hrCardTargetName =
    ((document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null)?.value || '').trim() ||
    resolveDisjointMomentName ||
    'Moment';
  const hrPreviewForCards = resolveDisjointIsCurateM200 ? computeHighratedUnselectedPreview() : null;

  listEl.innerHTML = resolveDisjointAssets
    .map((a, idx) => {
      const checked = resolveDisjointSelectedIds.has(a.asset_id);
      if (disjointFilterHideDuplicates && a.is_duplicate_copy && !checked) {
        return '';
      }
      if (disjointFilterCuratedOnly && !checked) {
        return '';
      }
      const kRank = keeperRankMap.get(a.asset_id) || 0;
      const recRank = recommendedCardRank.get(a.asset_id) || 0;
      const recBadge =
        resolveDisjointIsCurateM200 && recRank > 0
          ? `<span class="badge badge-xs badge-purple font-mono" title="Top ${expForCards} recommended keeper by AI score: round(ln(${poolForCards})) = round(${lnForCards.toFixed(2)}) = ${expForCards}">🎯 Rec #${recRank}/${expForCards} (ln ${poolForCards})</span>`
          : '';
      const isHighratedUnselected = !checked && Boolean(hrPreviewForCards?.highratedIds.has(a.asset_id));
      const overTarget = resolveDisjointIsCurateM200 && totalSelected > expForCards;
      const keeperBadge = checked
        ? resolveDisjointIsCurateM200
          ? `<span class="badge badge-xs ${overTarget ? 'badge-amber' : 'badge-green'} font-mono" style="font-weight: 700;">${overTarget ? '⚠️' : '★'} Keeper ${kRank} / 🎯 ${expForCards}</span>`
          : `<span class="badge badge-xs badge-green font-mono" style="font-weight: 700;">★ Selected ${kRank}/${totalSelected}</span>`
        : isHighratedUnselected
          ? `<span class="badge badge-xs badge-purple font-mono" title="Score ${a.score_normalized.toFixed(4)} &gt; highest curated keeper (${(hrPreviewForCards?.maxKeeperScore ?? 0).toFixed(4)}) — will be copied to Highrated assets / ${escapeHtml(hrCardTargetName)} in Media Organizer">⚡ ➜ Highrated assets/${escapeHtml(hrCardTargetName)}</span>`
          : '<span class="badge badge-xs badge-amber font-mono">⏭️ Unselected</span>';
      const qualBadge = a.qualified
        ? '<span class="badge badge-xs badge-green font-mono">★ QUALIFIED</span>'
        : '<span class="badge badge-xs badge-outline font-mono">Below Threshold</span>';
      const typeBadge =
        a.media_type === 'video'
          ? `<span class="badge badge-xs badge-purple font-mono">VIDEO${a.duration ? ` ${formatDuration(a.duration)}` : ''}</span>`
          : '<span class="badge badge-xs badge-blue font-mono">PHOTO</span>';
      const dupTip = a.is_duplicate_copy
        ? `Duplicate of ${a.duplicate_keeper_filename || 'another asset'}${a.duplicate_keeper_moment ? ` in "${a.duplicate_keeper_moment}"` : ''} (${a.duplicate_match_tier || 'Match'}${a.duplicate_similarity_pct ? ` · ${a.duplicate_similarity_pct}%` : ''}) — unchecked by default`
        : '';
      const dupBadge = a.is_duplicate_copy
        ? `<span class="badge badge-xs badge-amber font-mono" title="${escapeHtml(dupTip)}">♻️ Dup Copy</span>`
        : '';
      const sizeStr = a.file_size_bytes ? ` · ${formatBytes(a.file_size_bytes)}` : '';
      const dateStr = a.date_created_utc ? a.date_created_utc.slice(0, 10) : a.month || '';
      const assetTagsHtml =
        a.asset_tags && a.asset_tags.length > 0
          ? `<div style="display: flex; align-items: center; gap: 0.25rem; margin-top: 0.18rem; flex-wrap: wrap;">${a.asset_tags
            .map(
              t =>
                `<span class="badge badge-xs ${t.category === 'family_member'
                  ? 'badge-green'
                  : t.category === 'people'
                    ? 'badge-purple'
                    : t.category === 'activity'
                      ? 'badge-blue'
                      : t.category === 'location'
                        ? 'badge-amber'
                        : 'badge-outline'
                } font-mono" style="font-size: 0.62rem;">🏷️ ${escapeHtml(t.tag_value)}</span>`
            )
            .join('')}</div>`
          : '';
      const rowStateCls = checked ? ' is-selected' : ' is-unselected-grey';
      return `
        <div class="publish-asset-row${rowStateCls}${a.is_duplicate_copy ? ' is-dup-copy' : ''}" ${dupTip ? `title="${escapeHtml(dupTip)}"` : ''}>
          <div class="publish-asset-left">
            <input type="checkbox" class="resolve-disjoint-asset-cb" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer;" />
            <button type="button" class="disjoint-row-thumb-btn btn-preview-disjoint-modal-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Curation Lightbox (Space toggles selection)" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${idx + 1} · ${escapeHtml(a.original_filename || a.asset_id)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                ${keeperBadge}
                ${recBadge}
                ${qualBadge}
                ${typeBadge}
                ${dupBadge}
                <span class="font-mono text-amber" style="font-size: 0.69rem;">Score ${a.score_normalized.toFixed(4)}</span>
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(dateStr)}${escapeHtml(sizeStr)}</span>
              </div>
              ${assetTagsHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLInputElement>('.resolve-disjoint-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      if (cb.checked) resolveDisjointSelectedIds.add(aid);
      else resolveDisjointSelectedIds.delete(aid);
      renderResolveDisjointAssets();
      updateResolveDisjointSelectionSummary();
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-preview-disjoint-modal-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (aid) {
        const poolNow = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
        const { expected: expNow } = deps.computeExpectedCuratedStats(poolNow);
        openCleanupPreviewModal(aid, {
          assetIds: allAssetIds,
          groupLabel: resolveDisjointMomentName,
          hideMarkRemoved: true,
          selectedIds: resolveDisjointSelectedIds,
          targetSelectionCount: resolveDisjointIsCurateM200 ? expNow : undefined,
          logPoolTotal: resolveDisjointIsCurateM200 ? poolNow : undefined,
          defaultSort: 'score',
          defaultFilter: disjointFilterHideDuplicates ? 'unique' : 'all',
          onSelectionChange: () => {
            renderResolveDisjointAssets();
            updateResolveDisjointSelectionSummary();
          }
        });
      }
    });
  });

  updateResolveDisjointSelectionSummary();
}

export function composeMomentNameFromTags(tags: MomentTagItem[], fallbackName: string): string {
  const picked = (cat: MomentTagItem['category']): string[] =>
    tags.filter(t => t.category === cat && t.include_in_name).map(t => t.tag_value);

  const feat = picked('featured').join(' & ');
  const fam = picked('family_member').join(' & ');
  const act = picked('activity').join(' & ');
  const loc = picked('location')
    .map(v => v.replace(/,/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
  const ppl = picked('people').join(', ');
  const when = picked('when').join(' / ');

  const parts: string[] = [];
  if (act) parts.push(act);
  if (loc) {
    if (!act || /\s+(to|at)$/i.test(act)) {
      parts.push(loc);
    } else {
      const prep = /\btrips?\b/i.test(act) ? 'to' : 'at';
      parts.push(`${prep} ${loc}`);
    }
  }
  if (ppl) parts.push(`with ${ppl}`);
  const body = parts.join(' ').trim();
  const head = fam && body ? `${fam} — ${body}` : fam || body;
  const baseName = !head ? when : when ? `${head} - ${when}` : head;
  if (feat) {
    return baseName ? `${feat} — ${baseName}` : feat;
  }
  return baseName || fallbackName;
}

export function buildTagListFromSuggestion(
  savedTags?: MomentTagItem[],
  sug?: DisjointNameSuggestion | null
): MomentTagItem[] {
  const out: MomentTagItem[] = [];
  const pushUniqueGlobal = (category: MomentTagItem['category'], val: string, include: boolean, taggedCnt?: number): void => {
    const clean = (val || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const existing = out.find(x => x.tag_value.toLowerCase() === clean.toLowerCase());
    if (!existing) {
      out.push({ category, tag_value: clean, include_in_name: include, tagged_asset_count: taggedCnt });
    } else if (category === 'family_member' && existing.category === 'people') {
      existing.category = 'family_member';
    }
  };

  if (savedTags && savedTags.length > 0) {
    savedTags.forEach(t => pushUniqueGlobal(t.category, t.tag_value, t.include_in_name, t.tagged_asset_count));
    return out;
  }

  if (sug) {
    if (sug.activity) pushUniqueGlobal('activity', sug.activity, true);
    if (sug.location) pushUniqueGlobal('location', sug.location, true);
    (sug.location_candidates || []).forEach(lc => {
      if (lc && lc.toLowerCase() !== (sug.location || '').toLowerCase()) {
        pushUniqueGlobal('location', lc, false);
      }
    });
    (sug.family_members || []).forEach(fm => pushUniqueGlobal('family_member', fm, false));
    (sug.people_candidates || []).forEach((pc, idx) => {
      if (pc.short_name) pushUniqueGlobal('people', pc.short_name, idx < 3);
    });
    if (!sug.people_candidates?.length && sug.people) {
      sug.people.split(',').forEach(p => pushUniqueGlobal('people', p, true));
    }
    if (sug.when) pushUniqueGlobal('when', sug.when, true);
  }
  return out;
}

function renderPropagateTagsPreview(): void {
  const boxEl = document.getElementById('resolve-disjoint-propagate-tags-list');
  if (!boxEl) return;
  const savePerSource = (document.getElementById('resolve-disjoint-save-per-source-tags') as HTMLInputElement | null)?.checked ?? true;
  const shareDisjoint = (document.getElementById('resolve-disjoint-share-disjoint-tags') as HTMLInputElement | null)?.checked ?? false;

  if (!savePerSource && !shareDisjoint) {
    boxEl.innerHTML = '<span class="text-muted font-mono" style="font-size: 0.65rem;">No merge-time DB tags will be written (you can still save per-Moment tags independently above).</span>';
    return;
  }

  const lines: string[] = [];
  if (sourceTagState.tags.length) {
    const pills = sourceTagState.tags.map(t => `${escapeHtml(t.category)}: ${escapeHtml(t.tag_value)}`).join(' · ');
    lines.push(`<span class="disjoint-mini-chip" style="border-color: rgba(245, 158, 11, 0.5); color: #fef3c7;">${escapeHtml(resolveDisjointMomentName)} → ${pills}</span>`);
  }
  combinedExtraMoments.forEach((entry, mName) => {
    const mTags = shareDisjoint
      ? [...entry.tags, ...sourceTagState.tags.filter(st => !entry.tags.some(et => et.tag_value.toLowerCase() === st.tag_value.toLowerCase()))]
      : entry.tags;
    const pills = mTags.length
      ? mTags.map(t => `${escapeHtml(t.category)}: ${escapeHtml(t.tag_value)}`).join(' · ')
      : 'no tags';
    lines.push(`<span class="disjoint-mini-chip">${escapeHtml(mName)} (${entry.assetIds.size}) → ${pills}</span>`);
  });
  boxEl.innerHTML = lines.join('');
}

function getConsolidatedTotalCount(): number {
  let total = resolveDisjointSelectedIds.size;
  combinedExtraMoments.forEach(entry => {
    total += entry.assetIds.size;
  });
  return total;
}

function updateSingleAssetWarningVisibility(): void {
  const warnEl = document.getElementById('resolve-disjoint-single-warning');
  const countBadge = document.getElementById('resolve-disjoint-combine-count-badge');
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  const totalCount = getConsolidatedTotalCount();
  const targetVal = (targetInp?.value || '').trim();
  const existingInfo = getExistingTargetAlbumInfo(parentSel?.value || 'Moments', targetVal);
  const isKnownExistingMulti =
    combinedExtraMoments.size > 0 ||
    (existingInfo.exists && existingInfo.assetCount >= 2) ||
    nearbyMomentCandidatesList.some(c => c.moment_name.toLowerCase() === targetVal.toLowerCase() && c.qualified_count >= 2);

  if (countBadge) {
    if (combinedExtraMoments.size > 0 || totalCount >= 2) {
      countBadge.className = 'badge badge-xs badge-green font-mono';
      countBadge.textContent = `${totalCount} assets combined (${1 + combinedExtraMoments.size} moments ✓)`;
    } else {
      countBadge.className = 'badge badge-xs badge-amber font-mono';
      countBadge.textContent = `${totalCount} asset (single-asset)`;
    }
  }
  if (warnEl) {
    warnEl.style.display = totalCount < 2 && !isKnownExistingMulti ? 'flex' : 'none';
  }
}

function renderResolveDisjointCombineTray(): void {
  const trayEl = document.getElementById('resolve-disjoint-combine-tray');
  if (!trayEl) return;
  const chips: string[] = [
    `<span class="disjoint-target-chip active" title="Primary disjoint source Moment">📌 ${escapeHtml(resolveDisjointMomentName)} (${resolveDisjointSelectedIds.size})</span>`
  ];
  combinedExtraMoments.forEach((entry, name) => {
    chips.push(
      `<span class="disjoint-target-chip suggested" style="gap: 0.35rem;">
        <span>+ ${escapeHtml(name)} (${entry.assetIds.size})</span>
        <button type="button" class="tag-pill-remove-btn btn-remove-combine-moment" data-moment-name="${escapeHtml(name)}" title="Remove from consolidation list" aria-label="Remove combined Moment">×</button>
      </span>`
    );
  });
  trayEl.innerHTML = chips.join('');
  trayEl.querySelectorAll<HTMLButtonElement>('.btn-remove-combine-moment').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.momentName || '';
      combinedExtraMoments.delete(m);
      renderResolveDisjointCombineTray();
      renderCandidateMomentChips(displayedCandidateMomentsList);
      renderPropagateTagsPreview();
      updateResolveDisjointTargetPreview();
    });
  });
  updateSingleAssetWarningVisibility();
  refreshExpectedCuratedUI();
  refreshResolveDisjointStep3SubeventsUI();
}

function renderCandidateMomentChips(
  candidates: Array<{ moment_name: string; qualified_count: number; total_count?: number; rel_label: string; is_suggested?: boolean }>
): void {
  displayedCandidateMomentsList = candidates;
  const chipsEl = document.getElementById('resolve-disjoint-nearby-chips');
  if (!chipsEl) return;
  if (!candidates.length) {
    chipsEl.innerHTML =
      '<span class="text-muted font-mono" style="font-size: 0.69rem;">No matching Moments found — try another search term above.</span>';
    return;
  }
  chipsEl.innerHTML = candidates
    .map(c => {
      const isAdded = combinedExtraMoments.has(c.moment_name);
      const isPreviewed = previewedCandidateMomentName === c.moment_name;
      const cntLabel = c.total_count !== undefined && c.total_count !== c.qualified_count
        ? `${c.qualified_count}/${c.total_count}`
        : `${c.qualified_count}`;
      const relStr = c.rel_label ? ` · ${escapeHtml(c.rel_label)}` : '';
      return `<button type="button" class="disjoint-target-chip${isAdded ? ' suggested' : ''}${isPreviewed ? ' active' : ''}" data-candidate-moment="${escapeHtml(c.moment_name)}" title="Click to preview assets &amp; edit DB tags for '${escapeHtml(c.moment_name)}'">
        ${isAdded ? '✓ ' : c.is_suggested ? '★ ' : ''}${escapeHtml(c.moment_name)} <span style="opacity: 0.75;">(${cntLabel}${relStr})</span>
      </button>`;
    })
    .join('');

  chipsEl.querySelectorAll<HTMLButtonElement>('[data-candidate-moment]').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.dataset.candidateMoment || '';
      if (mName) void openCandidateMomentPreview(mName);
    });
  });
}

async function searchMomentsForConsolidationUI(query: string): Promise<void> {
  if (!query) {
    renderCandidateMomentChips(nearbyMomentCandidatesList);
    return;
  }
  try {
    const qs = new URLSearchParams({
      q: query,
      exclude_moment: resolveDisjointMomentName,
      anchor_moment: resolveDisjointMomentName,
      limit: '24'
    });
    const res = await fetch(`/api/media/memories/search-moments?${qs.toString()}`);
    const data: SearchMomentsResponse = await res.json();
    if (!res.ok || !data.ok) return;
    const mapped = (data.moments || []).map((m: SearchMomentItem) => ({
      moment_name: m.moment_name,
      qualified_count: m.qualified_count,
      total_count: m.total_count,
      rel_label: m.rel_label,
      is_suggested: false
    }));
    renderCandidateMomentChips(mapped);
  } catch (err) {
    console.warn('Error searching moments:', err);
  }
}

async function openCandidateMomentPreview(momentName: string): Promise<void> {
  const panel = document.getElementById('resolve-disjoint-candidate-preview-panel');
  const titleEl = document.getElementById('resolve-disjoint-candidate-preview-title');
  const gridEl = document.getElementById('resolve-disjoint-candidate-assets-grid');
  const candMountEl = document.getElementById('resolve-disjoint-candidate-tagging-mount');
  if (!panel || !titleEl || !gridEl) return;

  previewedCandidateMomentName = momentName;
  previewedCandidateAssets = [];
  previewedCandidateSelectedIds.clear();
  candidateTagState.momentName = momentName;
  candidateTagState.tags = [];
  candidateTagState.removedTagValues.clear();
  candidateTagState.lastSession = null;
  candidateTagState.saveStatusMsg = '';
  candidateTagState.isQueryOpen = false;
  candidateTagState.activeQueriedTagKey = '';
  renderCandidateMomentChips(displayedCandidateMomentsList);

  panel.style.display = 'flex';
  titleEl.textContent = `📂 Loading "${momentName}" assets...`;
  gridEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.7rem;">Loading asset previews...</div>';
  if (candMountEl) candMountEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.7rem;">Loading Tagging &amp; Naming Engine...</div>';

  try {
    const qs = new URLSearchParams({ moment_name: momentName });
    const res = await fetch(`/api/media/memories/moment-assets?${qs.toString()}`);
    const data: MomentAssetsPreviewResponse = await res.json();
    if (!res.ok || !data.ok) {
      titleEl.textContent = `❌ Failed loading "${momentName}": ${data.error || `HTTP ${res.status}`}`;
      gridEl.innerHTML = '';
      if (candMountEl) candMountEl.innerHTML = '';
      return;
    }

    const assets = data.assets || [];
    previewedCandidateAssets = assets;
    const existingCombined = combinedExtraMoments.get(momentName);
    if (existingCombined) {
      existingCombined.assetIds.forEach(id => previewedCandidateSelectedIds.add(id));
    } else {
      const nonDups = assets.filter(a => !a.is_duplicate_copy);
      (nonDups.length ? nonDups : assets).forEach(a => previewedCandidateSelectedIds.add(a.asset_id));
    }

    const qualCnt = assets.filter(a => a.qualified).length;
    const candDupCnt = assets.filter(a => a.is_duplicate_copy).length;
    titleEl.textContent = `📂 "${momentName}" · ${assets.length} asset(s) (${qualCnt} qualified${candDupCnt > 0 ? ` · ♻️ ${candDupCnt} dup unchecked` : ''})`;

    const cached = candidateTagsCache.get(momentName);
    candidateTagState.tagDbCounts = data.tag_db_counts || sourceTagState.tagDbCounts || {};
    candidateTagState.tagCatalogByCategory = data.tag_catalog_by_category || sourceTagState.tagCatalogByCategory || {};
    if (data.name_suggestion?.family_member_pool?.length) {
      candidateTagState.familyPool = data.name_suggestion.family_member_pool;
    }
    candidateTagState.lastSession = cached?.lastSession ?? data.last_tag_session ?? null;
    candidateTagState.tags = cached?.tags?.length
      ? cached.tags.map(t => ({ ...t }))
      : buildTagListFromSuggestion(data.saved_tags, data.name_suggestion);
    renderTaggingEngineCard(candidateTagState);

    if (!assets.length) {
      gridEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.7rem;">No active assets found in DB for this Moment.</div>';
      return;
    }

    const allIds = assets.map(a => a.asset_id);
    const histMinVal = data.historical_min ?? 0.5315;
    assets.forEach(a => {
      candidateAssetMeta.set(a.asset_id, {
        asset_id: a.asset_id,
        filename: a.original_filename,
        original_filename: a.original_filename,
        camera_model: a.camera_model || 'Library',
        primary_owner: a.primary_owner || '',
        month: a.month || (a.date_created_utc || '').slice(0, 7),
        date_created_utc: a.date_created_utc || '',
        capture_timestamp: a.date_created_utc || '',
        file_size_bytes: a.file_size_bytes || 0,
        bytes: a.file_size_bytes || 0,
        file_size_mb: (a.file_size_bytes || 0) / (1024 * 1024),
        score_normalized: a.score_normalized,
        score_quartile: a.qualified ? `Top (>${histMinVal.toFixed(4)})` : 'Below Threshold',
        assigned_moment: momentName,
        asset_tags: a.asset_tags,
        media_type: a.media_type,
        duration_sec: a.duration || 0,
        width: a.width || 0,
        height: a.height || 0,
        fps: 0,
        is_duplicate_copy: Boolean(a.is_duplicate_copy)
      });
    });

    gridEl.innerHTML = assets
      .map(a => {
        const checked = previewedCandidateSelectedIds.has(a.asset_id);
        const dupTip = a.is_duplicate_copy
          ? ` · ♻️ Dup of ${a.duplicate_keeper_filename || 'keeper'}${a.duplicate_keeper_moment ? ` (${a.duplicate_keeper_moment})` : ''}`
          : '';
        const dupTag = a.is_duplicate_copy
          ? `<span class="badge badge-xs badge-amber font-mono" style="font-size: 0.56rem; margin-left: 0.25rem;" title="${escapeHtml(dupTip)}">♻️ Dup</span>`
          : '';
        return `
          <div class="tag-db-asset-card${a.is_duplicate_copy ? ' is-dup-copy' : ''}" title="${escapeHtml(a.original_filename)} · Score ${a.score_normalized.toFixed(4)}${escapeHtml(dupTip)}">
            <input type="checkbox" class="candidate-preview-cb" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer; flex-shrink: 0;" />
            <img class="tag-db-asset-thumb btn-preview-cand-asset" data-asset-id="${escapeHtml(a.asset_id)}" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            <div class="btn-preview-cand-asset" data-asset-id="${escapeHtml(a.asset_id)}" style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.68rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                ${escapeHtml(a.original_filename)}
              </div>
              <div class="font-mono text-muted" style="font-size: 0.62rem; display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">
                <span>${a.qualified ? '★ ' : ''}${a.score_normalized.toFixed(4)} · ${escapeHtml((a.date_created_utc || '').slice(0, 10))}</span>${dupTag}
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    gridEl.querySelectorAll<HTMLInputElement>('.candidate-preview-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        const aid = cb.dataset.assetId || '';
        if (!aid) return;
        if (cb.checked) previewedCandidateSelectedIds.add(aid);
        else previewedCandidateSelectedIds.delete(aid);
      });
    });

    gridEl.querySelectorAll<HTMLElement>('.btn-preview-cand-asset').forEach(el => {
      el.addEventListener('click', () => {
        const aid = el.dataset.assetId || '';
        if (aid) {
          openCleanupPreviewModal(aid, {
            assetIds: allIds,
            groupLabel: momentName,
            hideMarkRemoved: true,
            selectedIds: previewedCandidateSelectedIds,
            onSelectionChange: (changedId, checked) => {
              const cb = gridEl.querySelector<HTMLInputElement>(
                `.candidate-preview-cb[data-asset-id="${CSS.escape(changedId)}"]`
              );
              if (cb) cb.checked = checked;
            }
          });
        }
      });
    });
  } catch (err: any) {
    titleEl.textContent = `❌ Error previewing "${momentName}"`;
    gridEl.innerHTML = `<div class="text-red font-mono" style="font-size: 0.7rem;">${escapeHtml(err?.message || 'Unknown error')}</div>`;
  }
}

export function addTagToEngineState(
  state: TaggingEngineState,
  category: MomentTagItem['category'],
  rawValue: string,
  includeInName?: boolean
): void {
  if (state.isAssetLevel && state.momentTagsLocked && category !== 'featured') return;
  if (!state.isAssetLevel && !state.allowFeaturedCategory && category === 'featured') return;
  const clean = rawValue.replace(/\s+/g, ' ').trim();
  if (!clean) return;
  const effInclude = includeInName !== undefined ? includeInName : (category !== 'family_member' && category !== 'featured');
  const existing = state.tags.find(t => t.tag_value.toLowerCase() === clean.toLowerCase());
  if (existing) {
    const catNames: Record<MomentTagItem['category'], string> = {
      activity: 'Activity',
      location: 'Location',
      people: 'People',
      when: 'When',
      family_member: 'Family Member',
      featured: 'Featured'
    };
    const existingCatLabel = catNames[existing.category] || existing.category;
    state.saveStatusOk = false;
    state.saveStatusMsg =
      existing.category === category
        ? `⚠️ "${existing.tag_value}" is already in ${existingCatLabel} — duplicate blocked.`
        : `⚠️ "${existing.tag_value}" is already tagged under ${existingCatLabel} — remove it there first to move it (duplicate blocked).`;
    renderTaggingEngineCard(state);
    return;
  }
  state.removedTagValues.delete(clean.toLowerCase());
  state.tags.push({
    category,
    tag_value: clean,
    include_in_name: effInclude
  });
  state.saveStatusOk = true;
  state.saveStatusMsg = '';
  state.onTagsChanged();
  renderTaggingEngineCard(state);
}

function formatUnifiedMetadataSummary(tags: MomentTagItem[]): string {
  const order: Array<{ key: MomentTagItem['category']; label: string }> = [
    { key: 'featured', label: 'Featured' },
    { key: 'activity', label: 'Activity' },
    { key: 'location', label: 'Location' },
    { key: 'people', label: 'People' },
    { key: 'when', label: 'When' },
    { key: 'family_member', label: 'Family Member' }
  ];
  const parts: string[] = [];
  order.forEach(({ key, label }) => {
    const vals = tags.filter(t => t.category === key).map(t => t.tag_value);
    if (!vals.length) return;
    parts.push(vals.length === 1 ? `${label}: ${vals[0]}` : `${label}: [${vals.join(', ')}]`);
  });
  return `{${parts.join(', ')}}`;
}

function populateTagCategoryDropdownMenu(
  menuEl: HTMLElement,
  state: TaggingEngineState,
  category: MomentTagItem['category'],
  catLabel: string,
  filterText: string
): void {
  const catalog = state.tagCatalogByCategory[category] || [];
  const filterLc = filterText.trim().toLowerCase();
  const presentLc = new Set(state.tags.map(t => t.tag_value.toLowerCase()));

  const matching = catalog
    .filter(item => !filterLc || item.tag_value.toLowerCase().includes(filterLc))
    .sort((a, b) => {
      const aAdded = presentLc.has(a.tag_value.toLowerCase()) ? 1 : 0;
      const bAdded = presentLc.has(b.tag_value.toLowerCase()) ? 1 : 0;
      if (aAdded !== bAdded) return aAdded - bAdded;
      return b.moments - a.moments || b.assets - a.assets || a.tag_value.localeCompare(b.tag_value);
    });

  if (!matching.length) {
    menuEl.innerHTML = `<div class="tag-category-dropdown-empty">${catalog.length
      ? `No applied ${escapeHtml(catLabel)} tag matches "${escapeHtml(filterText.trim())}"`
      : `No applied DB tags in ${escapeHtml(catLabel)} yet`
      }</div>`;
    return;
  }

  const headerHtml = `<div class="tag-category-dropdown-header">Applied ${escapeHtml(catLabel)} tags (${matching.length})</div>`;
  const itemsHtml = matching
    .map(item => {
      const isAdded = presentLc.has(item.tag_value.toLowerCase());
      const metaText = isAdded
        ? `✓ · ${item.moments}m/${item.assets}a`
        : `${item.moments}m · ${item.assets}a`;
      return `
        <button type="button" class="tag-category-dropdown-item${isAdded ? ' already-added' : ''}" data-cat="${category}" data-val="${escapeHtml(item.tag_value)}">
          <span class="tag-category-dropdown-label">${escapeHtml(item.tag_value)}</span>
          <span class="tag-category-dropdown-meta">${metaText}</span>
        </button>
      `;
    })
    .join('');
  menuEl.innerHTML = `${headerHtml}${itemsHtml}`;

  menuEl.querySelectorAll<HTMLButtonElement>('.tag-category-dropdown-item').forEach(itemBtn => {
    itemBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const val = itemBtn.dataset.val || '';
      if (!val) return;
      menuEl.classList.remove('open');
      addTagToEngineState(state, category, val);
    });
  });
}

export function renderTaggingEngineCard(state: TaggingEngineState): void {
  const mountEl = document.getElementById(state.mountId);
  if (!mountEl) return;

  const hasPeopleOrFamily = Boolean(
    state.isAssetLevel &&
      (state.hasPeopleTags || state.tags.some(t => t.category === 'people' || t.category === 'family_member'))
  );
  const showFeaturedCat = Boolean((state.isAssetLevel && !hasPeopleOrFamily) || state.allowFeaturedCategory);
  const cats: Array<{ key: MomentTagItem['category']; label: string; placeholder: string; optional?: boolean }> = hasPeopleOrFamily
    ? [
        { key: 'family_member', label: 'Family Member', placeholder: '+ add family', optional: true },
        { key: 'people', label: 'People', placeholder: '+ add person' },
        { key: 'activity', label: 'Activity', placeholder: '+ add activity' },
        { key: 'location', label: 'Location', placeholder: '+ add location' },
        { key: 'when', label: 'When', placeholder: '+ add when' }
      ]
    : [
        ...(showFeaturedCat
          ? [{ key: 'featured' as const, label: '🌟 Featured (Asset)', placeholder: '+ add featured category', optional: true }]
          : []),
        { key: 'activity', label: 'Activity', placeholder: '+ add activity' },
        { key: 'location', label: 'Location', placeholder: '+ add location' },
        { key: 'people', label: 'People', placeholder: '+ add person' },
        { key: 'when', label: 'When', placeholder: '+ add when' },
        { key: 'family_member', label: 'Family Member', placeholder: '+ add family', optional: true }
      ];

  const sessBadgeClass = state.lastSession ? 'badge-green' : 'badge-outline';
  const sessMetaSummary = state.lastSession
    ? state.lastSession.metadata_summary || formatUnifiedMetadataSummary(state.tags)
    : '';
  const sessBadgeText = state.lastSession
    ? state.lastSession.apply_to_folder_name
      ? `✓ Session #${state.lastSession.session_id} · Used in name (${state.lastSession.created_at_utc.slice(0, 10)})${sessMetaSummary ? ` · ${sessMetaSummary}` : ''}`
      : `✓ Session #${state.lastSession.session_id} · DB only (${state.lastSession.created_at_utc.slice(0, 10)})${sessMetaSummary ? ` · ${sessMetaSummary}` : ''}`
    : 'Not tagged yet (auto-suggested)';

  const composed = composeMomentNameFromTags(
    hasPeopleOrFamily
      ? state.tags.filter(t => t.category !== 'people' && t.category !== 'family_member' && t.category !== 'featured')
      : state.tags,
    state.momentName
  );

  const colsHtml = cats
    .map(c => {
      const isCatLocked = Boolean(state.isAssetLevel && state.momentTagsLocked && c.key !== 'featured');
      const catTags = state.tags.filter(t => t.category === c.key);
      const pillsHtml = !catTags.length
        ? `<span class="text-muted font-mono" style="font-size: 0.64rem; opacity: 0.7;">${c.optional ? 'Optional' : 'No tags'}</span>`
        : catTags
          .map(tag => {
            const dbStat = state.tagDbCounts[tag.tag_value.toLowerCase()];
            const dbCount = dbStat?.assets ?? tag.tagged_asset_count ?? 0;
            const dbMoments = dbStat?.moments ?? 0;
            const dbTitle =
              dbCount > 0
                ? `In DB (${dbCount} asset(s)${dbMoments > 0 ? ` across ${dbMoments} moment(s)` : ''}) — click to query DB assets tagged '${tag.tag_value}'`
                : `Query assets in DB tagged '${tag.tag_value}'`;
            const dbBadge = dbCount > 0 ? `<span class="tag-pill-db-count">DB</span>` : '';
            const queryKey = `${c.key}:${tag.tag_value.toLowerCase()}`;
            const isActive = state.activeQueriedTagKey === queryKey;
            const lockOrRemoveHtml = isCatLocked
              ? `<span class="font-mono text-muted" style="font-size: 0.6rem; padding-right: 0.22rem;" title="Moment is already tagged — change Moment tags at the Moment level">🔒</span>`
              : `<button type="button" class="tag-pill-remove-btn" data-cat="${c.key}" data-val="${escapeHtml(tag.tag_value)}" aria-label="Remove tag" title="Remove tag">×</button>`;
            return `
                <span class="tag-pill-card${tag.include_in_name ? ' included' : ''}${isActive ? ' active-query' : ''}">
                  <input type="checkbox" class="tag-pill-check" data-cat="${c.key}" data-val="${escapeHtml(tag.tag_value)}" ${tag.include_in_name ? 'checked' : ''} ${isCatLocked ? 'disabled' : ''} title="${isCatLocked ? 'Locked at Moment level' : `Include '${escapeHtml(tag.tag_value)}' when composing folder name`}" />
                  <button type="button" class="tag-pill-query-btn" data-cat="${c.key}" data-val="${escapeHtml(tag.tag_value)}" title="${escapeHtml(dbTitle)}">
                    <span>${escapeHtml(tag.tag_value)}</span>${dbBadge}
                  </button>
                  ${lockOrRemoveHtml}
                </span>
              `;
          })
          .join('');

      let extraHtml = '';
      if (c.key === 'family_member' && !isCatLocked) {
        const presentAllTags = new Set(state.tags.map(t => t.tag_value.toLowerCase()));
        const remaining = state.familyPool.filter(f => !presentAllTags.has(f.toLowerCase()));
        extraHtml = `<div class="disjoint-mini-chips">${remaining
          .map(
            f =>
              `<button type="button" class="disjoint-mini-chip btn-quick-add-family" data-family="${escapeHtml(f)}" title="Add ${escapeHtml(f)} to Family Member tags (not added to folder name by default)">+ ${escapeHtml(f)}</button>`
          )
          .join('')}</div>`;
      }

      const labelHtml = isCatLocked
        ? `<label class="font-mono text-muted" style="font-size: 0.66rem; display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; margin-bottom: 0.25rem;"><span>${c.label}</span><span style="font-size: 0.57rem; color: #fbbf24;" title="Tags applied to Moments can only be changed at the Moment level">🔒 Moment</span></label>`
        : c.optional
          ? `<label class="font-mono text-muted" style="font-size: 0.66rem; display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; margin-bottom: 0.25rem;"><span>${c.label}</span><span style="font-size: 0.57rem; opacity: 0.78;">opt · DB only</span></label>`
          : `<label class="font-mono text-muted" style="font-size: 0.66rem; display: block; margin-bottom: 0.25rem;">${c.label}</label>`;

      const catCatalog = state.tagCatalogByCategory[c.key] || [];
      const addRowHtml = isCatLocked
        ? `<div class="font-mono text-muted" style="font-size: 0.6rem; opacity: 0.75; padding-top: 0.15rem;">Locked at Moment level</div>`
        : `<div class="tag-add-row">
            <input type="text" class="form-control tag-add-input tag-engine-add-input" data-cat="${c.key}" placeholder="${c.placeholder}" autocomplete="off" />
            <button type="button" class="btn btn-xs btn-outline tag-category-dropdown-toggle" data-cat="${c.key}" title="Show all applied tags in ${c.label} (${catCatalog.length})" aria-label="Show applied ${c.label} tags">▾</button>
            <button type="button" class="btn btn-xs btn-outline tag-engine-add-btn" data-cat="${c.key}">+</button>
            <div class="tag-category-dropdown-menu" data-cat="${c.key}"></div>
          </div>`;
      return `
        <div class="tag-category-col${c.optional ? ' tag-category-optional' : ''}">
          ${labelHtml}
          <div class="tag-pills-list">${pillsHtml}</div>
          ${extraHtml}
          ${addRowHtml}
        </div>
      `;
    })
    .join('');

  const copyBtnHtml = state.showCopyFromDisjointBtn
    ? `<button type="button" class="btn btn-xs btn-outline btn-engine-copy-disjoint" title="Copy tags from the Disjoint Moment box above into this existing Moment">📋 Copy from Disjoint</button>`
    : '';

  const saveStatusHtml = state.saveStatusMsg
    ? `<div class="font-mono ${state.saveStatusOk ? 'text-green' : 'text-red'}" style="font-size: 0.7rem;">${escapeHtml(state.saveStatusMsg)}</div>`
    : '';

  let queryPanelHtml = '';
  if (state.isQueryOpen) {
    const moments = state.queryData?.moments || [];
    const assets = state.queryData?.assets || [];
    const momentsHtml = moments
      .map(m => {
        const curNote = m.is_current ? ' · current' : ' · → fill target';
        return `<button type="button" class="disjoint-target-chip${m.is_current ? '' : ' suggested'} btn-query-fill-moment" data-tag-moment="${escapeHtml(m.moment_name)}" title="Click to set '${escapeHtml(m.moment_name)}' as Target Moment">
          ${escapeHtml(m.moment_name)} <span style="opacity:0.75;">(${m.asset_count}${curNote})</span>
        </button>`;
      })
      .join('');
    const assetsHtml = !state.queryData
      ? '<div class="text-muted font-mono" style="font-size: 0.7rem;">Loading matching DB assets...</div>'
      : !assets.length
        ? '<div class="text-muted font-mono" style="font-size: 0.7rem;">No assets in the DB are saved under this tag yet. Click "💾 Save Tags Only" to record it for future lookups.</div>'
        : assets
          .map(
            a => `
                <div class="tag-db-asset-card btn-query-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(a.moment_name)} · ${escapeHtml(a.original_filename)}">
                  <img class="tag-db-asset-thumb" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
                  <div style="min-width: 0; flex: 1;">
                    <div class="font-mono" style="font-size: 0.69rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                      ${escapeHtml(a.original_filename)}
                    </div>
                    <div class="font-mono text-muted" style="font-size: 0.63rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                      ${escapeHtml(a.moment_name)} · ${a.score_normalized.toFixed(4)}
                    </div>
                  </div>
                </div>
              `
          )
          .join('');

    queryPanelHtml = `
      <div class="tag-db-query-panel">
        <div class="tag-db-query-header">
          <span class="font-mono" style="font-size: 0.72rem; font-weight: 600;">${escapeHtml(state.queryTitle)}</span>
          <button type="button" class="btn btn-xs btn-icon btn-engine-close-query" aria-label="Close DB Matches">✕</button>
        </div>
        ${momentsHtml ? `<div class="tag-db-moments-row">${momentsHtml}</div>` : ''}
        <div class="tag-db-assets-grid">${assetsHtml}</div>
      </div>
    `;
  }

  const hideInlineEngineSaves =
    state === sourceTagState && resolveDisjointOpenedFromCuration && resolveDisjointRetagExpanded;
  const saveOnlyLabel = state.saveOnlyLabel || (state.hideSaveUseBtn ? '💾 Save DB Tags (This Batch)' : '💾 Save Tags Only (Keep Name)');
  const saveOnlyBtnHtml = hideInlineEngineSaves
    ? `<span class="badge badge-xs badge-amber font-mono" title="Use the bottom Retag &amp; Reset Pipeline button to apply modified tags and reset pipeline back to M100">⚠️ Submit below to Retag &amp; Reset Pipeline</span>`
    : `<button type="button" class="btn btn-xs btn-outline btn-engine-save-only" ${state.isSaving ? 'disabled' : ''} title="Record tagging session into media_organizer.db for ONLY this Moment's selected assets without changing folder names">
            ${saveOnlyLabel}
          </button>`;
  const saveUseBtnHtml =
    state.hideSaveUseBtn || hideInlineEngineSaves
      ? ''
      : `<button type="button" class="btn btn-xs btn-purple btn-engine-save-use" ${state.isSaving ? 'disabled' : ''} title="Record tagging session into DB AND copy checked tags into Target Moment Album Name">
            ✨ Save Tags &amp; Use for Name
          </button>`;

  const republishV4BtnHtml =
    state.isAssetLevel && state.onRepublishAssetV4
      ? `<button type="button" class="btn btn-xs btn-purple btn-engine-republish-v4" ${state.isSaving ? 'disabled' : ''} title="Publish/Republish this selected asset using the v4 Pipeline into Apple Photos under Featured/[Category] (or Featured/[Moment] for People/Family assets) and prompt for publishing links">
            ${state.republishV4Label || '🚀 Republish v4'}
          </button>`
      : '';

  mountEl.innerHTML = `
    <div class="disjoint-suggestion-box">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <strong style="font-size: 0.84rem; color: #f5f3ff;">${escapeHtml(state.titleLabel)} · <code>${escapeHtml(state.momentName || '—')}</code></strong>
          <span class="badge badge-xs ${sessBadgeClass} font-mono" style="white-space: normal; text-align: left; line-height: 1.35;">${escapeHtml(sessBadgeText)}</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
          ${copyBtnHtml}
          ${saveOnlyBtnHtml}
          ${republishV4BtnHtml}
          ${saveUseBtnHtml}
        </div>
      </div>
      <div class="disjoint-suggested-headline">
        <span class="font-mono text-muted" style="font-size: 0.66rem; font-weight: 400; display: block; margin-bottom: 0.12rem;">Picked Tags (✓) → Flat Folder Name Preview · Click any pill text to query DB assets already tagged</span>
        <span>${escapeHtml(composed || '—')}</span>
        ${state.isAssetLevel
          ? (() => {
              const selFeat =
                state.tags.find(t => t.category === 'featured' && t.include_in_name) ||
                state.tags.find(t => t.category === 'featured');
              const v4Target = hasPeopleOrFamily
                ? `Featured/${state.momentName || '—'}`
                : selFeat
                  ? `Featured/${selFeat.tag_value}`
                  : 'Featured/(add a Featured tag)';
              return `<div class="font-mono" style="font-size: 0.72rem; margin-top: 0.25rem; color: #c4b5fd;">🚀 v4 Photos Folder to Create: <strong>${escapeHtml(v4Target)}</strong></div>`;
            })()
          : ''}
      </div>
      <div class="disjoint-paradigm-grid">${colsHtml}</div>
      ${saveStatusHtml}
      ${queryPanelHtml}
    </div>
  `;

  // Wire all interactive events cleanly on this rendered card
  mountEl.querySelectorAll<HTMLInputElement>('.tag-pill-check').forEach(cb => {
    cb.addEventListener('change', () => {
      const c = cb.dataset.cat as MomentTagItem['category'];
      const v = cb.dataset.val || '';
      const item = state.tags.find(t => t.category === c && t.tag_value === v);
      if (item) item.include_in_name = cb.checked;
      state.onTagsChanged();
      renderTaggingEngineCard(state);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-pill-query-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = (btn.dataset.cat as MomentTagItem['category']) || 'activity';
      const v = btn.dataset.val || '';
      if (v) void queryDbAssetsForEngineState(state, v, c);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-pill-remove-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = btn.dataset.cat as MomentTagItem['category'];
      const v = btn.dataset.val || '';
      state.tags = state.tags.filter(t => !(t.category === c && t.tag_value === v));
      if (v) {
        state.removedTagValues.add(v.toLowerCase());
      }
      if (state.activeQueriedTagKey === `${c}:${v.toLowerCase()}`) {
        state.activeQueriedTagKey = '';
        state.isQueryOpen = false;
      }
      state.onTagsChanged();
      renderTaggingEngineCard(state);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.btn-quick-add-family').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = btn.dataset.family || '';
      if (f) addTagToEngineState(state, 'family_member', f, false);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-engine-add-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = (btn.dataset.cat as MomentTagItem['category']) || 'activity';
      const inp = mountEl.querySelector<HTMLInputElement>(`.tag-engine-add-input[data-cat="${c}"]`);
      const val = (inp?.value || '').trim();
      if (!val) return;
      addTagToEngineState(state, c, val);
    });
  });

  const closeAllDropdowns = (exceptMenu?: HTMLElement | null): void => {
    mountEl.querySelectorAll<HTMLElement>('.tag-category-dropdown-menu.open').forEach(m => {
      if (m !== exceptMenu) m.classList.remove('open');
    });
  };

  const openCatDropdown = (catKey: MomentTagItem['category'], filterVal: string): void => {
    const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${catKey}"]`);
    if (!menuEl) return;
    closeAllDropdowns(menuEl);
    const catMeta = cats.find(c => c.key === catKey);
    populateTagCategoryDropdownMenu(menuEl, state, catKey, catMeta?.label || catKey, filterVal);
    menuEl.classList.remove('open-upward');
    menuEl.style.maxHeight = '';
    menuEl.classList.add('open');

    const anchorEl = menuEl.parentElement || menuEl;
    const rect = anchorEl.getBoundingClientRect();
    const clipEl = menuEl.closest<HTMLElement>('.modal-body');
    const clipRect = clipEl ? clipEl.getBoundingClientRect() : null;
    const visibleBottom = clipRect ? Math.min(window.innerHeight, clipRect.bottom) : window.innerHeight;
    const visibleTop = clipRect ? Math.max(0, clipRect.top) : 0;
    const spaceBelow = visibleBottom - rect.bottom - 10;
    const spaceAbove = rect.top - visibleTop - 10;
    if (spaceBelow < 180 && spaceAbove > spaceBelow) {
      menuEl.classList.add('open-upward');
      menuEl.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(spaceAbove)))}px`;
    } else {
      menuEl.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(spaceBelow)))}px`;
    }
  };

  mountEl.querySelectorAll<HTMLElement>('.tag-category-dropdown-menu').forEach(menuEl => {
    menuEl.addEventListener('mousedown', (e) => {
      // Prevent input blur when clicking or dragging the dropdown scrollbar
      e.preventDefault();
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-category-dropdown-toggle').forEach(btn => {
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const c = (btn.dataset.cat as MomentTagItem['category']) || 'activity';
      const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${c}"]`);
      const inp = mountEl.querySelector<HTMLInputElement>(`.tag-engine-add-input[data-cat="${c}"]`);
      if (menuEl?.classList.contains('open')) {
        menuEl.classList.remove('open');
      } else {
        openCatDropdown(c, inp?.value || '');
        inp?.focus();
      }
    });
  });

  mountEl.querySelectorAll<HTMLInputElement>('.tag-engine-add-input').forEach(inp => {
    const c = (inp.dataset.cat as MomentTagItem['category']) || 'activity';
    inp.addEventListener('focus', () => {
      openCatDropdown(c, inp.value);
    });
    inp.addEventListener('input', () => {
      openCatDropdown(c, inp.value);
    });
    inp.addEventListener('blur', () => {
      const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${c}"]`);
      if (menuEl) menuEl.classList.remove('open');
    });
    inp.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${c}"]`);
      if (ke.key === 'Escape') {
        menuEl?.classList.remove('open');
        return;
      }
      if (ke.key === 'ArrowDown' || ke.key === 'ArrowUp') {
        ke.preventDefault();
        if (menuEl && !menuEl.classList.contains('open')) {
          openCatDropdown(c, inp.value);
        }
        const items = Array.from(
          menuEl?.querySelectorAll<HTMLButtonElement>('.tag-category-dropdown-item:not(.already-added)') || []
        );
        if (!items.length) return;
        const curIdx = items.findIndex(el => el.classList.contains('highlighted'));
        items.forEach(el => el.classList.remove('highlighted'));
        const nextIdx =
          ke.key === 'ArrowDown'
            ? (curIdx + 1) % items.length
            : (curIdx - 1 + items.length) % items.length;
        items[nextIdx].classList.add('highlighted');
        items[nextIdx].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (ke.key === 'Enter') {
        ke.preventDefault();
        const highlighted = menuEl?.querySelector<HTMLButtonElement>('.tag-category-dropdown-item.highlighted');
        const val = (highlighted?.dataset.val || inp.value).trim();
        if (!val) return;
        menuEl?.classList.remove('open');
        addTagToEngineState(state, c, val);
      }
    });
  });

  mountEl.querySelector('.btn-engine-save-only')?.addEventListener('click', () => {
    void saveMomentTagsForState(state, false);
  });
  mountEl.querySelector('.btn-engine-republish-v4')?.addEventListener('click', () => {
    if (state.onRepublishAssetV4) void state.onRepublishAssetV4();
  });
  mountEl.querySelector('.btn-engine-save-use')?.addEventListener('click', () => {
    void saveMomentTagsForState(state, true);
  });
  mountEl.querySelector('.btn-engine-copy-disjoint')?.addEventListener('click', () => {
    if (state.onCopyFromDisjoint) state.onCopyFromDisjoint();
  });
  mountEl.querySelector('.btn-engine-close-query')?.addEventListener('click', () => {
    state.activeQueriedTagKey = '';
    state.isQueryOpen = false;
    renderTaggingEngineCard(state);
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.btn-query-fill-moment').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetName = btn.dataset.tagMoment || '';
      if (targetName && targetName.toLowerCase() !== resolveDisjointMomentName.toLowerCase()) {
        applyTargetMomentName(targetName, true);
      }
    });
  });

  const qAssets = state.queryData?.assets || [];
  const qIdsList = qAssets.map(a => a.asset_id);
  mountEl.querySelectorAll<HTMLElement>('.btn-query-preview-asset').forEach(card => {
    card.addEventListener('click', () => {
      const aid = card.dataset.assetId || '';
      if (aid) {
        openCleanupPreviewModal(aid, {
          assetIds: qIdsList,
          groupLabel: state.queryTitle || 'DB Tag Assets',
          hideMarkRemoved: true
        });
      }
    });
  });
}

async function queryDbAssetsForEngineState(
  state: TaggingEngineState,
  tagValue: string,
  category: MomentTagItem['category']
): Promise<void> {
  state.activeQueriedTagKey = `${category}:${tagValue.toLowerCase()}`;
  state.isQueryOpen = true;
  state.queryTitle = `🔎 Querying DB for tag "${tagValue}"...`;
  state.queryData = null;
  renderTaggingEngineCard(state);

  try {
    const qs = new URLSearchParams({
      tag_value: tagValue,
      category,
      exclude_moment: state.momentName
    });
    const res = await fetch(`/api/media/memories/tags/by-tag?${qs.toString()}`);
    const data: TagLookupResponse = await res.json();
    if (!res.ok || !data.ok) {
      state.queryTitle = `🔎 DB Query Error: ${data.error || `HTTP ${res.status}`}`;
      state.queryData = { ok: false, assets: [], moments: [] };
      renderTaggingEngineCard(state);
      return;
    }

    (data.assets || []).forEach(a => {
      if (!candidateAssetMeta.has(a.asset_id)) {
        candidateAssetMeta.set(a.asset_id, {
          asset_id: a.asset_id,
          filename: a.original_filename,
          original_filename: a.original_filename,
          camera_model: 'Library',
          primary_owner: '',
          month: (a.date_created_utc || '').slice(0, 7),
          date_created_utc: a.date_created_utc || '',
          capture_timestamp: a.date_created_utc || '',
          file_size_bytes: 0,
          bytes: 0,
          file_size_mb: 0,
          score_normalized: a.score_normalized,
          score_quartile: a.score_normalized > 0.5315 ? 'Top (>0.5315)' : 'Library',
          assigned_moment: a.moment_name,
          media_type: a.media_type,
          duration_sec: 0,
          width: 0,
          height: 0,
          fps: 0
        });
      }
    });

    const totalAssets = data.total_assets ?? 0;
    const totalMoments = data.total_moments ?? 0;
    state.queryTitle = `🔎 DB Assets Tagged "${tagValue}" · ${totalAssets} asset(s) across ${totalMoments} moment(s)`;
    state.queryData = data;
    renderTaggingEngineCard(state);
  } catch (err: any) {
    state.queryTitle = `🔎 Error querying tag "${tagValue}": ${err?.message || 'Unknown'}`;
    state.queryData = { ok: false, assets: [], moments: [] };
    renderTaggingEngineCard(state);
  }
}

export async function saveMomentTagsForState(state: TaggingEngineState, applyToFolderName: boolean): Promise<void> {
  const assetIds = state.getSelectedAssetIds();
  if ((!state.momentName && !assetIds.length) || state.isSaving) return;
  const composed = composeMomentNameFromTags(state.tags, state.momentName);

  state.isSaving = true;
  state.saveStatusMsg = `Saving DB tags for "${state.momentName}"...`;
  state.saveStatusOk = true;
  renderTaggingEngineCard(state);

  try {
    const res = await fetch('/api/media/memories/tags/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: state.momentName,
        tags: state.tags.map(t => ({
          category: t.category,
          tag_value: t.tag_value,
          include_in_name: t.include_in_name
        })),
        asset_ids: assetIds,
        apply_to_folder_name: applyToFolderName,
        composed_name: applyToFolderName ? composed : null,
        merge_existing: true,
        removed_tags: Array.from(state.removedTagValues),
        include_all_moment_assets: state === sourceTagState && resolveDisjointIsHistoricalMoment,
        is_asset_level: Boolean(state.isAssetLevel)
      })
    });
    const rawText = await res.text();
    let data: SaveMomentTagsResponse;
    try {
      data = rawText ? JSON.parse(rawText) : { ok: false };
    } catch {
      state.saveStatusOk = false;
      state.saveStatusMsg = `❌ Server returned HTTP ${res.status}: ${rawText.slice(0, 140) || 'Invalid JSON'}`;
      return;
    }
    if (!res.ok || !data.ok) {
      state.saveStatusOk = false;
      state.saveStatusMsg = `❌ Failed saving tags: ${data.error || `HTTP ${res.status}`}`;
      return;
    }

    state.removedTagValues.clear();
    if (Array.isArray(data.saved_tags)) {
      state.tags = data.saved_tags.map(t => ({ ...t }));
    }
    state.onSavedTags?.(state.tags);
    if (!state.isAssetLevel || (data.session_id && data.session_id > 0) || !state.lastSession) {
      state.lastSession = {
        session_id: data.session_id || 0,
        moment_name: state.momentName,
        apply_to_folder_name: applyToFolderName,
        composed_name: applyToFolderName ? composed : '',
        asset_count: data.assets_tagged ?? assetIds.length,
        created_at_utc: data.created_at_utc || '',
        metadata_summary: data.metadata_summary || formatUnifiedMetadataSummary(state.tags)
      };
    } else if (state.lastSession) {
      state.lastSession = {
        ...state.lastSession,
        metadata_summary: data.metadata_summary || formatUnifiedMetadataSummary(state.tags)
      };
    }
    if (state === candidateTagState && state.momentName) {
      candidateTagsCache.set(state.momentName, {
        tags: state.tags.map(t => ({ ...t })),
        lastSession: state.lastSession
      });
    }
    if (data.tag_db_counts || data.tag_catalog_by_category) {
      if (data.tag_db_counts) {
        sourceTagState.tagDbCounts = data.tag_db_counts;
        candidateTagState.tagDbCounts = data.tag_db_counts;
        const pubState = deps.getPublishTagState(); if (pubState) pubState.tagDbCounts = data.tag_db_counts;
      }
      if (data.tag_catalog_by_category) {
        sourceTagState.tagCatalogByCategory = data.tag_catalog_by_category;
        candidateTagState.tagCatalogByCategory = data.tag_catalog_by_category;
        const pubState2 = deps.getPublishTagState(); if (pubState2) pubState2.tagCatalogByCategory = data.tag_catalog_by_category;
      }
      if (state === candidateTagState && sourceTagState.momentName) {
        renderTaggingEngineCard(sourceTagState);
      } else if (state === sourceTagState && candidateTagState.momentName) {
        renderTaggingEngineCard(candidateTagState);
      }
    }

    const updatedComposed = composeMomentNameFromTags(state.tags, state.momentName);
    if (applyToFolderName && (updatedComposed || composed)) {
      state.onUseForName(updatedComposed || composed);
    }
    state.onTagsChanged();
    if (state === deps.getPublishTagState()) {
      deps.clearPublishTagsDirty();
    }
    void Promise.all([deps.fetchPlannerOverview(true, 'm'), deps.fetchMemoriesFolders()]);
    deps.refreshMediaMetrics();
    const mergedNote = (data.merged_existing_count ?? 0) > 0 ? ` · merged ${data.merged_existing_count} existing DB tag(s)` : '';
    state.saveStatusOk = true;
    state.saveStatusMsg = state.isAssetLevel && !data.session_id
      ? `✅ ${data.tags_saved ?? state.tags.length} asset tag(s) saved in DB for "${state.momentName}" (${data.assets_tagged ?? assetIds.length} asset(s), folder name unchanged).`
      : applyToFolderName
        ? `✅ Session #${data.session_id}: ${data.tags_saved} tag(s) saved for ${data.assets_tagged} "${state.momentName}" asset(s)${mergedNote} & applied "${updatedComposed || composed}" to Target.`
        : `✅ Session #${data.session_id}: ${data.tags_saved} tag(s) saved in DB for "${state.momentName}" (${data.assets_tagged} asset(s)${mergedNote}, folder name unchanged).`;
  } catch (err: any) {
    state.saveStatusOk = false;
    state.saveStatusMsg = `❌ Network error saving tags: ${err?.message || 'Unknown error'}`;
  } finally {
    state.isSaving = false;
    renderTaggingEngineCard(state);
  }
}

function isM200DirectCurateTarget(_rawTarget?: string): boolean {
  return resolveDisjointIsCurateM200;
}

function getCombinedSelectedAssetCount(): number {
  let total = resolveDisjointAssets.filter(a => resolveDisjointSelectedIds.has(a.asset_id)).length;
  combinedExtraMoments.forEach(entry => {
    total += entry.assetIds.size;
  });
  return total;
}

let resolveDisjointOpenedFromCuration = false;
let resolveDisjointRetagExpanded = false;
let resolveDisjointStep3HasSubevents = false;
let resolveDisjointStep3UserManuallyToggled = false;
let resolveDisjointExistingAlreadyConsolidated = false;

function isMomentKnownUmbrella(momentName?: string): boolean {
  const clean = (momentName || '').trim().toLowerCase();
  if (!clean) return false;
  const inAll = deps.getAllGroupingsData()?.groupings?.find(g => (g.name || '').trim().toLowerCase() === clean);
  if (inAll && (inAll.has_subevents || (inAll.subevents && inAll.subevents.length > 0))) {
    return true;
  }
  return false;
}

function isStep3SubeventsUnlocked(): boolean {
  return true;
}

function refreshResolveDisjointStep3SubeventsUI(): void {
  const step3El = document.getElementById('resolve-disjoint-step3-subevents-section');
  const cb = document.getElementById('resolve-disjoint-step3-has-subevents') as HTMLInputElement | null;
  const lbl = document.getElementById('resolve-disjoint-step3-label');
  const badge = document.getElementById('resolve-disjoint-step3-lock-badge');
  const hint = document.getElementById('resolve-disjoint-step3-hint');
  if (!step3El) return;

  const isCurationStep = resolveDisjointIsCurateM200 && !resolveDisjointRetagExpanded;
  step3El.style.display = isCurationStep ? 'none' : 'flex';
  if (isCurationStep) return;

  if (cb) {
    cb.disabled = false;
    cb.checked = resolveDisjointStep3HasSubevents;
  }
  if (lbl) {
    lbl.style.cursor = 'pointer';
    lbl.style.opacity = '1';
  }
  if (badge) {
    if (resolveDisjointStep3HasSubevents) {
      badge.className = 'badge badge-xs badge-cyan font-mono';
      badge.textContent = '🌿 Marked: Contains Subevents';
    } else {
      badge.className = 'badge badge-xs badge-outline font-mono';
      badge.textContent = 'Optional · Multi-Day / Composite';
    }
  }
  if (hint) {
    if (resolveDisjointStep3HasSubevents) {
      hint.innerHTML =
        '✅ Major Event will stay in <code>Moments</code> as an Umbrella Event (locked from advancing to Publishing) and surface <strong>🌿 Split Subevents</strong> on the main screen.';
    } else {
      hint.innerHTML =
        '💡 Optional for multi-day / composite events: check above if peak assets are not indicative of the overall event and you want to split Subevents before curating.';
    }
  }
}

function renderCollapsedMomentTagsSummaryHtml(): string {
  if (!sourceTagState.tags.length) {
    return `<span class="text-muted">Tagged as <code>${escapeHtml(resolveDisjointMomentName)}</code></span>`;
  }
  return sourceTagState.tags
    .map(t => {
      const cls =
        t.category === 'family_member'
          ? 'badge-green'
          : t.category === 'people'
            ? 'badge-purple'
            : t.category === 'activity'
              ? 'badge-blue'
              : t.category === 'location'
                ? 'badge-amber'
                : 'badge-outline';
      return `<span class="badge badge-xs ${cls} font-mono" style="font-size: 0.65rem;">🏷️ ${escapeHtml(t.tag_value)}</span>`;
    })
    .join(' ');
}

function syncResolveDisjointWorkflowStepUI(): void {
  const isCurationStep = resolveDisjointIsCurateM200 && !resolveDisjointRetagExpanded;
  const isRetagResetMode = resolveDisjointOpenedFromCuration && resolveDisjointRetagExpanded;

  const titleEl = document.getElementById('resolve-disjoint-modal-title');
  const collapsedBarEl = document.getElementById('resolve-disjoint-collapsed-tags-bar');
  const collapsedSumEl = document.getElementById('resolve-disjoint-collapsed-tags-summary');
  const retagBannerEl = document.getElementById('resolve-disjoint-retag-reset-banner');
  const step1El = document.getElementById('resolve-disjoint-step1-section');
  const step2El = document.getElementById('resolve-disjoint-step2-merge-section');
  const expBarEl = document.getElementById('resolve-disjoint-expected-curated-bar');
  const curateToggleBarEl = document.getElementById('resolve-disjoint-manual-curate-toggle-bar');
  const curateBoxEl = document.getElementById('resolve-disjoint-curate-box');
  const hideUnselBtn = document.getElementById('btn-disjoint-hide-unselected');
  const assetsHeadEl = document.getElementById('resolve-disjoint-assets-heading');
  const pathLblEl = document.getElementById('resolve-disjoint-target-path-label');
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const btnLegacy = document.getElementById('btn-resolve-disjoint-legacy-merge');

  const poolN = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const { expected } = deps.computeExpectedCuratedStats(poolN);

  if (titleEl) {
    if (isCurationStep) {
      titleEl.textContent =
        poolN > 0
          ? `🎨 Manual Curation — ${resolveDisjointMomentName} (Target: round(ln ${poolN}) = ${expected} Keeper${expected === 1 ? '' : 's'})`
          : `🎨 Manual Curation — ${resolveDisjointMomentName}`;
    } else if (isRetagResetMode) {
      titleEl.textContent = `🔄 Retag & Reset Pipeline (Step 1: Tagging · Step 2: Merge Event Assets) — ${resolveDisjointMomentName}`;
    } else {
      titleEl.textContent = `🏷️ Moment Tagging — Step 1: Tagging / Moment Creation · Step 2: Merge Event Assets (${resolveDisjointMomentName})`;
    }
  }

  if (collapsedBarEl) collapsedBarEl.style.display = isCurationStep ? 'flex' : 'none';
  if (collapsedSumEl && isCurationStep) {
    collapsedSumEl.innerHTML = renderCollapsedMomentTagsSummaryHtml();
  }
  if (retagBannerEl) retagBannerEl.style.display = isRetagResetMode ? 'flex' : 'none';
  if (step1El) step1El.style.display = isCurationStep ? 'none' : 'flex';
  if (step2El) step2El.style.display = isCurationStep ? 'none' : 'flex';
  refreshResolveDisjointStep3SubeventsUI();
  if (expBarEl) expBarEl.style.display = isCurationStep ? 'flex' : 'none';
  if (curateToggleBarEl) curateToggleBarEl.style.display = 'none';
  if (curateBoxEl) curateBoxEl.style.display = isCurationStep ? 'flex' : 'none';
  if (hideUnselBtn) hideUnselBtn.style.display = isCurationStep ? 'inline-flex' : 'none';
  if (assetsHeadEl) {
    assetsHeadEl.textContent = isCurationStep
      ? 'Select Keepers for Manual Curation (click thumbnail to preview, check keepers)'
      : 'Assets in Source Group for Step 1 Moment Creation (uncheck any duplicate copies to exclude)';
  }
  if (pathLblEl) {
    pathLblEl.textContent = isCurationStep
      ? 'Manual Curation Destination · Target Path (Tagging Locked — Expand Retag Above to Change)'
      : isRetagResetMode
        ? 'Pipeline Reset Destination · Target Path (Resets Moment Back to Moments / M100)'
        : 'Step 1 & 2 Moment Destination · Target Path';
  }
  if (targetInp) {
    targetInp.readOnly = isCurationStep;
  }
  if (btnLegacy) {
    btnLegacy.style.display = isCurationStep || resolveDisjointCompleted ? 'none' : '';
  }
}

function expandRetagResetInCurationModal(): void {
  resolveDisjointRetagExpanded = true;
  resolveDisjointIsCurateM200 = false;
  disjointFilterCuratedOnly = false;
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  if (parentSel) {
    parentSel.value = 'Moments';
    parentSel.disabled = false;
  }
  // Select all non-duplicate event assets when retagging so the full event pool stays in Moments/<Target>
  resolveDisjointSelectedIds.clear();
  const nonDups = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
  (nonDups.length ? nonDups : resolveDisjointAssets).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));

  syncResolveDisjointWorkflowStepUI();
  renderTaggingEngineCard(sourceTagState);
  renderResolveDisjointAssets();
  updateResolveDisjointSelectionSummary();
  updateResolveDisjointTargetPreview();
}

function collapseRetagResetBackToCuration(): void {
  resolveDisjointRetagExpanded = false;
  resolveDisjointIsCurateM200 = true;
  combinedExtraMoments.clear();
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  if (parentSel) {
    parentSel.value = 'Curated';
    parentSel.disabled = true;
  }
  applyTargetMomentName(resolveDisjointMomentName, false);
  const poolCount = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const { expected } = deps.computeExpectedCuratedStats(poolCount);
  const existingOrgCurated = resolveDisjointAssets.filter(a => a.in_organizer_curated);
  resolveDisjointSelectedIds.clear();
  if (existingOrgCurated.length === expected && expected > 0) {
    existingOrgCurated.forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
  } else {
    const nonDups = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
    const ranked = [...(nonDups.length ? nonDups : resolveDisjointAssets)].sort(
      (a, b) => b.score_normalized - a.score_normalized
    );
    ranked.slice(0, expected).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
  }
  syncResolveDisjointWorkflowStepUI();
  renderTaggingEngineCard(sourceTagState);
  renderResolveDisjointCombineTray();
  renderResolveDisjointAssets();
  updateResolveDisjointSelectionSummary();
  updateResolveDisjointTargetPreview();
}

function updateResolveDisjointTargetPreview(): void {
  const previewEl = document.getElementById('resolve-disjoint-target-path-preview');
  const statusNoteEl = document.getElementById('resolve-disjoint-target-status-note');
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const btnSubmit = document.getElementById('btn-submit-resolve-disjoint') as HTMLButtonElement | null;
  const rawTarget = (targetInp?.value || '').trim();
  const targetName = rawTarget || '—';

  if (!resolveDisjointStep3UserManuallyToggled && rawTarget && isMomentKnownUmbrella(rawTarget) && !resolveDisjointStep3HasSubevents) {
    resolveDisjointStep3HasSubevents = true;
    refreshResolveDisjointStep3SubeventsUI();
  }

  const manualCurateActive = resolveDisjointIsCurateM200 && !resolveDisjointRetagExpanded;
  const isRetagResetMode = resolveDisjointOpenedFromCuration && resolveDisjointRetagExpanded;

  if (parentSel) {
    const curatedOpt = parentSel.querySelector<HTMLOptionElement>('option[value="Curated"]');
    const tbcOpt = parentSel.querySelector<HTMLOptionElement>('option[value="ToBeCurated"]');
    if (curatedOpt) {
      curatedOpt.disabled = !manualCurateActive;
      curatedOpt.hidden = !manualCurateActive;
    }
    if (tbcOpt) {
      tbcOpt.disabled = true;
      tbcOpt.hidden = true;
    }
    if (manualCurateActive) {
      parentSel.value = 'Curated';
      parentSel.disabled = true;
    } else {
      parentSel.disabled = false;
      if (parentSel.value === 'Curated' || parentSel.value === 'ToBeCurated') {
        parentSel.value = 'Moments';
      }
    }
  }

  const srcGrouping = deps.getAllGroupingsData()?.groupings?.find(
    g => (g.name || '').toLowerCase() === (resolveDisjointMomentName || '').trim().toLowerCase()
  );
  const srcIsOrganizerAlbum = Boolean(srcGrouping?.in_organizer_library);
  const delSrcRowEl = document.getElementById('resolve-disjoint-delete-source-row');
  const roSrcNoteEl = document.getElementById('resolve-disjoint-readonly-source-note');
  const delTbcRowEl = document.getElementById('curate-m200-delete-tbc-row');
  const exportRowEl = document.getElementById('curate-m200-export-row');
  const boxTitleEl = document.getElementById('curate-m200-box-title');
  const curateCountsEl = document.getElementById('curate-m200-counts-summary');

  if (delSrcRowEl) delSrcRowEl.style.display = !manualCurateActive && srcIsOrganizerAlbum ? 'flex' : 'none';
  if (roSrcNoteEl) roSrcNoteEl.style.display = !srcIsOrganizerAlbum ? 'flex' : 'none';

  if (manualCurateActive) {
    if (delTbcRowEl) delTbcRowEl.style.display = srcIsOrganizerAlbum ? 'flex' : 'none';
    if (exportRowEl) exportRowEl.style.display = 'flex';
    if (boxTitleEl) {
      boxTitleEl.textContent = '🎨 Manual Curation Workflow (Approve Keepers ➜ Curated ➜ Ready to Publish)';
    }
    if (curateCountsEl) {
      const selPri = resolveDisjointAssets.filter(a => resolveDisjointSelectedIds.has(a.asset_id)).length;
      const unselPri = Math.max(0, resolveDisjointAssets.length - selPri);
      const totalSel = getCombinedSelectedAssetCount();
      const { expected } = deps.computeExpectedCuratedStats(getCombinedPoolTotalCount());
      curateCountsEl.className = 'badge badge-xs badge-green font-mono';
      curateCountsEl.textContent = `${totalSel} keeper(s) (🎯 exp ${expected}) ➜ Curated · ${unselPri} unselected`;
    }
  }

  const parentName = parentSel?.value || (manualCurateActive ? 'Curated' : 'Moments');
  const existingInfo = targetName !== '—' ? getExistingTargetAlbumInfo(parentName, targetName) : { exists: false, assetCount: 0 };

  if (statusNoteEl) {
    if (targetName === '—') {
      statusNoteEl.textContent = '';
    } else if (existingInfo.exists) {
      statusNoteEl.style.color = '#a7f3d0';
      statusNoteEl.textContent = `(existing folder · ${existingInfo.assetCount} asset(s) — copies missing only)`;
    } else {
      statusNoteEl.style.color = '';
      statusNoteEl.textContent = '(new folder)';
    }
  }

  if (previewEl) {
    const statusNote =
      targetName === '—'
        ? ''
        : existingInfo.exists
          ? ` <span class="font-mono" style="font-size: 0.74rem; font-weight: 500; color: #a7f3d0;">(existing folder · ${existingInfo.assetCount} asset(s) — copies missing only)</span>`
          : ` <span class="font-mono text-muted" style="font-size: 0.74rem; font-weight: 500;">(new folder)</span>`;
    previewEl.innerHTML = `${escapeHtml(`Media Organizer.photoslibrary / ${parentName} / `)}<span class="target-path-leaf">${escapeHtml(targetName)}</span>${statusNote}`;
  }

  if (btnSubmit && !resolveDisjointCompleted) {
    const totalSelCount = getCombinedSelectedAssetCount();
    const poolTotalVal = getCombinedPoolTotalCount();
    const { expected } = deps.computeExpectedCuratedStats(poolTotalVal);
    if (manualCurateActive) {
      const matchesLogTarget = poolTotalVal > 0 && totalSelCount === expected;
      btnSubmit.disabled = !matchesLogTarget && !isSubmittingResolveDisjoint;
      const exportChecked = (document.getElementById('curate-m200-export-lacie') as HTMLInputElement | null)?.checked ?? true;
      if (!matchesLogTarget && poolTotalVal > 0) {
        btnSubmit.textContent = `⚠️ Select ${expected} Keeper${expected === 1 ? '' : 's'} (ln ${poolTotalVal}) to Curate — Currently ${totalSelCount}`;
        btnSubmit.title = `Curated count must match logarithmic target round(ln(${poolTotalVal})) = ${expected} to mark Moment as Curated & unlock Publish (click "🎯 Select Top ${expected}" above or uncheck Manual Curation to save uncurated into Moments)`;
      } else {
        btnSubmit.textContent = exportChecked
          ? `🎨 Curate & Export ➜ Ready to Publish (${totalSelCount} / exp ${expected} ✓)`
          : `🎨 Approve Keepers into Curated (${totalSelCount} / exp ${expected} ✓)`;
        btnSubmit.title =
          'Import/place selected keepers into Media Organizer.photoslibrary / Curated / [Target], save DB tags, handle unselected items, and export to LaCie so the Moment is ready to Publish';
      }
    } else {
      btnSubmit.disabled = isSubmittingResolveDisjoint;
      if (isRetagResetMode) {
        btnSubmit.textContent = `🔄 Retag & Reset Pipeline to Moments (${totalSelCount})`;
        btnSubmit.title =
          'Apply updated tags/merges, clear prior Curated / Highrated organizer folders, and reset pipeline back to M100 (Moments)';
      } else if (isStep3SubeventsUnlocked() && resolveDisjointStep3HasSubevents) {
        btnSubmit.textContent = `🌿 Save Umbrella Event (Contains Subevents · ${totalSelCount})`;
        btnSubmit.title =
          'Save Moment in Moments as an Umbrella Event containing Subevents (locks Major Event from Publishing and unlocks Split Subevents)';
      } else if (combinedExtraMoments.size > 0) {
        btnSubmit.textContent = `🏷️ Save Tags & Merge Event into Moments (${totalSelCount})`;
        btnSubmit.title =
          'Complete Step 1 Tagging & Step 2 Same-Event Merge into Media Organizer.photoslibrary / Moments / [Target]';
      } else if (existingInfo.exists) {
        btnSubmit.textContent = `🏷️ Update Moment Tags & Sync Moments (${totalSelCount})`;
        btnSubmit.title = 'Save Moment tags, place missing assets into Media Organizer / Moments, and reset pipeline to M100';
      } else {
        btnSubmit.textContent = `🏷️ Create & Tag Moment (${totalSelCount})`;
        btnSubmit.title = 'Complete Step 1 Moment Tagging & Creation inside Media Organizer.photoslibrary / Moments / [Target]';
      }
    }
  }
}

export async function openResolveDisjointModal(
  momentName: string,
  suggestedTarget = '',
  options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
): Promise<void> {
  const isUnassigned = Boolean(options?.isUnassignedCluster);
  const isHistorical = Boolean(options?.isHistoricalMoment);
  // Never allow opening Manual Curation for unassigned groupings before Moment Tagging is complete
  const requestedCurate = Boolean(options?.isCurateM200) && !isUnassigned;
  const srcGroupingInitial = deps.getAllGroupingsData()?.groupings?.find(
    g => (g.name || '').toLowerCase() === momentName.trim().toLowerCase()
  );
  const knownUntagged = srcGroupingInitial ? !srcGroupingInitial.is_tagged : false;
  const isCurateM200 = requestedCurate && !knownUntagged;
  const explicitIds = (options?.assetIds || []).map(s => (s || '').trim()).filter(Boolean);
  resolveDisjointMomentName = momentName;
  resolveDisjointIsUnassignedCluster = isUnassigned;
  resolveDisjointIsHistoricalMoment = isHistorical;
  resolveDisjointIsCurateM200 = isCurateM200;
  resolveDisjointOpenedFromCuration = isCurateM200;
  resolveDisjointRetagExpanded = false;
  resolveDisjointStep3UserManuallyToggled = false;
  const isKnownUmbrella = Boolean(
    srcGroupingInitial?.has_subevents ||
    (srcGroupingInitial?.subevents && srcGroupingInitial.subevents.length > 0) ||
    isMomentKnownUmbrella(momentName) ||
    (suggestedTarget && isMomentKnownUmbrella(suggestedTarget))
  );
  resolveDisjointStep3HasSubevents = isKnownUmbrella;
  const initialDatesSpanMultiDay = Boolean(
    srcGroupingInitial?.date_range && srcGroupingInitial.date_range.includes('..')
  );
  const initialMultiSourceMerged =
    Boolean(srcGroupingInitial?.in_organizer_library) &&
    (((srcGroupingInitial?.source_all_media_folders || []).length > 1) || initialDatesSpanMultiDay);
  resolveDisjointExistingAlreadyConsolidated = Boolean(
    srcGroupingInitial?.has_subevents ||
    resolveDisjointStep3HasSubevents ||
    initialMultiSourceMerged
  );
  resolveDisjointExplicitAssetIds = explicitIds;
  resolveDisjointAssets = [];
  resolveDisjointSelectedIds.clear();
  disjointFilterCuratedOnly = false;
  disjointFilterHideDuplicates = true;
  sourceTagState.momentName = momentName;
  sourceTagState.tags = [];
  sourceTagState.removedTagValues.clear();
  sourceTagState.lastSession = null;
  sourceTagState.tagDbCounts = {};
  sourceTagState.tagCatalogByCategory = {};
  sourceTagState.activeQueriedTagKey = '';
  sourceTagState.saveStatusMsg = '';
  sourceTagState.isQueryOpen = false;
  sourceTagState.queryData = null;

  candidateTagState.momentName = '';
  candidateTagState.tags = [];
  candidateTagState.removedTagValues.clear();
  candidateTagState.lastSession = null;
  candidateTagState.tagDbCounts = {};
  candidateTagState.tagCatalogByCategory = {};
  candidateTagState.isQueryOpen = false;
  candidateTagState.saveStatusMsg = '';

  combinedExtraMoments.clear();
  candidateTagsCache.clear();
  previewedCandidateMomentName = '';
  previewedCandidateAssets = [];
  previewedCandidateSelectedIds.clear();
  nearbyMomentCandidatesList = [];
  displayedCandidateMomentsList = [];
  existingTargetAlbumsMap.clear();
  existingAlbumsList = [];
  lastAutoSyncedTargetName = '';
  targetNameManuallyEdited = false;
  setResolveDisjointCompletedState(false);

  const modal = document.getElementById('modal-resolve-disjoint');
  const titleEl = document.getElementById('resolve-disjoint-modal-title');
  const badgeEl = document.getElementById('resolve-disjoint-badge');
  const summaryEl = document.getElementById('resolve-disjoint-summary-banner');
  const albumsBarEl = document.getElementById('resolve-disjoint-albums-bar');
  const listEl = document.getElementById('resolve-disjoint-asset-list');
  const chipsEl = document.getElementById('resolve-disjoint-nearby-chips');
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  const delSrcCb = document.getElementById('resolve-disjoint-delete-source') as HTMLInputElement | null;
  const savePerSrcCb = document.getElementById('resolve-disjoint-save-per-source-tags') as HTMLInputElement | null;
  const shareDisjointCb = document.getElementById('resolve-disjoint-share-disjoint-tags') as HTMLInputElement | null;
  const searchInp = document.getElementById('resolve-disjoint-moment-search') as HTMLInputElement | null;
  const candPreviewEl = document.getElementById('resolve-disjoint-candidate-preview-panel');
  const statusEl = document.getElementById('resolve-disjoint-status');

  if (badgeEl) badgeEl.textContent = 'loading...';
  if (summaryEl) {
    summaryEl.innerHTML = isCurateM200
      ? '<div class="spinner-sm"></div><span>Loading tagged Moment assets and logarithmic curation target...</span>'
      : isUnassigned
        ? '<div class="spinner-sm"></div><span>Loading unassigned assets for Step 1 (Tagging &amp; Moment Creation) and Step 2 (Same-Event Merge)...</span>'
        : '<div class="spinner-sm"></div><span>Loading Moment assets for Step 1 (Tagging) and Step 2 (Same-Event Merge)...</span>';
  }
  const manCurToggle = document.getElementById('resolve-disjoint-manual-curate-toggle') as HTMLInputElement | null;
  const delSrcRowEl = document.getElementById('resolve-disjoint-delete-source-row');
  const roSrcNoteEl = document.getElementById('resolve-disjoint-readonly-source-note');
  const handleUnselCb = document.getElementById('curate-m200-handle-unselected') as HTMLInputElement | null;
  const unselActionSel = document.getElementById('curate-m200-unselected-action') as HTMLSelectElement | null;
  const delTbcCb = document.getElementById('curate-m200-delete-tbc') as HTMLInputElement | null;
  const exportLacieCb = document.getElementById('curate-m200-export-lacie') as HTMLInputElement | null;
  const srcGrouping = deps.getAllGroupingsData()?.groupings?.find(g => (g.name || '').toLowerCase() === momentName.trim().toLowerCase());
  const srcIsOrganizerAlbum = Boolean(srcGrouping?.in_organizer_library);
  if (manCurToggle) manCurToggle.checked = isCurateM200;
  if (delSrcRowEl) delSrcRowEl.style.display = !isCurateM200 && srcIsOrganizerAlbum ? 'flex' : 'none';
  if (roSrcNoteEl) roSrcNoteEl.style.display = !isCurateM200 && !srcIsOrganizerAlbum ? 'flex' : 'none';
  if (handleUnselCb) handleUnselCb.checked = false;
  if (unselActionSel) unselActionSel.value = 'none';
  if (delTbcCb) delTbcCb.checked = srcIsOrganizerAlbum;
  if (exportLacieCb) exportLacieCb.checked = true;

  if (albumsBarEl) albumsBarEl.style.display = 'none';
  if (listEl) listEl.innerHTML = '';
  if (chipsEl) chipsEl.innerHTML = '<span class="text-muted font-mono" style="font-size: 0.69rem;">Searching nearby Moments...</span>';
  if (targetInp) targetInp.value = isCurateM200 ? momentName : '';
  if (parentSel) {
    parentSel.value = isCurateM200 ? 'Curated' : 'Moments';
    parentSel.disabled = isCurateM200;
  }
  if (delSrcCb) delSrcCb.checked = true;
  if (savePerSrcCb) savePerSrcCb.checked = true;
  if (shareDisjointCb) shareDisjointCb.checked = false;
  if (searchInp) searchInp.value = '';
  if (candPreviewEl) candPreviewEl.style.display = 'none';
  syncResolveDisjointWorkflowStepUI();
  renderTaggingEngineCard(sourceTagState);
  renderPropagateTagsPreview();
  renderResolveDisjointCombineTray();
  updateResolveDisjointTargetPreview();
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.innerHTML = '';
  }

  modal?.classList.add('open');

  try {
    let res: Response;
    if (explicitIds.length > 0) {
      res = await fetch('/api/media/memories/disjoint-detail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          moment_name: momentName,
          suggested_target: suggestedTarget,
          asset_ids: explicitIds
        })
      });
    } else {
      const qs = new URLSearchParams({ moment_name: momentName });
      if (suggestedTarget) qs.set('suggested_target', suggestedTarget);
      res = await fetch(`/api/media/memories/disjoint-detail?${qs.toString()}`);
    }
    const data: DisjointDetailResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (summaryEl) {
        summaryEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    const assets = data.assets || [];
    resolveDisjointAssets = assets;
    const histMinVal = data.historical_min ?? 0.5315;
    assets.forEach(a => {
      if ((isHistorical ? !a.is_duplicate_copy : a.qualified && !a.is_duplicate_copy)) {
        resolveDisjointSelectedIds.add(a.asset_id);
      }
      const sizeBytes = a.file_size_bytes || 0;
      candidateAssetMeta.set(a.asset_id, {
        asset_id: a.asset_id,
        filename: a.original_filename,
        original_filename: a.original_filename,
        camera_model: a.camera_model || 'Library',
        primary_owner: a.primary_owner || '',
        month: a.month || (a.date_created_utc || '').slice(0, 7),
        date_created_utc: a.date_created_utc || '',
        capture_timestamp: a.date_created_utc || '',
        file_size_bytes: sizeBytes,
        bytes: sizeBytes,
        file_size_mb: sizeBytes / (1024 * 1024),
        score_normalized: a.score_normalized,
        score_quartile: a.qualified ? `Top (>${histMinVal.toFixed(4)})` : 'Below Threshold',
        assigned_moment: momentName,
        asset_tags: a.asset_tags,
        media_type: a.media_type,
        duration_sec: a.duration || 0,
        width: a.width || 0,
        height: a.height || 0,
        fps: 0,
        is_duplicate_copy: Boolean(a.is_duplicate_copy)
      });
    });
    const distinctDaysInDetail = new Set(
      assets.map(a => (a.date_created_utc || '').slice(0, 10)).filter(Boolean)
    );
    if (data.has_subevents || isMomentKnownUmbrella(momentName) || (suggestedTarget && isMomentKnownUmbrella(suggestedTarget))) {
      resolveDisjointStep3HasSubevents = true;
      resolveDisjointExistingAlreadyConsolidated = true;
      if (resolveDisjointIsCurateM200) {
        resolveDisjointIsCurateM200 = false;
        resolveDisjointOpenedFromCuration = false;
      }
    } else if (Boolean(srcGrouping?.in_organizer_library) && distinctDaysInDetail.size > 1) {
      resolveDisjointExistingAlreadyConsolidated = true;
    }
    refreshResolveDisjointStep3SubeventsUI();

    const hasSavedTagsInDb = Boolean(
      (data.saved_tags && data.saved_tags.length > 0) || data.last_tag_session || srcGrouping?.is_tagged
    );
    const forcedToTaggingFirst = resolveDisjointIsCurateM200 && !hasSavedTagsInDb;
    if (forcedToTaggingFirst) {
      resolveDisjointIsCurateM200 = false;
      resolveDisjointOpenedFromCuration = false;
      resolveDisjointRetagExpanded = false;
      if (parentSel) {
        parentSel.value = 'Moments';
        parentSel.disabled = false;
      }
    }

    const nonDups = assets.filter(a => !a.is_duplicate_copy);
    const uniquePoolCount = nonDups.length > 0 ? nonDups.length : assets.length;
    const dupsCount = Math.max(0, assets.length - uniquePoolCount);

    if (resolveDisjointIsCurateM200 && assets.length > 0) {
      const { expected } = deps.computeExpectedCuratedStats(uniquePoolCount);
      const existingOrgCurated = assets.filter(a => a.in_organizer_curated);
      resolveDisjointSelectedIds.clear();
      if (existingOrgCurated.length === expected && expected > 0) {
        // Preserve already-curated Media Organizer keeper(s) when re-opening a curated Moment
        existingOrgCurated.forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
      } else {
        // Default keeper selection to the top round(ln(N)) highest-scoring non-duplicate assets
        const ranked = [...(nonDups.length ? nonDups : assets)].sort(
          (a, b) => b.score_normalized - a.score_normalized
        );
        ranked.slice(0, expected).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
      }
    } else {
      // In Moment Tagging mode (Step 1), include ALL non-duplicate event assets in the Moment!
      resolveDisjointSelectedIds.clear();
      (nonDups.length ? nonDups : assets).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
    }

    const qualCount = assets.filter(a => a.qualified).length;
    const belowCount = assets.length - qualCount;
    const histMin = data.historical_min ?? 0.5315;
    const { expected: initExp, lnRaw: initLn } = deps.computeExpectedCuratedStats(uniquePoolCount);
    if (badgeEl) {
      badgeEl.textContent = resolveDisjointIsCurateM200
        ? `${qualCount} qual · ${uniquePoolCount} unique${dupsCount > 0 ? ` (${dupsCount} dups)` : ''} · 🎯 exp ${initExp} (ln=${initLn.toFixed(2)})`
        : `${assets.length} event asset(s) · ${qualCount} qual`;
    }
    if (summaryEl) {
      if (forcedToTaggingFirst) {
        summaryEl.innerHTML = `
          <span class="text-amber">
            🔒 <strong>Complete Moment Tagging First:</strong> <code>${escapeHtml(momentName)}</code> does not have saved Moment tags yet.
            Complete <strong>Step 1 (Tagging &amp; Moment Creation)</strong> and optional <strong>Step 2 (Same-Event Merge)</strong> below to unlock Manual Curation.
          </span>
        `;
      } else if (resolveDisjointIsCurateM200) {
        summaryEl.innerHTML = `
          <span>
            <strong>Manual Curation:</strong> Select <strong>${initExp}</strong> keeper${initExp === 1 ? '' : 's'} (<code>round(ln(${uniquePoolCount})) = ${initExp}</code>${dupsCount > 0 ? ` · ${dupsCount} duplicate copies auto-excluded` : ''}) from <strong>${escapeHtml(momentName)}</strong>.
            Tagging is locked by default — expand <em>Retag / Modify Tags</em> below only if you want to retag and reset this Moment back to <code>Moments</code> (<code>M100</code>).
          </span>
        `;
      } else {
        summaryEl.innerHTML = isUnassigned
          ? `
            <span>
              <strong>Step 1:</strong> Tag unassigned group <strong>${escapeHtml(momentName)}</strong> (${assets.length} asset(s), ${qualCount} &gt; ${histMin.toFixed(4)}) to create its Moment in <code>Moments</code>.
              <strong>Step 2:</strong> Optionally merge other Moments or timeframe device photos from the same event. (Manual Curation unlocks once tagging is complete.)
            </span>
          `
          : `
            <span>
              <strong>Step 1:</strong> Tag <strong>${escapeHtml(momentName)}</strong> (${assets.length} asset(s)${belowCount > 0 ? `, including ${belowCount} lower-rated` : ''}) and compose its canonical Moment name in <code>Moments</code>.
              <strong>Step 2:</strong> Optionally merge nearby Moments or timeframe device photos belonging to the same event.
            </span>
          `;
      }
    }

    sourceTagState.tagDbCounts = data.tag_db_counts || {};
    sourceTagState.tagCatalogByCategory = data.tag_catalog_by_category || {};
    sourceTagState.lastSession = data.last_tag_session ?? null;
    if (data.name_suggestion?.family_member_pool?.length) {
      sourceTagState.familyPool = data.name_suggestion.family_member_pool;
    }
    sourceTagState.tags = buildTagListFromSuggestion(data.saved_tags, data.name_suggestion);
    renderTaggingEngineCard(sourceTagState);

    const albumsPresent = data.albums_present || [];
    if (albumsBarEl) {
      if (albumsPresent.length) {
        albumsBarEl.style.display = 'flex';
        albumsBarEl.innerHTML = `
          <div>
            <span class="font-mono text-muted" style="font-size: 0.68rem; display: block;">Apple Photos Albums Containing This Moment</span>
            <span class="font-mono" style="font-size: 0.72rem;">${albumsPresent
            .map(al => `${escapeHtml(al.parent)} (${al.asset_count})`)
            .join(' · ')}</span>
          </div>
        `;
      } else {
        albumsBarEl.style.display = 'none';
      }
    }

    existingTargetAlbumsMap.clear();
    existingAlbumsList = data.existing_albums || [];
    existingAlbumsList.forEach(al => {
      const k = `${(al.parent_folder_name || 'Moments').trim().toLowerCase()}::${(al.album_name || '').trim().toLowerCase()}`;
      existingTargetAlbumsMap.set(k, al.asset_count ?? 0);
    });

    if (resolveDisjointIsCurateM200) {
      // In Manual Curation mode, keep target locked to the already-tagged Moment name by default
      applyTargetMomentName(momentName, false);
    } else {
      const fallbackName = isUnassigned && /uncategorized/i.test(momentName) ? '' : momentName;
      const defaultNewName = composeMomentNameFromTags(sourceTagState.tags, fallbackName);
      const hasCustomTypedTarget = Boolean(
        isUnassigned && suggestedTarget && !/uncategorized/i.test(suggestedTarget) && !(data.saved_tags?.length)
      );
      const effectiveDefault = hasCustomTypedTarget
        ? suggestedTarget
        : (defaultNewName || data.suggested_target || suggestedTarget || '');
      if (effectiveDefault) {
        applyTargetMomentName(effectiveDefault, false);
      }
    }

    nearbyMomentCandidatesList = data.nearby_candidates || [];
    renderCandidateMomentChips(nearbyMomentCandidatesList);
    renderResolveDisjointCombineTray();
    renderPropagateTagsPreview();
    syncResolveDisjointWorkflowStepUI();
    updateResolveDisjointTargetPreview();
    renderResolveDisjointAssets();

    disjointTimeframeData = null;
    disjointTimeframeActiveDeviceKey = null;
    disjointTimeframeCheckedIds.clear();
    void fetchDisjointTimeframeDevices();
  } catch (err: any) {
    if (summaryEl) {
      summaryEl.innerHTML = `<span class="text-red">❌ Error loading disjoint details: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  }
}

type ResolveDisjointAction = 'merge_new' | 'merge_legacy' | 'skip_publishing' | 'ignore' | 'curate';
let pendingResolveConfirmAction: ResolveDisjointAction | null = null;

function addPreviewedCandidateToCombined(): boolean {
  if (!previewedCandidateMomentName) return false;
  const chosenIds = new Set(
    previewedCandidateSelectedIds.size > 0
      ? Array.from(previewedCandidateSelectedIds)
      : previewedCandidateAssets.map(a => a.asset_id)
  );
  const clonedTags = candidateTagState.tags.map(t => ({ ...t }));
  candidateTagsCache.set(previewedCandidateMomentName, {
    tags: clonedTags,
    lastSession: candidateTagState.lastSession
  });
  combinedExtraMoments.set(previewedCandidateMomentName, {
    momentName: previewedCandidateMomentName,
    assetIds: chosenIds,
    totalAssets: previewedCandidateAssets.length || chosenIds.size,
    tags: clonedTags,
    allAssets: previewedCandidateAssets.map(a => ({
      asset_id: a.asset_id,
      score_normalized: a.score_normalized,
      original_filename: a.original_filename,
      is_duplicate_copy: a.is_duplicate_copy
    }))
  });
  renderResolveDisjointCombineTray();
  renderCandidateMomentChips(displayedCandidateMomentsList);
  renderPropagateTagsPreview();
  updateSingleAssetWarningVisibility();
  updateResolveDisjointTargetPreview();
  return true;
}

function closeResolveActionConfirmDialog(): void {
  pendingResolveConfirmAction = null;
  document.getElementById('modal-resolve-action-confirm')?.classList.remove('open');
}

function openResolveActionConfirmDialog(action: ResolveDisjointAction, skipAutoInclude = false): void {
  if (!resolveDisjointMomentName || isSubmittingResolveDisjoint) return;

  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  const delSrcCb = document.getElementById('resolve-disjoint-delete-source') as HTMLInputElement | null;
  const savePerSource = (document.getElementById('resolve-disjoint-save-per-source-tags') as HTMLInputElement | null)?.checked ?? true;
  const shareDisjoint = (document.getElementById('resolve-disjoint-share-disjoint-tags') as HTMLInputElement | null)?.checked ?? false;
  const statusEl = document.getElementById('resolve-disjoint-status');

  const isMerge = action === 'merge_new' || action === 'merge_legacy';
  const isCurate = action === 'curate';
  const targetMoment = (targetInp?.value || '').trim();
  const resolvedParent = parentSel?.value || 'Moments';
  const assetIds = Array.from(resolveDisjointSelectedIds);
  const delSrc = Boolean(delSrcCb?.checked ?? true);

  let autoIncludedName = '';
  const previewPanelEl = document.getElementById('resolve-disjoint-candidate-preview-panel');
  if (
    !skipAutoInclude &&
    (isMerge || isCurate) &&
    previewPanelEl &&
    previewPanelEl.style.display !== 'none' &&
    previewedCandidateMomentName &&
    previewedCandidateMomentName.toLowerCase() !== resolveDisjointMomentName.toLowerCase() &&
    !combinedExtraMoments.has(previewedCandidateMomentName)
  ) {
    if (addPreviewedCandidateToCombined()) {
      autoIncludedName = previewedCandidateMomentName;
    }
  }

  if ((isMerge || isCurate) && !targetMoment) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">❌ Enter or compose a Target Moment Album Name first.</span>';
    }
    return;
  }
  if (isCurate && !assetIds.length) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">❌ Select at least 1 keeper asset to approve into Curated (or use Ignore / Skip Publishing).</span>';
    }
    return;
  }
  if ((action === 'skip_publishing' || action === 'ignore') && !assetIds.length) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">❌ Select at least 1 asset first.</span>';
    }
    return;
  }

  const modal = document.getElementById('modal-resolve-action-confirm');
  const titleEl = document.getElementById('resolve-confirm-title');
  const subEl = document.getElementById('resolve-confirm-subtitle');
  const stepsEl = document.getElementById('resolve-confirm-steps-list');
  const noteEl = document.getElementById('resolve-confirm-note');
  const proceedBtn = document.getElementById('btn-resolve-confirm-proceed') as HTMLButtonElement | null;
  if (!modal || !titleEl || !subEl || !stepsEl || !noteEl || !proceedBtn) {
    void submitResolveDisjoint(action);
    return;
  }

  const stepsHtml: string[] = [];
  if (isCurate) {
    const extraEntries = Array.from(combinedExtraMoments.values());
    const extraAssetCount = extraEntries.reduce((acc, e) => acc + e.assetIds.size, 0);
    const totalKeeperCount = assetIds.length + extraAssetCount;
    const hrConf = computeHighratedUnselectedPreview();
    const handleUnsel = (document.getElementById('curate-m200-handle-unselected') as HTMLInputElement | null)?.checked ?? true;
    const unselMode = (document.getElementById('curate-m200-unselected-action') as HTMLSelectElement | null)?.value || 'ignore';
    const delTbc = (document.getElementById('curate-m200-delete-tbc') as HTMLInputElement | null)?.checked ?? true;
    const exportLacie = (document.getElementById('curate-m200-export-lacie') as HTMLInputElement | null)?.checked ?? true;

    const poolTotalConf = getCombinedPoolTotalCount();
    const { expected: expCurConf, lnRaw: expLnConf } = deps.computeExpectedCuratedStats(poolTotalConf);
    titleEl.textContent = '🎨 Confirm Manual Curation & Tagging Plan';
    subEl.innerHTML = `Curate <code>${escapeHtml(resolveDisjointMomentName)}</code> ➜ <code>Media Organizer.photoslibrary / Curated / ${escapeHtml(targetMoment)}</code> <span class="badge badge-xs badge-purple font-mono">Selected ${totalKeeperCount} · 🎯 Expected ${expCurConf} (ln ${poolTotalConf} = ${expLnConf.toFixed(2)})</span>`;

    const srcParts = [
      `<code>${escapeHtml(resolveDisjointMomentName)}</code> (${assetIds.length})`,
      ...extraEntries.map(e => `<code>${escapeHtml(e.momentName)}</code> (${e.assetIds.size})`)
    ];
    stepsHtml.push(
      `<strong>Import &amp; approve ${totalKeeperCount} keeper asset(s) into Curated (🎯 expected ln(${poolTotalConf}) = ${expCurConf}):</strong> Copy selected keepers from ${srcParts.join(' + ')} into <code>Media Organizer.photoslibrary / Curated / ${escapeHtml(
        targetMoment
      )}</code> (<code>All-Media</code> remains 100% read-only).`
    );
    if (hrConf.highratedAssets.length > 0) {
      stepsHtml.push(
        `<strong>Copy ${hrConf.highratedAssets.length} higher-scored unselected asset(s) to Highrated assets:</strong> Copy unselected event asset(s) scoring above highest curated keeper (<code>${hrConf.maxKeeperScore.toFixed(4)}</code>) into <code>Media Organizer.photoslibrary / Highrated assets / ${escapeHtml(
          targetMoment
        )}</code>.`
      );
    }
    if (hrConf.otherUnselectedCount > 0) {
      stepsHtml.push(
        handleUnsel && unselMode === 'skip_publishing'
          ? `<strong>Mark ${hrConf.otherUnselectedCount} remaining unselected asset(s) as SkipPublishing in DB:</strong> Record unselected items under <code>Moments / SkipPublishing</code> without modifying <code>All-Media</code>.`
          : `<strong>Keep ${hrConf.otherUnselectedCount} remaining unselected asset(s) tagged in Event:</strong> Unselected items stay in <code>All-Media</code> archive under <code>${escapeHtml(targetMoment)}</code> (never moved to <code>Ignore</code>).`
      );
    }
    if (delTbc) {
      stepsHtml.push(
        `<strong>Clean up superseded staging album (if any):</strong> Remove any prior <code>Moments / ToBeCurated</code> album inside <code>Media Organizer.photoslibrary</code>.`
      );
    }
    if (sourceTagState.tags.length > 0 || extraEntries.some(e => e.tags.length > 0)) {
      stepsHtml.push(
        `<strong>Persist DB tags:</strong> Save Moment and asset tags onto <code>${escapeHtml(targetMoment)}</code> and its curated keepers.`
      );
    }
    if (exportLacie) {
      stepsHtml.push(
        `<strong>Export to LaCie &amp; Unlock Publishing (Step 2B):</strong> Export curated originals into <code>/Volumes/LaCie/Media Organizer/Curated/${escapeHtml(
          targetMoment
        )}</code>, sync <code>Publishing Recommendation</code>, and promote stage to <code>M400</code> so <strong>🚀 Publish</strong> unlocks immediately.`
      );
    }
    noteEl.innerHTML = '✅ Once curated, this Moment immediately surfaces the 🚀 Publish workflow (matching Step 2B Curated Moments Pending Publishing).';
    proceedBtn.className = 'btn btn-purple';
    proceedBtn.textContent = exportLacie ? '🎨 Confirm Curate & Unlock Publishing' : '🎨 Confirm Approve into Curated';
  } else if (isMerge) {
    const existingInfo = getExistingTargetAlbumInfo(resolvedParent, targetMoment);
    const fullTargetPath = `Media Organizer.photoslibrary / ${resolvedParent} / ${targetMoment}`;
    const extraEntries = Array.from(combinedExtraMoments.values());
    const totalAssetSel = assetIds.length + extraEntries.reduce((acc, e) => acc + e.assetIds.size, 0);

    const realExtraMoments = extraEntries.filter(e => !e.isTimeframeDeviceSelection);
    const allSourceNamesLc = new Set(
      [
        ...(resolveDisjointIsUnassignedCluster ? [] : [resolveDisjointMomentName]),
        ...realExtraMoments.map(e => e.momentName)
      ].map(s => s.trim().toLowerCase())
    );
    const priorAlbumsToRemove = existingAlbumsList.filter(al => {
      const nmLc = (al.album_name || '').trim().toLowerCase();
      const parLc = (al.parent_folder_name || 'Moments').trim().toLowerCase();
      if (!allSourceNamesLc.has(nmLc)) return false;
      return !(nmLc === targetMoment.toLowerCase() && parLc === resolvedParent.toLowerCase());
    });
    const isRetagPipelineReset = Boolean(
      (resolveDisjointOpenedFromCuration && resolveDisjointRetagExpanded) ||
      priorAlbumsToRemove.some(al =>
        ['curated', 'tobecurated', 'highrated assets'].includes((al.parent_folder_name || '').trim().toLowerCase())
      ) ||
      deps.getAllGroupingsData()?.groupings.some(
        g =>
          allSourceNamesLc.has(g.name.toLowerCase()) &&
          (g.curated_count > 0 || g.moment_status === 'M300' || g.moment_status === 'M400' || g.moment_status === 'M450')
      )
    );
    titleEl.textContent = isRetagPipelineReset
      ? '🔄 Confirm Retag & Pipeline Reset (Back to M100 Moments)'
      : existingInfo.exists
        ? '🏷️ Confirm Moment Tagging & Sync Plan'
        : '🏷️ Confirm Moment Tagging & Creation Plan';
    subEl.innerHTML = `Target: <code>${escapeHtml(fullTargetPath)}</code>`;

    stepsHtml.push(
      existingInfo.exists
        ? `<strong>Destination folder (already exists):</strong> Open existing album <code>${escapeHtml(fullTargetPath)}</code> (${existingInfo.assetCount} asset(s) currently tracked).`
        : `<strong>Destination folder (create new):</strong> Create new Apple Photos album <code>${escapeHtml(fullTargetPath)}</code>.`
    );

    const sourceListParts = [
      `<code>${escapeHtml(resolveDisjointMomentName)}</code> (${assetIds.length} asset(s))`,
      ...extraEntries.map(e => `<code>${escapeHtml(e.momentName)}</code> (${e.assetIds.size} asset(s))`)
    ];
    const skippedDups: string[] = [];
    resolveDisjointAssets.forEach(a => {
      if (!resolveDisjointSelectedIds.has(a.asset_id) && a.is_duplicate_copy) {
        skippedDups.push(a.original_filename || a.asset_id);
      }
    });
    if (previewedCandidateMomentName && extraEntries.some(e => e.momentName === previewedCandidateMomentName)) {
      previewedCandidateAssets.forEach(a => {
        if (!previewedCandidateSelectedIds.has(a.asset_id) && a.is_duplicate_copy) {
          skippedDups.push(a.original_filename || a.asset_id);
        }
      });
    }
    const skipNote = skippedDups.length
      ? ` <span style="color: #fde68a;">(Skipping ${skippedDups.length} duplicate copy/copies: ${skippedDups.map(fn => `<code>${escapeHtml(fn)}</code>`).join(', ')})</span>`
      : '';
    stepsHtml.push(
      `<strong>Copy only missing non-duplicate assets (${totalAssetSel} selected):</strong> Inspect items from ${sourceListParts.join(' + ')} and add only unique assets not already in destination.${skipNote}`
    );

    const deletableSources = [
      ...(resolveDisjointIsUnassignedCluster ? [] : [resolveDisjointMomentName]),
      ...realExtraMoments.map(e => e.momentName)
    ].filter(s => s.toLowerCase() !== targetMoment.toLowerCase());

    const organizerSourcesToClean = deletableSources.filter(s =>
      Boolean(deps.getAllGroupingsData()?.groupings.find(g => g.name.toLowerCase() === s.toLowerCase())?.in_organizer_library)
    );

    if (delSrc && organizerSourcesToClean.length) {
      stepsHtml.push(
        `<strong>Clean up superseded Media Organizer album(s):</strong> Remove obsolete <code>Media Organizer.photoslibrary</code> album(s) ${organizerSourcesToClean.map(s => `<code>${escapeHtml(s)}</code>`).join(', ')} after copying keeper assets (<code>All-Media</code> remains 100% read-only).`
      );
    } else if (resolveDisjointIsUnassignedCluster) {
      stepsHtml.push(
        `<strong>Omit migrated Unassigned Cluster:</strong> Selected assets will be imported into <code>Media Organizer.photoslibrary / ${escapeHtml(resolvedParent)} / ${escapeHtml(targetMoment)}</code> and omitted from unassigned staging.`
      );
    } else {
      stepsHtml.push(
        `<strong>Preserve All-Media read-only &amp; omit migrated source item:</strong> <code>All-Media.photoslibrary</code> is never modified or deleted from UI. Once migrated into <code>Media Organizer.photoslibrary</code>, source items are automatically omitted as separate line items (and optionally linked to <code>All-Media</code> if you ever wish to delete them manually in Photos).`
      );
    }

    const parentLcForStage = resolvedParent.trim().toLowerCase();
    const newFolderResetStage =
      parentLcForStage === 'tobecurated'
        ? 'M200'
        : parentLcForStage === 'curated'
          ? 'M300'
          : 'M100';
    stepsHtml.push(
      isRetagPipelineReset
        ? `<strong>⚠️ Pipeline Reset to <code>M100</code> (Uncurated in Moments):</strong> Clear any prior <code>Curated</code> / <code>Highrated assets</code> albums &amp; LaCie exports for <code>${escapeHtml(resolveDisjointMomentName)}</code> / <code>${escapeHtml(targetMoment)}</code> inside <code>Media Organizer</code> and reset <code>curated_moments</code> to <code>M100</code> so you can curate fresh after retagging.`
        : `<strong>Initialize Moment Stage (<code>${newFolderResetStage}</code>):</strong> Set <code>${escapeHtml(targetMoment)}</code> in <code>curated_moments</code> to <code>${newFolderResetStage}</code> (Uncurated in <code>Moments</code>), unlocking Manual Curation next.`
    );
    if (isStep3SubeventsUnlocked() && resolveDisjointStep3HasSubevents) {
      stepsHtml.push(
        `<strong>🌿 Step 3 — Mark as Containing Subevents (Umbrella Event):</strong> Mark <code>${escapeHtml(targetMoment)}</code> as containing Subevents so this Major Event will <strong>not</strong> advance to Curation or Publishing directly, and unlock <strong>🌿 Split Subevents</strong> on the main screen.`
      );
    }

    if (action === 'merge_new' && (savePerSource || shareDisjoint)) {
      const tagSummary = formatUnifiedMetadataSummary(sourceTagState.tags);
      stepsHtml.push(
        `<strong>Update DB &amp; active JSON tag metadata (assets):</strong> Reassign kept assets' <code>MomentsAlbumName</code> to <code>${escapeHtml(targetMoment)}</code>, sync <code>media_organizer_album_assets</code>, and record active tags/flags ${shareDisjoint ? '(copied across combined assets)' : '(saved per source Moment)'} <code>${escapeHtml(tagSummary)}</code>.`
      );
    } else {
      stepsHtml.push(
        `<strong>Update local DB:</strong> Reassign kept assets' <code>MomentsAlbumName</code> to <code>${escapeHtml(targetMoment)}</code> and sync <code>media_organizer_album_assets</code>.`
      );
    }

    const unionMap = new Map<string, MomentTagItem>();
    const pushUnion = (list: MomentTagItem[]) => {
      list.forEach(t => {
        const k = t.tag_value.trim().toLowerCase();
        if (k && !unionMap.has(k)) unionMap.set(k, t);
      });
    };
    if (action === 'merge_new' && (savePerSource || shareDisjoint)) {
      pushUnion(sourceTagState.tags);
      if (savePerSource) {
        extraEntries.forEach(e => pushUnion(e.tags));
      }
    } else {
      pushUnion(
        sourceTagState.tags.filter(
          t => (t.tagged_asset_count ?? 0) > 0 || Boolean(sourceTagState.tagDbCounts[t.tag_value.toLowerCase()]?.assets)
        )
      );
      extraEntries.forEach(e =>
        pushUnion(
          e.tags.filter(
            t => (t.tagged_asset_count ?? 0) > 0 || Boolean(sourceTagState.tagDbCounts[t.tag_value.toLowerCase()]?.assets)
          )
        )
      );
    }
    const unionTags = Array.from(unionMap.values());
    const unionSummary = unionTags.length ? formatUnifiedMetadataSummary(unionTags) : '';
    stepsHtml.push(
      unionTags.length
        ? `<strong>Tag Moment folder itself (New Tagging Paradigm):</strong> Save union of all asset tags onto <code>${escapeHtml(fullTargetPath)}</code> in <code>moments</code> &amp; <code>media_organizer_albums</code> (<code>tagging_paradigm = new_paradigm_v1</code>) as secondary confirmation: <code>${escapeHtml(unionSummary)}</code>.`
        : `<strong>Tag Moment folder itself (New Tagging Paradigm):</strong> Aggregate any DB asset tags onto <code>${escapeHtml(fullTargetPath)}</code> in <code>moments</code> &amp; <code>media_organizer_albums</code> once tags are present.`
    );

    if (autoIncludedName) {
      const incCnt = combinedExtraMoments.get(autoIncludedName)?.assetIds.size ?? 0;
      noteEl.innerHTML = `
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; flex-wrap: wrap; width: 100%;">
          <span>✅ Auto-included previewed Moment <code>${escapeHtml(autoIncludedName)}</code> (${incCnt} non-duplicate asset(s)) into this merge.</span>
          <button type="button" class="btn btn-xs btn-outline" id="btn-confirm-exclude-previewed">✕ Exclude "${escapeHtml(autoIncludedName)}"</button>
        </div>
      `;
    } else {
      noteEl.innerHTML = '✅ Already-present assets in destination and skipped duplicate copies will not be re-added.';
    }
    proceedBtn.className = 'btn btn-purple';
    proceedBtn.textContent = isRetagPipelineReset
      ? '🔄 Confirm Retag & Reset Pipeline'
      : existingInfo.exists
        ? '🏷️ Confirm Tagging & Sync Moments'
        : '🏷️ Confirm Create & Tag Moment';
  } else if (action === 'skip_publishing') {
    titleEl.textContent = '⏭️ Confirm SkipPublishing Action';
    subEl.innerHTML = `Source Moment: <code>${escapeHtml(resolveDisjointMomentName)}</code>`;
    stepsHtml.push(
      `<strong>Mark SkipPublishing in DB:</strong> Record ${assetIds.length} selected asset(s) under <code>Moments / SkipPublishing</code> in <code>media_organizer.db</code> without modifying <code>All-Media.photoslibrary</code>.`
    );
    stepsHtml.push('<strong>Sync DB &amp; folders:</strong> Exclude these assets from Publishing Recommendations and remove any local recommendation export folder if present.');
    noteEl.innerHTML = 'ℹ️ All-Media.photoslibrary remains untouched (read-only); assets are excluded from Publishing Recommendations.';
    proceedBtn.className = 'btn btn-purple';
    proceedBtn.textContent = '⏭️ Confirm SkipPublishing';
  } else {
    titleEl.textContent = '🗑️ Confirm Ignore Selected Action';
    subEl.innerHTML = `Source Moment: <code>${escapeHtml(resolveDisjointMomentName)}</code>`;
    stepsHtml.push(
      `<strong>Ignore assets in DB:</strong> Mark ${assetIds.length} selected asset(s) as <code>Ignore</code> in <code>media_organizer.db</code> (<code>All-Media.photoslibrary</code> remains 100% read-only).`
    );
    noteEl.innerHTML = '⚠️ Selected assets will be marked ignored and omitted from the Media Organizer queue (All-Media is never modified).';
    proceedBtn.className = 'btn btn-purple';
    proceedBtn.textContent = '🗑️ Confirm Ignore Selected';
  }

  stepsEl.innerHTML = stepsHtml.map(s => `<li>${s}</li>`).join('');
  document.getElementById('btn-confirm-exclude-previewed')?.addEventListener('click', () => {
    if (autoIncludedName) {
      combinedExtraMoments.delete(autoIncludedName);
      renderResolveDisjointCombineTray();
      renderCandidateMomentChips(displayedCandidateMomentsList);
      renderPropagateTagsPreview();
      updateSingleAssetWarningVisibility();
      updateResolveDisjointTargetPreview();
      openResolveActionConfirmDialog(action, true);
    }
  });
  pendingResolveConfirmAction = action;
  modal.classList.add('open');
}

async function submitResolveDisjoint(action: ResolveDisjointAction): Promise<void> {
  if (!resolveDisjointMomentName || isSubmittingResolveDisjoint) return;

  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  const delSrcCb = document.getElementById('resolve-disjoint-delete-source') as HTMLInputElement | null;
  const savePerSource = (document.getElementById('resolve-disjoint-save-per-source-tags') as HTMLInputElement | null)?.checked ?? true;
  const shareDisjoint = (document.getElementById('resolve-disjoint-share-disjoint-tags') as HTMLInputElement | null)?.checked ?? false;
  const statusEl = document.getElementById('resolve-disjoint-status');
  const btnSubmit = document.getElementById('btn-submit-resolve-disjoint') as HTMLButtonElement | null;
  const btnLegacy = document.getElementById('btn-resolve-disjoint-legacy-merge') as HTMLButtonElement | null;
  const btnSkip = document.getElementById('btn-resolve-disjoint-skip') as HTMLButtonElement | null;
  const btnIgnore = document.getElementById('btn-resolve-disjoint-ignore') as HTMLButtonElement | null;

  const isMerge = action === 'merge_new' || action === 'merge_legacy';
  const isCurate = action === 'curate';
  const targetMoment = (targetInp?.value || '').trim();
  if ((isMerge || isCurate) && !targetMoment) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">❌ Enter or compose a Target Moment Album Name first.</span>';
    }
    return;
  }

  const resolvedParent = parentSel?.value || 'Moments';
  const assetIds = resolveDisjointAssets
    .filter(a => resolveDisjointSelectedIds.has(a.asset_id))
    .map(a => a.asset_id);
  const hrSubmitPreview = computeHighratedUnselectedPreview();
  const unselectedIds = hrSubmitPreview.allUnselectedIds;
  if ((action === 'skip_publishing' || action === 'ignore' || isCurate) && !assetIds.length) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">❌ Select at least 1 asset first.</span>';
    }
    return;
  }

  const additionalMoments =
    isMerge || isCurate
      ? Array.from(combinedExtraMoments.entries())
        .filter(([, entry]) => !entry.isTimeframeDeviceSelection)
        .map(([k]) => k)
      : [];
  const additionalAssetIds: string[] = [];
  if (isMerge || isCurate) {
    combinedExtraMoments.forEach(entry => {
      entry.assetIds.forEach(aid => additionalAssetIds.push(aid));
    });
  }

  const toCleanTags = (tags: MomentTagItem[]) =>
    tags.map(t => ({ category: t.category, tag_value: t.tag_value, include_in_name: t.include_in_name }));

  const momentTagGroups: Array<{ moment_name: string; asset_ids: string[]; tags: Array<{ category: string; tag_value: string; include_in_name: boolean }> }> = [];
  if ((action === 'merge_new' || isCurate) && savePerSource) {
    const primaryTagTargetIds = isCurate ? resolveDisjointAssets.map(a => a.asset_id) : assetIds;
    if (sourceTagState.tags.length && primaryTagTargetIds.length) {
      momentTagGroups.push({
        moment_name: resolveDisjointMomentName,
        asset_ids: primaryTagTargetIds,
        tags: toCleanTags(sourceTagState.tags)
      });
    }
    combinedExtraMoments.forEach(entry => {
      const extraTargetIds =
        isCurate && entry.allAssets?.length
          ? entry.allAssets.map(a => a.asset_id)
          : Array.from(entry.assetIds);
      if (entry.tags.length && extraTargetIds.length > 0) {
        momentTagGroups.push({
          moment_name: entry.momentName,
          asset_ids: extraTargetIds,
          tags: toCleanTags(entry.tags)
        });
      }
    });
  }

  const applyTags =
    (action === 'merge_new' || isCurate) && (shareDisjoint || isCurate) ? toCleanTags(sourceTagState.tags) : [];

  isSubmittingResolveDisjoint = true;
  if (btnSubmit) btnSubmit.disabled = true;
  if (btnLegacy) btnLegacy.disabled = true;
  if (btnSkip) btnSkip.disabled = true;
  if (btnIgnore) btnIgnore.disabled = true;

  const actionLabel = isCurate
    ? `Curating "${resolveDisjointMomentName}" -> Curated/${targetMoment}...`
    : action === 'merge_new'
      ? `Consolidating ${1 + additionalMoments.length} Moment(s) & tagging into "${resolvedParent}/${targetMoment}"...`
      : action === 'merge_legacy'
        ? `Merging into existing target "${resolvedParent}/${targetMoment}" via AppleScript...`
        : action === 'skip_publishing'
          ? 'Moving selected asset(s) to Moments/SkipPublishing...'
          : 'Excluding selected asset(s) via ignore pipeline...';

  deps.beginApplePhotosSyncLock(`🍎 Updating Apple Photos (${resolveDisjointMomentName}) — UI paused until sync…`);
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>${escapeHtml(actionLabel)}</span>`;
  }

  let succeeded = false;
  try {
    let res: Response;
    const handleUnsel = (document.getElementById('curate-m200-handle-unselected') as HTMLInputElement | null)?.checked ?? false;
    const unselAction = handleUnsel
      ? ((document.getElementById('curate-m200-unselected-action') as HTMLSelectElement | null)?.value || 'none')
      : 'none';
    if (isCurate) {
      const delTbc = (document.getElementById('curate-m200-delete-tbc') as HTMLInputElement | null)?.checked ?? true;
      const exportLacie = (document.getElementById('curate-m200-export-lacie') as HTMLInputElement | null)?.checked ?? true;
      res = await fetch('/api/media/memories/curate-moment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_moment: resolveDisjointMomentName,
          target_moment: targetMoment,
          selected_asset_ids: assetIds,
          additional_moments: additionalMoments,
          additional_asset_ids: additionalAssetIds,
          unselected_asset_ids: unselectedIds,
          unselected_action: unselAction,
          delete_tbc_album: delTbc,
          export_to_lacie: exportLacie,
          is_unassigned_cluster: resolveDisjointIsUnassignedCluster,
          event_total_assets: getCombinedPoolTotalCount(),
          apply_tags: applyTags,
          moment_tag_groups: momentTagGroups
        })
      });
    } else {
      res = await fetch('/api/media/memories/resolve-disjoint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_moment: resolveDisjointMomentName,
          action: isMerge ? 'merge' : action,
          target_moment: isMerge ? targetMoment : null,
          target_parent_folder: resolvedParent,
          asset_ids: assetIds,
          additional_moments: additionalMoments,
          additional_asset_ids: additionalAssetIds,
          unselected_asset_ids: isMerge && (resolveDisjointIsCurateM200 || resolvedParent.toLowerCase() === 'curated') ? unselectedIds : [],
          unselected_action: isMerge && resolveDisjointIsCurateM200 ? unselAction : 'none',
          apply_tags: applyTags,
          moment_tag_groups: momentTagGroups,
          delete_source_albums: Boolean(delSrcCb?.checked ?? true),
          is_unassigned_cluster: resolveDisjointIsUnassignedCluster,
          has_subevents: isMerge ? resolveDisjointStep3HasSubevents : undefined
        })
      });
    }
    const rawText = await res.text();
    let data: ResolveDisjointResponse;
    try {
      data = rawText ? JSON.parse(rawText) : { ok: false };
    } catch {
      deps.cancelApplePhotosSyncLock();
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ Server returned HTTP ${res.status}: ${escapeHtml(rawText.slice(0, 180) || 'Invalid JSON response')}</span>`;
      }
      return;
    }
    if (!res.ok || !data.ok) {
      deps.cancelApplePhotosSyncLock();
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    if (
      (isCurate || (isMerge && (resolveDisjointIsCurateM200 || resolvedParent.toLowerCase() === 'curated'))) &&
      ((data as any).export_error || (data as any).unselected_error || (data as any).highrated_error)
    ) {
      const warnParts: string[] = [];
      if ((data as any).highrated_error) warnParts.push(`Highrated assets step: ${(data as any).highrated_error}`);
      if ((data as any).unselected_error) warnParts.push(`Unselected step: ${(data as any).unselected_error}`);
      if ((data as any).export_error) warnParts.push(`LaCie export step: ${(data as any).export_error}`);
      alert(`Apple Photos action saved, with warning:\n${warnParts.join('\n')}`);
    }

    if (resolveDisjointIsUnassignedCluster) {
      deps.onOptimisticClusterRemoval(new Set([...assetIds, ...additionalAssetIds]), resolveDisjointMomentName);
    }
    deps.invalidateAllGroupingsCache(false);
    await Promise.all([
      deps.fetchPlannerOverview(true, 'm'),
      deps.fetchMemoriesFolders(),
      ...(deps.isModeGActive() ? [deps.fetchAllUnifiedGroupings(true)] : [])
    ]);
    deps.refreshMediaMetrics();

    deps.stopPhotosUploadProgressPolling();
    if (statusEl) {
      statusEl.style.display = 'flex';
      const totalCount = (data as any).assets_total || assetIds.length;
      statusEl.innerHTML = `
        <div style="width: 100%; display: flex; flex-direction: column; gap: 0.42rem;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
            <div style="display: flex; align-items: center; gap: 0.45rem;">
              <span class="badge badge-xs badge-green font-mono">✅ Complete</span>
              <strong style="font-size: 0.8rem; color: #a7f3d0;">
                ${isCurate ? `Curated & Approved into Curated/${targetMoment}` : `Consolidated & Tagged into ${resolvedParent}/${targetMoment}`}
              </strong>
            </div>
            <span class="badge badge-xs badge-cyan font-mono">${totalCount.toLocaleString()} asset(s)</span>
          </div>
          <div style="width: 100%; height: 7px; border-radius: 999px; background: rgba(16, 185, 129, 0.2); border: 1px solid rgba(16, 185, 129, 0.4); overflow: hidden;">
            <div style="height: 100%; width: 100%; background: #10b981;"></div>
          </div>
          <div class="font-mono text-muted" style="font-size: 0.69rem; color: #94a3b8;">
            Pipeline reset to M100 · media_organizer.db updated${(data as any).has_subevents ? ' · 🌿 Marked as Containing Subevents' : ''}.
          </div>
        </div>
      `;
    }

    if ((data as any).library_target === 'organizer') {
      deps.cancelApplePhotosSyncLock();
    } else {
      deps.finishApplePhotosActionSyncLock(
        `⏳ Apple Photos updated (${isMerge ? targetMoment : resolveDisjointMomentName}) — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
      );
    }
    succeeded = true;
  } catch (err: any) {
    deps.cancelApplePhotosSyncLock();
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isSubmittingResolveDisjoint = false;
    setResolveDisjointCompletedState(succeeded);
  }
}

// ==========================================================================
// Consolidate Dialog: Devices in Same Timeframe (Naming Clues & Photo Explorer)
// ==========================================================================

async function fetchDisjointTimeframeDevices(): Promise<void> {
  const chipsEl = document.getElementById('resolve-disjoint-device-chips');
  const rangePillEl = document.getElementById('resolve-disjoint-timeframe-range-pill');
  const hintsEl = document.getElementById('resolve-disjoint-timeframe-hints');
  const panelEl = document.getElementById('resolve-disjoint-device-preview-panel');
  if (!chipsEl) return;

  chipsEl.innerHTML =
    '<span class="text-muted font-mono" style="font-size: 0.68rem;">Scanning devices in timeframe...</span>';
  if (rangePillEl) rangePillEl.textContent = '...';
  if (hintsEl) {
    hintsEl.style.display = 'none';
    hintsEl.innerHTML = '';
  }

  const dates = resolveDisjointAssets
    .map(a => (a.date_created_utc || '').trim())
    .filter(Boolean)
    .sort();
  const startDate = dates[0] || '';
  const endDate = dates[dates.length - 1] || startDate;
  const srcIds = resolveDisjointAssets.map(a => a.asset_id).slice(0, 60).join(',');

  const qs = new URLSearchParams({
    anchor_moment: resolveDisjointMomentName,
    start_date: startDate,
    end_date: endDate,
    window_days: String(disjointTimeframeWindowDays),
    source_asset_ids: srcIds
  });

  try {
    const res = await fetch(`/api/media/memories/timeframe-devices?${qs.toString()}`);
    const data: TimeframeDevicesResponse = await res.json();
    if (!res.ok || !data.ok) {
      chipsEl.innerHTML = `<span class="text-muted font-mono" style="font-size: 0.68rem;">${escapeHtml(data.error || 'No timeframe device data')}</span>`;
      if (panelEl) panelEl.style.display = 'none';
      return;
    }

    disjointTimeframeData = data;
    (data.assets || []).forEach(a => {
      const sz = a.file_size_bytes || 0;
      candidateAssetMeta.set(a.asset_id, {
        asset_id: a.asset_id,
        filename: a.original_filename,
        original_filename: a.original_filename,
        camera_model: a.camera_model || 'Unknown Device',
        primary_owner: a.owner_name || '',
        month: (a.date_created_utc || '').slice(0, 7),
        date_created_utc: a.date_created_utc || '',
        capture_timestamp: a.date_created_utc || '',
        file_size_bytes: sz,
        bytes: sz,
        file_size_mb: sz / (1024 * 1024),
        score_normalized: a.score_normalized,
        score_quartile: a.qualified ? 'Qualified' : 'Below Threshold',
        assigned_moment: a.assigned_moment || 'Unassigned',
        asset_tags: a.asset_tags,
        media_type: a.media_type,
        duration_sec: a.duration || 0,
        width: 0,
        height: 0,
        fps: 0
      });
    });

    if (
      disjointTimeframeActiveDeviceKey &&
      disjointTimeframeActiveDeviceKey !== '__all__' &&
      !(data.devices || []).some(d => d.device_key === disjointTimeframeActiveDeviceKey)
    ) {
      disjointTimeframeActiveDeviceKey = null;
    }
    renderDisjointTimeframeDevicesUI();
  } catch (err: any) {
    chipsEl.innerHTML = `<span class="text-red font-mono" style="font-size: 0.68rem;">Error loading timeframe devices: ${escapeHtml(err?.message || 'Unknown')}</span>`;
  }
}

function getVisibleSelectableTimeframeAssets(): TimeframeDeviceAssetItem[] {
  if (!disjointTimeframeData || !disjointTimeframeActiveDeviceKey) return [];
  return (disjointTimeframeData.assets || []).filter(a => {
    if (a.in_source) return false;
    if (disjointTimeframeActiveDeviceKey !== '__all__' && a.device_key !== disjointTimeframeActiveDeviceKey) {
      return false;
    }
    if (disjointTimeframeQualOnly && !a.qualified) {
      return false;
    }
    return true;
  });
}

function toggleSelectAllVisibleTimeframeDeviceAssets(): void {
  const selectable = getVisibleSelectableTimeframeAssets();
  if (!selectable.length) return;
  const allChecked = selectable.every(a => disjointTimeframeCheckedIds.has(a.asset_id));
  if (allChecked) {
    selectable.forEach(a => disjointTimeframeCheckedIds.delete(a.asset_id));
  } else {
    selectable.forEach(a => disjointTimeframeCheckedIds.add(a.asset_id));
  }
  renderDisjointTimeframeDevicesUI();
}

function renderDisjointTimeframeDevicesUI(): void {
  const chipsEl = document.getElementById('resolve-disjoint-device-chips');
  const rangePillEl = document.getElementById('resolve-disjoint-timeframe-range-pill');
  const hintsEl = document.getElementById('resolve-disjoint-timeframe-hints');
  const panelEl = document.getElementById('resolve-disjoint-device-preview-panel');
  const titleEl = document.getElementById('resolve-disjoint-device-preview-title');
  const gridEl = document.getElementById('resolve-disjoint-device-assets-grid');
  const selectAllBtn = document.getElementById('btn-disjoint-device-select-all') as HTMLButtonElement | null;
  const qualToggleBtn = document.getElementById('btn-disjoint-device-qual-toggle') as HTMLButtonElement | null;
  const addCheckedBtn = document.getElementById('btn-disjoint-device-add-checked') as HTMLButtonElement | null;
  if (!chipsEl || !disjointTimeframeData) return;

  if (rangePillEl) {
    rangePillEl.textContent = `📅 ${disjointTimeframeData.window_label} · ${disjointTimeframeData.total_assets} assets`;
  }

  // Naming clues strip (1-click add to Location / Family Member / People / Activity tags or preview nearby Moment)
  if (hintsEl) {
    const nh = disjointTimeframeData.naming_hints;
    const presentTagLc = new Set(sourceTagState.tags.map(t => t.tag_value.toLowerCase()));
    const clueChips: string[] = [];

    (nh.locations || []).forEach(loc => {
      if (presentTagLc.has(loc.toLowerCase())) return;
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="location" data-val="${escapeHtml(loc)}" data-inc="1" title="Add '${escapeHtml(loc)}' to Location tags & folder name" style="border-color: rgba(251, 191, 36, 0.45); color: #fde68a;">+ 📍 ${escapeHtml(loc)}</button>`
      );
    });
    (nh.activities || []).forEach(act => {
      if (presentTagLc.has(act.toLowerCase())) return;
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="activity" data-val="${escapeHtml(act)}" data-inc="1" title="Add '${escapeHtml(act)}' to Activity tags & folder name" style="border-color: rgba(56, 189, 248, 0.45); color: #bae6fd;">+ 🏃 ${escapeHtml(act)}</button>`
      );
    });
    (nh.family_owners || []).forEach(fam => {
      if (presentTagLc.has(fam.toLowerCase())) return;
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="family_member" data-val="${escapeHtml(fam)}" data-inc="0" title="Device active in timeframe — add '${escapeHtml(fam)}' to Family Member tags" style="border-color: rgba(52, 211, 153, 0.45); color: #a7f3d0;">+ 📱 ${escapeHtml(fam)}</button>`
      );
    });
    (nh.people || []).forEach(per => {
      if (presentTagLc.has(per.toLowerCase()) || (nh.family_owners || []).some(f => f.toLowerCase() === per.toLowerCase())) {
        return;
      }
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="people" data-val="${escapeHtml(per)}" data-inc="1" title="Detected face in timeframe — add '${escapeHtml(per)}' to People tags" style="border-color: rgba(167, 139, 250, 0.45); color: #ddd6fe;">+ 👤 ${escapeHtml(per)}</button>`
      );
    });
    (nh.moments || []).slice(0, 4).forEach(m => {
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-preview-moment" data-moment-name="${escapeHtml(m.moment_name)}" title="Preview '${escapeHtml(m.moment_name)}' (${m.count} asset(s) in this timeframe)">📂 ${escapeHtml(m.moment_name)} (${m.count})</button>`
      );
    });

    if (clueChips.length > 0) {
      hintsEl.style.display = 'flex';
      hintsEl.innerHTML = `<span class="font-mono text-muted" style="font-size: 0.64rem;">Clues in timeframe:</span>${clueChips.join('')}`;
      hintsEl.querySelectorAll<HTMLButtonElement>('.btn-tf-add-clue').forEach(btn => {
        btn.addEventListener('click', () => {
          const cat = (btn.dataset.cat || 'location') as MomentTagItem['category'];
          const val = btn.dataset.val || '';
          const inc = btn.dataset.inc === '1';
          if (val) {
            addTagToEngineState(sourceTagState, cat, val, inc);
            renderDisjointTimeframeDevicesUI();
          }
        });
      });
      hintsEl.querySelectorAll<HTMLButtonElement>('.btn-tf-preview-moment').forEach(btn => {
        btn.addEventListener('click', () => {
          const mn = btn.dataset.momentName || '';
          if (mn) void openCandidateMomentPreview(mn);
        });
      });
    } else {
      hintsEl.style.display = 'none';
      hintsEl.innerHTML = '';
    }
  }

  const devices = disjointTimeframeData.devices || [];
  if (!devices.length) {
    chipsEl.innerHTML =
      '<span class="text-muted font-mono" style="font-size: 0.68rem;">No device photos found in this window — widen timeframe to ±3d or ±7d.</span>';
    if (panelEl) panelEl.style.display = 'none';
    return;
  }

  const otherTotal = (disjointTimeframeData.assets || []).filter(a => !a.in_source).length;
  const allChipHtml = `<button type="button" class="disjoint-target-chip${disjointTimeframeActiveDeviceKey === '__all__' ? ' active' : ''}" data-tf-device-key="__all__" title="Inspect all ${disjointTimeframeData.assets.length} photos across ${devices.length} device(s) in this timeframe">🌐 All Devices <span style="opacity:0.75;">(${otherTotal} other / ${disjointTimeframeData.assets.length} total)</span></button>`;
  const devChipsHtml = devices
    .map(d => {
      const isAct = disjointTimeframeActiveDeviceKey === d.device_key;
      const qualNote = d.qualified_count > 0 ? ` · ★${d.qualified_count}` : '';
      const momentsTip = d.moments_seen.length ? `\nMoments: ${d.moments_seen.join(', ')}` : '';
      return `<button type="button" class="disjoint-target-chip${isAct ? ' active' : ''}" data-tf-device-key="${escapeHtml(d.device_key)}" title="${escapeHtml(`${d.label}: ${d.total_count} photo(s) (${d.other_count} outside this Moment)${momentsTip}`)}">📱 ${escapeHtml(d.label)} <span style="opacity:0.75;">(${d.total_count}${qualNote})</span></button>`;
    })
    .join('');

  chipsEl.innerHTML = `${allChipHtml}${devChipsHtml}`;
  chipsEl.querySelectorAll<HTMLButtonElement>('[data-tf-device-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const dk = btn.dataset.tfDeviceKey || '';
      disjointTimeframeActiveDeviceKey = disjointTimeframeActiveDeviceKey === dk ? null : dk;
      renderDisjointTimeframeDevicesUI();
    });
  });

  if (!panelEl || !titleEl || !gridEl) return;
  if (!disjointTimeframeActiveDeviceKey) {
    panelEl.style.display = 'none';
    return;
  }

  panelEl.style.display = 'flex';
  const activeDev = devices.find(d => d.device_key === disjointTimeframeActiveDeviceKey);
  const matchingAssets = (disjointTimeframeData.assets || []).filter(a => {
    if (disjointTimeframeActiveDeviceKey !== '__all__' && a.device_key !== disjointTimeframeActiveDeviceKey) {
      return false;
    }
    if (disjointTimeframeQualOnly && !a.qualified) {
      return false;
    }
    return true;
  });

  const checkedOutsideCnt = (disjointTimeframeData.assets || []).filter(
    a => !a.in_source && disjointTimeframeCheckedIds.has(a.asset_id)
  ).length;
  titleEl.textContent = activeDev
    ? `📱 ${activeDev.label} · ${matchingAssets.length} photo(s) in ${disjointTimeframeData.window_label}`
    : `🌐 All Devices · ${matchingAssets.length} photo(s) in ${disjointTimeframeData.window_label}`;

  const selectableVisible = matchingAssets.filter(a => !a.in_source);
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableVisible.every(a => disjointTimeframeCheckedIds.has(a.asset_id));

  if (selectAllBtn) {
    selectAllBtn.disabled = selectableVisible.length === 0;
    selectAllBtn.classList.toggle('btn-purple', allVisibleSelected);
    selectAllBtn.classList.toggle('btn-outline', !allVisibleSelected);
    selectAllBtn.textContent = allVisibleSelected
      ? `✕ Deselect All (${selectableVisible.length})`
      : `☑️ Select All (${selectableVisible.length})`;
  }

  if (qualToggleBtn) {
    qualToggleBtn.classList.toggle('btn-purple', disjointTimeframeQualOnly);
    qualToggleBtn.classList.toggle('btn-outline', !disjointTimeframeQualOnly);
    qualToggleBtn.textContent = disjointTimeframeQualOnly ? '★ Showing Qualified Only' : '★ Qualified Only';
  }
  if (addCheckedBtn) {
    addCheckedBtn.textContent =
      checkedOutsideCnt > 0
        ? `➕ Include Checked (${checkedOutsideCnt}) in Consolidation`
        : '➕ Include Checked in Consolidation';
    addCheckedBtn.disabled = checkedOutsideCnt === 0;
  }

  if (!matchingAssets.length) {
    gridEl.innerHTML =
      '<div class="text-muted font-mono" style="font-size: 0.69rem; padding: 0.4rem;">No photos match filter on this device.</div>';
    return;
  }

  const previewIds = matchingAssets.map(a => a.asset_id);
  gridEl.innerHTML = matchingAssets
    .map((a: TimeframeDeviceAssetItem) => {
      const checked = disjointTimeframeCheckedIds.has(a.asset_id);
      const dtShort = (a.date_created_utc || '').replace('T', ' ').slice(5, 16);
      const ownerShort = a.owner_name && a.owner_name !== 'Shared/Other' ? `${a.owner_name} · ` : '';
      const momLabel = a.in_source
        ? '<span class="badge badge-xs badge-amber font-mono" style="font-size:0.56rem;">📌 This Moment</span>'
        : a.assigned_moment
          ? `<button type="button" class="badge badge-xs badge-blue font-mono btn-tf-card-moment" data-moment-name="${escapeHtml(a.assigned_moment)}" style="font-size:0.56rem; cursor:pointer;" title="Click to preview Moment '${escapeHtml(a.assigned_moment)}'">📂 ${escapeHtml(a.assigned_moment)}</button>`
          : a.is_excluded
            ? '<span class="badge badge-xs badge-outline font-mono" style="font-size:0.56rem;">Ignored/Skip</span>'
            : '<span class="badge badge-xs badge-purple font-mono" style="font-size:0.56rem;">Unassigned</span>';
      return `
        <div class="tag-db-asset-card" style="${a.in_source ? 'border-color: rgba(245, 158, 11, 0.45);' : ''}" title="${escapeHtml(`${a.original_filename} · ${ownerShort}${a.camera_model} · ${a.date_created_utc}`)}">
          <input type="checkbox" class="disjoint-tf-asset-cb" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} ${a.in_source ? 'disabled title="Already in primary Moment"' : 'style="cursor: pointer; flex-shrink: 0;"'} />
          <img class="tag-db-asset-thumb btn-tf-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
          <div class="btn-tf-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" style="min-width: 0; flex: 1; cursor: pointer;">
            <div class="font-mono" style="font-size: 0.66rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              ${escapeHtml(dtShort || a.original_filename)} · ${a.qualified ? '★' : ''}${a.score_normalized.toFixed(3)}
            </div>
            <div class="font-mono text-muted" style="font-size: 0.6rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              ${escapeHtml(`${ownerShort}${a.camera_model}`)}
            </div>
            <div style="margin-top: 0.12rem; display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">
              ${momLabel}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  gridEl.querySelectorAll<HTMLInputElement>('.disjoint-tf-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      if (cb.checked) disjointTimeframeCheckedIds.add(aid);
      else disjointTimeframeCheckedIds.delete(aid);
      renderDisjointTimeframeDevicesUI();
    });
  });

  gridEl.querySelectorAll<HTMLButtonElement>('.btn-tf-card-moment').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const mn = btn.dataset.momentName || '';
      if (mn) void openCandidateMomentPreview(mn);
    });
  });

  gridEl.querySelectorAll<HTMLElement>('.btn-tf-preview-asset').forEach(el => {
    el.addEventListener('click', () => {
      const aid = el.dataset.assetId || '';
      if (!aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: previewIds,
        groupLabel: titleEl.textContent || 'Timeframe Devices',
        hideMarkRemoved: true,
        selectedIds: disjointTimeframeCheckedIds,
        onSelectionChange: () => renderDisjointTimeframeDevicesUI()
      });
    });
  });
}

function addCheckedTimeframeDeviceAssetsToConsolidation(): void {
  if (!disjointTimeframeData) return;
  const chosenAssets = (disjointTimeframeData.assets || []).filter(
    a => !a.in_source && disjointTimeframeCheckedIds.has(a.asset_id)
  );
  if (!chosenAssets.length) return;

  const keyLabel = `📱 Timeframe (${disjointTimeframeData.window_label.split(' (')[0]})`;
  const existing = combinedExtraMoments.get(keyLabel);
  const nextSet = new Set<string>(existing ? Array.from(existing.assetIds) : []);
  chosenAssets.forEach(a => nextSet.add(a.asset_id));

  combinedExtraMoments.set(keyLabel, {
    momentName: keyLabel,
    assetIds: nextSet,
    totalAssets: nextSet.size,
    tags: [],
    isTimeframeDeviceSelection: true,
    allAssets: (disjointTimeframeData.assets || [])
      .filter(a => nextSet.has(a.asset_id))
      .map(a => ({
        asset_id: a.asset_id,
        score_normalized: a.score_normalized,
        original_filename: a.original_filename
      }))
  });

  refreshExpectedCuratedUI();
  renderResolveDisjointCombineTray();
  renderPropagateTagsPreview();
  updateSingleAssetWarningVisibility();
  updateResolveDisjointTargetPreview();
}

