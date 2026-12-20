import type {
  AllGroupingsResponse,
  CreateMomentResponse,
  DisjointDetailAsset,
  DisjointDetailResponse,
  DisjointNameSuggestion,
  MomentTagItem,
  MomentTagSessionSummary,
  SaveMomentTagsResponse,
  TagCatalogItem,
  TagLookupResponse,
} from '../types/api.ts';
import { compareAssetsByPeopleRank, escapeHtml, upsertCandidateAssetMeta } from '../utils/formatters.ts';
import {
  isSubmittingDisjointAction,
  openResolveActionConfirmDialog,
  setupDisjointActions,
} from './disjointActions.ts';
import {
  computeHighratedUnselectedPreview,
  getCombinedPoolTotalCount,
  refreshExpectedCuratedUI,
  renderPropagateTagsPreview,
  renderResolveDisjointAssets,
  selectAllQualifiedKeepersInDialog,
  selectTopExpectedKeepersInDialog,
  setupDisjointAssetsGrid,
  updateResolveDisjointSelectionSummary,
} from './disjointAssetsGrid.ts';
import {
  type CandidateMomentChipItem,
  addPreviewedCandidateToCombined,
  openCandidateMomentPreview,
  renderCandidateMomentChips,
  renderResolveDisjointCombineTray,
  searchMomentsForConsolidationUI,
  setupDisjointConsolidation,
  updateSingleAssetWarningVisibility,
} from './disjointConsolidation.ts';
import {
  type CombinedExtraMomentEntry,
  flushCheckedTimeframeAssets,
  resetAndFetchDisjointTimeframeDevices,
  setDisjointTimeframeWindowDays,
  setupDisjointTimeframeDevices,
} from './disjointTimeframeDevices.ts';
import {
  type TaggingEngineState,
  addTagToEngineState,
  buildTagListFromSuggestion,
  composeMomentNameFromTags,
  configureTaggingEngine,
  createEmptyTaggingState,
  renderTaggingEngineCard,
  saveMomentTagsForState,
} from './taggingEngine.ts';
export {
  type TaggingEngineState,
  addTagToEngineState,
  buildTagListFromSuggestion,
  composeMomentNameFromTags,
  createEmptyTaggingState,
  renderTaggingEngineCard,
  saveMomentTagsForState,
};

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
  configureTaggingEngine({
    onDefaultTagsChanged: () => renderPropagateTagsPreview(),
    onDefaultUseForName: (composedName: string) => applyTargetMomentName(composedName, false),
    shouldHideInlineSaves: (state) => state === sourceTagState && resolveDisjointOpenedFromCuration && resolveDisjointRetagExpanded,
    onQueryFillMoment: (targetName: string) => {
      if (targetName && targetName.toLowerCase() !== resolveDisjointMomentName.toLowerCase()) {
        applyTargetMomentName(targetName, true);
      }
    },
    shouldIncludeAllMomentAssets: (state) => state === sourceTagState && resolveDisjointIsHistoricalMoment,
    onAfterSave: (state, data) => {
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
      if (state === deps.getPublishTagState()) {
        deps.clearPublishTagsDirty();
      }
      void Promise.all([deps.fetchPlannerOverview(true, 'm'), deps.fetchMemoriesFolders()]);
      deps.refreshMediaMetrics();
    }
  });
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
  setupDisjointAssetsGrid({
    getSourceMomentName: () => resolveDisjointMomentName,
    getSourceAssets: () => resolveDisjointAssets,
    getSelectedIds: () => resolveDisjointSelectedIds,
    getCombinedExtraMoments: () => combinedExtraMoments,
    getSourceTagState: () => sourceTagState,
    getIsCurateM200: () => resolveDisjointIsCurateM200,
    getEnforceLogRule: () => resolveDisjointEnforceLogRule,
    setEnforceLogRule: setResolveDisjointEnforceLogRule,
    getIsCompleted: () => resolveDisjointCompleted,
    getFilterCuratedOnly: () => disjointFilterCuratedOnly,
    getFilterHideDuplicates: () => disjointFilterHideDuplicates,
    computeExpectedCuratedStats: (poolTotal: number) => deps.computeExpectedCuratedStats(poolTotal),
    renderResolveDisjointCombineTray,
    updateResolveDisjointTargetPreview,
  });
  setupDisjointConsolidation({
    getSourceMomentName: () => resolveDisjointMomentName,
    getSelectedIds: () => resolveDisjointSelectedIds,
    getSourceTagState: () => sourceTagState,
    getCandidateTagState: () => candidateTagState,
    getCombinedExtraMoments: () => combinedExtraMoments,
    getCandidateTagsCache: () => candidateTagsCache,
    getPreviewedCandidateMomentName: () => previewedCandidateMomentName,
    setPreviewedCandidateMomentName: (name: string) => {
      previewedCandidateMomentName = name;
    },
    getPreviewedCandidateAssets: () => previewedCandidateAssets,
    setPreviewedCandidateAssets: (assets: DisjointDetailAsset[]) => {
      previewedCandidateAssets = assets;
    },
    getPreviewedCandidateSelectedIds: () => previewedCandidateSelectedIds,
    getNearbyMomentCandidatesList: () => nearbyMomentCandidatesList,
    getDisplayedCandidateMomentsList: () => displayedCandidateMomentsList,
    setDisplayedCandidateMomentsList: (list: CandidateMomentChipItem[]) => {
      displayedCandidateMomentsList = list;
    },
    getExistingTargetAlbumInfo,
    refreshResolveDisjointStep3SubeventsUI,
    updateResolveDisjointTargetPreview,
  });
  setupDisjointTimeframeDevices({
    getSourceMomentName: () => resolveDisjointMomentName,
    getSourceAssets: () => resolveDisjointAssets,
    getSourceTagState: () => sourceTagState,
    getCombinedExtraMoments: () => combinedExtraMoments,
    getIsCurateMode: () => resolveDisjointIsCurateM200 && !resolveDisjointRetagExpanded,
    onAddTimeframeAssetsToPool: chosenAssets => {
      const existingIds = new Set(resolveDisjointAssets.map(a => a.asset_id));
      let added = 0;
      chosenAssets.forEach(a => {
        if (!a.asset_id || existingIds.has(a.asset_id)) return;
        existingIds.add(a.asset_id);
        resolveDisjointAssets.push({
          asset_id: a.asset_id,
          original_filename: a.original_filename,
          score_normalized: a.score_normalized,
          date_created_utc: a.date_created_utc || '',
          month: (a.date_created_utc || '').slice(0, 7),
          media_type: a.media_type || 'photo',
          duration: a.duration || 0,
          width: 0,
          height: 0,
          file_size_bytes: a.file_size_bytes || 0,
          camera_model: a.camera_model || 'Unknown Device',
          primary_owner: a.owner_name || '',
          qualified: Boolean(a.qualified),
          asset_tags: a.asset_tags,
        });
        resolveDisjointSelectedIds.add(a.asset_id);
        added += 1;
      });
      if (added > 0) {
        resolveDisjointAssets.sort((a, b) => b.score_normalized - a.score_normalized);
        syncResolveDisjointWorkflowStepUI();
        renderResolveDisjointAssets();
        updateResolveDisjointSelectionSummary();
        updateResolveDisjointTargetPreview();
      }
    },
    onCandidateMomentPreview: (momentName: string) => openCandidateMomentPreview(momentName),
    onConsolidationUpdated: () => {
      refreshExpectedCuratedUI();
      renderResolveDisjointCombineTray();
      renderPropagateTagsPreview();
      updateSingleAssetWarningVisibility();
      updateResolveDisjointTargetPreview();
    }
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
  document.getElementById('resolve-disjoint-enforce-log-cb')?.addEventListener('change', (e) => {
    const chk = e.target as HTMLInputElement | null;
    setResolveDisjointEnforceLogRule(Boolean(chk?.checked));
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
  setupDisjointActions({
    getSourceMomentName: () => resolveDisjointMomentName,
    getIsUnassignedCluster: () => resolveDisjointIsUnassignedCluster,
    getIsCurateM200: () => resolveDisjointIsCurateM200,
    getEnforceLogRule: () => resolveDisjointEnforceLogRule,
    getOpenedFromCuration: () => resolveDisjointOpenedFromCuration,
    getRetagExpanded: () => resolveDisjointRetagExpanded,
    getStep3HasSubevents: () => resolveDisjointStep3HasSubevents,
    isStep3SubeventsUnlocked,
    getSourceAssets: () => resolveDisjointAssets,
    getSelectedIds: () => resolveDisjointSelectedIds,
    getSourceTagState: () => sourceTagState,
    getCombinedExtraMoments: () => combinedExtraMoments,
    getDisplayedCandidateMomentsList: () => displayedCandidateMomentsList,
    getPreviewedCandidateMomentName: () => previewedCandidateMomentName,
    getPreviewedCandidateAssets: () => previewedCandidateAssets,
    getPreviewedCandidateSelectedIds: () => previewedCandidateSelectedIds,
    getExistingAlbumsList: () => existingAlbumsList,
    getExistingTargetAlbumInfo,
    getCombinedPoolTotalCount,
    computeExpectedCuratedStats: (poolTotal: number) => deps.computeExpectedCuratedStats(poolTotal),
    computeHighratedUnselectedPreview,
    addPreviewedCandidateToCombined,
    flushCheckedTimeframeAssets,
    renderResolveDisjointCombineTray,
    renderCandidateMomentChips,
    renderPropagateTagsPreview,
    updateSingleAssetWarningVisibility,
    updateResolveDisjointTargetPreview,
    setResolveDisjointCompletedState,
    getAllGroupingsData: () => deps.getAllGroupingsData(),
    invalidateAllGroupingsCache: (clearSelected?: boolean) => deps.invalidateAllGroupingsCache(clearSelected),
    fetchAllUnifiedGroupings: (force?: boolean) => deps.fetchAllUnifiedGroupings(force),
    fetchPlannerOverview: (force?: boolean, modeTarget?: 'b' | 'm' | 'all') => deps.fetchPlannerOverview(force, modeTarget),
    fetchMemoriesFolders: () => deps.fetchMemoriesFolders(),
    isModeGActive: () => deps.isModeGActive(),
    refreshMediaMetrics: () => deps.refreshMediaMetrics(),
    beginApplePhotosSyncLock: (msg: string) => deps.beginApplePhotosSyncLock(msg),
    finishApplePhotosActionSyncLock: (awaitingMessage: string) => deps.finishApplePhotosActionSyncLock(awaitingMessage),
    cancelApplePhotosSyncLock: () => deps.cancelApplePhotosSyncLock(),
    onOptimisticClusterRemoval: (removedIds: Set<string>, momentName: string) => deps.onOptimisticClusterRemoval(removedIds, momentName),
    stopPhotosUploadProgressPolling: () => deps.stopPhotosUploadProgressPolling(),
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

let resolveDisjointMomentName = '';
let resolveDisjointIsUnassignedCluster = false;
let resolveDisjointIsHistoricalMoment = false;
let resolveDisjointIsCurateM200 = false;
let resolveDisjointEnforceLogRule = true;
let resolveDisjointExplicitAssetIds: string[] = [];

function setResolveDisjointEnforceLogRule(enabled: boolean): void {
  resolveDisjointEnforceLogRule = Boolean(enabled);
  const cb = document.getElementById('resolve-disjoint-enforce-log-cb') as HTMLInputElement | null;
  if (cb) cb.checked = resolveDisjointEnforceLogRule;
  updateResolveDisjointSelectionSummary();
  updateResolveDisjointTargetPreview();
}
let resolveDisjointAssets: DisjointDetailAsset[] = [];
const resolveDisjointSelectedIds = new Set<string>();
let resolveDisjointCompleted = false;
let combinedExtraMoments = new Map<string, CombinedExtraMomentEntry>();
const candidateTagsCache = new Map<string, { tags: MomentTagItem[]; lastSession: MomentTagSessionSummary | null }>();
let previewedCandidateMomentName = '';
let previewedCandidateAssets: DisjointDetailAsset[] = [];
const previewedCandidateSelectedIds = new Set<string>();
let nearbyMomentCandidatesList: Array<{ moment_name: string; qualified_count: number; rel_label: string; is_suggested: boolean }> = [];
let displayedCandidateMomentsList: CandidateMomentChipItem[] = [];
let momentSearchTimer: number | null = null;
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
      const matchesLogTarget = !resolveDisjointEnforceLogRule
        ? totalSelCount >= 1
        : poolTotalVal > 0 && totalSelCount === expected;
      btnSubmit.disabled = !matchesLogTarget && !isSubmittingDisjointAction();
      const exportChecked = (document.getElementById('curate-m200-export-lacie') as HTMLInputElement | null)?.checked ?? true;
      if (!resolveDisjointEnforceLogRule) {
        if (totalSelCount < 1) {
          btnSubmit.textContent = '⚠️ Select at least 1 Keeper to Curate';
          btnSubmit.title = 'Logarithmic Rule is disabled — pick at least 1 keeper asset to curate.';
        } else {
          btnSubmit.textContent = exportChecked
            ? `🎨 Curate & Export ➜ Ready to Publish (${totalSelCount} custom ✓)`
            : `🎨 Approve Keepers into Curated (${totalSelCount} custom ✓)`;
          btnSubmit.title = `Logarithmic Rule is disabled (ln(${poolTotalVal}) ref: ${expected}). Import/place ${totalSelCount} selected keeper(s) into Media Organizer.photoslibrary / Curated / [Target].`;
        }
      } else if (!matchesLogTarget && poolTotalVal > 0) {
        btnSubmit.textContent = `⚠️ Select ${expected} Keeper${expected === 1 ? '' : 's'} (ln ${poolTotalVal}) to Curate — Currently ${totalSelCount}`;
        btnSubmit.title = `Curated count must match logarithmic target round(ln(${poolTotalVal})) = ${expected} to mark Moment as Curated & unlock Publish (click "🎯 Select Top ${expected}" above, uncheck "📐 Log Rule", or uncheck Manual Curation to save uncurated into Moments)`;
      } else {
        btnSubmit.textContent = exportChecked
          ? `🎨 Curate & Export ➜ Ready to Publish (${totalSelCount} / exp ${expected} ✓)`
          : `🎨 Approve Keepers into Curated (${totalSelCount} / exp ${expected} ✓)`;
        btnSubmit.title =
          'Import/place selected keepers into Media Organizer.photoslibrary / Curated / [Target], save DB tags, handle unselected items, and export to LaCie so the Moment is ready to Publish';
      }
    } else {
      btnSubmit.disabled = isSubmittingDisjointAction();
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
  options?: {
    assetIds?: string[];
    isUnassignedCluster?: boolean;
    isHistoricalMoment?: boolean;
    isCurateM200?: boolean;
    defaultTimeframeDays?: number;
  }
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
  resolveDisjointEnforceLogRule = !Boolean(srcGroupingInitial?.bypass_log_rule);
  const enforceLogCbInit = document.getElementById('resolve-disjoint-enforce-log-cb') as HTMLInputElement | null;
  if (enforceLogCbInit) enforceLogCbInit.checked = resolveDisjointEnforceLogRule;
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
      if (explicitIds.length === 1 || (isHistorical ? !a.is_duplicate_copy : a.qualified && !a.is_duplicate_copy)) {
        resolveDisjointSelectedIds.add(a.asset_id);
      }
      upsertCandidateAssetMeta({
        asset_id: a.asset_id,
        original_filename: a.original_filename,
        camera_model: a.camera_model || 'Library',
        primary_owner: a.primary_owner || '',
        month: a.month || (a.date_created_utc || '').slice(0, 7),
        date_created_utc: a.date_created_utc || '',
        file_size_bytes: a.file_size_bytes || 0,
        score_normalized: a.score_normalized,
        score_quartile: a.qualified ? `Top (>${histMinVal.toFixed(4)})` : 'Below Threshold',
        assigned_moment: momentName,
        asset_tags: a.asset_tags,
        media_type: a.media_type,
        duration_sec: a.duration || 0,
        width: a.width || 0,
        height: a.height || 0,
        is_duplicate_copy: Boolean(a.is_duplicate_copy),
        face_count: a.face_count || 0,
        named_face_count: a.named_face_count || 0,
        recognized_people: a.recognized_people || [],
        avg_face_quality: a.avg_face_quality || 0,
        smiling_face_count: a.smiling_face_count || 0,
        closed_eyes_count: a.closed_eyes_count || 0,
        people_rank_score: a.people_rank_score,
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
    if (data.bypass_log_rule !== undefined) {
      resolveDisjointEnforceLogRule = !Boolean(data.bypass_log_rule);
      const enforceLogCb = document.getElementById('resolve-disjoint-enforce-log-cb') as HTMLInputElement | null;
      if (enforceLogCb) enforceLogCb.checked = resolveDisjointEnforceLogRule;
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
      resolveDisjointAssets = [...assets].sort(compareAssetsByPeopleRank);
      resolveDisjointSelectedIds.clear();
      if (existingOrgCurated.length === expected && expected > 0) {
        // Preserve already-curated Media Organizer keeper(s) when re-opening a curated Moment
        existingOrgCurated.forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
      } else {
        // Default keeper selection to the top round(ln(N)) assets ranked by face recognition (People-first) + AI score
        const ranked = [...(nonDups.length ? nonDups : assets)].sort(compareAssetsByPeopleRank);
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

    setDisjointTimeframeWindowDays(options?.defaultTimeframeDays ?? (resolveDisjointIsCurateM200 ? 0 : 1));
    resetAndFetchDisjointTimeframeDevices();
  } catch (err: any) {
    if (summaryEl) {
      summaryEl.innerHTML = `<span class="text-red">❌ Error loading disjoint details: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  }
}


