import type { PhotosUploadProgressResponse } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';

export type ClustersSyncLockMode = 'idle' | 'running' | 'awaiting' | 'reloading';

export interface PhotosSyncLockHooks {
  getActivePlannerModeView: () => 'b' | 'm' | 'g' | 'c' | 'p';
  refreshExecutor: () => void;
}

let hooks: PhotosSyncLockHooks = {
  getActivePlannerModeView: () => 'b',
  refreshExecutor: () => {},
};

export function configurePhotosSyncLock(next: PhotosSyncLockHooks): void {
  hooks = next;
}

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
let cachedPostAppleReloadState: { tab: string; modeView: 'b' | 'm' | 'g' | 'c' } | null | undefined;
let photosUploadProgressTimer: number | null = null;
let photosUploadFallbackMessage = '';

export function setClustersLastUpdatedTime(val: string): void {
  clustersLastUpdatedTime = val;
}

function savePostAppleReloadState(): void {
  try {
    const activeTab = document.querySelector<HTMLElement>('.nav-tab.active')?.dataset.tab || 'media';
    window.sessionStorage.setItem(
      POST_APPLE_RELOAD_STORAGE_KEY,
      JSON.stringify({
        tab: activeTab,
        modeView: hooks.getActivePlannerModeView(),
        at: Date.now()
      })
    );
  } catch {
    // ignore storage errors
  }
}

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
        hooks.refreshExecutor();
      }, 2500);
    }
  } else if (appleSyncPollInterval) {
    clearInterval(appleSyncPollInterval);
    appleSyncPollInterval = null;
  }
}

export function triggerPostSyncBrowserRefresh(): void {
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

export function renderClustersSyncUI(): void {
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

export function setClustersSyncLock(mode: ClustersSyncLockMode, message = ''): void {
  clustersSyncLockMode = mode;
  clustersSyncLockMessage = message;
  ensureAppleSyncFastPolling(mode === 'awaiting');
  renderClustersSyncUI();
}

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

export function stopPhotosUploadProgressPolling(): void {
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
  hooks.refreshExecutor();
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
