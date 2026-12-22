import { applyV5TimelineSnapshot } from './timelineChart.ts';

export interface TimelineSyncDeps {
  isMediaTabActive: () => boolean;
  onFullRefresh: () => Promise<void>;
}

let syncDeps: TimelineSyncDeps = {
  isMediaTabActive: () => false,
  onFullRefresh: async () => {},
};
let timelineSyncInitialized = false;
let timelinePollInterval: ReturnType<typeof setInterval> | null = null;
let timelinePollInFlight = false;
let v5SnapshotInFlight = false;
let lastTimelineBaseFp: string | null = null;
let lastTimelineV5Fp: string | null = null;
let timelinePulseTimer: ReturnType<typeof setTimeout> | null = null;

export function recordTimelineVersionBaseline(ver: any): void {
  if (!ver?.ok) return;
  lastTimelineBaseFp = String(ver.base_fingerprint || '');
  lastTimelineV5Fp = String(ver.v5_fingerprint || '');
}

export function flashTimelineSyncIndicator(reason: string): void {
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

export async function refreshTimelineV5Snapshot(reason = 'v5 updated'): Promise<void> {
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

export async function pollTimelineDbVersion(): Promise<void> {
  if (document.hidden || timelinePollInFlight || !syncDeps.isMediaTabActive()) return;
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
      await syncDeps.onFullRefresh();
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

export function startTimelineVersionPolling(): void {
  if (timelinePollInterval) return;
  timelinePollInterval = setInterval(() => {
    void pollTimelineDbVersion();
  }, 5000);
}

export function stopTimelineVersionPolling(): void {
  if (timelinePollInterval) {
    clearInterval(timelinePollInterval);
    timelinePollInterval = null;
  }
}

export function setupTimelineSync(deps: TimelineSyncDeps): void {
  syncDeps = deps;
  if (timelineSyncInitialized) return;
  timelineSyncInitialized = true;

  window.addEventListener('v5-stories-mutated', () => {
    void refreshTimelineV5Snapshot('v5 updated');
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && syncDeps.isMediaTabActive()) {
      void pollTimelineDbVersion();
    }
  });

  document.getElementById('media-timeline-refresh-btn')?.addEventListener('click', () => {
    void syncDeps.onFullRefresh().then(() => flashTimelineSyncIndicator('manual refresh'));
  });

  if (syncDeps.isMediaTabActive()) {
    startTimelineVersionPolling();
  }
}
