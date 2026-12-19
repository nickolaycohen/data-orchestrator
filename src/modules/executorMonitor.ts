// ==========================================================================
// Media Scheduler, Executor Monitor & Throughput Chart Module
// ==========================================================================

import { escapeHtml } from '../utils/formatters.ts';
import { fetchPlannerOverview, updateClustersBgSyncStatus } from './planner.ts';

let lastObservedBgRefreshUtc: string | null = null;
let lastObservedBgSyncState: string | null = null;
let onSyncJustCompletedCallback: (() => void) | null = null;

let allThroughputPoints: any[] = [];
let visibleThroughputPoints: any[] = [];
let lastThroughputPayload: any = null;
let lastExecutorRunning = false;
let throughputInteractionsAttached = false;

const tpState = {
  windowSize: 100,
  panOffset: 0,
  yScaleMode: 'auto',
  chartW: 860,
  chartH: 185,
  isPanning: false,
  panStartX: 0,
  panStartOffset: 0
};

export interface ExecutorMonitorDeps {
  onSyncJustCompleted?: () => void;
}

export async function sendExecutorControl(
  action: 'start' | 'stop' | 'restart' | 'stop_after_step' | 'cancel_stop_after_step' | 'resume_cron' | 'dequeue_pending',
  confirmText?: string
): Promise<void> {
  if (confirmText && !window.confirm(confirmText)) return;
  const feedbackEl = document.getElementById('executor-control-feedback');
  const controlBtnIds = [
    'btn-executor-start',
    'btn-executor-restart',
    'btn-executor-stop',
    'btn-executor-stop-after',
    'btn-executor-unpause',
    'btn-dequeue-pending'
  ];
  controlBtnIds.forEach(id => {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (b) b.disabled = true;
  });
  if (feedbackEl) {
    feedbackEl.style.display = 'block';
    feedbackEl.textContent = `⏳ Executor action (${action}) in progress…`;
  }
  try {
    const res = await fetch('/api/media/executor/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action })
    });
    const data = await res.json();
    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.textContent = data.ok ? `✅ ${data.message}` : `❌ ${data.message || 'Executor control failed'}`;
    }
    await Promise.all([fetchExecutorMonitor(), fetchPlannerOverview()]);
  } catch (err) {
    console.error('Executor control error:', err);
    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.textContent = `❌ Executor control error: ${err instanceof Error ? err.message : String(err)}`;
    }
  } finally {
    controlBtnIds.forEach(id => {
      const b = document.getElementById(id) as HTMLButtonElement | null;
      if (b) b.disabled = false;
    });
  }
}

export function setupExecutorMonitor(deps: ExecutorMonitorDeps = {}): void {
  onSyncJustCompletedCallback = deps.onSyncJustCompleted || null;

  document.getElementById('btn-refresh-monitor')?.addEventListener('click', () => {
    fetchExecutorMonitor();
  });
  document.getElementById('btn-executor-start')?.addEventListener('click', () => {
    void sendExecutorControl('start');
  });
  document.getElementById('btn-executor-unpause')?.addEventListener('click', () => {
    void sendExecutorControl('resume_cron');
  });
  document.getElementById('btn-executor-restart')?.addEventListener('click', () => {
    const badgeText = document.getElementById('monitor-executor-badge')?.textContent || 'ACTIVE';
    void sendExecutorControl(
      'restart',
      `Gracefully stop the active executor (${badgeText}) and start a fresh instance cleanly? (Batch status is preserved so active steps resume safely.)`
    );
  });
  document.getElementById('btn-executor-stop')?.addEventListener('click', () => {
    const badgeText = document.getElementById('monitor-executor-badge')?.textContent || 'ACTIVE';
    void sendExecutorControl(
      'stop',
      `Gracefully stop the active executor (${badgeText}) cleanly without marking batch errors, and pause 15-min auto-cron until resumed?`
    );
  });
  document.getElementById('btn-executor-stop-after')?.addEventListener('click', e => {
    const btn = e.currentTarget as HTMLButtonElement;
    const action = btn.dataset.armed === 'true' ? 'cancel_stop_after_step' : 'stop_after_step';
    void sendExecutorControl(action);
  });
  document.getElementById('btn-dequeue-pending')?.addEventListener('click', e => {
    const btn = e.currentTarget as HTMLButtonElement;
    const pendingCnt = Number(btn.dataset.pendingCount || '0');
    const isClearAll = btn.dataset.clearAll === 'true';
    const promptMsg = isClearAll
      ? `Dequeue all ${pendingCnt} queued batch(es) from the active execution queue?`
      : `Dequeue all ${pendingCnt} pending batch(es) behind the currently running batch?`;
    void sendExecutorControl('dequeue_pending', promptMsg);
  });
  document.getElementById('btn-toggle-bg-service')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const action = btn.dataset.action || 'start';
    btn.disabled = true;
    btn.textContent = action === 'stop' ? 'Stopping...' : 'Starting...';
    try {
      await fetch('/api/media/bg-service/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
      });
      await fetchExecutorMonitor();
    } catch (err) {
      console.error('BG Service control error:', err);
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('btn-clear-bg-db-lock')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    if (!confirm('Clear the Photos DB copy lock and terminate any stale BG sync child processes?')) {
      return;
    }
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Clearing...';
    try {
      await fetch('/api/media/bg-service/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear_lock' })
      });
      await fetchExecutorMonitor();
    } catch (err) {
      console.error('BG Service clear_lock error:', err);
    } finally {
      btn.disabled = false;
      if (origText) btn.textContent = origText;
    }
  });

  const sendFaceControl = async (action: 'start' | 'stop' | 'restart'): Promise<void> => {
    const scopeSel = document.getElementById('face-engine-scope') as HTMLSelectElement | null;
    const scope = scopeSel?.value || 'moments_qualified';
    const feedbackEl = document.getElementById('face-engine-feedback');
    const btnIds = ['btn-face-engine-start', 'btn-face-engine-restart', 'btn-face-engine-stop'];
    btnIds.forEach(id => {
      const b = document.getElementById(id) as HTMLButtonElement | null;
      if (b) b.disabled = true;
    });
    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.textContent = `⏳ Face engine action (${action}${action !== 'stop' ? ` · ${scope}` : ''})…`;
    }
    try {
      const res = await fetch('/api/media/faces/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, scope })
      });
      const data = await res.json();
      if (feedbackEl) {
        feedbackEl.textContent = data.ok ? `✅ ${data.message}` : `❌ ${data.message || data.error || 'Action failed'}`;
      }
      await fetchFaceEngineStatus();
    } catch (err) {
      if (feedbackEl) {
        feedbackEl.textContent = `❌ ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      btnIds.forEach(id => {
        const b = document.getElementById(id) as HTMLButtonElement | null;
        if (b) b.disabled = false;
      });
    }
  };
  document.getElementById('btn-face-engine-start')?.addEventListener('click', () => void sendFaceControl('start'));
  document.getElementById('btn-face-engine-restart')?.addEventListener('click', () => void sendFaceControl('restart'));
  document.getElementById('btn-face-engine-stop')?.addEventListener('click', () => void sendFaceControl('stop'));
}

function formatEtaShort(sec?: number | null): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '—';
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export async function fetchFaceEngineStatus(): Promise<void> {
  const pill = document.getElementById('face-engine-state-pill');
  if (!pill) return;
  try {
    const res = await fetch('/api/media/faces/status');
    const data = await res.json();
    if (!data?.ok) return;

    const isRunning = Boolean(data.is_running);
    const st = String(data.status || 'IDLE').toUpperCase();
    const tel = data.telemetry || {};
    const stats = data.stats || {};

    if (isRunning) {
      pill.className = 'badge badge-xs badge-cyan pulse';
      pill.textContent = `👥 RUNNING${data.pid ? ` (PID: ${data.pid})` : ''}`;
    } else if (st === 'COMPLETED') {
      pill.className = 'badge badge-xs badge-green';
      pill.textContent = '✅ COMPLETED';
    } else if (st === 'STOPPED') {
      pill.className = 'badge badge-xs badge-amber';
      pill.textContent = '⏸ STOPPED (Resumable)';
    } else if (st === 'ERROR') {
      pill.className = 'badge badge-xs badge-red';
      pill.textContent = '❌ ERROR';
    } else {
      pill.className = 'badge badge-xs badge-outline';
      pill.textContent = '⚪ IDLE';
    }

    const btnStart = document.getElementById('btn-face-engine-start');
    const btnRestart = document.getElementById('btn-face-engine-restart');
    const btnStop = document.getElementById('btn-face-engine-stop');
    if (btnStart) {
      btnStart.style.display = isRunning ? 'none' : 'inline-flex';
      btnStart.textContent = stats.scanned_photos > 0 ? '▶ Resume' : '▶ Start';
    }
    if (btnRestart) btnRestart.style.display = isRunning ? 'inline-flex' : 'none';
    if (btnStop) btnStop.style.display = isRunning ? 'inline-flex' : 'none';

    const scopeSel = document.getElementById('face-engine-scope') as HTMLSelectElement | null;
    const selectedScope = scopeSel?.value || tel.scope || 'moments_qualified';
    const isAllScope = (isRunning ? tel.scope : selectedScope) === 'all';
    const denom = isRunning && tel.total_target > 0
      ? Number(tel.total_target)
      : isAllScope
        ? Number(stats.total_active_photos || 0)
        : Number(stats.moments_qualified_total || 0);
    const done = isRunning && tel.total_target > 0
      ? Number(tel.already_scanned || 0) + Number(tel.processed_this_run || 0)
      : isAllScope
        ? Number(stats.scanned_photos || 0)
        : Number(stats.moments_qualified_scanned || 0);
    const pct = denom > 0 ? Math.min(100, (done / denom) * 100) : 0;

    const barEl = document.getElementById('face-engine-progress-bar');
    const pctEl = document.getElementById('face-engine-progress-pct');
    const lblEl = document.getElementById('face-engine-progress-label');
    const subEl = document.getElementById('face-engine-progress-subtext');
    if (barEl) barEl.style.width = `${pct.toFixed(1)}%`;
    if (pctEl) pctEl.textContent = `${pct.toFixed(1)}%`;
    if (lblEl) {
      lblEl.textContent = isAllScope ? 'Full Archive Scan Coverage' : 'Moments + Qualified Scan Coverage';
    }
    if (subEl) {
      if (isRunning) {
        const rateTxt = tel.rate_ips ? `${Number(tel.rate_ips).toFixed(1)} img/s` : 'warming up…';
        const etaTxt = formatEtaShort(tel.eta_seconds);
        const fnTxt = tel.current_filename ? ` · ${tel.current_filename}` : '';
        subEl.textContent = `${done.toLocaleString()} / ${denom.toLocaleString()} · ${rateTxt} · ETA ${etaTxt}${fnTxt}`;
      } else {
        subEl.textContent = tel.last_message || `${done.toLocaleString()} / ${denom.toLocaleString()} scanned`;
      }
    }

    const mScan = document.getElementById('face-metric-scanned');
    const mScanSub = document.getElementById('face-metric-scanned-sub');
    const mFaces = document.getElementById('face-metric-faces');
    const mNamed = document.getElementById('face-metric-named');
    const mNamedSub = document.getElementById('face-metric-named-sub');
    const mProtos = document.getElementById('face-metric-protos');
    const mProtosSub = document.getElementById('face-metric-protos-sub');

    if (mScan) mScan.textContent = Number(stats.scanned_photos || 0).toLocaleString();
    if (mScanSub) {
      mScanSub.textContent = `${Number(stats.moments_qualified_scanned || 0).toLocaleString()} / ${Number(stats.moments_qualified_total || 0).toLocaleString()} Moments+Qual`;
    }
    if (mFaces) mFaces.textContent = Number(stats.total_faces || 0).toLocaleString();
    if (mNamed) mNamed.textContent = Number(stats.named_faces || 0).toLocaleString();
    if (mNamedSub) {
      const fPct = stats.total_faces > 0 ? ((stats.named_faces / stats.total_faces) * 100).toFixed(1) : '0.0';
      mNamedSub.textContent = `${fPct}% matched to a person`;
    }
    if (mProtos) mProtos.textContent = Number(stats.protos_count ?? stats.prototypes_count ?? 0).toLocaleString();
    if (mProtosSub) {
      mProtosSub.textContent = `${Number(stats.unique_people_count || 0).toLocaleString()} people across decades`;
    }

    const logEl = document.getElementById('face-engine-latest-log');
    if (logEl) {
      logEl.textContent = data.latest_log || 'No runs yet — reading logs/extract_faces.log...';
    }
  } catch (err) {
    console.warn('Face engine status fetch failed:', err);
  }
}

// 2b. Media Scheduler & Executor Monitor
export async function fetchExecutorMonitor(): Promise<void> {
  void fetchFaceEngineStatus();
  try {
    const res = await fetch('/api/media/executor-monitor');
    const data = await res.json();

    const execBadge = document.getElementById('monitor-executor-badge');
    const execPausedBadge = document.getElementById('monitor-executor-paused-badge');
    const execDrainBadge = document.getElementById('monitor-executor-drain-badge');
    const btnExecStart = document.getElementById('btn-executor-start');
    const btnExecUnpause = document.getElementById('btn-executor-unpause');
    const btnExecRestart = document.getElementById('btn-executor-restart');
    const btnExecStop = document.getElementById('btn-executor-stop');
    const btnExecStopAfter = document.getElementById('btn-executor-stop-after') as HTMLButtonElement | null;

    if (data.executor) {
      const ex = data.executor;
      if (execBadge) {
        if (ex.is_running) {
          execBadge.className = 'badge badge-sm badge-green pulse';
          execBadge.textContent = `🟢 Executor: ACTIVE (PID: ${ex.pid})`;
        } else if (ex.status === 'STALE') {
          execBadge.className = 'badge badge-sm badge-amber';
          execBadge.textContent = `🟡 Executor: STALE (PID: ${ex.pid})`;
        } else {
          execBadge.className = 'badge badge-sm badge-outline';
          execBadge.textContent = '⚪ Executor: IDLE';
        }
      }
      if (execPausedBadge) {
        execPausedBadge.style.display = ex.paused ? 'inline-flex' : 'none';
      }
      if (execDrainBadge) {
        execDrainBadge.style.display = ex.is_running && ex.stop_after_step ? 'inline-flex' : 'none';
      }
      if (btnExecStart) {
        btnExecStart.style.display = ex.is_running ? 'none' : 'inline-flex';
        btnExecStart.textContent = ex.paused ? '▶ Resume Executor' : '▶ Start Executor';
      }
      if (btnExecUnpause) {
        btnExecUnpause.style.display = !ex.is_running && ex.paused ? 'inline-flex' : 'none';
      }
      if (btnExecRestart) {
        btnExecRestart.style.display = ex.is_running ? 'inline-flex' : 'none';
      }
      if (btnExecStop) {
        btnExecStop.style.display = ex.is_running ? 'inline-flex' : 'none';
      }
      if (btnExecStopAfter) {
        btnExecStopAfter.style.display = ex.is_running ? 'inline-flex' : 'none';
        const armed = Boolean(ex.stop_after_step);
        btnExecStopAfter.dataset.armed = String(armed);
        btnExecStopAfter.textContent = armed ? '✕ Cancel After-Step Stop' : '⏸ Stop After Step';
      }
    }

    const bgBadge = document.getElementById('monitor-bg-service-badge');
    const dbLockBadge = document.getElementById('monitor-db-lock-badge');
    const bgStatePill = document.getElementById('bg-service-state-pill');
    const bgSyncPill = document.getElementById('bg-service-sync-pill');
    const btnToggleBg = document.getElementById('btn-toggle-bg-service');

    if (data.bg_service) {
      const bg = data.bg_service;

      if (bg.status === 'REFRESHING') {
        if (bgBadge) {
          bgBadge.className = 'badge badge-sm badge-purple pulse';
          bgBadge.textContent = `🔄 BG Sync: REFRESHING (PID: ${bg.pid || bg.lock_pid})`;
        }
        if (bgStatePill) {
          bgStatePill.className = 'badge badge-xs badge-purple pulse';
          bgStatePill.textContent = `🔄 Refreshing (PID: ${bg.pid || bg.lock_pid})`;
        }
      } else if (bg.is_running) {
        if (bgBadge) {
          bgBadge.className = 'badge badge-sm badge-green';
          bgBadge.textContent = `🟢 BG Sync: RUNNING (PID: ${bg.pid})`;
        }
        if (bgStatePill) {
          bgStatePill.className = 'badge badge-xs badge-green';
          bgStatePill.textContent = `🟢 Running (PID: ${bg.pid})`;
        }
      } else {
        if (bgBadge) {
          bgBadge.className = 'badge badge-sm badge-outline';
          bgBadge.textContent = '⚪ BG Sync: STOPPED';
        }
        if (bgStatePill) {
          bgStatePill.className = 'badge badge-xs badge-outline';
          bgStatePill.textContent = '⚪ Stopped';
        }
      }

      if (btnToggleBg) {
        if (bg.is_running) {
          btnToggleBg.dataset.action = 'stop';
          btnToggleBg.className = 'btn btn-xs btn-outline';
          btnToggleBg.textContent = '⏹ Stop Service';
        } else {
          btnToggleBg.dataset.action = 'start';
          btnToggleBg.className = 'btn btn-xs btn-green';
          btnToggleBg.textContent = '▶ Start Service';
        }
      }

      if (dbLockBadge) {
        if (bg.lock_status === 'available' || !bg.lock_status) {
          dbLockBadge.className = 'badge badge-sm badge-outline';
          dbLockBadge.textContent = '🔓 DB Lock: AVAILABLE';
        } else if (bg.lock_pid && !bg.lock_pid_alive) {
          dbLockBadge.className = 'badge badge-sm badge-red';
          dbLockBadge.textContent = `⚠️ DB Lock: STALE (${bg.lock_status} · PID ${bg.lock_pid})`;
        } else if (bg.lock_status === 'planner_active') {
          dbLockBadge.className = 'badge badge-sm badge-amber';
          dbLockBadge.textContent = `🔐 DB Lock: PLANNER (PID: ${bg.lock_pid})`;
        } else if (bg.lock_status === 'executor_active') {
          dbLockBadge.className = 'badge badge-sm badge-purple';
          dbLockBadge.textContent = `🔐 DB Lock: EXECUTOR (PID: ${bg.lock_pid})`;
        } else if (bg.lock_status === 'refreshing') {
          dbLockBadge.className = 'badge badge-sm badge-purple pulse';
          dbLockBadge.textContent = `🔄 DB Lock: REFRESHING (PID: ${bg.lock_pid})`;
        } else {
          dbLockBadge.className = 'badge badge-sm badge-blue';
          dbLockBadge.textContent = `🔐 DB Lock: ${bg.lock_status}`;
        }
      }

      if (bgSyncPill) {
        if (bg.sync_state === 'REFRESHING') {
          bgSyncPill.className = 'badge badge-xs badge-purple pulse';
          bgSyncPill.textContent = '🔄 Syncing Metadata...';
        } else if (bg.sync_state === 'UP_TO_DATE') {
          bgSyncPill.className = 'badge badge-xs badge-green';
          bgSyncPill.textContent = '✅ Replica Up to Date';
        } else if (bg.sync_state === 'SYNC_PENDING') {
          bgSyncPill.className = 'badge badge-xs badge-amber';
          bgSyncPill.textContent = '⚠️ Sync Pending';
        } else {
          bgSyncPill.className = 'badge badge-xs badge-outline';
          bgSyncPill.textContent = '⚠️ Source Drive Offline';
        }
      }

      // Mirror sync status into Planner bar & auto-refresh planner when background Apple Photos sync completes
      const plannerSyncPill = document.getElementById('planner-bg-sync-pill');
      if (plannerSyncPill) {
        if (bg.sync_state === 'REFRESHING') {
          plannerSyncPill.style.display = 'inline-flex';
          plannerSyncPill.className = 'badge badge-xs badge-purple pulse';
          plannerSyncPill.textContent = '🔄 Syncing Photos changes…';
        } else if (bg.sync_state === 'SYNC_PENDING') {
          plannerSyncPill.style.display = 'inline-flex';
          plannerSyncPill.className = 'badge badge-xs badge-amber';
          plannerSyncPill.textContent = '⏳ Photos DB changed — sync pending';
        } else {
          plannerSyncPill.style.display = 'none';
        }
      }

      const currentRefreshUtc = bg.latest_refresh_utc || null;
      const syncJustCompleted =
        (lastObservedBgRefreshUtc !== null &&
          currentRefreshUtc !== null &&
          currentRefreshUtc !== lastObservedBgRefreshUtc) ||
        (lastObservedBgSyncState === 'REFRESHING' && bg.sync_state !== 'REFRESHING');

      lastObservedBgRefreshUtc = currentRefreshUtc;
      lastObservedBgSyncState = bg.sync_state || null;

      updateClustersBgSyncStatus({
        isRunning: bg.is_running,
        syncState: bg.sync_state,
        latestRefreshUtc: bg.latest_refresh_utc,
        syncJustCompleted
      });

      if (syncJustCompleted) {
        fetchPlannerOverview(true);
        if (onSyncJustCompletedCallback) onSyncJustCompletedCallback();
      }

      const procEl = document.getElementById('bg-metric-process');
      const procSubEl = document.getElementById('bg-metric-process-sub');
      if (procEl) {
        procEl.textContent = bg.is_running ? `🟢 Active (PID: ${bg.pid})` : '⚪ Stopped (Idle)';
      }
      if (procSubEl) {
        procSubEl.textContent = bg.is_running
          ? 'Polling every 60s · Auto-sync enabled'
          : 'Auto-starts with Planner or via Start button';
      }

      const lockEl = document.getElementById('bg-metric-lock');
      const lockSubEl = document.getElementById('bg-metric-lock-sub');
      if (lockEl) {
        if (bg.lock_status === 'available' || !bg.lock_status) {
          lockEl.textContent = '🔓 Available';
        } else if (bg.lock_pid && !bg.lock_pid_alive) {
          lockEl.textContent = `⚠️ Stale (${bg.lock_status} · PID ${bg.lock_pid})`;
        } else {
          lockEl.textContent = `🔐 ${bg.lock_status} (PID: ${bg.lock_pid || '—'})`;
        }
      }
      if (lockSubEl) {
        lockSubEl.textContent = bg.lock_started_utc ? `Acquired: ${bg.lock_started_utc}` : 'No active lock contention';
      }

      const lastSyncEl = document.getElementById('bg-metric-last-sync');
      const lastSumEl = document.getElementById('bg-metric-last-summary');
      if (lastSyncEl) {
        lastSyncEl.textContent =
          bg.latest_refresh_utc && bg.latest_refresh_utc !== '—'
            ? bg.latest_refresh_utc.endsWith('UTC')
              ? bg.latest_refresh_utc
              : `${bg.latest_refresh_utc} UTC`
            : '—';
      }
      if (lastSumEl) {
        lastSumEl.textContent = bg.last_summary || '—';
        lastSumEl.title = bg.last_summary || '';
      }

      const srcModEl = document.getElementById('bg-metric-source-mod');
      const syncReasonEl = document.getElementById('bg-metric-sync-reason');
      if (srcModEl) {
        srcModEl.textContent =
          bg.source_online && bg.source_mod_utc !== '—' ? `${bg.source_mod_utc} UTC` : 'Offline';
      }
      if (syncReasonEl) {
        syncReasonEl.textContent = bg.sync_reason || '—';
        syncReasonEl.title = bg.sync_reason || '';
      }

      const bgLatestLogEl = document.getElementById('bg-service-latest-log');
      if (bgLatestLogEl) {
        const logTail: string[] = Array.isArray(bg.log_tail) ? bg.log_tail : [];
        bgLatestLogEl.textContent = bg.latest_event || 'No recent events in logs/bg_copy_db_service.log';
        bgLatestLogEl.title = logTail.length ? logTail.join('\n') : (bg.latest_event || '');
      }

      const clearLockBtn = document.getElementById('btn-clear-bg-db-lock') as HTMLButtonElement | null;
      if (clearLockBtn) {
        const hasLock = Boolean(bg.lock_status && bg.lock_status !== 'available');
        clearLockBtn.style.display = hasLock ? 'inline-flex' : 'none';
        clearLockBtn.textContent = bg.lock_pid && !bg.lock_pid_alive ? '🔓 Clear Stale Lock' : '🔓 Clear Lock';
      }

      const locksPanelEl = document.getElementById('bg-service-locks-panel');
      if (locksPanelEl) {
        const children: any[] = Array.isArray(bg.child_processes) ? bg.child_processes : [];
        const dbOpen: any[] = Array.isArray(bg.db_open_processes) ? bg.db_open_processes : [];
        const externalDbOpen = dbOpen.filter(p => !p.is_self_api);
        const hasLock = Boolean(bg.lock_status && bg.lock_status !== 'available');
        const showPanel = hasLock || Boolean(bg.backup_lock_active) || children.length > 0 || externalDbOpen.length > 0;

        if (!showPanel) {
          locksPanelEl.style.display = 'none';
          locksPanelEl.innerHTML = '';
        } else {
          locksPanelEl.style.display = 'flex';
          const parts: string[] = [];

          if (hasLock || bg.backup_lock_active) {
            const lockAliveTxt = bg.lock_pid
              ? bg.lock_pid_alive
                ? `<span class="badge badge-xs badge-green font-mono">PID ${bg.lock_pid} ALIVE</span>`
                : `<span class="badge badge-xs badge-red font-mono">PID ${bg.lock_pid} DEAD / STALE</span>`
              : '';
            const opTxt = bg.lock_operation ? ` · Op: <code>${escapeHtml(String(bg.lock_operation))}</code>` : '';
            const bkupTxt = bg.backup_lock_active
              ? ' <span class="badge badge-xs badge-amber font-mono">🔒 db/backup.lock ACTIVE</span>'
              : '';
            parts.push(
              `<div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
                <span class="font-mono" style="color: #fde68a; font-weight: 600;">🔐 Shared Lock:</span>
                <code class="font-mono">${escapeHtml(String(bg.lock_status || 'available'))}</code>
                ${lockAliveTxt}
                ${opTxt}
                ${bkupTxt}
              </div>`
            );
          }

          if (children.length > 0) {
            const rowsHtml = children
              .map(
                c => `<div class="font-mono" style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; padding-left: 0.5rem;">
                  <span class="badge badge-xs badge-purple">PID ${c.pid}</span>
                  <span class="badge badge-xs badge-outline">${escapeHtml(String(c.stat || ''))} · CPU ${escapeHtml(String(c.cpu_pct || '0'))}% · ⏱️ ${escapeHtml(String(c.elapsed || ''))}</span>
                  <code style="color: #e2e8f0;">${escapeHtml(String(c.command || ''))}</code>
                </div>`
              )
              .join('');
            parts.push(
              `<div style="display: flex; flex-direction: column; gap: 0.25rem;">
                <span class="font-mono" style="color: #c4b5fd; font-weight: 600;">⚙️ Active BG Child Process(es) (${children.length}):</span>
                ${rowsHtml}
              </div>`
            );
          }

          if (externalDbOpen.length > 0) {
            const dbRowsHtml = externalDbOpen
              .map(
                p => `<div class="font-mono" style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; padding-left: 0.5rem;">
                  <span class="badge badge-xs ${p.is_lock_holder ? 'badge-amber' : 'badge-blue'}">PID ${p.pid}${p.is_lock_holder ? ' (Lock Holder)' : ''}</span>
                  <span class="badge badge-xs badge-outline">${escapeHtml(String(p.stat || ''))} · CPU ${escapeHtml(String(p.cpu_pct || '0'))}% · ⏱️ ${escapeHtml(String(p.elapsed || ''))}</span>
                  <code style="color: #cbd5e1;">${escapeHtml(String(p.command || ''))}</code>
                </div>`
              )
              .join('');
            parts.push(
              `<div style="display: flex; flex-direction: column; gap: 0.25rem;">
                <span class="font-mono" style="color: #7dd3fc; font-weight: 600;">🗄️ Processes Holding media_organizer.db Open (${externalDbOpen.length}):</span>
                ${dbRowsHtml}
              </div>`
            );
          }

          locksPanelEl.innerHTML = parts.join('');
        }
      }
    }

    const backupBadge = document.getElementById('monitor-backup-badge');
    const backupSafetyTag = document.getElementById('monitor-backup-safety-tag');
    if (data.backup_safety) {
      if (data.backup_safety.is_locked) {
        if (backupBadge) {
          backupBadge.className = 'badge badge-sm badge-amber pulse';
          backupBadge.textContent = '🔒 Backup: ACTIVE IN PROGRESS';
        }
        if (backupSafetyTag) {
          backupSafetyTag.className = 'badge badge-sm badge-amber pulse';
          backupSafetyTag.textContent = 'Backup In Progress';
        }
      } else {
        if (backupBadge) {
          backupBadge.className = 'badge badge-sm badge-blue';
          backupBadge.textContent = '🛡️ Backup Lock: CLEAR';
        }
        if (backupSafetyTag) {
          backupSafetyTag.className = 'badge badge-sm badge-green';
          backupSafetyTag.textContent = 'Safe (No Collision)';
        }
      }
    }

    const updatedEl = document.getElementById('monitor-last-updated');
    if (updatedEl && data.timestamp) {
      const parts = data.timestamp.split(' ');
      updatedEl.textContent = `Updated: ${parts[1] || data.timestamp}`;
    }

    const currentStepEl = document.getElementById('monitor-current-step');
    if (currentStepEl) {
      currentStepEl.textContent = data.activity?.current_step || '—';
    }

    const uploadPctEl = document.getElementById('monitor-upload-pct');
    const uploadBarEl = document.getElementById('monitor-upload-bar');
    const uploadSubtextEl = document.getElementById('monitor-upload-subtext');

    if (data.activity?.upload_details) {
      const u = data.activity.upload_details;
      if (uploadPctEl) uploadPctEl.textContent = `${u.pct}%`;
      if (uploadBarEl) uploadBarEl.style.width = `${u.pct}%`;
      if (uploadSubtextEl) {
        uploadSubtextEl.textContent = `Asset ${u.current}/${u.total}: ${u.filename} (${u.size}) · ETA: ${u.eta} (${u.speed})`;
      }
    } else if (data.activity?.upload_progress) {
      if (uploadPctEl) uploadPctEl.textContent = 'Syncing';
      if (uploadBarEl) uploadBarEl.style.width = '100%';
      if (uploadSubtextEl) uploadSubtextEl.textContent = data.activity.upload_progress;
    } else {
      if (uploadPctEl) uploadPctEl.textContent = 'Idle';
      if (uploadBarEl) uploadBarEl.style.width = '0%';
      if (uploadSubtextEl) {
        uploadSubtextEl.textContent =
          'No active upload stream detected · Executor is waiting or processing metadata';
      }
    }

    const queueListEl = document.getElementById('monitor-queue-list');
    const queueBadgeEl = document.getElementById('monitor-queue-badge');
    const btnDequeuePending = document.getElementById('btn-dequeue-pending') as HTMLButtonElement | null;
    const queueRows = Array.isArray(data.queue) ? data.queue : [];
    const pendingRows = queueRows.filter((b: any) => !b.is_in_progress);
    if (queueBadgeEl) {
      queueBadgeEl.textContent = `${data.queue_count || 0} batches`;
    }
    if (btnDequeuePending) {
      if (pendingRows.length > 0) {
        const hasInProgress = queueRows.some((b: any) => b.is_in_progress);
        btnDequeuePending.style.display = 'inline-flex';
        btnDequeuePending.dataset.pendingCount = String(pendingRows.length);
        btnDequeuePending.dataset.clearAll = String(!hasInProgress);
        btnDequeuePending.textContent = hasInProgress
          ? `✕ Dequeue Pending (${pendingRows.length})`
          : `✕ Clear Queue (${pendingRows.length})`;
      } else {
        btnDequeuePending.style.display = 'none';
      }
    }

    if (queueListEl) {
      if (!queueRows.length) {
        queueListEl.innerHTML =
          '<div class="text-muted" style="font-size: 0.8rem; padding: 0.5rem 0;">(Queue is currently empty)</div>';
      } else {
        queueListEl.innerHTML = queueRows
          .map((b: any) => {
            const markerBadge = b.is_in_progress
              ? '<span class="badge badge-xs badge-green pulse">▶ IN PROGRESS</span>'
              : '<span class="badge badge-xs badge-outline">⏳ QUEUED</span>';

            let statusBadgeClass = 'badge-purple';
            if (b.status_code === '400') statusBadgeClass = 'badge-green';
            else if (b.status_code && b.status_code.includes('E')) statusBadgeClass = 'badge-red';
            else if (b.status_code === '000') statusBadgeClass = 'badge-outline';

            const updatedHtml = b.updated_at_utc
              ? `<span class="font-mono text-muted" style="font-size: 0.72rem;">Updated: ${escapeHtml(b.updated_at_utc.split(' ')[1] || b.updated_at_utc)}</span>`
              : '';
            const dequeueTitle = b.is_in_progress
              ? `Mark in-progress batch ${b.month} inactive in planned_execution (executor step continues until stopped)`
              : `Remove ${b.month} from active execution queue`;

            return `
            <div class="queue-item ${b.is_in_progress ? 'in-progress' : ''}">
              <div class="queue-main">
                ${markerBadge}
                <div class="queue-details">
                  <div style="display: flex; align-items: center; gap: 0.4rem;">
                    <strong>${escapeHtml(b.month)}</strong>
                    <span class="badge badge-xs ${statusBadgeClass}">${escapeHtml(b.status_code)} (${escapeHtml(b.status_label || 'Status')})</span>
                  </div>
                  <span class="font-mono text-muted" style="font-size: 0.7rem;">Q-ID: #${b.id} · Scheduled: ${escapeHtml(b.set_at_utc || '-')}</span>
                </div>
              </div>
              <div style="display: flex; align-items: center; gap: 0.5rem; flex-shrink: 0;">
                ${updatedHtml}
                <button type="button" class="btn btn-xs btn-outline btn-dequeue-batch"
                  data-month="${escapeHtml(b.month)}" data-in-progress="${b.is_in_progress ? 'true' : 'false'}"
                  style="border-color: rgba(239, 68, 68, 0.35); color: #fca5a5;"
                  title="${escapeHtml(dequeueTitle)}">
                  ✕ Dequeue
                </button>
              </div>
            </div>
          `;
          })
          .join('');

        queueListEl.querySelectorAll<HTMLButtonElement>('.btn-dequeue-batch').forEach(btn => {
          btn.addEventListener('click', async () => {
            const month = btn.dataset.month || '';
            const inProg = btn.dataset.inProgress === 'true';
            if (!month) return;
            if (
              inProg &&
              !window.confirm(
                `Batch ${month} is currently IN PROGRESS on the executor.\nDequeueing removes it from planned_execution so it will NOT stay queued after stopping/restarting (use Stop or Stop After Step to halt execution).\n\nDequeue ${month}?`
              )
            ) {
              return;
            }
            btn.disabled = true;
            btn.textContent = 'Removing…';
            const feedbackEl = document.getElementById('executor-control-feedback');
            try {
              const res = await fetch('/api/media/planner/batch-action', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ month, action: 'remove_queue' })
              });
              const result = await res.json();
              if (feedbackEl) {
                feedbackEl.style.display = 'block';
                feedbackEl.textContent = result.ok
                  ? `✅ ${result.message || `Removed ${month} from execution queue`}`
                  : `❌ ${result.error || 'Failed to dequeue batch'}`;
              }
              await Promise.all([fetchExecutorMonitor(), fetchPlannerOverview(true, 'b')]);
            } catch (err) {
              if (feedbackEl) {
                feedbackEl.style.display = 'block';
                feedbackEl.textContent = `❌ Dequeue error: ${err instanceof Error ? err.message : String(err)}`;
              }
              btn.disabled = false;
              btn.textContent = '✕ Dequeue';
            }
          });
        });
      }
    }

    const logBoxEl = document.getElementById('monitor-log-box');
    if (logBoxEl && data.activity?.log_tail) {
      if (data.activity.log_tail.length === 0) {
        logBoxEl.textContent = '(No recent log activity in logs/media_organizer.log)';
      } else {
        logBoxEl.textContent = data.activity.log_tail.join('\n');
        logBoxEl.scrollTop = logBoxEl.scrollHeight;
      }
    }

    if (data.throughput) {
      renderThroughputTimeline(data.throughput, data.executor?.is_running);
    }
  } catch (err) {
    console.error('Executor monitor error:', err);
  }
}

function computeTpYMapper(points: any[], mode: string, padT: number, plotH: number) {
  const vals = points.flatMap(p => [p.instant_mbps || 0, p.rolling_mbps || 0]).filter(v => v > 0);
  const rawMax = vals.length ? Math.max(...vals) : 1.5;

  if (mode === 'log') {
    const minLogVal = 0.05;
    const maxLogVal = Math.max(5.0, Math.ceil(rawMax * 1.25));
    const logMin = Math.log10(minLogVal);
    const logMax = Math.log10(maxLogVal);
    const getY = (val: number) => {
      const clamped = Math.max(minLogVal, Math.min(maxLogVal, val || minLogVal));
      const ratio = (Math.log10(clamped) - logMin) / (logMax - logMin);
      return padT + plotH - ratio * plotH;
    };
    const ticks = [0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0].filter(
      t => t >= minLogVal && t <= maxLogVal
    );
    return { getY, maxY: maxLogVal, ticks, isLog: true };
  }

  let maxY = 2.0;
  if (mode === '2') {
    maxY = 2.0;
  } else if (mode === '5') {
    maxY = 5.0;
  } else if (mode === 'p95' && vals.length >= 4) {
    const sorted = [...vals].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    maxY = Math.max(1.0, Math.ceil(p95 * 1.25 * 10) / 10);
  } else {
    maxY = Math.max(1.5, Math.ceil(rawMax * 1.15 * 10) / 10);
  }

  const getY = (val: number) => padT + plotH - (Math.min(maxY, Math.max(0, val || 0)) / maxY) * plotH;
  const ticks = [0, 0.33, 0.66, 1.0].map(s => Number((maxY * s).toFixed(1)));
  return { getY, maxY, ticks, isLog: false };
}

function updateTpControlButtons(): void {
  const total = allThroughputPoints.length;
  document.querySelectorAll<HTMLElement>('[data-tp-win]').forEach(btn => {
    const v = Number(btn.getAttribute('data-tp-win'));
    btn.classList.toggle('active', v === tpState.windowSize);
  });
  document.querySelectorAll<HTMLElement>('[data-tp-yscale]').forEach(btn => {
    const m = btn.getAttribute('data-tp-yscale');
    btn.classList.toggle('active', m === tpState.yScaleMode);
  });
  const resetBtn = document.getElementById('tp-reset-zoom');
  if (resetBtn) {
    const isCustom =
      tpState.panOffset > 0 ||
      ![0, 25, 50, 100, 250].includes(tpState.windowSize) ||
      tpState.yScaleMode !== 'auto';
    resetBtn.style.display = isCustom ? 'inline-block' : 'none';
  }
  const rangeLabel = document.getElementById('tp-range-label');
  if (rangeLabel && total > 0) {
    const winCount = tpState.windowSize === 0 ? total : Math.min(total, tpState.windowSize);
    const endIdx = Math.max(winCount, total - tpState.panOffset);
    const startIdx = Math.max(0, endIdx - winCount);
    if (tpState.panOffset > 0 || winCount < total) {
      rangeLabel.textContent = `Showing ${startIdx + 1}–${endIdx} of ${total} (${winCount} pts)`;
    } else {
      rangeLabel.textContent = `Showing all ${total} pts · Scroll to zoom`;
    }
  }
}

export function renderThroughputTimeline(throughput?: any, isRunning?: boolean): void {
  if (throughput) {
    lastThroughputPayload = throughput;
    lastExecutorRunning = Boolean(isRunning);
  } else if (lastThroughputPayload) {
    throughput = lastThroughputPayload;
    isRunning = lastExecutorRunning;
  } else {
    return;
  }

  const summary = throughput.summary || {};
  allThroughputPoints = throughput.points || [];
  const total = allThroughputPoints.length;

  const winCount = tpState.windowSize === 0 ? total : Math.min(total, Math.max(8, tpState.windowSize));
  const maxPan = Math.max(0, total - winCount);
  tpState.panOffset = Math.max(0, Math.min(maxPan, tpState.panOffset));
  const endIdx = total - tpState.panOffset;
  const startIdx = Math.max(0, endIdx - winCount);
  const points = allThroughputPoints.slice(startIdx, endIdx);
  visibleThroughputPoints = points;

  updateTpControlButtons();

  const rollingEl = document.getElementById('tp-rolling-mbps');
  const latestEl = document.getElementById('tp-latest-mbps');
  const peakEl = document.getElementById('tp-peak-mbps');
  const avgEl = document.getElementById('tp-avg-mbps');
  const volEl = document.getElementById('tp-window-vol');
  const step400Badge = document.getElementById('step-400-badge');

  const winPeak = points.length
    ? Math.max(...points.map(p => p.instant_mbps || 0))
    : summary.peak_mbps || 0;
  const winMb = points.reduce((acc, p) => acc + (p.size_mb || 0), 0);
  const winDur = points.reduce((acc, p) => acc + (p.duration_s || 0), 0);
  const winAvg = winDur > 0 ? winMb / winDur : summary.avg_mbps || 0;
  const winVideos = points.filter(p => p.is_video).length;
  const winPhotos = points.length - winVideos;

  if (rollingEl) {
    rollingEl.textContent = summary.current_rolling_mbps
      ? `${summary.current_rolling_mbps.toFixed(2)} MB/s`
      : '—';
  }
  if (latestEl) {
    latestEl.textContent = summary.latest_instant_mbps
      ? `${summary.latest_instant_mbps.toFixed(2)} MB/s`
      : '—';
  }
  if (peakEl) peakEl.textContent = winPeak ? `${winPeak.toFixed(2)} MB/s` : '—';
  if (avgEl) avgEl.textContent = winAvg ? `${winAvg.toFixed(2)} MB/s` : '—';
  if (volEl) {
    volEl.textContent = points.length
      ? `${winMb.toFixed(1)} MB (${points.length} files · ${winPhotos}P/${winVideos}V)`
      : '0 MB';
  }

  if (step400Badge) {
    if (isRunning && summary.current_rolling_mbps > 0) {
      step400Badge.className = 'badge badge-sm badge-green pulse font-mono';
      step400Badge.textContent = `⚡ ${summary.current_rolling_mbps.toFixed(2)} MB/s`;
    } else if (summary.avg_mbps > 0) {
      step400Badge.className = 'badge badge-sm badge-purple font-mono';
      step400Badge.textContent = `Avg ${summary.avg_mbps.toFixed(2)} MB/s`;
    } else {
      step400Badge.className = 'badge badge-sm badge-outline';
      step400Badge.textContent = 'Step';
    }
  }

  const svg = document.getElementById('throughput-svg');
  const emptyMsg = document.getElementById('throughput-empty-msg');
  const wrap = document.getElementById('throughput-chart-wrap');
  if (!svg || !emptyMsg || !wrap) return;

  if (points.length === 0) {
    svg.style.display = 'none';
    emptyMsg.style.display = 'flex';
    emptyMsg.textContent = 'No completed upload_to_google_photos events found in recent log window';
    return;
  }

  emptyMsg.style.display = 'none';
  svg.style.display = 'block';

  const W = Math.max(420, wrap.clientWidth || 860);
  const H = Math.max(145, wrap.clientHeight || 185);
  tpState.chartW = W;
  tpState.chartH = H;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const padL = 52;
  const padR = 16;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const { getY, ticks } = computeTpYMapper(points, tpState.yScaleMode, padT, plotH);

  const n = points.length;
  const getX = (i: number) => padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);

  const gridHtml = ticks
    .map(tickVal => {
      const y = getY(tickVal).toFixed(1);
      const label = tickVal < 0.1 && tickVal > 0 ? tickVal.toFixed(2) : tickVal.toFixed(1);
      return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.06)" stroke-width="1" />
      <text x="${padL - 6}" y="${Number(y) + 3.5}" fill="#64748b" font-size="9.5" font-family="monospace" text-anchor="end">${label}</text>
    `;
    })
    .join('');

  const labelIndices =
    n <= 5
      ? points.map((_, idx) => idx)
      : [0, Math.floor((n - 1) * 0.25), Math.floor((n - 1) * 0.5), Math.floor((n - 1) * 0.75), n - 1];
  const xLabelsHtml = [...new Set(labelIndices)]
    .map(idx => {
      const x = getX(idx).toFixed(1);
      const t = points[idx].time;
      const anchor = idx === 0 ? 'start' : idx === n - 1 ? 'end' : 'middle';
      return `<text x="${x}" y="${H - 6}" fill="#64748b" font-size="9.5" font-family="monospace" text-anchor="${anchor}">${t}</text>`;
    })
    .join('');

  const instCoords = points.map((p, i) => `${getX(i).toFixed(1)},${getY(p.instant_mbps).toFixed(1)}`);
  const rollCoords = points.map((p, i) => `${getX(i).toFixed(1)},${getY(p.rolling_mbps).toFixed(1)}`);

  const baseY = (padT + plotH).toFixed(1);
  const areaPoints = `${getX(0).toFixed(1)},${baseY} ${instCoords.join(' ')} ${getX(n - 1).toFixed(1)},${baseY}`;

  const dotRadiusPhoto = n > 180 ? '1.6' : n < 40 ? '3.0' : '2.2';
  const dotRadiusVideo = n > 180 ? '2.4' : n < 40 ? '4.0' : '3.1';
  const dotsHtml = points
    .map((p, i) => {
      const cx = getX(i).toFixed(1);
      const cy = getY(p.instant_mbps).toFixed(1);
      const color = p.is_video ? '#c084fc' : '#38bdf8';
      const r = p.is_video ? dotRadiusVideo : dotRadiusPhoto;
      return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" />`;
    })
    .join('');

  svg.innerHTML = `
    <defs>
      <linearGradient id="tp-area-grad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.32" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.0" />
      </linearGradient>
    </defs>
    ${gridHtml}
    ${xLabelsHtml}
    <polygon points="${areaPoints}" fill="url(#tp-area-grad)" />
    <polyline points="${instCoords.join(' ')}" fill="none" stroke="#38bdf8" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" />
    <polyline points="${rollCoords.join(' ')}" fill="none" stroke="#fbbf24" stroke-width="2" stroke-dasharray="5,3" stroke-linejoin="round" />
    ${dotsHtml}
    <line id="tp-hover-line" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="rgba(255,255,255,0.35)" stroke-width="1" stroke-dasharray="2,2" style="display:none;" />
    <circle id="tp-hover-dot" cx="0" cy="0" r="5" fill="none" stroke="#fff" stroke-width="1.8" style="display:none;" />
  `;

  if (!throughputInteractionsAttached) {
    throughputInteractionsAttached = true;
    const tooltip = document.getElementById('throughput-tooltip');

    document.querySelectorAll<HTMLElement>('[data-tp-win]').forEach(btn => {
      btn.addEventListener('click', () => {
        tpState.windowSize = Number(btn.getAttribute('data-tp-win'));
        tpState.panOffset = 0;
        renderThroughputTimeline();
      });
    });

    document.querySelectorAll<HTMLElement>('[data-tp-yscale]').forEach(btn => {
      btn.addEventListener('click', () => {
        tpState.yScaleMode = btn.getAttribute('data-tp-yscale') || 'auto';
        renderThroughputTimeline();
      });
    });

    document.querySelectorAll<HTMLElement>('[data-tp-height]').forEach(btn => {
      btn.addEventListener('click', () => {
        const h = Number(btn.getAttribute('data-tp-height'));
        document.querySelectorAll('[data-tp-height]').forEach(b => b.classList.toggle('active', b === btn));
        wrap.style.height = `${h}px`;
        renderThroughputTimeline();
      });
    });

    const resetBtn = document.getElementById('tp-reset-zoom');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        tpState.windowSize = 100;
        tpState.panOffset = 0;
        tpState.yScaleMode = 'auto';
        renderThroughputTimeline();
      });
    }

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        const nw = wrap.clientWidth;
        const nh = wrap.clientHeight;
        if (nw > 0 && nh > 0 && (Math.abs(nw - tpState.chartW) > 2 || Math.abs(nh - tpState.chartH) > 2)) {
          renderThroughputTimeline();
        }
      });
      ro.observe(wrap);
    }

    wrap.addEventListener(
      'wheel',
      (e: WheelEvent) => {
        if (allThroughputPoints.length <= 10) return;
        e.preventDefault();
        const totalPts = allThroughputPoints.length;
        const curWin = tpState.windowSize === 0 ? totalPts : Math.min(totalPts, tpState.windowSize);
        const zoomFactor = e.deltaY < 0 ? 0.8 : 1.25;
        const nextWin = Math.max(10, Math.min(totalPts, Math.round(curWin * zoomFactor)));
        if (nextWin === curWin) return;

        const rect = wrap.getBoundingClientRect();
        const cursorRatio = Math.max(
          0,
          Math.min(1, (e.clientX - rect.left - 52) / Math.max(1, rect.width - 68))
        );
        const oldEnd = totalPts - tpState.panOffset;
        const oldStart = Math.max(0, oldEnd - curWin);
        const anchorIdx = oldStart + cursorRatio * curWin;
        const newStart = Math.round(anchorIdx - cursorRatio * nextWin);
        const newEnd = Math.min(totalPts, Math.max(nextWin, newStart + nextWin));

        tpState.windowSize = nextWin === totalPts ? 0 : nextWin;
        tpState.panOffset = Math.max(0, totalPts - newEnd);
        renderThroughputTimeline();
      },
      { passive: false }
    );

    wrap.addEventListener('mousedown', (e: MouseEvent) => {
      const rect = wrap.getBoundingClientRect();
      if (rect.bottom - e.clientY < 16 && rect.right - e.clientX < 24) return;
      tpState.isPanning = true;
      tpState.panStartX = e.clientX;
      tpState.panStartOffset = tpState.panOffset;
      wrap.classList.add('is-panning');
    });

    window.addEventListener('mouseup', () => {
      if (tpState.isPanning) {
        tpState.isPanning = false;
        wrap.classList.remove('is-panning');
      }
    });

    wrap.addEventListener('mousemove', (e: MouseEvent) => {
      const rect = wrap.getBoundingClientRect();
      const curW = tpState.chartW;
      const curH = tpState.chartH;
      const curPlotW = curW - 52 - 16;
      const curPlotH = curH - 14 - 24;

      if (tpState.isPanning && allThroughputPoints.length > 1) {
        const totalPts = allThroughputPoints.length;
        const curWin = tpState.windowSize === 0 ? totalPts : Math.min(totalPts, tpState.windowSize);
        if (curWin < totalPts) {
          const dx = e.clientX - tpState.panStartX;
          const ptsDelta = Math.round((dx / Math.max(1, rect.width - 68)) * curWin);
          tpState.panOffset = Math.max(0, Math.min(totalPts - curWin, tpState.panStartOffset + ptsDelta));
          renderThroughputTimeline();
        }
        return;
      }

      if (!visibleThroughputPoints.length) return;
      const relX = ((e.clientX - rect.left) / rect.width) * curW;
      const clampedX = Math.max(52, Math.min(curW - 16, relX));
      const count = visibleThroughputPoints.length;
      const idx = count === 1 ? 0 : Math.round(((clampedX - 52) / curPlotW) * (count - 1));
      const pt = visibleThroughputPoints[Math.max(0, Math.min(count - 1, idx))];
      if (!pt) return;

      const { getY: curGetY } = computeTpYMapper(visibleThroughputPoints, tpState.yScaleMode, 14, curPlotH);
      const px = 52 + (count === 1 ? curPlotW / 2 : (idx / (count - 1)) * curPlotW);
      const py = curGetY(pt.instant_mbps);

      const hLine = document.getElementById('tp-hover-line');
      const hDot = document.getElementById('tp-hover-dot');
      if (hLine) {
        hLine.setAttribute('x1', px.toFixed(1));
        hLine.setAttribute('x2', px.toFixed(1));
        hLine.style.display = 'block';
      }
      if (hDot) {
        hDot.setAttribute('cx', px.toFixed(1));
        hDot.setAttribute('cy', py.toFixed(1));
        hDot.style.display = 'block';
      }
      if (tooltip) {
        const typeBadge = pt.is_video
          ? '<span class="badge badge-xs badge-purple">VIDEO</span>'
          : '<span class="badge badge-xs badge-blue">PHOTO</span>';
        tooltip.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-bottom:0.2rem;">
            <strong class="font-mono">[${pt.asset_ref}] ${pt.filename}</strong>
            ${typeBadge}
          </div>
          <div style="color:#94a3b8;font-family:var(--font-mono);font-size:0.68rem;margin-bottom:0.25rem;">
            Batch ${pt.batch} · ${pt.time} · ${pt.size_mb} MB in ${pt.duration_s}s
          </div>
          <div style="display:flex;justify-content:space-between;gap:0.75rem;">
            <span>Instant: <strong style="color:#38bdf8" class="font-mono">${pt.instant_mbps.toFixed(2)} MB/s</strong></span>
            <span>Rolling: <strong style="color:#fbbf24" class="font-mono">${pt.rolling_mbps.toFixed(2)} MB/s</strong></span>
          </div>
        `;
        tooltip.style.display = 'block';
        const tipW = tooltip.offsetWidth || 220;
        let leftPx = e.clientX - rect.left + 12;
        if (leftPx + tipW > rect.width - 8) {
          leftPx = Math.max(8, e.clientX - rect.left - tipW - 12);
        }
        tooltip.style.left = `${leftPx}px`;
        tooltip.style.top = '10px';
      }
    });

    wrap.addEventListener('mouseleave', () => {
      const hLine = document.getElementById('tp-hover-line');
      const hDot = document.getElementById('tp-hover-dot');
      if (hLine) hLine.style.display = 'none';
      if (hDot) hDot.style.display = 'none';
      if (tooltip) tooltip.style.display = 'none';
    });
  }
}
