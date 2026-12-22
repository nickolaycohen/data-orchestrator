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
import { clearV5EventPreviewCache, selectV5EventForPreview } from './v5EventAssetsPreview.ts';
import {
  closeOngoingStoryDrawer,
  openOngoingStoryDrawer,
  refreshActiveOngoingStoryDrawer,
} from './v5OngoingStoryDrawer.ts';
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
let selectedOngoingStoryId: number | null = null;
let v5HoverHideTimer: number | null = null;
let v5HoverActiveBucketLabel: string | null = null;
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

function cancelHideV5EventHoverCard(): void {
  if (v5HoverHideTimer !== null) {
    window.clearTimeout(v5HoverHideTimer);
    v5HoverHideTimer = null;
  }
}

function hideV5EventHoverCard(): void {
  cancelHideV5EventHoverCard();
  v5HoverActiveBucketLabel = null;
  const pop = document.getElementById('tl-v5-event-hover-popover');
  if (pop) {
    pop.remove();
  }
}

function scheduleHideV5EventHoverCard(delayMs = 260): void {
  cancelHideV5EventHoverCard();
  v5HoverHideTimer = window.setTimeout(() => {
    hideV5EventHoverCard();
  }, delayMs);
}

function getEventsForBucketLabel(label: string): TimelineV5EventSummary[] {
  if (!label || !mediaTimelineV5Events.length) return [];
  if (label.length === 4) {
    const prefix = `${label}-`;
    return mediaTimelineV5Events.filter(ev => ev.months.some(m => m.startsWith(prefix)));
  }
  return mediaTimelineV5Events.filter(ev => ev.months.includes(label));
}

function openOngoingStoryFromChart(st: TimelineOngoingV5Story): void {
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

function buildHoverV5EventCardHtml(ev: TimelineV5EventSummary, showClose: boolean): string {
  const isMilestone = ev.story_kind === 'milestone';
  const icon = isMilestone ? '🚩' : ev.story_kind === 'umbrella' ? '☂️' : '📅';
  const badgeCls = isMilestone ? 'badge-amber' : 'badge-green';
  const cardBorder = isMilestone ? 'rgba(245, 158, 11, 0.72)' : 'rgba(52, 211, 153, 0.65)';
  const cardBg = isMilestone ? 'rgba(28, 25, 23, 0.98)' : 'rgba(15, 23, 42, 0.98)';
  const thumbBorder = isMilestone ? 'rgba(251, 191, 36, 0.4)' : 'rgba(52, 211, 153, 0.35)';
  const thumbHtml = ev.cover_asset_id
    ? `<img src="/api/media/cleanup/thumbnail/${encodeURIComponent(ev.cover_asset_id)}" alt="" loading="lazy" style="width: 42px; height: 42px; object-fit: cover; border-radius: 4px; flex-shrink: 0; border: 1px solid ${thumbBorder};" />`
    : '';
  const dateRange = ev.date_min
    ? (ev.date_max && ev.date_max !== ev.date_min ? `${ev.date_min}..${ev.date_max}` : ev.date_min)
    : 'all time';
  const devBadge = ev.device_filter && ev.device_filter.length
    ? `<span class="badge badge-xs badge-cyan font-mono" title="Scoped to ${ev.device_filter.length} device/owner filter(s)">📱 ${ev.device_filter.length} dev</span>`
    : '';
  const closeBtn = showClose
    ? '<button type="button" class="btn btn-xs btn-icon" id="tl-v5-hover-close" title="Close v5 Event card" style="flex-shrink: 0;">✕</button>'
    : '';
  const zoomBtn = ev.date_min
    ? `<button type="button" class="btn btn-xs btn-outline tl-v5-hover-zoom" data-dmin="${escapeHtml(ev.date_min)}" data-dmax="${escapeHtml(ev.date_max || ev.date_min)}">🔍 Zoom Dates</button>`
    : '';
  const linkedOngoing = isMilestone
    ? mediaTimelineOngoing.filter(o => o.since_milestone_id === ev.story_id)
    : [];
  const ongoingChipsHtml = linkedOngoing.length
    ? `<div style="display: flex; align-items: center; gap: 0.28rem; flex-wrap: wrap;">${linkedOngoing
        .map(
          o =>
            `<button type="button" class="btn btn-xs btn-outline tl-v5-hover-ongoing" data-ong-sid="${o.story_id}" style="border-color: rgba(45, 212, 191, 0.55); color: #99f6e4; background: rgba(20, 184, 166, 0.12);" title="Open all assets in ongoing story '${escapeHtml(o.title)}'">💫 Ongoing: ${escapeHtml(o.title)} (${o.bound_assets_count})</button>`
        )
        .join('')}</div>`
    : '';
  const hasChildren =
    ev.story_kind === 'event' &&
    mediaTimelineV5Events.some(c => c.parent_story_id === ev.story_id);
  const parentBadge = hasChildren
    ? '<span class="badge badge-xs badge-purple font-mono">☂️ parent</span>'
    : '';
  const rawSnippet = (ev.rendered_story || '').trim();
  const snippet = rawSnippet.slice(0, 180);
  return `
    <div style="display: flex; flex-direction: column; gap: 0.4rem; padding: 0.65rem 0.72rem; border-radius: 8px; background: ${cardBg}; border: 1px solid ${cardBorder}; box-shadow: 0 12px 32px rgba(2, 6, 23, 0.85);">
      <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
        ${thumbHtml}
        <div style="min-width: 0; flex: 1;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.35rem;">
            <div style="font-size: 0.76rem; font-weight: 600; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(ev.title)}">${icon} ${escapeHtml(ev.title)}</div>
            ${closeBtn}
          </div>
          <div style="display: flex; align-items: center; gap: 0.28rem; flex-wrap: wrap; margin-top: 0.16rem;">
            <span class="badge badge-xs ${badgeCls} font-mono">v5 · ${escapeHtml(ev.story_kind)}</span>
            ${parentBadge}
            <span class="badge badge-xs badge-outline font-mono">${escapeHtml(dateRange)}</span>
            <span class="font-mono text-muted" style="font-size: 0.62rem;">🔗 ${ev.bound_assets_count || 0} bound</span>
            ${devBadge}
          </div>
        </div>
      </div>
      ${snippet ? `<div class="text-muted" style="font-size: 0.68rem; line-height: 1.38;">${escapeHtml(snippet)}${rawSnippet.length > 180 ? '…' : ''}</div>` : ''}
      ${ongoingChipsHtml}
      <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
        <button type="button" class="btn btn-xs btn-cyan tl-v5-hover-assets" data-sid="${ev.story_id}" data-dmin="${escapeHtml(ev.date_min || '')}" data-dmax="${escapeHtml(ev.date_max || ev.date_min || '')}" title="Expand &amp; preview all assets belonging to this v5 ${escapeHtml(ev.story_kind)}">🖼️ Assets</button>
        <button type="button" class="btn btn-xs btn-green tl-v5-hover-edit" data-sid="${ev.story_id}">✏️ Edit Story</button>
        ${zoomBtn}
      </div>
    </div>
  `;
}

function showV5EventHoverCard(bucketLabel: string, anchorRect: DOMRect): void {
  const rawEvents = getEventsForBucketLabel(bucketLabel);
  if (!rawEvents.length) return;
  showV5EventHoverCardForList(bucketLabel, rawEvents, bucketLabel, anchorRect);
}

function showV5EventHoverCardForList(
  hoverKey: string,
  rawEvents: TimelineV5EventSummary[],
  fallbackBucketLabel: string,
  anchorRect: DOMRect
): void {
  if (!rawEvents.length) return;
  cancelHideV5EventHoverCard();

  const parentIds = new Set<number>();
  mediaTimelineV5Events.forEach(ev => {
    if (ev.parent_story_id !== null && ev.parent_story_id > 0) parentIds.add(ev.parent_story_id);
  });
  const rankEvent = (ev: TimelineV5EventSummary): number => {
    if (ev.story_kind === 'milestone') return 0;
    const isParent = ev.story_kind === 'umbrella' || parentIds.has(ev.story_id);
    if (!isParent && (ev.bound_assets_count || 0) > 0) return 1;
    return 2;
  };
  const events = [...rawEvents].sort((a, b) => rankEvent(a) - rankEvent(b));

  let pop = document.getElementById('tl-v5-event-hover-popover');
  if (pop && v5HoverActiveBucketLabel === hoverKey) {
    return;
  }
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'tl-v5-event-hover-popover';
    pop.style.cssText = 'position: fixed; z-index: 1200; width: min(380px, calc(100vw - 24px)); max-height: 70vh; overflow-y: auto; display: flex; flex-direction: column; gap: 0.45rem; pointer-events: auto;';
    document.body.appendChild(pop);
    pop.addEventListener('mouseenter', cancelHideV5EventHoverCard);
    pop.addEventListener('mouseleave', () => scheduleHideV5EventHoverCard(220));
  }

  v5HoverActiveBucketLabel = hoverKey;
  pop.innerHTML = events.map((ev, i) => buildHoverV5EventCardHtml(ev, i === 0)).join('');

  // Position below bar (or above if near bottom viewport edge), clamped horizontally
  pop.style.left = '12px';
  pop.style.top = '12px';
  const popRect = pop.getBoundingClientRect();
  const popW = Math.max(240, popRect.width || 360);
  const popH = popRect.height || 160;
  const preferredTop = anchorRect.bottom + 8;
  const top = preferredTop + popH <= window.innerHeight - 12
    ? preferredTop
    : Math.max(12, anchorRect.top - popH - 8);
  const centeredLeft = anchorRect.left + anchorRect.width / 2 - popW / 2;
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, centeredLeft));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  pop.querySelector('#tl-v5-hover-close')?.addEventListener('click', (e) => {
    e.stopPropagation();
    hideV5EventHoverCard();
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-assets').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sid = Number(btn.dataset.sid || '0');
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      hideV5EventHoverCard();
      if (sid <= 0) return;
      selectV5EventForPreview(sid, true);
      if (dMin) {
        applyExactDateRange(dMin, dMax, false);
      } else {
        selectPeriodAndZoom(fallbackBucketLabel);
      }
      window.setTimeout(() => {
        document.getElementById('tl-v5-event-preview-host')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 160);
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-edit').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sid = Number(btn.dataset.sid || '0');
      hideV5EventHoverCard();
      if (sid > 0) {
        void openV5StoryEditorModal({ storyId: sid }, () => {
          void deps.onRefreshTimeline?.();
        });
      }
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-zoom').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      hideV5EventHoverCard();
      if (dMin) {
        applyExactDateRange(dMin, dMax, false);
      }
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-ongoing').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ongSid = Number(btn.dataset.ongSid || '0');
      const st = mediaTimelineOngoing.find(o => o.story_id === ongSid);
      hideV5EventHoverCard();
      if (st) {
        openOngoingStoryFromChart(st);
      }
    });
  });
}

function applyExactDateRange(d1: string, d2: string, keepParentDaily = false): void {
  const s = d1 <= d2 ? d1 : d2;
  const e = d1 <= d2 ? d2 : d1;
  hideV5EventHoverCard();
  selectedOngoingStoryId = null;
  closeOngoingStoryDrawer();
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
  configureTimelineDetailDrawer({
    getDeps: () => deps,
    getSelectedPeriodKey,
    getZoomYear: () => zoomYear,
    onApplyExactDateRange: applyExactDateRange,
    onSelectRangeAndUpdate: selectRangeAndUpdate,
    getV5TimelineEvents: () => mediaTimelineV5Events,
    showV5HoverCardForEvents: (hoverKey, events, fallbackPeriod, anchorRect) => {
      showV5EventHoverCardForList(hoverKey, events, fallbackPeriod, anchorRect);
    },
    scheduleHideV5HoverCard: (delayMs) => scheduleHideV5EventHoverCard(delayMs),
    hideV5HoverCard: () => hideV5EventHoverCard(),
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
    if (v5HoverActiveBucketLabel !== null) hideV5EventHoverCard();
  }, { passive: true });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && v5HoverActiveBucketLabel !== null) {
      hideV5EventHoverCard();
    }
  });
}

export function setMediaTimelineData(
  rows: TimelineRawRow[],
  ongoingStories?: TimelineOngoingV5Story[],
  v5Events?: TimelineV5EventSummary[]
): void {
  mediaTimelineRaw = Array.isArray(rows) ? rows : [];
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
  clearTimelineDetailCache();
  clearV5EventPreviewCache();
  renderMediaTimelineChart();
  if (selectedOngoingStoryId !== null) {
    refreshActiveOngoingStoryDrawer(mediaTimelineOngoing);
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

  clearTimelineDetailCache();
  clearV5EventPreviewCache();
  hideV5EventHoverCard();
  renderMediaTimelineChart();

  if (selectedOngoingStoryId !== null) {
    refreshActiveOngoingStoryDrawer(mediaTimelineOngoing);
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
  });

  const distinctV5Titles = new Set<string>();
  const bucketV5Stats = buckets.map(b => {
    const bucketV5 = getEventsForBucketLabel(b.label);
    const milestones = bucketV5.filter(e => e.story_kind === 'milestone');
    const regularEvents = bucketV5.filter(e => e.story_kind !== 'milestone');
    const boundEvents = regularEvents.filter(
      e => e.story_kind !== 'umbrella' && !parentStoryIds.has(e.story_id) && (e.bound_assets_count || 0) > 0
    );
    const baseEvents = regularEvents.filter(
      e => e.story_kind === 'umbrella' || parentStoryIds.has(e.story_id) || (e.bound_assets_count || 0) <= 0
    );
    const hasCatalog = mediaTimelineV5Events.length > 0;
    return {
      milestones,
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
  let fallbackV5Max = 0;
  let totalV5BoundAssets = 0;
  buckets.forEach((b, i) => {
    const st = bucketV5Stats[i];
    b.v5Titles.forEach(t => distinctV5Titles.add(t));
    st.regularEvents.forEach(e => distinctEventIds.add(e.story_id));
    st.boundEvents.forEach(e => distinctBoundEventIds.add(e.story_id));
    st.milestones.forEach(e => distinctMilestoneIds.add(e.story_id));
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
    if (totalMilestonesInView > 0) parts.push(`🚩 ${totalMilestonesInView}`);
    if (ongoingCnt > 0) parts.push(`💫 ${ongoingCnt}`);
    v5Pill.textContent = parts.join(' · ');
    v5Pill.title = [
      `${totalEventsInView} v5 Event(s)`,
      `${totalMilestonesInView} Milestone(s)`,
      `${ongoingCnt} Ongoing story line(s)`,
      totalV5BoundAssets > 0 ? `${totalV5BoundAssets.toLocaleString()} bound assets` : '',
    ].filter(Boolean).join(' · ');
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

  const v5Top = 12;
  const v5H = 34;
  const v5Base = v5Top + v5H;

  const ongoingRowH = 18;
  const ongoingTop = v5Base + 6;
  const ongoingH = visibleOngoing.length > 0 ? visibleOngoing.length * ongoingRowH + 4 : 0;
  const ongoingBase = ongoingTop + ongoingH;

  const featTop = ongoingH > 0 ? ongoingBase + 10 : 58;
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

  chartEl.innerHTML = `
    <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; min-width: 100%; user-select: none;">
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
      ${ongoingLinesSvg}
    </svg>
  `;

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
