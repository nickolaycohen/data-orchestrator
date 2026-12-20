// ==========================================================================
// Planner Mode Overview: [B] Batch Management | [M] Moments Organizer
// ==========================================================================

import type {
  AppleMonthSelectionDetailResponse,
  ArchiveLegacyShutterflyResponse,
  AllGroupingsResponse,
  PlannerModeB,
  PlannerModeM,
  PlannerOverviewResponse,
} from '../types/api.ts';
import { escapeHtml, formatBytes } from '../utils/formatters.ts';
import { closeIntakeDedupModal, setupIntakeDedupModal } from './intakeDedupModal.ts';
import { closeCreateMomentModal, setupCreateMomentModal } from './createMomentModal.ts';
import { fetchPeopleDirectory, isPeopleDirectoryLoaded, setupPeopleDirectory } from './peopleDirectory.ts';
import { openSplitSubeventsModal, setupSplitSubeventsModal } from './splitSubeventsModal.ts';
import { clearPublishTagsDirty, closePublishMomentModal, getPublishTagState, openPublishMomentModal, setupPublishModal } from './publishModal.ts';
import {
  renderModeBOverview,
  setupPlannerModeB,
} from './plannerModeB.ts';
import {
  fetchMemoriesFolders,
  getMemoriesFoldersData,
  renderMemoriesFolders,
  renderModeMOverview,
  setupPlannerModeM,
} from './plannerModeM.ts';
import {
  type TaggingEngineState,
  addTagToEngineState,
  buildTagListFromSuggestion,
  closeResolveDisjointModal,
  composeMomentNameFromTags,
  createEmptyTaggingState,
  openResolveDisjointModal,
  renderTaggingEngineCard,
  saveMomentTagsForState,
  setupDisjointModal,
} from './disjointModal.ts';
export { openResolveDisjointModal };
import {
  fetchAllUnifiedGroupings,
  getAllGroupingsData,
  invalidateAllGroupingsCache,
  isAllGroupingsLoaded,
  setAllGroupingsLoaded,
  setupAllGroupingsListeners,
} from './allGroupings.ts';
import { refreshMergedRankedNextUnfeatured } from './mergedRankedAssetsPane.ts';
import { refreshTopRatedNextUnfeatured } from './topRatedAssetsPane.ts';
import { refreshFacePaneSummary } from './faceRecognitionPane.ts';
import { refreshHistoricalFeaturedNextUnpublished } from './historicalFeaturedPane.ts';
import {
  beginApplePhotosSyncLock,
  cancelApplePhotosSyncLock,
  configurePhotosSyncLock,
  consumePostAppleReloadState,
  finishApplePhotosActionSyncLock,
  renderClustersSyncUI,
  setClustersLastUpdatedTime,
  setClustersSyncLock,
  stopPhotosUploadProgressPolling,
  triggerPostSyncBrowserRefresh,
  updateClustersBgSyncStatus,
} from './photosSyncLock.ts';
export {
  beginApplePhotosSyncLock,
  cancelApplePhotosSyncLock,
  consumePostAppleReloadState,
  finishApplePhotosActionSyncLock,
  updateClustersBgSyncStatus,
};
import {
  applyOptimisticClusterRemoval,
  clearClusterSelection,
  jumpToUnassignedCluster,
  setupUnassignedClusters,
} from './unassignedClusters.ts';

let plannerOverviewData: PlannerOverviewResponse | null = null;
type PlannerModeTarget = 'b' | 'm' | 'all';
const activePlannerFetchByMode: Partial<Record<PlannerModeTarget, Promise<void>>> = {};
const pendingPlannerRefreshByMode: Partial<Record<PlannerModeTarget, boolean>> = {};
let activePlannerModeView: 'b' | 'm' | 'g' | 'c' | 'p' = 'b';
let modeBLoaded = false;
let modeMLoaded = false;
let foldersLoaded = false;
let plannerRefreshExecutorCb: (() => void) | undefined;
let plannerRefreshMediaMetricsCb: (() => void) | undefined;

const ACTIVE_PLANNER_MODE_STORAGE_KEY = 'agy_active_planner_mode_view';

function loadSavedPlannerModeView(): 'b' | 'm' | 'g' | 'c' | 'p' {
  try {
    const v = window.localStorage.getItem(ACTIVE_PLANNER_MODE_STORAGE_KEY);
    if (v === 'm' || v === 'g' || v === 'c' || v === 'p' || v === 'b') return v;
  } catch {
    // ignore storage errors
  }
  return 'b';
}

function applyPlannerModeView(view: 'b' | 'm' | 'g' | 'c' | 'p'): void {
  activePlannerModeView = view;
  try {
    window.localStorage.setItem(ACTIVE_PLANNER_MODE_STORAGE_KEY, view);
  } catch {
    // ignore storage errors
  }

  document.querySelectorAll<HTMLElement>('.planner-mode-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.modeView === view);
  });

  const grid = document.getElementById('planner-modes-grid');
  const cardB = document.getElementById('planner-mode-b-card');
  const cardM = document.getElementById('planner-mode-m-card');
  const cardG = document.getElementById('all-groupings-card');
  const cardMergedRanked = document.getElementById('merged-ranked-assets-card');
  const cardTopRated = document.getElementById('top-rated-assets-card');
  const cardFacePane = document.getElementById('face-recognition-pane-card');
  const cardHistFeat = document.getElementById('historical-featured-card');
  const cardC = document.getElementById('media-cleanup-card');
  const cardP = document.getElementById('people-directory-card');
  const cardPub = document.getElementById('published-memories-card');
  const cardFolders = document.getElementById('mode-m-folders-block');

  if (view === 'b') {
    closeIntakeDedupModal();
    closeCreateMomentModal();
    closePublishMomentModal();
    closeResolveDisjointModal();
    if (grid) {
      grid.style.display = 'grid';
      grid.classList.add('single-col');
    }
    if (cardB) cardB.style.display = 'flex';
    if (cardM) cardM.style.display = 'none';
    if (cardG) cardG.style.display = 'none';
    if (cardMergedRanked) cardMergedRanked.style.display = 'none';
    if (cardTopRated) cardTopRated.style.display = 'none';
    if (cardFacePane) cardFacePane.style.display = 'none';
    if (cardHistFeat) cardHistFeat.style.display = 'none';
    if (cardC) cardC.style.display = 'none';
    if (cardP) cardP.style.display = 'none';
    if (cardPub) cardPub.style.display = 'none';
    if (cardFolders) cardFolders.style.display = 'none';
    if (!modeBLoaded) {
      void fetchPlannerOverview(false, 'b');
    }
  } else if (view === 'm') {
    if (grid) {
      grid.style.display = 'grid';
      grid.classList.add('single-col');
    }
    if (cardB) cardB.style.display = 'none';
    if (cardM) cardM.style.display = 'flex';
    if (cardG) cardG.style.display = 'none';
    if (cardMergedRanked) cardMergedRanked.style.display = 'none';
    if (cardTopRated) cardTopRated.style.display = 'none';
    if (cardFacePane) cardFacePane.style.display = 'none';
    if (cardHistFeat) cardHistFeat.style.display = 'none';
    if (cardC) cardC.style.display = 'none';
    if (cardP) cardP.style.display = 'none';
    if (cardPub) cardPub.style.display = 'block';
    if (cardFolders) cardFolders.style.display = 'block';
    if (!modeMLoaded) {
      void fetchPlannerOverview(false, 'm');
    }
    if (!foldersLoaded) {
      void fetchMemoriesFolders();
    }
  } else if (view === 'g') {
    closeIntakeDedupModal();
    if (grid) grid.style.display = 'none';
    if (cardB) cardB.style.display = 'none';
    if (cardM) cardM.style.display = 'none';
    if (cardC) cardC.style.display = 'none';
    if (cardP) cardP.style.display = 'none';
    if (cardPub) cardPub.style.display = 'none';
    if (cardFolders) cardFolders.style.display = 'none';
    if (cardMergedRanked) cardMergedRanked.style.display = 'block';
    if (cardTopRated) cardTopRated.style.display = 'block';
    if (cardFacePane) cardFacePane.style.display = 'block';
    if (cardHistFeat) cardHistFeat.style.display = 'block';
    if (cardG) cardG.style.display = 'block';
    void refreshMergedRankedNextUnfeatured(false);
    void refreshTopRatedNextUnfeatured(false);
    void refreshFacePaneSummary(false);
    void refreshHistoricalFeaturedNextUnpublished(false);
    if (!isAllGroupingsLoaded()) {
      void fetchAllUnifiedGroupings(false);
    }
  } else if (view === 'c') {
    closeIntakeDedupModal();
    closeCreateMomentModal();
    closePublishMomentModal();
    closeResolveDisjointModal();
    if (grid) grid.style.display = 'none';
    if (cardG) cardG.style.display = 'none';
    if (cardMergedRanked) cardMergedRanked.style.display = 'none';
    if (cardTopRated) cardTopRated.style.display = 'none';
    if (cardFacePane) cardFacePane.style.display = 'none';
    if (cardHistFeat) cardHistFeat.style.display = 'none';
    if (cardPub) cardPub.style.display = 'none';
    if (cardFolders) cardFolders.style.display = 'none';
    if (cardP) cardP.style.display = 'none';
    if (cardC) {
      cardC.style.display = 'block';
    }
  } else if (view === 'p') {
    closeIntakeDedupModal();
    closeCreateMomentModal();
    closePublishMomentModal();
    closeResolveDisjointModal();
    if (grid) grid.style.display = 'none';
    if (cardB) cardB.style.display = 'none';
    if (cardM) cardM.style.display = 'none';
    if (cardG) cardG.style.display = 'none';
    if (cardMergedRanked) cardMergedRanked.style.display = 'none';
    if (cardTopRated) cardTopRated.style.display = 'none';
    if (cardFacePane) cardFacePane.style.display = 'none';
    if (cardHistFeat) cardHistFeat.style.display = 'none';
    if (cardPub) cardPub.style.display = 'none';
    if (cardFolders) cardFolders.style.display = 'none';
    if (cardC) cardC.style.display = 'none';
    if (cardP) cardP.style.display = 'block';
    if (!isPeopleDirectoryLoaded()) {
      void fetchPeopleDirectory(false);
    }
  }
}

export function setupPlannerOverview(onRefreshExecutor?: () => void, onRefreshMediaMetrics?: () => void): void {
  plannerRefreshExecutorCb = onRefreshExecutor;
  plannerRefreshMediaMetricsCb = onRefreshMediaMetrics;

  configurePhotosSyncLock({
    getActivePlannerModeView: () => activePlannerModeView,
    refreshExecutor: () => {
      if (plannerRefreshExecutorCb) plannerRefreshExecutorCb();
    },
  });

  setupPlannerModeB({
    renderPlannerPathsSummary,
  });

  setupPlannerModeM({
    renderPlannerPathsSummary,
    renderMomentTaggedBadge,
    computeExpectedCuratedStats,
    setFoldersLoaded: (loaded: boolean) => {
      foldersLoaded = loaded;
    },
  });

  setupUnassignedClusters({
    getPlannerOverviewData: () => plannerOverviewData,
    fetchPlannerOverview,
    ensureModeMStepExpanded,
    refreshModeMFull: () => refreshModeMFull(),
    renderModeMOverview,
  });

  setupPeopleDirectory();

  // Mode view tabs ([B] | [M] | [G] | [C] | [P])
  document.querySelectorAll<HTMLElement>('.planner-mode-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const view = (tab.dataset.modeView as 'b' | 'm' | 'g' | 'c' | 'p') || 'b';
      applyPlannerModeView(view);
    });
  });

  // Restore planner branch view after post-Apple-Photos reload or last saved localStorage selection
  const restoredReload = consumePostAppleReloadState();
  applyPlannerModeView(restoredReload ? restoredReload.modeView : loadSavedPlannerModeView());

  // Media-Intake Dedup & Ignore modal
  setupIntakeDedupModal({
    getActivePlannerModeView: () => activePlannerModeView,
    beginApplePhotosSyncLock,
    cancelApplePhotosSyncLock,
    finishApplePhotosActionSyncLock,
    refreshModeMFull: () => refreshModeMFull(),
  });

  document.getElementById('btn-refresh-planner-overview')?.addEventListener('click', () => {
    const btn = document.getElementById('btn-refresh-planner-overview') as HTMLButtonElement | null;
    if (activePlannerModeView === 'm') {
      void refreshModeMFull(btn);
    } else if (activePlannerModeView === 'g') {
      void fetchAllUnifiedGroupings(true);
    } else if (activePlannerModeView === 'b') {
      void fetchPlannerOverview(true, 'b');
    }
  });

  setupAllGroupingsListeners({
    openResolveDisjointModal,
    openPublishMomentModal,
    computeExpectedCuratedStats,
    fetchPlannerOverview,
    fetchMemoriesFolders,
    beginApplePhotosSyncLock,
    cancelApplePhotosSyncLock,
    renderMomentTaggedBadge,
    refreshMediaMetrics: () => { if (plannerRefreshMediaMetricsCb) plannerRefreshMediaMetricsCb(); },
  });

  document.getElementById('btn-refresh-unassigned-clusters')?.addEventListener('click', () => {
    const btn = document.getElementById('btn-refresh-unassigned-clusters') as HTMLButtonElement | null;
    setClustersSyncLock('idle');
    void refreshModeMFull(btn);
  });

  document.getElementById('btn-unlock-refresh-clusters-sync')?.addEventListener('click', () => {
    triggerPostSyncBrowserRefresh();
  });
  document.getElementById('btn-apple-sync-force-unlock')?.addEventListener('click', () => {
    triggerPostSyncBrowserRefresh();
  });
  document.getElementById('btn-apple-sync-start-bg')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-apple-sync-start-bg') as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Starting...';
    }
    try {
      await fetch('/api/media/bg-service/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start' })
      });
      if (plannerRefreshExecutorCb) plannerRefreshExecutorCb();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '▶ Start BG Service';
      }
    }
  });

  const wireStepToggle = (btnId: string, bodyId: string): void => {
    const btn = document.getElementById(btnId);
    btn?.addEventListener('click', () => {
      const bodyEl = document.getElementById(bodyId);
      if (!bodyEl) return;
      const collapsed = bodyEl.classList.toggle('collapsed');
      btn.textContent = collapsed ? '▾ Expand' : '▴ Collapse';
      btn.setAttribute('aria-expanded', String(!collapsed));
    });
  };
  wireStepToggle('btn-toggle-mode-m-step-1', 'mode-m-step-1-body');
  wireStepToggle('btn-toggle-mode-m-step-2', 'mode-m-step-2-body');
  wireStepToggle('btn-toggle-mode-m-cli-sim', 'mode-m-cli-sim-body');

  // Create Moment via AppleScript Modal wiring
  setupCreateMomentModal({
    getActivePlannerModeView: () => activePlannerModeView,
    getMemoriesFoldersData,
    beginApplePhotosSyncLock,
    cancelApplePhotosSyncLock,
    finishApplePhotosActionSyncLock,
    clearClusterSelection: (folder) => { clearClusterSelection(folder); },
    applyOptimisticClusterRemoval,
    refreshModeMFull: () => refreshModeMFull(),
    invalidateAllGroupingsCache,
    fetchAllUnifiedGroupings,
  });

  // Publish / Republish Moment Modal wiring
  setupPublishModal({
    createEmptyTaggingState,
    renderTaggingEngineCard,
    invalidateAllGroupingsCache,
    fetchPlannerOverview,
    fetchMemoriesFolders,
    fetchAllUnifiedGroupings,
    isModeGActive: () => activePlannerModeView === 'g',
    refreshMediaMetrics: () => { if (plannerRefreshMediaMetricsCb) plannerRefreshMediaMetricsCb(); },
    buildTagListFromSuggestion,
    saveMomentTagsForState,
    beginApplePhotosSyncLock,
    cancelApplePhotosSyncLock,
  });
  setupDisjointModal({
    computeExpectedCuratedStats,
    getAllGroupingsData,
    invalidateAllGroupingsCache,
    fetchAllUnifiedGroupings,
    fetchPlannerOverview,
    fetchMemoriesFolders,
    isModeGActive: () => activePlannerModeView === 'g',
    refreshMediaMetrics: () => { if (plannerRefreshMediaMetricsCb) plannerRefreshMediaMetricsCb(); },
    beginApplePhotosSyncLock,
    finishApplePhotosActionSyncLock,
    cancelApplePhotosSyncLock,
    getPublishTagState,
    clearPublishTagsDirty,
    onOptimisticClusterRemoval: (removedIds: Set<string>, momentName: string) => {
      applyOptimisticClusterRemoval(removedIds);
      clearClusterSelection(momentName);
    },
    stopPhotosUploadProgressPolling,
  });
  setupSplitSubeventsModal({
    createEmptyTaggingState,
    renderTaggingEngineCard,
    addTagToEngineState,
    composeMomentNameFromTags,
    computeExpectedCuratedStats,
    openResolveDisjointModal,
    refreshGroupings: () => void fetchAllUnifiedGroupings(true),
    refreshMediaMetrics: () => { if (plannerRefreshMediaMetricsCb) plannerRefreshMediaMetricsCb(); },
    invalidateAndRefreshAfterSubeventChange: async (clearSelected: boolean) => {
      invalidateAllGroupingsCache(clearSelected);
      await Promise.all([
        fetchPlannerOverview(true, 'm'),
        fetchMemoriesFolders(),
        ...(activePlannerModeView === 'g' ? [fetchAllUnifiedGroupings(true)] : []),
      ]);
    },
    beginApplePhotosSyncLock,
    finishApplePhotosSyncLock: finishApplePhotosActionSyncLock,
    cancelApplePhotosSyncLock,
  });
  let msDialogMonth = '';
  let msDialogSourceStep: 'step2' | 'step3' = 'step3';
  let msDialogQueueBlocked = false;
  let msDialogActionPending = false;

  const setMsDialogOpen = (open: boolean) => {
    const modal = document.getElementById('modal-month-selection-detail');
    if (modal) modal.classList.toggle('open', open);
  };

  const renderMsDialogBody = (data: AppleMonthSelectionDetailResponse) => {
    const ms = data.month_selection;
    const badgeEl = document.getElementById('ms-detail-status-badge');
    const bannerEl = document.getElementById('ms-detail-banner');
    const metaEl = document.getElementById('ms-detail-meta');
    const liveEl = document.getElementById('ms-detail-live-box');
    const assetsHeadEl = document.getElementById('ms-detail-assets-heading');
    const syncNoteEl = document.getElementById('ms-detail-sync-note');
    const assetsListEl = document.getElementById('ms-detail-assets-list');
    const btnClose = document.getElementById('btn-ms-detail-close');
    const btnCreateEmpty = document.getElementById('btn-ms-detail-create-empty') as HTMLButtonElement | null;
    const btnQueueReady = document.getElementById('btn-ms-detail-queue-ready');
    const btnOverride = document.getElementById('btn-ms-detail-override');

    if (badgeEl) {
      badgeEl.className = `badge badge-xs font-mono ${ms.ready ? 'badge-green' : ms.exists ? 'badge-amber' : 'badge-red'
        }`;
      const albLabel = ms.matched_album_name || ms.expected_album;
      badgeEl.textContent = ms.ready
        ? `✓ Ready (${ms.asset_count})`
        : ms.exists
          ? `⚠️ ${albLabel} Folder is empty`
          : `⚠️ Missing Album`;
    }

    if (bannerEl) {
      if (!ms.ready) {
        bannerEl.style.display = 'block';
        const isStep3Block = msDialogSourceStep === 'step3' || msDialogQueueBlocked || data.status_code === '500' || data.status_code === '550';
        bannerEl.style.borderColor = isStep3Block ? 'rgba(239, 68, 68, 0.45)' : 'rgba(245, 158, 11, 0.45)';
        bannerEl.style.background = isStep3Block ? 'rgba(239, 68, 68, 0.1)' : 'rgba(245, 158, 11, 0.1)';
        bannerEl.style.color = isStep3Block ? '#fecaca' : '#fde68a';
        const problemText = ms.exists
          ? `Album <code>${escapeHtml(ms.matched_album_name || ms.expected_album)}</code> exists under <code>Apple Photos Month Selection</code>, but currently has <strong>0 assets</strong>.`
          : `Album <code>${escapeHtml(ms.expected_album)}</code> was <strong>not found</strong> under <code>Media Organizer on LaCie / Apple Photos Month Selection</code>.`;
        bannerEl.innerHTML = `
          <div><strong>${msDialogQueueBlocked ? '🚫 Step 3 Queue Blocked' : '⚠️ Apple Photos Month Selection Incomplete'}:</strong> ${problemText}</div>
          <div style="margin-top: 0.35rem; opacity: 0.92;">
            Why Step 3 blocks: assets in <strong>Apple Photos Month Selection</strong> receive the <code>+0.15</code> ranking boost before Google Favorites pull &amp; AI ranking (Stage 600). Creating and populating <code>${escapeHtml(ms.expected_album)}</code> in Apple Photos is a one-step action that unlocks this batch and prevents unexpected lower-tier photos from surfacing later.
          </div>
        `;
      } else {
        bannerEl.style.display = 'block';
        bannerEl.style.borderColor = 'rgba(16, 185, 129, 0.4)';
        bannerEl.style.background = 'rgba(16, 185, 129, 0.09)';
        bannerEl.style.color = '#a7f3d0';
        bannerEl.innerHTML = `✅ <strong>Unlocked &amp; Ready:</strong> Album <code>${escapeHtml(
          ms.matched_album_name || ms.expected_album
        )}</code> exists with <strong>${ms.asset_count}</strong> asset(s) synced.`;
      }
    }

    if (metaEl) {
      metaEl.innerHTML = `
        <div><span class="text-muted">Batch / Stage:</span> <strong class="font-mono">${escapeHtml(data.month)}</strong> · <span class="badge badge-xs badge-outline font-mono">${escapeHtml(data.status_code)}</span></div>
        <div><span class="text-muted">Batch Assets:</span> <strong class="font-mono">${(data.batch_assets_count || 0).toLocaleString()}</strong> (flagged: <strong class="font-mono">${ms.batch_selected_count || 0}</strong>)</div>
        <div style="grid-column: 1 / -1;"><span class="text-muted">Expected Path:</span> <code style="word-break: break-word;">${escapeHtml(data.expected_path)}</code></div>
      `;
    }

    if (liveEl) {
      if (data.live_photos_app && data.live_photos_app.checked) {
        liveEl.style.display = 'block';
        if (data.live_photos_app.error) {
          liveEl.style.borderColor = 'rgba(245, 158, 11, 0.4)';
          liveEl.style.background = 'rgba(245, 158, 11, 0.1)';
          liveEl.style.color = '#fde68a';
          liveEl.innerHTML = `⚠️ <strong>Live Apple Photos Check:</strong> ${escapeHtml(data.live_photos_app.error)}`;
        } else if (data.live_photos_app.exists && data.live_photos_app.count > 0) {
          liveEl.style.borderColor = 'rgba(16, 185, 129, 0.4)';
          liveEl.style.background = 'rgba(16, 185, 129, 0.1)';
          liveEl.style.color = '#a7f3d0';
          liveEl.innerHTML = ms.ready
            ? `📸 <strong>Live Photos.app Check:</strong> Found <code>${escapeHtml(data.live_photos_app.matched_name || ms.expected_album)}</code> (${data.live_photos_app.count} item(s)) — matches synced DB.`
            : `📸 <strong>Live Photos.app Check:</strong> Found <code>${escapeHtml(data.live_photos_app.matched_name || ms.expected_album)}</code> (${data.live_photos_app.count} item(s)) in Apple Photos! Wait for <strong>Background DB Copy &amp; Sync</strong> to refresh <code>media_organizer.db</code>, then click Re-check.`;
        } else if (data.live_photos_app.exists) {
          liveEl.style.borderColor = 'rgba(245, 158, 11, 0.4)';
          liveEl.style.background = 'rgba(245, 158, 11, 0.1)';
          liveEl.style.color = '#fde68a';
          liveEl.innerHTML = `📸 <strong>Live Photos.app Check:</strong> Album <code>${escapeHtml(data.live_photos_app.matched_name || ms.expected_album)}</code> exists in Photos.app with <strong>0 items</strong>.`;
        } else {
          liveEl.style.borderColor = 'rgba(239, 68, 68, 0.4)';
          liveEl.style.background = 'rgba(239, 68, 68, 0.08)';
          liveEl.style.color = '#fecaca';
          liveEl.innerHTML = `📸 <strong>Live Photos.app Check:</strong> Album <code>${escapeHtml(ms.expected_album)}</code> is still missing in Photos.app.`;
        }
      } else {
        liveEl.style.display = 'none';
      }
    }

    if (assetsHeadEl) {
      assetsHeadEl.textContent = `Album Assets (${data.assets.length})`;
    }
    if (syncNoteEl) {
      syncNoteEl.textContent = data.db_synced_at_utc ? `DB album sync: ${data.db_synced_at_utc} UTC` : '';
    }
    if (assetsListEl) {
      if (!data.assets.length) {
        assetsListEl.innerHTML = `<div class="text-muted font-mono" style="grid-column: 1 / -1; font-size: 0.72rem; padding: 0.4rem 0;">No synced assets recorded in this Month Selection album yet.</div>`;
      } else {
        assetsListEl.innerHTML = data.assets
          .map(a => {
            const thumb = `/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}`;
            return `
            <div style="display: flex; align-items: center; gap: 0.45rem; padding: 0.32rem; border-radius: 6px; background: rgba(255,255,255,0.03); border: 1px solid rgba(148,163,184,0.14);">
              <img src="${thumb}" alt="" style="width: 36px; height: 36px; object-fit: cover; border-radius: 4px; flex-shrink: 0; background: #0f172a;" loading="lazy" />
              <div style="min-width: 0; flex: 1;">
                <div class="font-mono" style="font-size: 0.68rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
                <div class="font-mono text-muted" style="font-size: 0.63rem;">${escapeHtml((a.date_created_utc || '').slice(0, 10))} · ★ ${a.score_normalized.toFixed(3)}</div>
              </div>
            </div>`;
          })
          .join('');
      }
    }

    const isStage500 = data.status_code === '500' || data.status_code === '550' || msDialogSourceStep === 'step3';
    if (btnClose) {
      btnClose.textContent = !ms.ready && isStage500 && msDialogQueueBlocked ? 'Close (Keep Blocked)' : 'Close';
    }
    if (btnCreateEmpty) {
      btnCreateEmpty.style.display = !ms.exists ? 'inline-flex' : 'none';
      btnCreateEmpty.dataset.expectedAlbum = ms.expected_album || data.month;
      btnCreateEmpty.textContent = `📁 Create Empty "${ms.expected_album || data.month}" Folder`;
    }
    if (btnQueueReady) {
      btnQueueReady.style.display = ms.ready && isStage500 && !data.in_queue ? 'inline-flex' : 'none';
    }
    if (btnOverride) {
      btnOverride.style.display = !ms.ready && isStage500 && !data.in_queue ? 'inline-flex' : 'none';
    }
  };

  const loadMonthSelectionDialogData = async (month: string, live = false) => {
    const titleEl = document.getElementById('ms-detail-title');
    const badgeEl = document.getElementById('ms-detail-status-badge');
    const statusEl = document.getElementById('ms-detail-action-status');
    const metaEl = document.getElementById('ms-detail-meta');
    const assetsListEl = document.getElementById('ms-detail-assets-list');
    if (titleEl) titleEl.textContent = `📅 Apple Photos Month Selection · ${month}`;
    if (badgeEl) {
      badgeEl.className = 'badge badge-xs badge-outline font-mono';
      badgeEl.textContent = live ? 'Checking Photos.app...' : 'Loading...';
    }
    if (statusEl) {
      statusEl.style.display = 'none';
      statusEl.innerHTML = '';
    }
    if (!live && metaEl) metaEl.innerHTML = '<div class="text-muted font-mono">Checking database...</div>';
    if (!live && assetsListEl) assetsListEl.innerHTML = '';

    try {
      const qs = new URLSearchParams({ month, live: live ? 'true' : 'false' });
      const res = await fetch(`/api/media/planner/month-selection-detail?${qs.toString()}`);
      const data: AppleMonthSelectionDetailResponse = await res.json();
      if (!data.ok) {
        if (statusEl) {
          statusEl.style.display = 'block';
          statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || 'Failed to inspect Month Selection album')}</span>`;
        }
        return;
      }
      renderMsDialogBody(data);
      if (live) {
        await fetchPlannerOverview(true, 'b');
      }
    } catch (err: any) {
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
      }
    }
  };

  window.openMonthSelectionDialog = async function (
    month: string,
    opts?: { sourceStep?: 'step2' | 'step3'; queueBlocked?: boolean }
  ): Promise<void> {
    msDialogMonth = month;
    msDialogSourceStep = opts?.sourceStep || 'step3';
    msDialogQueueBlocked = Boolean(opts?.queueBlocked);
    setMsDialogOpen(true);
    await loadMonthSelectionDialogData(month, false);
  };

  window.createEmptyMonthSelectionFolder = async function (
    month: string,
    expectedAlbum?: string
  ): Promise<void> {
    if (msDialogActionPending) return;
    msDialogActionPending = true;
    const label = expectedAlbum || month;
    setMsDialogOpen(false);
    beginApplePhotosSyncLock(
      `🍎 Creating empty "${label}" folder in Apple Photos Month Selection — UI paused until sync…`
    );
    try {
      const res = await fetch('/api/media/planner/month-selection/create-empty', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month })
      });
      const data = await res.json();
      if (!data.ok) {
        cancelApplePhotosSyncLock();
        alert(`Failed to create Apple Photos folder: ${data.error || 'Unknown error'}`);
        return;
      }
      finishApplePhotosActionSyncLock(
        `✅ ${data.message || `Created '${label}' in Apple Photos`}. Waiting for Background DB Sync to refresh and reload UI…`
      );
      await fetchPlannerOverview(true, 'b');
    } catch (err: any) {
      cancelApplePhotosSyncLock();
      alert(`Network error creating folder: ${err?.message || 'Unknown error'}`);
    } finally {
      msDialogActionPending = false;
    }
  };

  document.getElementById('btn-ms-detail-create-empty')?.addEventListener('click', async e => {
    if (!msDialogMonth) return;
    const btn = e.currentTarget as HTMLButtonElement;
    await window.createEmptyMonthSelectionFolder(msDialogMonth, btn.dataset.expectedAlbum);
  });

  document.querySelectorAll('.btn-close-ms-detail-modal').forEach(btn => {
    btn.addEventListener('click', () => setMsDialogOpen(false));
  });
  document.getElementById('btn-ms-detail-recheck')?.addEventListener('click', async () => {
    if (!msDialogMonth || msDialogActionPending) return;
    msDialogActionPending = true;
    try {
      await loadMonthSelectionDialogData(msDialogMonth, true);
    } finally {
      msDialogActionPending = false;
    }
  });
  document.getElementById('btn-ms-detail-queue-ready')?.addEventListener('click', async () => {
    if (!msDialogMonth || msDialogActionPending) return;
    msDialogActionPending = true;
    try {
      await window.runPlannerBatchAction(msDialogMonth, 'queue', false);
      setMsDialogOpen(false);
    } finally {
      msDialogActionPending = false;
    }
  });
  document.getElementById('btn-ms-detail-override')?.addEventListener('click', async () => {
    if (!msDialogMonth || msDialogActionPending) return;
    const statusEl = document.getElementById('ms-detail-action-status');
    msDialogActionPending = true;
    try {
      await window.runPlannerBatchAction(msDialogMonth, 'queue', true);
      setMsDialogOpen(false);
    } catch (err: any) {
      if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(err?.message || 'Failed to override')}</span>`;
      }
    } finally {
      msDialogActionPending = false;
    }
  });

  window.runPlannerBatchAction = async function (
    month: string,
    action: string,
    confirmMissingMonthSelection = false
  ): Promise<void> {
    try {
      const res = await fetch('/api/media/planner/batch-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          month,
          action,
          confirm_missing_month_selection: confirmMissingMonthSelection
        })
      });
      const data = await res.json();
      if (!data.ok && data.requires_confirmation && !confirmMissingMonthSelection) {
        await window.openMonthSelectionDialog(month, {
          sourceStep: 'step3',
          queueBlocked: true
        });
        return;
      }
      if (!data.ok) {
        alert(`Action failed: ${data.error || 'Unknown error'}`);
        return;
      }
      await fetchPlannerOverview(true, 'b');
      if (onRefreshExecutor) onRefreshExecutor();
    } catch (err: any) {
      console.error('Error running planner batch action:', err);
      alert(`Network error: ${err.message || 'Unknown error'}`);
    }
  };

  document.getElementById('btn-mode-b-return-all-400')?.addEventListener('click', async e => {
    const btn = e.currentTarget as HTMLButtonElement;
    const months = (btn.dataset.months || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (!months.length) return;
    if (
      !window.confirm(
        `Return all ${months.length} Step 3 batch(es) (${months.join(', ')}) back to Step 2 (status 400 · Google curation incomplete) and remove from active queue if queued?`
      )
    ) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await fetch('/api/media/planner/batch-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month: months[0], months, action: 'demote_400' })
      });
      const data = await res.json();
      if (!data.ok) {
        alert(`Action failed: ${data.error || 'Unknown error'}`);
        return;
      }
      await fetchPlannerOverview(true, 'b');
      if (onRefreshExecutor) onRefreshExecutor();
    } catch (err: any) {
      alert(`Network error: ${err.message || 'Unknown error'}`);
    } finally {
      btn.disabled = false;
    }
  });

  // Load initial Mode [B] Batch Management overview only when starting on [B]
  if (activePlannerModeView === 'b' && !modeBLoaded) {
    void fetchPlannerOverview(false, 'b');
  }
}

const queuedPlannerFetchByMode: Partial<Record<PlannerModeTarget, Promise<void>>> = {};

export async function fetchPlannerOverview(force = false, targetMode?: PlannerModeTarget): Promise<void> {
  if (!targetMode && (activePlannerModeView === 'c' || activePlannerModeView === 'g')) {
    if (force) {
      modeBLoaded = false;
      modeMLoaded = false;
      foldersLoaded = false;
      if (activePlannerModeView === 'g') {
        await fetchAllUnifiedGroupings(true);
      } else {
        setAllGroupingsLoaded(false);
      }
    }
    return;
  }
  const mode: PlannerModeTarget = targetMode || (activePlannerModeView === 'm' ? 'm' : 'b');
  if (force) {
    if (mode === 'b') {
      modeMLoaded = false;
      foldersLoaded = false;
    } else if (mode === 'm') {
      modeBLoaded = false;
    }
  }

  const inFlight = activePlannerFetchByMode[mode];
  if (inFlight) {
    if (!force) {
      return inFlight;
    }
    pendingPlannerRefreshByMode[mode] = true;
    if (!queuedPlannerFetchByMode[mode]) {
      queuedPlannerFetchByMode[mode] = inFlight
        .catch(() => { })
        .then(() => {
          delete queuedPlannerFetchByMode[mode];
          pendingPlannerRefreshByMode[mode] = false;
          return fetchPlannerOverview(true, mode);
        });
    }
    return queuedPlannerFetchByMode[mode];
  }

  const runPromise = (async () => {
    try {
      const bust = force ? `&_t=${Date.now()}` : '';
      const res = await fetch(`/api/media/planner-overview?mode=${encodeURIComponent(mode)}${bust}`, {
        cache: 'no-store'
      });
      const data: PlannerOverviewResponse = await res.json();

      if (!data.connected) return;
      plannerOverviewData = {
        connected: data.connected,
        mode: data.mode || mode,
        mode_b: data.mode_b ?? plannerOverviewData?.mode_b ?? null,
        mode_m: data.mode_m ?? plannerOverviewData?.mode_m ?? null,
      };

      const nowStr = new Date().toLocaleTimeString();
      const updatedEl = document.getElementById('planner-overview-updated');
      if (updatedEl) {
        updatedEl.textContent = `Updated: ${nowStr}`;
      }
      if (data.mode_m) {
        setClustersLastUpdatedTime(nowStr);
        renderClustersSyncUI();
      }

      if (data.mode_b) {
        modeBLoaded = true;
        renderModeBOverview(data.mode_b as PlannerModeB);
      }
      if (data.mode_m) {
        modeMLoaded = true;
        renderModeMOverview(data.mode_m as PlannerModeM);
      }
    } catch (err) {
      console.error(`Error fetching planner overview (${mode}):`, err);
    } finally {
      delete activePlannerFetchByMode[mode];
      if (pendingPlannerRefreshByMode[mode] && !queuedPlannerFetchByMode[mode]) {
        pendingPlannerRefreshByMode[mode] = false;
        void fetchPlannerOverview(false, mode);
      }
    }
  })();

  activePlannerFetchByMode[mode] = runPromise;
  return runPromise;
}

export interface PlannerPathFocusItem {
  containerId: string;
  itemName: string;
  isCluster?: boolean;
}

export interface PlannerPathCard {
  num: string;
  numTone: 'blue' | 'amber' | 'purple' | 'green';
  title: string;
  badgeText: string;
  badgeClass: string;
  badgeTitle?: string;
  description: string;
  footerMeta: string;
  targetId: string;
  linkLabel: string;
  active: boolean;
  focusItem?: PlannerPathFocusItem;
}

const MODE_M_COLLAPSIBLE_STEPS: Record<string, { bodyId: string; btnId: string }> = {
  'mode-m-step-1': { bodyId: 'mode-m-step-1-body', btnId: 'btn-toggle-mode-m-step-1' },
  'mode-m-step-2': { bodyId: 'mode-m-step-2-body', btnId: 'btn-toggle-mode-m-step-2' }
};

function ensureModeMStepExpanded(stepId: string): void {
  const cfg = MODE_M_COLLAPSIBLE_STEPS[stepId];
  if (!cfg) return;
  const bodyEl = document.getElementById(cfg.bodyId);
  const toggleBtn = document.getElementById(cfg.btnId);
  if (bodyEl?.classList.contains('collapsed')) {
    bodyEl.classList.remove('collapsed');
    if (toggleBtn) {
      toggleBtn.textContent = '▴ Collapse';
      toggleBtn.setAttribute('aria-expanded', 'true');
    }
  }
}

function jumpToPlannerStep(targetId: string): void {
  const el = document.getElementById(targetId);
  if (!el) return;
  ensureModeMStepExpanded(targetId);
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.add('subblock-highlight');
  window.setTimeout(() => el.classList.remove('subblock-highlight'), 2000);
}

function focusPlannerPathItem(focus: PlannerPathFocusItem | undefined, fallbackTargetId: string): void {
  ensureModeMStepExpanded(fallbackTargetId);
  if (focus?.isCluster && focus.itemName) {
    jumpToUnassignedCluster(focus.itemName);
    return;
  }
  if (focus?.containerId && focus.itemName) {
    const container = document.getElementById(focus.containerId);
    if (container) {
      const targetName = focus.itemName.trim().toLowerCase();
      const children = Array.from(container.querySelectorAll<HTMLElement>('[data-moment-name]'));
      const matched = children.find(el => (el.dataset.momentName || '').trim().toLowerCase() === targetName);
      if (matched) {
        matched.scrollIntoView({ behavior: 'smooth', block: 'center' });
        matched.classList.add('planner-item-highlight');
        window.setTimeout(() => matched.classList.remove('planner-item-highlight'), 2200);
        return;
      }
    }
  }
  jumpToPlannerStep(fallbackTargetId);
}

function renderPlannerPathsSummary(containerId: string, paths: PlannerPathCard[]): void {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = paths
    .map((p, idx) => {
      const toneClass = `num-${p.numTone}`;
      const stateClass = p.active ? 'path-active' : 'path-muted';
      const titleAttr = p.badgeTitle ? ` title="${escapeHtml(p.badgeTitle)}"` : '';
      const badgeEl = p.focusItem
        ? `<button type="button" class="badge badge-xs ${p.badgeClass} font-mono planner-path-badge-link" data-path-focus-idx="${idx}"${titleAttr}>${escapeHtml(p.badgeText)}</button>`
        : `<span class="badge badge-xs ${p.badgeClass} font-mono"${titleAttr}>${escapeHtml(p.badgeText)}</span>`;
      return `
        <div class="planner-path-card ${stateClass}">
          <div>
            <div class="planner-path-card-head">
              <div class="planner-path-card-title-row">
                <span class="planner-path-num ${toneClass}">${escapeHtml(p.num)}</span>
                <span class="planner-path-title">${escapeHtml(p.title)}</span>
              </div>
              ${badgeEl}
            </div>
            <p class="planner-path-desc" style="margin-top: 0.4rem;">${escapeHtml(p.description)}</p>
          </div>
          <div class="planner-path-footer">
            <span class="font-mono text-muted" style="font-size: 0.67rem;">${escapeHtml(p.footerMeta)}</span>
            <a href="#${escapeHtml(p.targetId)}" class="planner-path-jump-link" data-jump-step="${escapeHtml(p.targetId)}" data-path-focus-idx="${idx}">${escapeHtml(p.linkLabel)}</a>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll<HTMLElement>('[data-path-focus-idx]').forEach(el => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const idx = Number(el.dataset.pathFocusIdx ?? -1);
      const card = paths[idx];
      if (!card) return;
      focusPlannerPathItem(card.focusItem, card.targetId);
    });
  });
}

export function renderMomentTaggedBadge(
  isTagged?: boolean,
  paradigmConfirmed?: boolean,
  tagSummary?: string,
  extraLabel = ''
): string {
  if (!isTagged) return '';
  const cls = paradigmConfirmed ? 'badge-green' : 'badge-purple';
  const label = paradigmConfirmed
    ? `✓ Tagged${extraLabel ? ` · ${extraLabel}` : ''}`
    : `🏷️ Tagged${extraLabel ? ` · ${extraLabel}` : ''}`;
  const titleParts: string[] = [];
  if (paradigmConfirmed) {
    titleParts.push('Passed New Tagging Paradigm');
  } else {
    titleParts.push('Tags saved in DB');
  }
  if (tagSummary) titleParts.push(tagSummary);
  return `<span class="badge badge-xs ${cls} font-mono" style="margin-left: 0.35rem;" title="${escapeHtml(titleParts.join(' — '))}">${escapeHtml(label)}</span>`;
}

function computeExpectedCuratedStats(totalCount: number): { expected: number; lnRaw: number } {
  if (!totalCount || totalCount <= 0) return { expected: 0, lnRaw: 0 };
  const lnRaw = Math.log(Math.max(1, totalCount));
  const expected = Math.min(totalCount, Math.max(1, Math.round(lnRaw)));
  return { expected, lnRaw };
}

async function refreshModeMFull(triggerBtn?: HTMLButtonElement | null): Promise<void> {
  const prevText = triggerBtn?.textContent || '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '🔄 Refreshing...';
  }
  try {
    await Promise.all([fetchMemoriesFolders(), fetchPlannerOverview(true, 'm')]);
    if (plannerRefreshExecutorCb) plannerRefreshExecutorCb();
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevText;
    }
  }
}




