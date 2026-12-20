// ==========================================================================
// Disjoint / Curation Modal Action Confirm Dialog & Submit Pipeline
// ==========================================================================

import type {
  AllGroupingsResponse,
  DisjointDetailAsset,
  MomentTagItem,
  ResolveDisjointResponse,
} from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';
import type { CombinedExtraMomentEntry } from './disjointTimeframeDevices.ts';
import { type TaggingEngineState, formatUnifiedMetadataSummary } from './taggingEngine.ts';

export type ResolveDisjointAction = 'merge_new' | 'merge_legacy' | 'skip_publishing' | 'ignore' | 'curate';

export interface DisjointActionsDeps {
  getSourceMomentName: () => string;
  getIsUnassignedCluster: () => boolean;
  getIsCurateM200: () => boolean;
  getEnforceLogRule: () => boolean;
  getOpenedFromCuration: () => boolean;
  getRetagExpanded: () => boolean;
  getStep3HasSubevents: () => boolean;
  isStep3SubeventsUnlocked: () => boolean;
  getSourceAssets: () => DisjointDetailAsset[];
  getSelectedIds: () => Set<string>;
  getSourceTagState: () => TaggingEngineState;
  getCombinedExtraMoments: () => Map<string, CombinedExtraMomentEntry>;
  getDisplayedCandidateMomentsList: () => Array<{
    moment_name: string;
    qualified_count: number;
    total_count?: number;
    rel_label: string;
    is_suggested?: boolean;
  }>;
  getPreviewedCandidateMomentName: () => string;
  getPreviewedCandidateAssets: () => DisjointDetailAsset[];
  getPreviewedCandidateSelectedIds: () => Set<string>;
  getExistingAlbumsList: () => Array<{ album_name: string; parent_folder_name: string; asset_count: number }>;
  getExistingTargetAlbumInfo: (parentFolder: string, targetName: string) => { exists: boolean; assetCount: number };
  getCombinedPoolTotalCount: (onlyUnique?: boolean) => number;
  computeExpectedCuratedStats: (poolTotal: number) => { expected: number; lnRaw: number };
  computeHighratedUnselectedPreview: () => {
    highratedAssets: Array<{ asset_id: string; score_normalized: number; original_filename?: string }>;
    maxKeeperScore: number;
    otherUnselectedCount: number;
    allUnselectedIds: string[];
  };
  addPreviewedCandidateToCombined: () => boolean;
  flushCheckedTimeframeAssets: () => number;
  renderResolveDisjointCombineTray: () => void;
  renderCandidateMomentChips: (
    list: Array<{
      moment_name: string;
      qualified_count: number;
      total_count?: number;
      rel_label: string;
      is_suggested?: boolean;
    }>
  ) => void;
  renderPropagateTagsPreview: () => void;
  updateSingleAssetWarningVisibility: () => void;
  updateResolveDisjointTargetPreview: () => void;
  setResolveDisjointCompletedState: (completed: boolean) => void;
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
  onOptimisticClusterRemoval: (removedIds: Set<string>, momentName: string) => void;
  stopPhotosUploadProgressPolling: () => void;
}

let deps!: DisjointActionsDeps;
let pendingResolveConfirmAction: ResolveDisjointAction | null = null;
let isSubmittingResolveDisjoint = false;

export function isSubmittingDisjointAction(): boolean {
  return isSubmittingResolveDisjoint;
}

export function getPendingResolveConfirmAction(): ResolveDisjointAction | null {
  return pendingResolveConfirmAction;
}

export function clearPendingResolveConfirmAction(): void {
  pendingResolveConfirmAction = null;
}

export function setupDisjointActions(initDeps: DisjointActionsDeps): void {
  deps = initDeps;

  document.querySelectorAll<HTMLElement>('.btn-close-resolve-confirm-modal').forEach(btn => {
    btn.addEventListener('click', () => closeResolveActionConfirmDialog());
  });
  document.getElementById('modal-resolve-action-confirm')?.addEventListener('click', e => {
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
}

export function closeResolveActionConfirmDialog(): void {
  pendingResolveConfirmAction = null;
  document.getElementById('modal-resolve-action-confirm')?.classList.remove('open');
}

export function openResolveActionConfirmDialog(action: ResolveDisjointAction, skipAutoInclude = false): void {
  const sourceMomentName = deps.getSourceMomentName();
  if (!sourceMomentName || isSubmittingResolveDisjoint) return;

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
  let resolveDisjointSelectedIds = deps.getSelectedIds();
  let assetIds = Array.from(resolveDisjointSelectedIds);
  const delSrc = Boolean(delSrcCb?.checked ?? true);
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const previewedCandidateMomentName = deps.getPreviewedCandidateMomentName();

  let autoIncludedName = '';
  const previewPanelEl = document.getElementById('resolve-disjoint-candidate-preview-panel');
  if (
    !skipAutoInclude &&
    (isMerge || isCurate) &&
    previewPanelEl &&
    previewPanelEl.style.display !== 'none' &&
    previewedCandidateMomentName &&
    previewedCandidateMomentName.toLowerCase() !== sourceMomentName.toLowerCase() &&
    !combinedExtraMoments.has(previewedCandidateMomentName)
  ) {
    if (deps.addPreviewedCandidateToCombined()) {
      autoIncludedName = previewedCandidateMomentName;
    }
  }
  if (!skipAutoInclude && (isMerge || isCurate)) {
    const flushedTf = deps.flushCheckedTimeframeAssets();
    if (flushedTf > 0) {
      resolveDisjointSelectedIds = deps.getSelectedIds();
      assetIds = Array.from(resolveDisjointSelectedIds);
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

  const sourceTagState = deps.getSourceTagState();
  const resolveDisjointIsUnassignedCluster = deps.getIsUnassignedCluster();
  const resolveDisjointAssets = deps.getSourceAssets();
  const stepsHtml: string[] = [];

  if (isCurate) {
    const extraEntries = Array.from(combinedExtraMoments.values());
    const extraAssetCount = extraEntries.reduce((acc, e) => acc + e.assetIds.size, 0);
    const totalKeeperCount = assetIds.length + extraAssetCount;
    const hrConf = deps.computeHighratedUnselectedPreview();
    const handleUnsel = (document.getElementById('curate-m200-handle-unselected') as HTMLInputElement | null)?.checked ?? true;
    const unselMode = (document.getElementById('curate-m200-unselected-action') as HTMLSelectElement | null)?.value || 'ignore';
    const delTbc = (document.getElementById('curate-m200-delete-tbc') as HTMLInputElement | null)?.checked ?? true;
    const exportLacie = (document.getElementById('curate-m200-export-lacie') as HTMLInputElement | null)?.checked ?? true;

    const poolTotalConf = deps.getCombinedPoolTotalCount();
    const enforceLogConf = deps.getEnforceLogRule();
    const { expected: expCurConf, lnRaw: expLnConf } = deps.computeExpectedCuratedStats(poolTotalConf);
    titleEl.textContent = '🎨 Confirm Manual Curation & Tagging Plan';
    const targetBadgeHtml = enforceLogConf
      ? `Selected ${totalKeeperCount} · 🎯 Expected ${expCurConf} (ln ${poolTotalConf} = ${expLnConf.toFixed(2)})`
      : `Selected ${totalKeeperCount} (Custom · Log Rule Off · ln ref ${expCurConf})`;
    subEl.innerHTML = `Curate <code>${escapeHtml(sourceMomentName)}</code> ➜ <code>Media Organizer.photoslibrary / Curated / ${escapeHtml(targetMoment)}</code> <span class="badge badge-xs badge-purple font-mono">${targetBadgeHtml}</span>`;

    const srcParts = [
      `<code>${escapeHtml(sourceMomentName)}</code> (${assetIds.length})`,
      ...extraEntries.map(e => `<code>${escapeHtml(e.momentName)}</code> (${e.assetIds.size})`)
    ];
    const stepTargetLabel = enforceLogConf
      ? `🎯 expected ln(${poolTotalConf}) = ${expCurConf}`
      : `Custom · Log Rule Off · ln ref ${expCurConf}`;
    stepsHtml.push(
      `<strong>Import &amp; approve ${totalKeeperCount} keeper asset(s) into Curated (${stepTargetLabel}):</strong> Copy selected keepers from ${srcParts.join(' + ')} into <code>Media Organizer.photoslibrary / Curated / ${escapeHtml(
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
    const existingInfo = deps.getExistingTargetAlbumInfo(resolvedParent, targetMoment);
    const fullTargetPath = `Media Organizer.photoslibrary / ${resolvedParent} / ${targetMoment}`;
    const extraEntries = Array.from(combinedExtraMoments.values());
    const totalAssetSel = assetIds.length + extraEntries.reduce((acc, e) => acc + e.assetIds.size, 0);

    const realExtraMoments = extraEntries.filter(e => !e.isTimeframeDeviceSelection);
    const allSourceNamesLc = new Set(
      [
        ...(resolveDisjointIsUnassignedCluster ? [] : [sourceMomentName]),
        ...realExtraMoments.map(e => e.momentName)
      ].map(s => s.trim().toLowerCase())
    );
    const priorAlbumsToRemove = deps.getExistingAlbumsList().filter(al => {
      const nmLc = (al.album_name || '').trim().toLowerCase();
      const parLc = (al.parent_folder_name || 'Moments').trim().toLowerCase();
      if (!allSourceNamesLc.has(nmLc)) return false;
      return !(nmLc === targetMoment.toLowerCase() && parLc === resolvedParent.toLowerCase());
    });
    const isRetagPipelineReset = Boolean(
      (deps.getOpenedFromCuration() && deps.getRetagExpanded()) ||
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
      `<code>${escapeHtml(sourceMomentName)}</code> (${assetIds.length} asset(s))`,
      ...extraEntries.map(e => `<code>${escapeHtml(e.momentName)}</code> (${e.assetIds.size} asset(s))`)
    ];
    const skippedDups: string[] = [];
    resolveDisjointAssets.forEach(a => {
      if (!resolveDisjointSelectedIds.has(a.asset_id) && a.is_duplicate_copy) {
        skippedDups.push(a.original_filename || a.asset_id);
      }
    });
    if (previewedCandidateMomentName && extraEntries.some(e => e.momentName === previewedCandidateMomentName)) {
      const previewedCandidateSelectedIds = deps.getPreviewedCandidateSelectedIds();
      deps.getPreviewedCandidateAssets().forEach(a => {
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
      ...(resolveDisjointIsUnassignedCluster ? [] : [sourceMomentName]),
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
        ? `<strong>⚠️ Pipeline Reset to <code>M100</code> (Uncurated in Moments):</strong> Clear any prior <code>Curated</code> / <code>Highrated assets</code> albums &amp; LaCie exports for <code>${escapeHtml(sourceMomentName)}</code> / <code>${escapeHtml(targetMoment)}</code> inside <code>Media Organizer</code> and reset <code>curated_moments</code> to <code>M100</code> so you can curate fresh after retagging.`
        : `<strong>Initialize Moment Stage (<code>${newFolderResetStage}</code>):</strong> Set <code>${escapeHtml(targetMoment)}</code> in <code>curated_moments</code> to <code>${newFolderResetStage}</code> (Uncurated in <code>Moments</code>), unlocking Manual Curation next.`
    );
    if (deps.isStep3SubeventsUnlocked() && deps.getStep3HasSubevents()) {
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
    subEl.innerHTML = `Source Moment: <code>${escapeHtml(sourceMomentName)}</code>`;
    stepsHtml.push(
      `<strong>Mark SkipPublishing in DB:</strong> Record ${assetIds.length} selected asset(s) under <code>Moments / SkipPublishing</code> in <code>media_organizer.db</code> without modifying <code>All-Media.photoslibrary</code>.`
    );
    stepsHtml.push('<strong>Sync DB &amp; folders:</strong> Exclude these assets from Publishing Recommendations and remove any local recommendation export folder if present.');
    noteEl.innerHTML = 'ℹ️ All-Media.photoslibrary remains untouched (read-only); assets are excluded from Publishing Recommendations.';
    proceedBtn.className = 'btn btn-purple';
    proceedBtn.textContent = '⏭️ Confirm SkipPublishing';
  } else {
    titleEl.textContent = '🗑️ Confirm Ignore Selected Action';
    subEl.innerHTML = `Source Moment: <code>${escapeHtml(sourceMomentName)}</code>`;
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
      deps.renderResolveDisjointCombineTray();
      deps.renderCandidateMomentChips(deps.getDisplayedCandidateMomentsList());
      deps.renderPropagateTagsPreview();
      deps.updateSingleAssetWarningVisibility();
      deps.updateResolveDisjointTargetPreview();
      openResolveActionConfirmDialog(action, true);
    }
  });
  pendingResolveConfirmAction = action;
  modal.classList.add('open');
}

export async function submitResolveDisjoint(action: ResolveDisjointAction): Promise<void> {
  const sourceMomentName = deps.getSourceMomentName();
  if (!sourceMomentName || isSubmittingResolveDisjoint) return;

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
  const resolveDisjointAssets = deps.getSourceAssets();
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  const assetIds = resolveDisjointAssets
    .filter(a => resolveDisjointSelectedIds.has(a.asset_id))
    .map(a => a.asset_id);
  const hrSubmitPreview = deps.computeHighratedUnselectedPreview();
  const unselectedIds = hrSubmitPreview.allUnselectedIds;
  if ((action === 'skip_publishing' || action === 'ignore' || isCurate) && !assetIds.length) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">❌ Select at least 1 asset first.</span>';
    }
    return;
  }

  const combinedExtraMoments = deps.getCombinedExtraMoments();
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

  const sourceTagState = deps.getSourceTagState();
  const momentTagGroups: Array<{
    moment_name: string;
    asset_ids: string[];
    tags: Array<{ category: string; tag_value: string; include_in_name: boolean }>;
  }> = [];
  if ((action === 'merge_new' || isCurate) && savePerSource) {
    const timeframeExtraIds: string[] = [];
    if (!isCurate) {
      combinedExtraMoments.forEach(entry => {
        if (entry.isTimeframeDeviceSelection) {
          entry.assetIds.forEach(aid => timeframeExtraIds.push(aid));
        }
      });
    }
    const primaryTagTargetIds = Array.from(
      new Set(isCurate ? resolveDisjointAssets.map(a => a.asset_id) : [...assetIds, ...timeframeExtraIds])
    );
    if (sourceTagState.tags.length && primaryTagTargetIds.length) {
      momentTagGroups.push({
        moment_name: sourceMomentName,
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
    ? `Curating "${sourceMomentName}" -> Curated/${targetMoment}...`
    : action === 'merge_new'
      ? `Consolidating ${1 + additionalMoments.length} Moment(s) & tagging into "${resolvedParent}/${targetMoment}"...`
      : action === 'merge_legacy'
        ? `Merging into existing target "${resolvedParent}/${targetMoment}" via AppleScript...`
        : action === 'skip_publishing'
          ? 'Moving selected asset(s) to Moments/SkipPublishing...'
          : 'Excluding selected asset(s) via ignore pipeline...';

  deps.beginApplePhotosSyncLock(`🍎 Updating Apple Photos (${sourceMomentName}) — UI paused until sync…`);
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>${escapeHtml(actionLabel)}</span>`;
  }

  let succeeded = false;
  const resolveDisjointIsUnassignedCluster = deps.getIsUnassignedCluster();
  const resolveDisjointIsCurateM200 = deps.getIsCurateM200();
  const resolveDisjointStep3HasSubevents = deps.getStep3HasSubevents();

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
          source_moment: sourceMomentName,
          target_moment: targetMoment,
          selected_asset_ids: assetIds,
          additional_moments: additionalMoments,
          additional_asset_ids: additionalAssetIds,
          unselected_asset_ids: unselectedIds,
          unselected_action: unselAction,
          delete_tbc_album: delTbc,
          export_to_lacie: exportLacie,
          is_unassigned_cluster: resolveDisjointIsUnassignedCluster,
          event_total_assets: deps.getCombinedPoolTotalCount(),
          bypass_log_rule: !deps.getEnforceLogRule(),
          apply_tags: applyTags,
          moment_tag_groups: momentTagGroups
        })
      });
    } else {
      res = await fetch('/api/media/memories/resolve-disjoint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_moment: sourceMomentName,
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
      deps.onOptimisticClusterRemoval(new Set([...assetIds, ...additionalAssetIds]), sourceMomentName);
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
      const totalCount =
        (data as any).assets_total ||
        (data as any).db_updated ||
        (data as any).selected_count ||
        (assetIds.length + additionalAssetIds.length);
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
        `⏳ Apple Photos updated (${isMerge ? targetMoment : sourceMomentName}) — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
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
    deps.setResolveDisjointCompletedState(succeeded);
  }
}
