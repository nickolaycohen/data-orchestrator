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
  type BucketV5Stats,
  buildTimelineChartSvg,
} from './timelineSvgRenderers.ts';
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
  const bucketV5Stats: BucketV5Stats[] = buckets.map(b => {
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

  const isYearMode = !zoomYear && mediaTimelineGranularity === 'year';
  const latestDataYm = mediaTimelineRaw[mediaTimelineRaw.length - 1]?.month || '';
  const todayYm = new Date().toISOString().slice(0, 7);
  const presentYm = latestDataYm > todayYm ? latestDataYm : todayYm;
  const presentKey = isYearMode ? presentYm.slice(0, 4) : presentYm;

  const { svgHtml, layout } = buildTimelineChartSvg({
    buckets,
    bucketV5Stats,
    mediaTimelineOngoing,
    mediaTimelineV5Events,
    canopyStoryIds,
    zoomYear,
    granularity: mediaTimelineGranularity,
    presentKey,
    selectedOngoingStoryId,
    selectedUmbrellaStoryId,
    totalBoundEventsInView,
    totalMilestonesInView,
    isBucketInSelection,
  });
  const { padL, colStep, v5Top, totBase } = layout;

  chartEl.innerHTML = svgHtml;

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
