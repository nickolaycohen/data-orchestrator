import {
  compareAssetsByPeopleRank,
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  upsertCandidateAssetMeta,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openV5StoryEditorModal } from './v5StoryModal.ts';
import {
  getV5TimelineEvents,
  hideV5EventHoverCard,
  scheduleHideV5EventHoverCard,
  showV5EventHoverCardForList,
} from './v5HoverPopover.ts';
import {
  clearV5EventPreviewCache,
  getSelectedV5PreviewStoryId,
  renderV5EventPreviewSectionHtml,
  resetV5EventPreviewSelection,
  selectV5EventForPreview,
  wireV5EventPreviewSection,
} from './v5EventAssetsPreview.ts';
import {
  type SwimlaneItem,
  type TimelineAssetCluster,
  type TimelineChartDeps,
  type TimelineDailyBucket,
  type TimelineDetailAsset,
  type TimelineDetailMoment,
  type TimelineDetailResponse,
  type TimelineV5EventSummary,
  type TimelineV5Story,
  addDaysIso,
  getEffectiveDateBounds,
  parseIsoMs,
  renderSwimlaneTimelinePlot,
} from './timelineSwimlane.ts';

export interface TimelineDrawerCallbacks {
  getDeps: () => TimelineChartDeps;
  getSelectedPeriodKey: () => string | null;
  getZoomYear: () => string | null;
  onApplyExactDateRange: (d1: string, d2: string, keepParentDaily: boolean) => void;
  onSelectRangeAndUpdate: (startLabel: string, endLabel: string, keepZoom: boolean) => void;
}

const MOMENT_PIPE_COLORS: Record<string, { bg: string; border: string; text: string }> = {
  v4: { bg: 'rgba(168, 85, 247, 0.24)', border: '#a855f7', text: '#e9d5ff' },
  v3: { bg: 'rgba(56, 189, 248, 0.22)', border: '#38bdf8', text: '#bae6fd' },
  v2: { bg: 'rgba(52, 211, 153, 0.22)', border: '#34d399', text: '#a7f3d0' },
  v1: { bg: 'rgba(148, 163, 184, 0.20)', border: '#94a3b8', text: '#e2e8f0' },
};

let callbacks!: TimelineDrawerCallbacks;
let isDetailOpen = false;
let detailLoadingPeriod: string | null = null;
let lastRenderedDetail: TimelineDetailResponse | null = null;
let selectedDayStart: string | null = null;
let selectedDayEnd: string | null = null;
let parentDailyContext: { periodKey: string; daily: TimelineDailyBucket[] } | null = null;
let selectedPerson: string | null = null;
let momentsCardsExpanded = false;
let activePopupMomentName: string | null = null;
let activePopupAnchorPct = 50;
let clusterGapHours = 0; // 0 = Auto
let clusterFilter: 'all' | 'unassigned' | 'assigned' = 'all';
let clustersSectionExpanded = false;
let spikesPanelExpanded = false;
let clustersCardsExpanded = false;
let activePopupClusterId: string | null = null;
let activePopupClusterAnchorPct = 50;
let activePopupV5StoryId: number | null = null;
let activePopupV5AnchorPct = 50;
let detailFilter: 'all' | 'featured' | 'enriched' | 'faces' | 'named' = 'all';
let detailSort: 'score' | 'people' = 'score';
const detailCache = new Map<string, TimelineDetailResponse>();

let dayDragState: {
  startIdx: number;
  curIdx: number;
  daily: TimelineDailyBucket[];
  step: number;
  svgH: number;
} | null = null;

export function configureTimelineDetailDrawer(cbs: TimelineDrawerCallbacks): void {
  callbacks = cbs;
}

export function isTimelineDetailOpen(): boolean {
  return isDetailOpen;
}

export function setTimelineDetailOpen(open: boolean): void {
  isDetailOpen = open;
}

export function clearTimelineDetailCache(): void {
  detailCache.clear();
}

export function getSelectedDayKey(): string | null {
  if (!selectedDayStart) return null;
  const end = selectedDayEnd || selectedDayStart;
  return selectedDayStart === end ? selectedDayStart : `${selectedDayStart}..${end}`;
}

export function setSelectedDayRange(start: string | null, end: string | null, keepParentDaily = false): void {
  selectedDayStart = start;
  selectedDayEnd = end;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  activePopupV5StoryId = null;
  if (!keepParentDaily) {
    parentDailyContext = null;
  }
}

export function resetTimelineDrawerSelection(): void {
  selectedDayStart = null;
  selectedDayEnd = null;
  parentDailyContext = null;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  activePopupV5StoryId = null;
}

function updateDayDragVisual(): void {
  if (!dayDragState) return;
  const lo = Math.min(dayDragState.startIdx, dayDragState.curIdx);
  const hi = Math.max(dayDragState.startIdx, dayDragState.curIdx);
  const overlay = document.getElementById('tl-day-drag-overlay');
  if (overlay) {
    const x = 8 + lo * dayDragState.step - 1;
    const w = Math.max(8, (hi - lo + 1) * dayDragState.step);
    overlay.setAttribute('x', String(x));
    overlay.setAttribute('width', String(w));
    overlay.setAttribute('opacity', '1');
  }
}

/** Finish any active drag/click on the Daily Breakdown mini-SVG. Returns true if handled. */
export function handleDayDragMouseUp(shiftKey: boolean): boolean {
  if (!dayDragState) return false;
  const drag = dayDragState;
  dayDragState = null;
  const overlay = document.getElementById('tl-day-drag-overlay');
  if (overlay) overlay.setAttribute('opacity', '0');
  const lo = Math.min(drag.startIdx, drag.curIdx);
  const hi = Math.max(drag.startIdx, drag.curIdx);
  const d1 = drag.daily[lo]?.day || '';
  const d2 = drag.daily[hi]?.day || '';
  if (!d1 || !d2) return true;

  if (!parentDailyContext && lastRenderedDetail?.daily?.length && lastRenderedDetail.summary?.period) {
    parentDailyContext = {
      periodKey: lastRenderedDetail.summary.period,
      daily: lastRenderedDetail.daily,
    };
  }

  if (hi > lo) {
    callbacks.onApplyExactDateRange(d1, d2, true);
  } else if (shiftKey && selectedDayStart) {
    const existingEnd = selectedDayEnd || selectedDayStart;
    const rStart = d1 < selectedDayStart ? d1 : selectedDayStart;
    const rEnd = d1 > existingEnd ? d1 : existingEnd;
    callbacks.onApplyExactDateRange(rStart, rEnd, true);
  } else if (selectedDayStart === d1 && selectedDayEnd === d1 && parentDailyContext) {
    const backKey = parentDailyContext.periodKey;
    resetTimelineDrawerSelection();
    const [bs, be] = backKey.includes('..') ? backKey.split('..', 2) : [backKey, backKey];
    callbacks.onSelectRangeAndUpdate(bs, be, bs.slice(0, 4) === be.slice(0, 4) && Boolean(callbacks.getZoomYear()));
  } else {
    callbacks.onApplyExactDateRange(d1, d1, true);
  }
  return true;
}

export async function loadAndRenderTimelineDetail(period: string): Promise<void> {
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (!detailEl) return;

  const cacheKey = `${period}|g=${clusterGapHours}`;
  const cached = detailCache.get(cacheKey);
  if (cached && cached.ok) {
    renderTimelineDetailDrawer(cached);
    return;
  }

  detailLoadingPeriod = cacheKey;
  detailEl.style.display = 'block';
  detailEl.innerHTML = `
    <div style="background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(56, 189, 248, 0.35); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem;">
      <div class="font-mono text-muted" style="font-size: 0.74rem;">⏳ Loading details for <strong>${escapeHtml(period)}</strong>...</div>
    </div>
  `;

  try {
    const gapParam = clusterGapHours > 0 ? `&cluster_gap_hours=${encodeURIComponent(String(clusterGapHours))}` : '';
    const res = await fetch(`/api/media/timeline/detail?period=${encodeURIComponent(period)}&limit=60${gapParam}`);
    const data: TimelineDetailResponse = await res.json();
    if (detailLoadingPeriod !== cacheKey || !isDetailOpen) return;
    if (!res.ok || !data.ok) {
      detailEl.innerHTML = `
        <div style="background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(248, 113, 113, 0.4); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span class="font-mono text-red" style="font-size: 0.74rem;">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>
            <button type="button" class="btn btn-xs btn-icon" id="tl-detail-close">✕</button>
          </div>
        </div>
      `;
      document.getElementById('tl-detail-close')?.addEventListener('click', closeTimelineDrawer);
      return;
    }
    detailCache.set(cacheKey, data);
    renderTimelineDetailDrawer(data);
  } catch (err: any) {
    if (detailLoadingPeriod !== cacheKey || !isDetailOpen) return;
    detailEl.innerHTML = `
      <div style="background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(248, 113, 113, 0.4); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <span class="font-mono text-red" style="font-size: 0.74rem;">❌ Failed loading timeline details: ${escapeHtml(err?.message || 'Unknown error')}</span>
          <button type="button" class="btn btn-xs btn-icon" id="tl-detail-close">✕</button>
        </div>
      </div>
    `;
    document.getElementById('tl-detail-close')?.addEventListener('click', closeTimelineDrawer);
  }
}

export function closeTimelineDrawer(): void {
  hideV5EventHoverCard();
  isDetailOpen = false;
  resetTimelineDrawerSelection();
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl) {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
  }
}

function renderDailyMiniSvg(daily: TimelineDailyBucket[]): {
  html: string;
  step: number;
  svgH: number;
  dayV5Map: Map<string, TimelineV5EventSummary[]>;
} {
  const dayV5Map = new Map<string, TimelineV5EventSummary[]>();
  if (!daily.length) return { html: '', step: 18, svgH: 62, dayV5Map };

  const v5Events = getV5TimelineEvents();
  const parentStoryIds = new Set<number>();
  v5Events.forEach(ev => {
    if (ev.parent_story_id !== null && ev.parent_story_id > 0) parentStoryIds.add(ev.parent_story_id);
  });

  let anyDayHasV5 = false;
  daily.forEach(d => {
    const matched = v5Events.filter(
      ev => ev.date_min && d.day >= ev.date_min && d.day <= (ev.date_max || ev.date_min)
    );
    if (matched.length) {
      dayV5Map.set(d.day, matched);
      anyDayHasV5 = true;
    }
  });

  const maxTot = Math.max(1, ...daily.map(d => d.total));
  const step = Math.max(18, Math.floor(820 / Math.max(1, daily.length)));
  const bw = Math.max(10, Math.floor(step * 0.65));
  const svgW = Math.max(480, daily.length * step + 16);
  const svgH = anyDayHasV5 ? 76 : 62;
  const base = anyDayHasV5 ? 58 : 44;

  const uniqueMonths = new Set(daily.map(d => d.day.slice(0, 7)));
  const multiMonth = uniqueMonths.size > 1;
  const dayKey = getSelectedDayKey();
  const selStart = selectedDayStart;
  const selEnd = selectedDayEnd || selectedDayStart;

  const selDayIndices: number[] = [];
  daily.forEach((d, idx) => {
    if (selStart && selEnd && d.day >= selStart && d.day <= selEnd) {
      selDayIndices.push(idx);
    }
  });
  const selSpanSvg = selDayIndices.length
    ? (() => {
        const lo = selDayIndices[0];
        const hi = selDayIndices[selDayIndices.length - 1];
        const rx = 8 + lo * step - 1;
        const rw = Math.max(8, (hi - lo + 1) * step);
        return `<rect x="${rx}" y="2" width="${rw}" height="${svgH - 2}" rx="2" fill="rgba(56, 189, 248, 0.22)" stroke="rgba(56, 189, 248, 0.65)" stroke-width="1" pointer-events="none" />`;
      })()
    : '';

  const v5GuideLineSvg = anyDayHasV5
    ? `<line x1="6" y1="14" x2="${svgW - 6}" y2="14" stroke="rgba(232, 121, 249, 0.22)" stroke-width="1" pointer-events="none" />`
    : '';

  const cols = daily.map((d, idx) => {
    const x = 8 + idx * step;
    const cx = x + bw / 2;
    const hTot = d.total > 0 ? Math.max(3, Math.round((d.total / maxTot) * 34)) : 0;
    const hEnr = d.enriched > 0 ? Math.max(3, Math.round((d.enriched / maxTot) * 34)) : 0;
    const hFace = (d.face_with_faces || 0) > 0 ? Math.max(3, Math.round(((d.face_with_faces || 0) / maxTot) * 34)) : 0;
    const hFeat = d.featured > 0 ? Math.max(3, Math.round((d.featured / maxTot) * 34)) : 0;
    const dayNum = d.day.slice(8, 10) || d.day;
    const showMonthPrefix = multiMonth && (idx === 0 || dayNum === '01');
    const lblText = showMonthPrefix ? `${d.day.slice(5, 7)}/${dayNum}` : dayNum;
    const isSel = Boolean(selStart && selEnd && d.day >= selStart && d.day <= selEnd);

    const dayEvents = dayV5Map.get(d.day) || [];
    const hasMs = dayEvents.some(e => e.story_kind === 'milestone');
    const hasBoundEv = dayEvents.some(
      e =>
        e.story_kind !== 'milestone' &&
        e.story_kind !== 'umbrella' &&
        !parentStoryIds.has(e.story_id) &&
        (e.bound_assets_count || 0) > 0
    );
    const hasBaseEv = dayEvents.some(
      e =>
        e.story_kind !== 'milestone' &&
        (e.story_kind === 'umbrella' || parentStoryIds.has(e.story_id) || (e.bound_assets_count || 0) <= 0)
    );
    const v5MarkSvg = anyDayHasV5
      ? (hasBaseEv ? `<rect x="${x - 1}" y="11" width="${step}" height="3" rx="1" fill="#c084fc" opacity="0.72" />` : '') +
        (hasBoundEv ? `<rect x="${x}" y="4" width="${bw}" height="10" rx="1.5" fill="#e879f9" opacity="0.95" />` : '') +
        (hasMs ? `<polygon points="${cx},3 ${cx + 4.5},8 ${cx},13 ${cx - 4.5},8" fill="#fbbf24" stroke="#0f172a" stroke-width="1" />` : '')
      : '';

    const v5TitleSuffix = dayEvents.length
      ? ` · v5: ${dayEvents.map(e => e.title).join(', ')}`
      : '';
    const dayTitle = `${d.day} · Total: ${d.total} · Enriched: ${d.enriched} · Featured: ${d.featured} · FR: ${d.face_scanned ?? 0} (👥 ${d.face_with_faces ?? 0}, ✓ ${d.face_named ?? 0})${v5TitleSuffix}`;
    return `
      <g class="tl-day-col" data-day-idx="${idx}" data-day="${escapeHtml(d.day)}" data-has-v5="${dayEvents.length > 0 ? '1' : '0'}" style="cursor: ${dayEvents.length > 0 ? 'pointer' : 'crosshair'};" title="${escapeHtml(dayTitle)}">
        <rect x="${x - 1}" y="2" width="${step}" height="${svgH - 2}" rx="2" fill="transparent" />
        ${v5MarkSvg}
        ${hTot > 0 ? `<rect x="${x}" y="${base - hTot}" width="${bw}" height="${hTot}" rx="1.5" fill="#818cf8" opacity="0.72" />` : ''}
        ${hEnr > 0 ? `<rect x="${x}" y="${base - hEnr}" width="${bw}" height="${hEnr}" rx="1.5" fill="#34d399" opacity="0.92" />` : ''}
        ${hFace > 0 ? `<rect x="${x}" y="${base - hFace}" width="${bw}" height="${hFace}" rx="1.5" fill="#38bdf8" opacity="0.88" />` : ''}
        ${hFeat > 0 ? `<rect x="${x}" y="${base - hFeat}" width="${bw}" height="${hFeat}" rx="1.5" fill="#fbbf24" opacity="0.96" />` : ''}
        <text x="${cx}" y="${base + 12}" text-anchor="middle" fill="${isSel ? '#38bdf8' : dayEvents.length > 0 ? '#f0abfc' : '#94a3b8'}" font-weight="${isSel || dayEvents.length > 0 ? '700' : '400'}" font-size="${showMonthPrefix ? '7.5' : '8.5'}" font-family="ui-monospace, monospace">${escapeHtml(lblText)}</text>
      </g>
    `;
  }).join('');

  const legendHint = anyDayHasV5
    ? ' · <span style="color:#e879f9;">▮ v5 Event</span> <span style="color:#fbbf24;">◆ Milestone</span> (hover day for card)'
    : '';

  return {
    step,
    svgH,
    dayV5Map,
    html: `
    <div style="margin-bottom: 0.65rem; padding: 0.45rem 0.55rem; border-radius: var(--radius-sm); background: rgba(2, 6, 23, 0.42); border: 1px solid var(--border-subtle); overflow-x: auto;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.3rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.68rem;">📆 Daily Breakdown — click, Shift+click, or drag across days to select a sub-month range${legendHint}</span>
        ${dayKey ? `<button type="button" class="btn btn-xs btn-outline" id="tl-clear-day-filter">Days: ${escapeHtml(dayKey)} ✕</button>` : ''}
      </div>
      <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; user-select: none;">
        ${selSpanSvg}
        ${v5GuideLineSvg}
        <rect id="tl-day-drag-overlay" x="0" y="2" width="0" height="${svgH - 2}" rx="2" fill="rgba(56, 189, 248, 0.28)" stroke="#38bdf8" stroke-width="1.2" opacity="0" pointer-events="none" />
        ${cols}
      </svg>
    </div>
  `,
  };
}

function renderMomentCardHtml(m: TimelineDetailMoment, isPopup = false): string {
  const pipeBadgeClass =
    m.pipeline_version === 'v4'
      ? 'badge-purple'
      : m.pipeline_version === 'v3'
        ? 'badge-cyan'
        : m.pipeline_version === 'v2'
          ? 'badge-green'
          : 'badge-outline';
  const folderChips = m.featured_folders.slice(0, 2).map(fp => `<span class="badge badge-xs badge-outline font-mono" style="color: #6ee7b7; border-color: rgba(52, 211, 153, 0.35);">${escapeHtml(fp)}</span>`).join('');
  const thumbHtml = m.cover_asset_id
    ? `<img src="/api/media/cleanup/thumbnail/${encodeURIComponent(m.cover_asset_id)}" alt="" loading="lazy" style="width: 44px; height: 44px; object-fit: cover; border-radius: 4px; flex-shrink: 0; border: 1px solid rgba(148,163,184,0.22);" />`
    : '';
  const sfBtn = m.shutterfly_url
    ? `<a href="${escapeHtml(m.shutterfly_url)}" target="_blank" rel="noopener" class="btn btn-xs btn-outline" style="text-decoration: none;">📸 Shutterfly ↗</a>`
    : '';
  const dateRangeLabel = m.date_min
    ? m.date_max && m.date_max !== m.date_min
      ? `${m.date_min}..${m.date_max}`
      : m.date_min
    : '';
  const dateChip = dateRangeLabel
    ? `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.6rem;">📆 ${escapeHtml(dateRangeLabel)}</span>`
    : '';
  const faceStatHtml = (m.face_with_faces_assets || 0) > 0
    ? ` · <span style="color: #38bdf8;" title="FR: ${m.face_scanned_assets || 0} scanned · ${m.face_with_faces_assets || 0} with faces · ${m.face_named_assets || 0} named">👥 ${m.face_with_faces_assets}</span>`
    : '';
  const zoomDatesBtn = isPopup && m.date_min
    ? `<button type="button" class="btn btn-xs btn-outline tl-moment-zoom-dates" data-dmin="${escapeHtml(m.date_min)}" data-dmax="${escapeHtml(m.date_max || m.date_min)}" title="Filter timeline to this Moment's exact date range">🔍 Zoom Dates</button>`
    : '';
  const closeBtn = isPopup
    ? `<button type="button" class="btn btn-xs btn-icon" id="tl-moment-popup-close" title="Close Moment popup" style="flex-shrink: 0;">✕</button>`
    : '';
  const cardStyle = isPopup
    ? 'display: flex; flex-direction: column; gap: 0.4rem; padding: 0.65rem 0.72rem; border-radius: 8px; background: rgba(15, 23, 42, 0.98); border: 1px solid rgba(56, 189, 248, 0.6); box-shadow: 0 12px 32px rgba(2, 6, 23, 0.85);'
    : 'display: flex; flex-direction: column; gap: 0.35rem; padding: 0.5rem 0.6rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid rgba(148, 163, 184, 0.18);';
  return `
    <div style="${cardStyle}">
      <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
        ${thumbHtml}
        <div style="min-width: 0; flex: 1;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.35rem;">
            <div style="font-size: 0.76rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(m.moment_name)}">${escapeHtml(m.moment_name)}</div>
            ${closeBtn}
          </div>
          <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap; margin-top: 0.18rem;">
            <span class="badge badge-xs badge-outline font-mono">${escapeHtml(m.memory_stage)}</span>
            <span class="badge badge-xs ${pipeBadgeClass} font-mono">${escapeHtml(m.pipeline_version)}</span>
            ${dateChip}
            <span class="font-mono text-muted" style="font-size: 0.64rem;">🌟 ${m.featured_assets} · ✨ ${m.enriched_assets}${faceStatHtml} · ${m.total_assets} tot · ${m.avg_score.toFixed(3)}</span>
          </div>
        </div>
      </div>
      ${folderChips ? `<div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">${folderChips}</div>` : ''}
      <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
        <button type="button" class="btn btn-xs btn-outline tl-moment-open-g" data-moment="${escapeHtml(m.moment_name)}">📂 Open in [G]</button>
        <button type="button" class="btn btn-xs btn-purple tl-moment-inspect" data-moment="${escapeHtml(m.moment_name)}">🏷️ Inspect / Tag</button>
        ${zoomDatesBtn}
        ${sfBtn}
      </div>
    </div>
  `;
}

function formatClusterTimeRange(c: TimelineAssetCluster): string {
  const t1 = c.start_utc.length >= 16 ? c.start_utc.slice(11, 16) : '';
  const t2 = c.end_utc.length >= 16 ? c.end_utc.slice(11, 16) : '';
  if (c.date_min === c.date_max) {
    return t1 && t2 && t1 !== t2 ? `${c.date_min} ${t1}–${t2}` : (t1 ? `${c.date_min} ${t1}` : c.date_min);
  }
  return `${c.date_min}..${c.date_max}`;
}

function getClusterStyle(c: TimelineAssetCluster): { bg: string; border: string; text: string; badgeCls: string; label: string } {
  if (c.is_unassigned) {
    return { bg: 'rgba(245, 158, 11, 0.22)', border: '#f59e0b', text: '#fde68a', badgeCls: 'badge-amber', label: '🟠 Unassigned' };
  }
  if (c.has_unassigned) {
    return { bg: 'rgba(99, 102, 241, 0.24)', border: '#818cf8', text: '#c7d2fe', badgeCls: 'badge-purple', label: '🟣 Partial' };
  }
  return { bg: 'rgba(16, 185, 129, 0.20)', border: '#10b981', text: '#a7f3d0', badgeCls: 'badge-green', label: '🟢 In Moment' };
}

function renderClusterCardHtml(c: TimelineAssetCluster, isPopup = false): string {
  const st = getClusterStyle(c);
  const timeLabel = formatClusterTimeRange(c);
  const thumbHtml = c.cover_asset_id
    ? `<img src="/api/media/cleanup/thumbnail/${encodeURIComponent(c.cover_asset_id)}" alt="" loading="lazy" style="width: 44px; height: 44px; object-fit: cover; border-radius: 4px; flex-shrink: 0; border: 1px solid rgba(148,163,184,0.22);" />`
    : '';
  const momentChips = c.assigned_moments
    .slice(0, 3)
    .map(mn => `<button type="button" class="badge badge-xs badge-outline font-mono tl-moment-open-g" data-moment="${escapeHtml(mn)}" style="cursor: pointer; color: #a7f3d0; border-color: rgba(16,185,129,0.4);" title="Open '${escapeHtml(mn)}' in [G]">📂 ${escapeHtml(mn)}</button>`)
    .join('');
  const faceNote = c.face_with_faces_assets > 0
    ? ` · <span style="color: #38bdf8;">👥 ${c.face_with_faces_assets}${c.face_named_assets > 0 ? ` (${c.face_named_assets} named)` : ''}</span>`
    : '';
  const closeBtn = isPopup
    ? `<button type="button" class="btn btn-xs btn-icon" id="tl-cluster-popup-close" title="Close Cluster popup" style="flex-shrink: 0;">✕</button>`
    : '';
  const cardStyle = isPopup
    ? 'display: flex; flex-direction: column; gap: 0.4rem; padding: 0.65rem 0.72rem; border-radius: 8px; background: rgba(15, 23, 42, 0.98); border: 1px solid rgba(245, 158, 11, 0.65); box-shadow: 0 12px 32px rgba(2, 6, 23, 0.85);'
    : 'display: flex; flex-direction: column; gap: 0.35rem; padding: 0.5rem 0.6rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid rgba(148, 163, 184, 0.18);';
  const unassNote = c.has_unassigned && !c.is_unassigned ? ` · ${c.unassigned_assets} unass.` : '';
  return `
    <div style="${cardStyle}">
      <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
        ${thumbHtml}
        <div style="min-width: 0; flex: 1;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.35rem;">
            <div class="font-mono" style="font-size: 0.74rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(timeLabel)}">${escapeHtml(timeLabel)}</div>
            ${closeBtn}
          </div>
          <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap; margin-top: 0.18rem;">
            <span class="badge badge-xs ${st.badgeCls} font-mono">${st.label}</span>
            <span class="badge badge-xs badge-outline font-mono">${c.total_assets} asset${c.total_assets === 1 ? '' : 's'}${unassNote}</span>
            <span class="font-mono text-muted" style="font-size: 0.63rem;">🌟 ${c.featured_assets} · ✨ ${c.enriched_assets}${faceNote} · ★ ${c.max_score.toFixed(3)} / ${c.avg_score.toFixed(3)}</span>
          </div>
        </div>
      </div>
      ${momentChips ? `<div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">${momentChips}</div>` : ''}
      <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
        <button type="button" class="btn btn-xs btn-cyan tl-cluster-select-period" data-dmin="${escapeHtml(c.date_min)}" data-dmax="${escapeHtml(c.date_max || c.date_min)}" title="Select this cluster's date range in the Timeline">🔍 Select Period</button>
        <button type="button" class="btn btn-xs btn-green tl-cluster-create-v5" data-cluster-id="${escapeHtml(c.cluster_id)}" title="Create a v5 Timeline Event using this cluster's UTC timeframe">📖 v5 Event</button>
        ${c.sample_assets.length
          ? `<button type="button" class="btn btn-xs btn-outline tl-cluster-preview" data-cluster-id="${escapeHtml(c.cluster_id)}" title="Preview top assets from this cluster">🖼️ Preview (${c.sample_assets.length})</button>`
          : ''}
      </div>
    </div>
  `;
}

function renderV5StoryCardHtml(st: TimelineV5Story, isPopup = false): string {
  const icon = st.story_kind === 'theme' ? '💫' : st.story_kind === 'milestone' ? '🚩' : st.story_kind === 'umbrella' ? '☂️' : '📅';
  const badgeCls = st.story_kind === 'theme' ? 'badge-purple' : st.story_kind === 'milestone' ? 'badge-amber' : 'badge-green';
  const thumbHtml = st.cover_asset_id
    ? `<img src="/api/media/cleanup/thumbnail/${encodeURIComponent(st.cover_asset_id)}" alt="" loading="lazy" style="width: 42px; height: 42px; object-fit: cover; border-radius: 4px; flex-shrink: 0; border: 1px solid rgba(52,211,153,0.35);" />`
    : '';
  const dateRange = st.date_min
    ? (st.date_max && st.date_max !== st.date_min ? `${st.date_min}..${st.date_max}` : st.date_min)
    : 'all time';
  const devBadge = st.device_filter && st.device_filter.length
    ? `<span class="badge badge-xs badge-cyan font-mono" title="Scoped to ${st.device_filter.length} device/owner filter(s)">📱 ${st.device_filter.length} dev</span>`
    : '';
  const closeBtn = isPopup
    ? '<button type="button" class="btn btn-xs btn-icon" id="tl-v5-popup-close" title="Close v5 Story popup" style="flex-shrink: 0;">✕</button>'
    : '';
  const zoomBtn = isPopup && st.date_min && st.story_kind !== 'theme'
    ? `<button type="button" class="btn btn-xs btn-outline tl-v5-zoom-dates" data-dmin="${escapeHtml(st.date_min)}" data-dmax="${escapeHtml(st.date_max || st.date_min)}">🔍 Zoom Dates</button>`
    : '';
  const cardStyle = isPopup
    ? 'display: flex; flex-direction: column; gap: 0.4rem; padding: 0.65rem 0.72rem; border-radius: 8px; background: rgba(15, 23, 42, 0.98); border: 1px solid rgba(52, 211, 153, 0.65); box-shadow: 0 12px 32px rgba(2, 6, 23, 0.85);'
    : 'display: flex; flex-direction: column; gap: 0.3rem; padding: 0.48rem 0.6rem; border-radius: var(--radius-sm); background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(52, 211, 153, 0.3);';
  const storySnippet = (st.rendered_story || st.narrative_template || '').slice(0, 140);
  return `
    <div style="${cardStyle}">
      <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
        ${thumbHtml}
        <div style="min-width: 0; flex: 1;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.35rem;">
            <div style="font-size: 0.76rem; font-weight: 600; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${icon} ${escapeHtml(st.title)}</div>
            ${closeBtn}
          </div>
          <div style="display: flex; align-items: center; gap: 0.28rem; flex-wrap: wrap; margin-top: 0.16rem;">
            <span class="badge badge-xs ${badgeCls} font-mono">v5 · ${escapeHtml(st.story_kind)}</span>
            <span class="badge badge-xs badge-outline font-mono">${escapeHtml(dateRange)}</span>
            <span class="font-mono text-muted" style="font-size: 0.62rem;">🔗 ${st.bound_assets_count || 0} bound</span>
            ${devBadge}
          </div>
        </div>
      </div>
      ${storySnippet ? `<div class="text-muted" style="font-size: 0.68rem; line-height: 1.38;">${escapeHtml(storySnippet)}${storySnippet.length >= 140 ? '…' : ''}</div>` : ''}
      <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
        <button type="button" class="btn btn-xs btn-cyan tl-v5-preview-assets" data-sid="${st.story_id}" title="Expand &amp; preview all assets belonging to this v5 Event">🖼️ Assets</button>
        <button type="button" class="btn btn-xs btn-green tl-v5-edit-story" data-sid="${st.story_id}">✏️ Edit Story</button>
        ${zoomBtn}
        <button type="button" class="btn btn-xs btn-red tl-v5-delete-story" data-sid="${st.story_id}" data-title="${escapeHtml(st.title)}" data-bound="${st.bound_assets_count || 0}" title="Delete this v5 Story (DB-only; All-Media untouched)">🗑️ Delete</button>
      </div>
    </div>
  `;
}

function buildV5StoriesSwimlaneHtml(stories: TimelineV5Story[], dStart: string, dEnd: string): string {
  const items: SwimlaneItem[] = stories.map(st => {
    const isMile = st.story_kind === 'milestone';
    const icon = isMile ? '🚩 ' : st.story_kind === 'umbrella' ? '☂️ ' : '📖 ';
    const label = `${icon}${st.title}`;
    return {
      id: String(st.story_id),
      dateMin: st.date_min || dStart,
      dateMax: st.date_max || st.date_min || dStart,
      label: label.length > 30 ? `${label.slice(0, 29)}…` : label,
      tooltip: `v5 ${st.story_kind}: ${st.title} · ${st.bound_assets_count || 0} bound · Click to edit`,
      bgColor: isMile ? 'rgba(245, 158, 11, 0.25)' : 'rgba(16, 185, 129, 0.26)',
      borderColor: isMile ? '#f59e0b' : '#10b981',
      textColor: isMile ? '#fde68a' : '#a7f3d0',
      hasFeaturedAccent: (st.featured_count || 0) > 0,
      isActive: activePopupV5StoryId === st.story_id,
      dataAttrName: 'data-v5-sid',
      pillClass: 'tl-v5-story-pill',
      minPillWidth: 72,
      maxEstLabelWidth: 205,
      fontSize: 9.5,
    };
  });
  const popupSt = activePopupV5StoryId !== null
    ? stories.find(x => x.story_id === activePopupV5StoryId) || null
    : null;
  return renderSwimlaneTimelinePlot({
    items,
    dStart,
    dEnd,
    popupHtml: popupSt ? renderV5StoryCardHtml(popupSt, true) : '',
    popupAnchorPct: activePopupV5AnchorPct,
    popupId: 'tl-v5-story-popup',
    popupMaxWidth: 380,
    gapPx: 6,
  });
}

function buildMomentsSwimlaneHtml(moments: TimelineDetailMoment[], dStart: string, dEnd: string): string {
  const sorted = [...moments].sort((a, b) => {
    const aStart = a.date_min || dStart;
    const bStart = b.date_min || dStart;
    if (aStart !== bStart) return aStart.localeCompare(bStart);
    const aDur = (parseIsoMs(a.date_max || aStart) || 0) - (parseIsoMs(aStart) || 0);
    const bDur = (parseIsoMs(b.date_max || bStart) || 0) - (parseIsoMs(bStart) || 0);
    return bDur - aDur;
  });

  const items: SwimlaneItem[] = sorted.map(m => {
    const colors = MOMENT_PIPE_COLORS[m.pipeline_version] || MOMENT_PIPE_COLORS.v1;
    const dateRangeTip = m.date_min
      ? (m.date_max && m.date_max !== m.date_min ? `${m.date_min}..${m.date_max}` : m.date_min)
      : '';
    const label = m.moment_name.length > 28 ? `${m.moment_name.slice(0, 27)}…` : m.moment_name;
    return {
      id: m.moment_name,
      dateMin: m.date_min || dStart,
      dateMax: m.date_max || m.date_min || dStart,
      label,
      tooltip: `${m.moment_name}${dateRangeTip ? ` · ${dateRangeTip}` : ''} · ${m.memory_stage} (${m.pipeline_version}) · ${m.total_assets} assets · 🌟 ${m.featured_assets} · avg ${m.avg_score.toFixed(3)} · Click for details`,
      bgColor: colors.bg,
      borderColor: colors.border,
      textColor: colors.text,
      hasFeaturedAccent: m.featured_assets > 0,
      isActive: activePopupMomentName === m.moment_name,
      dataAttrName: 'data-moment',
      pillClass: 'tl-moment-pill',
      minPillWidth: 66,
      maxEstLabelWidth: 190,
      fontSize: 9.5,
    };
  });

  const popupMoment = activePopupMomentName
    ? moments.find(m => m.moment_name === activePopupMomentName) || null
    : null;
  return renderSwimlaneTimelinePlot({
    items,
    dStart,
    dEnd,
    popupHtml: popupMoment ? renderMomentCardHtml(popupMoment, true) : '',
    popupAnchorPct: activePopupAnchorPct,
    popupId: 'tl-moment-popup',
    popupMaxWidth: 380,
    gapPx: 6,
  });
}

function buildClustersSwimlaneHtml(clusters: TimelineAssetCluster[], dStart: string, dEnd: string): string {
  const items: SwimlaneItem[] = clusters.map(c => {
    const st = getClusterStyle(c);
    const shortTag = c.assigned_moments.length > 0
      ? c.assigned_moments[0].slice(0, 14)
      : `${c.date_min.slice(5)}${c.start_utc.length >= 16 ? ` ${c.start_utc.slice(11, 16)}` : ''}`;
    const rawLbl = `${c.total_assets} · ${shortTag}`;
    const label = rawLbl.length > 22 ? `${rawLbl.slice(0, 21)}…` : rawLbl;
    return {
      id: c.cluster_id,
      dateMin: c.date_min,
      dateMax: c.date_max || c.date_min,
      label,
      tooltip: `${formatClusterTimeRange(c)} · ${c.total_assets} asset(s) (${c.unassigned_assets} unassigned) · 🌟 ${c.featured_assets} · 👥 ${c.face_with_faces_assets} · ★ max ${c.max_score.toFixed(3)}${c.assigned_moments.length ? ` · ${c.assigned_moments.join(', ')}` : ''} · Click for card`,
      bgColor: st.bg,
      borderColor: st.border,
      textColor: st.text,
      hasFeaturedAccent: c.featured_assets > 0,
      isActive: activePopupClusterId === c.cluster_id,
      dataAttrName: 'data-cluster-id',
      pillClass: 'tl-cluster-pill',
      minPillWidth: 58,
      maxEstLabelWidth: 165,
      fontSize: 9.2,
    };
  });

  const popupCluster = activePopupClusterId
    ? clusters.find(c => c.cluster_id === activePopupClusterId) || null
    : null;
  return renderSwimlaneTimelinePlot({
    items,
    dStart,
    dEnd,
    popupHtml: popupCluster ? renderClusterCardHtml(popupCluster, true) : '',
    popupAnchorPct: activePopupClusterAnchorPct,
    popupId: 'tl-cluster-popup',
    popupMaxWidth: 390,
    gapPx: 5,
  });
}

function renderAssetCardsHtml(assets: TimelineDetailAsset[], periodLabel: string): string {
  if (!assets.length) {
    return '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.35rem 0;">No Featured or Enriched assets match the current filter in this period.</div>';
  }
  return `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 0.45rem;">${assets
    .map(a => {
      const fc = a.face_count || 0;
      const people = a.recognized_people || [];
      const bd = computePeopleRankBreakdown(a);
      const rankTip = formatPeopleRankTooltip(a);
      const v5Stories = a.v5_stories || [];
      const isV5Bound = v5Stories.length > 0;
      const v5Tip = isV5Bound ? `Bound to: ${v5Stories.map(st => st.title).join(', ')}` : '';
      const statusBadges = [
        isV5Bound ? `<span class="badge badge-xs badge-green font-mono" title="${escapeHtml(v5Tip)}">🔗 Bound</span>` : '',
        a.is_featured ? '<span class="badge badge-xs badge-amber font-mono">🌟 Feat</span>' : '',
        a.is_enriched ? '<span class="badge badge-xs badge-green font-mono">✨ Enr</span>' : '',
      ].filter(Boolean).join('');
      const v5ThumbBadge = isV5Bound
        ? `<span class="font-mono" style="position: absolute; top: 4px; left: ${a.media_type === 'video' ? '28px' : '4px'}; padding: 0.06rem 0.28rem; border-radius: 4px; background: rgba(6, 78, 59, 0.92); border: 1px solid #34d399; color: #6ee7b7; font-size: 0.57rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);" title="${escapeHtml(v5Tip)}">🔗 Bound</span>`
        : '';
      const v5StoriesLine = isV5Bound
        ? `<div style="display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">${v5Stories
            .slice(0, 2)
            .map(
              st =>
                `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.57rem; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="Bound to v5 ${escapeHtml(st.story_kind)}: ${escapeHtml(st.title)}">${st.story_kind === 'theme' ? '💫' : '📖'} ${escapeHtml(st.title)}</span>`
            )
            .join('')}${v5Stories.length > 2 ? `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.54rem;">+${v5Stories.length - 2}</span>` : ''}</div>`
        : '';
      const cardBorder = isV5Bound ? 'rgba(52, 211, 153, 0.48)' : 'rgba(148, 163, 184, 0.16)';
      const faceThumbBadge = fc > 0
        ? `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; padding: 0.06rem 0.26rem; border-radius: 3px; background: rgba(2, 6, 23, 0.8); color: #38bdf8; font-size: 0.6rem; font-weight: 700;" title="${escapeHtml(rankTip)}">👥 ${fc}</span>`
        : '';
      const faceRankThumbBadge = bd.hasFaces
        ? `<span class="font-mono" style="position: absolute; bottom: 4px; left: 4px; padding: 0.08rem 0.28rem; border-radius: 3px; background: rgba(2, 6, 23, 0.82); color: #38bdf8; font-size: 0.64rem; font-weight: 700;" title="${escapeHtml(rankTip)}">👥 ${bd.peopleRankScore.toFixed(3)}</span>`
        : '';
      const faceRankLine = bd.hasFaces
        ? `<div class="font-mono" style="font-size: 0.64rem; color: #38bdf8; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(rankTip)}">👥 Rank ${bd.peopleRankScore.toFixed(4)} (${bd.delta >= 0 ? '+' : ''}${bd.delta.toFixed(3)})</div>`
        : '';
      const peopleLine = people.length
        ? `<div class="font-mono" style="font-size: 0.61rem; color: #38bdf8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(people.join(', '))}">👥 ${escapeHtml(people.join(', '))}</div>`
        : fc > 0
          ? `<div class="font-mono" style="font-size: 0.61rem; color: #7dd3fc; opacity: 0.85;">👤 ${fc} unnamed</div>`
          : '';
      const folderNote = a.featured_folders.length
        ? `<div class="font-mono" style="font-size: 0.61rem; color: #6ee7b7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.featured_folders.join(' | '))}">📁 ${escapeHtml(a.featured_folders[0])}</div>`
        : '';
      const momentBtn = a.moment_name
        ? `<button type="button" class="btn btn-xs btn-outline tl-asset-open-moment" data-moment="${escapeHtml(a.moment_name)}" style="max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left;" title="Open '${escapeHtml(a.moment_name)}' in [G]">📂 ${escapeHtml(a.moment_name)}</button>`
        : '';
      return `
        <div style="display: flex; flex-direction: column; gap: 0.32rem; padding: 0.42rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid ${cardBorder};">
          <div class="tl-asset-preview-trigger" data-asset-id="${escapeHtml(a.asset_id)}" style="position: relative; cursor: pointer; border-radius: 4px; overflow: hidden; aspect-ratio: 4/3; background: rgba(15, 23, 42, 0.8);" title="Click to preview ${escapeHtml(a.original_filename)}">
            <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
            ${v5ThumbBadge}
            ${faceRankThumbBadge}
            <span class="font-mono" style="position: absolute; bottom: 4px; right: 4px; padding: 0.08rem 0.28rem; border-radius: 3px; background: rgba(2, 6, 23, 0.78); color: #fbbf24; font-size: 0.64rem; font-weight: 700;">★ ${a.score_normalized.toFixed(3)}</span>
            ${faceThumbBadge}
            ${a.media_type === 'video' ? '<span class="font-mono" style="position: absolute; top: 4px; left: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2, 6, 23, 0.78); color: #cbd5e1; font-size: 0.6rem;">🎬</span>' : ''}
          </div>
          <div class="font-mono" style="font-size: 0.67rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; flex-wrap: wrap;">
            <span class="font-mono text-muted" style="font-size: 0.62rem;">${escapeHtml(a.day || periodLabel)}</span>
            <div style="display: flex; gap: 0.2rem;">${statusBadges}</div>
          </div>
          ${v5StoriesLine}
          ${faceRankLine}
          ${peopleLine}
          ${folderNote}
          ${momentBtn}
        </div>
      `;
    })
    .join('')}</div>`;
}

export function renderTimelineDetailDrawer(data: TimelineDetailResponse): void {
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (!detailEl || !data.summary) return;
  lastRenderedDetail = data;

  const s = data.summary;
  const dailyForBars = parentDailyContext?.daily?.length ? parentDailyContext.daily : (data.daily || []);
  const topPeople = data.top_people || [];
  const moments = data.moments || [];
  const allAssets = data.featured_assets || [];
  const { dStart, dEnd } = getEffectiveDateBounds(s);

  const frScanned = s.face_scanned || 0;
  const frWithFaces = s.face_with_faces || 0;
  const frNamed = s.face_named || 0;
  const totalFaces = s.total_faces || 0;
  const frPct = s.total > 0 ? ((frScanned / s.total) * 100).toFixed(1) : '0.0';

  const baseAssets = allAssets.filter(a => {
    if (!selectedPerson) return true;
    const target = selectedPerson.toLowerCase();
    return (a.recognized_people || []).some(p => (p || '').toLowerCase() === target);
  });
  const filteredAssets = baseAssets.filter(a => {
    if (detailFilter === 'featured') return a.is_featured;
    if (detailFilter === 'enriched') return a.is_enriched;
    if (detailFilter === 'faces') return (a.face_count || 0) > 0;
    if (detailFilter === 'named') return (a.named_face_count || 0) > 0;
    return true;
  });
  if (detailSort === 'people') {
    filteredAssets.sort((a, b) => compareAssetsByPeopleRank(a, b));
  }

  const featCnt = baseAssets.filter(a => a.is_featured).length;
  const enrCnt = baseAssets.filter(a => a.is_enriched).length;
  const facesCnt = baseAssets.filter(a => (a.face_count || 0) > 0).length;
  const namedCnt = baseAssets.filter(a => (a.named_face_count || 0) > 0).length;
  const allCnt = baseAssets.length;

  const topPeopleHtml = topPeople.length
    ? `
      <div style="margin-bottom: 0.65rem; padding: 0.45rem 0.55rem; border-radius: var(--radius-sm); background: rgba(2, 6, 23, 0.35); border: 1px solid rgba(56, 189, 248, 0.22);">
        <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
          <span class="font-mono text-muted" style="font-size: 0.68rem; font-weight: 600;">👥 Recognized People in ${escapeHtml(s.period)} (${topPeople.length}):</span>
          ${topPeople.map(p => {
            const isSel = selectedPerson && selectedPerson.toLowerCase() === p.name.toLowerCase();
            return `<button type="button" class="btn btn-xs ${isSel ? 'btn-cyan' : 'btn-outline'} tl-person-chip" data-person="${escapeHtml(p.name)}" style="font-size: 0.63rem; padding: 0.1rem 0.38rem;${isSel ? ' border-color: #38bdf8; color: #0f172a; background: #38bdf8; font-weight: 700;' : ' border-color: rgba(56, 189, 248, 0.35); color: #bae6fd;'}" title="Filter assets below to ${escapeHtml(p.name)}">${escapeHtml(p.name)} (${p.assets.toLocaleString()})</button>`;
          }).join('')}
          ${selectedPerson ? `<button type="button" class="btn btn-xs btn-outline" id="tl-clear-person-filter" style="font-size: 0.63rem; padding: 0.1rem 0.38rem;">Person: ${escapeHtml(selectedPerson)} ✕</button>` : ''}
        </div>
      </div>
    `
    : '';

  const allClusters = data.clusters || [];
  const totalClustersCount = data.total_clusters_count ?? allClusters.length;
  const effGapH = data.cluster_gap_hours ?? 6;
  const unassClustersCnt = allClusters.filter(c => c.has_unassigned).length;
  const assClustersCnt = allClusters.filter(c => !c.is_unassigned).length;
  const visibleClusters = allClusters.filter(c => {
    if (clusterFilter === 'unassigned') return c.has_unassigned;
    if (clusterFilter === 'assigned') return !c.is_unassigned;
    return true;
  });

  const v5Stories = data.v5_stories || [];
  const spikes = data.timestamp_spikes || [];
  const totalSpikeAssets = spikes.reduce((acc, sp) => acc + (sp.asset_count || 0), 0);
  const badDateHiddenCnt = data.bad_date_in_period_count || 0;
  const spikesBannerHtml =
    spikes.length || badDateHiddenCnt > 0
      ? `
        <div style="margin-bottom: 0.7rem; padding: 0.38rem 0.6rem; border-radius: var(--radius-sm); background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(251, 191, 36, 0.35); display: flex; flex-direction: column; gap: 0.32rem;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
            <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
              ${spikes.length
                ? `<span class="font-mono" style="font-size: 0.66rem; color: #fde68a;">⚠️ <strong>${spikes.length}</strong> exact-second spike${spikes.length === 1 ? '' : 's'} (<strong>${totalSpikeAssets.toLocaleString()}</strong> assets)</span>`
                : ''}
              ${badDateHiddenCnt > 0
                ? `<span class="font-mono" style="font-size: 0.64rem; color: #fcd34d;">📅⚠️ ${badDateHiddenCnt.toLocaleString()} bad-date hidden</span>`
                : ''}
            </div>
            <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
              ${spikes.length
                ? `<button type="button" class="btn btn-xs btn-amber" id="tl-toggle-spikes-panel" style="font-size: 0.61rem;">${spikesPanelExpanded ? '▴ Hide Spikes' : '▾ Show Spikes'}</button>`
                : ''}
              ${badDateHiddenCnt > 0
                ? '<button type="button" class="btn btn-xs btn-outline tl-open-bad-date-triage" style="font-size: 0.61rem;">Review Bad Date</button>'
                : ''}
            </div>
          </div>
          ${spikes.length && spikesPanelExpanded
            ? spikes
                .map(
                  (sp, i) => `
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; padding-top: 0.25rem; border-top: 1px solid rgba(251, 191, 36, 0.2);">
                      <div class="font-mono" style="font-size: 0.66rem; color: #fde68a; min-width: 0; flex: 1;">
                        ⚠️ <strong>${sp.asset_count.toLocaleString()}</strong> assets share <strong>${escapeHtml(sp.minute_utc)}</strong> (${sp.camera_count} cam${sp.camera_count === 1 ? '' : 's'})${sp.sample_filenames.length ? ` · <span class="text-muted">${escapeHtml(sp.sample_filenames.slice(0, 3).join(', '))}</span>` : ''}
                      </div>
                      <button type="button" class="btn btn-xs btn-amber tl-mark-spike-bad-date" data-spike-idx="${i}">📅⚠️ Mark all ${sp.asset_count} Bad Date</button>
                    </div>
                  `
                )
                .join('')
            : ''}
        </div>
      `
      : '';
  const v5TemporalStories = v5Stories.filter(st => st.story_kind !== 'theme' && st.timeline_significance !== 'low' && st.date_min);
  const v5ThemeStories = v5Stories.filter(st => st.story_kind === 'theme' || st.timeline_significance === 'low' || !st.date_min);
  const v5TemporalHtml = v5TemporalStories.length ? buildV5StoriesSwimlaneHtml(v5TemporalStories, dStart, dEnd) : '';
  const v5ThemesHtml = v5ThemeStories.length
    ? `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 0.4rem; margin-top: 0.4rem;">${v5ThemeStories.map(st => renderV5StoryCardHtml(st, false)).join('')}</div>`
    : '';
  const v5SectionHtml = `
    <div style="margin-bottom: 0.7rem; padding: 0.5rem 0.6rem; border-radius: var(--radius-sm); background: rgba(16, 185, 129, 0.04); border: 1px solid rgba(52, 211, 153, 0.24);">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: ${v5Stories.length ? '0.35rem' : '0'};">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <span class="font-mono" style="font-size: 0.7rem; font-weight: 600; color: #a7f3d0;">📖 v5 Timeline Stories &amp; Themes (${v5Stories.length})</span>
          <span class="font-mono text-muted" style="font-size: 0.61rem;">DB-only · UTC bounds · ${v5TemporalStories.length} event/milestone · ${v5ThemeStories.length} ongoing theme</span>
        </div>
        <button type="button" class="btn btn-xs btn-green" id="tl-btn-new-v5-event" title="Create a new v5 Timeline Event or Ongoing Theme for ${escapeHtml(s.period)}">➕ New v5 Event / Theme</button>
      </div>
      ${v5TemporalHtml}
      ${v5ThemesHtml}
    </div>
  `;

  const momentsPlotHtml = moments.length
    ? buildMomentsSwimlaneHtml(moments, dStart, dEnd)
    : '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.25rem 0;">No Moments tagged in this period.</div>';
  const momentsCardsHtml = moments.length && momentsCardsExpanded
    ? `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.45rem; margin-top: 0.5rem;">${moments.map(m => renderMomentCardHtml(m, false)).join('')}</div>`
    : '';

  const clustersSectionHtml = !clustersSectionExpanded
    ? `
      <div style="margin-bottom: 0.7rem; padding: 0.44rem 0.65rem; border-radius: var(--radius-sm); background: rgba(15, 23, 42, 0.45); border: 1px solid rgba(148, 163, 184, 0.2); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <span class="font-mono text-muted" style="font-size: 0.7rem; font-weight: 600;">🗂️ Asset Clusters in ${escapeHtml(s.period)} (${visibleClusters.length}${totalClustersCount > allClusters.length ? ` of ${totalClustersCount}` : ''})</span>
          <span class="font-mono text-muted" style="font-size: 0.62rem;">🟠 ${unassClustersCnt} unassigned · 🟢 ${assClustersCnt} in moment · Gap: ${effGapH}h</span>
        </div>
        <button type="button" class="btn btn-xs btn-outline" id="tl-toggle-clusters-section">▾ Expand Clusters</button>
      </div>
    `
    : (() => {
        const clustersPlotHtml = visibleClusters.length
          ? buildClustersSwimlaneHtml(visibleClusters, dStart, dEnd)
          : '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.25rem 0;">No asset clusters match the current filter in this period.</div>';
        const clustersCardsHtml = visibleClusters.length && clustersCardsExpanded
          ? `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.45rem; margin-top: 0.5rem;">${visibleClusters.map(c => renderClusterCardHtml(c, false)).join('')}</div>`
          : '';
        return `
      <div style="margin-bottom: 0.7rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.35rem;">
          <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
            <span class="font-mono text-muted" style="font-size: 0.7rem; font-weight: 600;">🗂️ Asset Clusters in ${escapeHtml(s.period)} (${visibleClusters.length}${totalClustersCount > allClusters.length ? ` of ${totalClustersCount}` : ''})</span>
            <span class="font-mono text-muted" style="font-size: 0.61rem; display: inline-flex; align-items: center; gap: 0.35rem;">
              <span style="color: #fde68a;">● Unassigned</span>
              <span style="color: #a7f3d0;">● In Moment</span>
              <span style="color: #c7d2fe;">● Partial</span>
              <span style="color: #94a3b8;">· Gap: ${effGapH}h</span>
            </span>
          </div>
          <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
            <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;">
              <button type="button" class="cleanup-preview-sort-btn tl-cluster-filter-btn ${clusterFilter === 'all' ? 'active' : ''}" data-cl-filter="all">All (${allClusters.length})</button>
              <button type="button" class="cleanup-preview-sort-btn tl-cluster-filter-btn ${clusterFilter === 'unassigned' ? 'active' : ''}" data-cl-filter="unassigned">🟠 Unassigned (${unassClustersCnt})</button>
              <button type="button" class="cleanup-preview-sort-btn tl-cluster-filter-btn ${clusterFilter === 'assigned' ? 'active' : ''}" data-cl-filter="assigned">🟢 In Moment (${assClustersCnt})</button>
            </div>
            <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;" title="Time gap separating consecutive assets into clusters">
              ${[0, 2, 6, 12, 24, 48].map(gVal => `<button type="button" class="cleanup-preview-sort-btn tl-cluster-gap-btn ${clusterGapHours === gVal ? 'active' : ''}" data-cl-gap="${gVal}">${gVal === 0 ? 'Auto' : `${gVal}h`}</button>`).join('')}
            </div>
            ${visibleClusters.length
              ? `<button type="button" class="btn btn-xs btn-outline" id="tl-toggle-clusters-cards">${clustersCardsExpanded ? '▴ Collapse Cards' : `▾ Expand Cards (${visibleClusters.length})`}</button>`
              : ''}
            <button type="button" class="btn btn-xs btn-outline" id="tl-toggle-clusters-section">▴ Collapse</button>
          </div>
        </div>
        ${clustersPlotHtml}
        ${clustersCardsHtml}
      </div>
        `;
      })();

  const dailyRendered = renderDailyMiniSvg(dailyForBars);
  detailEl.style.display = 'block';
  detailEl.innerHTML = `
    <div style="background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(56, 189, 248, 0.35); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.5rem;">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <strong style="font-size: 0.82rem; color: #f8fafc;">📅 ${escapeHtml(s.period)} Breakdown</strong>
          <span class="badge badge-xs badge-purple font-mono">Total: ${s.total.toLocaleString()}</span>
          <span class="badge badge-xs badge-green font-mono">Enriched: ${s.enriched.toLocaleString()}</span>
          <span class="badge badge-xs badge-amber font-mono">Featured: ${s.featured.toLocaleString()}</span>
          <span class="badge badge-xs badge-cyan font-mono" title="Total faces detected: ${totalFaces.toLocaleString()}">👥 FR: ${frScanned.toLocaleString()} (${frPct}%) · ${frWithFaces.toLocaleString()} w/ faces · ${frNamed.toLocaleString()} named</span>
          <span class="badge badge-xs badge-outline font-mono">Moments: ${s.moments_count.toLocaleString()}</span>
          <span class="badge badge-xs badge-outline font-mono">Avg Score: ${s.avg_score.toFixed(4)}</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.35rem; flex-shrink: 0; flex-wrap: nowrap;">
          <button type="button" class="btn btn-xs btn-green" id="tl-header-new-v5" title="Create a new v5 Event, Milestone, or Ongoing Theme for this range">📖 + v5 Story</button>
          <button type="button" class="btn btn-xs btn-outline" id="tl-detail-close" title="Close period details">✕ Close</button>
        </div>
      </div>

      <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.6rem; font-size: 0.68rem;">
        <span class="font-mono text-muted">📆 Range:</span>
        <input type="date" id="tl-range-start" value="${escapeHtml(dStart)}" class="font-mono" style="background: rgba(2, 6, 23, 0.75); color: #e2e8f0; border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 4px; padding: 0.14rem 0.35rem; font-size: 0.67rem;" />
        <span class="font-mono text-muted">to</span>
        <input type="date" id="tl-range-end" value="${escapeHtml(dEnd)}" class="font-mono" style="background: rgba(2, 6, 23, 0.75); color: #e2e8f0; border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 4px; padding: 0.14rem 0.35rem; font-size: 0.67rem;" />
        <button type="button" class="btn btn-xs btn-cyan" id="tl-range-apply">Apply</button>
        <div class="cleanup-filter-group" style="padding: 0.08rem 0.18rem;" title="Quick span ending on the selected end date">
          <button type="button" class="cleanup-preview-sort-btn tl-range-preset-btn" data-days="7">7d</button>
          <button type="button" class="cleanup-preview-sort-btn tl-range-preset-btn" data-days="14">14d</button>
          <button type="button" class="cleanup-preview-sort-btn tl-range-preset-btn" data-days="30">30d</button>
          <button type="button" class="cleanup-preview-sort-btn tl-range-preset-btn" data-days="90">90d</button>
        </div>
        <span class="font-mono text-muted" style="font-size: 0.64rem;">(or drag across bars above / days below · Shift+click to extend)</span>
      </div>

      ${dailyRendered.html}
      ${spikesBannerHtml}
      ${topPeopleHtml}
      ${v5SectionHtml}

      <div style="margin-bottom: 0.7rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.35rem;">
          <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
            <span class="font-mono text-muted" style="font-size: 0.7rem; font-weight: 600;">🧩 Moments in ${escapeHtml(s.period)} (${moments.length})</span>
            ${moments.length
              ? `<span class="font-mono text-muted" style="font-size: 0.61rem; display: inline-flex; align-items: center; gap: 0.35rem;">
                   <span style="color: #e9d5ff;">● v4</span>
                   <span style="color: #bae6fd;">● v3</span>
                   <span style="color: #a7f3d0;">● v2</span>
                   <span style="color: #cbd5e1;">● v1</span>
                   <span style="color: #fbbf24;">▮ Featured</span>
                   <span>· Click bar for card</span>
                 </span>`
              : ''}
          </div>
          ${moments.length
            ? `<button type="button" class="btn btn-xs btn-outline" id="tl-toggle-moments-cards">${momentsCardsExpanded ? '▴ Collapse Cards' : `▾ Expand Cards (${moments.length})`}</button>`
            : ''}
        </div>
        ${momentsPlotHtml}
        ${momentsCardsHtml}
      </div>

      ${renderV5EventPreviewSectionHtml(v5Stories)}

      ${clustersSectionHtml}

      <div>
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.4rem;">
          <span class="font-mono text-muted" style="font-size: 0.7rem; font-weight: 600;">🌟 Featured &amp; Enriched Assets (${filteredAssets.length})</span>
          <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
            <div class="cleanup-filter-group" style="padding: 0.1rem 0.22rem;">
              <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'all' ? 'active' : ''}" data-tl-filter="all">All (${allCnt})</button>
              <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'featured' ? 'active' : ''}" data-tl-filter="featured">🌟 Featured (${featCnt})</button>
              <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'enriched' ? 'active' : ''}" data-tl-filter="enriched">✨ Enriched (${enrCnt})</button>
              <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'faces' ? 'active' : ''}" data-tl-filter="faces">👥 Faces (${facesCnt})</button>
              <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'named' ? 'active' : ''}" data-tl-filter="named">✓ Named (${namedCnt})</button>
            </div>
            <div class="cleanup-filter-group" style="padding: 0.1rem 0.22rem;" title="Sort assets by AI Score or People Rank">
              <button type="button" class="cleanup-preview-sort-btn tl-asset-sort-btn ${detailSort === 'score' ? 'active' : ''}" data-tl-sort="score">★ Score</button>
              <button type="button" class="cleanup-preview-sort-btn tl-asset-sort-btn ${detailSort === 'people' ? 'active' : ''}" data-tl-sort="people">👥 People</button>
            </div>
          </div>
        </div>
        ${renderAssetCardsHtml(filteredAssets, s.period)}
      </div>
    </div>
  `;

  wireDrawerEvents(detailEl, data, allClusters, filteredAssets, dailyForBars, dailyRendered, dEnd, s.period);
}

function wireDrawerEvents(
  detailEl: HTMLElement,
  data: TimelineDetailResponse,
  allClusters: TimelineAssetCluster[],
  filteredAssets: TimelineDetailAsset[],
  dailyForBars: TimelineDailyBucket[],
  dailyRendered: { step: number; svgH: number; dayV5Map: Map<string, TimelineV5EventSummary[]> },
  dEnd: string,
  periodLabel: string
): void {
  const deps = callbacks.getDeps();

  document.getElementById('tl-detail-close')?.addEventListener('click', closeTimelineDrawer);
  const triggerCustomDateRange = () => {
    const rs = ((document.getElementById('tl-range-start') as HTMLInputElement | null)?.value || '').trim();
    const re = ((document.getElementById('tl-range-end') as HTMLInputElement | null)?.value || '').trim();
    if (!rs && !re) return;
    callbacks.onApplyExactDateRange(rs || re, re || rs, false);
  };
  document.getElementById('tl-range-apply')?.addEventListener('click', triggerCustomDateRange);
  ['tl-range-start', 'tl-range-end'].forEach(id => {
    document.getElementById(id)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerCustomDateRange();
      }
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-range-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const days = Number(btn.dataset.days || '7');
      const anchor = ((document.getElementById('tl-range-end') as HTMLInputElement | null)?.value || dEnd || '').trim();
      if (!anchor || anchor.length !== 10) return;
      callbacks.onApplyExactDateRange(addDaysIso(anchor, -(Math.max(1, days) - 1)), anchor, false);
    });
  });
  document.getElementById('tl-clear-day-filter')?.addEventListener('click', () => {
    const backKey = parentDailyContext?.periodKey;
    resetTimelineDrawerSelection();
    if (backKey) {
      const [bs, be] = backKey.includes('..') ? backKey.split('..', 2) : [backKey, backKey];
      callbacks.onSelectRangeAndUpdate(bs, be, bs.slice(0, 4) === be.slice(0, 4) && Boolean(callbacks.getZoomYear()));
    } else {
      renderTimelineDetailDrawer(data);
    }
  });
  document.getElementById('tl-clear-person-filter')?.addEventListener('click', () => {
    selectedPerson = null;
    renderTimelineDetailDrawer(data);
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-person-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.person || '';
      selectedPerson = selectedPerson && selectedPerson.toLowerCase() === p.toLowerCase() ? null : p;
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<SVGGElement>('.tl-day-col').forEach(dayEl => {
    const dayIso = dayEl.dataset.day || '';
    dayEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      hideV5EventHoverCard();
      const idx = Number(dayEl.dataset.dayIdx || '0');
      dayDragState = { startIdx: idx, curIdx: idx, daily: dailyForBars, step: dailyRendered.step, svgH: dailyRendered.svgH };
      updateDayDragVisual();
    });
    dayEl.addEventListener('mouseenter', () => {
      if (dayDragState) {
        dayDragState.curIdx = Number(dayEl.dataset.dayIdx || '0');
        updateDayDragVisual();
        return;
      }
      const evList = dailyRendered.dayV5Map.get(dayIso);
      if (evList && evList.length > 0) {
        showV5EventHoverCardForList(
          `day:${dayIso}`,
          evList,
          dayIso,
          dayEl.getBoundingClientRect()
        );
      }
    });
    dayEl.addEventListener('mouseleave', () => {
      if (dayEl.dataset.hasV5 === '1') {
        scheduleHideV5EventHoverCard(260);
      }
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-asset-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      detailFilter = (btn.dataset.tlFilter || 'all') as 'all' | 'featured' | 'enriched' | 'faces' | 'named';
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-asset-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      detailSort = (btn.dataset.tlSort || 'score') as 'score' | 'people';
      renderTimelineDetailDrawer(data);
    });
  });
  document.getElementById('tl-toggle-clusters-section')?.addEventListener('click', () => {
    clustersSectionExpanded = !clustersSectionExpanded;
    if (!clustersSectionExpanded) activePopupClusterId = null;
    renderTimelineDetailDrawer(data);
  });
  document.getElementById('tl-toggle-clusters-cards')?.addEventListener('click', () => {
    clustersCardsExpanded = !clustersCardsExpanded;
    renderTimelineDetailDrawer(data);
  });
  document.getElementById('tl-cluster-popup-close')?.addEventListener('click', () => {
    activePopupClusterId = null;
    renderTimelineDetailDrawer(data);
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-cluster-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      clusterFilter = (btn.dataset.clFilter || 'all') as 'all' | 'unassigned' | 'assigned';
      activePopupClusterId = null;
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-cluster-gap-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextGap = Number(btn.dataset.clGap || '0');
      if (nextGap === clusterGapHours) return;
      clusterGapHours = nextGap;
      activePopupClusterId = null;
      const key = callbacks.getSelectedPeriodKey() || periodLabel;
      if (key) void loadAndRenderTimelineDetail(key);
    });
  });
  detailEl.querySelectorAll<SVGGElement>('.tl-cluster-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      const cid = pill.dataset.clusterId || '';
      const pct = Number(pill.dataset.anchorPct || '50');
      if (activePopupClusterId === cid) {
        activePopupClusterId = null;
      } else {
        activePopupClusterId = cid;
        activePopupClusterAnchorPct = Number.isNaN(pct) ? 50 : pct;
      }
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-cluster-select-period').forEach(btn => {
    btn.addEventListener('click', () => {
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      if (dMin) {
        activePopupClusterId = null;
        callbacks.onApplyExactDateRange(dMin, dMax, false);
      }
    });
  });
  const reloadAfterV5Mutation = () => {
    clearTimelineDetailCache();
    clearV5EventPreviewCache();
    void callbacks.getDeps().onRefreshTimeline?.();
    const key = callbacks.getSelectedPeriodKey() || periodLabel;
    if (key) void loadAndRenderTimelineDetail(key);
  };
  wireV5EventPreviewSection(data.v5_stories || [], {
    onMutated: reloadAfterV5Mutation,
    onEditStory: (storyId: number) => {
      void openV5StoryEditorModal({ storyId }, reloadAfterV5Mutation);
    },
  });
  const openNewV5ForCurrentRange = () => {
    const bounds = data.summary ? getEffectiveDateBounds(data.summary) : { dStart: '', dEnd: '' };
    void openV5StoryEditorModal(
      {
        defaultKind: 'event',
        defaultSignificance: 'high',
        defaultStartUtc: bounds.dStart ? `${bounds.dStart} 00:00:00` : '',
        defaultEndUtc: bounds.dEnd ? `${bounds.dEnd} 23:59:59` : '',
      },
      reloadAfterV5Mutation
    );
  };
  document.getElementById('tl-header-new-v5')?.addEventListener('click', openNewV5ForCurrentRange);
  document.getElementById('tl-btn-new-v5-event')?.addEventListener('click', openNewV5ForCurrentRange);
  document.getElementById('tl-toggle-spikes-panel')?.addEventListener('click', () => {
    spikesPanelExpanded = !spikesPanelExpanded;
    renderTimelineDetailDrawer(data);
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-open-bad-date-triage').forEach(btn => {
    btn.addEventListener('click', () => {
      void callbacks.getDeps().onOpenBadDateTriage?.();
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-mark-spike-bad-date').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.spikeIdx ?? '-1');
      const sp = (data.timestamp_spikes || [])[idx];
      if (!sp || !sp.asset_ids.length) return;
      if (!window.confirm(`Mark all ${sp.asset_count} assets at ${sp.minute_utc} UTC as Incorrect Date?\n\nThey will be hidden from Top Assets, Timeline, and v5 range previews until restored.`)) return;
      btn.disabled = true;
      btn.textContent = '⏳ Marking...';
      try {
        const res = await fetch('/api/media/v5/date-overrides/mark', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            asset_ids: sp.asset_ids,
            date_status: 'incorrect_unknown',
            reason: `Timestamp spike ${sp.minute_utc}`,
          }),
        });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          window.alert(`Failed: ${d?.error || `HTTP ${res.status}`}`);
          btn.disabled = false;
          btn.textContent = `📅⚠️ Mark all ${sp.asset_count} Bad Date`;
          return;
        }
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        reloadAfterV5Mutation();
      } catch (err: any) {
        window.alert(`Network error: ${err?.message || 'Unknown error'}`);
        btn.disabled = false;
        btn.textContent = `📅⚠️ Mark all ${sp.asset_count} Bad Date`;
      }
    });
  });
  document.getElementById('tl-v5-popup-close')?.addEventListener('click', () => {
    activePopupV5StoryId = null;
    renderTimelineDetailDrawer(data);
  });
  detailEl.querySelectorAll<SVGGElement>('.tl-v5-story-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      const sid = Number(pill.dataset.v5Sid || '0');
      const pct = Number(pill.dataset.anchorPct || '50');
      if (activePopupV5StoryId === sid) {
        activePopupV5StoryId = null;
      } else {
        activePopupV5StoryId = sid;
        activePopupV5AnchorPct = Number.isNaN(pct) ? 50 : pct;
        if (sid > 0) selectV5EventForPreview(sid, true);
      }
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-v5-preview-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      if (sid <= 0) return;
      selectV5EventForPreview(sid, true);
      renderTimelineDetailDrawer(data);
      window.setTimeout(() => {
        document.getElementById('tl-v5-event-preview-host')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 40);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-v5-edit-story').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      if (sid > 0) void openV5StoryEditorModal({ storyId: sid }, reloadAfterV5Mutation);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-v5-delete-story').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const sid = Number(btn.dataset.sid || '0');
      const title = btn.dataset.title || `Story #${sid}`;
      const boundCnt = Number(btn.dataset.bound || '0');
      if (sid <= 0) return;
      if (!window.confirm(`Delete v5 Story "${title}" (#${sid}, ${boundCnt} bound asset${boundCnt === 1 ? '' : 's'})? (All-Media & v1–v4 are untouched.)`)) return;
      btn.disabled = true;
      try {
        const res = await fetch(`/api/media/v5/stories/${sid}`, { method: 'DELETE' });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.ok) {
          window.alert(`Delete failed: ${d?.error || `HTTP ${res.status}`}`);
          btn.disabled = false;
          return;
        }
        if (activePopupV5StoryId === sid) activePopupV5StoryId = null;
        if (getSelectedV5PreviewStoryId() === sid) resetV5EventPreviewSelection();
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        reloadAfterV5Mutation();
      } catch (err: any) {
        window.alert(`Delete failed: ${err?.message || 'Network error'}`);
        btn.disabled = false;
      }
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-v5-zoom-dates').forEach(btn => {
    btn.addEventListener('click', () => {
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      if (dMin) {
        activePopupV5StoryId = null;
        callbacks.onApplyExactDateRange(dMin, dMax, false);
      }
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-cluster-create-v5').forEach(btn => {
    btn.addEventListener('click', () => {
      const cid = btn.dataset.clusterId || '';
      const cl = allClusters.find(x => x.cluster_id === cid);
      if (!cl) return;
      void openV5StoryEditorModal(
        {
          defaultKind: 'event',
          defaultSignificance: 'high',
          defaultStartUtc: cl.start_utc,
          defaultEndUtc: cl.end_utc,
          initialAssetId: cl.cover_asset_id || undefined,
          initialAssetFilename: cl.sample_assets[0]?.original_filename,
        },
        reloadAfterV5Mutation
      );
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-cluster-preview').forEach(btn => {
    btn.addEventListener('click', () => {
      const cid = btn.dataset.clusterId || '';
      const cl = allClusters.find(x => x.cluster_id === cid);
      if (!cl || !cl.sample_assets.length) return;
      const ids = cl.sample_assets.map(a => a.asset_id);
      cl.sample_assets.forEach(a => {
        upsertCandidateAssetMeta({
          asset_id: a.asset_id,
          original_filename: a.original_filename,
          camera_model: a.camera_model || 'Library',
          month: (a.date_created_utc || '').slice(0, 7),
          date_created_utc: a.date_created_utc || '',
          score_normalized: a.score_normalized,
          score_quartile: a.score_normalized > 0.5315 ? 'Top (>0.5315)' : 'Library',
          assigned_moment: a.moment_name,
          media_type: a.media_type,
          face_count: a.face_count,
          named_face_count: a.named_face_count,
        });
      });
      openCleanupPreviewModal(ids[0], {
        assetIds: ids,
        groupLabel: `Cluster · ${formatClusterTimeRange(cl)}`,
        hideMarkRemoved: true,
      });
    });
  });
  document.getElementById('tl-toggle-moments-cards')?.addEventListener('click', () => {
    momentsCardsExpanded = !momentsCardsExpanded;
    renderTimelineDetailDrawer(data);
  });
  document.getElementById('tl-moment-popup-close')?.addEventListener('click', () => {
    activePopupMomentName = null;
    renderTimelineDetailDrawer(data);
  });
  detailEl.querySelectorAll<SVGGElement>('.tl-moment-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      const m = pill.dataset.moment || '';
      const pct = Number(pill.dataset.anchorPct || '50');
      if (activePopupMomentName === m) {
        activePopupMomentName = null;
      } else {
        activePopupMomentName = m;
        activePopupAnchorPct = Number.isNaN(pct) ? 50 : pct;
      }
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-moment-zoom-dates').forEach(btn => {
    btn.addEventListener('click', () => {
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      if (dMin) {
        activePopupMomentName = null;
        callbacks.onApplyExactDateRange(dMin, dMax, false);
      }
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-moment-open-g').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.moment || '';
      if (m) void deps.openMomentInGroupings(m);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-moment-inspect').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.moment || '';
      if (m) deps.openMomentModal(m);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-asset-open-moment').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.moment || '';
      if (m) void deps.openMomentInGroupings(m);
    });
  });

  const visibleIds = filteredAssets.map(a => a.asset_id);
  detailEl.querySelectorAll<HTMLElement>('.tl-asset-preview-trigger').forEach(card => {
    card.addEventListener('click', () => {
      const aid = card.dataset.assetId || '';
      if (!aid) return;
      filteredAssets.forEach(a => {
        upsertCandidateAssetMeta({
          asset_id: a.asset_id,
          original_filename: a.original_filename,
          camera_model: a.camera_model || 'Library',
          month: (a.date_created_utc || '').slice(0, 7),
          date_created_utc: a.date_created_utc || '',
          score_normalized: a.score_normalized,
          score_quartile: a.score_normalized > 0.5315 ? 'Top (>0.5315)' : 'Library',
          assigned_moment: a.moment_name,
          media_type: a.media_type,
          face_count: a.face_count,
          named_face_count: a.named_face_count,
          recognized_people: a.recognized_people,
          avg_face_quality: a.avg_face_quality,
          people_rank_score: a.people_rank_score ?? computePeopleRankBreakdown(a).peopleRankScore,
        });
      });
      openCleanupPreviewModal(aid, {
        assetIds: visibleIds,
        groupLabel: `Timeline · ${getSelectedDayKey() || periodLabel}`,
        hideMarkRemoved: true,
      });
    });
  });
}
