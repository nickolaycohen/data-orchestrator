import { escapeHtml } from '../utils/formatters.ts';
import {
  clearTimelineDetailCache,
  configureTimelineDetailDrawer,
  handleDayDragMouseUp,
  isTimelineDetailOpen,
  loadAndRenderTimelineDetail,
  resetTimelineDrawerSelection,
  setSelectedDayRange,
  setTimelineDetailOpen,
} from './timelineDetailDrawer.ts';
import {
  type TimelineBucket,
  type TimelineChartDeps,
  type TimelineOngoingV5Story,
  type TimelineRawRow,
  type TimelineV5EventSummary,
  tokenKind,
} from './timelineSwimlane.ts';
import {
  clearV5EventPreviewCache,
  closeStandaloneUmbrellaDrawer,
  getSelectedV5PreviewStoryId,
  openStandaloneUmbrellaDrawer,
  refreshActiveUmbrellaDrawer,
  resetV5EventPreviewSelection,
  selectV5EventForPreview,
} from './v5EventAssetsPreview.ts';
import {
  closeOngoingStoryDrawer,
  openOngoingStoryDrawer,
  refreshActiveOngoingStoryDrawer,
} from './v5OngoingStoryDrawer.ts';
import {
  cancelHideV5EventHoverCard,
  configureV5HoverPopover,
  getActiveV5HoverKey,
  getV5EventsForBucketLabel,
  hideV5EventHoverCard,
  scheduleHideV5EventHoverCard,
  setV5HoverCatalog,
  showV5EventHoverCard,
  showV5EventHoverCardForList,
} from './v5HoverPopover.ts';
import { openV5StoryEditorModal } from './v5StoryModal.ts';

export { type TimelineChartDeps, type TimelineOngoingV5Story, type TimelineRawRow, type TimelineV5EventSummary };

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let deps: TimelineChartDeps = {
  openMomentInGroupings: () => {},
  openMomentModal: () => {},
};

let mediaTimelineRaw: TimelineRawRow[] = [];
let mediaTimelineOngoing: TimelineOngoingV5Story[] = [];
let mediaTimelineV5Events: TimelineV5EventSummary[] = [];
let mediaTimelineBadDateCount = 0;
let selectedOngoingStoryId: number | null = null;
let selectedUmbrellaStoryId: number | null = null;
let pendingV5Snapshot: {
  v5Monthly: Record<string, { v5_events: number; v5_assets: number; v5_titles: string[] }>;
  ongoingStories: TimelineOngoingV5Story[];
  v5Events: TimelineV5EventSummary[];
} | null = null;
let mediaTimelineGranularity: 'month' | 'year' = 'month';
let zoomYear: string | null = null;
let selectedStart: string | null = null;
let selectedEnd: string | null = null;

// Active drag-to-brush state on main chart (handled via window mouseup listener)
let mainDragState: {
  startIdx: number;
  curIdx: number;
  buckets: TimelineBucket[];
  padL: number;
  colStep: number;
  topY: number;
  totBase: number;
} | null = null;

function getSelectedPeriodKey(): string | null {
  if (!selectedStart) return null;
  const end = selectedEnd || selectedStart;
  return selectedStart === end ? selectedStart : `${selectedStart}..${end}`;
}

function isBucketInSelection(label: string): boolean {
  if (!selectedStart) return false;
  const end = selectedEnd || selectedStart;
  const sPre = selectedStart.slice(0, label.length);
  const ePre = end.slice(0, label.length);
  return label >= sPre && label <= ePre;
}

function updateMainDragVisual(): void {
  if (!mainDragState) return;
  const lo = Math.min(mainDragState.startIdx, mainDragState.curIdx);
  const hi = Math.max(mainDragState.startIdx, mainDragState.curIdx);
  const overlay = document.getElementById('tl-drag-overlay');
  if (overlay) {
    const x = mainDragState.padL + lo * mainDragState.colStep;
    const w = Math.max(4, (hi - lo + 1) * mainDragState.colStep);
    overlay.setAttribute('x', String(x));
    overlay.setAttribute('width', String(w));
    overlay.setAttribute('opacity', '1');
  }
  const readoutEl = document.getElementById('media-timeline-hover-readout');
  if (readoutEl) {
    const slice = mainDragState.buckets.slice(lo, hi + 1);
    const lbl = lo === hi ? slice[0].label : `${slice[0].label}..${slice[slice.length - 1].label}`;
    const tot = slice.reduce((a, b) => a + b.total, 0);
    const enr = slice.reduce((a, b) => a + b.enriched, 0);
    const feat = slice.reduce((a, b) => a + b.featured, 0);
    const frSc = slice.reduce((a, b) => a + b.faceScanned, 0);
    const frWf = slice.reduce((a, b) => a + b.faceWithFaces, 0);
    const frNm = slice.reduce((a, b) => a + b.faceNamed, 0);
    const v5Set = new Set<string>();
    let v5Max = 0;
    slice.forEach(b => {
      if (b.v5Events > v5Max) v5Max = b.v5Events;
      b.v5Titles.forEach(t => v5Set.add(t));
    });
    const v5Cnt = Math.max(v5Set.size, v5Max);
    const enrPct = tot > 0 ? ((enr / tot) * 100).toFixed(1) : '0.0';
    const frPct = tot > 0 ? ((frSc / tot) * 100).toFixed(1) : '0.0';
    const v5Part = v5Cnt > 0 ? ` · 📖 v5: ${v5Cnt}` : '';
    const msg = `${lbl} · Tot: ${tot.toLocaleString()} · Enr: ${enr.toLocaleString()} (${enrPct}%) · FR: ${frSc.toLocaleString()} (${frPct}% · 👥 ${frWf.toLocaleString()} · ✓ ${frNm.toLocaleString()}) · Feat: ${feat.toLocaleString()}${v5Part}`;
    readoutEl.textContent = msg;
    readoutEl.title = `${msg} · Release to inspect`;
    readoutEl.style.color = '#38bdf8';
  }
}

function openUmbrellaStoryFromChart(ev: TimelineV5EventSummary): void {
  hideV5EventHoverCard();
  selectedOngoingStoryId = null;
  closeOngoingStoryDrawer();
  selectedUmbrellaStoryId = ev.story_id;
  selectedStart = null;
  selectedEnd = null;
  resetTimelineDrawerSelection();
  setTimelineDetailOpen(false);
  renderMediaTimelineChart();
  openStandaloneUmbrellaDrawer(ev, mediaTimelineV5Events, {
    onClose: () => {
      selectedUmbrellaStoryId = null;
      renderMediaTimelineChart();
    },
    onEditStory: (sid) => {
      void openV5StoryEditorModal({ storyId: sid }, () => {
        void deps.onRefreshTimeline?.();
      });
    },
    onJumpToChildEvent: (childSid, dMin, dMax) => {
      selectV5EventForPreview(childSid, true);
      if (dMin) {
        applyExactDateRange(dMin, dMax || dMin, false);
      }
      window.setTimeout(() => {
        document.getElementById('tl-v5-event-preview-host')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 160);
    },
    onMutated: () => {
      void deps.onRefreshTimeline?.();
    },
  });
}

function openOngoingStoryFromChart(st: TimelineOngoingV5Story): void {
  selectedUmbrellaStoryId = null;
  closeStandaloneUmbrellaDrawer();
  selectedOngoingStoryId = st.story_id;
  selectedStart = null;
  selectedEnd = null;
  resetTimelineDrawerSelection();
  setTimelineDetailOpen(false);
  renderMediaTimelineChart();
  void openOngoingStoryDrawer(st, {
    onClose: () => {
      selectedOngoingStoryId = null;
      renderMediaTimelineChart();
    },
    onJumpToPeriod: (period: string) => {
      selectPeriodAndZoom(period);
    },
    onMutated: () => {
      void deps.onRefreshTimeline?.();
    },
  });
}

function applyExactDateRange(d1: string, d2: string, keepParentDaily = false): void {
  const s = d1 <= d2 ? d1 : d2;
  const e = d1 <= d2 ? d2 : d1;
  hideV5EventHoverCard();
  selectedOngoingStoryId = null;
  closeOngoingStoryDrawer();
  selectedUmbrellaStoryId = null;
  closeStandaloneUmbrellaDrawer();
  selectedStart = s;
  selectedEnd = e;
  setSelectedDayRange(s, e, keepParentDaily);
  setTimelineDetailOpen(true);
  if (s.slice(0, 4) === e.slice(0, 4)) {
    zoomYear = s.slice(0, 4);
  } else if (zoomYear && (s.slice(0, 4) !== zoomYear || e.slice(0, 4) !== zoomYear)) {
    zoomYear = null;
  }
  renderMediaTimelineChart();
  const key = s === e ? s : `${s}..${e}`;
  void loadAndRenderTimelineDetail(key);
}

function selectRangeAndUpdate(startLabel: string, endLabel: string, keepZoom: boolean): void {
  if (!startLabel) return;
  const s = startLabel <= endLabel ? startLabel : endLabel;
  const e = startLabel <= endLabel ? endLabel : startLabel;
  hideV5EventHoverCard();
  selectedOngoingStoryId = null;
  closeOngoingStoryDrawer();
  selectedUmbrellaStoryId = null;
  closeStandaloneUmbrellaDrawer();
  selectedStart = s;
  selectedEnd = e;
  resetTimelineDrawerSelection();
  setTimelineDetailOpen(true);
  if (keepZoom && s.slice(0, 4) === e.slice(0, 4)) {
    zoomYear = s.slice(0, 4);
  } else if (!keepZoom) {
    zoomYear = null;
  }
  renderMediaTimelineChart();
  const key = s === e ? s : `${s}..${e}`;
  void loadAndRenderTimelineDetail(key);
}

function selectPeriodAndZoom(label: string): void {
  if (!label) return;
  hideV5EventHoverCard();
  selectedOngoingStoryId = null;
  closeOngoingStoryDrawer();
  selectedUmbrellaStoryId = null;
  closeStandaloneUmbrellaDrawer();
  selectedStart = label;
  selectedEnd = label;
  resetTimelineDrawerSelection();
  setTimelineDetailOpen(true);
  if (!zoomYear) {
    zoomYear = label.length === 4 ? label : label.slice(0, 4);
  }
  renderMediaTimelineChart();
  void loadAndRenderTimelineDetail(label);
}

export function setupTimelineChart(initDeps: TimelineChartDeps): void {
  deps = initDeps;
  configureV5HoverPopover({
    onSelectEventAssets: (sid, dMin, dMax, fallbackPeriod) => {
      const targetEv = mediaTimelineV5Events.find(x => x.story_id === sid);
      if (targetEv?.story_kind === 'umbrella') {
        openUmbrellaStoryFromChart(targetEv);
        window.setTimeout(() => {
          document.getElementById('media-stats-timeline-detail')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 120);
        return;
      }
      selectV5EventForPreview(sid, true);
      if (dMin) {
        applyExactDateRange(dMin, dMax, false);
      } else {
        selectPeriodAndZoom(fallbackPeriod);
      }
      window.setTimeout(() => {
        document.getElementById('tl-v5-event-preview-host')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 160);
    },
    onEditStory: (sid) => {
      void openV5StoryEditorModal({ storyId: sid }, () => {
        void deps.onRefreshTimeline?.();
      });
    },
    onZoomDates: (dMin, dMax) => {
      applyExactDateRange(dMin, dMax, false);
    },
    onOpenOngoingStory: (st) => {
      openOngoingStoryFromChart(st);
    },
    onDeleteStory: async (sid, title, boundCount) => {
      if (!window.confirm(`Delete v5 Story "${title}" (#${sid}, ${boundCount} bound asset${boundCount === 1 ? '' : 's'})? (All-Media & v1–v4 are untouched.)`)) return;
      try {
        const res = await fetch(`/api/media/v5/stories/${sid}`, { method: 'DELETE' });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          window.alert(`Delete failed: ${d?.error || `HTTP ${res.status}`}`);
          return;
        }
        if (getSelectedV5PreviewStoryId() === sid) {
          resetV5EventPreviewSelection();
        } else {
          clearV5EventPreviewCache();
        }
        clearTimelineDetailCache();
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        void deps.onRefreshTimeline?.();
        const key = getSelectedPeriodKey();
        if (isTimelineDetailOpen() && key) {
          void loadAndRenderTimelineDetail(key);
        }
      } catch (err: any) {
        window.alert(`Delete failed: ${err?.message || 'Network error'}`);
      }
    },
  });

  configureTimelineDetailDrawer({
    getDeps: () => deps,
    getSelectedPeriodKey,
    getZoomYear: () => zoomYear,
    onApplyExactDateRange: applyExactDateRange,
    onSelectRangeAndUpdate: selectRangeAndUpdate,
  });

  document.querySelectorAll<HTMLButtonElement>('.media-timeline-gran-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const gran = (btn.dataset.tlGran || 'month') as 'month' | 'year';
      mediaTimelineGranularity = gran;
      zoomYear = null;
      document.querySelectorAll<HTMLButtonElement>('.media-timeline-gran-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.tlGran === gran);
      });
      renderMediaTimelineChart();
      if (isTimelineDetailOpen() && selectedStart && gran === 'year' && selectedStart.length >= 7) {
        const y1 = selectedStart.slice(0, 4);
        const y2 = (selectedEnd || selectedStart).slice(0, 4);
        selectRangeAndUpdate(y1, y2, false);
      }
    });
  });

  window.addEventListener('mouseup', (e) => {
    if (mainDragState) {
      const drag = mainDragState;
      mainDragState = null;
      const overlay = document.getElementById('tl-drag-overlay');
      if (overlay) overlay.setAttribute('opacity', '0');
      const lo = Math.min(drag.startIdx, drag.curIdx);
      const hi = Math.max(drag.startIdx, drag.curIdx);
      const startLbl = drag.buckets[lo]?.label || '';
      const endLbl = drag.buckets[hi]?.label || '';
      if (!startLbl || !endLbl) return;

      if (hi > lo) {
        selectRangeAndUpdate(startLbl, endLbl, startLbl.slice(0, 4) === endLbl.slice(0, 4) && Boolean(zoomYear));
      } else if (e.shiftKey && selectedStart && tokenKind(selectedStart) === tokenKind(startLbl)) {
        const existingEnd = selectedEnd || selectedStart;
        const rStart = startLbl < selectedStart ? startLbl : selectedStart;
        const rEnd = startLbl > existingEnd ? startLbl : existingEnd;
        selectRangeAndUpdate(rStart, rEnd, rStart.slice(0, 4) === rEnd.slice(0, 4) && Boolean(zoomYear));
      } else {
        selectPeriodAndZoom(startLbl);
      }
      if (pendingV5Snapshot) {
        const snap = pendingV5Snapshot;
        pendingV5Snapshot = null;
        applyV5TimelineSnapshot(snap.v5Monthly, snap.ongoingStories, snap.v5Events);
      }
      return;
    }

    handleDayDragMouseUp(e.shiftKey);
  });

  window.addEventListener('scroll', () => {
    if (getActiveV5HoverKey() !== null) hideV5EventHoverCard();
  }, { passive: true });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && getActiveV5HoverKey() !== null) {
      hideV5EventHoverCard();
    }
  });

  document.getElementById('media-timeline-bad-date-pill')?.addEventListener('click', () => {
    void deps.onOpenBadDateTriage?.();
  });

  window.addEventListener('v5-focus-event-in-timeline', (ev: Event) => {
    const detail = (ev as CustomEvent<{ storyId?: number; dateMin?: string; dateMax?: string }>).detail || {};
    const storyId = Number(detail.storyId || '0');
    if (storyId <= 0) return;

    const tlWrap = document.getElementById('media-timeline-collapsible');
    const tlBody = document.getElementById('media-timeline-body');
    const tlToggleBtn = document.getElementById('btn-toggle-media-timeline') as HTMLButtonElement | null;
    if (tlBody?.classList.contains('collapsed')) {
      tlBody.classList.remove('collapsed');
      tlWrap?.classList.remove('is-collapsed');
      if (tlToggleBtn) {
        tlToggleBtn.textContent = '▴ Minimize';
        tlToggleBtn.setAttribute('aria-expanded', 'true');
      }
    }

    const catalogEv = mediaTimelineV5Events.find(x => x.story_id === storyId);
    const dMin = (detail.dateMin || catalogEv?.date_min || '').trim();
    const dMax = (detail.dateMax || catalogEv?.date_max || dMin).trim();
    selectV5EventForPreview(storyId, true);
    if (dMin) {
      applyExactDateRange(dMin, dMax || dMin, false);
    }
    window.setTimeout(() => {
      const target =
        document.getElementById('tl-v5-event-preview-host') ||
        document.getElementById('media-stats-timeline-detail');
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 220);
  });
}

export function setMediaTimelineData(
  rows: TimelineRawRow[],
  ongoingStories?: TimelineOngoingV5Story[],
  v5Events?: TimelineV5EventSummary[],
  badDateCount?: number
): void {
  mediaTimelineRaw = Array.isArray(rows) ? rows : [];
  if (typeof badDateCount === 'number') {
    mediaTimelineBadDateCount = badDateCount;
  }
  if (ongoingStories !== undefined) {
    mediaTimelineOngoing = Array.isArray(ongoingStories) ? ongoingStories : [];
    if (
      selectedOngoingStoryId !== null &&
      !mediaTimelineOngoing.some(s => s.story_id === selectedOngoingStoryId)
    ) {
      selectedOngoingStoryId = null;
      closeOngoingStoryDrawer();
    }
  }
  if (v5Events !== undefined) {
    mediaTimelineV5Events = Array.isArray(v5Events) ? v5Events : [];
  }
  setV5HoverCatalog(mediaTimelineV5Events, mediaTimelineOngoing);
  clearTimelineDetailCache();
  clearV5EventPreviewCache();
  if (
    selectedUmbrellaStoryId !== null &&
    !mediaTimelineV5Events.some(e => e.story_id === selectedUmbrellaStoryId)
  ) {
    selectedUmbrellaStoryId = null;
    closeStandaloneUmbrellaDrawer();
  }
  renderMediaTimelineChart();
  if (selectedOngoingStoryId !== null) {
    refreshActiveOngoingStoryDrawer(mediaTimelineOngoing);
    return;
  }
  if (selectedUmbrellaStoryId !== null) {
    refreshActiveUmbrellaDrawer(mediaTimelineV5Events);
    return;
  }
  const key = getSelectedPeriodKey();
  if (isTimelineDetailOpen() && key) {
    void loadAndRenderTimelineDetail(key);
  }
}

export function applyV5TimelineSnapshot(
  v5Monthly: Record<string, { v5_events: number; v5_assets: number; v5_titles: string[] }>,
  ongoingStories: TimelineOngoingV5Story[],
  v5Events: TimelineV5EventSummary[]
): void {
  if (mainDragState !== null) {
    pendingV5Snapshot = { v5Monthly, ongoingStories, v5Events };
    return;
  }
  const monthlyMap = v5Monthly || {};
  const seenMonths = new Set<string>();
  const patchedRaw = mediaTimelineRaw.map(r => {
    seenMonths.add(r.month);
    const info = monthlyMap[r.month];
    return {
      ...r,
      v5_events: info ? Number(info.v5_events || 0) : 0,
      v5_assets: info ? Number(info.v5_assets || 0) : 0,
      v5_titles: info && Array.isArray(info.v5_titles) ? [...info.v5_titles] : [],
    };
  });
  Object.entries(monthlyMap).forEach(([mo, info]) => {
    if (!seenMonths.has(mo) && Number(info?.v5_events || 0) > 0) {
      patchedRaw.push({
        month: mo,
        total: 0,
        enriched: 0,
        featured: 0,
        face_scanned: 0,
        face_with_faces: 0,
        face_named: 0,
        v5_events: Number(info.v5_events || 0),
        v5_assets: Number(info.v5_assets || 0),
        v5_titles: Array.isArray(info.v5_titles) ? [...info.v5_titles] : [],
      });
    }
  });
  patchedRaw.sort((a, b) => a.month.localeCompare(b.month));
  mediaTimelineRaw = patchedRaw;
  mediaTimelineOngoing = Array.isArray(ongoingStories) ? ongoingStories : [];
  mediaTimelineV5Events = Array.isArray(v5Events) ? v5Events : [];

  if (
    selectedOngoingStoryId !== null &&
    !mediaTimelineOngoing.some(s => s.story_id === selectedOngoingStoryId)
  ) {
    selectedOngoingStoryId = null;
    closeOngoingStoryDrawer();
  }
  if (
    selectedUmbrellaStoryId !== null &&
    !mediaTimelineV5Events.some(e => e.story_id === selectedUmbrellaStoryId)
  ) {
    selectedUmbrellaStoryId = null;
    closeStandaloneUmbrellaDrawer();
  }

  setV5HoverCatalog(mediaTimelineV5Events, mediaTimelineOngoing);
  clearTimelineDetailCache();
  clearV5EventPreviewCache();
  hideV5EventHoverCard();
  renderMediaTimelineChart();

  if (selectedOngoingStoryId !== null) {
    refreshActiveOngoingStoryDrawer(mediaTimelineOngoing);
    return;
  }
  if (selectedUmbrellaStoryId !== null) {
    refreshActiveUmbrellaDrawer(mediaTimelineV5Events);
    return;
  }
  const key = getSelectedPeriodKey();
  if (isTimelineDetailOpen() && key) {
    void loadAndRenderTimelineDetail(key);
  }
}

function getAvailableStepPeriods(): string[] {
  if (zoomYear) {
    const monthsInYear = mediaTimelineRaw
      .filter(r => (r.month || '').startsWith(`${zoomYear}-`))
      .map(r => r.month)
      .sort();
    return monthsInYear.length ? monthsInYear : [`${zoomYear}`];
  }
  if (mediaTimelineGranularity === 'year') {
    const yrs = new Set<string>();
    mediaTimelineRaw.forEach(r => {
      const y = (r.month || '').slice(0, 4);
      if (y) yrs.add(y);
    });
    return Array.from(yrs).sort();
  }
  return mediaTimelineRaw.map(r => r.month).filter(Boolean).sort();
}

function renderZoomControls(): void {
  const ctrlEl = document.getElementById('media-timeline-zoom-controls');
  if (!ctrlEl) return;

  const periodKey = getSelectedPeriodKey();
  if (!zoomYear && !periodKey) {
    ctrlEl.style.display = 'none';
    ctrlEl.innerHTML = '';
    return;
  }

  const periods = getAvailableStepPeriods();
  const sPre = selectedStart ? selectedStart.slice(0, periods[0]?.length || selectedStart.length) : '';
  const ePre = (selectedEnd || selectedStart) ? (selectedEnd || selectedStart)!.slice(0, periods[0]?.length || 7) : sPre;
  const startIdx = sPre ? periods.indexOf(sPre) : -1;
  const endIdx = ePre ? periods.indexOf(ePre) : startIdx;
  const canPrev = startIdx > 0;
  const canNext = endIdx >= 0 && endIdx < periods.length - 1;
  const isSingleYearSpan = Boolean(
    selectedStart &&
    (selectedEnd || selectedStart).slice(0, 4) === selectedStart.slice(0, 4) &&
    !(selectedStart.length === 4 && (!selectedEnd || selectedEnd === selectedStart))
  );
  const activeYr = zoomYear || (selectedStart ? selectedStart.slice(0, 4) : '');

  ctrlEl.style.display = 'flex';
  ctrlEl.innerHTML = `
    <button type="button" class="btn btn-xs btn-outline" id="tl-zoom-prev" ${canPrev ? '' : 'disabled'} title="Shift selection back">◀</button>
    <span class="badge badge-xs badge-cyan font-mono" title="Active zoom / inspection range">🔍 ${escapeHtml(periodKey || zoomYear || '')}</span>
    <button type="button" class="btn btn-xs btn-outline" id="tl-zoom-next" ${canNext ? '' : 'disabled'} title="Shift selection forward">▶</button>
    ${isSingleYearSpan && activeYr
      ? `<button type="button" class="btn btn-xs btn-outline" id="tl-zoom-full-year" title="Inspect all months &amp; moments in ${escapeHtml(activeYr)}">📅 All ${escapeHtml(activeYr)}</button>`
      : ''}
    <button type="button" class="btn btn-xs btn-outline" id="tl-zoom-reset" title="Reset zoom back to full library timeline">✕ Reset Zoom</button>
  `;

  document.getElementById('tl-zoom-prev')?.addEventListener('click', () => {
    if (!canPrev) return;
    const span = Math.max(0, endIdx - startIdx);
    const nextStart = periods[startIdx - 1];
    const nextEnd = periods[Math.min(periods.length - 1, startIdx - 1 + span)];
    selectRangeAndUpdate(nextStart, nextEnd, nextStart.slice(0, 4) === nextEnd.slice(0, 4) && Boolean(zoomYear));
  });
  document.getElementById('tl-zoom-next')?.addEventListener('click', () => {
    if (!canNext) return;
    const span = Math.max(0, endIdx - startIdx);
    const nextEnd = periods[endIdx + 1];
    const nextStart = periods[Math.max(0, endIdx + 1 - span)];
    selectRangeAndUpdate(nextStart, nextEnd, nextStart.slice(0, 4) === nextEnd.slice(0, 4) && Boolean(zoomYear));
  });
  document.getElementById('tl-zoom-full-year')?.addEventListener('click', () => {
    if (!activeYr) return;
    selectRangeAndUpdate(activeYr, activeYr, true);
  });
  document.getElementById('tl-zoom-reset')?.addEventListener('click', () => {
    resetTimelineZoom();
  });
}

function resetTimelineZoom(): void {
  hideV5EventHoverCard();
  zoomYear = null;
  selectedStart = null;
  selectedEnd = null;
  selectedOngoingStoryId = null;
  closeOngoingStoryDrawer();
  selectedUmbrellaStoryId = null;
  closeStandaloneUmbrellaDrawer();
  resetTimelineDrawerSelection();
  setTimelineDetailOpen(false);
  renderMediaTimelineChart();
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl) {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
    delete detailEl.dataset.drawerMode;
  }
  const readoutEl = document.getElementById('media-timeline-hover-readout');
  if (readoutEl) {
    readoutEl.textContent = 'Hover · Click or drag across bars to select range';
    readoutEl.style.color = '';
    readoutEl.title = '';
  }
}

export function renderMediaTimelineChart(): void {
  const chartEl = document.getElementById('media-stats-timeline-chart');
  const totPill = document.getElementById('media-timeline-total-pill');
  const enrPill = document.getElementById('media-timeline-enriched-pill');
  const featPill = document.getElementById('media-timeline-featured-pill');
  const facesPill = document.getElementById('media-timeline-faces-pill');
  const v5Pill = document.getElementById('media-timeline-v5-pill');
  const readoutEl = document.getElementById('media-timeline-hover-readout');
  if (!chartEl) return;

  renderZoomControls();

  if (!mediaTimelineRaw.length) {
    chartEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.72rem; padding: 0.6rem 0;">No timeline data available.</div>';
    return;
  }

  let buckets: TimelineBucket[];
  if (zoomYear) {
    const byMonth = new Map<string, TimelineRawRow>();
    mediaTimelineRaw.forEach(r => {
      if ((r.month || '').startsWith(`${zoomYear}-`)) byMonth.set(r.month, r);
    });
    buckets = MONTH_ABBR.map((abbr, i) => {
      const mKey = `${zoomYear}-${String(i + 1).padStart(2, '0')}`;
      const row = byMonth.get(mKey);
      return {
        label: mKey,
        shortLabel: abbr,
        total: row?.total || 0,
        enriched: row?.enriched || 0,
        featured: row?.featured || 0,
        faceScanned: row?.face_scanned || 0,
        faceWithFaces: row?.face_with_faces || 0,
        faceNamed: row?.face_named || 0,
        v5Events: row?.v5_events || 0,
        v5Assets: row?.v5_assets || 0,
        v5Titles: row?.v5_titles || [],
      };
    });
  } else if (mediaTimelineGranularity === 'year') {
    const byYear = new Map<string, TimelineBucket>();
    const titleSets = new Map<string, Set<string>>();
    const maxMonthV5 = new Map<string, number>();
    mediaTimelineRaw.forEach(r => {
      const y = (r.month || '').slice(0, 4);
      if (!y) return;
      const cur = byYear.get(y) || {
        label: y,
        total: 0,
        enriched: 0,
        featured: 0,
        faceScanned: 0,
        faceWithFaces: 0,
        faceNamed: 0,
        v5Events: 0,
        v5Assets: 0,
        v5Titles: [],
      };
      cur.total += r.total || 0;
      cur.enriched += r.enriched || 0;
      cur.featured += r.featured || 0;
      cur.faceScanned += r.face_scanned || 0;
      cur.faceWithFaces += r.face_with_faces || 0;
      cur.faceNamed += r.face_named || 0;
      cur.v5Assets += r.v5_assets || 0;
      const tSet = titleSets.get(y) || new Set<string>();
      (r.v5_titles || []).forEach(t => tSet.add(t));
      titleSets.set(y, tSet);
      maxMonthV5.set(y, Math.max(maxMonthV5.get(y) || 0, r.v5_events || 0));
      byYear.set(y, cur);
    });
    byYear.forEach((b, y) => {
      const tList = Array.from(titleSets.get(y) || []);
      b.v5Titles = tList.slice(0, 6);
      b.v5Events = Math.max(tList.length, maxMonthV5.get(y) || 0);
    });
    buckets = Array.from(byYear.values()).sort((a, b) => a.label.localeCompare(b.label));
  } else {
    buckets = mediaTimelineRaw.map(r => ({
      label: r.month,
      total: r.total || 0,
      enriched: r.enriched || 0,
      featured: r.featured || 0,
      faceScanned: r.face_scanned || 0,
      faceWithFaces: r.face_with_faces || 0,
      faceNamed: r.face_named || 0,
      v5Events: r.v5_events || 0,
      v5Assets: r.v5_assets || 0,
      v5Titles: r.v5_titles || [],
    }));
  }

  const parentStoryIds = new Set<number>();
  mediaTimelineV5Events.forEach(ev => {
    if (ev.parent_story_id !== null && ev.parent_story_id > 0) {
      parentStoryIds.add(ev.parent_story_id);
    }
    if ((ev.child_count || 0) > 0) {
      parentStoryIds.add(ev.story_id);
    }
  });
  const canopyStoryIds = new Set<number>();
  mediaTimelineV5Events.forEach(ev => {
    if (ev.story_kind === 'umbrella' || parentStoryIds.has(ev.story_id)) {
      canopyStoryIds.add(ev.story_id);
    }
  });

  const distinctV5Titles = new Set<string>();
  const bucketV5Stats = buckets.map(b => {
    const bucketV5 = getV5EventsForBucketLabel(b.label);
    const milestones = bucketV5.filter(e => e.story_kind === 'milestone');
    const umbrellas = bucketV5.filter(e => e.story_kind === 'umbrella');
    const regularEvents = bucketV5.filter(e => e.story_kind !== 'milestone' && e.story_kind !== 'umbrella');
    const boundEvents = regularEvents.filter(
      e => !canopyStoryIds.has(e.story_id) && (e.bound_assets_count || 0) > 0
    );
    const baseEvents = regularEvents.filter(
      e => !canopyStoryIds.has(e.story_id) && (e.bound_assets_count || 0) <= 0
    );
    const hasCatalog = mediaTimelineV5Events.length > 0;
    return {
      milestones,
      umbrellas,
      regularEvents,
      boundEvents,
      baseEvents,
      msCount: hasCatalog ? milestones.length : 0,
      evCount: hasCatalog ? regularEvents.length : b.v5Events,
      boundEvCount: hasCatalog ? boundEvents.length : b.v5Events,
      baseEvCount: hasCatalog ? baseEvents.length : 0,
    };
  });

  const distinctEventIds = new Set<number>();
  const distinctBoundEventIds = new Set<number>();
  const distinctMilestoneIds = new Set<number>();
  const distinctUmbrellaIds = new Set<number>();
  let fallbackV5Max = 0;
  let totalV5BoundAssets = 0;
  buckets.forEach((b, i) => {
    const st = bucketV5Stats[i];
    b.v5Titles.forEach(t => distinctV5Titles.add(t));
    st.regularEvents.forEach(e => distinctEventIds.add(e.story_id));
    st.boundEvents.forEach(e => distinctBoundEventIds.add(e.story_id));
    st.milestones.forEach(e => distinctMilestoneIds.add(e.story_id));
    st.umbrellas.forEach(e => distinctUmbrellaIds.add(e.story_id));
    if (st.boundEvCount > fallbackV5Max) fallbackV5Max = st.boundEvCount;
    totalV5BoundAssets += b.v5Assets;
  });
  const totalEventsInView = mediaTimelineV5Events.length > 0
    ? distinctEventIds.size
    : Math.max(distinctV5Titles.size, fallbackV5Max);
  const totalBoundEventsInView = mediaTimelineV5Events.length > 0
    ? distinctBoundEventIds.size
    : totalEventsInView;
  const totalMilestonesInView = distinctMilestoneIds.size;
  const totalUmbrellasInView = distinctUmbrellaIds.size;

  const sumTotal = buckets.reduce((s, b) => s + b.total, 0);
  const sumEnriched = buckets.reduce((s, b) => s + b.enriched, 0);
  const sumFeatured = buckets.reduce((s, b) => s + b.featured, 0);
  const sumFaceScanned = buckets.reduce((s, b) => s + b.faceScanned, 0);
  const sumFaceWithFaces = buckets.reduce((s, b) => s + b.faceWithFaces, 0);
  const sumFaceNamed = buckets.reduce((s, b) => s + b.faceNamed, 0);
  const enrPctAll = sumTotal > 0 ? ((sumEnriched / sumTotal) * 100).toFixed(1) : '0.0';
  const featPctAll = sumTotal > 0 ? ((sumFeatured / sumTotal) * 100).toFixed(1) : '0.0';
  const frPctAll = sumTotal > 0 ? ((sumFaceScanned / sumTotal) * 100).toFixed(1) : '0.0';
  if (totPill) {
    totPill.textContent = `${zoomYear ? `${zoomYear} ` : ''}Tot: ${sumTotal.toLocaleString()}`;
    totPill.title = `Total Assets in Library: ${sumTotal.toLocaleString()}`;
  }
  if (enrPill) {
    enrPill.textContent = `Enr: ${sumEnriched.toLocaleString()} (${enrPctAll}%)`;
    enrPill.title = `Google AI Enriched Assets: ${sumEnriched.toLocaleString()} (${enrPctAll}%)`;
  }
  if (featPill) {
    featPill.textContent = `Feat: ${sumFeatured.toLocaleString()} (${featPctAll}%)`;
    featPill.title = `Featured Assets (v3/v4): ${sumFeatured.toLocaleString()} (${featPctAll}%)`;
  }
  if (facesPill) {
    facesPill.textContent = `FR: ${sumFaceScanned.toLocaleString()} (${frPctAll}%)`;
    facesPill.title = `Face Recognition: ${sumFaceScanned.toLocaleString()} scanned (${frPctAll}%) · ${sumFaceWithFaces.toLocaleString()} with faces · ${sumFaceNamed.toLocaleString()} with named people`;
  }
  if (v5Pill) {
    const ongoingCnt = mediaTimelineOngoing.length;
    const parts = [`📖 v5: ${totalEventsInView.toLocaleString()}`];
    if (totalUmbrellasInView > 0) parts.push(`☂️ ${totalUmbrellasInView}`);
    if (totalMilestonesInView > 0) parts.push(`🚩 ${totalMilestonesInView}`);
    if (ongoingCnt > 0) parts.push(`💫 ${ongoingCnt}`);
    v5Pill.textContent = parts.join(' · ');
    v5Pill.title = [
      `${totalEventsInView} v5 Event(s)`,
      `${totalUmbrellasInView} Umbrella(s)`,
      `${totalMilestonesInView} Milestone(s)`,
      `${ongoingCnt} Ongoing story line(s)`,
      totalV5BoundAssets > 0 ? `${totalV5BoundAssets.toLocaleString()} bound assets` : '',
    ].filter(Boolean).join(' · ');
  }
  const badDatePill = document.getElementById('media-timeline-bad-date-pill');
  if (badDatePill) {
    if (mediaTimelineBadDateCount > 0) {
      badDatePill.style.display = 'inline-flex';
      badDatePill.textContent = `📅⚠️ Bad Date: ${mediaTimelineBadDateCount.toLocaleString()}`;
    } else {
      badDatePill.style.display = 'none';
    }
  }

  const maxTotal = Math.max(1, ...buckets.map(b => b.total));
  const maxEnriched = Math.max(1, ...buckets.map(b => b.enriched));
  const maxFeatured = Math.max(1, ...buckets.map(b => b.featured));
  const maxFaceScanned = Math.max(1, ...buckets.map(b => b.faceScanned));
  const maxV5Bound = Math.max(1, ...bucketV5Stats.map(st => st.boundEvCount));

  const n = buckets.length;
  const colStep = zoomYear
    ? Math.max(48, Math.floor(860 / Math.max(1, n)))
    : mediaTimelineGranularity === 'year'
      ? Math.max(24, Math.floor(880 / Math.max(1, n)))
      : 4;
  const barW = zoomYear
    ? Math.max(22, Math.floor(colStep * 0.56))
    : mediaTimelineGranularity === 'year'
      ? Math.max(12, Math.floor(colStep * 0.68))
      : 3;
  const padL = 52;
  const padR = 14;
  const svgW = Math.max(680, padL + n * colStep + padR);

  const isYearMode = !zoomYear && mediaTimelineGranularity === 'year';
  const latestDataYm = mediaTimelineRaw[mediaTimelineRaw.length - 1]?.month || '';
  const todayYm = new Date().toISOString().slice(0, 7);
  const presentYm = latestDataYm > todayYm ? latestDataYm : todayYm;
  const presentKey = isYearMode ? presentYm.slice(0, 4) : presentYm;

  const bucketCenterX = (idx: number): number => {
    const x = padL + idx * colStep;
    const bx = zoomYear ? x + Math.floor((colStep - barW) / 2) : x;
    return bx + barW / 2;
  };

  interface VisibleOngoingLine {
    story: TimelineOngoingV5Story;
    xStart: number;
    xEnd: number;
    startsBeforeView: boolean;
    isOngoingToPresent: boolean;
    assetDots: number[];
  }

  const visibleOngoing: VisibleOngoingLine[] = [];
  if (n > 0 && mediaTimelineOngoing.length > 0) {
    const firstLabel = buckets[0].label;
    const lastLabel = buckets[n - 1].label;
    mediaTimelineOngoing.forEach(st => {
      const startKey = st.start_month ? (isYearMode ? st.start_month.slice(0, 4) : st.start_month) : '';
      const endKey = st.end_month ? (isYearMode ? st.end_month.slice(0, 4) : st.end_month) : '';
      if (startKey && startKey > lastLabel) return;
      if (endKey && endKey < firstLabel) return;

      const startsBeforeView = Boolean(startKey && startKey < firstLabel);
      let xStart = padL;
      if (!startsBeforeView && startKey) {
        const sIdx = buckets.findIndex(b => b.label >= startKey);
        if (sIdx === -1) return;
        xStart = bucketCenterX(sIdx);
      }

      const isOngoingToPresent = !endKey;
      const targetKey = endKey || presentKey;
      let xEnd = padL + (n - 1) * colStep + (zoomYear ? Math.floor((colStep + barW) / 2) : Math.max(barW, 4));
      xEnd = Math.min(svgW - padR, xEnd);
      if (targetKey && targetKey < lastLabel) {
        let eIdx = -1;
        for (let i = n - 1; i >= 0; i--) {
          if (buckets[i].label <= targetKey) {
            eIdx = i;
            break;
          }
        }
        if (eIdx === -1) return;
        xEnd = bucketCenterX(eIdx);
      }
      xEnd = Math.min(svgW - padR, Math.max(xStart + 14, xEnd));

      const dotSet = new Set<number>();
      (st.asset_months || []).forEach(am => {
        const amKey = isYearMode ? am.slice(0, 4) : am;
        const bIdx = buckets.findIndex(b => b.label === amKey);
        if (bIdx >= 0) {
          const ax = bucketCenterX(bIdx);
          if (ax >= xStart && ax <= xEnd) {
            dotSet.add(ax);
          }
        }
      });

      visibleOngoing.push({
        story: st,
        xStart,
        xEnd,
        startsBeforeView,
        isOngoingToPresent,
        assetDots: Array.from(dotSet).sort((a, b) => a - b),
      });
    });
  }

  interface VisibleUmbrellaCanopy {
    ev: TimelineV5EventSummary;
    xStart: number;
    xEnd: number;
    startsBeforeView: boolean;
    endsAfterView: boolean;
    childNodes: Array<{ x: number; bucketIdx: number }>;
    isDashedConstellation: boolean;
    labelText: string;
    lblX: number;
    lblAnchor: 'start' | 'end';
    lblLeft: number;
    lblRight: number;
    occStart: number;
    occEnd: number;
    row: number;
  }

  const visibleUmbrellas: VisibleUmbrellaCanopy[] = [];
  if (n > 0 && canopyStoryIds.size > 0) {
    const firstLabel = buckets[0].label;
    const lastLabel = buckets[n - 1].label;
    mediaTimelineV5Events.forEach(ev => {
      if (!canopyStoryIds.has(ev.story_id) || !ev.date_min) return;
      const isUmb = ev.story_kind === 'umbrella';
      const dMinYm = ev.date_min.slice(0, 7);
      const dMaxYm = (ev.date_max || ev.date_min).slice(0, 7);
      const startKey = isYearMode ? dMinYm.slice(0, 4) : dMinYm;
      const endKey = isYearMode ? dMaxYm.slice(0, 4) : dMaxYm;
      if (startKey > lastLabel || endKey < firstLabel) return;

      const seenBuckets = new Set<number>();
      const childNodes: Array<{ x: number; bucketIdx: number }> = [];
      const activeNodeMonths =
        isUmb && (!ev.child_months || ev.child_months.length === 0)
          ? (ev.months || [])
          : (ev.child_months || []);
      activeNodeMonths.forEach(cm => {
        const key = isYearMode ? cm.slice(0, 4) : cm;
        const bIdx = buckets.findIndex(b => b.label === key);
        if (bIdx >= 0 && !seenBuckets.has(bIdx)) {
          seenBuckets.add(bIdx);
          childNodes.push({ x: bucketCenterX(bIdx), bucketIdx: bIdx });
        }
      });
      childNodes.sort((a, b) => a.x - b.x);

      // Umbrellas represent disjoint event timeframes only — skip if zoomed into an empty gap year/month
      if (isUmb && childNodes.length === 0) return;

      const startsBeforeView = startKey < firstLabel;
      const endsAfterView = endKey > lastLabel;

      let xStart = padL;
      if (!startsBeforeView) {
        if (isUmb && childNodes.length > 0) {
          const sx = padL + childNodes[0].bucketIdx * colStep;
          xStart = zoomYear ? sx + Math.floor((colStep - barW) / 2) : sx;
        } else {
          const sIdx = buckets.findIndex(b => b.label >= startKey);
          if (sIdx === -1) return;
          const sx = padL + sIdx * colStep;
          xStart = zoomYear ? sx + Math.floor((colStep - barW) / 2) : sx;
        }
      }

      let xEnd = svgW - padR;
      if (!endsAfterView) {
        if (isUmb && childNodes.length > 0) {
          const ex = padL + childNodes[childNodes.length - 1].bucketIdx * colStep;
          xEnd = zoomYear ? ex + Math.floor((colStep + barW) / 2) : ex + colStep;
        } else {
          let eIdx = -1;
          for (let i = n - 1; i >= 0; i--) {
            if (buckets[i].label <= endKey) {
              eIdx = i;
              break;
            }
          }
          if (eIdx === -1) return;
          const ex = padL + eIdx * colStep;
          xEnd = zoomYear ? ex + Math.floor((colStep + barW) / 2) : ex + colStep;
        }
      }

      if (!startsBeforeView && !endsAfterView && xEnd - xStart < 16) {
        const mid = (xStart + xEnd) / 2;
        xStart = Math.max(padL, mid - 8);
        xEnd = Math.min(svgW - padR, Math.max(xStart + 16, mid + 8));
      }
      xStart = Math.max(padL, xStart);
      xEnd = Math.min(svgW - padR, Math.max(xStart + 10, xEnd));

      const isDashedConstellation = isUmb;

      const shortTitle = ev.title.length > 24 ? `${ev.title.slice(0, 23)}…` : ev.title;
      const countNum = isUmb ? (ev.included_event_count || ev.child_count || 0) : (ev.child_count || 0);
      const childBadge = countNum > 0 ? ` (${countNum})` : '';
      const labelText = `${isUmb ? '☂️' : '📅'} ${shortTitle}${childBadge}`;
      const estLabelW = Math.max(48, labelText.length * 5.2 + 8);
      let lblAnchor: 'start' | 'end' = 'start';
      let lblX = xStart;
      let lblLeft = xStart;
      let lblRight = xStart + estLabelW;
      if (xEnd > svgW - padR - estLabelW - 8) {
        lblAnchor = 'end';
        lblX = xEnd;
        lblLeft = Math.max(padL, xEnd - estLabelW);
        lblRight = xEnd;
      } else {
        lblRight = Math.min(svgW - padR, xStart + estLabelW);
      }

      const occStart = Math.max(padL, Math.min(xStart, lblLeft) - 4);
      const occEnd = Math.min(svgW - padR, Math.max(xEnd, lblRight) + 6);

      visibleUmbrellas.push({
        ev,
        xStart,
        xEnd,
        startsBeforeView,
        endsAfterView,
        childNodes,
        isDashedConstellation,
        labelText,
        lblX,
        lblAnchor,
        lblLeft,
        lblRight,
        occStart,
        occEnd,
        row: 0,
      });
    });
  }

  // Greedy row packing so overlapping canopy brackets never collide
  visibleUmbrellas.sort((a, b) => {
    if (a.xStart !== b.xStart) return a.xStart - b.xStart;
    const spanDiff = (b.xEnd - b.xStart) - (a.xEnd - a.xStart);
    if (spanDiff !== 0) return spanDiff;
    return a.ev.story_id - b.ev.story_id;
  });
  const packedRows: Array<Array<{ occStart: number; occEnd: number }>> = [];
  visibleUmbrellas.forEach(item => {
    let assignedRow = -1;
    for (let r = 0; r < packedRows.length; r++) {
      const collides = packedRows[r].some(seg => !(item.occEnd < seg.occStart || item.occStart > seg.occEnd));
      if (!collides) {
        assignedRow = r;
        break;
      }
    }
    if (assignedRow === -1) {
      assignedRow = packedRows.length;
      packedRows.push([]);
    }
    item.row = assignedRow;
    packedRows[assignedRow].push({ occStart: item.occStart, occEnd: item.occEnd });
  });
  const umbrellaRowCount = packedRows.length;

  const umbrellaRowH = 18;
  const umbrellaTop = 8;
  const umbrellaH = umbrellaRowCount > 0 ? umbrellaRowCount * umbrellaRowH + 4 : 0;
  const umbrellaBase = umbrellaTop + umbrellaH;

  const v5Top = umbrellaH > 0 ? umbrellaBase + 6 : 12;
  const v5H = 34;
  const v5Base = v5Top + v5H;

  const ongoingRowH = 18;
  const ongoingTop = v5Base + 6;
  const ongoingH = visibleOngoing.length > 0 ? visibleOngoing.length * ongoingRowH + 4 : 0;
  const ongoingBase = ongoingTop + ongoingH;

  const featTop = ongoingH > 0 ? ongoingBase + 10 : v5Base + 12;
  const featH = 40;
  const featBase = featTop + featH;

  const faceTop = featBase + 12;
  const faceH = 44;
  const faceBase = faceTop + faceH;

  const enrTop = faceBase + 12;
  const enrH = 48;
  const enrBase = enrTop + enrH;

  const totTop = enrBase + 14;
  const totH = 84;
  const totBase = totTop + totH;
  const svgH = totBase + 24;

  const barsSvg: string[] = [];
  const v5EventHitsSvg: string[] = [];
  const ticksSvg: string[] = [];
  let lastTickX = -999;

  buckets.forEach((b, idx) => {
    const x = padL + idx * colStep;
    const barX = zoomYear ? x + Math.floor((colStep - barW) / 2) : x;
    const barCx = barX + barW / 2;
    const v5St = bucketV5Stats[idx];
    const v5BarH = v5St.boundEvCount > 0 ? Math.max(8, Math.round((v5St.boundEvCount / maxV5Bound) * v5H)) : 0;
    const baseX = zoomYear ? barX : x;
    const baseW = zoomYear ? barW : colStep;
    const fBarH = b.featured > 0 ? Math.max(2, Math.round((b.featured / maxFeatured) * featH)) : 0;
    const fsBarH = b.faceScanned > 0 ? Math.max(2, Math.round((b.faceScanned / maxFaceScanned) * faceH)) : 0;
    const fwBarH = b.faceWithFaces > 0 ? Math.max(2, Math.round((b.faceWithFaces / maxFaceScanned) * faceH)) : 0;
    const fnBarH = b.faceNamed > 0 ? Math.max(2, Math.round((b.faceNamed / maxFaceScanned) * faceH)) : 0;
    const eBarH = b.enriched > 0 ? Math.max(2, Math.round((b.enriched / maxEnriched) * enrH)) : 0;
    const tBarH = b.total > 0 ? Math.max(2, Math.round((b.total / maxTotal) * totH)) : 0;
    const enrPct = b.total > 0 ? ((b.enriched / b.total) * 100).toFixed(1) : '0.0';
    const frPct = b.total > 0 ? ((b.faceScanned / b.total) * 100).toFixed(1) : '0.0';
    const isSelected = isBucketInSelection(b.label);
    const pinY = v5Top + 9;
    const v5TopLabelSvg = zoomYear && v5St.boundEvCount > 0
      ? `<text x="${barCx}" y="${v5Base - v5BarH - 2}" text-anchor="middle" fill="#f0abfc" font-size="8" font-family="ui-monospace, monospace">${v5St.boundEvCount}</text>`
      : '';
    const v5BaseStripSvg = v5St.baseEvCount > 0
      ? `<rect class="tl-bar-v5-base" x="${baseX}" y="${v5Base - 4}" width="${baseW}" height="4" rx="1.5" fill="#c084fc" opacity="${isSelected ? '0.92' : '0.58'}" />`
      : '';
    const milestonePinSvg = v5St.msCount > 0
      ? `<g class="tl-pin-milestone" opacity="${isSelected ? '1' : '0.95'}">` +
          `<line x1="${barCx}" y1="${v5Base}" x2="${barCx}" y2="${pinY}" stroke="#f59e0b" stroke-width="2" />` +
          `<polygon points="${barCx},${pinY - 5} ${barCx + 4.5},${pinY} ${barCx},${pinY + 5} ${barCx - 4.5},${pinY}" fill="#fbbf24" stroke="#0f172a" stroke-width="1.1" />` +
          (v5St.msCount > 1
            ? `<text x="${barCx}" y="${pinY - 6}" text-anchor="middle" fill="#fde68a" font-size="7.5" font-weight="700" font-family="ui-monospace, monospace">${v5St.msCount}</text>`
            : '') +
        `</g>`
      : '';
    const labelTopSvg = zoomYear && b.total > 0
      ? `<text x="${barCx}" y="${totBase - tBarH - 3}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="ui-monospace, monospace">${b.total >= 1000 ? `${(b.total / 1000).toFixed(1)}k` : b.total}</text>`
      : '';

    const hasAnyV5Mark = v5St.boundEvCount > 0 || v5St.baseEvCount > 0 || v5St.msCount > 0;
    if (hasAnyV5Mark) {
      const hitW = Math.max(barW, 12);
      const hitX = barCx - hitW / 2;
      const msTitlesStr = v5St.milestones.map(m => m.title).join(' | ');
      const evTitlesStr = v5St.regularEvents.length
        ? v5St.regularEvents.map(e => e.title).join(' | ')
        : b.v5Titles.join(' | ');
      v5EventHitsSvg.push(
        `<g class="tl-v5-event-hit" data-idx="${idx}" data-label="${escapeHtml(b.label)}" data-v5-ev-cnt="${v5St.evCount}" data-v5-ms-cnt="${v5St.msCount}" data-v5-ev-titles="${escapeHtml(evTitlesStr)}" data-v5-ms-titles="${escapeHtml(msTitlesStr)}" style="cursor: pointer;">` +
          `<rect x="${hitX}" y="${v5Top - 2}" width="${hitW}" height="${v5H + 4}" fill="transparent" />` +
        `</g>`
      );
    }

    barsSvg.push(
      `<g class="tl-col" data-idx="${idx}" data-label="${escapeHtml(b.label)}" data-total="${b.total}" data-enriched="${b.enriched}" data-featured="${b.featured}" data-enr-pct="${enrPct}" data-face-scanned="${b.faceScanned}" data-face-with-faces="${b.faceWithFaces}" data-face-named="${b.faceNamed}" data-fr-pct="${frPct}" data-v5-ev-cnt="${v5St.evCount}" data-v5-ms-cnt="${v5St.msCount}" data-v5-assets="${b.v5Assets}" data-v5-titles="${escapeHtml(b.v5Titles.join(' | '))}" data-selected="${isSelected ? '1' : '0'}" style="cursor: crosshair;">` +
        `<rect x="${x}" y="${v5Top}" width="${colStep}" height="${totBase - v5Top}" fill="transparent" />` +
        v5BaseStripSvg +
        (v5BarH > 0 ? `<rect class="tl-bar-v5" x="${barX}" y="${v5Base - v5BarH}" width="${barW}" height="${v5BarH}" rx="1.5" fill="#e879f9" opacity="${isSelected ? '1' : '0.92'}" />` : '') +
        v5TopLabelSvg +
        milestonePinSvg +
        (fBarH > 0 ? `<rect class="tl-bar-feat" x="${barX}" y="${featBase - fBarH}" width="${barW}" height="${fBarH}" rx="1.5" fill="#fbbf24" opacity="${isSelected ? '1' : '0.92'}" />` : '') +
        (fsBarH > 0 ? `<rect class="tl-bar-face-scan" x="${barX}" y="${faceBase - fsBarH}" width="${barW}" height="${fsBarH}" rx="1.5" fill="#0ea5e9" opacity="${isSelected ? '0.52' : '0.36'}" />` : '') +
        (fwBarH > 0 ? `<rect class="tl-bar-face-with" x="${barX}" y="${faceBase - fwBarH}" width="${barW}" height="${fwBarH}" rx="1.5" fill="#38bdf8" opacity="${isSelected ? '0.95' : '0.82'}" />` : '') +
        (fnBarH > 0 ? `<rect class="tl-bar-face-named" x="${barX}" y="${faceBase - fnBarH}" width="${barW}" height="${fnBarH}" rx="1.5" fill="#bae6fd" opacity="${isSelected ? '1' : '0.92'}" />` : '') +
        (eBarH > 0 ? `<rect class="tl-bar-enr" x="${barX}" y="${enrBase - eBarH}" width="${barW}" height="${eBarH}" rx="1.5" fill="#34d399" opacity="${isSelected ? '1' : '0.92'}" />` : '') +
        (tBarH > 0 ? `<rect class="tl-bar-tot" x="${barX}" y="${totBase - tBarH}" width="${barW}" height="${tBarH}" rx="1.5" fill="#818cf8" opacity="${isSelected ? '1' : '0.88'}" />` : '') +
        labelTopSvg +
      `</g>`
    );

    if (zoomYear) {
      const lblX = barX + barW / 2;
      ticksSvg.push(
        `<line x1="${lblX}" y1="${totBase}" x2="${lblX}" y2="${totBase + 4}" stroke="rgba(148,163,184,0.35)" stroke-width="1" />` +
        `<text x="${lblX}" y="${totBase + 15}" text-anchor="middle" fill="${isSelected ? '#38bdf8' : '#cbd5e1'}" font-weight="${isSelected ? '700' : '400'}" font-size="10" font-family="ui-monospace, monospace">${escapeHtml(b.shortLabel || b.label)} ${escapeHtml(zoomYear)}</text>`
      );
    } else {
      const isYearTick = mediaTimelineGranularity === 'year' || b.label.endsWith('-01') || idx === 0;
      if (isYearTick && x - lastTickX >= 36) {
        ticksSvg.push(
          `<line x1="${x}" y1="${totBase}" x2="${x}" y2="${totBase + 4}" stroke="rgba(148,163,184,0.35)" stroke-width="1" />` +
          `<text x="${x}" y="${totBase + 15}" fill="#94a3b8" font-size="9.5" font-family="ui-monospace, monospace">${escapeHtml(b.label.slice(0, 4))}</text>`
        );
        lastTickX = x;
      }
    }
  });

  const selIndices: number[] = [];
  buckets.forEach((b, i) => {
    if (isBucketInSelection(b.label)) selIndices.push(i);
  });
  const selSpanSvg = selIndices.length
    ? (() => {
        const lo = selIndices[0];
        const hi = selIndices[selIndices.length - 1];
        const rx = padL + lo * colStep + 1;
        const rw = Math.max(4, (hi - lo + 1) * colStep - 2);
        return `<rect class="tl-range-sel" x="${rx}" y="${v5Top - 4}" width="${rw}" height="${totBase - v5Top + 8}" rx="3" fill="rgba(56, 189, 248, 0.14)" stroke="rgba(56, 189, 248, 0.48)" stroke-width="1" pointer-events="none" />`;
      })()
    : '';

  const ongoingLaneHeaderSvg = visibleOngoing.length > 0
    ? `<text x="4" y="${ongoingTop + 10}" fill="#2dd4bf" font-size="8.6" font-family="ui-monospace, monospace">💫 ${visibleOngoing.length}</text>` +
      `<text x="4" y="${ongoingBase - 2}" fill="#0f766e" font-size="8" font-family="ui-monospace, monospace">Ongoing</text>` +
      `<line x1="${padL}" y1="${ongoingBase}" x2="${svgW - padR}" y2="${ongoingBase}" stroke="rgba(45,212,191,0.22)" stroke-width="1" stroke-dasharray="2,3" />`
    : '';

  const ongoingLinesSvg = visibleOngoing.map((item, rowIdx) => {
    const st = item.story;
    const isActive = selectedOngoingStoryId === st.story_id;
    const lineY = ongoingTop + rowIdx * ongoingRowH + 11;
    const strokeCol = isActive ? '#f0fdfa' : '#2dd4bf';
    const glowLine = isActive
      ? `<line class="tl-ong-glow" x1="${item.xStart}" y1="${lineY}" x2="${item.xEnd}" y2="${lineY}" stroke="rgba(45,212,191,0.45)" stroke-width="7" stroke-linecap="round" />`
      : '';
    const connectorColor = st.since_milestone_id
      ? 'rgba(251, 191, 36, 0.58)'
      : 'rgba(45, 212, 191, 0.55)';
    const connector = !item.startsBeforeView && (st.since_milestone_id || st.start_month)
      ? `<line x1="${item.xStart}" y1="${v5Base}" x2="${item.xStart}" y2="${lineY}" stroke="${connectorColor}" stroke-width="1.2" stroke-dasharray="2,2" />`
      : '';
    const startGlyph = item.startsBeforeView
      ? `<text x="${item.xStart + 1}" y="${lineY + 3.5}" fill="${strokeCol}" font-size="11" font-weight="700" font-family="ui-monospace, monospace">‹</text>`
      : `<circle cx="${item.xStart}" cy="${lineY}" r="${isActive ? '4.5' : '3.8'}" fill="${strokeCol}" stroke="#0f172a" stroke-width="1.2" />`;
    const endArrow = item.isOngoingToPresent
      ? `<polygon points="${item.xEnd - 5},${lineY - 3.6} ${item.xEnd + 2},${lineY} ${item.xEnd - 5},${lineY + 3.6}" fill="${strokeCol}" />`
      : `<circle cx="${item.xEnd}" cy="${lineY}" r="3" fill="${strokeCol}" stroke="#0f172a" stroke-width="1" />`;
    const dotsSvg = item.assetDots
      .map(ax => `<circle cx="${ax}" cy="${lineY}" r="2.7" fill="#f8fafc" stroke="#0d9488" stroke-width="1.3" />`)
      .join('');
    const shortTitle = st.title.length > 28 ? `${st.title.slice(0, 27)}…` : st.title;
    const lblText = `💫 ${shortTitle} (${st.bound_assets_count})`;
    const spanW = item.xEnd - item.xStart;
    const nearRight = spanW < 150 || item.xStart > svgW - padR - 170;
    const lblX = nearRight ? Math.max(padL + 4, item.xEnd - 8) : item.xStart + 8;
    const lblAnchor = nearRight ? 'end' : 'start';
    const tipParts = [
      `💫 ${st.title}`,
      st.start_month
        ? st.since_milestone_title
          ? `Ongoing since ${st.start_month} (${st.since_milestone_title}) → ${st.end_month || 'Present'}`
          : `Ongoing since ${st.start_month} → ${st.end_month || 'Present'}`
        : `Ongoing → ${st.end_month || 'Present'}`,
      `${st.bound_assets_count} bound asset${st.bound_assets_count === 1 ? '' : 's'}`,
      'Click line to view assets',
    ];
    const tip = tipParts.join(' · ');

    return (
      `<g class="tl-ongoing-story" data-sid="${st.story_id}" data-active="${isActive ? '1' : '0'}" data-tip="${escapeHtml(tip)}" style="cursor: pointer;">` +
        `<title>${escapeHtml(tip)}</title>` +
        connector +
        `<rect x="${Math.max(padL, item.xStart - 6)}" y="${lineY - 8}" width="${Math.max(20, item.xEnd - item.xStart + 12)}" height="16" fill="transparent" />` +
        glowLine +
        `<line class="tl-ong-line" x1="${item.xStart}" y1="${lineY}" x2="${item.xEnd}" y2="${lineY}" stroke="${strokeCol}" stroke-width="${isActive ? '3.1' : '2.2'}" stroke-linecap="round" opacity="${isActive ? '1' : '0.88'}" />` +
        startGlyph +
        dotsSvg +
        endArrow +
        `<text x="${lblX}" y="${lineY - 4}" text-anchor="${lblAnchor}" fill="${isActive ? '#f0fdfa' : '#99f6e4'}" font-size="8.6" font-weight="${isActive ? '700' : '600'}" font-family="ui-monospace, monospace" style="paint-order: stroke; stroke: rgba(15,23,42,0.92); stroke-width: 3px;">${escapeHtml(lblText)}</text>` +
      `</g>`
    );
  }).join('');

  const umbrellaLaneHeaderSvg = umbrellaH > 0
    ? `<text x="4" y="${umbrellaTop + 10}" fill="#60a5fa" font-size="8.6" font-family="ui-monospace, monospace">☂️ ${visibleUmbrellas.length}</text>` +
      `<text x="4" y="${umbrellaBase - 2}" fill="#3b82f6" font-size="8" font-family="ui-monospace, monospace">Umbrellas</text>` +
      `<line x1="${padL}" y1="${umbrellaBase}" x2="${svgW - padR}" y2="${umbrellaBase}" stroke="rgba(96,165,250,0.2)" stroke-width="1" />`
    : '';

  const umbrellaCanopiesSvg = visibleUmbrellas.map(item => {
    const { ev, xStart, xEnd, startsBeforeView, endsAfterView, childNodes, isDashedConstellation, labelText, lblX, lblAnchor, lblLeft, lblRight, row } = item;
    const isUmb = ev.story_kind === 'umbrella';
    const isActive = isUmb && selectedUmbrellaStoryId === ev.story_id;
    const color = isActive ? '#eff6ff' : isUmb ? '#60a5fa' : '#a78bfa';
    const baseColor = isUmb ? '#60a5fa' : '#a78bfa';
    const labelColor = isActive ? '#ffffff' : isUmb ? '#bfdbfe' : '#ddd6fe';
    const y = umbrellaTop + row * umbrellaRowH + 13;
    const capH = 4;

    const stemsSvg = childNodes
      .map(cn => `<line class="tl-umb-stem" x1="${cn.x}" y1="${y}" x2="${cn.x}" y2="${v5Base}" stroke="${baseColor}" stroke-width="1" stroke-dasharray="2,2" opacity="${isActive ? '0.68' : '0.28'}" pointer-events="none" />`)
      .join('');

    // Parent Events show a continuous translucent fill across their whole span;
    // Umbrellas show NO fill across gaps — only highlighted caps on included event months.
    const capW = Math.max(barW, 10);
    const fillSvg = isUmb
      ? childNodes
          .map(
            cn =>
              `<rect class="tl-umb-cap" x="${cn.x - capW / 2}" y="${y - 2}" width="${capW}" height="5" rx="2" fill="#60a5fa" opacity="${isActive ? '0.72' : '0.42'}" pointer-events="none" />`
          )
          .join('')
      : `<rect class="tl-umb-fill" x="${xStart}" y="${y}" width="${Math.max(4, xEnd - xStart)}" height="4" rx="1" fill="${baseColor}" opacity="0.18" pointer-events="none" />`;

    const glowSvg = isActive
      ? `<line x1="${xStart}" y1="${y}" x2="${xEnd}" y2="${y}" stroke="rgba(96,165,250,0.45)" stroke-width="6" stroke-linecap="round" pointer-events="none" />`
      : '';

    let bracketSvg = '';
    if (isDashedConstellation) {
      const leftTick = startsBeforeView
        ? `<text x="${xStart + 1}" y="${y + 3}" fill="${color}" font-size="10" font-weight="700" font-family="ui-monospace, monospace">‹</text>`
        : `<line x1="${xStart}" y1="${y - 1}" x2="${xStart}" y2="${y + capH}" stroke="${color}" stroke-width="${isActive ? '2.2' : '1.6'}" />`;
      const rightTick = endsAfterView
        ? `<text x="${xEnd - 5}" y="${y + 3}" fill="${color}" font-size="10" font-weight="700" font-family="ui-monospace, monospace">›</text>`
        : `<line x1="${xEnd}" y1="${y - 1}" x2="${xEnd}" y2="${y + capH}" stroke="${color}" stroke-width="${isActive ? '2.2' : '1.6'}" />`;
      bracketSvg =
        `<line class="tl-umb-line" x1="${xStart}" y1="${y}" x2="${xEnd}" y2="${y}" stroke="${color}" stroke-width="${isActive ? '2.3' : '1.7'}" stroke-dasharray="4,3" opacity="${isActive ? '1' : '0.88'}" />` +
        leftTick +
        rightTick;
    } else {
      const dParts: string[] = [];
      if (!startsBeforeView) {
        dParts.push(`M ${xStart} ${y + capH} L ${xStart} ${y}`);
      } else {
        dParts.push(`M ${xStart} ${y}`);
      }
      dParts.push(`L ${xEnd} ${y}`);
      if (!endsAfterView) {
        dParts.push(`L ${xEnd} ${y + capH}`);
      }
      const leftClip = startsBeforeView
        ? `<text x="${xStart + 1}" y="${y + 3}" fill="${color}" font-size="10" font-weight="700" font-family="ui-monospace, monospace">‹</text>`
        : '';
      const rightClip = endsAfterView
        ? `<text x="${xEnd - 5}" y="${y + 3}" fill="${color}" font-size="10" font-weight="700" font-family="ui-monospace, monospace">›</text>`
        : '';
      bracketSvg =
        `<path class="tl-umb-line" d="${dParts.join(' ')}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" opacity="0.9" />` +
        leftClip +
        rightClip;
    }

    const dotsSvg = childNodes
      .map(cn => `<circle cx="${cn.x}" cy="${y}" r="2.7" fill="#f8fafc" stroke="${baseColor}" stroke-width="1.35" pointer-events="none" />`)
      .join('');

    const hitX = Math.max(padL, Math.min(xStart, lblLeft) - 2);
    const hitW = Math.max(16, Math.min(svgW - padR, Math.max(xEnd, lblRight) + 2) - hitX);
    const childIdxsAttr = childNodes.map(cn => cn.bucketIdx).join(',');
    const dateRange = ev.date_max && ev.date_max !== ev.date_min ? `${ev.date_min}..${ev.date_max}` : ev.date_min;
    const includedCnt = ev.included_event_count || ev.child_count || 0;
    const tipParts = isUmb
      ? [
          `☂️ ${ev.title}`,
          includedCnt > 0 ? `${includedCnt} event timeframe${includedCnt === 1 ? '' : 's'}` : dateRange,
          (ev.child_bound_assets_count || 0) > 0
            ? `${ev.child_bound_assets_count} bound in included events`
            : ev.bound_assets_count > 0
              ? `${ev.bound_assets_count} bound`
              : '',
          'Click to view assets from included events only',
        ].filter(Boolean)
      : [
          `📅 ${ev.title}`,
          dateRange,
          (ev.child_count || 0) > 0 ? `${ev.child_count} sub-event${ev.child_count === 1 ? '' : 's'}` : '',
          (ev.child_bound_assets_count || 0) > 0
            ? `${ev.child_bound_assets_count} bound in children`
            : ev.bound_assets_count > 0
              ? `${ev.bound_assets_count} bound`
              : '',
          'Click to view full continuous span',
        ].filter(Boolean);
    const tip = tipParts.join(' · ');

    return (
      `<g class="tl-umbrella-canopy" data-sid="${ev.story_id}" data-active="${isActive ? '1' : '0'}" data-child-idxs="${escapeHtml(childIdxsAttr)}" data-tip="${escapeHtml(tip)}" style="cursor: pointer;">` +
        `<title>${escapeHtml(tip)}</title>` +
        stemsSvg +
        glowSvg +
        fillSvg +
        bracketSvg +
        dotsSvg +
        `<text x="${lblX}" y="${y - 3}" text-anchor="${lblAnchor}" fill="${labelColor}" font-size="8.4" font-weight="${isActive ? '700' : '600'}" font-family="ui-monospace, monospace" style="paint-order: stroke; stroke: rgba(15,23,42,0.92); stroke-width: 3px;" pointer-events="none">${escapeHtml(labelText)}</text>` +
        `<rect x="${hitX}" y="${y - 12}" width="${hitW}" height="18" fill="transparent" />` +
      `</g>`
    );
  }).join('');

  chartEl.innerHTML = `
    <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; min-width: 100%; user-select: none;">
      ${umbrellaLaneHeaderSvg}

      <text x="4" y="${v5Top + 8}" font-size="8.6" font-family="ui-monospace, monospace"><tspan fill="#e879f9">▮${totalBoundEventsInView > 0 ? maxV5Bound.toLocaleString() : '0'}</tspan>${totalMilestonesInView > 0 ? `<tspan fill="#fbbf24"> ◆${totalMilestonesInView}</tspan>` : ''}</text>
      <text x="4" y="${v5Base - 2}" fill="#a21caf" font-size="8.2" font-family="ui-monospace, monospace">v5 Events</text>
      <line x1="${padL}" y1="${v5Base}" x2="${svgW - padR}" y2="${v5Base}" stroke="rgba(232,121,249,0.32)" stroke-width="1" />

      ${ongoingLaneHeaderSvg}

      <text x="4" y="${featTop + 8}" fill="#fbbf24" font-size="9" font-family="ui-monospace, monospace">🌟 ${maxFeatured.toLocaleString()}</text>
      <text x="4" y="${featBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Featured</text>
      <line x1="${padL}" y1="${featBase}" x2="${svgW - padR}" y2="${featBase}" stroke="rgba(251,191,36,0.28)" stroke-width="1" />

      <text x="4" y="${faceTop + 8}" fill="#38bdf8" font-size="9" font-family="ui-monospace, monospace">👥 ${maxFaceScanned.toLocaleString()}</text>
      <text x="4" y="${faceBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Faces</text>
      <line x1="${padL}" y1="${faceBase}" x2="${svgW - padR}" y2="${faceBase}" stroke="rgba(56,189,248,0.28)" stroke-width="1" />

      <text x="4" y="${enrTop + 8}" fill="#34d399" font-size="9" font-family="ui-monospace, monospace">✨ ${maxEnriched.toLocaleString()}</text>
      <text x="4" y="${enrBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Enriched</text>
      <line x1="${padL}" y1="${enrBase}" x2="${svgW - padR}" y2="${enrBase}" stroke="rgba(52,211,153,0.28)" stroke-width="1" />

      <text x="4" y="${totTop + 8}" fill="#a5b4fc" font-size="9" font-family="ui-monospace, monospace">${maxTotal.toLocaleString()}</text>
      <text x="4" y="${totBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Total</text>
      <line x1="${padL}" y1="${totBase}" x2="${svgW - padR}" y2="${totBase}" stroke="rgba(129,140,248,0.35)" stroke-width="1" />

      ${selSpanSvg}
      <rect id="tl-drag-overlay" x="0" y="${v5Top - 4}" width="0" height="${totBase - v5Top + 8}" rx="3" fill="rgba(56, 189, 248, 0.22)" stroke="#38bdf8" stroke-width="1.2" opacity="0" pointer-events="none" />
      ${ticksSvg.join('')}
      ${barsSvg.join('')}
      ${v5EventHitsSvg.join('')}
      ${umbrellaCanopiesSvg}
      ${ongoingLinesSvg}
    </svg>
  `;

  chartEl.querySelectorAll<SVGGElement>('.tl-umbrella-canopy').forEach(ug => {
    const sid = Number(ug.dataset.sid || '0');
    const ev = mediaTimelineV5Events.find(x => x.story_id === sid);
    if (!ev) return;
    const childIdxs = (ug.dataset.childIdxs || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    ug.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      e.preventDefault();
    });
    ug.addEventListener('mouseenter', () => {
      if (mainDragState) return;
      cancelHideV5EventHoverCard();
      ug.querySelectorAll('.tl-umb-line').forEach(el => {
        el.setAttribute('opacity', '1');
        el.setAttribute('stroke-width', '2.5');
      });
      ug.querySelectorAll('.tl-umb-fill').forEach(el => {
        el.setAttribute('opacity', '0.32');
      });
      ug.querySelectorAll('.tl-umb-cap').forEach(el => {
        el.setAttribute('opacity', '0.88');
      });
      ug.querySelectorAll('.tl-umb-stem').forEach(el => {
        el.setAttribute('opacity', '0.88');
      });
      childIdxs.forEach(cIdx => {
        const colG = chartEl.querySelector<SVGGElement>(`.tl-col[data-idx="${cIdx}"]`);
        colG?.querySelectorAll('rect.tl-bar-v5').forEach(r => {
          r.setAttribute('opacity', '1');
          r.setAttribute('stroke', '#f8fafc');
          r.setAttribute('stroke-width', '0.8');
        });
      });
      if (readoutEl) {
        const tip = ug.dataset.tip || '';
        readoutEl.textContent = tip;
        readoutEl.title = tip;
        readoutEl.style.color = '#93c5fd';
      }
      showV5EventHoverCardForList(`umb:${ev.story_id}`, [ev], ev.date_min.slice(0, 7), ug.getBoundingClientRect());
    });
    ug.addEventListener('mouseleave', () => {
      const keepActive = ug.dataset.active === '1';
      const isDashed = ug.querySelector('.tl-umb-line')?.getAttribute('stroke-dasharray');
      ug.querySelectorAll('.tl-umb-line').forEach(el => {
        el.setAttribute('opacity', keepActive ? '1' : isDashed ? '0.88' : '0.9');
        el.setAttribute('stroke-width', keepActive ? '2.3' : isDashed ? '1.7' : '1.8');
      });
      ug.querySelectorAll('.tl-umb-fill').forEach(el => {
        el.setAttribute('opacity', '0.18');
      });
      ug.querySelectorAll('.tl-umb-cap').forEach(el => {
        el.setAttribute('opacity', keepActive ? '0.72' : '0.42');
      });
      ug.querySelectorAll('.tl-umb-stem').forEach(el => {
        el.setAttribute('opacity', keepActive ? '0.68' : '0.28');
      });
      childIdxs.forEach(cIdx => {
        const colG = chartEl.querySelector<SVGGElement>(`.tl-col[data-idx="${cIdx}"]`);
        const keepBright = colG?.dataset.selected === '1';
        colG?.querySelectorAll('rect.tl-bar-v5').forEach(r => {
          r.setAttribute('opacity', keepBright ? '1' : '0.92');
          r.removeAttribute('stroke');
          r.removeAttribute('stroke-width');
        });
      });
      scheduleHideV5EventHoverCard(260);
    });
    ug.addEventListener('click', (e) => {
      e.stopPropagation();
      hideV5EventHoverCard();
      if (ev.story_kind === 'umbrella') {
        if (selectedUmbrellaStoryId === ev.story_id) {
          selectedUmbrellaStoryId = null;
          closeStandaloneUmbrellaDrawer();
          renderMediaTimelineChart();
          return;
        }
        openUmbrellaStoryFromChart(ev);
        window.setTimeout(() => {
          document.getElementById('media-stats-timeline-detail')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 120);
        return;
      }
      selectV5EventForPreview(ev.story_id, true);
      applyExactDateRange(ev.date_min, ev.date_max || ev.date_min, false);
      window.setTimeout(() => {
        document.getElementById('tl-v5-event-preview-host')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 160);
    });
  });

  chartEl.querySelectorAll<SVGGElement>('.tl-v5-event-hit').forEach(hitEl => {
    const idx = Number(hitEl.dataset.idx || '0');
    const lbl = hitEl.dataset.label || '';
    hitEl.addEventListener('mouseenter', () => {
      if (mainDragState) return;
      cancelHideV5EventHoverCard();
      const colG = chartEl.querySelector<SVGGElement>(`.tl-col[data-idx="${idx}"]`);
      if (colG) {
        colG.querySelectorAll('rect.tl-bar-v5, g.tl-pin-milestone').forEach(r => r.setAttribute('opacity', '1'));
        colG.querySelectorAll('rect.tl-bar-v5-base').forEach(r => r.setAttribute('opacity', '0.95'));
      }
      if (readoutEl) {
        const evCnt = Number(hitEl.dataset.v5EvCnt || '0');
        const msCnt = Number(hitEl.dataset.v5MsCnt || '0');
        const evTitlesStr = hitEl.dataset.v5EvTitles || '';
        const msTitlesStr = hitEl.dataset.v5MsTitles || '';
        const parts: string[] = [];
        if (msCnt > 0) parts.push(`🚩 ${msCnt}${msTitlesStr ? ` (${msTitlesStr})` : ''}`);
        if (evCnt > 0) parts.push(`📖 ${evCnt}${evTitlesStr ? ` (${evTitlesStr})` : ''}`);
        const msg = `${lbl} · ${parts.join(' · ')} · Hover card or click to inspect`;
        readoutEl.textContent = msg;
        readoutEl.title = msg;
        readoutEl.style.color = msCnt > 0 && evCnt === 0 ? '#fbbf24' : '#f0abfc';
      }
      showV5EventHoverCard(lbl, hitEl.getBoundingClientRect());
    });
    hitEl.addEventListener('mouseleave', () => {
      const colG = chartEl.querySelector<SVGGElement>(`.tl-col[data-idx="${idx}"]`);
      if (colG && colG.dataset.selected !== '1') {
        colG.querySelectorAll('rect.tl-bar-v5').forEach(r => r.setAttribute('opacity', '0.92'));
        colG.querySelectorAll('rect.tl-bar-v5-base').forEach(r => r.setAttribute('opacity', '0.58'));
        colG.querySelectorAll('g.tl-pin-milestone').forEach(r => r.setAttribute('opacity', '0.95'));
      }
      scheduleHideV5EventHoverCard(260);
    });
    hitEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      hideV5EventHoverCard();
      mainDragState = { startIdx: idx, curIdx: idx, buckets, padL, colStep, topY: v5Top, totBase };
      updateMainDragVisual();
    });
  });

  chartEl.querySelectorAll<SVGGElement>('.tl-ongoing-story').forEach(og => {
    const sid = Number(og.dataset.sid || '0');
    const st = mediaTimelineOngoing.find(x => x.story_id === sid);
    if (!st) return;

    og.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      e.preventDefault();
    });
    og.addEventListener('mouseenter', () => {
      if (readoutEl) {
        const tip = og.dataset.tip || '';
        readoutEl.textContent = tip;
        readoutEl.title = tip;
        readoutEl.style.color = '#5eead4';
      }
      const line = og.querySelector('.tl-ong-line');
      if (line) {
        line.setAttribute('opacity', '1');
        line.setAttribute('stroke-width', og.dataset.active === '1' ? '3.4' : '2.8');
      }
    });
    og.addEventListener('mouseleave', () => {
      const keepActive = og.dataset.active === '1';
      const line = og.querySelector('.tl-ong-line');
      if (line) {
        line.setAttribute('opacity', keepActive ? '1' : '0.88');
        line.setAttribute('stroke-width', keepActive ? '3.1' : '2.2');
      }
    });
    og.addEventListener('click', (e) => {
      e.stopPropagation();
      if (selectedOngoingStoryId === st.story_id) {
        selectedOngoingStoryId = null;
        closeOngoingStoryDrawer();
        renderMediaTimelineChart();
        return;
      }
      openOngoingStoryFromChart(st);
    });
  });

  chartEl.querySelectorAll<SVGGElement>('.tl-col').forEach(g => {
    g.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const idx = Number(g.dataset.idx || '0');
      mainDragState = { startIdx: idx, curIdx: idx, buckets, padL, colStep, topY: v5Top, totBase };
      updateMainDragVisual();
    });
    g.addEventListener('mouseenter', () => {
      if (mainDragState) {
        mainDragState.curIdx = Number(g.dataset.idx || '0');
        updateMainDragVisual();
        return;
      }
      const lbl = g.dataset.label || '';
      const tot = Number(g.dataset.total || '0');
      const enr = Number(g.dataset.enriched || '0');
      const feat = Number(g.dataset.featured || '0');
      const enrPct = g.dataset.enrPct || '0.0';
      const frSc = Number(g.dataset.faceScanned || '0');
      const frWf = Number(g.dataset.faceWithFaces || '0');
      const frNm = Number(g.dataset.faceNamed || '0');
      const frPct = g.dataset.frPct || '0.0';
      const v5Ev = Number(g.dataset.v5EvCnt || '0');
      const v5Ms = Number(g.dataset.v5MsCnt || '0');
      const v5TitlesStr = g.dataset.v5Titles || '';
      if (readoutEl) {
        const v5Bits: string[] = [];
        if (v5Ms > 0) v5Bits.push(`🚩 ${v5Ms}`);
        if (v5Ev > 0) v5Bits.push(`📖 ${v5Ev}`);
        const v5Part = v5Bits.length ? ` · ${v5Bits.join(' ')}${v5TitlesStr ? ` (${v5TitlesStr})` : ''}` : '';
        const msg = `${lbl} · Tot: ${tot.toLocaleString()} · Enr: ${enr.toLocaleString()} (${enrPct}%) · FR: ${frSc.toLocaleString()} (${frPct}% · 👥 ${frWf.toLocaleString()} · ✓ ${frNm.toLocaleString()}) · Feat: ${feat.toLocaleString()}${v5Part}`;
        readoutEl.textContent = msg;
        readoutEl.title = `${msg} · Click or drag across bars to select range`;
        readoutEl.style.color = '#e2e8f0';
      }
      g.querySelectorAll('rect.tl-bar-v5, g.tl-pin-milestone, rect.tl-bar-feat, rect.tl-bar-face-with, rect.tl-bar-face-named, rect.tl-bar-enr, rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', '1'));
      g.querySelectorAll('rect.tl-bar-v5-base').forEach(r => r.setAttribute('opacity', '0.95'));
      g.querySelectorAll('rect.tl-bar-face-scan').forEach(r => r.setAttribute('opacity', '0.62'));
    });
    g.addEventListener('mouseleave', () => {
      const keepBright = g.dataset.selected === '1';
      g.querySelectorAll('rect.tl-bar-v5').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-v5-base').forEach(r => r.setAttribute('opacity', keepBright ? '0.92' : '0.58'));
      g.querySelectorAll('g.tl-pin-milestone').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.95'));
      g.querySelectorAll('rect.tl-bar-feat').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-face-scan').forEach(r => r.setAttribute('opacity', keepBright ? '0.52' : '0.36'));
      g.querySelectorAll('rect.tl-bar-face-with').forEach(r => r.setAttribute('opacity', keepBright ? '0.95' : '0.82'));
      g.querySelectorAll('rect.tl-bar-face-named').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-enr').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.88'));
    });
  });
}
