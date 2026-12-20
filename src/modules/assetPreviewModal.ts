import type { MomentTagItem } from '../types/api.ts';
import { openV4PublishLinksModal } from './assetStatusList.ts';
import {
  PEOPLE_RANK_FORMULA_SUMMARY,
  candidateAssetMeta,
  compareAssetsByPeopleRank,
  computePeopleRankBreakdown,
  escapeHtml,
  formatAppleBytes,
  formatCaptureTimestampParts,
  formatDuration,
  formatPeopleRankTooltip,
} from '../utils/formatters.ts';

export interface PreviewFaceRankingStats {
  facesCount: number;
  namedAssetsCount: number;
  poolCount: number;
  recognizedPeople: string[];
}

export interface PreviewGroupContext {
  assetIds: string[];
  groupLabel?: string;
  hideMarkRemoved?: boolean;
  onRemoveFromGroup?: (assetId: string) => Promise<boolean | void>;
  selectedIds?: Set<string>;
  selectableAssetIds?: Set<string>;
  targetSelectionCount?: number;
  logPoolTotal?: number;
  enforceLogRule?: boolean;
  onEnforceLogRuleChange?: (enabled: boolean) => void;
  faceStats?: PreviewFaceRankingStats;
  defaultSort?: 'timestamp' | 'score' | 'people';
  defaultFilter?: 'all' | 'selected' | 'unselected' | 'unique';
  onSelectionChange?: (assetId: string, selected: boolean, selectedIds: Set<string>) => void;
  onClose?: (mutated: boolean) => void;
}

let previewModalAssetId: string | null = null;
let previewGroupAssetIds: string[] = [];
let previewGroupIndex = -1;
let previewGroupLabel: string | null = null;
let previewHideMarkRemoved = false;
let previewRemoveFromGroupCb: ((assetId: string) => Promise<boolean | void>) | null = null;
let previewSelectedIds: Set<string> | null = null;
let previewSelectableIds: Set<string> | null = null;
let previewTargetCount: number | null = null;
let previewLogPoolTotal: number | null = null;
let previewEnforceLogRule = true;
let previewOnEnforceLogRuleChange: ((enabled: boolean) => void) | null = null;
let previewPassedFaceStats: PreviewFaceRankingStats | null = null;
let previewSelectionChangeCb: ((assetId: string, selected: boolean, selectedIds: Set<string>) => void) | null = null;
let previewOnCloseCb: ((mutated: boolean) => void) | null = null;
let previewModalMutated = false;
let previewSortMode: 'timestamp' | 'score' | 'people' = 'timestamp';
let previewFilterMode: 'all' | 'selected' | 'unselected' | 'unique' = 'all';
let previewDetailsExpanded = false;
let previewTaggingExpanded = false;

export interface MediaCleanupTaggingDeps {
  createEmptyTaggingState: (
    mountId: string,
    titleLabel: string,
    showCopyFromDisjointBtn: boolean,
    getSelectedAssetIds: () => string[]
  ) => any;
  renderTaggingEngineCard: (state: any) => void;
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
  ) => Promise<void>;
}

let previewTaggingDeps: MediaCleanupTaggingDeps | null = null;
let previewAssetTagState: any = null;
let cachedPreviewTagCatalog: Record<string, any[]> | null = null;

export interface AssetPreviewModalDeps {
  taggingDeps?: MediaCleanupTaggingDeps;
  onMarkRemoved: (assetIds: string[]) => void;
}

let previewModalDeps: AssetPreviewModalDeps = {
  onMarkRemoved: () => {},
};

export function setupAssetPreviewModal(deps: AssetPreviewModalDeps): void {
  previewModalDeps = deps;
  const taggingDeps = deps.taggingDeps;
  if (taggingDeps) {
    previewTaggingDeps = taggingDeps;
    previewAssetTagState = taggingDeps.createEmptyTaggingState(
      'cleanup-preview-tagging-mount',
      '🏷️ Asset Tagging Engine',
      false,
      () => (previewModalAssetId ? [previewModalAssetId] : [])
    );
    previewAssetTagState.hideSaveUseBtn = true;
    previewAssetTagState.saveOnlyLabel = '💾 Save Asset Tags';
    previewAssetTagState.isAssetLevel = true;
    previewAssetTagState.momentTagsLocked = false;
    previewAssetTagState.republishV4Label = '🚀 Republish v4';
    previewAssetTagState.onTagsChanged = () => {};
    if (taggingDeps.openResolveDisjointModal) {
      const openCreateModal = taggingDeps.openResolveDisjointModal;
      previewAssetTagState.onCreateMomentFromAsset = () => {
        const aid = previewModalAssetId;
        if (!aid) return;
        const meta = candidateAssetMeta.get(aid);
        const fn = meta?.original_filename || meta?.filename || aid.slice(0, 8);
        const dt = (meta?.date_created_utc || meta?.capture_timestamp || '').slice(0, 10) || 'Event';
        closeCleanupPreviewModal();
        void openCreateModal(`New Moment ${dt} (${fn})`, '', {
          assetIds: [aid],
          isUnassignedCluster: true,
          defaultTimeframeDays: 0,
        });
      };
    }
    previewAssetTagState.onRepublishAssetV4 = async () => {
      if (!previewModalAssetId || previewAssetTagState.isSaving) return;
      const aid = previewModalAssetId;
      const mName = (previewAssetTagState.momentName || '').trim();
      previewAssetTagState.isSaving = true;
      previewAssetTagState.saveStatusOk = true;
      previewAssetTagState.saveStatusMsg = '🚀 Saving asset tags & republishing via v4 Pipeline to Apple Photos (Featured)...';
      taggingDeps.renderTaggingEngineCard(previewAssetTagState);
      try {
        // Persist current asset-level Featured tags first
        const saveRes = await fetch('/api/media/memories/tags/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            moment_name: mName,
            tags: (previewAssetTagState.tags || []).map((t: MomentTagItem) => ({
              category: t.category,
              tag_value: t.tag_value,
              include_in_name: t.include_in_name
            })),
            asset_ids: [aid],
            apply_to_folder_name: false,
            merge_existing: true,
            removed_tags: Array.from(previewAssetTagState.removedTagValues || []),
            is_asset_level: true
          })
        });
        const saveData = await saveRes.json();
        if (!saveRes.ok || !saveData.ok) {
          previewAssetTagState.saveStatusOk = false;
          previewAssetTagState.saveStatusMsg = `❌ Failed saving asset tags before v4 republish: ${saveData?.error || `HTTP ${saveRes.status}`}`;
          return;
        }
        previewAssetTagState.removedTagValues?.clear();
        if (Array.isArray(saveData.saved_tags)) {
          previewAssetTagState.tags = saveData.saved_tags.map((t: MomentTagItem) => ({ ...t }));
          previewAssetTagState.onSavedTags?.(previewAssetTagState.tags);
        }

        const payload = {
          asset_id: aid,
          mode: 'asset',
          moment_name: mName || null,
          sync_to_photos: true,
        };
        let repRes = await fetch('/api/media/memories/v4-publish-single', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        let repData = await repRes.json();
        if (repData?.legacy_moment_collision && repData.collision) {
          const col = repData.collision;
          const okRename = window.confirm(
            `Legacy Moment Collision Detected\n\n` +
            `An older Moment named "${col.legacy_moment_name}" already exists in the DB ` +
            `(${col.assets_count} asset(s), ${col.pub_count} publication(s)).\n\n` +
            `Click OK to rename the old Moment to "${col.suggested_rename}" in the DB ` +
            `and keep Featured/${col.legacy_moment_name} clean.\n\n` +
            `Click Cancel to choose a different Featured category name.`
          );
          if (!okRename) {
            previewAssetTagState.saveStatusOk = false;
            previewAssetTagState.saveStatusMsg = `⚠️ Choose a different Featured category name (collides with legacy Moment "${col.legacy_moment_name}").`;
            return;
          }
          repRes = await fetch('/api/media/memories/v4-publish-single', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...payload,
              rename_legacy_moment: true,
              legacy_rename_target: col.suggested_rename,
            })
          });
          repData = await repRes.json();
        }
        if (!repRes.ok || !repData.ok) {
          previewAssetTagState.saveStatusOk = false;
          previewAssetTagState.saveStatusMsg = `❌ v4 Asset Publish failed: ${repData?.error || `HTTP ${repRes.status}`}`;
          return;
        }
        const folderPath = String(repData.folder_path || '').trim() || 'Featured';
        const warnNote = repData.photos_warning ? ` (⚠️ Photos: ${repData.photos_warning})` : '';
        previewAssetTagState.saveStatusOk = true;
        previewAssetTagState.saveStatusMsg = `🚀 Published v4 to ${folderPath}${warnNote}`;
        previewModalMutated = true;
        const meta = candidateAssetMeta.get(aid);
        openV4PublishLinksModal({
          assetId: aid,
          momentName: repData.moment_name || mName,
          albumName: repData.album_name || '',
          mode: 'asset',
          filename: meta?.original_filename || aid.slice(0, 8),
          folderPath,
          diskDir: repData.featured_disk_dir_exists
            ? repData.featured_disk_dir
            : repData.pub_rec_dir || repData.curated_dir || '',
          diskDirExists: Boolean(repData.featured_disk_dir_exists || repData.pub_rec_dir_exists || repData.curated_dir_exists),
          folderKind: repData.featured_disk_dir_exists
            ? 'featured'
            : repData.pub_rec_dir_exists
              ? 'pub_rec'
              : 'curated',
          shutterflyUrl: repData.shutterfly_url || '',
          youtubeUrl: repData.youtube_url || '',
          photosWarning: repData.photos_warning || ''
        });
      } catch (err: any) {
        previewAssetTagState.saveStatusOk = false;
        previewAssetTagState.saveStatusMsg = `❌ Network error during v4 republish: ${err?.message || 'Unknown error'}`;
      } finally {
        previewAssetTagState.isSaving = false;
        taggingDeps.renderTaggingEngineCard(previewAssetTagState);
      }
    };
    previewAssetTagState.onSavedTags = (savedTags: MomentTagItem[]) => {
      previewModalMutated = true;
      if (!previewModalAssetId) return;
      previewAssetTagsCache.set(previewModalAssetId, savedTags);
      const meta = candidateAssetMeta.get(previewModalAssetId);
      if (meta) meta.asset_tags = savedTags;
      const tagsEl = document.getElementById('cleanup-preview-tags');
      if (tagsEl) renderPreviewAssetTagChips(tagsEl, savedTags);
    };
  }

  document.getElementById('btn-preview-mark-removed')?.addEventListener('click', () => {
    if (!previewModalAssetId || previewHideMarkRemoved) return;
    const aid = previewModalAssetId;
    closeCleanupPreviewModal();
    previewModalDeps.onMarkRemoved([aid]);
  });

  document.getElementById('btn-preview-toggle-select')?.addEventListener('click', () => {
    togglePreviewAssetSelection();
  });

  document.getElementById('btn-preview-remove-from-group')?.addEventListener('click', async () => {
    if (!previewModalAssetId || !previewRemoveFromGroupCb) return;
    const btn = document.getElementById('btn-preview-remove-from-group') as HTMLButtonElement | null;
    const removingId = previewModalAssetId;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Removing...';
    }
    try {
      const ok = await previewRemoveFromGroupCb(removingId);
      if (ok === false) return;
      const oldIdx = previewGroupIndex;
      previewGroupAssetIds = previewGroupAssetIds.filter(id => id !== removingId);
      if (previewGroupAssetIds.length === 0) {
        closeCleanupPreviewModal();
        return;
      }
      const nextIdx = Math.min(Math.max(0, oldIdx), previewGroupAssetIds.length - 1);
      previewGroupIndex = nextIdx;
      renderCleanupPreviewAsset(previewGroupAssetIds[nextIdx]);
      renderPreviewFilmstrip();
      updatePreviewGroupControls();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '🚫 Remove from Group';
      }
      syncPreviewFooterActionButtons();
    }
  });

  document.getElementById('btn-preview-prev')?.addEventListener('click', () => {
    navigateCleanupPreview(-1);
  });

  document.getElementById('btn-preview-next')?.addEventListener('click', () => {
    navigateCleanupPreview(1);
  });

  document.querySelectorAll<HTMLElement>('.cleanup-preview-sort-order-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextSort = btn.dataset.previewSort;
      previewSortMode = nextSort === 'people' || nextSort === 'score' ? nextSort : 'timestamp';
      applyPreviewSortOrder(true);
    });
  });

  document.querySelectorAll<HTMLElement>('.cleanup-preview-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.previewFilter;
      setPreviewFilterMode(mode === 'selected' || mode === 'unselected' || mode === 'unique' ? mode : 'all');
    });
  });

  document.getElementById('btn-preview-toggle-details')?.addEventListener('click', () => {
    togglePreviewDetailsExpanded();
  });

  document.getElementById('btn-preview-toggle-tagging')?.addEventListener('click', () => {
    togglePreviewTaggingExpanded();
  });

  document.getElementById('btn-preview-select-log-top')?.addEventListener('click', () => {
    selectRecommendedLogTopInPreview();
  });

  document.getElementById('preview-enforce-log-cb')?.addEventListener('change', (e) => {
    const chk = e.target as HTMLInputElement | null;
    previewEnforceLogRule = Boolean(chk?.checked);
    previewOnEnforceLogRuleChange?.(previewEnforceLogRule);
    syncPreviewSelectionControls();
    renderPreviewFilmstrip();
  });

  document.getElementById('cleanup-preview-filmstrip')?.addEventListener(
    'wheel',
    (e) => {
      const strip = e.currentTarget as HTMLElement;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        strip.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false }
  );

  document.addEventListener('keydown', (e) => {
    const modal = document.getElementById('modal-cleanup-preview');
    if (!modal?.classList.contains('open')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const targetEl = e.target as HTMLElement | null;
    const targetTag = targetEl?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') return;

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      navigateCleanupPreview(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      navigateCleanupPreview(1);
    } else if ((e.key === ' ' || e.code === 'Space') && previewSelectedIds) {
      if (
        targetTag === 'VIDEO' ||
        targetEl?.closest('.modal-footer button, .cleanup-preview-sort-btn, .btn-close-modal, #btn-preview-toggle-details')
      ) {
        return;
      }
      e.preventDefault();
      togglePreviewAssetSelection();
    } else if ((e.key === 'f' || e.key === 'F') && previewSelectedIds && previewGroupAssetIds.length > 1) {
      e.preventDefault();
      const hasDups = previewGroupAssetIds.some(id => candidateAssetMeta.get(id)?.is_duplicate_copy);
      const nextMode =
        previewFilterMode === 'all'
          ? (hasDups ? 'unique' : 'selected')
          : previewFilterMode === 'unique'
            ? 'selected'
            : previewFilterMode === 'selected'
              ? 'unselected'
              : 'all';
      setPreviewFilterMode(nextMode);
    } else if (e.key === 'i' || e.key === 'I') {
      e.preventDefault();
      togglePreviewDetailsExpanded();
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      togglePreviewTaggingExpanded();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCleanupPreviewModal();
    }
  });

  // Close preview modal when clicking backdrop
  document.getElementById('modal-cleanup-preview')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'modal-cleanup-preview') {
      closeCleanupPreviewModal();
    }
  });

}

function stopPreviewMedia(): void {
  const stage = document.getElementById('cleanup-preview-stage');
  if (!stage) return;
  const vid = stage.querySelector('video');
  if (vid) {
    vid.pause();
    vid.removeAttribute('src');
    vid.load();
  }
}

function getVisiblePreviewIndices(): number[] {
  if (!previewSelectedIds || previewFilterMode === 'all') {
    return previewGroupAssetIds.map((_, idx) => idx);
  }
  const indices: number[] = [];
  previewGroupAssetIds.forEach((aid, idx) => {
    const isSel = Boolean(isPreviewAssetSelectable(aid) && previewSelectedIds?.has(aid));
    const isDup = Boolean(candidateAssetMeta.get(aid)?.is_duplicate_copy);
    if (previewFilterMode === 'selected' && isSel) indices.push(idx);
    else if (previewFilterMode === 'unselected' && !isSel) indices.push(idx);
    else if (previewFilterMode === 'unique' && (!isDup || isSel)) indices.push(idx);
  });
  return indices;
}

function setPreviewFilterMode(mode: 'all' | 'selected' | 'unselected' | 'unique'): void {
  previewFilterMode = mode;
  const visible = getVisiblePreviewIndices();
  if (visible.length === 0 && mode !== 'all') {
    previewFilterMode = 'all';
  } else if (visible.length > 0 && !visible.includes(previewGroupIndex)) {
    const nextMatch = visible.find(i => i > previewGroupIndex) ?? visible[0];
    previewGroupIndex = nextMatch;
    renderCleanupPreviewAsset(previewGroupAssetIds[previewGroupIndex]);
  }
  syncPreviewSelectionControls();
  updatePreviewGroupControls();
}

function togglePreviewDetailsExpanded(forceVal?: boolean): void {
  previewDetailsExpanded = forceVal !== undefined ? forceVal : !previewDetailsExpanded;
  const gridEl = document.getElementById('cleanup-preview-meta-grid');
  const seriesEl = document.getElementById('cleanup-preview-series-meta');
  const btnEl = document.getElementById('btn-preview-toggle-details');
  gridEl?.classList.toggle('collapsed', !previewDetailsExpanded);
  if (seriesEl) {
    seriesEl.style.display = previewDetailsExpanded && seriesEl.innerHTML ? 'flex' : 'none';
  }
  if (btnEl) {
    btnEl.textContent = previewDetailsExpanded ? '▴ Hide Details' : 'ⓘ Details';
    btnEl.classList.toggle('active', previewDetailsExpanded);
  }
}

function togglePreviewTaggingExpanded(forceVal?: boolean): void {
  previewTaggingExpanded = forceVal !== undefined ? forceVal : !previewTaggingExpanded;
  const mountEl = document.getElementById('cleanup-preview-tagging-mount');
  const btnEl = document.getElementById('btn-preview-toggle-tagging');
  mountEl?.classList.toggle('collapsed', !previewTaggingExpanded);
  if (btnEl) {
    btnEl.textContent = previewTaggingExpanded ? '▴ Hide Tagging' : '🏷️ Tagging';
    btnEl.classList.toggle('active', previewTaggingExpanded);
  }
}

function navigateCleanupPreview(delta: number): void {
  if (previewGroupAssetIds.length <= 1) return;
  const visible = getVisiblePreviewIndices();
  if (visible.length <= 1) return;
  const pos = visible.indexOf(previewGroupIndex);
  const nextPos = pos >= 0 ? pos + delta : delta > 0 ? 0 : visible.length - 1;
  if (nextPos < 0 || nextPos >= visible.length) return;
  previewGroupIndex = visible[nextPos];
  renderCleanupPreviewAsset(previewGroupAssetIds[previewGroupIndex]);
  updatePreviewGroupControls();
}

function formatSeriesTimeRange(assetIds: string[]): string | null {
  const timestamps: string[] = [];
  for (const aid of assetIds) {
    const meta = candidateAssetMeta.get(aid);
    const ts = (meta?.capture_timestamp || meta?.date_created_utc || '').trim();
    if (ts && ts !== '—') {
      timestamps.push(ts);
    }
  }
  if (timestamps.length === 0) return null;
  timestamps.sort();
  const earliest = timestamps[0];
  const latest = timestamps[timestamps.length - 1];
  if (earliest === latest) return earliest;
  const eDate = earliest.slice(0, 10);
  const lDate = latest.slice(0, 10);
  if (eDate && eDate === lDate && earliest.length >= 19 && latest.length >= 19) {
    return `${eDate} · ${earliest.slice(11, 19)} – ${latest.slice(11, 19)}`;
  }
  return `${earliest.slice(0, 16)} → ${latest.slice(0, 16)}`;
}

function formatSeriesFilenamesSummary(assetIds: string[]): string | null {
  const uniqueNames = new Set<string>();
  for (const aid of assetIds) {
    const fn = candidateAssetMeta.get(aid)?.original_filename;
    if (fn) uniqueNames.add(fn);
  }
  if (uniqueNames.size === 0) return null;
  const sortedNames = Array.from(uniqueNames).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
  if (sortedNames.length <= 3) {
    return sortedNames.join(', ');
  }
  return `${sortedNames[0]} … ${sortedNames[sortedNames.length - 1]}`;
}


function isPreviewAssetSelectable(assetId: string | null): boolean {
  if (!assetId || !previewSelectedIds) return false;
  if (previewSelectableIds && !previewSelectableIds.has(assetId)) return false;
  return true;
}

function computePreviewLogarithmicStats(selectableIds: string[]): {
  hasLogRule: boolean;
  hasAnyFaces: boolean;
  facesCount: number;
  namedAssetsCount: number;
  facePoolTotal: number;
  recognizedPeople: string[];
  poolTotal: number;
  uniquePoolTotal: number;
  duplicateCount: number;
  lnRaw: number;
  recommendedCount: number;
  recommendedRankMap: Map<string, number>;
} {
  const nonDups = selectableIds.filter(id => !candidateAssetMeta.get(id)?.is_duplicate_copy);
  const duplicateCount = Math.max(0, selectableIds.length - nonDups.length);
  const uniquePoolTotal = nonDups.length > 0 ? nonDups.length : selectableIds.length;
  const poolTotal =
    previewLogPoolTotal && previewLogPoolTotal > 0
      ? previewLogPoolTotal
      : (duplicateCount > 0 ? uniquePoolTotal : Math.max(selectableIds.length, previewTargetCount || 0));
  if (poolTotal <= 0 && !previewPassedFaceStats) {
    return {
      hasLogRule: false,
      hasAnyFaces: false,
      facesCount: 0,
      namedAssetsCount: 0,
      facePoolTotal: 0,
      recognizedPeople: [],
      poolTotal: 0,
      uniquePoolTotal: 0,
      duplicateCount: 0,
      lnRaw: 0,
      recommendedCount: 0,
      recommendedRankMap: new Map<string, number>()
    };
  }
  const lnRaw = Math.log(Math.max(1, poolTotal));
  const recommendedCount =
    previewTargetCount && previewTargetCount > 0
      ? previewTargetCount
      : Math.min(poolTotal, Math.max(1, Math.round(lnRaw)));
  const poolForRank = nonDups.length ? nonDups : selectableIds;
  const computedFacesCount = poolForRank.filter(id => {
    const meta = candidateAssetMeta.get(id);
    return (meta?.face_count || 0) > 0 || (meta?.named_face_count || 0) > 0;
  }).length;
  const computedNamedAssetsCount = poolForRank.filter(id => (candidateAssetMeta.get(id)?.named_face_count || 0) > 0).length;
  const peopleSet = new Set<string>();
  poolForRank.forEach(id => {
    (candidateAssetMeta.get(id)?.recognized_people || []).forEach(p => {
      if (p) peopleSet.add(p);
    });
  });
  const facesCount = previewPassedFaceStats ? previewPassedFaceStats.facesCount : computedFacesCount;
  const namedAssetsCount = previewPassedFaceStats ? previewPassedFaceStats.namedAssetsCount : computedNamedAssetsCount;
  const facePoolTotal = previewPassedFaceStats ? previewPassedFaceStats.poolCount : poolTotal;
  const recognizedPeople = previewPassedFaceStats?.recognizedPeople?.length
    ? previewPassedFaceStats.recognizedPeople
    : Array.from(peopleSet);
  const hasAnyFaces = facesCount > 0;
  const rankedByPeople = [...poolForRank].sort(compareAssetsByPeople);
  const recommendedRankMap = new Map<string, number>();
  rankedByPeople.slice(0, recommendedCount).forEach((id, idx) => recommendedRankMap.set(id, idx + 1));
  return {
    hasLogRule: Boolean((previewLogPoolTotal && previewLogPoolTotal > 0) || (previewTargetCount && previewTargetCount > 0)),
    hasAnyFaces,
    facesCount,
    namedAssetsCount,
    facePoolTotal,
    recognizedPeople,
    poolTotal,
    uniquePoolTotal,
    duplicateCount,
    lnRaw,
    recommendedCount,
    recommendedRankMap
  };
}

function selectRecommendedLogTopInPreview(): void {
  if (!previewSelectedIds) return;
  const selectableIds = previewSelectableIds
    ? previewGroupAssetIds.filter(id => previewSelectableIds!.has(id))
    : previewGroupAssetIds;
  const logStats = computePreviewLogarithmicStats(selectableIds);
  if (!logStats.recommendedCount) return;
  previewSelectedIds.clear();
  logStats.recommendedRankMap.forEach((_rank, id) => previewSelectedIds!.add(id));
  const firstId = Array.from(previewSelectedIds)[0] || previewModalAssetId || '';
  if (firstId) {
    previewSelectionChangeCb?.(firstId, true, previewSelectedIds);
  }
  syncPreviewSelectionControls();
  updatePreviewGroupControls();
}

function syncPreviewSelectionControls(): void {
  const btnToggle = document.getElementById('btn-preview-toggle-select') as HTMLButtonElement | null;
  const curatedBadgeEl = document.getElementById('cleanup-preview-curated-badge');
  const stageEl = document.getElementById('cleanup-preview-stage');
  const stageRibbonEl = document.getElementById('cleanup-preview-stage-ribbon');
  const filterGroupEl = document.getElementById('cleanup-preview-filter-group');
  const logBarEl = document.getElementById('cleanup-preview-log-curation-bar');
  const logTextEl = document.getElementById('cleanup-preview-log-curation-text');
  const logTopBtn = document.getElementById('btn-preview-select-log-top') as HTMLButtonElement | null;
  const logRuleWrap = document.getElementById('preview-enforce-log-wrap');
  const logRuleCb = document.getElementById('preview-enforce-log-cb') as HTMLInputElement | null;

  const selectableIds = previewSelectableIds
    ? previewGroupAssetIds.filter(id => previewSelectableIds!.has(id))
    : previewGroupAssetIds;
  const totalCount = selectableIds.length || (previewModalAssetId ? 1 : 0);
  const selectedOrderedIds = previewSelectedIds
    ? selectableIds.filter(id => previewSelectedIds!.has(id))
    : [];
  const selectedCount = selectedOrderedIds.length;
  const unselectedCount = Math.max(0, totalCount - selectedCount);
  const keeperRankMap = new Map<string, number>();
  selectedOrderedIds.forEach((id, idx) => keeperRankMap.set(id, idx + 1));

  const logStats = computePreviewLogarithmicStats(selectableIds);
  const selectedScores = selectedOrderedIds.map(id => candidateAssetMeta.get(id)?.score_normalized ?? 0);
  const maxKeeperScore = selectedScores.length ? Math.max(...selectedScores) : 0;
  const highratedPreviewSet = new Set<string>();
  if (logStats.hasLogRule && selectedScores.length > 0 && logStats.poolTotal >= 2) {
    selectableIds.forEach(id => {
      if (!previewSelectedIds?.has(id)) {
        const sc = candidateAssetMeta.get(id)?.score_normalized ?? 0;
        if (sc > maxKeeperScore) highratedPreviewSet.add(id);
      }
    });
  }

  const goalDenom =
    logStats.recommendedCount > 0 ? logStats.recommendedCount : previewTargetCount && previewTargetCount > 0 ? previewTargetCount : Math.max(1, selectedCount);
  const activeSelectable = Boolean(previewSelectedIds && isPreviewAssetSelectable(previewModalAssetId));
  const activeSelected = Boolean(activeSelectable && previewSelectedIds?.has(previewModalAssetId!));
  const activeKeeperRank = previewModalAssetId ? keeperRankMap.get(previewModalAssetId) || 0 : 0;
  const activeRecRank = previewModalAssetId ? logStats.recommendedRankMap.get(previewModalAssetId) || 0 : 0;
  const activeIsHighrated = Boolean(previewModalAssetId && highratedPreviewSet.has(previewModalAssetId));

  if (logBarEl && logTextEl) {
    const peopleListTip = logStats.recognizedPeople.length > 0
      ? `Recognized people: ${logStats.recognizedPeople.join(', ')}`
      : '';
    const facePill = logStats.hasAnyFaces
      ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml([PEOPLE_RANK_FORMULA_SUMMARY, peopleListTip].filter(Boolean).join(' · '))}">👥 Face Ranking: ${logStats.facesCount}/${logStats.facePoolTotal} with faces${logStats.namedAssetsCount > 0 ? ` (${logStats.namedAssetsCount} named)` : ''}</span>`
      : `<span class="badge badge-xs badge-outline font-mono">🏞️ 0/${logStats.facePoolTotal} faces · AI Score ranking</span>`;
    const faceSubline = logStats.hasAnyFaces
      ? `<span class="text-muted" style="font-size: 0.66rem; width: 100%;">👥 People-first: Tier 1 (People) above non-face photos · People Rank = AI Score + Named (≤+0.12) + Faces (≤+0.08) + Quality (≤+0.05) + Smiles (≤+0.03) − Closed Eyes (≤−0.04)</span>`
      : '';
    if (logStats.hasLogRule && previewSelectedIds) {
      logBarEl.style.display = 'flex';
      if (logRuleWrap) logRuleWrap.style.display = 'inline-flex';
      if (logRuleCb) logRuleCb.checked = previewEnforceLogRule;
      const diff = selectedCount - logStats.recommendedCount;
      const statusCls = !previewEnforceLogRule
        ? selectedCount === 0
          ? 'badge-red'
          : 'badge-green'
        : diff === 0
          ? 'badge-green'
          : 'badge-red';
      const statusTxt = !previewEnforceLogRule
        ? selectedCount > 0
          ? `✅ ${selectedCount} Keeper${selectedCount === 1 ? '' : 's'} Selected (Custom)`
          : '⚠️ 0 Selected — pick at least 1 keeper'
        : diff === 0
          ? `✅ ${selectedCount} / 🎯 ${logStats.recommendedCount} Keeper${logStats.recommendedCount === 1 ? '' : 's'} Selected (Matches ln(${logStats.poolTotal}) ✓)`
          : diff > 0
            ? `⚠️ ${selectedCount} / 🎯 ${logStats.recommendedCount} Selected (+${diff} over target — press Space to unselect ${diff})`
            : `⚠️ ${selectedCount} / 🎯 ${logStats.recommendedCount} Selected (${Math.abs(diff)} more needed)`;
      const hrPill =
        highratedPreviewSet.size > 0
          ? `<span class="badge badge-xs badge-purple font-mono" title="Unselected event asset(s) scoring above highest selected keeper (${maxKeeperScore.toFixed(4)}) copy to Highrated assets/[Moment]">⚡ ${highratedPreviewSet.size} (&gt; ${maxKeeperScore.toFixed(3)}) ➜ Highrated assets</span>`
          : '';
      const dupPill =
        logStats.duplicateCount > 0
          ? `<span class="badge badge-xs badge-amber font-mono" title="${logStats.duplicateCount} duplicate copy asset(s) auto-excluded from recommendation scale">♻️ ${logStats.duplicateCount} dups excluded</span>`
          : '';
      logTextEl.innerHTML = previewEnforceLogRule
        ? `
        <span>📐 <strong>Logarithmic Rule:</strong> <code>round(ln(${logStats.poolTotal})) = round(${logStats.lnRaw.toFixed(2)}) = ${logStats.recommendedCount}</code></span>
        <span class="badge badge-xs ${statusCls} font-mono">${statusTxt}</span>
        ${hrPill}
        ${dupPill}
        ${facePill}
        <span class="text-muted" title="Natural logarithm curation scale: round(ln(N))">📊 Scale: 1–4➜1 · 5–12➜2 · 13–33➜3 · 34–90➜4 · 91–244➜5</span>
        ${faceSubline}
      `
        : `
        <span>📐 <strong>Logarithmic Rule:</strong> <span style="color: #94a3b8;">Off (Custom count · ref <code>ln(${logStats.poolTotal}) = ${logStats.recommendedCount}</code>)</span></span>
        <span class="badge badge-xs ${statusCls} font-mono">${statusTxt}</span>
        ${hrPill}
        ${dupPill}
        ${facePill}
        ${faceSubline}
      `;
      if (logTopBtn) {
        logTopBtn.style.display = '';
        logTopBtn.textContent = logStats.hasAnyFaces
          ? `👥 Select Top ${logStats.recommendedCount} (ln ${logStats.poolTotal})`
          : `🎯 Select Top ${logStats.recommendedCount} (ln ${logStats.poolTotal})`;
        logTopBtn.title = logStats.hasAnyFaces
          ? `Select the top round(ln(${logStats.poolTotal})) keepers ranked by face recognition (People-first) + AI score`
          : `Select the top round(ln(${logStats.poolTotal})) highest-scoring non-duplicate assets as curated keepers`;
      }
    } else if (previewPassedFaceStats || logStats.hasAnyFaces) {
      logBarEl.style.display = 'flex';
      if (logRuleWrap) logRuleWrap.style.display = 'none';
      logTextEl.innerHTML = `${facePill}${faceSubline}`;
      if (logTopBtn) {
        logTopBtn.style.display = 'none';
      }
    } else {
      logBarEl.style.display = 'none';
      if (logRuleWrap) logRuleWrap.style.display = 'none';
      logTextEl.innerHTML = '';
      if (logTopBtn) {
        logTopBtn.style.display = '';
      }
    }
  }

  if (curatedBadgeEl) {
    if (activeSelectable) {
      curatedBadgeEl.style.display = 'inline-flex';
      if (activeSelected) {
        const matchesGoal = !logStats.hasLogRule || !previewEnforceLogRule || selectedCount === goalDenom;
        curatedBadgeEl.className = `badge badge-xs ${matchesGoal ? 'badge-green' : 'badge-amber'} font-mono`;
        curatedBadgeEl.textContent = logStats.hasLogRule
          ? !previewEnforceLogRule
            ? `★ Keeper ${activeKeeperRank} / ${selectedCount} (Custom ✓)`
            : matchesGoal
              ? `★ Keeper ${activeKeeperRank} / 🎯 ${goalDenom} (ln ${logStats.poolTotal} ✓)`
              : `⚠️ Keeper ${activeKeeperRank} · ${selectedCount} / 🎯 ${goalDenom} Selected (ln ${logStats.poolTotal} = ${logStats.lnRaw.toFixed(2)})`
          : `★ Keeper ${activeKeeperRank} / ${goalDenom}`;
      } else if (activeIsHighrated) {
        curatedBadgeEl.className = 'badge badge-xs badge-purple font-mono';
        curatedBadgeEl.textContent = `⚡ Unselected ➜ Highrated assets · ${selectedCount} / 🎯 ${goalDenom}`;
      } else {
        curatedBadgeEl.className = 'badge badge-xs badge-amber font-mono';
        curatedBadgeEl.textContent = logStats.hasLogRule
          ? !previewEnforceLogRule
            ? `⏭️ Unselected · ${selectedCount} selected (Custom)`
            : `⏭️ Unselected · ${selectedCount} / 🎯 ${goalDenom} (ln ${logStats.poolTotal})`
          : `⏭️ Excluded · ${selectedCount} / ${goalDenom} selected`;
      }
    } else {
      curatedBadgeEl.style.display = 'none';
    }
  }

  if (btnToggle) {
    if (activeSelectable) {
      btnToggle.style.display = 'inline-flex';
      btnToggle.classList.toggle('is-selected', activeSelected);
      btnToggle.classList.toggle('is-unselected', !activeSelected);
      btnToggle.textContent = activeSelected ? '☑ Selected (Space)' : '☐ Unselected (Space)';
      btnToggle.title = activeSelected
        ? 'Curated keeper — click or press Space to unselect'
        : 'Unselected — click or press Space to select as keeper';
    } else {
      btnToggle.style.display = 'none';
      btnToggle.classList.remove('is-selected', 'is-unselected');
    }
  }

  if (stageEl) {
    stageEl.classList.toggle('is-stage-selected', activeSelectable && activeSelected);
    stageEl.classList.toggle('is-stage-unselected', activeSelectable && !activeSelected);
  }

  if (stageRibbonEl) {
    if (activeSelectable) {
      stageRibbonEl.style.display = 'inline-flex';
      stageRibbonEl.classList.toggle('is-selected', activeSelected);
      stageRibbonEl.classList.toggle('is-unselected', !activeSelected);
      const recTag =
        logStats.hasLogRule && activeRecRank > 0
          ? ` · 🎯 Top ln(${logStats.poolTotal}) Pick #${activeRecRank}/${goalDenom}`
          : '';
      const activeMeta = previewModalAssetId ? candidateAssetMeta.get(previewModalAssetId) : undefined;
      const activeFaceBd = computePeopleRankBreakdown(activeMeta);
      const peopleRibbonTag = activeFaceBd.hasFaces
        ? ` · 👥 People Rank ${activeFaceBd.peopleRankScore.toFixed(4)}`
        : '';
      if (activeSelected) {
        if (logStats.hasLogRule && selectedCount !== goalDenom) {
          stageRibbonEl.textContent = `⚠️ SELECTED (#${activeKeeperRank} of ${selectedCount}) — Target: 🎯 ${goalDenom} Keeper${goalDenom === 1 ? '' : 's'} (round(ln ${logStats.poolTotal}) = ${goalDenom})${recTag}${peopleRibbonTag}`;
        } else {
          stageRibbonEl.textContent = logStats.hasLogRule
            ? `★ CURATED #${activeKeeperRank} / 🎯 ${goalDenom} (ln(${logStats.poolTotal}) = ${logStats.lnRaw.toFixed(2)} ✓)${recTag}${peopleRibbonTag}`
            : `★ CURATED #${activeKeeperRank} / ${goalDenom}${peopleRibbonTag}`;
        }
      } else if (activeIsHighrated) {
        stageRibbonEl.textContent = `⚡ UNSELECTED ➜ Highrated assets (Score > Max Keeper ${maxKeeperScore.toFixed(4)})${recTag}${peopleRibbonTag}`;
      } else {
        stageRibbonEl.textContent = `⏭️ UNSELECTED — Press Space to Keep (${selectedCount} / 🎯 ${goalDenom} selected)${recTag}${peopleRibbonTag}`;
      }
    } else {
      stageRibbonEl.style.display = 'none';
    }
  }

  if (filterGroupEl) {
    if (previewSelectedIds && previewGroupAssetIds.length > 1) {
      filterGroupEl.style.display = 'inline-flex';
      const grpDups = previewGroupAssetIds.filter(id => candidateAssetMeta.get(id)?.is_duplicate_copy).length;
      const grpUniq = previewGroupAssetIds.length - grpDups;
      filterGroupEl.querySelectorAll<HTMLButtonElement>('.cleanup-preview-filter-btn').forEach(btn => {
        const m = btn.dataset.previewFilter || 'all';
        btn.classList.toggle('active', m === previewFilterMode);
        if (m === 'all') {
          btn.textContent = `All (${previewGroupAssetIds.length})`;
          btn.disabled = false;
        } else if (m === 'unique') {
          btn.style.display = grpDups > 0 ? 'inline-flex' : 'none';
          btn.textContent = `♻️ Unique (${grpUniq})`;
          btn.disabled = grpUniq === 0;
        } else if (m === 'selected') {
          btn.textContent = `★ Curated (${selectedCount})`;
          btn.disabled = selectedCount === 0;
        } else if (m === 'unselected') {
          btn.textContent = `⏭️ Unselected (${unselectedCount})`;
          btn.disabled = unselectedCount === 0;
        }
      });
    } else {
      filterGroupEl.style.display = 'none';
    }
  }

  const strip = document.getElementById('cleanup-preview-filmstrip');
  if (strip) {
    strip.querySelectorAll<HTMLElement>('.cleanup-preview-thumb-item').forEach((item, idx) => {
      const aid = item.dataset.assetId || '';
      const selectable = isPreviewAssetSelectable(aid);
      const isSelected = Boolean(selectable && previewSelectedIds?.has(aid));
      const kRank = keeperRankMap.get(aid) || 0;
      const isDup = item.classList.contains('is-dup-copy');

      item.classList.toggle('has-selection-mode', selectable);
      item.classList.toggle('is-selected', selectable && isSelected);
      item.classList.toggle('is-unselected', selectable && !isSelected);

      const hideByFilter =
        Boolean(previewSelectedIds) &&
        ((previewFilterMode === 'selected' && !isSelected) ||
          (previewFilterMode === 'unselected' && isSelected) ||
          (previewFilterMode === 'unique' && isDup && !isSelected));
      item.classList.toggle('filtered-hidden', hideByFilter);

      const idxBadge = item.querySelector<HTMLElement>('.cleanup-preview-thumb-idx');
      const recRank = logStats.recommendedRankMap.get(aid) || 0;
      const recMark = logStats.hasLogRule && recRank > 0 ? ' 🎯' : '';
      const hrMark = highratedPreviewSet.has(aid) ? ' ⚡' : '';
      if (idxBadge) {
        if (selectable && isSelected && kRank > 0) {
          idxBadge.classList.add('is-keeper-rank');
          idxBadge.textContent = `★ #${kRank}${recMark}${isDup ? ' ♻️' : ''}`;
        } else {
          idxBadge.classList.remove('is-keeper-rank');
          idxBadge.textContent = `#${idx + 1}${recMark}${hrMark}${isDup ? ' ♻️' : ''}`;
        }
      }

      const selBadge = item.querySelector<HTMLElement>('.cleanup-preview-thumb-sel');
      if (selBadge) {
        selBadge.classList.toggle('is-selected', isSelected);
        selBadge.classList.toggle('is-unselected', !isSelected);
        selBadge.textContent = isSelected ? '✓' : '✕';
        selBadge.title = isSelected ? 'Curated keeper (click to unselect)' : 'Unselected (click to keep)';
      }
    });
  }
}

function togglePreviewAssetSelection(targetAssetId?: string | null): void {
  const aid = targetAssetId || previewModalAssetId;
  if (!aid || !previewSelectedIds || !isPreviewAssetSelectable(aid)) return;
  const nextSelected = !previewSelectedIds.has(aid);
  if (nextSelected) previewSelectedIds.add(aid);
  else previewSelectedIds.delete(aid);
  previewSelectionChangeCb?.(aid, nextSelected, previewSelectedIds);

  if (previewFilterMode !== 'all') {
    const visible = getVisiblePreviewIndices();
    if (visible.length === 0) {
      previewFilterMode = 'all';
    } else if (!visible.includes(previewGroupIndex)) {
      const nextMatch = visible.find(i => i > previewGroupIndex) ?? visible[visible.length - 1];
      previewGroupIndex = nextMatch;
      renderCleanupPreviewAsset(previewGroupAssetIds[previewGroupIndex]);
    }
  }

  syncPreviewSelectionControls();
  updatePreviewGroupControls();
}

function renderPreviewFilmstrip(): void {
  const stripWrap = document.getElementById('cleanup-preview-filmstrip-wrap');
  const strip = document.getElementById('cleanup-preview-filmstrip');
  const labelEl = document.getElementById('cleanup-preview-group-label');
  const seriesMetaEl = document.getElementById('cleanup-preview-series-meta');
  if (!stripWrap || !strip) return;

  if (previewGroupAssetIds.length <= 1) {
    stripWrap.style.display = 'none';
    strip.innerHTML = '';
    if (seriesMetaEl) seriesMetaEl.innerHTML = '';
    return;
  }

  stripWrap.style.display = 'flex';
  if (labelEl) {
    labelEl.textContent = previewGroupLabel
      ? `${previewGroupLabel} (${previewGroupAssetIds.length} assets)`
      : `Group (${previewGroupAssetIds.length} assets)`;
  }

  if (seriesMetaEl) {
    const timeRange = formatSeriesTimeRange(previewGroupAssetIds);
    const filenameRange = formatSeriesFilenamesSummary(previewGroupAssetIds);
    const chips: string[] = [];
    if (timeRange) {
      chips.push(`<span class="cleanup-preview-series-chip" title="Capture time range across series">🕒 ${escapeHtml(timeRange)}</span>`);
    }
    if (filenameRange) {
      chips.push(`<span class="cleanup-preview-series-chip" title="Filename span across series">📄 ${escapeHtml(filenameRange)}</span>`);
    }
    seriesMetaEl.innerHTML = chips.join('');
  }

  strip.innerHTML = previewGroupAssetIds
    .map((aid, idx) => {
      const meta = candidateAssetMeta.get(aid);
      const isVideo = meta?.media_type === 'video';
      const thumbUrl = `/api/media/cleanup/thumbnail/${encodeURIComponent(aid)}`;
      const filename = meta?.original_filename || aid;
      const captureTs = (meta?.capture_timestamp && meta.capture_timestamp !== '—' ? meta.capture_timestamp : meta?.date_created_utc && meta.date_created_utc !== '—' ? meta.date_created_utc : '').trim();
      const shortTs = captureTs ? captureTs.replace('T', ' ').slice(0, 19) : '—';
      const isDupCopy = Boolean(meta?.is_duplicate_copy);
      const hasScore = typeof meta?.score_normalized === 'number';
      const scoreVal = hasScore ? meta!.score_normalized.toFixed(4) : '';
      const scoreLabel = hasScore ? ` · ${scoreVal}` : '';
      const bd = computePeopleRankBreakdown(meta);
      const faceHint = bd.hasFaces ? `· ${formatPeopleRankTooltip(meta)}` : '';
      const subLine =
        previewSortMode === 'people' && bd.hasFaces
          ? `👥 ${bd.faceCount} · Rank ${bd.peopleRankScore.toFixed(3)}`
          : (previewSortMode === 'people' || previewSortMode === 'score') && hasScore
            ? `★ ${scoreVal}${shortTs !== '—' ? ` · ${shortTs.slice(5, 16)}` : ''}`
            : shortTs;
      const tooltipParts = [`#${idx + 1} ${filename}`, captureTs, scoreLabel, faceHint, isDupCopy ? '· ♻️ Photos Dup Copy' : ''].filter(Boolean).join(' ');
      const selectable = isPreviewAssetSelectable(aid);
      const isSelected = Boolean(selectable && previewSelectedIds?.has(aid));
      const selCls = selectable ? ` has-selection-mode ${isSelected ? 'is-selected' : 'is-unselected'}` : '';
      const selBadgeHtml = selectable
        ? `<span class="cleanup-preview-thumb-sel ${isSelected ? 'is-selected' : 'is-unselected'}" data-toggle-preview-select="${escapeHtml(aid)}" title="${isSelected ? 'Selected (click to unselect)' : 'Unselected (click to select)'}">${isSelected ? '✓' : '☐'}</span>`
        : '';
      return `
        <button type="button" class="cleanup-preview-thumb-item${idx === previewGroupIndex ? ' active' : ''}${isDupCopy ? ' is-dup-copy' : ''}${selCls}" data-preview-index="${idx}" data-asset-id="${escapeHtml(aid)}" title="${escapeHtml(tooltipParts)}">
          <div class="cleanup-preview-thumb-media">
            <img src="${thumbUrl}" loading="lazy" alt="${escapeHtml(filename)}" onerror="this.style.display='none'" />
            <span class="cleanup-preview-thumb-idx">#${idx + 1}${isDupCopy ? ' ♻️' : ''}</span>
            ${selBadgeHtml}
            ${isVideo ? '<span class="cleanup-preview-thumb-play">▶</span>' : ''}
          </div>
          <span class="cleanup-preview-thumb-caption">${escapeHtml(filename)}</span>
          <span class="cleanup-preview-thumb-time">${escapeHtml(subLine)}</span>
        </button>
      `;
    })
    .join('');

  strip.querySelectorAll<HTMLElement>('.cleanup-preview-thumb-sel').forEach(badge => {
    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const targetId = badge.dataset.togglePreviewSelect;
      if (targetId) togglePreviewAssetSelection(targetId);
    });
  });

  strip.querySelectorAll<HTMLElement>('.cleanup-preview-thumb-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.previewIndex);
      if (Number.isNaN(idx) || idx < 0 || idx >= previewGroupAssetIds.length) return;
      previewGroupIndex = idx;
      renderCleanupPreviewAsset(previewGroupAssetIds[previewGroupIndex]);
      updatePreviewGroupControls();
    });
  });
}

function syncPreviewFooterActionButtons(): void {
  const btnMark = document.getElementById('btn-preview-mark-removed') as HTMLButtonElement | null;
  const btnRemoveGroup = document.getElementById('btn-preview-remove-from-group') as HTMLButtonElement | null;
  if (btnMark) {
    btnMark.style.display = previewHideMarkRemoved ? 'none' : '';
  }
  if (btnRemoveGroup) {
    const showGroupRemove = Boolean(previewRemoveFromGroupCb) && previewGroupAssetIds.length > 1;
    btnRemoveGroup.style.display = showGroupRemove ? '' : 'none';
  }
}

function updatePreviewGroupControls(): void {
  const total = previewGroupAssetIds.length;
  const hasGroup = total > 1;
  const visible = getVisiblePreviewIndices();
  const visPos = visible.indexOf(previewGroupIndex);
  const btnPrev = document.getElementById('btn-preview-prev') as HTMLButtonElement | null;
  const btnNext = document.getElementById('btn-preview-next') as HTMLButtonElement | null;
  const groupBadgeEl = document.getElementById('cleanup-preview-group-badge');

  if (btnPrev) {
    btnPrev.style.display = hasGroup && visible.length > 1 ? 'flex' : 'none';
    btnPrev.disabled = visPos <= 0;
  }
  if (btnNext) {
    btnNext.style.display = hasGroup && visible.length > 1 ? 'flex' : 'none';
    btnNext.disabled = visPos < 0 || visPos >= visible.length - 1;
  }
  if (groupBadgeEl) {
    if (hasGroup && previewGroupIndex >= 0) {
      groupBadgeEl.style.display = 'inline-flex';
      const curPos = visPos >= 0 ? visPos + 1 : previewGroupIndex + 1;
      const curTotal = visible.length > 0 && previewFilterMode !== 'all' ? visible.length : total;
      groupBadgeEl.textContent = previewSelectedIds
        ? `Queue ${curPos} / ${curTotal}`
        : `${curPos} / ${curTotal}`;
    } else {
      groupBadgeEl.style.display = 'none';
    }
  }

  const strip = document.getElementById('cleanup-preview-filmstrip');
  if (strip && hasGroup) {
    const items = strip.querySelectorAll<HTMLElement>('.cleanup-preview-thumb-item');
    items.forEach((item, idx) => {
      const isActive = idx === previewGroupIndex;
      item.classList.toggle('active', isActive);
      if (isActive) {
        item.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      }
    });
  }
}

const previewAssetTagsCache = new Map<string, MomentTagItem[]>();

function previewTagBadgeClass(cat: string): string {
  switch (cat) {
    case 'family_member':
      return 'badge-green';
    case 'people':
      return 'badge-purple';
    case 'activity':
      return 'badge-blue';
    case 'location':
      return 'badge-amber';
    case 'featured':
      return 'badge-amber';
    default:
      return 'badge-outline';
  }
}

function renderPreviewAssetTagChips(container: HTMLElement, tags: MomentTagItem[]): void {
  const compactTagsEl = document.getElementById('cleanup-preview-compact-tags');
  if (!tags.length) {
    container.innerHTML = '<span class="text-muted">No individual DB tags recorded for this asset yet.</span>';
    if (compactTagsEl) compactTagsEl.innerHTML = '';
    return;
  }
  const chipsHtml = tags
    .map(
      t =>
        `<span class="badge badge-xs ${previewTagBadgeClass(t.category)} font-mono" title="Category: ${escapeHtml(
          t.category
        )}">${escapeHtml(t.category)}: ${escapeHtml(t.tag_value)}</span>`
    )
    .join('');
  container.innerHTML = chipsHtml;
  if (compactTagsEl) {
    compactTagsEl.innerHTML = tags
      .map(
        t =>
          `<span class="badge badge-xs ${previewTagBadgeClass(t.category)} font-mono" style="font-size: 0.62rem;">🏷️ ${escapeHtml(
            t.tag_value
          )}</span>`
      )
      .join('');
  }
}

function renderCleanupPreviewAsset(assetId: string): void {
  const c = candidateAssetMeta.get(assetId);
  const stage = document.getElementById('cleanup-preview-stage');
  if (!c || !stage) return;

  previewModalAssetId = assetId;
  stopPreviewMedia();

  const isVideo = c.media_type === 'video';
  const ext = (c.original_filename.split('.').pop() || '').toUpperCase();
  const sizeStr = formatAppleBytes(
    c.file_size_bytes || c.bytes || (c.file_size_mb ? c.file_size_mb * 1_000_000 : 0)
  );

  const titleEl = document.getElementById('cleanup-preview-title');
  const typeBadgeEl = document.getElementById('cleanup-preview-type-badge');
  const sizeBadgeEl = document.getElementById('cleanup-preview-size-badge');

  if (titleEl) titleEl.textContent = c.original_filename;
  if (typeBadgeEl) typeBadgeEl.textContent = isVideo ? `🎥 VIDEO (${ext})` : `📷 PHOTO (${ext})`;
  if (sizeBadgeEl) sizeBadgeEl.textContent = sizeStr;

  const thumbUrl = `/api/media/cleanup/thumbnail/${encodeURIComponent(assetId)}`;
  const previewUrl = `/api/media/cleanup/preview/${encodeURIComponent(assetId)}`;

  if (isVideo) {
    stage.innerHTML = `
      <video controls autoplay preload="metadata" poster="${thumbUrl}" src="${previewUrl}">
        Your browser does not support playback of this video format.
      </video>
    `;
  } else {
    stage.innerHTML = `
      <img src="${previewUrl}" alt="${escapeHtml(c.original_filename)}" />
    `;
  }

  const tsParts = formatCaptureTimestampParts(c.capture_timestamp || c.date_created_utc);
  const tsEl = document.getElementById('cleanup-preview-timestamp');
  const durEl = document.getElementById('cleanup-preview-duration');
  const resEl = document.getElementById('cleanup-preview-resolution');
  const devEl = document.getElementById('cleanup-preview-device');
  const scoreEl = document.getElementById('cleanup-preview-score');
  const momEl = document.getElementById('cleanup-preview-moment');
  const uuidEl = document.getElementById('cleanup-preview-uuid');

  if (tsEl) tsEl.textContent = `${tsParts.dateLine} · ${tsParts.timeLine || c.capture_timestamp}`;
  if (durEl) {
    durEl.textContent = isVideo
      ? `${formatDuration(c.duration_sec)} (${c.duration_sec}s · ${ext})`
      : `Still Photo (${ext})`;
  }
  if (resEl) {
    resEl.textContent =
      c.width && c.height
        ? `${c.width} × ${c.height} px${c.fps > 0 ? ` @ ${c.fps} fps` : ''}`
        : '—';
  }
  if (devEl) {
    const locStatusText = c.actually_on_device
      ? `📱 Actually on Device${c.device_source_folder ? ` (${c.device_source_folder})` : ''}`
      : '❓ Possibly Located';
    if (c.origin_camera_model && c.origin_camera_model !== c.camera_model && c.origin_camera_model !== 'Unknown') {
      devEl.textContent = `${c.camera_model || 'Unknown Device'} (${c.primary_owner || 'Unassigned'}) · Origin: ${c.origin_camera_model} · ${locStatusText}`;
    } else {
      devEl.textContent = `${c.camera_model || 'Unknown Device'} (${c.primary_owner || 'Unassigned'}) · ${locStatusText}`;
    }
  }
  const activeFaceBd = computePeopleRankBreakdown(c);
  const activeRankTip = formatPeopleRankTooltip(c);
  if (scoreEl) {
    const qPrefix =
      typeof c.score_quartile === 'number' ? `Q${c.score_quartile}` : c.score_quartile || 'High Rank';
    scoreEl.textContent = `${qPrefix} · Score ${(c.score_normalized || 0).toFixed(4)}${activeFaceBd.hasFaces ? ` · People Rank ${activeFaceBd.peopleRankScore.toFixed(4)} (${activeFaceBd.delta >= 0 ? '+' : ''}${activeFaceBd.delta.toFixed(4)})` : ''}`;
  }
  const faceRankEl = document.getElementById('cleanup-preview-face-rank');
  if (faceRankEl) {
    faceRankEl.textContent = activeRankTip;
    faceRankEl.style.color = activeFaceBd.hasFaces ? '#38bdf8' : 'var(--text-muted)';
  }
  const facesAssignEl = document.getElementById('cleanup-preview-faces-assign');
  if (facesAssignEl) {
    facesAssignEl.innerHTML = '';
    if (!isVideo) {
      void fetch(`/api/media/faces/asset/${encodeURIComponent(assetId)}`)
        .then(r => r.json())
        .then((fdata: any) => {
          if (previewModalAssetId !== assetId || !fdata?.ok) return;
          const faces: any[] = fdata.faces || [];
          const knownPeople: string[] = fdata.known_people || [];
          if (!faces.length) {
            facesAssignEl.innerHTML = fdata.scanned
              ? '<span class="font-mono text-muted" style="font-size: 0.68rem;">InsightFace: 0 faces detected</span>'
              : '<span class="font-mono text-muted" style="font-size: 0.68rem;">Not yet scanned by InsightFace (run in Background Processes tab)</span>';
            return;
          }
          const datalistId = 'cleanup-preview-known-people-list';
          const datalistHtml = `<datalist id="${datalistId}">${knownPeople.map(p => `<option value="${escapeHtml(p)}"></option>`).join('')}</datalist>`;
          facesAssignEl.innerHTML =
            datalistHtml +
            faces
              .map(f => {
                const qualPct = Math.round((f.face_quality || 0) * 100);
                const confTxt = f.person_name
                  ? f.manual_verified
                    ? '✓ verified'
                    : `${Math.round((f.match_confidence || 0) * 100)}%`
                  : 'unnamed';
                return `
                  <div class="font-mono" data-face-chip="${f.id}" style="display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.2rem 0.42rem; border-radius: 6px; background: rgba(56, 189, 248, 0.08); border: 1px solid rgba(56, 189, 248, 0.3); font-size: 0.68rem;">
                    <span>#${Number(f.face_idx) + 1} · Q${qualPct}% · <em>${escapeHtml(confTxt)}</em></span>
                    <input type="text" list="${datalistId}" class="form-control form-control-sm face-assign-input" data-face-id="${f.id}" value="${escapeHtml(f.person_name || '')}" placeholder="Assign name…" style="width: 118px; margin-top: 0; padding: 0.1rem 0.3rem; font-size: 0.68rem;" />
                    <button type="button" class="btn btn-xs btn-cyan btn-face-assign-save" data-face-id="${f.id}" title="Save face identity, update multi-decade prototype &amp; re-match archive">✓</button>
                  </div>
                `;
              })
              .join('') +
            '<span class="font-mono text-muted" id="cleanup-preview-face-assign-msg" style="font-size: 0.68rem;"></span>';

          facesAssignEl.querySelectorAll<HTMLButtonElement>('.btn-face-assign-save').forEach(btn => {
            btn.addEventListener('click', async () => {
              const fid = Number(btn.dataset.faceId);
              const inp = facesAssignEl.querySelector<HTMLInputElement>(`.face-assign-input[data-face-id="${fid}"]`);
              const msgEl = document.getElementById('cleanup-preview-face-assign-msg');
              const personName = (inp?.value || '').trim();
              btn.disabled = true;
              if (msgEl) msgEl.textContent = 'Saving & rematching…';
              try {
                const res = await fetch('/api/media/faces/assign', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ asset_id: assetId, face_id: fid, person_name: personName })
                });
                const saved = await res.json();
                if (!saved.ok) {
                  if (msgEl) msgEl.textContent = `❌ ${saved.error || 'Failed'}`;
                } else {
                  previewModalMutated = true;
                  const extraMatch = saved.newly_matched_count > 0 ? ` · +${saved.newly_matched_count} photo(s) matched!` : '';
                  if (msgEl) msgEl.textContent = `✓ ${personName || 'Cleared'}${extraMatch}`;
                  const meta = candidateAssetMeta.get(assetId);
                  if (meta) {
                    const updatedNames = Array.from(
                      facesAssignEl.querySelectorAll<HTMLInputElement>('.face-assign-input')
                    )
                      .map(el => el.value.trim())
                      .filter(Boolean);
                    meta.recognized_people = Array.from(new Set(updatedNames)).sort((a, b) => a.localeCompare(b));
                    meta.named_face_count = meta.recognized_people.length;
                    meta.face_count = Math.max(meta.face_count || 0, faces.length);
                    const updatedTip = formatPeopleRankTooltip(meta);
                    if (faceRankEl) {
                      faceRankEl.textContent = updatedTip;
                      faceRankEl.style.color = '#38bdf8';
                    }
                    syncPreviewSelectionControls();
                  }
                }
              } catch (err) {
                if (msgEl) msgEl.textContent = `❌ ${err instanceof Error ? err.message : String(err)}`;
              } finally {
                btn.disabled = false;
              }
            });
          });
        })
        .catch(() => {
          // silently ignore if offline
        });
    }
  }
  if (momEl) momEl.textContent = c.assigned_moment || '—';
  if (uuidEl) uuidEl.textContent = `Asset UUID: ${c.asset_id}`;

  const compactSummaryEl = document.getElementById('cleanup-preview-compact-summary');
  if (compactSummaryEl) {
    const scoreStr = typeof c.score_normalized === 'number' ? `⭐ ${c.score_normalized.toFixed(4)}` : '';
    const peopleShort = activeFaceBd.hasFaces
      ? activeFaceBd.recognizedPeople.length > 0
        ? `${activeFaceBd.recognizedPeople.slice(0, 2).join(', ')}${activeFaceBd.recognizedPeople.length > 2 ? ` +${activeFaceBd.recognizedPeople.length - 2}` : ''}`
        : `${activeFaceBd.faceCount} face${activeFaceBd.faceCount === 1 ? '' : 's'}`
      : '';
    const faceRankShort = activeFaceBd.hasFaces
      ? `👥 ${peopleShort} · Rank ${activeFaceBd.peopleRankScore.toFixed(4)} (${activeFaceBd.delta >= 0 ? '+' : ''}${activeFaceBd.delta.toFixed(3)})`
      : '';
    const dateShort = tsParts.dateLine && tsParts.dateLine !== '—'
      ? `📅 ${tsParts.dateLine}${tsParts.timeLine ? ` ${tsParts.timeLine.slice(0, 5)}` : ''}`
      : '';
    const resShort = c.width && c.height ? `📐 ${c.width}×${c.height}` : '';
    const devShort =
      c.camera_model && c.camera_model !== 'Library'
        ? `📱 ${c.camera_model}${c.primary_owner ? ` (${c.primary_owner})` : ''}`
        : c.primary_owner
          ? `👤 ${c.primary_owner}`
          : '';
    const durShort = isVideo && c.duration_sec ? `⏱️ ${formatDuration(c.duration_sec)}` : '';
    const compactParts = [dateShort, scoreStr, faceRankShort, durShort, resShort, devShort].filter(Boolean);
    compactSummaryEl.textContent = compactParts.join('  ·  ') || c.original_filename;
    compactSummaryEl.title = activeRankTip;
  }

  const compactTagsEl = document.getElementById('cleanup-preview-compact-tags');
  if (compactTagsEl) compactTagsEl.innerHTML = '';

  const syncPreviewTaggingEngine = (
    tags: MomentTagItem[],
    momentName?: string,
    catalog?: Record<string, any[]>,
    lastSession?: any,
    tagDbCounts?: Record<string, number>,
    momentIsTagged?: boolean,
    assetHasPeople?: boolean
  ) => {
    if (!previewAssetTagState || !previewTaggingDeps || previewModalAssetId !== assetId) return;
    previewAssetTagState.momentName = (momentName ?? c.assigned_moment ?? '').trim();
    previewAssetTagState.momentTagsLocked = Boolean(momentIsTagged ?? lastSession);
    previewAssetTagState.hasPeopleTags = Boolean(assetHasPeople);
    previewAssetTagState.tags = tags.map(t => ({ ...t }));
    if (catalog) {
      cachedPreviewTagCatalog = catalog;
    }
    if (cachedPreviewTagCatalog) {
      previewAssetTagState.tagCatalogByCategory = cachedPreviewTagCatalog;
    }
    previewAssetTagState.tagDbCounts = tagDbCounts || {};
    previewAssetTagState.removedTagValues.clear();
    previewAssetTagState.saveStatusMsg = '';
    previewAssetTagState.lastSession = lastSession || null;
    previewAssetTagState.isQueryOpen = false;
    previewAssetTagState.queryData = null;
    previewTaggingDeps.renderTaggingEngineCard(previewAssetTagState);
  };

  const tagsEl = document.getElementById('cleanup-preview-tags');
  if (tagsEl) {
    if (Array.isArray(c.asset_tags)) {
      previewAssetTagsCache.set(assetId, c.asset_tags);
      renderPreviewAssetTagChips(tagsEl, c.asset_tags);
    } else if (previewAssetTagsCache.has(assetId)) {
      renderPreviewAssetTagChips(tagsEl, previewAssetTagsCache.get(assetId) || []);
    } else {
      tagsEl.innerHTML = '<span class="text-muted">Loading asset tags...</span>';
    }
    void fetch(`/api/media/asset-tags/${encodeURIComponent(assetId)}`)
      .then(r => r.json())
      .then(data => {
        const tags: MomentTagItem[] = Array.isArray(data?.tags) ? data.tags : [];
        previewAssetTagsCache.set(assetId, tags);
        if (previewModalAssetId === assetId) {
          renderPreviewAssetTagChips(tagsEl, tags);
          syncPreviewTaggingEngine(
            tags,
            data?.moment_name || c.assigned_moment || '',
            data?.tag_catalog_by_category,
            data?.last_tag_session || null,
            data?.tag_db_counts || {},
            Boolean(data?.moment_is_tagged ?? data?.last_tag_session),
            Boolean(data?.asset_has_people)
          );
        }
      })
      .catch(() => {
        if (previewModalAssetId === assetId) {
          if (!previewAssetTagsCache.has(assetId)) {
            tagsEl.innerHTML = '<span class="text-muted">—</span>';
          }
          syncPreviewTaggingEngine(previewAssetTagsCache.get(assetId) || [], c.assigned_moment || '');
        }
      });
  }
  syncPreviewSelectionControls();
}

function getAssetCaptureSortValue(assetId: string): { epochMs: number; rawTs: string; filename: string } {
  const meta = candidateAssetMeta.get(assetId);
  const raw =
    (meta?.capture_timestamp && meta.capture_timestamp !== '—' ? meta.capture_timestamp : '') ||
    (meta?.date_created_utc && meta.date_created_utc !== '—' ? meta.date_created_utc : '');
  const trimmed = raw.trim();
  const normalized = trimmed ? trimmed.replace(' ', 'T') : '';
  const parsed = normalized ? Date.parse(normalized) : Number.NaN;
  return {
    epochMs: Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY,
    rawTs: trimmed,
    filename: meta?.original_filename || ''
  };
}

function compareAssetsByCaptureDate(aId: string, bId: string): number {
  const a = getAssetCaptureSortValue(aId);
  const b = getAssetCaptureSortValue(bId);
  if (a.epochMs !== b.epochMs) {
    return a.epochMs - b.epochMs;
  }
  if (a.rawTs !== b.rawTs) {
    if (!a.rawTs) return 1;
    if (!b.rawTs) return -1;
    return a.rawTs.localeCompare(b.rawTs);
  }
  const fnCmp = a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' });
  if (fnCmp !== 0) return fnCmp;
  return aId.localeCompare(bId);
}

function compareAssetsByScore(aId: string, bId: string): number {
  const aScore = candidateAssetMeta.get(aId)?.score_normalized;
  const bScore = candidateAssetMeta.get(bId)?.score_normalized;
  const aVal = typeof aScore === 'number' ? aScore : -1;
  const bVal = typeof bScore === 'number' ? bScore : -1;
  if (bVal !== aVal) {
    return bVal - aVal;
  }
  return compareAssetsByCaptureDate(aId, bId);
}

function compareAssetsByPeople(aId: string, bId: string): number {
  const cmp = compareAssetsByPeopleRank(candidateAssetMeta.get(aId), candidateAssetMeta.get(bId));
  if (cmp !== 0) return cmp;
  return compareAssetsByCaptureDate(aId, bId);
}

function syncPreviewSortButtons(): void {
  document.querySelectorAll<HTMLElement>('.cleanup-preview-sort-order-btn').forEach(btn => {
    btn.classList.toggle('active', (btn.dataset.previewSort || 'timestamp') === previewSortMode);
  });
}

function applyPreviewSortOrder(focusFirst = false): void {
  syncPreviewSortButtons();
  if (!previewGroupAssetIds.length) return;

  const comparator =
    previewSortMode === 'people'
      ? compareAssetsByPeople
      : previewSortMode === 'score'
        ? compareAssetsByScore
        : compareAssetsByCaptureDate;
  previewGroupAssetIds.sort(comparator);

  if (focusFirst || !previewModalAssetId) {
    previewGroupIndex = 0;
    renderCleanupPreviewAsset(previewGroupAssetIds[0]);
  } else {
    const newIdx = previewGroupAssetIds.indexOf(previewModalAssetId);
    previewGroupIndex = newIdx >= 0 ? newIdx : 0;
  }

  renderPreviewFilmstrip();
  updatePreviewGroupControls();
}

export function openCleanupPreviewModal(assetId: string, context?: PreviewGroupContext): void {
  const c = candidateAssetMeta.get(assetId);
  if (!c) return;

  const modal = document.getElementById('modal-cleanup-preview');
  const stage = document.getElementById('cleanup-preview-stage');
  if (!modal || !stage) return;
  modal.style.zIndex = '360';

  const seen = new Set<string>();
  const validGroupIds: string[] = [];
  for (const id of context?.assetIds || [assetId]) {
    if (id && !seen.has(id) && candidateAssetMeta.has(id)) {
      seen.add(id);
      validGroupIds.push(id);
    }
  }
  if (!seen.has(assetId)) {
    validGroupIds.unshift(assetId);
  }

  previewGroupAssetIds = validGroupIds;
  previewModalAssetId = assetId;
  previewGroupLabel = context?.groupLabel || null;
  previewHideMarkRemoved = Boolean(context?.hideMarkRemoved || context?.onRemoveFromGroup);
  previewRemoveFromGroupCb = context?.onRemoveFromGroup || null;
  previewSelectedIds = context?.selectedIds || null;
  previewSelectableIds = context?.selectableAssetIds || null;
  previewTargetCount = context?.targetSelectionCount ?? null;
  previewLogPoolTotal = context?.logPoolTotal ?? null;
  previewEnforceLogRule = context?.enforceLogRule ?? true;
  previewOnEnforceLogRuleChange = context?.onEnforceLogRuleChange ?? null;
  previewPassedFaceStats = context?.faceStats || null;
  previewSelectionChangeCb = context?.onSelectionChange || null;
  previewOnCloseCb = context?.onClose || null;
  previewModalMutated = false;
  const dupsInGroup = validGroupIds.filter(id => candidateAssetMeta.get(id)?.is_duplicate_copy).length;
  if (context?.defaultFilter) {
    previewFilterMode = context.defaultFilter;
  } else if (context?.selectedIds && dupsInGroup > 0 && !candidateAssetMeta.get(assetId)?.is_duplicate_copy) {
    previewFilterMode = 'unique';
  } else {
    previewFilterMode = 'all';
  }
  if (context?.defaultSort) {
    previewSortMode = context.defaultSort;
  }
  togglePreviewDetailsExpanded(false);
  togglePreviewTaggingExpanded(false);

  renderCleanupPreviewAsset(assetId);
  applyPreviewSortOrder();
  syncPreviewFooterActionButtons();
  syncPreviewSelectionControls();

  modal.classList.add('open');
}

export function closeCleanupPreviewModal(): void {
  const modal = document.getElementById('modal-cleanup-preview');
  const stage = document.getElementById('cleanup-preview-stage');
  stopPreviewMedia();
  if (stage) {
    stage.innerHTML = '';
  }
  const strip = document.getElementById('cleanup-preview-filmstrip');
  if (strip) {
    strip.innerHTML = '';
  }
  const seriesMetaEl = document.getElementById('cleanup-preview-series-meta');
  if (seriesMetaEl) {
    seriesMetaEl.innerHTML = '';
    seriesMetaEl.style.display = 'none';
  }
  const stripWrap = document.getElementById('cleanup-preview-filmstrip-wrap');
  if (stripWrap) {
    stripWrap.style.display = 'none';
  }
  modal?.classList.remove('open');
  previewModalAssetId = null;
  previewGroupAssetIds = [];
  previewGroupIndex = -1;
  previewGroupLabel = null;
  previewHideMarkRemoved = false;
  previewRemoveFromGroupCb = null;
  previewSelectedIds = null;
  previewSelectableIds = null;
  previewTargetCount = null;
  previewLogPoolTotal = null;
  previewEnforceLogRule = true;
  previewOnEnforceLogRuleChange = null;
  previewPassedFaceStats = null;
  previewSelectionChangeCb = null;
  const onCloseCb = previewOnCloseCb;
  const didMutate = previewModalMutated;
  previewOnCloseCb = null;
  previewModalMutated = false;
  previewFilterMode = 'all';
  togglePreviewDetailsExpanded(false);
  togglePreviewTaggingExpanded(false);
  syncPreviewSelectionControls();
  syncPreviewFooterActionButtons();
  if (onCloseCb) onCloseCb(didMutate);
}
