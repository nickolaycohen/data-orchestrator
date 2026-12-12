// ==========================================================================
// Planner Mode Overview: [B] Batch Management | [M] Moments Organizer
// ==========================================================================

import type {
  AppleMonthSelectionDetailResponse,
  ArchiveLegacyShutterflyResponse,
  BatchDeviceSummary,
  CliStep2ConsoleMomentRow,
  CliStep2PendingPublishingRow,
  CliStep2Simulation,
  CreateMomentResponse,
  CreateSubeventResponse,
  DisjointDetailAsset,
  DisjointDetailResponse,
  DisjointNameSuggestion,
  MemoriesFolderItem,
  MemoriesFoldersResponse,
  ModeMDedupApplyResponse,
  AllGroupingsResponse,
  GroupingAssetsResponse,
  ModeMDedupDuplicate,
  ModeMDedupPreviewResponse,
  MomentAssetsPreviewResponse,
  MomentTagItem,
  MomentTagSessionSummary,
  PlannerBatchCandidate,
  PlannerModeB,
  PlannerModeM,
  PlannerOverviewResponse,
  PhotosUploadProgressResponse,
  PublishMomentAssetItem,
  PublishMomentInfoResponse,
  PublishMomentResponse,
  RemoveMomentAssetsResponse,
  ResolveDisjointResponse,
  SaveMomentTagsResponse,
  SearchMomentItem,
  SearchMomentsResponse,
  SubeventSectionAssetItem,
  SubeventSuggestionSection,
  SubeventSuggestionsResponse,
  TagCatalogItem,
  TagLookupResponse,
  TimeframeDeviceAssetItem,
  TimeframeDevicesResponse,
  UnifiedGroupingAssetItem,
  UnifiedGroupingItem
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml, formatBytes, formatDuration } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { fetchPeopleDirectory, isPeopleDirectoryLoaded, setupPeopleDirectory } from './peopleDirectory.ts';
import { openSplitSubeventsModal, setupSplitSubeventsModal } from './splitSubeventsModal.ts';
import { clearPublishTagsDirty, closePublishMomentModal, getPublishTagState, openPublishMomentModal, setupPublishModal } from './publishModal.ts';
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

let plannerOverviewData: PlannerOverviewResponse | null = null;
type PlannerModeTarget = 'b' | 'm' | 'all';
const activePlannerFetchByMode: Partial<Record<PlannerModeTarget, Promise<void>>> = {};
const pendingPlannerRefreshByMode: Partial<Record<PlannerModeTarget, boolean>> = {};
let activePlannerModeView: 'b' | 'm' | 'g' | 'c' | 'p' = 'b';
let modeBLoaded = false;
let modeMLoaded = false;
let foldersLoaded = false;
let unassignedSortMode: 'size' | 'score' | 'date' = 'size';
let unassignedSearchQuery = '';
const expandedUnassignedFolders = new Set<string>();
const clusterPreviewAssetIds = new Map<string, string[]>();
const clusterAssetSelection = new Map<string, Set<string>>();
let dedupPreviewData: ModeMDedupPreviewResponse | null = null;
const selectedDedupAssetIds = new Set<string>();
let isRunningDedupPreview = false;
let isApplyingDedupIgnore = false;
let plannerRefreshExecutorCb: (() => void) | undefined;
let plannerRefreshMediaMetricsCb: (() => void) | undefined;

let memoriesFoldersScope: 'moments' | 'curated' | 'to_be_curated' | 'folders' | 'all' = 'moments';
let memoriesFoldersQuery = '';
let memoriesFoldersSort: 'name' | 'recent' | 'assets' = 'name';
let memoriesFoldersData: MemoriesFoldersResponse | null = null;
let memoriesFoldersCollapsed = false;
let memoriesFoldersSearchTimer: number | null = null;
let cliStep2bCollapsed = false;
const collapsedCliStep2bBuckets = new Set<string>();

interface CreateMomentContext {
  sourceClusterFolder?: string;
  uniqueAssetIds: string[];
  allAssetIds: string[];
  duplicateCount: number;
}
let createMomentCtx: CreateMomentContext = { uniqueAssetIds: [], allAssetIds: [], duplicateCount: 0 };
let isSubmittingCreateMoment = false;
let createMomentCompleted = false;
let createMomentCheckTimer: number | null = null;
let groupingRulesPanelCollapsed = true;
let isUpdatingGroupingRules = false;

type ClustersSyncLockMode = 'idle' | 'running' | 'awaiting' | 'reloading';
let clustersSyncLockMode: ClustersSyncLockMode = 'idle';
let clustersSyncLockMessage = '';
let clustersLastUpdatedTime = '';
let appleSyncBaselineRefreshUtc = '';
let appleSyncAwaitingSinceMs = 0;
let appleSyncPollInterval: ReturnType<typeof setInterval> | null = null;
let latestBgSyncStateInfo: {
  isRunning: boolean;
  syncState: string;
  latestRefreshUtc: string;
} = { isRunning: false, syncState: 'UNKNOWN', latestRefreshUtc: '' };

const POST_APPLE_RELOAD_STORAGE_KEY = 'agy_post_apple_reload_state';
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

function savePostAppleReloadState(): void {
  try {
    const activeTab = document.querySelector<HTMLElement>('.nav-tab.active')?.dataset.tab || 'media';
    window.sessionStorage.setItem(
      POST_APPLE_RELOAD_STORAGE_KEY,
      JSON.stringify({
        tab: activeTab,
        modeView: activePlannerModeView,
        at: Date.now()
      })
    );
  } catch {
    // ignore storage errors
  }
}

let cachedPostAppleReloadState: { tab: string; modeView: 'b' | 'm' | 'g' | 'c' } | null | undefined;

export function consumePostAppleReloadState(): { tab: string; modeView: 'b' | 'm' | 'g' | 'c' } | null {
  if (cachedPostAppleReloadState !== undefined) {
    return cachedPostAppleReloadState;
  }
  try {
    const raw = window.sessionStorage.getItem(POST_APPLE_RELOAD_STORAGE_KEY);
    if (!raw) {
      cachedPostAppleReloadState = null;
      return null;
    }
    window.sessionStorage.removeItem(POST_APPLE_RELOAD_STORAGE_KEY);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.at !== 'number' || Date.now() - parsed.at > 45000) {
      cachedPostAppleReloadState = null;
      return null;
    }
    const modeView =
      parsed.modeView === 'm' || parsed.modeView === 'g' || parsed.modeView === 'c' ? parsed.modeView : 'b';
    const tab = typeof parsed.tab === 'string' && parsed.tab ? parsed.tab : 'media';
    cachedPostAppleReloadState = { tab, modeView };
    return cachedPostAppleReloadState;
  } catch {
    cachedPostAppleReloadState = null;
    return null;
  }
}

function ensureAppleSyncFastPolling(active: boolean): void {
  if (active) {
    if (!appleSyncPollInterval) {
      appleSyncPollInterval = setInterval(() => {
        if (plannerRefreshExecutorCb) plannerRefreshExecutorCb();
      }, 2500);
    }
  } else if (appleSyncPollInterval) {
    clearInterval(appleSyncPollInterval);
    appleSyncPollInterval = null;
  }
}

function triggerPostSyncBrowserRefresh(): void {
  clustersSyncLockMode = 'reloading';
  clustersSyncLockMessage =
    '✅ Background DB Copy & Sync complete — re-enabling UI and refreshing browser…';
  ensureAppleSyncFastPolling(false);
  renderClustersSyncUI();
  savePostAppleReloadState();
  window.setTimeout(() => {
    setClustersSyncLock('idle');
    window.location.reload();
  }, 450);
}

function formatClusterDbSyncShort(utcStr: string): string {
  const s = (utcStr || '').trim();
  if (!s || s === '—') return '';
  const m = s.match(/(\d{2}:\d{2})(?::\d{2})?/);
  return m ? `DB ${m[1]} UTC` : `DB ${s.slice(0, 16)}`;
}

function renderClustersSyncUI(): void {
  const tabMediaEl = document.getElementById('tab-media');
  const globalBannerEl = document.getElementById('apple-photos-sync-banner');
  const globalTextEl = document.getElementById('apple-photos-sync-banner-text');
  const globalPillEl = document.getElementById('apple-photos-sync-pill');
  const btnStartBg = document.getElementById('btn-apple-sync-start-bg');
  const sectionEl = document.getElementById('mode-m-unassigned-section');
  const bannerEl = document.getElementById('mode-m-clusters-sync-banner');
  const bannerTextEl = document.getElementById('mode-m-clusters-sync-banner-text');
  const badgeEl = document.getElementById('mode-m-clusters-updated-badge');

  const isLocked = clustersSyncLockMode !== 'idle' && clustersSyncLockMode !== 'reloading';
  tabMediaEl?.classList.toggle('apple-photos-workspace-locked', isLocked);
  sectionEl?.classList.toggle('clusters-awaiting-sync', isLocked);

  const showBanner = clustersSyncLockMode !== 'idle';
  if (globalBannerEl) {
    globalBannerEl.style.display = showBanner ? 'flex' : 'none';
  }
  if (bannerEl) {
    bannerEl.style.display = showBanner ? 'flex' : 'none';
  }

  let statusMsg = clustersSyncLockMessage;
  if (clustersSyncLockMode === 'running') {
    statusMsg =
      clustersSyncLockMessage ||
      'Running Apple Photos update — UI is grayed out until update and Background DB Sync complete…';
  } else if (clustersSyncLockMode === 'awaiting') {
    if (!latestBgSyncStateInfo.isRunning) {
      statusMsg =
        '⚠️ Apple Photos updated, but Background DB Copy & Sync Service is stopped — start the service or click Force Refresh & Unlock.';
    } else if (latestBgSyncStateInfo.syncState === 'SOURCE_OFFLINE') {
      statusMsg =
        '⚠️ Apple Photos updated, but source Photos volume is offline — click Force Refresh & Unlock when ready.';
    } else if (latestBgSyncStateInfo.syncState === 'REFRESHING') {
      statusMsg =
        '🔄 Background DB Copy & Sync Service is refreshing SQLite metadata — UI will re-enable & reload browser when finished…';
    } else {
      statusMsg =
        clustersSyncLockMessage ||
        '⏳ Apple Photos updated — awaiting Background DB Copy & Sync Service to refresh before re-enabling UI and refreshing browser…';
    }
  } else if (clustersSyncLockMode === 'reloading') {
    statusMsg =
      '✅ Background DB Copy & Sync complete — re-enabling UI and refreshing browser…';
  }

  if (globalTextEl && showBanner) {
    globalTextEl.textContent = statusMsg;
  }
  if (bannerTextEl && showBanner) {
    bannerTextEl.textContent = statusMsg;
  }
  if (btnStartBg) {
    btnStartBg.style.display =
      clustersSyncLockMode === 'awaiting' && !latestBgSyncStateInfo.isRunning ? 'inline-flex' : 'none';
  }
  if (globalPillEl && showBanner) {
    if (clustersSyncLockMode === 'running') {
      globalPillEl.className = 'badge badge-xs badge-purple pulse font-mono';
      globalPillEl.textContent = '🍎 Updating Photos…';
    } else if (clustersSyncLockMode === 'reloading') {
      globalPillEl.className = 'badge badge-xs badge-green font-mono';
      globalPillEl.textContent = '✅ Reloading Browser…';
    } else if (!latestBgSyncStateInfo.isRunning) {
      globalPillEl.className = 'badge badge-xs badge-red font-mono';
      globalPillEl.textContent = '⚠️ BG Service Stopped';
    } else if (latestBgSyncStateInfo.syncState === 'REFRESHING') {
      globalPillEl.className = 'badge badge-xs badge-purple pulse font-mono';
      globalPillEl.textContent = '🔄 BG Syncing DB…';
    } else {
      globalPillEl.className = 'badge badge-xs badge-amber pulse font-mono';
      globalPillEl.textContent = '⏳ Awaiting BG Refresh…';
    }
  }

  if (badgeEl) {
    const updPart = clustersLastUpdatedTime ? `Updated ${clustersLastUpdatedTime}` : 'Updated: —';
    const dbPart = formatClusterDbSyncShort(latestBgSyncStateInfo.latestRefreshUtc);
    if (clustersSyncLockMode === 'running') {
      badgeEl.className = 'badge badge-xs badge-purple pulse font-mono';
      badgeEl.textContent = '🍎 Updating Apple Photos…';
    } else if (clustersSyncLockMode === 'awaiting') {
      if (latestBgSyncStateInfo.syncState === 'REFRESHING') {
        badgeEl.className = 'badge badge-xs badge-purple pulse font-mono';
        badgeEl.textContent = '🔄 Syncing Photos DB…';
      } else {
        badgeEl.className = 'badge badge-xs badge-amber pulse font-mono';
        badgeEl.textContent = '⏳ Awaiting DB Sync…';
      }
    } else if (clustersSyncLockMode === 'reloading') {
      badgeEl.className = 'badge badge-xs badge-green font-mono';
      badgeEl.textContent = '✅ Synced · Reloading…';
    } else if (latestBgSyncStateInfo.syncState === 'REFRESHING') {
      badgeEl.className = 'badge badge-xs badge-purple pulse font-mono';
      badgeEl.textContent = `${updPart} · 🔄 Syncing DB`;
    } else if (latestBgSyncStateInfo.syncState === 'SYNC_PENDING') {
      badgeEl.className = 'badge badge-xs badge-amber font-mono';
      badgeEl.textContent = `${updPart} · ⏳ Sync Pending`;
    } else {
      badgeEl.className = 'badge badge-xs badge-outline font-mono';
      badgeEl.textContent = dbPart ? `${updPart} · ${dbPart}` : updPart;
    }
  }
}

function setClustersSyncLock(mode: ClustersSyncLockMode, message = ''): void {
  clustersSyncLockMode = mode;
  clustersSyncLockMessage = message;
  ensureAppleSyncFastPolling(mode === 'awaiting');
  renderClustersSyncUI();
}

let photosUploadProgressTimer: number | null = null;
let photosUploadFallbackMessage = '';

function formatEtaDuration(rawSec?: number | null): string {
  if (rawSec === null || rawSec === undefined || !Number.isFinite(rawSec)) return 'calculating…';
  const sec = Math.max(0, Math.round(rawSec));
  if (sec <= 0) return '< 1s';
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return `${mins}m ${String(remSec).padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
}

function getActivePhotosActionStatusElement(): HTMLElement | null {
  const candidates: Array<[string, string]> = [
    ['modal-resolve-disjoint', 'resolve-disjoint-status'],
    ['modal-create-moment', 'create-moment-status'],
    ['modal-split-subevents', 'split-subevents-status'],
    ['modal-publish-moment', 'publish-moment-status']
  ];
  for (const [modalId, statusId] of candidates) {
    const mEl = document.getElementById(modalId);
    if (mEl?.classList.contains('open')) {
      const sEl = document.getElementById(statusId);
      if (sEl) return sEl;
    }
  }
  return null;
}

function renderLivePhotosUploadProgress(p: PhotosUploadProgressResponse): void {
  if (!p.active && p.phase !== 'waiting_lock' && p.phase !== 'done') return;
  const isDone = p.phase === 'done';
  const pct = isDone ? 100 : Math.max(0, Math.min(100, Number.isFinite(p.percent) ? p.percent : 0));
  const phaseLabel =
    isDone
      ? '✅ Complete'
      : p.phase === 'waiting_lock'
        ? '⏳ Waiting for Planner Lock'
        : p.phase === 'reconciling'
          ? '🔍 Checking Media Organizer Library'
          : p.phase === 'staging'
            ? '📦 Staging Originals for Import'
            : p.phase === 'uploading'
              ? '📤 Uploading to Apple Photos Library'
              : p.phase === 'linking'
                ? '🔗 Linking Existing Library Assets'
                : p.phase === 'updating_db'
                  ? '💾 Saving Tags & Metadata to DB'
                  : '🍎 Syncing Media Organizer Library';

  const countText =
    p.phase === 'uploading' && p.to_upload_total > 0
      ? `${p.processed_count.toLocaleString()} / ${p.to_upload_total.toLocaleString()} uploaded (${pct.toFixed(1)}%)`
      : p.phase === 'staging' && p.phase_total > 0
        ? `${p.processed_count.toLocaleString()} / ${p.phase_total.toLocaleString()} staged (${pct.toFixed(1)}%)`
        : p.phase_total > 0
          ? `${p.processed_count.toLocaleString()} / ${p.phase_total.toLocaleString()} (${pct.toFixed(1)}%)`
          : '';

  const etaStr =
    isDone
      ? ''
      : (p.phase === 'uploading' || p.phase === 'staging' || p.phase === 'updating_db')
        ? `⏱️ ETA ${formatEtaDuration(p.eta_sec)}`
        : '';
  const rateStr = !isDone && p.rate_per_sec && p.rate_per_sec > 0 ? ` · ${p.rate_per_sec.toFixed(1)}/s` : '';
  const elapsedStr = p.elapsed_sec > 0 ? ` · Elapsed ${formatEtaDuration(p.elapsed_sec)}` : '';
  const lockPill = p.lock_status_note
    ? `<span class="badge badge-xs ${p.lock_held ? 'badge-cyan' : 'badge-amber'} font-mono">${escapeHtml(p.lock_status_note)}</span>`
    : '';
  const alreadyNote =
    p.already_in_library > 0 && p.total_requested > 0
      ? `✓ ${p.already_in_library.toLocaleString()} of ${p.total_requested.toLocaleString()} already in Media Organizer (copies missing only) · Committed every 12 assets`
      : p.total_requested > 0
        ? `Total Moment Assets: ${p.total_requested.toLocaleString()} · Committed every 12 assets`
        : '';

  clustersSyncLockMessage = [
    `${phaseLabel}${p.operation ? ` (${p.operation})` : ''}`,
    countText,
    etaStr ? `${etaStr}${rateStr}` : ''
  ]
    .filter(Boolean)
    .join(' · ');
  renderClustersSyncUI();

  const statusEl = getActivePhotosActionStatusElement();
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `
      <div style="width: 100%; display: flex; flex-direction: column; gap: 0.42rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <div style="display: flex; align-items: center; gap: 0.45rem; min-width: 0;">
            ${isDone ? '<span class="badge badge-xs badge-green font-mono">✅ Complete</span>' : '<div class="spinner-sm"></div>'}
            <strong style="font-size: 0.77rem; color: ${isDone ? '#a7f3d0' : '#e2e8f0'};">${escapeHtml(phaseLabel)}${p.operation ? `: <code>${escapeHtml(p.operation)}</code>` : ''}</strong>
          </div>
          <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
            ${lockPill}
            ${countText ? `<span class="badge badge-xs badge-purple font-mono" style="font-weight: 700;">${escapeHtml(countText)}</span>` : ''}
            ${etaStr ? `<span class="badge badge-xs badge-green font-mono">${escapeHtml(`${etaStr}${rateStr}${elapsedStr}`)}</span>` : ''}
          </div>
        </div>
        <div style="width: 100%; height: 7px; border-radius: 999px; background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(148, 163, 184, 0.25); overflow: hidden;">
          <div style="height: 100%; width: ${pct.toFixed(1)}%; background: ${isDone ? '#10b981' : 'linear-gradient(90deg, #06b6d4, #8b5cf6, #10b981)'}; transition: width 0.35s ease;"></div>
        </div>
        <div class="font-mono text-muted" style="font-size: 0.68rem; display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <span>${escapeHtml(p.message || photosUploadFallbackMessage)}</span>
          ${alreadyNote ? `<span style="color: #93c5fd;">${escapeHtml(alreadyNote)}</span>` : ''}
        </div>
      </div>
    `;
  }
}

function stopPhotosUploadProgressPolling(): void {
  if (photosUploadProgressTimer !== null) {
    window.clearInterval(photosUploadProgressTimer);
    photosUploadProgressTimer = null;
  }
}

function startPhotosUploadProgressPolling(): void {
  stopPhotosUploadProgressPolling();
  const pollOnce = async () => {
    if (clustersSyncLockMode !== 'running') {
      stopPhotosUploadProgressPolling();
      return;
    }
    try {
      const res = await fetch('/api/media/photos-upload-progress');
      if (!res.ok) return;
      const data: PhotosUploadProgressResponse = await res.json();
      if (data.ok && (data.active || data.phase === 'waiting_lock' || data.phase === 'done')) {
        renderLivePhotosUploadProgress(data);
      }
    } catch {
      // Ignore transient poll errors while upload continues
    }
  };
  void pollOnce();
  photosUploadProgressTimer = window.setInterval(() => {
    void pollOnce();
  }, 400);
}

export function beginApplePhotosSyncLock(message = ''): void {
  appleSyncBaselineRefreshUtc = latestBgSyncStateInfo.latestRefreshUtc || '';
  photosUploadFallbackMessage = message || '🍎 Updating Apple Photos — UI paused until Background DB Sync refreshes…';
  setClustersSyncLock('running', photosUploadFallbackMessage);
  startPhotosUploadProgressPolling();
}

export function cancelApplePhotosSyncLock(): void {
  stopPhotosUploadProgressPolling();
  appleSyncBaselineRefreshUtc = '';
  appleSyncAwaitingSinceMs = 0;
  setClustersSyncLock('idle');
}

export function finishApplePhotosActionSyncLock(awaitingMessage: string): void {
  stopPhotosUploadProgressPolling();
  appleSyncAwaitingSinceMs = Date.now();
  setClustersSyncLock('awaiting', awaitingMessage);
  if (plannerRefreshExecutorCb) plannerRefreshExecutorCb();
}

export function updateClustersBgSyncStatus(bg: {
  isRunning?: boolean;
  syncState?: string;
  latestRefreshUtc?: string;
  syncJustCompleted?: boolean;
}): void {
  const prevLatest = latestBgSyncStateInfo.latestRefreshUtc;
  latestBgSyncStateInfo = {
    isRunning: Boolean(bg.isRunning),
    syncState: bg.syncState || 'UNKNOWN',
    latestRefreshUtc: bg.latestRefreshUtc || ''
  };

  if (clustersSyncLockMode === 'awaiting') {
    const refreshAdvanced =
      Boolean(bg.syncJustCompleted) ||
      (Boolean(prevLatest) && Boolean(bg.latestRefreshUtc) && bg.latestRefreshUtc !== prevLatest) ||
      (Boolean(appleSyncBaselineRefreshUtc) &&
        Boolean(bg.latestRefreshUtc) &&
        bg.latestRefreshUtc !== appleSyncBaselineRefreshUtc &&
        latestBgSyncStateInfo.syncState === 'UP_TO_DATE');
    const noOpSettled =
      latestBgSyncStateInfo.isRunning &&
      latestBgSyncStateInfo.syncState === 'UP_TO_DATE' &&
      appleSyncAwaitingSinceMs > 0 &&
      Date.now() - appleSyncAwaitingSinceMs >= 4000;

    if (refreshAdvanced || noOpSettled) {
      triggerPostSyncBrowserRefresh();
      return;
    }
  }
  renderClustersSyncUI();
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
  const cardTopRated = document.getElementById('top-rated-assets-card');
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
    if (cardTopRated) cardTopRated.style.display = 'none';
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
    if (cardTopRated) cardTopRated.style.display = 'none';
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
    if (cardTopRated) cardTopRated.style.display = 'block';
    if (cardHistFeat) cardHistFeat.style.display = 'block';
    if (cardG) cardG.style.display = 'block';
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
    if (cardTopRated) cardTopRated.style.display = 'none';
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
    if (cardTopRated) cardTopRated.style.display = 'none';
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

  // Unassigned High-Rank Assets cluster sort buttons
  document.querySelectorAll<HTMLElement>('.unassigned-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLElement>('.unassigned-sort-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      unassignedSortMode = (btn.dataset.unassignedSort as 'size' | 'score' | 'date') || 'size';
      renderUnassignedClustersList();
    });
  });

  // Unassigned cluster search input
  const unassignedSearchInput = document.getElementById('mode-m-unassigned-search') as HTMLInputElement | null;
  if (unassignedSearchInput) {
    unassignedSearchInput.addEventListener('input', (e) => {
      unassignedSearchQuery = ((e.target as HTMLInputElement).value || '').trim().toLowerCase();
      renderUnassignedClustersList();
    });
  }

  // Media-Intake Dedup & Ignore (replaces Apple Photos Merge before Proposed Moment grouping)
  document.getElementById('btn-intake-dedup-ignore')?.addEventListener('click', () => {
    void openIntakeDedupModal();
  });

  document.querySelectorAll<HTMLElement>('.btn-close-dedup-modal').forEach(btn => {
    btn.addEventListener('click', () => closeIntakeDedupModal());
  });

  document.getElementById('modal-intake-dedup')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'modal-intake-dedup') {
      closeIntakeDedupModal();
    }
  });

  document.getElementById('btn-rescan-intake-dedup')?.addEventListener('click', () => {
    void runIntakeDedupPreview();
  });

  document.getElementById('dedup-select-all-checkbox')?.addEventListener('change', (e) => {
    const isChecked = (e.target as HTMLInputElement).checked;
    const dups = dedupPreviewData?.duplicates || [];
    dups.forEach(d => {
      if (isChecked) selectedDedupAssetIds.add(d.duplicate_asset_id);
      else selectedDedupAssetIds.delete(d.duplicate_asset_id);
    });
    document.querySelectorAll<HTMLInputElement>('.dedup-item-checkbox').forEach(cb => {
      cb.checked = isChecked;
      cb.closest('.dedup-pair-card')?.classList.toggle('selected', isChecked);
    });
    updateDedupSelectionUI();
  });

  document.getElementById('btn-apply-intake-dedup-ignore')?.addEventListener('click', () => {
    void applyIntakeDedupIgnore();
  });

  // Expand / Collapse all unassigned clusters
  const btnToggleAllClusters = document.getElementById('btn-toggle-all-unassigned-clusters');
  if (btnToggleAllClusters) {
    btnToggleAllClusters.addEventListener('click', () => {
      const clusters = plannerOverviewData?.mode_m?.unassigned_clusters || [];
      if (!clusters.length) return;
      const allExpanded = clusters.every(c => expandedUnassignedFolders.has(c.folder));
      if (allExpanded) {
        expandedUnassignedFolders.clear();
        btnToggleAllClusters.textContent = '⊞ Expand All';
      } else {
        clusters.forEach(c => expandedUnassignedFolders.add(c.folder));
        btnToggleAllClusters.textContent = '⊟ Collapse All';
      }
      renderUnassignedClustersList();
    });
  }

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

  // Moments Organizer: Query existing folders under Moments (local DB copy)
  document.querySelectorAll<HTMLElement>('.memories-scope-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const scope = (btn.dataset.foldersScope || 'moments') as typeof memoriesFoldersScope;
      memoriesFoldersScope = scope;
      document.querySelectorAll<HTMLElement>('.memories-scope-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.foldersScope === scope);
      });
      void fetchMemoriesFolders();
    });
  });

  const foldersSearchEl = document.getElementById('mode-m-folders-search') as HTMLInputElement | null;
  if (foldersSearchEl) {
    foldersSearchEl.addEventListener('input', () => {
      memoriesFoldersQuery = foldersSearchEl.value.trim();
      if (memoriesFoldersSearchTimer !== null) window.clearTimeout(memoriesFoldersSearchTimer);
      memoriesFoldersSearchTimer = window.setTimeout(() => {
        void fetchMemoriesFolders();
      }, 160);
    });
  }

  const foldersSortEl = document.getElementById('mode-m-folders-sort') as HTMLSelectElement | null;
  if (foldersSortEl) {
    foldersSortEl.addEventListener('change', () => {
      memoriesFoldersSort = (foldersSortEl.value as 'name' | 'recent' | 'assets') || 'name';
      void fetchMemoriesFolders();
    });
  }

  document.getElementById('btn-refresh-memories-folders')?.addEventListener('click', () => {
    void fetchMemoriesFolders();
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

  const btnToggleFolders = document.getElementById('btn-toggle-memories-folders');
  if (btnToggleFolders) {
    btnToggleFolders.addEventListener('click', () => {
      memoriesFoldersCollapsed = !memoriesFoldersCollapsed;
      const bodyEl = document.getElementById('mode-m-folders-body');
      bodyEl?.classList.toggle('collapsed', memoriesFoldersCollapsed);
      btnToggleFolders.textContent = memoriesFoldersCollapsed ? '▾ Expand' : '▴ Collapse';
    });
  }

  // Create Moment via AppleScript Modal wiring
  document.getElementById('btn-open-create-moment-header')?.addEventListener('click', () => {
    openCreateMomentModal();
  });

  document.querySelectorAll<HTMLElement>('.btn-close-create-moment-modal').forEach(btn => {
    btn.addEventListener('click', () => closeCreateMomentModal());
  });

  document.getElementById('modal-create-moment')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'modal-create-moment') {
      closeCreateMomentModal();
    }
  });

  const cmNameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const cmParentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  if (cmNameInput) {
    cmNameInput.addEventListener('input', () => {
      updateCreateMomentTargetPath();
      if (createMomentCheckTimer !== null) window.clearTimeout(createMomentCheckTimer);
      createMomentCheckTimer = window.setTimeout(() => {
        void checkExistingMemoriesMatch(cmNameInput.value.trim());
      }, 180);
    });
  }
  if (cmParentSelect) {
    cmParentSelect.addEventListener('change', () => {
      updateCreateMomentTargetPath();
    });
  }

  document.getElementById('create-moment-exclude-dups')?.addEventListener('change', () => updateCreateMomentAssetsUI());
  document.getElementById('create-moment-ignore-dups')?.addEventListener('change', () => updateCreateMomentAssetsUI());
  document.getElementById('create-moment-empty-only')?.addEventListener('change', () => updateCreateMomentAssetsUI());
  document.getElementById('btn-submit-create-moment')?.addEventListener('click', () => {
    void submitCreateMoment();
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
      clusterAssetSelection.delete(momentName);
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
  // Grouping Rules Panel toggle & reset
  const btnToggleRulesPanel = document.getElementById('btn-toggle-grouping-rules-panel');
  if (btnToggleRulesPanel) {
    btnToggleRulesPanel.addEventListener('click', () => {
      groupingRulesPanelCollapsed = !groupingRulesPanelCollapsed;
      document.getElementById('mode-m-rules-body')?.classList.toggle('collapsed', groupingRulesPanelCollapsed);
      btnToggleRulesPanel.textContent = groupingRulesPanelCollapsed ? '▾ Show Rules' : '▴ Hide Rules';
    });
  }
  document.getElementById('btn-reset-grouping-rules')?.addEventListener('click', () => {
    void updateGroupingRules({ reset_defaults: true });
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
        clustersLastUpdatedTime = nowStr;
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

interface PlannerPathFocusItem {
  containerId: string;
  itemName: string;
  isCluster?: boolean;
}

interface PlannerPathCard {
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

function renderModeBOverview(modeB: Partial<PlannerModeB>): void {
  const sb = modeB.status_breakdown || {};
  const qList = modeB.active_queue || [];
  const c400 = modeB.manual_400_candidates || [];
  const c500 = modeB.pipeline_500_candidates || [];
  const c000 = modeB.pipeline_000_candidates || [];
  const primary = modeB.primary_suggestion || null;

  const qPill = document.getElementById('mode-b-queue-pill');
  const compPill = document.getElementById('mode-b-completed-pill');
  if (qPill) {
    qPill.textContent =
      qList.length > 0 ? `${qList.length} Queued (${qList.map(q => q.month).join(', ')})` : '0 Queued';
  }
  const cnt650 = sb['650']?.count || 0;
  const assets650 = sb['650']?.assets || 0;
  if (compPill) {
    compPill.textContent = `${cnt650} Finalized (${assets650.toLocaleString()} assets)`;
  }

  const cnt000 = sb['000']?.count || 0;
  const assets000 = sb['000']?.assets || 0;
  const cnt400 = sb['400']?.count || 0;
  const assets400 = sb['400']?.assets || 0;
  const cnt500 = (sb['500']?.count || 0) + (sb['550']?.count || 0);
  const assets500 = (sb['500']?.assets || 0) + (sb['550']?.assets || 0);

  const el000 = document.getElementById('mode-b-cnt-000');
  const el400 = document.getElementById('mode-b-cnt-400');
  const el500 = document.getElementById('mode-b-cnt-500');
  const el650 = document.getElementById('mode-b-cnt-650');

  if (el000) el000.textContent = `${cnt000} batches (${assets000.toLocaleString()})`;
  if (el400) el400.textContent = `${cnt400} batches (${assets400.toLocaleString()})`;
  if (el500) el500.textContent = `${cnt500} batches (${assets500.toLocaleString()})`;
  if (el650) el650.textContent = `${cnt650} batches (${assets650.toLocaleString()})`;

  const headlineEl = document.getElementById('mode-b-primary-headline');
  const detailEl = document.getElementById('mode-b-primary-detail');
  const secEl = document.getElementById('mode-b-primary-secondary');

  const total000Batches = modeB.total_000_batches || cnt000;
  const unlockInfo = modeB.month_ingestion_unlock || null;
  const isIntakeUnlocked = Boolean(unlockInfo?.unlocked && unlockInfo.pending_months?.length);
  const pendingIntakeMonths = unlockInfo?.pending_months || [];
  if (headlineEl) {
    const unlockPrefix = isIntakeUnlocked
      ? `${pendingIntakeMonths.length} unlocked for 050 Intake (${pendingIntakeMonths.join(', ')}) · `
      : '';
    headlineEl.textContent = `Summary: ${unlockPrefix}${c400.length} at 400 (Path 2 Confirm) · ${c500.length} in 500/550 (Path 3 Schedule) · ${total000Batches} unprocessed in 000 (Path 1 Upload)`;
  }
  if (primary) {
    if (detailEl) detailEl.textContent = `👉 Recommended Next Step: ${primary.headline} — ${primary.detail}`;
    if (secEl) secEl.textContent = primary.secondary || '';
  } else {
    if (detailEl) detailEl.textContent = 'No pending manual or pipeline transitions detected across Paths 1–3.';
    if (secEl) secEl.textContent = '';
  }

  const c400MonthsPreview = c400.slice(0, 3).map(x => x.month).join(', ') + (c400.length > 3 ? '…' : '');
  const c500MonthsPreview = c500.slice(0, 3).map(x => x.month).join(', ') + (c500.length > 3 ? '…' : '');
  const modeBPathCards: PlannerPathCard[] = [];
  if (isIntakeUnlocked && unlockInfo) {
    const devPreview = unlockInfo.active_devices?.length
      ? ` Active sources: ${unlockInfo.active_devices.join(', ')}.`
      : '';
    modeBPathCards.push({
      num: '0',
      numTone: 'green',
      title: 'Ingest Completed Month (050 Intake)',
      badgeText: `🔓 ${unlockInfo.target_month} Unlocked`,
      badgeClass: 'badge-green',
      description: `Completed month ${pendingIntakeMonths.join(', ')} has not been ingested yet.${devPreview}`,
      footerMeta: 'New month unlocked for ingestion',
      targetId: 'mode-b-step-0',
      linkLabel: `Go to 0️⃣ Ingest ${unlockInfo.target_month} ↓`,
      active: true
    });
  }
  modeBPathCards.push(
    {
      num: '1',
      numTone: 'blue',
      title: 'Ingest & Google Upload (000 ➜ 399)',
      badgeText: `${total000Batches} batch${total000Batches === 1 ? '' : 'es'}`,
      badgeClass: total000Batches > 0 ? 'badge-blue' : 'badge-outline',
      description: `Schedule an unprocessed batch${c000[0] ? ` (top: ${c000[0].month}, ${c000[0].total_assets.toLocaleString()} assets)` : ''} to verify DB, export originals, dedupe, and upload to Google Photos.`,
      footerMeta: qList.length > 0 ? `${qList.length} currently queued` : total000Batches > 0 ? 'Ready to queue' : 'All uploaded',
      targetId: 'mode-b-step-1',
      linkLabel: 'Go to 1️⃣ Ingest & Upload ↓',
      active: total000Batches > 0
    },
    {
      num: '2',
      numTone: 'amber',
      title: 'Confirm Google AI–Rated Batches (400 ➜ 500)',
      badgeText: `${c400.length} at 400`,
      badgeClass: c400.length > 0 ? 'badge-amber' : 'badge-outline',
      description: `Confirm batches rated by Google AI${c400MonthsPreview ? ` (${c400MonthsPreview})` : ''} after confirming Best-of lists are generated and Favorites are manually added (Confirm 500).`,
      footerMeta: c400.length > 0 ? 'Awaiting confirmation / bypass' : 'None in 400',
      targetId: 'mode-b-step-2',
      linkLabel: 'Go to 2️⃣ Confirm 400➜500 ↓',
      active: c400.length > 0
    },
    {
      num: '3',
      numTone: 'purple',
      title: 'Schedule Favorites Pull & Ranking (500 ➜ 650)',
      badgeText: `${c500.length} in 500/550`,
      badgeClass: c500.length > 0 ? 'badge-purple' : 'badge-outline',
      description: `Schedule any batch currently in status 500/550${c500MonthsPreview ? ` (${c500MonthsPreview})` : ''} to pull Favorites (550), run AI ranking (600), and finalize cleanup (650).`,
      footerMeta: c500.length > 0 ? `${c500.filter(x => x.in_queue).length} scheduled` : '0 batches in 500/550',
      targetId: 'mode-b-step-3',
      linkLabel: 'Go to 3️⃣ Schedule 500➜650 ↓',
      active: c500.length > 0
    }
  );
  renderPlannerPathsSummary('mode-b-paths-summary', modeBPathCards);

  // 0. Step 0: Month Ingestion Unlocked (only visible when a completed calendar month has un-ingested assets)
  const step0Block = document.getElementById('mode-b-step-0');
  const b050Badge = document.getElementById('mode-b-050-badge');
  const b050Tbody = document.getElementById('mode-b-050-tbody');
  if (step0Block) {
    step0Block.style.display = isIntakeUnlocked ? 'block' : 'none';
  }
  if (isIntakeUnlocked && unlockInfo) {
    if (b050Badge) {
      b050Badge.textContent = `${pendingIntakeMonths.length} unlocked`;
    }
    if (b050Tbody) {
      const devicesLabel = unlockInfo.active_devices?.length
        ? unlockInfo.active_devices.join(', ')
        : 'All configured active sources';
      b050Tbody.innerHTML = pendingIntakeMonths
        .map(m => `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(m)}</strong></td>
            <td><span class="badge badge-xs badge-green font-mono">🔓 Unlocked</span></td>
            <td style="font-size: 0.72rem;">${escapeHtml(devicesLabel)}</td>
            <td style="font-size: 0.72rem;">Completed calendar month has not been ingested yet — run 050 Managed Intake to import assets.</td>
            <td style="text-align: right; white-space: nowrap;">
              <button type="button" class="btn btn-xs btn-green" onclick="window.openManagedIntakeModal('${escapeHtml(m)}')" title="Open Managed Intake (050) pre-filled for ${escapeHtml(m)}">
                📥 Ingest ${escapeHtml(m)} (050)
              </button>
            </td>
          </tr>
        `)
        .join('');
    }
  }

  const renderAppleMonthSelectionCell = (
    item: PlannerBatchCandidate,
    sourceStep: 'step2' | 'step3'
  ): string => {
    const ms = item.month_selection;
    if (!ms) {
      return `<button type="button" class="badge badge-xs badge-outline font-mono" style="cursor: pointer;" onclick="window.openMonthSelectionDialog('${escapeHtml(
        item.month
      )}', { sourceStep: '${sourceStep}' })" title="Inspect Apple Photos Month Selection folder">Check</button>`;
    }
    const albLabel = ms.matched_album_name || ms.expected_album;
    const cls = ms.ready ? 'badge-green' : ms.exists ? 'badge-amber' : sourceStep === 'step3' ? 'badge-red' : 'badge-amber';
    const label = ms.ready
      ? `✓ ${albLabel} (${ms.asset_count})`
      : ms.exists
        ? `⚠️ ${albLabel} Folder is empty`
        : `⚠️ Missing (${ms.expected_album})`;
    const title = ms.ready
      ? `Click for details: Apple Photos Month Selection / ${albLabel} (${ms.asset_count} assets)`
      : ms.exists
        ? `Click for details: ${albLabel} Folder exists under Apple Photos Month Selection with 0 assets`
        : `Click for details: Missing folder '${ms.expected_album}' under Apple Photos Month Selection`;
    const mainBtn = `<button type="button" class="badge badge-xs ${cls} font-mono" style="cursor: pointer;" onclick="window.openMonthSelectionDialog('${escapeHtml(
      item.month
    )}', { sourceStep: '${sourceStep}' })" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
    if (!ms.exists) {
      const createBtn = `<button type="button" class="btn btn-xs btn-outline" onclick="window.createEmptyMonthSelectionFolder('${escapeHtml(
        item.month
      )}', '${escapeHtml(
        ms.expected_album
      )}')" title="Create empty folder '${escapeHtml(
        ms.expected_album
      )}' in Apple Photos under Media Organizer on LaCie / Apple Photos Month Selection">📁 Create Folder</button>`;
      return `<div style="display: inline-flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">${mainBtn}${createBtn}</div>`;
    }
    return mainBtn;
  };

  // 1. Manual 400 -> 500 Table
  const b400Badge = document.getElementById('mode-b-400-badge');
  const b400Tbody = document.getElementById('mode-b-400-tbody');
  if (b400Badge) b400Badge.textContent = `${c400.length} batch${c400.length === 1 ? '' : 'es'}`;

  if (b400Tbody) {
    if (!c400.length) {
      b400Tbody.innerHTML =
        '<tr><td colspan="7" class="text-center text-muted">No batches currently awaiting manual Google Photos curation (400).</td></tr>';
    } else {
      b400Tbody.innerHTML = c400
        .map(item => {
          const favBadge =
            (item.fav_assets || 0) > 0
              ? `<span class="badge badge-xs badge-green font-mono">⭐ ${item.fav_assets}</span>`
              : `<span class="text-muted font-mono">0</span>`;
          const msCell = renderAppleMonthSelectionCell(item, 'step2');
          const elapsedStr =
            item.elapsed_days !== null && item.elapsed_days !== undefined ? ` (${item.elapsed_days}d ago)` : '';
          return `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(item.month)}</strong></td>
            <td><span class="badge badge-xs badge-amber font-mono">400</span></td>
            <td style="text-align: right;" class="font-mono">${item.total_assets.toLocaleString()}</td>
            <td style="text-align: right;">${favBadge}</td>
            <td>${msCell}</td>
            <td style="font-size: 0.72rem;">${escapeHtml(item.next_step)}${escapeHtml(elapsedStr)}</td>
            <td style="text-align: right; white-space: nowrap;">
              <button class="btn btn-xs btn-green" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'confirm_500')" title="Confirm Google Photos curation complete (400 ➜ 500)">
                ✓ Confirm 500
              </button>
              <button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'bypass_500')" title="Bypass manual starring & proceed with AI aesthetic ranking (400 ➜ 500)">
                ⚡ Bypass
              </button>
            </td>
          </tr>
        `;
        })
        .join('');
    }
  }

  // 2. Pipeline 500 -> 550 -> 600 -> 650 Table
  const b500Badge = document.getElementById('mode-b-500-badge');
  const b500Tbody = document.getElementById('mode-b-500-tbody');
  const btnReturnAll400 = document.getElementById('btn-mode-b-return-all-400') as HTMLButtonElement | null;
  if (b500Badge) b500Badge.textContent = `${c500.length} batch${c500.length === 1 ? '' : 'es'}`;
  if (btnReturnAll400) {
    if (c500.length > 0) {
      btnReturnAll400.style.display = 'inline-flex';
      btnReturnAll400.dataset.months = c500.map(item => item.month).join(',');
      btnReturnAll400.textContent = c500.length > 1 ? `↩ Return All to 400 (${c500.length})` : '↩ Return to 400';
    } else {
      btnReturnAll400.style.display = 'none';
      btnReturnAll400.dataset.months = '';
    }
  }

  if (b500Tbody) {
    if (!c500.length) {
      b500Tbody.innerHTML =
        '<tr><td colspan="7" class="text-center text-muted">No batches at stage 500 waiting for favorites pull & ranking.</td></tr>';
    } else {
      b500Tbody.innerHTML = c500
        .map(item => {
          const favBadge =
            (item.fav_assets || 0) > 0
              ? `<span class="badge badge-xs badge-green font-mono">⭐ ${item.fav_assets}</span>`
              : item.is_bypassed
                ? `<span class="badge badge-xs badge-outline">Bypassed</span>`
                : `<span class="text-muted font-mono">0</span>`;
          const msBadge = renderAppleMonthSelectionCell(item, 'step3');
          const actionBtn = item.in_queue
            ? `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'remove_queue')" title="Remove from planned_execution queue">✓ Queued (Dequeue)</button>`
            : `<button class="btn btn-xs btn-purple" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'queue')" title="Add ${escapeHtml(item.month)} to planned_execution queue">➕ Queue (500➜650)</button>`;
          const demoteBtn = `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'demote_400')" style="border-color: rgba(245, 158, 11, 0.4); color: #fbbf24; margin-left: 0.35rem;" title="Curating incomplete at Google: dequeue if needed and move ${escapeHtml(item.month)} back to Step 2 (status 400)">↩ Back to 400</button>`;

          return `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(item.month)}</strong></td>
            <td><span class="badge badge-xs badge-purple font-mono">${escapeHtml(item.status_code)}</span></td>
            <td style="text-align: right;" class="font-mono">${item.total_assets.toLocaleString()}</td>
            <td style="text-align: right;">${favBadge}</td>
            <td>${msBadge}</td>
            <td class="font-mono" style="font-size: 0.7rem; color: var(--text-secondary);">500 ➜ 550 (Pull Favs) ➜ 600 (Rank) ➜ 650</td>
            <td style="text-align: right; white-space: nowrap;">${actionBtn}${demoteBtn}</td>
          </tr>
        `;
        })
        .join('');
    }
  }

  // 3. Pipeline 000 -> 100 -> 200 -> 210 -> 399 Table
  const b000Badge = document.getElementById('mode-b-000-badge');
  const b000Tbody = document.getElementById('mode-b-000-tbody');
  if (b000Badge) {
    b000Badge.textContent = `Top ${c000.length} of ${modeB.total_000_batches || 0} batches`;
  }

  if (b000Tbody) {
    if (!c000.length) {
      b000Tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted">No unprocessed 000 batches remaining.</td></tr>';
    } else {
      b000Tbody.innerHTML = c000
        .map(item => {
          const actionBtn = item.in_queue
            ? `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'remove_queue')">✓ Queued (Remove)</button>`
            : `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'queue')" title="Queue ${escapeHtml(item.month)} for Verify, Export & Google Upload">➕ Queue (000➜399)</button>`;

          const deviceCellHtml = formatDeviceSummaryCell(item.device_summary);

          return `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(item.month)}</strong></td>
            <td><span class="badge badge-xs badge-outline font-mono">${escapeHtml(item.status_code)}</span></td>
            <td style="text-align: right;" class="font-mono">${item.total_assets.toLocaleString()}</td>
            <td class="batch-device-cell">${deviceCellHtml}</td>
            <td class="font-mono" style="font-size: 0.7rem; color: var(--text-muted);">000 ➜ 100 ➜ 200 ➜ 210 ➜ 399 (Upload)</td>
            <td style="text-align: right; white-space: nowrap;">${actionBtn}</td>
          </tr>
        `;
        })
        .join('');
    }
  }
}

function formatDeviceSummaryCell(ds: BatchDeviceSummary | null | undefined): string {
  if (!ds) {
    return '<span class="text-muted font-mono" style="font-size: 0.72rem;">—</span>';
  }

  let badgeClass = 'badge-green';
  if (ds.active_family_count === 0) {
    badgeClass = 'badge-outline';
  } else if (ds.matched_family_count === ds.active_family_count) {
    badgeClass = 'badge-green';
  } else if (ds.coverage_percent >= 50) {
    badgeClass = 'badge-blue';
  } else if (ds.matched_family_count > 0) {
    badgeClass = 'badge-amber';
  } else {
    badgeClass = 'badge-red';
  }

  const coverageBadge = ds.active_family_count > 0
    ? `<span class="badge badge-xs ${badgeClass} font-mono">${ds.matched_family_count}/${ds.active_family_count} Active Family (${ds.coverage_percent.toFixed(0)}%)</span>`
    : `<span class="badge badge-xs badge-outline font-mono">No registered family devices</span>`;

  const matchedPills = ds.matched_family_devices.map(d => `
    <span class="batch-dev-chip chip-matched" title="${escapeHtml(d.camera_model)} • Owner: ${escapeHtml(d.owner_name)} • ${d.count.toLocaleString()} assets">
      <span>${escapeHtml(d.camera_model)}</span>
      <span class="batch-dev-owner">(${escapeHtml(d.owner_name)})</span>
      <span class="batch-dev-count">${d.count.toLocaleString()}</span>
    </span>
  `).join('');

  let missingPill = '';
  if (ds.missing_family_devices && ds.missing_family_devices.length > 0) {
    const missingTitle = ds.missing_family_devices.map(d => `${d.camera_model} (${d.owner_name})`).join(', ');
    const missingShort = ds.missing_family_devices.map(d => `${d.camera_model.replace(/\s*\([^)]*\)/g, '')} (${d.owner_name})`).join(', ');
    missingPill = `
      <span class="batch-dev-chip chip-missing" title="Active family devices with 0 assets in this batch: ${escapeHtml(missingTitle)}">
        ⚠️ Missing (${ds.missing_family_devices.length}): ${escapeHtml(missingShort)}
      </span>
    `;
  }

  let otherPill = '';
  if (ds.other_devices && ds.other_devices.length > 0) {
    const otherDetails = ds.other_devices.map(d => `${d.camera_model}${d.owner_name ? ` (${d.owner_name})` : ''}: ${d.count}`).join(', ');
    otherPill = `
      <span class="batch-dev-chip chip-other" title="${escapeHtml(otherDetails)}">
        +${ds.other_assets_count.toLocaleString()} other (${ds.other_devices.length} dev)
      </span>
    `;
  }

  return `
    <div class="batch-device-header">${coverageBadge}</div>
    <div class="batch-device-list">
      ${matchedPills}
      ${missingPill}
      ${otherPill}
    </div>
  `;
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

function cliStageBadgeClass(stage: string): string {
  switch (stage) {
    case 'M500':
      return 'badge-green';
    case 'M450':
    case 'M400':
      return 'badge-blue';
    case 'M300':
      return 'badge-purple';
    case 'M200':
      return 'badge-amber';
    default:
      return 'badge-muted';
  }
}

function renderCliSimPendingSection(
  sim: CliStep2Simulation,
  startIdx: number
): string {
  const pp = sim.pending_publishing || {
    publishable_tbc: [],
    publishable_clean: [],
    pending_curation: [],
    pending_cooldown: [],
    disjoint: []
  };
  const c = sim.counts;
  const subsections: Array<{
    key: string;
    shortLabel: string;
    badgeCls: string;
    title: string;
    rows: CliStep2PendingPublishingRow[];
    totalCount: number;
    showTbc: boolean;
  }> = [
      {
        key: 'publishable_tbc',
        shortLabel: '⚠️ TBC',
        badgeCls: 'badge-amber',
        title: '⚠️ 🚀 Ready for Publishing (Action Required: Assets in ToBeCurated Need Review & Move to Curated)',
        rows: pp.publishable_tbc || [],
        totalCount: c.publishable_tbc_total ?? (pp.publishable_tbc || []).length,
        showTbc: true
      },
      {
        key: 'publishable_clean',
        shortLabel: '🚀 Clean',
        badgeCls: 'badge-green',
        title: '🚀 Ready for Publishing (Fully Curated — No Assets in ToBeCurated, Ready to Export)',
        rows: pp.publishable_clean || [],
        totalCount: c.publishable_clean_total ?? (pp.publishable_clean || []).length,
        showTbc: false
      },
      {
        key: 'pending_curation',
        shortLabel: '⏳ Curation',
        badgeCls: 'badge-purple',
        title: '⏳ Pending Curation (New Assets in ToBeCurated)',
        rows: pp.pending_curation || [],
        totalCount: c.pending_curation_total ?? (pp.pending_curation || []).length,
        showTbc: true
      },
      {
        key: 'pending_cooldown',
        shortLabel: '⏱️ Cooldown',
        badgeCls: 'badge-outline',
        title: '⏱️ Pending Time Restriction (Cooldown Delay < 30d)',
        rows: pp.pending_cooldown || [],
        totalCount: c.pending_cooldown_total ?? (pp.pending_cooldown || []).length,
        showTbc: false
      },
      {
        key: 'disjoint',
        shortLabel: '🔀 Disjoint',
        badgeCls: 'badge-red',
        title: '🔀 Disjoint Moments (< 2 Qualified Assets)',
        rows: pp.disjoint || [],
        totalCount: c.disjoint_pending_total ?? (pp.disjoint || []).length,
        showTbc: false
      }
    ];

  const totalPendingRows = subsections.reduce((acc, s) => acc + s.rows.length, 0);
  const totalPendingAll = subsections.reduce((acc, s) => acc + s.totalCount, 0);
  const headingTitle = sim.has_pending_curation
    ? '🔒 Step 2B Preview: Curated Moments Pending Publishing (Unlocks After M200/M300 Queue Clears)'
    : '🌟 Curated Moments Pending Publishing (Active CLI Step 2B Output)';

  const summaryPills = subsections
    .filter(s => s.totalCount > 0)
    .map(
      s =>
        `<span class="badge badge-xs ${s.badgeCls} font-mono">${escapeHtml(s.shortLabel)}: ${s.rows.length}${s.totalCount > s.rows.length ? `/${s.totalCount}` : ''
        }</span>`
    )
    .join(' ');

  if (totalPendingRows === 0) {
    return `
      <div class="cli-sim-section-block">
        <div class="cli-sim-section-heading">
          <span>${escapeHtml(headingTitle)}</span>
          <span class="badge badge-xs badge-muted font-mono">0 pending</span>
        </div>
        <div class="text-muted" style="font-size: 0.72rem; padding: 0.35rem 0;">
          No M400/M450 moments currently have pending unpublished curated assets.
        </div>
      </div>
    `;
  }

  let seq = startIdx;
  const bodyRows = subsections
    .filter(sub => sub.rows.length > 0)
    .map(sub => {
      const isBucketCollapsed = collapsedCliStep2bBuckets.has(sub.key);
      const countText = sub.totalCount > sub.rows.length ? `Top ${sub.rows.length} of ${sub.totalCount}` : `${sub.rows.length}`;
      const divider = `
        <tr class="cli-sim-subdivider-row cli-step2b-bucket-toggle" data-bucket-key="${escapeHtml(sub.key)}"
          style="cursor: pointer;" title="Click to expand or collapse this subsection">
          <td colspan="11">
            <span>${isBucketCollapsed ? '▸' : '▾'}</span>
            ${escapeHtml(sub.title)} · <strong>${escapeHtml(countText)}</strong>
          </td>
        </tr>
      `;
      const bucketRowsStartSeq = seq;
      seq += sub.rows.length;
      if (isBucketCollapsed) {
        return divider;
      }
      const rowsHtml = sub.rows
        .map((entry, idx) => {
          const rowNo = bucketRowsStartSeq + idx;
          const scoresStr = (entry.proposed_scores || []).map(s => s.toFixed(4)).join(', ') || '—';
          const filesStr = (entry.proposed_filenames || []).slice(0, 4).join(', ') +
            ((entry.proposed_filenames || []).length > 4 ? ` (+${entry.proposed_filenames.length - 4})` : '');
          const tbcPrefix =
            sub.showTbc && entry.to_be_curated_count > 0
              ? `ToBeCurated: ${entry.to_be_curated_count} ${entry.to_be_curated_count === 1 ? 'asset' : 'assets'} | `
              : '';
          const combinedDetail = filesStr ? `${tbcPrefix}${filesStr} · [${scoresStr}]` : `${tbcPrefix}${scoresStr}`;

          let actionCellHtml = `<span class="text-muted font-mono" style="font-size: 0.68rem;">Wait</span>`;
          if (sub.key === 'publishable_tbc') {
            actionCellHtml = `<div style="display: inline-flex; gap: 0.3rem; flex-wrap: nowrap;">
              <button type="button" class="btn btn-xs btn-purple btn-cli-sim-curate" data-moment-name="${escapeHtml(
              entry.moment_name
            )}" title="Curate ToBeCurated (${entry.to_be_curated_count}) into Curated & Ignore/Skip rejects">🎨 Curate (${entry.to_be_curated_count})</button>
              <button type="button" class="btn btn-xs ${entry.published > 0 ? 'btn-purple' : 'btn-green'
              } btn-cli-sim-publish" data-moment-name="${escapeHtml(
                entry.moment_name
              )}" title="Review & publish batch for '${escapeHtml(entry.moment_name)}'">🚀 Publish</button>
            </div>`;
          } else if (sub.key === 'publishable_clean') {
            actionCellHtml = `<button type="button" class="btn btn-xs ${entry.published > 0 ? 'btn-purple' : 'btn-green'
              } btn-cli-sim-publish" data-moment-name="${escapeHtml(
                entry.moment_name
              )}" title="Review & publish batch for '${escapeHtml(entry.moment_name)}'">🚀 Publish</button>`;
          } else if (sub.key === 'disjoint') {
            actionCellHtml = `<button type="button" class="btn btn-xs btn-amber btn-cli-sim-merge" data-moment-name="${escapeHtml(
              entry.moment_name
            )}" title="Merge or resolve disjoint moment '${escapeHtml(entry.moment_name)}'">🔀 Resolve</button>`;
          } else if (sub.key === 'pending_curation') {
            actionCellHtml = `<button type="button" class="btn btn-xs btn-purple btn-cli-sim-curate" data-moment-name="${escapeHtml(
              entry.moment_name
            )}" title="Curate ToBeCurated (${entry.to_be_curated_count}) assets into Curated & Ignore/Skip rejects">🎨 Curate (${entry.to_be_curated_count})</button>`;
          } else if (sub.key === 'pending_cooldown') {
            actionCellHtml = `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(entry.can_publish_str)}</span>`;
          }

          return `
            <tr>
              <td class="font-mono text-muted">${rowNo}</td>
              <td><strong class="text-primary">${escapeHtml(entry.moment_name)}</strong></td>
              <td><span class="badge badge-xs ${cliStageBadgeClass(entry.display_stage)} font-mono">${escapeHtml(entry.display_stage)}</span></td>
              <td style="text-align: right;" class="font-mono text-amber">${entry.avg_proposed.toFixed(4)}</td>
              <td style="text-align: right;" class="font-mono">${entry.curated}</td>
              <td style="text-align: right;" class="font-mono">${entry.published}</td>
              <td style="text-align: right;" class="font-mono">${entry.pending}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(entry.can_publish_str)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(entry.propose_str)}</td>
              <td class="font-mono text-muted" style="font-size: 0.68rem; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(combinedDetail)}">
                ${escapeHtml(combinedDetail)}
              </td>
              <td style="white-space: nowrap;">${actionCellHtml}</td>
            </tr>
          `;
        })
        .join('');
      return divider + rowsHtml;
    })
    .join('');

  return `
    <div class="cli-sim-section-block">
      <div class="cli-sim-section-heading">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <span>${escapeHtml(headingTitle)}</span>
          ${summaryPills}
        </div>
        <div style="display: flex; align-items: center; gap: 0.4rem;">
          <span class="badge badge-xs badge-purple font-mono">${totalPendingRows}${totalPendingAll > totalPendingRows ? ` / ${totalPendingAll}` : ''} shown</span>
          <button type="button" class="btn btn-xs btn-outline" id="btn-toggle-mode-m-cli-step2b"
            aria-expanded="${String(!cliStep2bCollapsed)}" title="Expand or collapse Step 2B Pending Publishing breakdown">
            ${cliStep2bCollapsed ? '▾ Expand' : '▴ Collapse'}
          </button>
        </div>
      </div>
      <div id="mode-m-cli-step2b-body" class="mode-m-step-body${cliStep2bCollapsed ? ' collapsed' : ''}">
        <div class="planner-table-wrap">
          <table class="cleanup-table planner-compact-table">
            <thead>
              <tr>
                <th>No.</th>
                <th>Moment Name</th>
                <th>Status</th>
                <th style="text-align: right;">Avg Score</th>
                <th style="text-align: right;">Curated</th>
                <th style="text-align: right;">Pub.</th>
                <th style="text-align: right;">Pending</th>
                <th>Can Publish?</th>
                <th>Propose Next</th>
                <th>Proposed Assets &amp; Scores</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>${bodyRows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderModeMCliStep2Sim(sim?: CliStep2Simulation | null): void {
  const badgeEl = document.getElementById('mode-m-cli-sim-gate-badge');
  const bannerEl = document.getElementById('mode-m-cli-sim-gate-banner');
  const contentEl = document.getElementById('mode-m-cli-sim-content');
  if (!badgeEl || !bannerEl || !contentEl) return;

  if (!sim) {
    badgeEl.className = 'badge badge-xs badge-muted font-mono';
    badgeEl.textContent = 'Unavailable';
    bannerEl.className = 'cli-sim-gate-banner';
    bannerEl.textContent = 'CLI Step 2 simulation telemetry not available.';
    contentEl.innerHTML = '';
    return;
  }

  let badgeClass = 'badge-amber';
  let bannerClass = 'gate-curation';
  if (sim.gate === 'unlocked_publishing_candidates') {
    badgeClass = 'badge-green';
    bannerClass = 'gate-unlocked';
  } else if (sim.gate === 'auto_option_2_export') {
    badgeClass = 'badge-blue';
    bannerClass = 'gate-auto-export';
  }
  badgeEl.className = `badge badge-xs ${badgeClass} font-mono`;
  badgeEl.textContent = sim.gate_label;

  const c = sim.counts;
  const lacieChip = sim.lacie_mounted
    ? '<span class="badge badge-xs badge-green font-mono">LaCie: Mounted</span>'
    : '<span class="badge badge-xs badge-amber font-mono">LaCie: Offline (DB Estimate)</span>';
  bannerEl.className = `cli-sim-gate-banner ${bannerClass}`;
  bannerEl.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.3rem;">
      <strong>Simulated CLI Gate:</strong>
      <span class="badge badge-xs ${badgeClass} font-mono">${escapeHtml(sim.gate_label)}</span>
      <span class="badge badge-xs badge-muted font-mono">Ranked Moments: ${c.ranked_total}</span>
      <span class="badge badge-xs badge-muted font-mono">M200: ${c.m200} · M300: ${c.m300} · M100: ${c.m100}</span>
      <span class="badge badge-xs badge-muted font-mono">Option [1] Sync Needed: ${c.needs_sync_option1}</span>
      ${lacieChip}
    </div>
    <div>👉 <strong>CLI Next Behavior:</strong> ${escapeHtml(sim.next_prompt)}</div>
  `;

  const consoleRows = sim.console_moments || [];
  let needsUpdateHeaderPrinted = false;
  let upToDateHeaderPrinted = false;

  const consoleBodyHtml = !consoleRows.length
    ? '<tr><td colspan="13" class="text-center text-muted">No ranked moments in CLI Step 2 console table.</td></tr>'
    : consoleRows
      .map((m: CliStep2ConsoleMomentRow) => {
        let divider = '';
        if (m.needs_update && !needsUpdateHeaderPrinted) {
          needsUpdateHeaderPrinted = true;
          divider = `
              <tr class="cli-sim-divider-row">
                <td colspan="13">--- Moments Requiring Curation Updates (Run Option [1] to sync proposed assets to ToBeCurated) ---</td>
              </tr>
            `;
        } else if (!m.needs_update && !upToDateHeaderPrinted) {
          upToDateHeaderPrinted = true;
          divider = `
              <tr class="cli-sim-divider-row">
                <td colspan="13">--- Up-To-Date Moments (All qualified assets are already curated or in ToBeCurated) ---</td>
              </tr>
            `;
        }
        const scoreRange = `${m.avg_score.toFixed(4)} (${m.min_score.toFixed(3)}..${m.max_score.toFixed(3)})`;
        const pubAvgDisplay = m.pub_count > 0 ? `${m.pub_avg_str} (${m.pub_range_str})` : '—';
        const showCurateBtn = m.display_stage === 'M200' || m.display_stage === 'M300' || m.to_be_curated_exists;
        const rowActionHtml = showCurateBtn
          ? `<button type="button" class="btn btn-xs btn-purple btn-cli-sim-curate" data-moment-name="${escapeHtml(
            m.moment_name
          )}" title="Open Tagging & M200 Curation dialog (approve keepers ➜ Curated, Ignore/Skip rejects, delete ToBeCurated, export)">🎨 Curate</button>`
          : '<span class="text-muted font-mono" style="font-size: 0.68rem;">—</span>';
        return `${divider}
            <tr>
              <td class="font-mono text-muted">${m.no}</td>
              <td><strong class="text-primary">${escapeHtml(m.moment_name)}</strong></td>
              <td><span class="badge badge-xs ${cliStageBadgeClass(m.display_stage)} font-mono">${escapeHtml(m.display_stage)}</span></td>
              <td style="text-align: right;" class="font-mono text-amber">${m.rank_score.toFixed(4)}</td>
              <td style="text-align: right;" class="font-mono" title="Avg (Min..Max unpublished)">${escapeHtml(scoreRange)}</td>
              <td style="text-align: right;" class="font-mono">${m.assets_display}</td>
              <td style="text-align: right;" class="font-mono">${m.pub_count > 0 ? m.pub_count : '—'}</td>
              <td class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(pubAvgDisplay)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(m.to_be_curated_str)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(m.curated_str)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(m.published_str)}</td>
              <td class="font-mono" style="white-space: nowrap;" title="Last Published: ${escapeHtml(m.last_pub_str)}">${escapeHtml(m.can_publish_str)}</td>
              <td style="white-space: nowrap;">${rowActionHtml}</td>
            </tr>
          `;
      })
      .join('');

  const consoleSectionHtml = `
    <div class="cli-sim-section-block">
      <div class="cli-sim-section-heading">
        <span>${escapeHtml(sim.table_title)}</span>
        <span class="badge badge-xs badge-blue font-mono">${c.console_total} moments (${c.needs_update} Option [1] · ${c.up_to_date} up-to-date)</span>
      </div>
      <div class="planner-table-wrap">
        <table class="cleanup-table planner-compact-table">
          <thead>
            <tr>
              <th>No.</th>
              <th>Moment Name</th>
              <th>Status</th>
              <th style="text-align: right;">Rank Score</th>
              <th style="text-align: right;">Avg (Range)</th>
              <th style="text-align: right;">Assets</th>
              <th style="text-align: right;">Pub.</th>
              <th>Pub. Avg (Range)</th>
              <th>ToBeCurated?</th>
              <th>Curated?</th>
              <th>Published?</th>
              <th>Can Publish?</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${consoleBodyHtml}</tbody>
        </table>
      </div>
    </div>
  `;

  const pendingStartIdx = Math.max(1, c.console_total + 1);
  contentEl.innerHTML = consoleSectionHtml + renderCliSimPendingSection(sim, pendingStartIdx);

  document.getElementById('btn-toggle-mode-m-cli-step2b')?.addEventListener('click', btnEv => {
    cliStep2bCollapsed = !cliStep2bCollapsed;
    const bodyEl = document.getElementById('mode-m-cli-step2b-body');
    const toggleBtn = btnEv.currentTarget as HTMLButtonElement | null;
    bodyEl?.classList.toggle('collapsed', cliStep2bCollapsed);
    if (toggleBtn) {
      toggleBtn.textContent = cliStep2bCollapsed ? '▾ Expand' : '▴ Collapse';
      toggleBtn.setAttribute('aria-expanded', String(!cliStep2bCollapsed));
    }
  });

  contentEl.querySelectorAll<HTMLElement>('.cli-step2b-bucket-toggle').forEach(rowEl => {
    rowEl.addEventListener('click', () => {
      const bKey = rowEl.dataset.bucketKey || '';
      if (!bKey) return;
      if (collapsedCliStep2bBuckets.has(bKey)) {
        collapsedCliStep2bBuckets.delete(bKey);
      } else {
        collapsedCliStep2bBuckets.add(bKey);
      }
      renderModeMCliStep2Sim(sim);
    });
  });

  contentEl.querySelectorAll<HTMLButtonElement>('.btn-cli-sim-publish').forEach(btn => {
    btn.addEventListener('click', () => {
      const momentName = btn.dataset.momentName || '';
      if (momentName) void openPublishMomentModal(momentName);
    });
  });

  contentEl.querySelectorAll<HTMLButtonElement>('.btn-cli-sim-merge').forEach(btn => {
    btn.addEventListener('click', () => {
      const momentName = btn.dataset.momentName || '';
      if (momentName) void openResolveDisjointModal(momentName, '', { isHistoricalMoment: true });
    });
  });

  contentEl.querySelectorAll<HTMLButtonElement>('.btn-cli-sim-curate').forEach(btn => {
    btn.addEventListener('click', () => {
      const momentName = btn.dataset.momentName || '';
      if (momentName) void openResolveDisjointModal(momentName, '', { isHistoricalMoment: true, isCurateM200: true });
    });
  });
}

function renderModeMOverview(modeM: Partial<PlannerModeM>): void {
  const th: any = modeM.threshold || {};
  const sc: any = modeM.stage_counts || {};
  const needsSync = modeM.needs_sync_moments || [];
  const recs = modeM.actionable_recommendations || [];
  const disjoint = modeM.disjoint_recommendations || [];

  const thPill = document.getElementById('mode-m-threshold-pill');
  const momPill = document.getElementById('mode-m-moments-pill');

  if (thPill) {
    if (th.aligned) {
      thPill.className = 'badge badge-xs badge-green font-mono';
      thPill.textContent = `🎉 Threshold Aligned (${(th.current || 0.5315).toFixed(4)})`;
      thPill.title = '';
    } else {
      thPill.className = 'badge badge-xs badge-amber font-mono';
      thPill.textContent = `⚠️ Threshold ${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0).toFixed(4)}`;
      thPill.title = '';
    }
  }
  if (momPill) {
    momPill.textContent = `${sc.total_moments || 163} Moments (${sc.published_assets_total || 0} pub. assets)`;
  }

  const elSync = document.getElementById('mode-m-cnt-sync');
  const elM400 = document.getElementById('mode-m-cnt-m400');
  const elM450 = document.getElementById('mode-m-cnt-m450');
  const elM500 = document.getElementById('mode-m-cnt-m500');

  if (elSync) elSync.textContent = `${needsSync.length} moment${needsSync.length === 1 ? '' : 's'}`;
  if (elM400) elM400.textContent = `${sc.M400 || 0} moments`;
  if (elM450) elM450.textContent = `${sc.M450 || 0} moments`;
  if (elM500) elM500.textContent = `${sc.M500 || 0} moments`;

  const headlineEl = document.getElementById('mode-m-primary-headline');
  const detailEl = document.getElementById('mode-m-primary-detail');

  if (needsSync.length > 0) {
    const names = needsSync.map(m => m.moment_name).join(', ');
    if (headlineEl) {
      headlineEl.textContent = `Step 1: Sync ${needsSync.length} Moment(s) Requiring Curation Updates (${names}) ➜ Step 2: Publish Top ${recs.length} Ready Moments`;
    }
    if (detailEl) {
      detailEl.textContent = `👉 Run Option [1] to sync new qualified assets to ToBeCurated in Apple Photos, or publish top ready candidate: ${recs[0] ? `${recs[0].moment_name} (${recs[0].action})` : '—'
        }`;
    }
  } else if (!th.aligned) {
    if (headlineEl) {
      headlineEl.textContent = `Step 1: Resolve Threshold Mismatch (${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0).toFixed(4)}) before Step 2 Publishing`;
    }
    if (detailEl) {
      const unassignedCount = modeM.unassigned_total_assets || 0;
      const clusterCount = modeM.unassigned_total_clusters || (modeM.unassigned_clusters || []).length;
      detailEl.textContent = `👉 ToBeCurated sync is complete. Assign Moments to top unassigned assets (${unassignedCount} across ${clusterCount} clusters) to align threshold${recs[0] ? `; next ready candidate once aligned: ${recs[0].moment_name}` : ''
        }.`;
    }
  } else if (recs.length > 0) {
    if (headlineEl) {
      headlineEl.textContent = `Threshold Aligned (${(th.current || 0.5315).toFixed(4)}) · Top Next Candidate: "${recs[0].moment_name}" (${recs[0].action})`;
    }
    if (detailEl) {
      detailEl.textContent = `👉 ${recs.length} actionable moments ready for Shutterfly/YouTube publishing (up to 9 assets per batch) and ${disjoint.length} disjoint moments ready for merge.`;
    }
  } else {
    if (headlineEl) {
      headlineEl.textContent = `Threshold Aligned (${(th.current || 0.5315).toFixed(4)}) · ToBeCurated Synced`;
    }
    if (detailEl) {
      detailEl.textContent = `👉 No actionable moments currently ready for publishing${disjoint.length > 0 ? ` (${disjoint.length} disjoint moments ready for merge)` : ''}.`;
    }
  }

  const rawClustersForSummary = modeM.unassigned_clusters || [];
  const outstandingGroupsCount = rawClustersForSummary.filter(c => {
    const cnt = (c.assets || []).length || c.asset_count || 0;
    return Math.max(0, cnt - (c.duplicate_copy_count || 0)) > 0;
  }).length;
  const thDriverSummary = th.driver?.folder ? `#${th.driver.position} ${th.driver.folder}` : '';
  const formatMomentScoreBadge = (momentName: string, score: number) => {
    const shortName = momentName.length > 28 ? `${momentName.slice(0, 26)}…` : momentName;
    return `${shortName} · ${score.toFixed(4)}`;
  };

  const topRec = recs[0];
  const topDisjoint = disjoint[0];
  const topPublished = sc.top_published || null;
  const pubMomentsTotal = Number(sc.published_moments_total || 0);
  const pubUntaggedTotal = Number(sc.published_untagged_total ?? pubMomentsTotal);
  const pubAssetsTotal = Number(sc.published_assets_total || 0);
  const m450Count = Number(sc.M450 || 0);
  const m500Count = Number(sc.M500 || 0);

  renderPlannerPathsSummary('mode-m-paths-summary', [
    {
      num: '1',
      numTone: th.aligned && needsSync.length === 0 ? 'green' : 'amber',
      title: 'Sync ToBeCurated & Align Threshold',
      badgeText: th.aligned
        ? `Aligned · ${(th.current || 0.5315).toFixed(4)}`
        : `${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0.5315).toFixed(4)}`,
      badgeClass: th.aligned && needsSync.length === 0 ? 'badge-green' : 'badge-amber',
      badgeTitle: thDriverSummary ? `Click to jump & expand driver group: ${thDriverSummary}` : undefined,
      description: `Run Option [1] (${needsSync.length} moment(s) needing sync) and assign/ignore ${outstandingGroupsCount} outstanding unassigned group(s) until threshold aligns.`,
      footerMeta: thDriverSummary ? `Driver: ${thDriverSummary}` : `${rawClustersForSummary.length} total groups`,
      targetId: 'mode-m-step-1',
      linkLabel: 'Go to 1️⃣ Threshold & Groups ↓',
      active: !th.aligned || needsSync.length > 0 || outstandingGroupsCount > 0,
      focusItem: th.driver?.folder
        ? { containerId: 'mode-m-unassigned-list', itemName: th.driver.folder, isCluster: true }
        : undefined
    },
    {
      num: '2',
      numTone: 'green',
      title: 'Publish Top Ready Moments',
      badgeText: topRec ? formatMomentScoreBadge(topRec.moment_name, Number(topRec.avg_score || 0)) : '0 actionable',
      badgeClass: recs.length > 0 ? 'badge-green' : 'badge-outline',
      badgeTitle: topRec ? `Click to jump to publishing candidate: ${topRec.moment_name} (${Number(topRec.avg_score || 0).toFixed(4)})` : undefined,
      description: `Publish threshold-aligned Moments ready for Shutterfly / YouTube in curated batches (up to 9 assets).`,
      footerMeta: `${recs.length} actionable${th.aligned ? '' : ' · after Path 1'}`,
      targetId: 'mode-m-step-2',
      linkLabel: 'Go to 2️⃣ Publishing ↓',
      active: recs.length > 0,
      focusItem: topRec ? { containerId: 'mode-m-recs-tbody', itemName: topRec.moment_name } : undefined
    },
    {
      num: '3',
      numTone: 'purple',
      title: 'Consolidate Disjoint Moments (< 2)',
      badgeText: topDisjoint ? formatMomentScoreBadge(topDisjoint.moment_name, Number(topDisjoint.avg_score || 0)) : '0 disjoint',
      badgeClass: disjoint.length > 0 ? 'badge-amber' : 'badge-outline',
      badgeTitle: topDisjoint ? `Click to jump to disjoint Moment: ${topDisjoint.moment_name} (${Number(topDisjoint.avg_score || 0).toFixed(4)})` : undefined,
      description: `Review small single-asset disjoint Moments and merge them into neighboring chronological Moments.`,
      footerMeta: disjoint.length > 0 ? `${disjoint.length} disjoint` : '0 disjoint',
      targetId: 'mode-m-step-3',
      linkLabel: 'Go to 3️⃣ Disjoint Merge ↓',
      active: disjoint.length > 0,
      focusItem: topDisjoint ? { containerId: 'mode-m-disjoint-tbody', itemName: topDisjoint.moment_name } : undefined
    },
    {
      num: '4',
      numTone: 'blue',
      title: 'Published History',
      badgeText: topPublished
        ? formatMomentScoreBadge(topPublished.moment_name, Number(topPublished.avg_score || 0))
        : pubMomentsTotal > 0
          ? '✓ All tagged'
          : '0 published',
      badgeClass: topPublished ? 'badge-blue' : pubMomentsTotal > 0 ? 'badge-green' : 'badge-outline',
      badgeTitle: topPublished
        ? `Click to jump to top untagged published Moment: ${topPublished.moment_name} (${Number(topPublished.avg_score || 0).toFixed(4)}) · ${pubUntaggedTotal} untagged / ${pubMomentsTotal} Moments (${pubAssetsTotal} pub.)`
        : pubMomentsTotal > 0
          ? `All ${pubMomentsTotal} published Moments (${pubAssetsTotal} pub.) have been tagged`
          : undefined,
      description: 'Review Shutterfly & YouTube published albums, search history, or open live platform links.',
      footerMeta: `${pubUntaggedTotal} untagged · ${m500Count} M500 · ${m450Count} M450`,
      targetId: 'published-memories-card',
      linkLabel: 'Go to 4️⃣ Published History ↓',
      active: pubUntaggedTotal > 0,
      focusItem: topPublished ? { containerId: 'featured-moments-list', itemName: topPublished.moment_name } : undefined
    }
  ]);

  // Step 1: Sync Box
  const syncBox = document.getElementById('mode-m-sync-box');
  if (syncBox) {
    const thText = th.aligned
      ? `<span class="text-green">✅ <strong>Curation Threshold Aligned:</strong> Current <code>${(th.current || 0.5315).toFixed(4)}</code> matches target <code>${(th.historical_min || 0.5315).toFixed(4)}</code>.</span>`
      : `<span class="text-amber">⚠️ <strong>Threshold Mismatch:</strong> Current <code>${(th.current || 0).toFixed(4)}</code> exceeds target <code>${(th.historical_min || 0).toFixed(4)}</code> — assign Moments to top unassigned assets first.</span><span id="mode-m-threshold-driver-slot"></span>`;

    let syncMomentsHtml = '';
    if (needsSync.length > 0) {
      syncMomentsHtml =
        `<div style="margin-top: 0.35rem;">🔄 <strong>Moments Requiring Option [1] Sync to <code>ToBeCurated</code>:</strong> ` +
        needsSync
          .map(
            m =>
              `<span class="badge badge-xs badge-amber font-mono">${escapeHtml(m.moment_name)} (${m.stage} · ${m.assets} assets · Rank ${m.rank_score.toFixed(2)})</span>`
          )
          .join(' ') +
        `</div>`;
    } else {
      syncMomentsHtml = `<div style="margin-top: 0.3rem;" class="text-muted">All qualified assets are synced to <code>ToBeCurated</code> or <code>Curated</code>.</div>`;
    }
    syncBox.innerHTML = thText + syncMomentsHtml;
  }

  // Step 1b: Unassigned High-Rank Assets Above Threshold Clusters
  const unassignedClusters = modeM.unassigned_clusters || [];
  const totalUnassignedAssets = modeM.unassigned_total_assets || 0;
  const totalUnassignedClusters = modeM.unassigned_total_clusters || unassignedClusters.length;

  const unassignedSummaryBadge = document.getElementById('mode-m-unassigned-summary-badge');
  const unassignedSection = document.getElementById('mode-m-unassigned-section');
  const unassignedTitleEl = document.getElementById('mode-m-unassigned-title');

  unassignedClusters.forEach(cluster => {
    (cluster.assets || []).forEach(a => {
      if (a.asset_id) {
        candidateAssetMeta.set(a.asset_id, {
          ...a,
          bytes: a.file_size_bytes || 0,
          filename: a.original_filename,
          score_quartile: `Top (>${(th.historical_min || 0.5315).toFixed(4)})`,
          assigned_moment: `Proposed: ${cluster.folder} [${cluster.group_type}]`
        });
      }
    });
  });

  if (unassignedClusters.length > 0) {
    const totalDupFlagged = unassignedClusters.reduce((sum, c) => sum + (c.duplicate_copy_count || 0), 0);
    const totalUniqueAssets = Math.max(0, totalUnassignedAssets - totalDupFlagged);
    if (unassignedSummaryBadge) {
      unassignedSummaryBadge.style.display = 'inline-flex';
      unassignedSummaryBadge.textContent = `${totalUniqueAssets} unique · ${totalUnassignedAssets} unassigned · ${totalUnassignedClusters} folders`;
    }
    if (unassignedSection) {
      unassignedSection.style.display = 'block';
    }
    if (unassignedTitleEl) {
      unassignedTitleEl.textContent = `⚠️ Unassigned High-Rank Assets Above Threshold > ${(th.historical_min || 0.5315).toFixed(4)} (${totalUniqueAssets} Unique / ${totalUnassignedAssets} Total Grouped into ${totalUnassignedClusters} Proposed Moment Folder(s))`;
    }

    renderGroupingRulesPanel();
    renderUnassignedClustersList();
  } else {
    if (unassignedSummaryBadge) unassignedSummaryBadge.style.display = 'none';
    if (unassignedSection) unassignedSection.style.display = 'none';
    renderUnassignedClustersStatsBar([], []);
    updateThresholdDriverDisplay([], []);
  }

  // Step 2: Top Actionable Recommendations Table
  const recBadge = document.getElementById('mode-m-rec-badge');
  const recStatusSummary = document.getElementById('mode-m-rec-status-summary');
  const recTbody = document.getElementById('mode-m-recs-tbody');
  if (recBadge) recBadge.textContent = `${recs.length} actionable`;

  if (recStatusSummary) {
    if (!recs.length) {
      recStatusSummary.innerHTML = '';
    } else {
      const m400Cnt = recs.filter(r => r.display_stage === 'M400').length;
      const m450Cnt = recs.filter(r => r.display_stage === 'M450').length;
      const tbcReviewCnt = recs.filter(r => r.to_be_curated_exists).length;
      const cleanCnt = recs.length - tbcReviewCnt;
      const pills: string[] = [];
      if (cleanCnt > 0) {
        pills.push(`<span class="badge badge-xs badge-green font-mono" title="Fully curated with no pending ToBeCurated review">🚀 ${cleanCnt} clean</span>`);
      }
      if (tbcReviewCnt > 0) {
        pills.push(`<span class="badge badge-xs badge-amber font-mono" title="Also has uncurated assets in ToBeCurated needing review">⚠️ ${tbcReviewCnt} TBC</span>`);
      }
      if (m400Cnt > 0 || m450Cnt > 0) {
        pills.push(`<span class="badge badge-xs badge-blue font-mono">M400: ${m400Cnt} · M450: ${m450Cnt}</span>`);
      }
      recStatusSummary.innerHTML = pills.join('');
    }
  }

  if (recTbody) {
    if (!recs.length) {
      recTbody.innerHTML =
        '<tr><td colspan="10" class="text-center text-muted">No actionable publishing recommendations currently ready.</td></tr>';
    } else {
      recTbody.innerHTML = recs
        .map(r => {
          const isRepub = r.action.startsWith('Republish');
          const actionBtnClass = isRepub ? 'btn-purple' : 'btn-green';
          const actionBtn = `<button type="button" class="btn btn-xs ${actionBtnClass} btn-open-publish-moment" data-moment-name="${escapeHtml(r.moment_name)}" title="Open Publish / Republish workflow for '${escapeHtml(r.moment_name)}'">${escapeHtml(r.action)}</button>`;
          const tagBadgeHtml = renderMomentTaggedBadge(r.is_tagged, r.paradigm_confirmed, r.tag_summary);
          const stage = r.display_stage || 'M400';
          const tbcStr = r.to_be_curated_exists && (r.to_be_curated_count || 0) > 0
            ? `⚠️ ${r.to_be_curated_count}`
            : r.to_be_curated_str || '❌ No';
          const curStr = r.curated_str || '✅ Yes';
          const canPubStr = r.can_publish_str || '✅ Yes';
          return `
          <tr data-moment-name="${escapeHtml(r.moment_name)}">
            <td><strong class="text-primary">${escapeHtml(r.moment_name)}</strong>${tagBadgeHtml}</td>
            <td><span class="badge badge-xs ${cliStageBadgeClass(stage)} font-mono">${escapeHtml(stage)}</span></td>
            <td style="text-align: right;" class="font-mono text-amber">${r.avg_score.toFixed(4)}</td>
            <td style="text-align: right;" class="font-mono">${r.files}</td>
            <td style="text-align: right;" class="font-mono">${r.published}</td>
            <td class="font-mono" style="white-space: nowrap;" title="ToBeCurated status: ${escapeHtml(r.to_be_curated_str || '❌ No')}">${escapeHtml(tbcStr)}</td>
            <td class="font-mono" style="white-space: nowrap;" title="Curated LaCie/Photos folder status">${escapeHtml(curStr)}</td>
            <td class="font-mono" style="white-space: nowrap;" title="Publish readiness / cooldown">${escapeHtml(canPubStr)}</td>
            <td>${actionBtn}</td>
            <td class="font-mono text-muted" style="font-size: 0.69rem; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(r.details)}">
              ${escapeHtml(r.details)}
            </td>
          </tr>
        `;
        })
        .join('');
      recTbody.querySelectorAll<HTMLButtonElement>('.btn-open-publish-moment').forEach(btn => {
        btn.addEventListener('click', () => {
          const momentName = btn.dataset.momentName || '';
          if (momentName) void openPublishMomentModal(momentName);
        });
      });
    }
  }
  renderModeMCliStep2Sim(modeM.cli_step2_sim);

  // Step 3: Disjoint Moments Table
  const disjBadge = document.getElementById('mode-m-disjoint-badge');
  const disjTbody = document.getElementById('mode-m-disjoint-tbody');
  if (disjBadge) disjBadge.textContent = `${disjoint.length} disjoint`;

  if (disjTbody) {
    if (!disjoint.length) {
      disjTbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted">No disjoint moments (&lt;2 assets) detected.</td></tr>';
    } else {
      disjTbody.innerHTML = disjoint
        .map(d => {
          const assetIds = d.asset_ids || [];
          const firstAssetId = assetIds[0] || '';
          const thumbHtml = firstAssetId
            ? `<button type="button" class="disjoint-row-thumb-btn btn-preview-disjoint-asset" data-asset-id="${escapeHtml(firstAssetId)}" data-moment-name="${escapeHtml(d.moment_name)}" title="Preview assets in ${escapeHtml(d.moment_name)}">
                <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(firstAssetId)}" alt="${escapeHtml(d.moment_name)}" loading="lazy" />
              </button>`
            : '';
          const sugTarget = d.suggested_target || '';
          const taggedBadgeHtml = renderMomentTaggedBadge(
            d.is_tagged,
            d.paradigm_confirmed,
            d.tag_summary,
            'awaiting merge'
          );
          return `
            <tr data-moment-name="${escapeHtml(d.moment_name)}"${d.is_tagged ? ' style="opacity: 0.84;"' : ''}>
              <td>
                <div class="disjoint-row-title">
                  ${thumbHtml}
                  <strong class="text-primary">${escapeHtml(d.moment_name)}</strong>
                  ${taggedBadgeHtml}
                </div>
              </td>
              <td style="text-align: right;" class="font-mono">${d.avg_score.toFixed(4)}</td>
              <td style="text-align: right;" class="font-mono">${d.files}</td>
              <td style="font-size: 0.72rem; color: var(--accent-amber);">${escapeHtml(d.details)}</td>
              <td>
                <button
                  type="button"
                  class="btn btn-xs btn-amber btn-open-resolve-disjoint"
                  data-moment-name="${escapeHtml(d.moment_name)}"
                  data-suggested-target="${escapeHtml(sugTarget)}"
                  title="Inspect &amp; merge, skip publishing, or ignore '${escapeHtml(d.moment_name)}'"
                >🔀 Resolve</button>
              </td>
            </tr>
          `;
        })
        .join('');

      disjTbody.querySelectorAll<HTMLButtonElement>('.btn-open-resolve-disjoint').forEach(btn => {
        btn.addEventListener('click', () => {
          const momentName = btn.dataset.momentName || '';
          const suggestedTarget = btn.dataset.suggestedTarget || '';
          if (momentName) void openResolveDisjointModal(momentName, suggestedTarget);
        });
      });

      disjTbody.querySelectorAll<HTMLButtonElement>('.btn-preview-disjoint-asset').forEach(btn => {
        btn.addEventListener('click', () => {
          const aid = btn.dataset.assetId || '';
          const momentName = btn.dataset.momentName || '';
          const match = disjoint.find(item => item.moment_name === momentName);
          const ids = match?.asset_ids?.length ? match.asset_ids : aid ? [aid] : [];
          if (aid) {
            openCleanupPreviewModal(aid, {
              assetIds: ids,
              groupLabel: momentName,
              hideMarkRemoved: true
            });
          }
        });
      });
    }
  }
}

type UnassignedClusterItem = NonNullable<NonNullable<PlannerModeM>['unassigned_clusters']>[number];

function sortNormalizedClusters(clusters: UnassignedClusterItem[]): UnassignedClusterItem[] {
  const getClusterSortTier = (c: UnassignedClusterItem): number => {
    const cnt = c.assets.length || c.asset_count || 0;
    const uniqueCnt = Math.max(0, cnt - (c.duplicate_copy_count || 0));
    if (uniqueCnt === 0) return 2;
    if (c.rule_id === 'misdated_duplicate_triage') return 1;
    return 0;
  };

  return [...clusters].sort((a, b) => {
    const tierA = getClusterSortTier(a);
    const tierB = getClusterSortTier(b);
    if (tierA !== tierB) return tierA - tierB;
    const cntA = (a.assets || []).length || a.asset_count || 0;
    const cntB = (b.assets || []).length || b.asset_count || 0;
    const uniqueA = Math.max(0, cntA - (a.duplicate_copy_count || 0));
    const uniqueB = Math.max(0, cntB - (b.duplicate_copy_count || 0));
    if (unassignedSortMode === 'size') {
      if (uniqueB !== uniqueA) return uniqueB - uniqueA;
      if (cntB !== cntA) return cntB - cntA;
      if (b.max_score !== a.max_score) return b.max_score - a.max_score;
      return (a.folder || '').localeCompare(b.folder || '');
    } else if (unassignedSortMode === 'score') {
      if (b.max_score !== a.max_score) return b.max_score - a.max_score;
      if (uniqueB !== uniqueA) return uniqueB - uniqueA;
      if (cntB !== cntA) return cntB - cntA;
      return (a.folder || '').localeCompare(b.folder || '');
    } else {
      return (a.folder || '').localeCompare(b.folder || '');
    }
  });
}

function jumpToUnassignedCluster(folder: string): void {
  if (!folder) return;
  ensureModeMStepExpanded('mode-m-step-1');
  if (unassignedSearchQuery) {
    unassignedSearchQuery = '';
    const searchEl = document.getElementById('mode-m-unassigned-search') as HTMLInputElement | null;
    if (searchEl) searchEl.value = '';
    expandedUnassignedFolders.add(folder);
    renderUnassignedClustersList();
  } else {
    expandedUnassignedFolders.add(folder);
  }
  const listEl = document.getElementById('mode-m-unassigned-list');
  const cards = listEl?.querySelectorAll<HTMLElement>('.unassigned-cluster-card') || [];
  let targetCard: HTMLElement | null = null;
  cards.forEach(card => {
    if (card.dataset.clusterFolder === folder) targetCard = card;
  });
  if (targetCard) {
    const card = targetCard as HTMLElement;
    card.classList.add('expanded');
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('cluster-highlight');
    window.setTimeout(() => card.classList.remove('cluster-highlight'), 2200);
  }
}

function updateThresholdDriverDisplay(
  allSorted: UnassignedClusterItem[],
  visibleSorted: UnassignedClusterItem[]
): void {
  const th = plannerOverviewData?.mode_m?.threshold;
  const thPill = document.getElementById('mode-m-threshold-pill');
  const driverSlot = document.getElementById('mode-m-threshold-driver-slot');
  if (!th || th.aligned) {
    if (driverSlot) driverSlot.innerHTML = '';
    return;
  }

  const backendDriver = th.driver || null;
  const findIn = (arr: UnassignedClusterItem[]) => {
    if (backendDriver?.asset_id) {
      const byAidIdx = arr.findIndex(c => (c.assets || []).some(a => a.asset_id === backendDriver.asset_id));
      if (byAidIdx >= 0) return { idx: byAidIdx + 1, cluster: arr[byAidIdx] };
    }
    if (backendDriver?.folder) {
      const byFolderIdx = arr.findIndex(c => c.folder === backendDriver.folder);
      if (byFolderIdx >= 0) return { idx: byFolderIdx + 1, cluster: arr[byFolderIdx] };
    }
    if (arr.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < arr.length; i++) {
        if ((arr[i].max_score || 0) > (arr[bestIdx].max_score || 0)) bestIdx = i;
      }
      return { idx: bestIdx + 1, cluster: arr[bestIdx] };
    }
    return null;
  };

  const visibleMatch = findIn(visibleSorted);
  const fullMatch = findIn(allSorted);
  const resolved = visibleMatch || fullMatch;

  const folderName = resolved?.cluster.folder || backendDriver?.folder || '';
  const posNum = visibleMatch?.idx ?? fullMatch?.idx ?? backendDriver?.position ?? 0;
  const isFilteredOut = !visibleMatch && Boolean(unassignedSearchQuery) && Boolean(fullMatch);

  const cnt = resolved
    ? (resolved.cluster.assets || []).length || resolved.cluster.asset_count || 0
    : backendDriver?.asset_count || 0;
  const uniqueCnt = resolved
    ? Math.max(0, cnt - (resolved.cluster.duplicate_copy_count || 0))
    : backendDriver?.unique_count || 0;
  const filenameNote = backendDriver?.filename ? ` (${backendDriver.filename})` : '';

  if (thPill && folderName && posNum > 0) {
    const shortName = folderName.length > 26 ? `${folderName.slice(0, 24)}…` : folderName;
    thPill.textContent = `⚠️ Threshold ${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0).toFixed(4)} · #${posNum} ${shortName}`;
    thPill.title = `Caused by group #${posNum}: ${folderName}${filenameNote} — ${uniqueCnt} unique / ${cnt} asset(s)`;
  }

  if (driverSlot) {
    if (!folderName || posNum <= 0) {
      driverSlot.innerHTML = '';
      return;
    }
    const statusNote = uniqueCnt === 0 ? `0 unique · ${cnt} dup` : `${uniqueCnt} unique`;
    const filterTag = isFilteredOut ? ' · hidden by filter' : '';
    driverSlot.innerHTML = `<button type="button" class="threshold-driver-pill" id="btn-jump-threshold-driver" title="Driven by${escapeHtml(filenameNote)} in cluster #${posNum} (${escapeHtml(folderName)}). Click to jump &amp; expand.">📌 #${posNum} ${escapeHtml(folderName)} (${escapeHtml(statusNote)}${escapeHtml(filterTag)})</button>`;
    document.getElementById('btn-jump-threshold-driver')?.addEventListener('click', () => {
      jumpToUnassignedCluster(folderName);
    });
  }
}

function renderUnassignedClustersStatsBar(
  allSorted: UnassignedClusterItem[],
  visibleSorted: UnassignedClusterItem[]
): void {
  const bar = document.getElementById('mode-m-clusters-stats-bar');
  if (!bar) return;
  if (!allSorted.length) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }

  const outstanding = allSorted.filter(c => {
    const cnt = c.assets.length || c.asset_count || 0;
    return Math.max(0, cnt - (c.duplicate_copy_count || 0)) > 0;
  });
  const completeCount = allSorted.length - outstanding.length;
  const sourceForMonths = outstanding.length > 0 ? outstanding : allSorted;

  const monthStats = new Map<string, { groups: number; assets: number }>();
  for (const c of sourceForMonths) {
    const clusterMonths = new Set<string>();
    for (const a of c.assets || []) {
      const m = (a.month || '').trim();
      if (!m) continue;
      clusterMonths.add(m);
      const cur = monthStats.get(m) || { groups: 0, assets: 0 };
      cur.assets += 1;
      monthStats.set(m, cur);
    }
    if (clusterMonths.size === 0 && c.months) {
      for (const m of c.months.split(',').map(x => x.trim()).filter(Boolean)) {
        clusterMonths.add(m);
        if (!monthStats.has(m)) monthStats.set(m, { groups: 0, assets: 0 });
      }
    }
    clusterMonths.forEach(m => {
      const cur = monthStats.get(m);
      if (cur) cur.groups += 1;
    });
  }

  const sortedMonths = Array.from(monthStats.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const filterNote = unassignedSearchQuery
    ? `<span class="badge badge-xs badge-purple font-mono">Showing ${visibleSorted.length}/${allSorted.length}</span>`
    : '';
  const completeNote =
    completeCount > 0 ? `<span class="badge badge-xs badge-green font-mono">+${completeCount} complete</span>` : '';

  const monthChipsHtml = sortedMonths
    .map(([m, st]) => {
      const isActive = unassignedSearchQuery === m.toLowerCase();
      return `<button type="button" class="unassigned-month-chip${isActive ? ' active' : ''}" data-filter-month="${escapeHtml(m)}" title="Month batch ${escapeHtml(m)}: ${st.groups} group(s), ${st.assets} asset(s) — click to filter">${escapeHtml(m)} <span>(${st.groups})</span></button>`;
    })
    .join('');

  bar.style.display = 'flex';
  bar.innerHTML = `
    <div class="unassigned-stats-summary">
      <span>📁 <strong class="text-amber">${outstanding.length}</strong> outstanding group${outstanding.length === 1 ? '' : 's'}</span>
      ${completeNote}
      ${filterNote}
      <span>•</span>
      <span>📅 <strong>${sortedMonths.length}</strong> month batch${sortedMonths.length === 1 ? '' : 'es'}:</span>
    </div>
    <div class="unassigned-months-chips">${monthChipsHtml}</div>
  `;

  bar.querySelectorAll<HTMLButtonElement>('[data-filter-month]').forEach(btn => {
    btn.addEventListener('click', () => {
      const month = (btn.dataset.filterMonth || '').trim();
      if (!month) return;
      const nextQuery = unassignedSearchQuery === month.toLowerCase() ? '' : month;
      unassignedSearchQuery = nextQuery.toLowerCase();
      const searchEl = document.getElementById('mode-m-unassigned-search') as HTMLInputElement | null;
      if (searchEl) searchEl.value = nextQuery;
      renderUnassignedClustersList();
    });
  });
}

function renderUnassignedClustersList(): void {
  const listEl = document.getElementById('mode-m-unassigned-list');
  if (!listEl) return;

  const rawClusters = plannerOverviewData?.mode_m?.unassigned_clusters || [];

  if (!rawClusters.length) {
    listEl.innerHTML = '<div class="text-center text-muted" style="padding: 1rem;">No unassigned high-rank asset clusters found.</div>';
    renderUnassignedClustersStatsBar([], []);
    updateThresholdDriverDisplay([], []);
    return;
  }

  const normalizedClusters = rawClusters
    .map(c => {
      const visibleAssets = c.assets || [];
      const dupCount = visibleAssets.filter(a => a.is_duplicate_copy).length;
      const maxScore = visibleAssets.length ? Math.max(...visibleAssets.map(a => a.score_normalized)) : c.max_score;
      const minScore = visibleAssets.length ? Math.min(...visibleAssets.map(a => a.score_normalized)) : c.min_score;
      const scoreSpan =
        visibleAssets.length <= 1 ? maxScore.toFixed(4) : `${maxScore.toFixed(4)} .. ${minScore.toFixed(4)}`;
      return {
        ...c,
        assets: visibleAssets,
        asset_count: visibleAssets.length,
        duplicate_copy_count: dupCount,
        max_score: maxScore,
        min_score: minScore,
        score_span: visibleAssets.length ? scoreSpan : c.score_span
      };
    })
    .filter(c => c.assets.length > 0);

  const allSorted = sortNormalizedClusters(normalizedClusters);

  let sorted = allSorted;
  if (unassignedSearchQuery) {
    sorted = allSorted.filter(c => {
      if ((c.folder || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.group_type || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.rule_label || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.rule_reason || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.months || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      return (c.assets || []).some(
        a =>
          (a.original_filename || '').toLowerCase().includes(unassignedSearchQuery) ||
          (a.notes || '').toLowerCase().includes(unassignedSearchQuery) ||
          (a.camera_model || '').toLowerCase().includes(unassignedSearchQuery)
      );
    });
  }

  renderUnassignedClustersStatsBar(allSorted, sorted);
  updateThresholdDriverDisplay(allSorted, sorted);

  if (!sorted.length) {
    listEl.innerHTML = unassignedSearchQuery
      ? `<div class="text-center text-muted" style="padding: 1rem;">No clusters match "${escapeHtml(unassignedSearchQuery)}".</div>`
      : '<div class="text-center text-muted" style="padding: 1rem;">All visible assets in these clusters are secondary Photos duplicate copies.</div>';
    return;
  }

  clusterPreviewAssetIds.clear();

  listEl.innerHTML = sorted
    .map((cluster, idx) => {
      const assets = cluster.assets || [];
      const count = assets.length || cluster.asset_count || 0;
      const uniqueCount = Math.max(0, count - (cluster.duplicate_copy_count || 0));
      const isCompleteGroup = uniqueCount === 0;
      const isExpanded = expandedUnassignedFolders.has(cluster.folder);
      const previewableAssets = assets.filter(a => a.asset_id);
      clusterPreviewAssetIds.set(
        cluster.folder,
        previewableAssets.map(a => a.asset_id)
      );

      let typeBadgeClass = 'badge-amber';
      if (cluster.rule_id === 'misdated_duplicate_triage') {
        typeBadgeClass = 'badge-red';
      } else if ((cluster.group_type || '').includes('Proposed New')) {
        typeBadgeClass = 'badge-purple';
      } else if ((cluster.group_type || '').includes('Existing')) {
        typeBadgeClass = 'badge-green';
      }

      const sizeBadgeClass = count >= 10 ? 'badge-purple' : count >= 3 ? 'badge-amber' : 'badge-outline';

      const previewAssets = previewableAssets.slice(0, 5);
      const nextExtraAsset = previewableAssets[5];
      const extraCount = Math.max(0, previewableAssets.length - previewAssets.length);
      const extraThumbHtml =
        extraCount > 0 && nextExtraAsset
          ? `<span class="unassigned-more-thumbs" data-preview-asset-id="${escapeHtml(nextExtraAsset.asset_id)}" style="cursor: pointer;" title="Preview remaining ${extraCount} asset(s) in ${escapeHtml(cluster.folder)}">+${extraCount}</span>`
          : extraCount > 0
            ? `<span class="unassigned-more-thumbs">+${extraCount}</span>`
            : '';
      const thumbStripHtml =
        previewAssets
          .map(a => {
            const thumbUrl = `/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}`;
            const isVideo = a.media_type === 'video';
            return `
        <div class="unassigned-mini-thumb" data-preview-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(a.original_filename)} · Score ${a.score_normalized.toFixed(4)} · ${escapeHtml(a.capture_timestamp)} (Click to preview)">
          <img src="${thumbUrl}" loading="lazy" alt="${escapeHtml(a.original_filename)}" onerror="this.style.display='none'" />
          ${isVideo ? '<span class="mini-play-dot">▶</span>' : ''}
        </div>
      `;
          })
          .join('') + extraThumbHtml;

      const selectedInCluster = clusterAssetSelection.get(cluster.folder) || new Set<string>();
      const dateMatch = (cluster.folder || '').match(/^(\d{4}-\d{2}-\d{2})/);
      const defaultSplitPlaceholder = dateMatch
        ? `${dateMatch[1]} - New Event Name`
        : 'New Moment / Event Name';

      const rowsHtml = assets
        .map((a, aIdx) => {
          const hasUuid = Boolean(a.asset_id);
          const isRowChecked = hasUuid && selectedInCluster.has(a.asset_id);
          const isVideo = a.media_type === 'video';
          const ext = (a.original_filename.split('.').pop() || '').toUpperCase();
          const thumbUrl = hasUuid ? `/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}` : '';
          const durStr = isVideo && a.duration_sec > 0 ? formatDuration(a.duration_sec) : '';
          const sizeStr =
            a.file_size_mb > 0
              ? a.file_size_mb >= 1024
                ? `${(a.file_size_mb / 1024).toFixed(2)} GB`
                : `${a.file_size_mb.toFixed(1)} MB`
              : '—';
          const resStr = a.width && a.height ? `${a.width}×${a.height}` : '';
          const devStr = a.camera_model
            ? `${a.camera_model}${a.primary_owner && a.primary_owner !== 'Unassigned' ? ' · ' + a.primary_owner : ''}`
            : '';

          const thumbCell = hasUuid
            ? `
        <div class="cleanup-thumb-wrap" data-preview-asset-id="${escapeHtml(a.asset_id)}" title="Click to preview ${escapeHtml(a.original_filename)}" style="width: 52px; height: 38px;">
          <img class="cleanup-thumb-img" src="${thumbUrl}" loading="lazy" alt="${escapeHtml(a.original_filename)}" onerror="this.style.display='none';" />
          <span class="cleanup-thumb-badge">${escapeHtml(ext.slice(0, 4))}</span>
          ${isVideo ? '<span class="cleanup-thumb-play">▶</span>' : ''}
        </div>
      `
            : `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(ext)}</span>`;

          const notesHtml = a.notes
            ? `<span class="text-amber" style="font-size: 0.68rem;">⟵ ${escapeHtml(a.notes)}</span>`
            : `<span class="text-muted" style="font-size: 0.68rem;">—</span>`;

          const actionBtn = hasUuid
            ? `<button class="btn btn-xs btn-outline btn-cleanup-preview" data-asset-id="${escapeHtml(a.asset_id)}" title="Preview full asset">👁️ Preview</button>`
            : `<span class="text-muted">—</span>`;

          const dupBadgeHtml = a.is_duplicate_copy
            ? `<span class="badge badge-xs badge-amber" style="font-size: 0.58rem; margin-left: 0.3rem;" title="Flagged by Media-Intake Dedup — click 'Intake Dedup &amp; Ignore' to move to Ignore album">♻️ Dup Copy</span>`
            : '';

          const checkboxCell =
            count > 1 && hasUuid
              ? `<td style="width: 28px;"><input type="checkbox" class="cluster-asset-checkbox" data-cluster-folder="${escapeHtml(cluster.folder)}" data-asset-id="${escapeHtml(a.asset_id)}" ${isRowChecked ? 'checked' : ''} /></td>`
              : count > 1
                ? `<td style="width: 28px;"></td>`
                : '';

          return `
        <tr>
          ${checkboxCell}
          <td class="text-muted font-mono" style="width: 28px;">${aIdx + 1}</td>
          <td style="width: 56px;">${thumbCell}</td>
          <td>
            <div class="font-mono" style="font-weight: 600; color: var(--text-primary); font-size: 0.75rem;">${escapeHtml(a.original_filename)}${dupBadgeHtml}</div>
            <div class="font-mono text-muted" style="font-size: 0.65rem;">
              ${escapeHtml([resStr, devStr].filter(Boolean).join(' · ') || a.month)}
            </div>
          </td>
          <td style="text-align: right;" class="font-mono text-amber"><strong>${a.score_normalized.toFixed(4)}</strong></td>
          <td class="font-mono" style="font-size: 0.71rem; white-space: nowrap;">${escapeHtml(a.capture_timestamp)}</td>
          <td class="font-mono" style="font-size: 0.7rem; white-space: nowrap;">
            ${isVideo ? `<span class="text-purple">🎥 ${escapeHtml(durStr || ext)}</span>` : `<span class="text-secondary">📷 ${escapeHtml(ext)}</span>`}
            <span class="text-muted"> · ${escapeHtml(sizeStr)}</span>
          </td>
          <td>${notesHtml}</td>
          <td style="text-align: right;">${actionBtn}</td>
        </tr>
      `;
        })
        .join('');

      const splitToolbarHtml =
        count > 1
          ? `
        <div class="cluster-split-toolbar" data-split-toolbar="${escapeHtml(cluster.folder)}">
          <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
            <span class="badge badge-xs ${selectedInCluster.size > 0 ? 'badge-purple' : 'badge-outline'} font-mono cluster-selected-count">${selectedInCluster.size} selected</span>
            <input
              type="text"
              class="form-control form-control-sm cluster-split-name-input"
              placeholder="${escapeHtml(defaultSplitPlaceholder)}"
              value="${dateMatch ? escapeHtml(`${dateMatch[1]} - `) : ''}"
              style="width: 250px; padding: 0.2rem 0.5rem; font-size: 0.72rem;"
            />
          </div>
          <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
            <button
              type="button"
              class="btn btn-xs btn-outline btn-split-selected-assets"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Move checked assets into a separate Proposed Moment cluster with the name above"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              ✂️ Split to Event
            </button>
            <button
              type="button"
              class="btn btn-xs btn-outline btn-remove-selected-assets"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Refuse grouping for checked assets and break them out individually"
              style="color: #fca5a5; border-color: rgba(239,68,68,0.35);"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              🚫 Remove from Group
            </button>
            <button
              type="button"
              class="btn btn-xs btn-danger btn-ignore-selected-assets"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Move checked assets directly to Apple Photos Ignore album"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              🗑️ Move Selected to Ignore
            </button>
            <button
              type="button"
              class="btn btn-xs btn-purple btn-create-moment-selected"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Apply or create an Apple Photos Moment directly from only the checked assets"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              ✨ Apply Moment (Selected)
            </button>
          </div>
        </div>
      `
          : '';

      return `
      <div class="unassigned-cluster-card ${isExpanded ? 'expanded' : ''}${isCompleteGroup ? ' cluster-complete' : ''}" data-cluster-folder="${escapeHtml(cluster.folder)}">
        <div class="unassigned-cluster-header" data-toggle-cluster="${escapeHtml(cluster.folder)}">
          <div class="unassigned-cluster-left">
            <span class="unassigned-cluster-chevron">▶</span>
            <span class="unassigned-cluster-rank font-mono">#${idx + 1}</span>
            <div class="unassigned-cluster-info">
              <div class="unassigned-cluster-title-row">
                <span class="unassigned-cluster-folder">${count === 1 && (cluster.rule_id === 'ungrouped' || cluster.rule_id === 'refused_cluster') ? '🖼️' : '📁'} ${escapeHtml(cluster.folder)}</span>
                ${isCompleteGroup
          ? `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.62rem;" title="Complete — all ${count} assets in this group are flagged as duplicate copies (no unique assets remain)">✅ Complete (0 unique)</span>`
          : `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.62rem;" title="Unique files identified after Media-Intake dedup (${count} total - ${cluster.duplicate_copy_count || 0} dup flagged)">✓ ${uniqueCount} unique</span>`
        }
                <span class="badge badge-xs ${sizeBadgeClass} font-mono">${count} asset${count === 1 ? '' : 's'}</span>
                <span class="badge badge-xs ${typeBadgeClass}" style="font-size: 0.64rem;">${escapeHtml(cluster.group_type)}</span>
                ${cluster.rule_label
          ? `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.61rem;" title="${escapeHtml(cluster.rule_reason || cluster.rule_label)}">⚖️ ${escapeHtml(cluster.rule_label)}</span>`
          : ''
        }
                ${(cluster.duplicate_copy_count || 0) > 0
          ? `<span class="badge badge-xs badge-amber font-mono" style="font-size: 0.62rem;" title="Potential duplicate copy flagged — review via Intake Dedup & Ignore">♻️ ${cluster.duplicate_copy_count} Dup Flagged</span>`
          : ''
        }
              </div>
              <div class="unassigned-cluster-meta-row font-mono">
                <span>Score: <strong class="text-amber">${escapeHtml(cluster.score_span)}</strong></span>
                <span>•</span>
                <span>Month(s): <strong>${escapeHtml(cluster.months)}</strong></span>
                ${cluster.rule_reason
          ? `<span>•</span><span class="text-secondary">${escapeHtml(cluster.rule_reason)}</span>`
          : ''
        }
                <span>•</span>
                <span>Log #[${cluster.orig_rank}]</span>
              </div>
            </div>
          </div>
          <div class="unassigned-cluster-right">
            <div class="unassigned-thumb-strip">
              ${thumbStripHtml}
            </div>
            ${cluster.rule_id === 'custom_split'
          ? `<button
              class="btn btn-xs btn-outline btn-clear-split-group"
              data-clear-split-group="${escapeHtml(cluster.folder)}"
              title="Undo manual event split and return assets to automatic grouping"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              ↩️ Undo Split
            </button>`
          : ''
        }
            ${count > 1
          ? `<button
              class="btn btn-xs btn-outline btn-refuse-cluster-group"
              data-refuse-cluster="${escapeHtml(cluster.folder)}"
              title="Refuse '${escapeHtml(cluster.rule_label || 'grouping')}' rule for this group and split into individual assets"
              style="white-space: nowrap; flex-shrink: 0; color: #fca5a5; border-color: rgba(239,68,68,0.35);"
            >
              🚫 Refuse Group
            </button>`
          : cluster.refused_from_group
            ? `<button
              class="btn btn-xs btn-outline btn-restore-cluster-group"
              data-restore-cluster="${escapeHtml(cluster.refused_from_group)}"
              title="Restore grouping for '${escapeHtml(cluster.refused_from_group)}'"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              ↩️ Re-group
            </button>`
            : ''
        }
            ${cluster.rule_id === 'misdated_duplicate_triage' || isCompleteGroup
          ? `<button
              class="btn btn-xs btn-danger btn-ignore-triage-cluster"
              data-ignore-cluster="${escapeHtml(cluster.folder)}"
              title="Move all ${count} duplicate/flagged assets into Apple Photos Ignore album"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              🗑️ Ignore All (${count})
            </button>`
          : ''
        }
            <button
              class="btn btn-xs btn-purple btn-create-moment-from-cluster"
              data-cluster-folder="${escapeHtml(cluster.folder)}"
              title="Apply or create this Moment album in Apple Photos via AppleScript"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              ✨ Apply Moment
            </button>
          </div>
        </div>
        <div class="unassigned-cluster-body">
          ${splitToolbarHtml}
          <table class="cleanup-table planner-compact-table">
            <thead>
              <tr>
                ${count > 1 ? `<th style="width: 28px;"><input type="checkbox" class="cluster-select-all-checkbox" data-cluster-folder="${escapeHtml(cluster.folder)}" title="Select all assets in this cluster" /></th>` : ''}
                <th>#</th>
                <th>Preview</th>
                <th>Filename &amp; Device</th>
                <th style="text-align: right;">Score</th>
                <th>Captured Timestamp</th>
                <th>Type / Length</th>
                <th>Proximity / Notes</th>
                <th style="text-align: right;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
      </div>
    `;
    })
    .join('');

  listEl.querySelectorAll<HTMLElement>('[data-toggle-cluster]').forEach(headerEl => {
    headerEl.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-preview-asset-id], .btn-create-moment-from-cluster, .btn-refuse-cluster-group, .btn-restore-cluster-group, .btn-clear-split-group, .btn-ignore-triage-cluster')) return;
      const folder = headerEl.dataset.toggleCluster;
      if (!folder) return;
      if (expandedUnassignedFolders.has(folder)) {
        expandedUnassignedFolders.delete(folder);
      } else {
        expandedUnassignedFolders.add(folder);
      }
      const card = headerEl.closest('.unassigned-cluster-card');
      card?.classList.toggle('expanded', expandedUnassignedFolders.has(folder));
    });
  });

  const syncClusterToolbarUI = (cardEl: Element | null, folder: string) => {
    if (!cardEl) return;
    const sel = clusterAssetSelection.get(folder) || new Set<string>();
    const countBadge = cardEl.querySelector('.cluster-selected-count');
    if (countBadge) {
      countBadge.textContent = `${sel.size} selected`;
      countBadge.className = `badge badge-xs ${sel.size > 0 ? 'badge-purple' : 'badge-outline'} font-mono cluster-selected-count`;
    }
    cardEl.querySelectorAll<HTMLButtonElement>('.btn-split-selected-assets, .btn-remove-selected-assets, .btn-ignore-selected-assets, .btn-create-moment-selected').forEach(b => {
      b.disabled = sel.size === 0;
    });
  };

  listEl.querySelectorAll<HTMLInputElement>('.cluster-asset-checkbox').forEach(cb => {
    cb.addEventListener('change', () => {
      const folder = cb.dataset.clusterFolder || '';
      const aid = cb.dataset.assetId || '';
      if (!folder || !aid) return;
      if (!clusterAssetSelection.has(folder)) clusterAssetSelection.set(folder, new Set());
      const sel = clusterAssetSelection.get(folder)!;
      if (cb.checked) sel.add(aid);
      else sel.delete(aid);
      syncClusterToolbarUI(cb.closest('.unassigned-cluster-card'), folder);
    });
  });

  listEl.querySelectorAll<HTMLInputElement>('.cluster-select-all-checkbox').forEach(masterCb => {
    masterCb.addEventListener('change', () => {
      const folder = masterCb.dataset.clusterFolder || '';
      const cardEl = masterCb.closest('.unassigned-cluster-card');
      if (!folder || !cardEl) return;
      const sel = new Set<string>();
      cardEl.querySelectorAll<HTMLInputElement>('.cluster-asset-checkbox').forEach(cb => {
        cb.checked = masterCb.checked;
        if (masterCb.checked && cb.dataset.assetId) sel.add(cb.dataset.assetId);
      });
      clusterAssetSelection.set(folder, sel);
      syncClusterToolbarUI(cardEl, folder);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-split-selected-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const sel = Array.from(clusterAssetSelection.get(folder) || []);
      if (!folder || !sel.length) return;
      const toolbar = btn.closest('.cluster-split-toolbar');
      const inputEl = toolbar?.querySelector<HTMLInputElement>('.cluster-split-name-input');
      const rawName = (inputEl?.value || '').trim();
      const targetGroup = rawName && !rawName.endsWith(' -')
        ? rawName
        : `${rawName.replace(/\s*-\s*$/, '') || 'Separate Event'} - Split Event`;
      clusterAssetSelection.delete(folder);
      expandedUnassignedFolders.add(targetGroup);
      void updateGroupingRules({
        split_asset_ids: sel,
        split_target_group: targetGroup,
        split_source_group: folder
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-remove-selected-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const sel = Array.from(clusterAssetSelection.get(folder) || []);
      if (!folder || !sel.length) return;
      clusterAssetSelection.delete(folder);
      void updateGroupingRules({
        split_asset_ids: sel,
        split_target_group: '__INDIVIDUAL__',
        split_source_group: folder
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ignore-selected-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const sel = Array.from(clusterAssetSelection.get(folder) || []);
      if (!folder || !sel.length) return;
      if (!window.confirm(`Move ${sel.length} selected asset(s) from "${folder}" to Apple Photos 'Ignore' album?`)) return;
      clusterAssetSelection.delete(folder);
      void moveAssetsToIgnoreAlbum(sel, btn);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ignore-triage-cluster').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const folder = btn.dataset.ignoreCluster || '';
      const cluster = (plannerOverviewData?.mode_m?.unassigned_clusters || []).find(c => c.folder === folder);
      if (!cluster) return;
      const allIds = (cluster.assets || []).map(a => a.asset_id).filter(Boolean);
      if (!allIds.length) return;
      if (!window.confirm(`Move all ${allIds.length} duplicate/flagged asset(s) in "${folder}" to Apple Photos 'Ignore' album?`)) return;
      clusterAssetSelection.delete(folder);
      void moveAssetsToIgnoreAlbum(allIds, btn);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-create-moment-selected').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const selSet = clusterAssetSelection.get(folder);
      const cluster = (plannerOverviewData?.mode_m?.unassigned_clusters || []).find(c => c.folder === folder);
      if (!cluster || !selSet || !selSet.size) return;
      const selectedAssets = (cluster.assets || []).filter(a => a.asset_id && selSet.has(a.asset_id));
      const allIds = selectedAssets.map(a => a.asset_id);
      const toolbar = btn.closest('.cluster-split-toolbar');
      const typedName = (toolbar?.querySelector<HTMLInputElement>('.cluster-split-name-input')?.value || '').trim();
      const prefillName = typedName && !typedName.endsWith(' -') && !/uncategorized/i.test(typedName) ? typedName : '';
      void openResolveDisjointModal(folder, prefillName, {
        assetIds: allIds,
        isUnassignedCluster: true
      });
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-clear-split-group').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cg = btn.dataset.clearSplitGroup;
      if (cg) {
        void updateGroupingRules({ clear_split_group: cg });
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-refuse-cluster-group').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const clusterKey = btn.dataset.refuseCluster;
      if (clusterKey) {
        void updateGroupingRules({ refuse_cluster: clusterKey });
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-restore-cluster-group').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const clusterKey = btn.dataset.restoreCluster;
      if (clusterKey) {
        void updateGroupingRules({ restore_cluster: clusterKey });
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-create-moment-from-cluster').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const folder = btn.dataset.clusterFolder || '';
      const cluster = (plannerOverviewData?.mode_m?.unassigned_clusters || []).find(c => c.folder === folder);
      if (!cluster) return;
      const allIds = (cluster.assets || []).map(a => a.asset_id).filter(Boolean);
      const isUncategorized = /uncategorized/i.test(cluster.folder);
      const prefillName = isUncategorized ? '' : cluster.folder;
      void openResolveDisjointModal(cluster.folder, prefillName, {
        assetIds: allIds,
        isUnassignedCluster: true
      });
    });
  });

  listEl.querySelectorAll<HTMLElement>('[data-preview-asset-id], .btn-cleanup-preview').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const aid = el.dataset.previewAssetId || el.dataset.assetId;
      if (!aid) return;
      const cardEl = el.closest<HTMLElement>('.unassigned-cluster-card');
      const folder = cardEl?.dataset.clusterFolder;
      const groupAssetIds = folder ? clusterPreviewAssetIds.get(folder) : undefined;
      if (folder && !clusterAssetSelection.has(folder)) {
        clusterAssetSelection.set(folder, new Set());
      }
      const selSet = folder ? clusterAssetSelection.get(folder) : undefined;
      const onSelectionChange =
        folder && cardEl && selSet
          ? (changedId: string, checked: boolean) => {
            const cb = cardEl.querySelector<HTMLInputElement>(
              `.cluster-asset-checkbox[data-asset-id="${CSS.escape(changedId)}"]`
            );
            if (cb) cb.checked = checked;
            const masterCb = cardEl.querySelector<HTMLInputElement>('.cluster-select-all-checkbox');
            if (masterCb) {
              const allCbs = Array.from(cardEl.querySelectorAll<HTMLInputElement>('.cluster-asset-checkbox'));
              masterCb.checked = allCbs.length > 0 && allCbs.every(item => item.checked);
            }
            syncClusterToolbarUI(cardEl, folder);
          }
          : undefined;
      openCleanupPreviewModal(
        aid,
        groupAssetIds && groupAssetIds.length > 0
          ? {
            assetIds: groupAssetIds,
            groupLabel: folder,
            hideMarkRemoved: true,
            selectedIds: selSet,
            onSelectionChange,
            onRemoveFromGroup:
              groupAssetIds.length > 1 && folder
                ? async (removingAid: string) => {
                  const activeSet = clusterAssetSelection.get(folder);
                  if (activeSet) activeSet.delete(removingAid);
                  return await updateGroupingRules({
                    split_asset_ids: [removingAid],
                    split_target_group: '__INDIVIDUAL__',
                    split_source_group: folder
                  });
                }
                : undefined
          }
          : { assetIds: [aid], hideMarkRemoved: true, selectedIds: selSet, onSelectionChange }
      );
    });
  });
}

async function moveAssetsToIgnoreAlbum(assetIds: string[], triggerBtn?: HTMLButtonElement | null): Promise<void> {
  if (!assetIds.length) return;
  const prevText = triggerBtn?.textContent || '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = `Ignoring ${assetIds.length}...`;
  }
  beginApplePhotosSyncLock(`🍎 Moving ${assetIds.length} asset(s) to Apple Photos Ignore album — UI paused until sync…`);
  try {
    const res = await fetch('/api/media/mode-m/dedup-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_ids: assetIds })
    });
    const data: ModeMDedupApplyResponse = await res.json();
    if (!res.ok || !data.ok) {
      cancelApplePhotosSyncLock();
      window.alert(`Failed moving assets to Ignore album: ${data.error || `HTTP ${res.status}`}`);
      return;
    }
    applyOptimisticClusterRemoval(new Set(assetIds));
    await refreshModeMFull();
    finishApplePhotosActionSyncLock(
      `⏳ Moved ${assetIds.length} asset(s) to Ignore — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
    );
  } catch (err) {
    cancelApplePhotosSyncLock();
    window.alert(`Failed moving assets to Ignore album: ${String(err)}`);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevText;
    }
  }
}

async function openIntakeDedupModal(): Promise<void> {
  if (activePlannerModeView !== 'm') return;
  const modal = document.getElementById('modal-intake-dedup');
  if (!modal) return;
  modal.classList.add('open');
  await runIntakeDedupPreview();
}

function closeIntakeDedupModal(): void {
  document.getElementById('modal-intake-dedup')?.classList.remove('open');
}

async function runIntakeDedupPreview(): Promise<void> {
  if (isRunningDedupPreview) return;
  isRunningDedupPreview = true;

  const statusEl = document.getElementById('dedup-modal-status');
  const controlsBar = document.getElementById('dedup-controls-bar');
  const listEl = document.getElementById('dedup-pairs-list');
  const btnRescan = document.getElementById('btn-rescan-intake-dedup') as HTMLButtonElement | null;
  const btnApply = document.getElementById('btn-apply-intake-dedup-ignore') as HTMLButtonElement | null;

  if (btnRescan) btnRescan.disabled = true;
  if (btnApply) btnApply.disabled = true;
  if (controlsBar) controlsBar.style.display = 'none';
  if (listEl) listEl.innerHTML = '';
  if (statusEl) {
    statusEl.innerHTML = `
      <div class="spinner-sm"></div>
      <span>Running Media-Intake perceptual &amp; metadata dedup scan across unassigned assets...</span>
    `;
  }

  try {
    const res = await fetch('/api/media/mode-m/dedup-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    const data: ModeMDedupPreviewResponse = await res.json();

    if (!res.ok || !data.ok) {
      if (statusEl) {
        statusEl.innerHTML = `<span class="text-red">❌ Scan failed: ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    dedupPreviewData = data;
    selectedDedupAssetIds.clear();
    (data.duplicates || []).forEach(d => selectedDedupAssetIds.add(d.duplicate_asset_id));

    renderDedupModalResults(data);
  } catch (err: any) {
    console.error('Error running intake dedup preview:', err);
    if (statusEl) {
      statusEl.innerHTML = `<span class="text-red">❌ Network error running intake dedup: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isRunningDedupPreview = false;
    if (btnRescan) btnRescan.disabled = false;
  }
}

function renderDedupModalResults(data: ModeMDedupPreviewResponse): void {
  const statusEl = document.getElementById('dedup-modal-status');
  const controlsBar = document.getElementById('dedup-controls-bar');
  const listEl = document.getElementById('dedup-pairs-list');
  const selectAllCb = document.getElementById('dedup-select-all-checkbox') as HTMLInputElement | null;

  const dups = data.duplicates || [];
  const phashNote = data.has_imagehash ? 'pHash + metadata' : 'metadata only (install imagehash for visual pHash)';

  if (statusEl) {
    statusEl.innerHTML = `
      <span>
        Scanned <strong>${data.scanned_unassigned}</strong> unassigned assets (&gt; ${data.threshold.toFixed(4)}) against
        <strong>${data.pool_size.toLocaleString()}</strong> library peers in <strong>${data.duration_sec.toFixed(2)}s</strong>
        (${escapeHtml(phashNote)}).
        Found <strong class="text-amber">${dups.length}</strong> duplicate${dups.length === 1 ? '' : 's'}
        (${formatBytes(data.reclaimable_bytes || 0)}).
      </span>
    `;
  }

  if (!dups.length) {
    if (controlsBar) controlsBar.style.display = 'none';
    if (listEl) {
      listEl.innerHTML = `
        <div class="text-center text-muted" style="padding: 2.5rem 1rem;">
          <div style="font-size: 1.6rem; margin-bottom: 0.4rem;">✅</div>
          No duplicates found among unassigned assets above cutoff ${data.threshold.toFixed(4)}.
        </div>
      `;
    }
    updateDedupSelectionUI();
    return;
  }

  if (controlsBar) controlsBar.style.display = 'flex';
  if (selectAllCb) selectAllCb.checked = true;

  if (listEl) {
    listEl.innerHTML = dups
      .map((d: ModeMDedupDuplicate) => {
        const isChecked = selectedDedupAssetIds.has(d.duplicate_asset_id);
        const dupThumb = `/api/media/cleanup/thumbnail/${encodeURIComponent(d.duplicate_asset_id)}`;
        const keepThumb = `/api/media/cleanup/thumbnail/${encodeURIComponent(d.keeper_asset_id)}`;
        const simLabel =
          typeof d.similarity_pct === 'number'
            ? `${d.similarity_pct.toFixed(1)}%${d.hamming_distance !== null ? ` · d=${d.hamming_distance}` : ''}`
            : d.match_tier;
        const keeperMomentBadge = d.keeper_moment
          ? `<span class="badge badge-xs badge-green" style="font-size: 0.62rem;">Moment: ${escapeHtml(d.keeper_moment)}</span>`
          : `<span class="badge badge-xs badge-outline" style="font-size: 0.62rem;">Unassigned Keeper</span>`;

        // Seed minimal preview metadata so clicking thumbnails opens full preview modal cleanly
        const seedMeta = (
          assetId: string,
          filename: string,
          sizeBytes: number,
          sizeMb: number,
          res: string,
          dateStr: string,
          score: number,
          momentName: string
        ): void => {
          if (candidateAssetMeta.has(assetId)) return;
          const [wStr, hStr] = (res || '').split('x');
          const extLower = (filename.split('.').pop() || '').toLowerCase();
          const isVideoExt = ['mov', 'mp4', 'm4v', 'avi'].includes(extLower);
          candidateAssetMeta.set(assetId, {
            asset_id: assetId,
            filename,
            original_filename: filename,
            camera_model: 'Library',
            primary_owner: '',
            month: dateStr.slice(0, 7),
            capture_timestamp: dateStr,
            file_size_bytes: sizeBytes,
            bytes: sizeBytes,
            file_size_mb: sizeMb,
            score_normalized: score,
            score_quartile: score > 0.5315 ? 'Top (>0.5315)' : 'Library',
            assigned_moment: momentName,
            media_type: isVideoExt ? 'video' : 'photo',
            duration_sec: 0,
            width: Number(wStr) || 0,
            height: Number(hStr) || 0,
            fps: 0
          });
        };

        seedMeta(
          d.duplicate_asset_id,
          d.duplicate_filename,
          d.duplicate_size_bytes,
          d.duplicate_size_mb,
          d.duplicate_resolution,
          d.duplicate_date,
          d.duplicate_score,
          'Duplicate (→ Ignore)'
        );
        seedMeta(
          d.keeper_asset_id,
          d.keeper_filename,
          d.keeper_size_bytes,
          d.keeper_size_mb,
          d.keeper_resolution,
          d.keeper_date,
          d.keeper_score,
          d.keeper_moment || 'Unassigned Keeper'
        );

        return `
          <div class="dedup-pair-card ${isChecked ? 'selected' : ''}" data-dup-id="${escapeHtml(d.duplicate_asset_id)}">
            <input type="checkbox" class="dedup-item-checkbox" data-dup-id="${escapeHtml(d.duplicate_asset_id)}" ${isChecked ? 'checked' : ''} />

            <div class="dedup-side">
              <img class="dedup-thumb" src="${dupThumb}" alt="${escapeHtml(d.duplicate_filename)}" loading="lazy"
                   data-dedup-preview="${escapeHtml(d.duplicate_asset_id)}"
                   data-dedup-pair="${escapeHtml(d.duplicate_asset_id)},${escapeHtml(d.keeper_asset_id)}"
                   title="Click to preview Duplicate vs Keeper" />
              <div class="dedup-side-info">
                <div style="display:flex; align-items:center; gap:0.35rem;">
                  <span class="badge badge-xs badge-red" style="font-size: 0.6rem;">DUPLICATE → IGNORE</span>
                  <span class="dedup-side-meta">Score ${d.duplicate_score.toFixed(4)}</span>
                </div>
                <div class="dedup-side-filename" title="${escapeHtml(d.duplicate_filename)}">${escapeHtml(d.duplicate_filename)}</div>
                <div class="dedup-side-meta">${d.duplicate_size_mb.toFixed(2)} MB · ${escapeHtml(d.duplicate_resolution)} · ${escapeHtml(d.duplicate_date)}</div>
              </div>
            </div>

            <div class="dedup-match-middle">
              <span class="badge badge-xs badge-purple font-mono" style="font-size: 0.62rem;">${escapeHtml(d.match_tier)}</span>
              <span class="font-mono text-muted" style="font-size: 0.66rem;">${escapeHtml(simLabel)}</span>
            </div>

            <div class="dedup-side">
              <img class="dedup-thumb" src="${keepThumb}" alt="${escapeHtml(d.keeper_filename)}" loading="lazy"
                   data-dedup-preview="${escapeHtml(d.keeper_asset_id)}"
                   data-dedup-pair="${escapeHtml(d.duplicate_asset_id)},${escapeHtml(d.keeper_asset_id)}"
                   title="Click to preview Keeper vs Duplicate" />
              <div class="dedup-side-info">
                <div style="display:flex; align-items:center; gap:0.35rem; flex-wrap:wrap;">
                  <span class="badge badge-xs badge-blue" style="font-size: 0.6rem;">KEEPER</span>
                  ${keeperMomentBadge}
                  <span class="dedup-side-meta">Score ${d.keeper_score.toFixed(4)}</span>
                </div>
                <div class="dedup-side-filename" title="${escapeHtml(d.keeper_filename)}">${escapeHtml(d.keeper_filename)}</div>
                <div class="dedup-side-meta">${d.keeper_size_mb.toFixed(2)} MB · ${escapeHtml(d.keeper_resolution)} · ${escapeHtml(d.keeper_date)}</div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll<HTMLInputElement>('.dedup-item-checkbox').forEach(cb => {
      cb.addEventListener('change', (e) => {
        const dupId = cb.dataset.dupId;
        if (!dupId) return;
        const checked = (e.target as HTMLInputElement).checked;
        if (checked) selectedDedupAssetIds.add(dupId);
        else selectedDedupAssetIds.delete(dupId);
        cb.closest('.dedup-pair-card')?.classList.toggle('selected', checked);
        updateDedupSelectionUI();
      });
    });

    listEl.querySelectorAll<HTMLElement>('[data-dedup-preview]').forEach(img => {
      img.addEventListener('click', (e) => {
        e.stopPropagation();
        const aid = img.dataset.dedupPreview;
        const pairIds = (img.dataset.dedupPair || '').split(',').filter(Boolean);
        if (aid) {
          openCleanupPreviewModal(aid, {
            assetIds: pairIds,
            groupLabel: 'Duplicate vs Keeper',
            hideMarkRemoved: true,
            selectedIds: selectedDedupAssetIds,
            selectableAssetIds: pairIds.length > 0 ? new Set([pairIds[0]]) : undefined,
            onSelectionChange: (changedId, checked) => {
              const cb = listEl.querySelector<HTMLInputElement>(
                `.dedup-item-checkbox[data-dup-id="${CSS.escape(changedId)}"]`
              );
              if (cb) {
                cb.checked = checked;
                cb.closest('.dedup-pair-card')?.classList.toggle('selected', checked);
              }
              updateDedupSelectionUI();
            }
          });
        }
      });
    });
  }

  updateDedupSelectionUI();
}

function updateDedupSelectionUI(): void {
  const summaryEl = document.getElementById('dedup-selection-summary');
  const btnApply = document.getElementById('btn-apply-intake-dedup-ignore') as HTMLButtonElement | null;
  const selectAllCb = document.getElementById('dedup-select-all-checkbox') as HTMLInputElement | null;

  const dups = dedupPreviewData?.duplicates || [];
  let selectedBytes = 0;
  dups.forEach(d => {
    if (selectedDedupAssetIds.has(d.duplicate_asset_id)) {
      selectedBytes += d.duplicate_size_bytes || 0;
    }
  });

  const count = selectedDedupAssetIds.size;
  if (summaryEl) {
    summaryEl.textContent = `${count} of ${dups.length} selected (${formatBytes(selectedBytes)})`;
  }
  if (btnApply) {
    btnApply.disabled = count === 0 || isApplyingDedupIgnore;
    btnApply.textContent = count > 0 ? `🚫 Add (${count}) to Ignore Album` : '🚫 Add Selected to Ignore Album';
  }
  if (selectAllCb && dups.length > 0) {
    selectAllCb.checked = dups.every(d => selectedDedupAssetIds.has(d.duplicate_asset_id));
  }
}

async function applyIntakeDedupIgnore(): Promise<void> {
  if (isApplyingDedupIgnore || !selectedDedupAssetIds.size) return;
  isApplyingDedupIgnore = true;

  const btnApply = document.getElementById('btn-apply-intake-dedup-ignore') as HTMLButtonElement | null;
  const statusEl = document.getElementById('dedup-modal-status');
  const assetIds = Array.from(selectedDedupAssetIds);

  if (btnApply) {
    btnApply.disabled = true;
    btnApply.textContent = `Adding ${assetIds.length} to Ignore...`;
  }
  beginApplePhotosSyncLock(`🍎 Adding ${assetIds.length} duplicate(s) to Apple Photos Ignore album — UI paused until sync…`);
  if (statusEl) {
    statusEl.innerHTML = `
      <div class="spinner-sm"></div>
      <span>Adding <strong>${assetIds.length}</strong> duplicate(s) to Apple Photos <code>Ignore</code> album and syncing database...</span>
    `;
  }

  try {
    const res = await fetch('/api/media/mode-m/dedup-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_ids: assetIds })
    });
    const data: ModeMDedupApplyResponse = await res.json();

    if (!res.ok || !data.ok) {
      cancelApplePhotosSyncLock();
      if (statusEl) {
        statusEl.innerHTML = `<span class="text-red">❌ Failed adding to Ignore album: ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    const errNote = data.errors?.length ? ` (${data.errors.length} warning(s))` : '';
    if (statusEl) {
      statusEl.innerHTML = `
        <span class="text-green">
          ✅ Added <strong>${data.photos_added}</strong> asset(s) to Apple Photos <code>${escapeHtml(data.ignore_album_path || 'Ignore')}</code>
          and updated <strong>${data.db_updated}</strong> DB record(s)${escapeHtml(errNote)}. Waiting on Background DB Sync…
        </span>
      `;
    }

    // Remove applied duplicates from local list immediately and refresh Mode [M]
    if (dedupPreviewData?.duplicates) {
      dedupPreviewData.duplicates = dedupPreviewData.duplicates.filter(d => !selectedDedupAssetIds.has(d.duplicate_asset_id));
    }
    selectedDedupAssetIds.clear();

    await refreshModeMFull();
    closeIntakeDedupModal();
    finishApplePhotosActionSyncLock(
      `⏳ Added ${assetIds.length} duplicate(s) to Ignore — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
    );
  } catch (err: any) {
    console.error('Error applying intake dedup ignore:', err);
    cancelApplePhotosSyncLock();
    if (statusEl) {
      statusEl.innerHTML = `<span class="text-red">❌ Network error adding to Ignore: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isApplyingDedupIgnore = false;
    updateDedupSelectionUI();
  }
}

async function fetchMemoriesFolders(): Promise<void> {
  const countBadge = document.getElementById('mode-m-folders-count-badge');
  const syncBadge = document.getElementById('mode-m-folders-sync-badge');
  const tbody = document.getElementById('mode-m-folders-tbody');

  try {
    const params = new URLSearchParams({
      scope: memoriesFoldersScope,
      q: memoriesFoldersQuery,
      sort: memoriesFoldersSort,
      limit: '300'
    });
    const res = await fetch(`/api/media/memories/folders?${params.toString()}`);
    const data: MemoriesFoldersResponse = await res.json();
    foldersLoaded = true;
    memoriesFoldersData = data;

    if (!data.connected) {
      if (tbody) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-red">${escapeHtml(data.error || 'Database unavailable')}</td></tr>`;
      }
      return;
    }

    const sc = data.scope_counts || {};
    const scopeLabels: Record<string, string> = {
      moments: `Moments (${sc.moments ?? 0})`,
      curated: `Curated (${sc.curated ?? 0})`,
      published: `Published (${sc.published ?? 0})`,
      to_be_curated: `ToBeCurated (${sc.to_be_curated ?? 0})`,
      folders: `Top Folders (${sc.folders ?? 0})`,
      all: `All (${sc.all ?? 0})`
    };
    document.querySelectorAll<HTMLElement>('.memories-scope-btn').forEach(btn => {
      const k = btn.dataset.foldersScope || '';
      if (scopeLabels[k]) btn.textContent = scopeLabels[k];
    });

    if (countBadge) {
      countBadge.textContent = `${data.total ?? data.items.length} folder${(data.total ?? data.items.length) === 1 ? '' : 's'}`;
    }
    if (syncBadge) {
      const ts = data.synced_at_utc ? data.synced_at_utc.replace('T', ' ').slice(0, 16) : 'local';
      syncBadge.textContent = `DB Copy · ${ts}`;
    }

    renderMemoriesFolders(data.items || []);
  } catch (err: any) {
    console.error('Error querying Memories/Moments folders:', err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center text-red">Error querying folders: ${escapeHtml(err?.message || 'Unknown')}</td></tr>`;
    }
  }
}

function computeExpectedCuratedStats(totalCount: number): { expected: number; lnRaw: number } {
  if (!totalCount || totalCount <= 0) return { expected: 0, lnRaw: 0 };
  const lnRaw = Math.log(Math.max(1, totalCount));
  const expected = Math.min(totalCount, Math.max(1, Math.round(lnRaw)));
  return { expected, lnRaw };
}

function renderMemoriesFolders(items: MemoriesFolderItem[]): void {
  const tbody = document.getElementById('mode-m-folders-tbody');
  if (!tbody) return;

  if (!items.length) {
    tbody.innerHTML =
      '<tr><td colspan="5" class="text-center text-muted">No matching folders/albums found in <code>media_organizer.db</code>.</td></tr>';
    return;
  }

  tbody.innerHTML = items
    .map(item => {
      const icon = item.is_folder ? '📁' : '📚';
      let stageHtml = '<span class="text-muted font-mono" style="font-size: 0.68rem;">—</span>';
      if (item.memory_stage) {
        const stLower = item.memory_stage.toLowerCase();
        const cls =
          stLower === 'deleted'
            ? 'badge-red'
            : item.memory_stage === 'M500'
              ? 'badge-green'
              : item.memory_stage === 'M450'
                ? 'badge-purple'
                : 'badge-blue';
        const pubNote = item.published_count > 0 ? ` · ${item.published_count} pub` : '';
        stageHtml = `<span class="badge badge-xs ${cls} font-mono">${escapeHtml(item.memory_stage)}${escapeHtml(pubNote)}</span>`;
      } else if (item.is_folder) {
        stageHtml = `<span class="badge badge-xs badge-outline font-mono">Folder</span>`;
      }

      const targetParent = item.is_folder
        ? item.album_name
        : item.parent_folder_name || 'Moments';
      const prefillName = item.is_folder ? '' : item.album_name;

      const taggedBadgeHtml = !item.is_folder
        ? renderMomentTaggedBadge(item.is_tagged, item.paradigm_confirmed, item.tag_summary)
        : '';

      return `
        <tr>
          <td>
            <div style="font-weight: 600; color: var(--text-primary); font-size: 0.76rem; display: flex; align-items: center; flex-wrap: wrap; gap: 0.2rem;">
              <span>${icon} ${escapeHtml(item.album_name)}</span>${taggedBadgeHtml}
            </div>
            <div class="memories-folder-path">${escapeHtml(item.full_path)}</div>
          </td>
          <td class="font-mono" style="font-size: 0.7rem; color: var(--text-secondary);">
            ${escapeHtml(item.parent_folder_name || 'Root')}
          </td>
          <td style="text-align: right;" class="font-mono">
            <strong>${item.asset_count}</strong>
            ${!item.is_folder && item.asset_count > 0
          ? `<div class="text-muted" style="font-size: 0.63rem;" title="Expected curated count = round(ln(${item.asset_count})) = ${computeExpectedCuratedStats(item.asset_count).lnRaw.toFixed(2)}">🎯 exp ${computeExpectedCuratedStats(item.asset_count).expected}</div>`
          : ''
        }
          </td>
          <td>${stageHtml}</td>
          <td style="text-align: right;">
            <div style="display: inline-flex; align-items: center; gap: 0.35rem;">
              <button
                type="button"
                class="btn btn-xs btn-outline btn-retag-memories-folder"
                data-moment-name="${escapeHtml(item.album_name)}"
                title="Inspect, tag, or retag '${escapeHtml(item.album_name)}' in DB"
              >🏷️ Tag</button>
              <button
                type="button"
                class="btn btn-xs btn-outline btn-use-memories-folder"
                data-folder-name="${escapeHtml(prefillName)}"
                data-parent-folder="${escapeHtml(targetParent)}"
                title="Open AppleScript Create/Update Moment with this folder/album pre-selected"
              >
                ${item.is_folder ? '+ New Inside' : '✨ Select'}
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll<HTMLElement>('.btn-retag-memories-folder').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.dataset.momentName || '';
      if (mName) void openResolveDisjointModal(mName, '', { isHistoricalMoment: true });
    });
  });

  tbody.querySelectorAll<HTMLElement>('.btn-use-memories-folder').forEach(btn => {
    btn.addEventListener('click', () => {
      openCreateMomentModal({
        prefillName: btn.dataset.folderName || '',
        parentFolder: btn.dataset.parentFolder || 'Moments'
      });
    });
  });
}

function openCreateMomentModal(opts?: {
  prefillName?: string;
  parentFolder?: string;
  sourceClusterFolder?: string;
  uniqueAssetIds?: string[];
  allAssetIds?: string[];
  duplicateCount?: number;
}): void {
  const modal = document.getElementById('modal-create-moment');
  if (!modal) return;

  const nameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const parentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  const statusEl = document.getElementById('create-moment-status');
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  const ignoreDupsCb = document.getElementById('create-moment-ignore-dups') as HTMLInputElement | null;
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;

  createMomentCtx = {
    sourceClusterFolder: opts?.sourceClusterFolder,
    uniqueAssetIds: opts?.uniqueAssetIds || [],
    allAssetIds: opts?.allAssetIds || [],
    duplicateCount: opts?.duplicateCount || 0
  };

  if (parentSelect) {
    const desired = opts?.parentFolder || 'Moments';
    const hasOption = Array.from(parentSelect.options).some(o => o.value === desired);
    if (!hasOption && desired) {
      const opt = document.createElement('option');
      opt.value = desired;
      opt.textContent = desired;
      parentSelect.appendChild(opt);
    }
    parentSelect.value = desired;
  }

  if (nameInput) {
    nameInput.value = opts?.prefillName ?? '';
  }
  if (excludeDupsCb) excludeDupsCb.checked = true;
  if (ignoreDupsCb) ignoreDupsCb.checked = true;
  if (emptyOnlyCb) emptyOnlyCb.checked = false;
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.innerHTML = '';
  }

  updateCreateMomentTargetPath();
  updateCreateMomentAssetsUI();
  setCreateMomentModalCompletedState(false);
  modal.classList.add('open');
  void checkExistingMemoriesMatch((nameInput?.value || '').trim());
  window.setTimeout(() => nameInput?.focus(), 40);
}

function setCreateMomentModalCompletedState(completed: boolean): void {
  createMomentCompleted = completed;
  const btnCancel = document.getElementById('btn-cancel-create-moment') as HTMLButtonElement | null;
  const btnSubmit = document.getElementById('btn-submit-create-moment') as HTMLButtonElement | null;
  if (btnCancel) {
    btnCancel.style.display = completed ? 'none' : '';
    btnCancel.disabled = false;
  }
  if (btnSubmit) {
    btnSubmit.disabled = false;
    if (completed) {
      btnSubmit.className = 'btn btn-green';
      btnSubmit.textContent = '✅ OK';
    } else {
      btnSubmit.className = 'btn btn-purple';
      btnSubmit.textContent = '🍎 Apply Moment via AppleScript';
    }
  }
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

function closeCreateMomentModal(): void {
  document.getElementById('modal-create-moment')?.classList.remove('open');
}

function updateCreateMomentTargetPath(): void {
  const nameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const parentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  const pathEl = document.getElementById('create-moment-target-path');
  if (!pathEl) return;
  const p = (parentSelect?.value || 'Moments').trim();
  const n = (nameInput?.value || '<Moment Name>').trim() || '<Moment Name>';
  pathEl.textContent =
    p === 'Media Organizer on LaCie' ? `Path: ${p}/${n}` : `Path: Media Organizer on LaCie/${p}/${n}`;
}

function getSelectedAssetIdsForCreateMoment(): string[] {
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  if (emptyOnlyCb?.checked) return [];
  if (excludeDupsCb?.checked) return createMomentCtx.uniqueAssetIds;
  return createMomentCtx.allAssetIds;
}

function getExcludedDuplicateIdsForCreateMoment(): string[] {
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  const ignoreDupsCb = document.getElementById('create-moment-ignore-dups') as HTMLInputElement | null;
  if (emptyOnlyCb?.checked || !excludeDupsCb?.checked || !ignoreDupsCb?.checked) return [];
  const uniqueSet = new Set(createMomentCtx.uniqueAssetIds);
  return createMomentCtx.allAssetIds.filter(id => !uniqueSet.has(id));
}

function updateCreateMomentAssetsUI(): void {
  const box = document.getElementById('create-moment-assets-box');
  const summaryEl = document.getElementById('create-moment-cluster-summary');
  const countPill = document.getElementById('create-moment-asset-count-pill');
  const dupLabel = document.getElementById('create-moment-exclude-dups-label');
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  const ignoreDupsRow = document.getElementById('create-moment-ignore-dups-row');
  const ignoreDupsCb = document.getElementById('create-moment-ignore-dups') as HTMLInputElement | null;
  const ignoreDupsLabel = document.getElementById('create-moment-ignore-dups-label');
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;
  if (!box) return;

  if (!createMomentCtx.allAssetIds.length) {
    box.style.display = 'none';
    return;
  }

  box.style.display = 'block';
  const totalCount = createMomentCtx.allAssetIds.length;
  const uniqueCount = createMomentCtx.uniqueAssetIds.length;
  const dupCount = Math.max(createMomentCtx.duplicateCount, totalCount - uniqueCount);

  if (summaryEl) {
    summaryEl.textContent = createMomentCtx.sourceClusterFolder
      ? `Cluster: ${createMomentCtx.sourceClusterFolder} (${uniqueCount} unique / ${totalCount} total)`
      : `${uniqueCount} unique / ${totalCount} selected assets`;
  }
  if (dupLabel) {
    dupLabel.textContent =
      dupCount > 0
        ? `Exclude ${dupCount} duplicate-flagged asset(s) (add ${uniqueCount} unique only)`
        : `All ${totalCount} asset(s) are unique`;
  }
  if (excludeDupsCb) {
    excludeDupsCb.disabled = Boolean(emptyOnlyCb?.checked);
  }
  if (ignoreDupsRow) {
    const showIgnore = dupCount > 0 && Boolean(excludeDupsCb?.checked) && !emptyOnlyCb?.checked;
    ignoreDupsRow.style.display = showIgnore ? 'flex' : 'none';
    if (ignoreDupsCb) ignoreDupsCb.disabled = !showIgnore;
    if (ignoreDupsLabel) {
      ignoreDupsLabel.textContent = `Also move ${dupCount} excluded duplicate(s) to Apple Photos Ignore album`;
    }
  }

  const willAdd = getSelectedAssetIdsForCreateMoment().length;
  if (countPill) {
    countPill.textContent = willAdd > 0 ? `+${willAdd} asset${willAdd === 1 ? '' : 's'}` : '0 assets (empty album)';
  }
}

async function checkExistingMemoriesMatch(query: string): Promise<void> {
  const hintEl = document.getElementById('create-moment-existing-hint');
  if (!hintEl) return;

  const q = query.trim();
  if (!q) {
    const sampleCount = memoriesFoldersData?.scope_counts?.moments ?? memoriesFoldersData?.total ?? 0;
    hintEl.innerHTML = `Type a Moment name to match against <strong>${sampleCount}</strong> synced Moments folders in <code>media_organizer.db</code> (no Apple Photos DB query).`;
    return;
  }

  try {
    const params = new URLSearchParams({ scope: 'moments', q, limit: '8' });
    const res = await fetch(`/api/media/memories/folders?${params.toString()}`);
    const data: MemoriesFoldersResponse = await res.json();
    const matches = data.items || [];
    const exactMatch = matches.find(m => m.album_name.toLowerCase() === q.toLowerCase());

    if (exactMatch) {
      hintEl.innerHTML = `
        <span class="text-amber">
          ⚠️ Existing folder match in <code>media_organizer.db</code>:
          <strong>${escapeHtml(exactMatch.full_path)}</strong> (${exactMatch.asset_count} assets)
        </span>
      `;
    } else if (matches.length > 0) {
      const chips = matches
        .slice(0, 4)
        .map(
          m =>
            `<button type="button" class="create-moment-match-chip" data-pick-moment="${escapeHtml(m.album_name)}" title="${escapeHtml(m.full_path)}">${escapeHtml(m.album_name)} (${m.asset_count})</button>`
        )
        .join(' ');
      hintEl.innerHTML = `
        <div style="display:flex; align-items:center; gap:0.35rem; flex-wrap:wrap;">
          <span class="text-muted">Similar synced folders:</span> ${chips}
        </div>
      `;
      hintEl.querySelectorAll<HTMLElement>('[data-pick-moment]').forEach(chip => {
        chip.addEventListener('click', () => {
          const inp = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
          if (inp && chip.dataset.pickMoment) {
            inp.value = chip.dataset.pickMoment;
            updateCreateMomentTargetPath();
            void checkExistingMemoriesMatch(inp.value);
          }
        });
      });
    } else {
      hintEl.innerHTML = `<span class="text-green">✨ New Moment — no existing album named "<strong>${escapeHtml(q)}</strong>" found in <code>media_organizer.db</code>.</span>`;
    }
  } catch {
    // non-fatal hint check
  }
}

function applyOptimisticClusterRemoval(removedIds: Set<string>): void {
  if (!removedIds.size || !plannerOverviewData?.mode_m?.unassigned_clusters) return;
  const clusters = plannerOverviewData.mode_m.unassigned_clusters;
  const nextClusters = [];
  for (const c of clusters) {
    const remainingAssets = (c.assets || []).filter(a => !removedIds.has(a.asset_id));
    if (!remainingAssets.length) continue;
    const dupCnt = remainingAssets.filter(a => a.is_duplicate_copy).length;
    nextClusters.push({
      ...c,
      assets: remainingAssets,
      asset_count: remainingAssets.length,
      duplicate_copy_count: dupCnt
    });
  }
  plannerOverviewData.mode_m.unassigned_clusters = nextClusters;
  plannerOverviewData.mode_m.unassigned_total_clusters = nextClusters.length;
  plannerOverviewData.mode_m.unassigned_total_assets = nextClusters.reduce(
    (sum, c) => sum + (c.assets?.length || c.asset_count || 0),
    0
  );
  renderModeMOverview(plannerOverviewData.mode_m);
}

async function submitCreateMoment(): Promise<void> {
  if (createMomentCompleted) {
    closeCreateMomentModal();
    return;
  }
  if (isSubmittingCreateMoment) return;
  const nameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const parentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  const allowExistingCb = document.getElementById('create-moment-allow-existing') as HTMLInputElement | null;
  const statusEl = document.getElementById('create-moment-status');
  const btnCancel = document.getElementById('btn-cancel-create-moment') as HTMLButtonElement | null;
  const btnSubmit = document.getElementById('btn-submit-create-moment') as HTMLButtonElement | null;

  const momentName = (nameInput?.value || '').trim();
  const parentFolder = (parentSelect?.value || 'Moments').trim() || 'Moments';
  const allowExisting = allowExistingCb ? allowExistingCb.checked : true;
  const assetIds = getSelectedAssetIdsForCreateMoment();
  const ignoreAssetIds = getExcludedDuplicateIdsForCreateMoment();

  if (!momentName) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">⚠️ Please enter a Moment album name.</span>';
    }
    nameInput?.focus();
    return;
  }

  isSubmittingCreateMoment = true;
  if (btnCancel) btnCancel.disabled = true;
  if (btnSubmit) {
    btnSubmit.disabled = true;
    btnSubmit.textContent = 'Running AppleScript...';
  }
  beginApplePhotosSyncLock(`🍎 Updating Apple Photos (${momentName}) — UI paused until sync…`);
  if (statusEl) {
    statusEl.style.display = 'flex';
    const ignNote = ignoreAssetIds.length ? ` and moving ${ignoreAssetIds.length} duplicate(s) to Ignore` : '';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>Applying Moment <code>${escapeHtml(momentName)}</code> in Apple Photos via AppleScript${assetIds.length ? ` and adding ${assetIds.length} asset(s)` : ''}${escapeHtml(ignNote)}...</span>`;
  }

  let succeeded = false;
  try {
    const res = await fetch('/api/media/memories/create-moment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: momentName,
        parent_folder: parentFolder,
        asset_ids: assetIds,
        ignore_asset_ids: ignoreAssetIds,
        allow_existing: allowExisting
      })
    });
    const data: CreateMomentResponse = await res.json();

    if (!res.ok || !data.ok) {
      cancelApplePhotosSyncLock();
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    // Clear selection and immediately update UI cluster list while authoritative DB refresh runs
    if (createMomentCtx.sourceClusterFolder) {
      clusterAssetSelection.delete(createMomentCtx.sourceClusterFolder);
    }
    applyOptimisticClusterRemoval(new Set([...assetIds, ...ignoreAssetIds]));

    await refreshModeMFull();
    invalidateAllGroupingsCache(false);
    if (activePlannerModeView === 'g') {
      await fetchAllUnifiedGroupings(true);
    }
    closeCreateMomentModal();
    if ((data as any).library_target === 'organizer') {
      cancelApplePhotosSyncLock();
    } else {
      finishApplePhotosActionSyncLock(
        `⏳ Apple Photos updated (${momentName}) — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
      );
    }
    succeeded = true;
  } catch (err: any) {
    console.error('Error creating Moment via AppleScript:', err);
    cancelApplePhotosSyncLock();
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isSubmittingCreateMoment = false;
    setCreateMomentModalCompletedState(succeeded);
  }
}

function renderGroupingRulesPanel(): void {
  const gr = plannerOverviewData?.mode_m?.grouping_rules;
  const gridEl = document.getElementById('mode-m-rules-grid');
  const summaryBadge = document.getElementById('mode-m-rules-summary-badge');
  const resetBtn = document.getElementById('btn-reset-grouping-rules') as HTMLButtonElement | null;
  const refusedBar = document.getElementById('mode-m-refused-clusters-bar');
  if (!gridEl || !gr) return;

  const rules = gr.rules || [];
  const refusedClusters = gr.refused_clusters || [];
  const customSplitGroups = gr.custom_split_groups || [];
  const activeCount = rules.filter(r => r.enabled).length;
  const refusedRuleCount = rules.length - activeCount;

  if (summaryBadge) {
    const parts = [`${activeCount}/${rules.length} active`];
    if (refusedRuleCount > 0) parts.push(`${refusedRuleCount} rule refused`);
    if (refusedClusters.length + customSplitGroups.length > 0) {
      parts.push(`${refusedClusters.length + customSplitGroups.length} group override`);
    }
    summaryBadge.textContent = parts.join(' · ');
  }

  const hasNonDefault =
    rules.some(r => {
      const def = r.id === 'time_gps_session' ? false : true;
      return r.enabled !== def;
    }) ||
    refusedClusters.length > 0 ||
    customSplitGroups.length > 0;
  if (resetBtn) {
    resetBtn.style.display = hasNonDefault ? 'inline-flex' : 'none';
  }

  gridEl.innerHTML = rules
    .map(r => {
      const stateBadge = r.enabled
        ? `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.6rem;">ACTIVE</span>`
        : `<span class="badge badge-xs badge-red font-mono" style="font-size: 0.6rem;">REFUSED</span>`;
      const actionBtn = r.enabled
        ? `<button class="btn btn-xs btn-outline btn-toggle-grouping-rule" data-rule-id="${escapeHtml(r.id)}" data-next-enabled="0" title="Refuse this rule and re-evaluate groupings" style="color: #fca5a5; border-color: rgba(239,68,68,0.35);">🚫 Refuse Rule</button>`
        : `<button class="btn btn-xs btn-outline btn-toggle-grouping-rule" data-rule-id="${escapeHtml(r.id)}" data-next-enabled="1" title="Accept / enable this grouping rule" style="color: #6ee7b7; border-color: rgba(16,185,129,0.35);">✅ Enable Rule</button>`;
      const matchSummary =
        r.enabled && r.asset_count > 0
          ? `${r.cluster_count} group${r.cluster_count === 1 ? '' : 's'} · ${r.asset_count} assets`
          : r.enabled
            ? '0 matches'
            : 'Refused (disabled)';

      return `
        <div class="grouping-rule-card ${r.enabled ? 'rule-enabled' : 'rule-refused'}">
          <div>
            <div class="grouping-rule-top">
              <span class="grouping-rule-name">
                <span class="font-mono text-muted" style="font-size: 0.68rem;">#${r.priority}</span>
                ${escapeHtml(r.name)}
              </span>
              ${stateBadge}
            </div>
            <div class="grouping-rule-desc">${escapeHtml(r.description)}</div>
          </div>
          <div class="grouping-rule-footer">
            <span class="font-mono text-muted" style="font-size: 0.66rem;">${escapeHtml(matchSummary)}</span>
            ${actionBtn}
          </div>
        </div>
      `;
    })
    .join('');

  gridEl.querySelectorAll<HTMLButtonElement>('.btn-toggle-grouping-rule').forEach(btn => {
    btn.addEventListener('click', () => {
      const ruleId = btn.dataset.ruleId;
      const nextEnabled = btn.dataset.nextEnabled === '1';
      if (!ruleId) return;
      void updateGroupingRules({ rules: { [ruleId]: nextEnabled } });
    });
  });

  if (refusedBar) {
    if (!refusedClusters.length && !customSplitGroups.length) {
      refusedBar.style.display = 'none';
      refusedBar.innerHTML = '';
    } else {
      refusedBar.style.display = 'flex';
      const refusedHtml = refusedClusters
        .map(
          ck =>
            `<button type="button" class="grouping-refused-chip" data-restore-refused="${escapeHtml(ck)}" title="Click to restore grouping for ${escapeHtml(ck)}">🚫 ${escapeHtml(ck)} ✕</button>`
        )
        .join('');
      const splitHtml = customSplitGroups
        .map(
          sg =>
            `<button type="button" class="grouping-refused-chip grouping-split-chip" data-clear-split="${escapeHtml(sg)}" title="Click to undo split event '${escapeHtml(sg)}'">✂️ ${escapeHtml(sg)} ✕</button>`
        )
        .join('');
      refusedBar.innerHTML =
        `<span class="text-muted">Group Overrides:</span>` + refusedHtml + splitHtml;
      refusedBar.querySelectorAll<HTMLElement>('[data-restore-refused]').forEach(chip => {
        chip.addEventListener('click', () => {
          const ck = chip.dataset.restoreRefused;
          if (ck) void updateGroupingRules({ restore_cluster: ck });
        });
      });
      refusedBar.querySelectorAll<HTMLElement>('[data-clear-split]').forEach(chip => {
        chip.addEventListener('click', () => {
          const sg = chip.dataset.clearSplit;
          if (sg) void updateGroupingRules({ clear_split_group: sg });
        });
      });
    }
  }
}

async function updateGroupingRules(payload: {
  rules?: Record<string, boolean>;
  refuse_cluster?: string;
  restore_cluster?: string;
  split_asset_ids?: string[];
  split_target_group?: string;
  split_source_group?: string;
  clear_split_group?: string;
  clear_split_asset_ids?: string[];
  reset_defaults?: boolean;
}): Promise<boolean> {
  if (isUpdatingGroupingRules) return false;
  isUpdatingGroupingRules = true;
  const badge = document.getElementById('mode-m-rules-summary-badge');
  if (badge) badge.textContent = 'Updating rules...';

  try {
    const res = await fetch('/api/media/mode-m/grouping-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert(`Failed updating grouping rules: ${data.error || `HTTP ${res.status}`}`);
      return false;
    }
    await fetchPlannerOverview(true, 'm');
    return true;
  } catch (err: any) {
    console.error('Error updating grouping rules:', err);
    alert(`Network error updating grouping rules: ${err?.message || 'Unknown error'}`);
    return false;
  } finally {
    isUpdatingGroupingRules = false;
  }
}

