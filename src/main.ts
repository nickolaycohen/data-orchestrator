// ==========================================================================
// Data Orchestrator Dashboard Frontend (TypeScript Entrypoint)
// ==========================================================================

import type { SystemStatusResponse } from './types/api.ts';
import { attachPathSanitizer, cleanPath } from './utils/formatters.ts';
import {
  closeCleanupPreviewModal,
  fetchCleanupDevices,
  hasCleanupDevicesLoaded,
  setupMediaCleanup
} from './modules/cleanup.ts';
import {
  beginApplePhotosSyncLock,
  cancelApplePhotosSyncLock,
  consumePostAppleReloadState,
  fetchPlannerOverview,
  finishApplePhotosActionSyncLock,
  openResolveDisjointModal,
  setupPlannerOverview
} from './modules/planner.ts';
import { createEmptyTaggingState, renderTaggingEngineCard } from './modules/disjointModal.ts';
import {
  fetchMergeLog,
  setupUtilities,
  startMergeLogPolling,
  stopMergeLogPolling
} from './modules/utilities.ts';
import { applyV5TimelineSnapshot, setMediaTimelineData, setupTimelineChart } from './modules/timelineChart.ts';
import { expandAllGroupingsPane, fetchAllUnifiedGroupings, focusUnifiedGroupingByName } from './modules/allGroupings.ts';
import { setPublishedMomentsData } from './modules/publishedHistory.ts';
import { fetchExecutorMonitor, setupExecutorMonitor } from './modules/executorMonitor.ts';
import { setupV5StoryModal } from './modules/v5StoryModal.ts';

let activeExecutionId: string | null = null;
let activeWebSocket: WebSocket | null = null;
let mediaMonitorInterval: ReturnType<typeof setInterval> | null = null;
let timelinePollInterval: ReturnType<typeof setInterval> | null = null;
let timelinePollInFlight = false;
let v5SnapshotInFlight = false;
let lastTimelineBaseFp: string | null = null;
let lastTimelineV5Fp: string | null = null;
let timelinePulseTimer: ReturnType<typeof setTimeout> | null = null;

const ACTIVE_NAV_TAB_STORAGE_KEY = 'agy_active_nav_tab';

// Initialize on DOM load
document.addEventListener('DOMContentLoaded', () => {
  setupTabs();
  setupConsoleControls();
  setupModals();
  setupRefresh();
  setupExecutorMonitor({
    onSyncJustCompleted: () => {
      void fetchMediaMetrics();
    }
  });
  setupUtilities();
  setupV5StoryModal();
  setupMediaCleanup({ createEmptyTaggingState, renderTaggingEngineCard, openResolveDisjointModal });
  setupPlannerOverview(fetchExecutorMonitor, fetchMediaMetrics);

  setupTimelineChart({
    openMomentInGroupings: async (momentName: string) => {
      const gTab = document.querySelector<HTMLElement>('.planner-mode-tab[data-mode-view="g"]');
      if (gTab && !gTab.classList.contains('active')) {
        gTab.click();
      }
      expandAllGroupingsPane(false);
      await fetchAllUnifiedGroupings(false);
      focusUnifiedGroupingByName(momentName);
    },
    openMomentModal: (momentName: string) => {
      void openResolveDisjointModal(momentName, '', { isHistoricalMoment: true });
    },
    onRefreshTimeline: () => fetchMediaMetrics()
  });

  const restoredReload = consumePostAppleReloadState();
  let initialTab = restoredReload?.tab || '';
  if (!initialTab) {
    try {
      initialTab = window.localStorage.getItem(ACTIVE_NAV_TAB_STORAGE_KEY) || '';
    } catch {
      initialTab = '';
    }
  }
  if (initialTab) {
    const targetTabBtn = document.querySelector<HTMLElement>(`.nav-tab[data-tab="${CSS.escape(initialTab)}"]`);
    if (targetTabBtn && !targetTabBtn.classList.contains('active')) {
      targetTabBtn.click();
    }
  }

  // Initial data loading
  fetchAllMetrics();

  window.addEventListener('v5-stories-mutated', () => {
    void refreshTimelineV5Snapshot('v5 updated');
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isMediaTabActive()) {
      void pollTimelineDbVersion();
    }
  });

  if (isMediaTabActive()) {
    startTimelineVersionPolling();
  }
});

function isMediaTabActive(): boolean {
  return document.querySelector<HTMLElement>('.nav-tab.active')?.dataset.tab === 'media';
}

function flashTimelineSyncIndicator(reason: string): void {
  const btn = document.getElementById('media-timeline-refresh-btn');
  if (!btn) return;
  const ts = new Date().toLocaleTimeString();
  btn.title = `Last synced ${ts} (${reason}) · Auto-polling DB every 5s · Click to refresh now`;
  btn.style.borderColor = 'rgba(52, 211, 153, 0.78)';
  btn.style.color = '#6ee7b7';
  if (timelinePulseTimer) clearTimeout(timelinePulseTimer);
  timelinePulseTimer = setTimeout(() => {
    btn.style.borderColor = '';
    btn.style.color = '';
    timelinePulseTimer = null;
  }, 1500);
}

async function refreshTimelineV5Snapshot(reason = 'v5 updated'): Promise<void> {
  if (v5SnapshotInFlight) return;
  v5SnapshotInFlight = true;
  try {
    const res = await fetch('/api/media/timeline/v5-snapshot');
    const data = await res.json();
    if (!res.ok || !data?.ok) return;
    if (data.v5_fingerprint) lastTimelineV5Fp = String(data.v5_fingerprint);
    applyV5TimelineSnapshot(
      data.v5_monthly || {},
      data.v5_ongoing_stories || [],
      data.v5_timeline_events || []
    );
    flashTimelineSyncIndicator(reason);
  } catch {
    // non-fatal background sync error
  } finally {
    v5SnapshotInFlight = false;
  }
}

async function pollTimelineDbVersion(): Promise<void> {
  if (document.hidden || timelinePollInFlight || !isMediaTabActive()) return;
  timelinePollInFlight = true;
  try {
    const res = await fetch('/api/media/timeline/version');
    const ver = await res.json();
    if (!res.ok || !ver?.ok) return;
    const baseFp = String(ver.base_fingerprint || '');
    const v5Fp = String(ver.v5_fingerprint || '');
    if (!baseFp && !v5Fp) return;

    if (lastTimelineBaseFp === null || lastTimelineV5Fp === null) {
      lastTimelineBaseFp = baseFp;
      lastTimelineV5Fp = v5Fp;
      return;
    }

    if (baseFp !== lastTimelineBaseFp) {
      lastTimelineBaseFp = baseFp;
      lastTimelineV5Fp = v5Fp;
      await fetchMediaMetrics();
      flashTimelineSyncIndicator('DB updated');
    } else if (v5Fp !== lastTimelineV5Fp) {
      lastTimelineV5Fp = v5Fp;
      await refreshTimelineV5Snapshot('DB change sensed');
    }
  } catch {
    // non-fatal polling error
  } finally {
    timelinePollInFlight = false;
  }
}

function startTimelineVersionPolling(): void {
  if (timelinePollInterval) return;
  timelinePollInterval = setInterval(() => {
    void pollTimelineDbVersion();
  }, 5000);
}

function stopTimelineVersionPolling(): void {
  if (timelinePollInterval) {
    clearInterval(timelinePollInterval);
    timelinePollInterval = null;
  }
}

function setMediaStatsVisibility(isMediaTab: boolean, forceCollapsed = false): void {
  const wrap = document.getElementById('media-stats-collapsible');
  const body = document.getElementById('media-stats-body');
  const toggleBtn = document.getElementById('btn-toggle-media-stats') as HTMLButtonElement | null;
  if (wrap) {
    wrap.style.display = isMediaTab ? 'block' : 'none';
  }
  if (forceCollapsed || !isMediaTab) {
    body?.classList.add('collapsed');
    if (toggleBtn) {
      toggleBtn.textContent = '▾ Expand';
      toggleBtn.setAttribute('aria-expanded', 'false');
    }
  }
}

// Tab Navigation
function setupTabs(): void {
  const tabs = document.querySelectorAll<HTMLElement>('.nav-tab');
  const panels = document.querySelectorAll<HTMLElement>('.tab-panel');
  const toggleStatsBtn = document.getElementById('btn-toggle-media-stats') as HTMLButtonElement | null;

  toggleStatsBtn?.addEventListener('click', () => {
    const body = document.getElementById('media-stats-body');
    if (!body) return;
    const isCollapsed = body.classList.toggle('collapsed');
    toggleStatsBtn.textContent = isCollapsed ? '▾ Expand' : '▴ Minimize';
    toggleStatsBtn.setAttribute('aria-expanded', String(!isCollapsed));
  });

  const activeTab = document.querySelector<HTMLElement>('.nav-tab.active');
  setMediaStatsVisibility(activeTab?.dataset.tab === 'media', true);

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      panels.forEach(p => p.classList.remove('active'));

      tab.classList.add('active');
      const targetPanel = document.getElementById(`tab-${tab.dataset.tab}`);
      if (targetPanel) {
        targetPanel.classList.add('active');
      }
      if (tab.dataset.tab) {
        try {
          window.localStorage.setItem(ACTIVE_NAV_TAB_STORAGE_KEY, tab.dataset.tab);
        } catch {
          // ignore storage errors
        }
      }

      setMediaStatsVisibility(tab.dataset.tab === 'media', true);

      if (tab.dataset.tab === 'media' || tab.dataset.tab === 'background') {
        fetchExecutorMonitor();
        if (!mediaMonitorInterval) {
          mediaMonitorInterval = setInterval(fetchExecutorMonitor, 4000);
        }
      } else {
        if (mediaMonitorInterval) {
          clearInterval(mediaMonitorInterval);
          mediaMonitorInterval = null;
        }
      }

      if (tab.dataset.tab === 'media') {
        fetchPlannerOverview();
        if (!hasCleanupDevicesLoaded()) {
          fetchCleanupDevices();
        }
        startTimelineVersionPolling();
        void pollTimelineDbVersion();
      } else {
        stopTimelineVersionPolling();
      }

      if (tab.dataset.tab === 'reports') {
        fetchReportsList();
      }

      if (tab.dataset.tab === 'utilities') {
        fetchMergeLog();
        startMergeLogPolling();
      } else {
        stopMergeLogPolling();
      }
    });
  });
}

// Refresh all metrics across pillars
function setupRefresh(): void {
  document.getElementById('planner-bg-sync-pill')?.addEventListener('click', () => {
    document.querySelector<HTMLElement>('.nav-tab[data-tab="background"]')?.click();
  });
  document.getElementById('btn-refresh-all')?.addEventListener('click', () => {
    fetchAllMetrics();
  });
  document.getElementById('media-timeline-refresh-btn')?.addEventListener('click', () => {
    void fetchMediaMetrics().then(() => flashTimelineSyncIndicator('manual refresh'));
  });
}

async function fetchAllMetrics(): Promise<void> {
  try {
    await Promise.all([
      fetchSystemStatus(),
      fetchMediaMetrics(),
      fetchExecutorMonitor(),
      fetchPlannerOverview(),
      fetchStorageMetrics(),
      fetchIDriveMetrics(),
      fetchGmailMetrics()
    ]);
  } catch (err) {
    console.error('Error fetching metrics:', err);
  }
}

// 1. System Status & Mounts
async function fetchSystemStatus(): Promise<void> {
  try {
    const res = await fetch('/api/system/status');
    const data: SystemStatusResponse = await res.json();

    // Volume Mounts
    const mountsContainer = document.getElementById('mounts-list-container');
    const mountedCount = data.mounts.filter(m => m.mounted).length;
    const mountedSummary = document.getElementById('mounted-summary');
    if (mountedSummary) {
      mountedSummary.innerHTML = `<span class="badge-icon">💾</span> <span class="badge-text">${mountedCount} Volumes Online</span>`;
    }

    if (mountsContainer) {
      mountsContainer.innerHTML = data.mounts
        .map(m => {
          if (!m.mounted) {
            return `
            <div class="mount-item" style="opacity: 0.6;">
              <div class="mount-header">
                <span class="mount-name">⚠️ ${m.name}</span>
                <span class="badge badge-sm badge-outline">Unmounted</span>
              </div>
              <span class="mount-path">${m.path}</span>
            </div>
          `;
          }

          const pct = m.pct_used || 0;
          let fillClass = 'fill-green';
          if (pct > 85) fillClass = 'fill-red';
          else if (pct > 65) fillClass = 'fill-amber';
          else if (pct > 30) fillClass = 'fill-blue';

          return `
          <div class="mount-item">
            <div class="mount-header">
              <span class="mount-name">💾 ${m.name}</span>
              <span class="mount-numbers">${m.used_gb} GB / ${m.total_gb} GB (${pct}%)</span>
            </div>
            <span class="mount-path">${m.path}</span>
            <div class="gauge-bar-bg">
              <div class="gauge-bar-fill ${fillClass}" style="width: ${pct}%;"></div>
            </div>
          </div>
        `;
        })
        .join('');
    }

    // Submodules List
    const submodulesContainer = document.getElementById('submodules-list-container');
    if (submodulesContainer) {
      submodulesContainer.innerHTML = Object.entries(data.submodules)
        .map(([name, info]) => {
          let badgeHtml = '';
          if (info.is_git) {
            badgeHtml = `<span class="badge badge-sm badge-purple">${info.branch} · ${info.commit}</span>`;
          } else if (info.exists) {
            badgeHtml = `<span class="badge badge-sm badge-amber">Local (Git Pending)</span>`;
          } else {
            badgeHtml = `<span class="badge badge-sm badge-outline">Not Found</span>`;
          }

          return `
          <div class="submodule-item">
            <div class="submodule-info">
              <strong>${name}</strong>
              <span>${info.path || 'Configured via submodule'}</span>
            </div>
            <div>${badgeHtml}</div>
          </div>
        `;
        })
        .join('');
    }

    // Alerts
    const alertsContainer = document.getElementById('alerts-container');
    if (alertsContainer && data.alerts) {
      if (data.alerts.length === 0) {
        alertsContainer.innerHTML = '';
      } else {
        alertsContainer.innerHTML = data.alerts
          .map(
            a => `
          <div class="mount-item mb-3" style="border-left: 3px solid #f59e0b; background: rgba(245, 158, 11, 0.08);">
            <strong style="color: #fcd34d;">${a.title}</strong>
            <p style="font-size: 0.8rem; color: #cbd5e1; margin-top: 0.2rem;">${a.message}</p>
          </div>
        `
          )
          .join('');
      }
    }
  } catch (err) {
    console.error('System status error:', err);
  }
}

// 2. Media Organizer Metrics & Timeline
async function fetchMediaMetrics(): Promise<void> {
  try {
    const res = await fetch('/api/media/metrics');
    const data = await res.json();

    if (!data.connected) return;

    const stats = data.stats || {};
    const statAssets = document.getElementById('stat-media-assets');
    const statMoments = document.getElementById('stat-media-moments');
    const statBatches = document.getElementById('stat-media-batches');
    const statTriage = document.getElementById('stat-media-triage-saved');
    const topoMedia = document.getElementById('topo-media-stat');

    if (statAssets) statAssets.textContent = (stats.total_assets || 0).toLocaleString();
    if (statMoments) statMoments.textContent = (stats.curated_moments || 0).toLocaleString();
    if (statBatches) statBatches.textContent = (stats.month_batches || 0).toLocaleString();
    if (statTriage) statTriage.textContent = `${stats.triage_saved_gb || 0} GB`;

    const pillAssets = document.getElementById('stat-media-assets-pill');
    const pillMoments = document.getElementById('stat-media-moments-pill');
    const pillBatches = document.getElementById('stat-media-batches-pill');
    const pillTriage = document.getElementById('stat-media-triage-pill');
    if (pillAssets) pillAssets.textContent = `${(stats.total_assets || 0).toLocaleString()} Assets`;
    if (pillMoments) pillMoments.textContent = `${(stats.curated_moments || 0).toLocaleString()} Moments`;
    if (pillBatches) pillBatches.textContent = `${(stats.month_batches || 0).toLocaleString()} Batches`;
    if (pillTriage) pillTriage.textContent = `${stats.triage_saved_gb || 0} GB Saved`;
    if (topoMedia) {
      topoMedia.textContent = `${(stats.total_assets || 0).toLocaleString()} assets · ${stats.curated_moments || 0} moments`;
    }

    // Render per-phase breakdown below each top stat tile
    const pb = stats.phase_breakdown || null;
    const ms = stats.moment_stages || null;
    const totalAssets = Math.max(1, stats.total_assets || 0);
    const totalBatches = Math.max(1, stats.month_batches || 0);
    const totalMoments = Math.max(1, stats.curated_moments || 0);

    if (pb) {
      const a650 = pb.assets_650 || 0;
      const a500 = pb.assets_500_600 || 0;
      const a400 = pb.assets_400 || 0;
      const a100 = pb.assets_100_399 || 0;
      const a000 = pb.assets_000 || 0;

      const p650 = ((a650 / totalAssets) * 100).toFixed(1);
      const pInFlight = (((a500 + a400 + a100) / totalAssets) * 100).toFixed(1);
      const p000 = ((a000 / totalAssets) * 100).toFixed(1);

      const assetsSubEl = document.getElementById('stat-media-assets-sub');
      const assetsBarEl = document.getElementById('stat-media-assets-bar');
      const assetsPhasesEl = document.getElementById('stat-media-assets-phases');

      const scoredPct = (((pb.assets_scored || stats.total_assets || 0) / totalAssets) * 100).toFixed(0);
      if (assetsSubEl) {
        assetsSubEl.textContent = `In master catalog · ${scoredPct}% AI scored`;
      }
      if (assetsBarEl) {
        assetsBarEl.innerHTML = `
          <div class="stat-phase-seg" style="width:${p650}%; background:#34d399;" title="650 Finalized: ${a650.toLocaleString()} (${p650}%)"></div>
          <div class="stat-phase-seg" style="width:${pInFlight}%; background:#fbbf24;" title="In Progress (100–600): ${(a500 + a400 + a100).toLocaleString()} (${pInFlight}%)"></div>
          <div class="stat-phase-seg" style="width:${p000}%; background:#64748b;" title="000 Pending: ${a000.toLocaleString()} (${p000}%)"></div>
        `;
      }
      if (assetsPhasesEl) {
        const inFlightRows: string[] = [];
        if (a500 > 0) {
          inFlightRows.push(`
            <div class="stat-phase-row">
              <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#a78bfa;"></span>500–600 Curated / Ranked</span>
              <span class="stat-phase-val">${a500.toLocaleString()}<span class="stat-phase-pct">(${((a500 / totalAssets) * 100).toFixed(1)}%)</span></span>
            </div>
          `);
        }
        if (a400 > 0 || a500 === 0) {
          inFlightRows.push(`
            <div class="stat-phase-row">
              <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#fbbf24;"></span>400 Uploaded (In Curation)</span>
              <span class="stat-phase-val">${a400.toLocaleString()}<span class="stat-phase-pct">(${((a400 / totalAssets) * 100).toFixed(1)}%)</span></span>
            </div>
          `);
        }
        if (a100 > 0) {
          inFlightRows.push(`
            <div class="stat-phase-row">
              <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#38bdf8;"></span>100–399 Staging / Upload</span>
              <span class="stat-phase-val">${a100.toLocaleString()}<span class="stat-phase-pct">(${((a100 / totalAssets) * 100).toFixed(1)}%)</span></span>
            </div>
          `);
        }

        assetsPhasesEl.innerHTML = `
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#34d399;"></span>650 Finalized (Cloud Retained)</span>
            <span class="stat-phase-val">${a650.toLocaleString()}<span class="stat-phase-pct">(${p650}%)</span></span>
          </div>
          ${inFlightRows.join('')}
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#64748b;"></span>000 Ingested / Pending</span>
            <span class="stat-phase-val">${a000.toLocaleString()}<span class="stat-phase-pct">(${p000}%)</span></span>
          </div>
          <div class="stat-phase-footer">
            <span title="Google or Apple Favorites">★ ${(pb.assets_favorited || 0).toLocaleString()} Favs</span>
            <span>·</span>
            <span title="Assets assigned to Moments">📁 ${(pb.assets_in_moments || 0).toLocaleString()} in Moments</span>
            <span>·</span>
            <span title="Assets published to Shutterfly/YouTube">🚀 ${(pb.assets_published || 0).toLocaleString()} Pub</span>
          </div>
        `;
      }

      // Tile 3: Month Batches phase breakdown
      const b650 = pb.batches_650 || 0;
      const b500 = pb.batches_500_600 || 0;
      const b400 = pb.batches_400 || 0;
      const b100 = pb.batches_100_399 || 0;
      const b000 = pb.batches_000 || 0;
      const bp650 = ((b650 / totalBatches) * 100).toFixed(1);
      const bpInFlight = (((b500 + b400 + b100) / totalBatches) * 100).toFixed(1);
      const bp000 = ((b000 / totalBatches) * 100).toFixed(1);

      const batchesBarEl = document.getElementById('stat-media-batches-bar');
      const batchesPhasesEl = document.getElementById('stat-media-batches-phases');
      if (batchesBarEl) {
        batchesBarEl.innerHTML = `
          <div class="stat-phase-seg" style="width:${bp650}%; background:#34d399;"></div>
          <div class="stat-phase-seg" style="width:${bpInFlight}%; background:#fbbf24;"></div>
          <div class="stat-phase-seg" style="width:${bp000}%; background:#64748b;"></div>
        `;
      }
      if (batchesPhasesEl) {
        batchesPhasesEl.innerHTML = `
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#34d399;"></span>650 Completed Batches</span>
            <span class="stat-phase-val">${b650}<span class="stat-phase-pct">(${bp650}%)</span></span>
          </div>
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#fbbf24;"></span>100–600 In Curation / Active</span>
            <span class="stat-phase-val">${b500 + b400 + b100}<span class="stat-phase-pct">(${bpInFlight}%)</span></span>
          </div>
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#64748b;"></span>000 Queued / Unprocessed</span>
            <span class="stat-phase-val">${b000}<span class="stat-phase-pct">(${bp000}%)</span></span>
          </div>
          <div class="stat-phase-footer">
            <span>Avg ${Math.round(totalAssets / totalBatches).toLocaleString()} assets / batch</span>
          </div>
        `;
      }
    }

    // Tile 2: Curated Moments stage breakdown
    if (ms) {
      const m500 = ms.M500 || 0;
      const m450 = ms.M450 || 0;
      const m400 = ms.M400 || 0;
      const mp500 = ((m500 / totalMoments) * 100).toFixed(1);
      const mp450 = ((m450 / totalMoments) * 100).toFixed(1);
      const mp400 = ((m400 / totalMoments) * 100).toFixed(1);

      const momentsBarEl = document.getElementById('stat-media-moments-bar');
      const momentsPhasesEl = document.getElementById('stat-media-moments-phases');
      if (momentsBarEl) {
        momentsBarEl.innerHTML = `
          <div class="stat-phase-seg" style="width:${mp500}%; background:#34d399;"></div>
          <div class="stat-phase-seg" style="width:${mp450}%; background:#a78bfa;"></div>
          <div class="stat-phase-seg" style="width:${mp400}%; background:#64748b;"></div>
        `;
      }
      if (momentsPhasesEl) {
        const pubSummary = data.published_summary || {};
        momentsPhasesEl.innerHTML = `
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#34d399;"></span>M500 Fully Published</span>
            <span class="stat-phase-val">${m500}<span class="stat-phase-pct">(${mp500}%)</span></span>
          </div>
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#a78bfa;"></span>M450 Curated / Ready</span>
            <span class="stat-phase-val">${m450}<span class="stat-phase-pct">(${mp450}%)</span></span>
          </div>
          <div class="stat-phase-row">
            <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#64748b;"></span>M400 Candidate / Unsynced</span>
            <span class="stat-phase-val">${m400}<span class="stat-phase-pct">(${mp400}%)</span></span>
          </div>
          <div class="stat-phase-footer">
            <span>📷 ${(pubSummary.shutterfly_assets || 0).toLocaleString()} Shutterfly</span>
            <span>·</span>
            <span>🎥 ${(pubSummary.youtube_assets || 0).toLocaleString()} YouTube</span>
          </div>
        `;
      }
    }

    // Tile 4: Triage Duplicate Savings breakdown
    const triageBarEl = document.getElementById('stat-media-triage-bar');
    const triagePhasesEl = document.getElementById('stat-media-triage-phases');
    const scannedCnt = stats.triage_scanned || 0;
    const dupCnt = stats.triage_duplicates || 0;
    const uniqueCnt = Math.max(0, scannedCnt - dupCnt);
    const dupPct = scannedCnt > 0 ? ((dupCnt / scannedCnt) * 100).toFixed(1) : '0.0';
    const uniqPct = scannedCnt > 0 ? ((uniqueCnt / scannedCnt) * 100).toFixed(1) : '100.0';

    if (triageBarEl && scannedCnt > 0) {
      triageBarEl.innerHTML = `
        <div class="stat-phase-seg" style="width:${dupPct}%; background:#fbbf24;"></div>
        <div class="stat-phase-seg" style="width:${uniqPct}%; background:#38bdf8;"></div>
      `;
    }
    if (triagePhasesEl && scannedCnt > 0) {
      triagePhasesEl.innerHTML = `
        <div class="stat-phase-row">
          <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#fbbf24;"></span>Duplicates Skipped</span>
          <span class="stat-phase-val">${dupCnt.toLocaleString()}<span class="stat-phase-pct">(${dupPct}%)</span></span>
        </div>
        <div class="stat-phase-row">
          <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#38bdf8;"></span>Unique Files Retained</span>
          <span class="stat-phase-val">${uniqueCnt.toLocaleString()}<span class="stat-phase-pct">(${uniqPct}%)</span></span>
        </div>
        <div class="stat-phase-row">
          <span class="stat-phase-label"><span class="stat-phase-dot" style="background:#a78bfa;"></span>Total Intake Scanned</span>
          <span class="stat-phase-val">${scannedCnt.toLocaleString()}</span>
        </div>
        <div class="stat-phase-footer">
          <span>🛡️ ${(stats.triage_sessions || 0).toLocaleString()} triage sessions completed</span>
        </div>
      `;
    }

    if (stats.timeline_version?.ok) {
      lastTimelineBaseFp = String(stats.timeline_version.base_fingerprint || '');
      lastTimelineV5Fp = String(stats.timeline_version.v5_fingerprint || '');
    }

    if (stats.timeline && Array.isArray(stats.timeline)) {
      setMediaTimelineData(
        stats.timeline,
        stats.v5_ongoing_stories || [],
        stats.v5_timeline_events || []
      );
    }

    // Published Moments History (Shutterfly & YouTube)
    if (data.published_moments) {
      setPublishedMomentsData(data.published_moments, data.published_summary || {});
    } else if (data.featured_moments) {
      const momentsContainer = document.getElementById('featured-moments-list');
      if (momentsContainer) {
        momentsContainer.innerHTML = data.featured_moments
          .slice(0, 5)
          .map(
            (m: any) => `
          <div class="moment-card">
            <div>
              <div class="moment-name">${m.moment_name}</div>
              <div style="font-size: 0.75rem; color: #94a3b8;">Stage: ${m.memory_stage || 'Candidate'}</div>
            </div>
            <div class="moment-counts">
              <span class="badge badge-sm badge-green">${m.curated_count || 0} curated</span>
              <span class="badge badge-sm badge-outline">${m.to_be_curated_count || 0} proposed</span>
            </div>
          </div>
        `
          )
          .join('');
      }
    }

    // Pipeline executions table (compact bottom table)
    const executionsTbody = document.getElementById('pipeline-executions-tbody');
    if (executionsTbody && data.recent_executions) {
      executionsTbody.innerHTML = data.recent_executions
        .map(
          (ex: any) => `
        <tr>
          <td style="padding: 0.28rem 0.5rem;"><span style="font-family: var(--font-mono); color: #94a3b8; font-size: 0.72rem;">#${ex.id}</span></td>
          <td style="padding: 0.28rem 0.5rem;"><code style="font-size: 0.7rem;">${ex.session_id || '-'}</code></td>
          <td style="padding: 0.28rem 0.5rem;"><strong style="font-size: 0.74rem;">${ex.label || 'Batch Execution'}</strong></td>
          <td style="padding: 0.28rem 0.5rem; text-align: center;"><span class="badge badge-xs badge-green">${ex.status || 'DONE'}</span></td>
          <td style="padding: 0.28rem 0.5rem; text-align: right; font-family: var(--font-mono); font-size: 0.7rem; color: var(--text-muted);">${ex.executed_at_utc || '-'}</td>
        </tr>
      `
        )
        .join('');
    }
  } catch (err) {
    console.error('Media metrics error:', err);
  }
}

// 3. Storage Master Metrics
async function fetchStorageMetrics(): Promise<void> {
  try {
    const res = await fetch('/api/storage/metrics');
    const data = await res.json();

    if (!data.connected) return;

    const elFiles = document.getElementById('stat-storage-files');
    const elSize = document.getElementById('stat-storage-size');
    const elDirs = document.getElementById('stat-storage-dirs');
    const elTopo = document.getElementById('topo-storage-stat');

    if (elFiles) elFiles.textContent = (data.total_files || 0).toLocaleString();
    if (elSize) elSize.textContent = `${data.total_size_gb || 0} GB`;
    if (elDirs) elDirs.textContent = (data.total_directories || 0).toLocaleString();
    if (elTopo) {
      elTopo.textContent = `${(data.total_files || 0).toLocaleString()} files · ${data.total_size_gb || 0} GB`;
    }

    const tiersContainer = document.getElementById('priority-tiers-container');
    if (tiersContainer && data.priority_tiers) {
      tiersContainer.innerHTML = data.priority_tiers
        .map((t: any) => {
          let cls = 'tier-p1';
          if (t.tier === 'Priority 2') cls = 'tier-p2';
          else if (t.tier === 'Priority 3') cls = 'tier-p3';
          else if (t.tier === 'Priority 4') cls = 'tier-p4';
          else if (t.tier === 'Review') cls = 'tier-review';
          else if (t.tier === 'Purge') cls = 'tier-purge';

          return `
          <div class="tier-card ${cls}">
            <div class="tier-header">
              <strong style="color: ${t.color};">${t.tier}</strong>
              <span class="tier-tag">${t.label}</span>
            </div>
            <p class="tier-desc">${t.description}</p>
          </div>
        `;
        })
        .join('');
    }

    const rulesContainer = document.getElementById('storage-rules-container');
    if (rulesContainer && data.rules) {
      rulesContainer.innerHTML = data.rules
        .map(
          (r: any) => `
        <div class="step-item mb-2">
          <div class="step-info">
            <strong>${r.name}: ${r.device_pattern || '*'}</strong>
            <p style="font-family: var(--font-mono); font-size: 0.75rem; color: #7dd3fc;">Path: ${r.path_pattern} ➔ ${r.priority_tier}</p>
            <p style="font-size: 0.75rem; color: #94a3b8;">${r.description || ''}</p>
          </div>
        </div>
      `
        )
        .join('');
    }

    const filesContainer = document.getElementById('large-files-container');
    if (filesContainer && data.recent_files) {
      filesContainer.innerHTML = data.recent_files
        .map(
          (f: any) => `
        <div class="step-item mb-2">
          <div class="step-info">
            <strong style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 320px;">${f.name}</strong>
            <span style="font-size: 0.75rem; color: #94a3b8;">Category: ${f.category} (${f.ext})</span>
          </div>
          <span class="badge badge-sm badge-blue">${f.size_mb} MB</span>
        </div>
      `
        )
        .join('');
    }
  } catch (err) {
    console.error('Storage metrics error:', err);
  }
}

// 4. IDrive Metrics
async function fetchIDriveMetrics(): Promise<void> {
  try {
    const res = await fetch('/api/idrive/metrics');
    const data = await res.json();

    const topoEl = document.getElementById('topo-idrive-stat');
    const evsEl = document.getElementById('stat-evs-api-calls');

    if (topoEl) {
      topoEl.textContent = `device_registry.db: ${data.devices?.length || 4} devices`;
    }
    if (evsEl) {
      evsEl.textContent = (data.api_calls_count || 859).toLocaleString();
    }

    const cookieText = document.getElementById('idrive-cookie-status-text');
    if (cookieText) {
      if (data.cookie_valid) {
        cookieText.innerHTML = `<span style="color: #34d399;">Active session cookie found in repository. EVS queries ready.</span>`;
      } else {
        cookieText.innerHTML = `<span style="color: #f87171;">No active .idrive_cookie detected. Open idrive.com web console, copy EVSID & JSESSIONID to enable cloud restores.</span>`;
      }
    }

    const devicesContainer = document.getElementById('idrive-devices-container');
    if (devicesContainer && data.devices) {
      const badgeDevCount = document.getElementById('badge-device-count');
      if (badgeDevCount) badgeDevCount.textContent = `${data.devices.length} Devices`;
      devicesContainer.innerHTML = data.devices
        .map(
          (d: any) => `
        <div class="topo-pillar">
          <div class="topo-icon icon-cyan">💻</div>
          <h4>${d.name}</h4>
          <p style="font-family: var(--font-mono); font-size: 0.75rem;">Type: ${d.type} · ${d.capacity_tb} TB</p>
          <div class="topo-db-stat">Last Seen: ${d.last_seen ? d.last_seen.split(' ')[0] : 'Recorded'}</div>
        </div>
      `
        )
        .join('');
    }

    const policiesContainer = document.getElementById('idrive-policies-container');
    if (policiesContainer && data.policies) {
      policiesContainer.innerHTML = data.policies
        .map(
          (p: any) => `
        <div class="step-item mb-2">
          <div class="step-info">
            <strong>Policy #${p.policy_id}: ${p.policy_name}</strong>
          </div>
          <span class="badge badge-sm badge-cyan">Active</span>
        </div>
      `
        )
        .join('');
    }
  } catch (err) {
    console.error('IDrive metrics error:', err);
  }
}

// 5. Gmail Metrics
async function fetchGmailMetrics(): Promise<void> {
  try {
    const res = await fetch('/api/gmail/metrics');
    const data = await res.json();

    const statusBadge = document.getElementById('badge-gmail-status');
    const statusText = document.getElementById('gmail-auth-status-text');
    if (statusBadge && statusText) {
      statusBadge.textContent = data.auth_status;
      if (data.has_token) {
        statusBadge.className = 'badge badge-green';
        statusText.textContent =
          'token.json verified. Gmail API read scopes authorized for scan and suggestions.';
      } else if (data.has_credentials) {
        statusBadge.className = 'badge badge-amber';
        statusText.textContent =
          'credentials.json configured. Run report to initiate OAuth consent flow.';
      } else {
        statusBadge.className = 'badge badge-outline';
        statusText.textContent =
          'Please place credentials.json in gmail-cleanup-planner to enable OAuth.';
      }
    }

    const familiesContainer = document.getElementById('rule-families-container');
    if (familiesContainer && data.rule_families) {
      familiesContainer.innerHTML = data.rule_families
        .map(
          (rf: any) => `
        <div class="rule-family-card">
          <strong style="color: ${rf.color};">${rf.name}</strong>
          <div class="domain-tags">
            ${rf.domains.map((d: string) => `<span class="domain-tag">${d}</span>`).join('')}
          </div>
        </div>
      `
        )
        .join('');
    }

    const rulesContainer = document.getElementById('gmail-rules-container');
    if (rulesContainer && data.existing_rules) {
      rulesContainer.innerHTML = data.existing_rules
        .map(
          (r: any) => `
        <div class="step-item mb-2">
          <div class="step-info">
            <strong>${r.name}</strong>
            <p style="font-family: var(--font-mono); font-size: 0.75rem; color: #fbbf24;">${r.query}</p>
          </div>
          <span class="badge badge-sm badge-purple">${r.action}</span>
        </div>
      `
        )
        .join('');
    }
  } catch (err) {
    console.error('Gmail metrics error:', err);
  }
}

// 6. Reports Inspector
async function fetchReportsList(): Promise<void> {
  try {
    const res = await fetch('/api/reports/list');
    const data = await res.json();

    const navList = document.getElementById('reports-nav-list');
    const countBadge = document.getElementById('reports-count-badge');
    if (countBadge) countBadge.textContent = String(data.reports?.length || 0);

    if (navList && data.reports) {
      navList.innerHTML = data.reports
        .map(
          (r: any) => `
        <div class="report-item" data-id="${r.id}" onclick="window.loadReport('${r.id}', '${r.title}', '${r.filename}')">
          <span class="report-item-title">${r.title}</span>
          <span class="badge badge-sm badge-outline">${r.size_kb} KB</span>
        </div>
      `
        )
        .join('');

      if (data.reports.length > 0) {
        window.loadReport(data.reports[0].id, data.reports[0].title, data.reports[0].filename);
      }
    }
  } catch (err) {
    console.error('Error fetching reports:', err);
  }
}

window.loadReport = async function (id: string, title: string, filename: string): Promise<void> {
  document.querySelectorAll<HTMLElement>('.report-item').forEach(item => {
    item.classList.toggle('active', item.dataset.id === id);
  });

  const titleEl = document.getElementById('report-viewer-title');
  const filenameEl = document.getElementById('report-viewer-filename');
  const bodyEl = document.getElementById('report-viewer-body');

  if (titleEl) titleEl.textContent = title;
  if (filenameEl) filenameEl.textContent = filename;
  if (bodyEl) bodyEl.innerHTML = '<div class="loading-spinner">Loading report document...</div>';

  try {
    const res = await fetch(`/api/reports/content?report_id=${encodeURIComponent(id)}`);
    const data = await res.json();
    if (bodyEl) {
      bodyEl.textContent = data.content;
    }
  } catch (err) {
    if (bodyEl) bodyEl.textContent = `Error reading report: ${err}`;
  }
};

// 7. Live Console & WebSocket Task Runner
function setupConsoleControls(): void {
  const drawer = document.getElementById('console-drawer');
  const btnToggle = document.getElementById('btn-toggle-console');
  const btnClose = document.getElementById('btn-close-console');
  const btnClear = document.getElementById('btn-clear-console');
  const btnKill = document.getElementById('btn-kill-task');

  btnToggle?.addEventListener('click', () => {
    drawer?.classList.toggle('open');
  });

  btnClose?.addEventListener('click', () => {
    drawer?.classList.remove('open');
  });

  btnClear?.addEventListener('click', () => {
    const output = document.getElementById('console-output');
    if (output) output.innerHTML = '';
  });

  btnKill?.addEventListener('click', async () => {
    if (activeExecutionId) {
      try {
        await fetch(`/api/runner/kill/${activeExecutionId}`, { method: 'POST' });
        appendConsoleLog('\n[ABORTED] Termination signal sent to process.\n');
        btnKill.style.display = 'none';
      } catch (err) {
        console.error('Error killing process:', err);
      }
    }
  });

  document.querySelectorAll<HTMLElement>('.action-card').forEach(card => {
    card.addEventListener('click', () => {
      const action = card.dataset.action;
      if (action) {
        window.triggerTask(action);
      }
    });
  });
}

let activeTaskCallbacks: {
  taskId: string | null;
  executionId: string | null;
  openConsole: boolean;
  onLog: ((text: string) => void) | null;
  onDone: ((exitCode: number, errDetail?: string) => void) | null;
} = {
  taskId: null,
  executionId: null,
  openConsole: true,
  onLog: null,
  onDone: null
};

const APPLE_PHOTOS_WRITE_TASKS = new Set([
  'media_create_moments',
  'media_managed_intake',
  'media_dedup_unassigned'
]);

window.triggerTask = async function (
  taskId: string,
  args: any = null,
  openConsole = true,
  onLog: ((text: string) => void) | null = null,
  onDone: ((exitCode: number, errDetail?: string) => void) | null = null
): Promise<any> {
  const isAppleWriteTask = APPLE_PHOTOS_WRITE_TASKS.has(taskId);
  if (isAppleWriteTask) {
    beginApplePhotosSyncLock(
      `🍎 Running Apple Photos task (${taskId}) — UI is grayed out until completed and Background DB Sync refreshes…`
    );
  }
  if (openConsole) {
    const drawer = document.getElementById('console-drawer');
    drawer?.classList.add('open');

    const label = document.getElementById('console-task-label');
    const btnKill = document.getElementById('btn-kill-task');
    const badgeActive = document.getElementById('active-task-badge');

    if (label) label.textContent = `Running: ${taskId}`;
    if (btnKill) btnKill.style.display = 'inline-flex';
    if (badgeActive) badgeActive.style.display = 'inline-block';

    appendConsoleLog(`\n[DISPATCH] Requesting execution: ${taskId}...\n`);
  }

  activeTaskCallbacks = {
    taskId,
    executionId: null,
    openConsole,
    onLog,
    onDone
  };

  try {
    const res = await fetch('/api/runner/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: taskId, args: args })
    });
    const data = await res.json();
    if (!res.ok) {
      if (isAppleWriteTask) cancelApplePhotosSyncLock();
      const errMsg = `[ERROR] ${data.detail || 'Failed to dispatch task'}\n`;
      if (openConsole) {
        appendConsoleLog(errMsg);
        const btnKill = document.getElementById('btn-kill-task');
        const badgeActive = document.getElementById('active-task-badge');
        if (btnKill) btnKill.style.display = 'none';
        if (badgeActive) badgeActive.style.display = 'none';
      }
      if (onDone) onDone(-1, data.detail);
      return null;
    }

    activeExecutionId = data.execution_id;
    activeTaskCallbacks.executionId = activeExecutionId;
    if (activeExecutionId) connectWebSocket(activeExecutionId);
    return activeExecutionId;
  } catch (err: any) {
    if (isAppleWriteTask) cancelApplePhotosSyncLock();
    const errMsg = `[ERROR] Network error starting task: ${err}\n`;
    if (openConsole) {
      appendConsoleLog(errMsg);
      const btnKill = document.getElementById('btn-kill-task');
      const badgeActive = document.getElementById('active-task-badge');
      if (btnKill) btnKill.style.display = 'none';
      if (badgeActive) badgeActive.style.display = 'none';
    }
    if (onDone) onDone(-1, err.message);
    return null;
  }
};

let activePollInterval: any = null;

function connectWebSocket(executionId: string): void {
  if (activeWebSocket) {
    try { activeWebSocket.close(); } catch {}
    activeWebSocket = null;
  }
  if (activePollInterval) {
    clearInterval(activePollInterval);
    activePollInterval = null;
  }

  const renderedLogs = new Set<string>();
  let doneHandled = false;

  const appendUniqueLog = (text: string) => {
    if (!text || renderedLogs.has(text)) return;
    renderedLogs.add(text);
    if (activeTaskCallbacks.openConsole) {
      appendConsoleLog(text);
    }
    if (activeTaskCallbacks.onLog) {
      activeTaskCallbacks.onLog(text);
    }
  };

  const handleTaskDone = (exitCode: number) => {
    if (doneHandled) return;
    doneHandled = true;
    if (activePollInterval) {
      clearInterval(activePollInterval);
      activePollInterval = null;
    }
    if (activeWebSocket) {
      try { activeWebSocket.close(); } catch {}
      activeWebSocket = null;
    }
    if (activeTaskCallbacks.openConsole) {
      const btnKill = document.getElementById('btn-kill-task');
      const badgeActive = document.getElementById('active-task-badge');
      const label = document.getElementById('console-task-label');
      if (btnKill) btnKill.style.display = 'none';
      if (badgeActive) badgeActive.style.display = 'none';
      if (label) label.textContent = exitCode === 0 ? 'Completed' : `Failed (${exitCode})`;
    }
    if (activeTaskCallbacks.onDone) {
      activeTaskCallbacks.onDone(exitCode);
    }
    const completedTaskId = activeTaskCallbacks.taskId;
    if (completedTaskId && APPLE_PHOTOS_WRITE_TASKS.has(completedTaskId)) {
      if (exitCode === 0) {
        finishApplePhotosActionSyncLock(
          `⏳ ${completedTaskId} finished updating Apple Photos — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
        );
      } else {
        cancelApplePhotosSyncLock();
      }
    }
    fetchAllMetrics();
    fetchPlannerOverview(true);
  };

  // 1. Robust polling fallback (every 350ms) guarantees logs stream even if WebSocket is blocked or fast-exits
  activePollInterval = setInterval(async () => {
    try {
      const [logsRes, statusRes] = await Promise.all([
        fetch(`/api/runner/logs/${executionId}`),
        fetch(`/api/runner/status/${executionId}`)
      ]);
      if (logsRes.ok) {
        const data = await logsRes.json();
        const logs: string[] = data.logs || [];
        for (const line of logs) {
          appendUniqueLog(line);
        }
      }
      if (statusRes.ok) {
        const sdata = await statusRes.json();
        if (!sdata.running && sdata.exit_code !== null) {
          handleTaskDone(sdata.exit_code);
        }
      }
    } catch {
      // Ignore intermittent poll errors
    }
  }, 350);

  // 2. Parallel WebSocket connection for ultra-low latency when available
  try {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/${executionId}`;
    activeWebSocket = new WebSocket(wsUrl);

    activeWebSocket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'log') {
          appendUniqueLog(data.text);
          const match = data.text && data.text.match(/\[COMPLETED\] Process exited with code (\d+)/);
          if (match) {
            handleTaskDone(parseInt(match[1], 10));
          }
        } else if (data.type === 'done') {
          handleTaskDone(data.exit_code);
        }
      } catch {
        appendUniqueLog(event.data);
      }
    };

    activeWebSocket.onerror = (err) => {
      console.warn('WebSocket error, falling back to HTTP log polling:', err);
    };
  } catch (err) {
    console.warn('WebSocket initialization failed, using polling:', err);
  }
}

function appendConsoleLog(text: string): void {
  const output = document.getElementById('console-output');
  if (output) {
    const span = document.createElement('span');
    span.textContent = text;
    output.appendChild(span);
    output.scrollTop = output.scrollHeight;
  }
}

window.openManagedIntakeModal = function (defaultMonth?: string): void {
  const modal = document.getElementById('modal-managed-intake');
  const monthInp = document.getElementById('managed-intake-month') as HTMLInputElement | null;
  if (monthInp && defaultMonth) {
    monthInp.value = defaultMonth;
  }
  modal?.classList.add('open');
};

// 8. Modals
function setupModals(): void {
  const modalManagedIntake = document.getElementById('modal-managed-intake');
  const modalTriage = document.getElementById('modal-triage');
  const btnOpenTriage = document.getElementById('btn-open-triage-modal');
  const btnConfirmTriage = document.getElementById('btn-confirm-triage');

  btnOpenTriage?.addEventListener('click', () => {
    modalTriage?.classList.add('open');
  });

  document.querySelectorAll('.btn-close-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      modalManagedIntake?.classList.remove('open');
      modalTriage?.classList.remove('open');
      document.getElementById('modal-cleanup-confirm')?.classList.remove('open');
      closeCleanupPreviewModal();
    });
  });

  const triageInput = document.getElementById('triage-input-path') as HTMLInputElement | null;
  attachPathSanitizer(triageInput);

  const managedIntakeInput = document.getElementById('managed-intake-path') as HTMLInputElement | null;
  attachPathSanitizer(managedIntakeInput);

  document.getElementById('btn-quick-open-image-capture')?.addEventListener('click', async () => {
    try {
      await fetch('/api/system/open-image-capture', { method: 'POST' });
    } catch (err) {
      console.error('Failed to open Image Capture:', err);
    }
  });

  document.getElementById('btn-reveal-intake-folder')?.addEventListener('click', async () => {
    const rawPath = (document.getElementById('managed-intake-path') as HTMLInputElement | null)?.value;
    const intakePath = cleanPath(rawPath) || '/Volumes/LaCie/Storage/Priority 4/Media Preprocessing/ManagedIntake';
    try {
      await fetch('/api/system/reveal-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: intakePath })
      });
    } catch (err) {
      console.error('Failed to reveal folder:', err);
    }
  });

  document.getElementById('btn-confirm-managed-intake')?.addEventListener('click', () => {
    const rawPath = (document.getElementById('managed-intake-path') as HTMLInputElement | null)?.value;
    const intakePath = cleanPath(rawPath);
    const monthVal = (document.getElementById('managed-intake-month') as HTMLInputElement | null)?.value?.trim() || 'latest';
    const deviceVal = (document.getElementById('managed-intake-device') as HTMLInputElement | null)?.value?.trim() || 'iPhone 17 Pro Max';

    modalManagedIntake?.classList.remove('open');

    const args: string[] = ['--month', monthVal, '--device', deviceVal];
    if (intakePath) {
      args.push('--source', intakePath);
    }
    window.triggerTask('media_managed_intake', args as any);
  });

  btnConfirmTriage?.addEventListener('click', () => {
    const rawPath = (document.getElementById('triage-input-path') as HTMLInputElement | null)?.value;
    const intakePath = cleanPath(rawPath);
    modalTriage?.classList.remove('open');
    window.triggerTask('media_triage', intakePath ? (['--intake-dir', intakePath] as any) : null);
  });

  document.getElementById('btn-cookie-help')?.addEventListener('click', () => {
    alert(
      'How to Refresh IDrive Session Cookie:\n\n' +
        '1. Log into your account on https://www.idrive.com\n' +
        '2. Open Chrome DevTools (F12) -> Application -> Cookies\n' +
        "3. Copy the 'EVSID' and 'JSESSIONID' cookies\n" +
        '4. Save them in submodules/idrive-audit/.idrive_cookie as:\n' +
        '   EVSID=...; JSESSIONID=...'
    );
  });
}

