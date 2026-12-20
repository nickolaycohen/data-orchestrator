import {
  compareAssetsByPeopleRank,
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  upsertCandidateAssetMeta,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

export interface TimelineRawRow {
  month: string;
  total: number;
  enriched: number;
  featured: number;
  face_scanned?: number;
  face_with_faces?: number;
  face_named?: number;
}

interface TimelineBucket {
  label: string;
  shortLabel?: string;
  total: number;
  enriched: number;
  featured: number;
  faceScanned: number;
  faceWithFaces: number;
  faceNamed: number;
}

interface TimelineDailyBucket {
  day: string;
  total: number;
  enriched: number;
  featured: number;
  face_scanned?: number;
  face_with_faces?: number;
  face_named?: number;
}

interface TimelineDetailMoment {
  moment_name: string;
  total_assets: number;
  enriched_assets: number;
  featured_assets: number;
  face_scanned_assets?: number;
  face_with_faces_assets?: number;
  face_named_assets?: number;
  avg_score: number;
  memory_stage: string;
  pipeline_version: string;
  featured_folders: string[];
  shutterfly_url: string;
  cover_asset_id: string;
  date_min?: string;
  date_max?: string;
}

interface TimelineDetailAsset {
  asset_id: string;
  original_filename: string;
  date_created_utc: string;
  day: string;
  score_normalized: number;
  moment_name: string;
  is_enriched: boolean;
  is_featured: boolean;
  featured_folders: string[];
  camera_model: string;
  media_type: 'photo' | 'video';
  face_scanned?: boolean;
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  people_rank_score?: number;
}

interface TimelineClusterSampleAsset {
  asset_id: string;
  original_filename: string;
  date_created_utc: string;
  score_normalized: number;
  moment_name: string;
  camera_model: string;
  media_type: 'photo' | 'video';
  face_count?: number;
  named_face_count?: number;
}

interface TimelineAssetCluster {
  cluster_id: string;
  start_utc: string;
  end_utc: string;
  date_min: string;
  date_max: string;
  total_assets: number;
  enriched_assets: number;
  featured_assets: number;
  face_with_faces_assets: number;
  face_named_assets: number;
  unassigned_assets: number;
  assigned_moments: string[];
  is_unassigned: boolean;
  has_unassigned: boolean;
  avg_score: number;
  max_score: number;
  cover_asset_id: string;
  sample_assets: TimelineClusterSampleAsset[];
}

interface TimelineDetailResponse {
  ok: boolean;
  error?: string;
  summary?: {
    period: string;
    granularity: 'day' | 'day_range' | 'month' | 'month_range' | 'year' | 'year_range';
    start?: string;
    end?: string;
    total: number;
    enriched: number;
    featured: number;
    moments_count: number;
    avg_score: number;
    date_min: string;
    date_max: string;
    face_scanned?: number;
    face_with_faces?: number;
    face_named?: number;
    total_faces?: number;
  };
  daily?: TimelineDailyBucket[];
  top_people?: Array<{ name: string; assets: number }>;
  moments?: TimelineDetailMoment[];
  clusters?: TimelineAssetCluster[];
  total_clusters_count?: number;
  cluster_gap_hours?: number;
  featured_assets?: TimelineDetailAsset[];
}

export interface TimelineChartDeps {
  openMomentInGroupings: (momentName: string) => void | Promise<void>;
  openMomentModal: (momentName: string) => void;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let deps: TimelineChartDeps = {
  openMomentInGroupings: () => {},
  openMomentModal: () => {},
};

let mediaTimelineRaw: TimelineRawRow[] = [];
let mediaTimelineGranularity: 'month' | 'year' = 'month';
let zoomYear: string | null = null;
let selectedStart: string | null = null;
let selectedEnd: string | null = null;
let selectedDayStart: string | null = null;
let selectedDayEnd: string | null = null;
let parentDailyContext: { periodKey: string; daily: TimelineDailyBucket[] } | null = null;
let selectedPerson: string | null = null;
let momentsCardsExpanded = false;
let activePopupMomentName: string | null = null;
let activePopupAnchorPct = 50;
let clusterGapHours = 0; // 0 = Auto
let clusterFilter: 'all' | 'unassigned' | 'assigned' = 'all';
let clustersCardsExpanded = false;
let activePopupClusterId: string | null = null;
let activePopupClusterAnchorPct = 50;
let detailFilter: 'all' | 'featured' | 'enriched' | 'faces' | 'named' = 'all';
let detailSort: 'score' | 'people' = 'score';
let isDetailOpen = false;
let detailLoadingPeriod: string | null = null;
let lastRenderedDetail: TimelineDetailResponse | null = null;
const detailCache = new Map<string, TimelineDetailResponse>();

// Active drag-to-brush state (handled via window mouseup listener)
let mainDragState: {
  startIdx: number;
  curIdx: number;
  buckets: TimelineBucket[];
  padL: number;
  colStep: number;
  featTop: number;
  totBase: number;
} | null = null;

let dayDragState: {
  startIdx: number;
  curIdx: number;
  daily: TimelineDailyBucket[];
  step: number;
  svgH: number;
} | null = null;

function getSelectedPeriodKey(): string | null {
  if (!selectedStart) return null;
  const end = selectedEnd || selectedStart;
  return selectedStart === end ? selectedStart : `${selectedStart}..${end}`;
}

function getSelectedDayKey(): string | null {
  if (!selectedDayStart) return null;
  const end = selectedDayEnd || selectedDayStart;
  return selectedDayStart === end ? selectedDayStart : `${selectedDayStart}..${end}`;
}

function tokenKind(tok: string): 'day' | 'month' | 'year' | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(tok)) return 'day';
  if (/^\d{4}-\d{2}$/.test(tok)) return 'month';
  if (/^\d{4}$/.test(tok)) return 'year';
  return null;
}

function isBucketInSelection(label: string): boolean {
  if (!selectedStart) return false;
  const end = selectedEnd || selectedStart;
  const sPre = selectedStart.slice(0, label.length);
  const ePre = end.slice(0, label.length);
  return label >= sPre && label <= ePre;
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return isoDate;
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getEffectiveDateBounds(s: NonNullable<TimelineDetailResponse['summary']>): { dStart: string; dEnd: string } {
  const st = s.start || '';
  const en = s.end || st;
  if (st.length === 10 && en.length === 10) return { dStart: st, dEnd: en };
  if (s.date_min && s.date_max && s.date_min.length === 10 && s.date_max.length === 10) {
    return { dStart: s.date_min, dEnd: s.date_max };
  }
  if (st.length === 7 && en.length === 7) {
    const [y2, m2] = en.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
    return { dStart: `${st}-01`, dEnd: `${en}-${String(lastDay).padStart(2, '0')}` };
  }
  if (st.length === 4 && en.length === 4) {
    return { dStart: `${st}-01-01`, dEnd: `${en}-12-31` };
  }
  return { dStart: s.date_min || '', dEnd: s.date_max || '' };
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
    const enrPct = tot > 0 ? ((enr / tot) * 100).toFixed(1) : '0.0';
    const frPct = tot > 0 ? ((frSc / tot) * 100).toFixed(1) : '0.0';
    const msg = `${lbl} · Tot: ${tot.toLocaleString()} · Enr: ${enr.toLocaleString()} (${enrPct}%) · FR: ${frSc.toLocaleString()} (${frPct}% · 👥 ${frWf.toLocaleString()} · ✓ ${frNm.toLocaleString()}) · Feat: ${feat.toLocaleString()}`;
    readoutEl.textContent = msg;
    readoutEl.title = `${msg} · Release to inspect`;
    readoutEl.style.color = '#38bdf8';
  }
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

function applyExactDateRange(d1: string, d2: string, keepParentDaily = false): void {
  const s = d1 <= d2 ? d1 : d2;
  const e = d1 <= d2 ? d2 : d1;
  selectedStart = s;
  selectedEnd = e;
  selectedDayStart = s;
  selectedDayEnd = e;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  if (!keepParentDaily) {
    parentDailyContext = null;
  }
  isDetailOpen = true;
  if (s.slice(0, 4) === e.slice(0, 4)) {
    zoomYear = s.slice(0, 4);
  } else if (zoomYear && (s.slice(0, 4) !== zoomYear || e.slice(0, 4) !== zoomYear)) {
    zoomYear = null;
  }
  renderMediaTimelineChart();
  const key = s === e ? s : `${s}..${e}`;
  void loadAndRenderTimelineDetail(key);
}

export function setupTimelineChart(initDeps: TimelineChartDeps): void {
  deps = initDeps;
  document.querySelectorAll<HTMLButtonElement>('.media-timeline-gran-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const gran = (btn.dataset.tlGran || 'month') as 'month' | 'year';
      mediaTimelineGranularity = gran;
      zoomYear = null;
      document.querySelectorAll<HTMLButtonElement>('.media-timeline-gran-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.tlGran === gran);
      });
      renderMediaTimelineChart();
      if (isDetailOpen && selectedStart && gran === 'year' && selectedStart.length >= 7) {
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
      return;
    }

    if (dayDragState) {
      const drag = dayDragState;
      dayDragState = null;
      const overlay = document.getElementById('tl-day-drag-overlay');
      if (overlay) overlay.setAttribute('opacity', '0');
      const lo = Math.min(drag.startIdx, drag.curIdx);
      const hi = Math.max(drag.startIdx, drag.curIdx);
      const d1 = drag.daily[lo]?.day || '';
      const d2 = drag.daily[hi]?.day || '';
      if (!d1 || !d2) return;

      // Capture parent month/span daily bars so user can keep adjusting or clear back
      if (!parentDailyContext && lastRenderedDetail?.daily?.length && lastRenderedDetail.summary?.period) {
        parentDailyContext = {
          periodKey: lastRenderedDetail.summary.period,
          daily: lastRenderedDetail.daily,
        };
      }

      if (hi > lo) {
        applyExactDateRange(d1, d2, true);
      } else if (e.shiftKey && selectedDayStart) {
        const existingEnd = selectedDayEnd || selectedDayStart;
        const rStart = d1 < selectedDayStart ? d1 : selectedDayStart;
        const rEnd = d1 > existingEnd ? d1 : existingEnd;
        applyExactDateRange(rStart, rEnd, true);
      } else if (selectedDayStart === d1 && selectedDayEnd === d1 && parentDailyContext) {
        // Clicking the already-selected single day clears back to parent period
        const backKey = parentDailyContext.periodKey;
        selectedDayStart = null;
        selectedDayEnd = null;
        parentDailyContext = null;
        const [bs, be] = backKey.includes('..') ? backKey.split('..', 2) : [backKey, backKey];
        selectRangeAndUpdate(bs, be, bs.slice(0, 4) === be.slice(0, 4) && Boolean(zoomYear));
      } else {
        applyExactDateRange(d1, d1, true);
      }
    }
  });
}

export function setMediaTimelineData(rows: TimelineRawRow[]): void {
  mediaTimelineRaw = Array.isArray(rows) ? rows : [];
  detailCache.clear();
  renderMediaTimelineChart();
  const key = getSelectedPeriodKey();
  if (isDetailOpen && key) {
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
  zoomYear = null;
  selectedStart = null;
  selectedEnd = null;
  selectedDayStart = null;
  selectedDayEnd = null;
  parentDailyContext = null;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  isDetailOpen = false;
  renderMediaTimelineChart();
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl) {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
  }
  const readoutEl = document.getElementById('media-timeline-hover-readout');
  if (readoutEl) {
    readoutEl.textContent = 'Hover · Click or drag across bars to select range';
    readoutEl.style.color = '';
    readoutEl.title = '';
  }
}

function selectRangeAndUpdate(startLabel: string, endLabel: string, keepZoom: boolean): void {
  if (!startLabel) return;
  const s = startLabel <= endLabel ? startLabel : endLabel;
  const e = startLabel <= endLabel ? endLabel : startLabel;
  selectedStart = s;
  selectedEnd = e;
  selectedDayStart = null;
  selectedDayEnd = null;
  parentDailyContext = null;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  isDetailOpen = true;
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
  selectedStart = label;
  selectedEnd = label;
  selectedDayStart = null;
  selectedDayEnd = null;
  parentDailyContext = null;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  isDetailOpen = true;
  if (!zoomYear) {
    zoomYear = label.length === 4 ? label : label.slice(0, 4);
  }
  renderMediaTimelineChart();
  void loadAndRenderTimelineDetail(label);
}

export function renderMediaTimelineChart(): void {
  const chartEl = document.getElementById('media-stats-timeline-chart');
  const totPill = document.getElementById('media-timeline-total-pill');
  const enrPill = document.getElementById('media-timeline-enriched-pill');
  const featPill = document.getElementById('media-timeline-featured-pill');
  const facesPill = document.getElementById('media-timeline-faces-pill');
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
      if ((r.month || '').startsWith(`${zoomYear}-`)) {
        byMonth.set(r.month, r);
      }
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
      };
    });
  } else if (mediaTimelineGranularity === 'year') {
    const byYear = new Map<string, TimelineBucket>();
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
      };
      cur.total += r.total || 0;
      cur.enriched += r.enriched || 0;
      cur.featured += r.featured || 0;
      cur.faceScanned += r.face_scanned || 0;
      cur.faceWithFaces += r.face_with_faces || 0;
      cur.faceNamed += r.face_named || 0;
      byYear.set(y, cur);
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
    }));
  }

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

  const maxTotal = Math.max(1, ...buckets.map(b => b.total));
  const maxEnriched = Math.max(1, ...buckets.map(b => b.enriched));
  const maxFeatured = Math.max(1, ...buckets.map(b => b.featured));
  const maxFaceScanned = Math.max(1, ...buckets.map(b => b.faceScanned));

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

  const featTop = 12;
  const featH = 40;
  const featBase = featTop + featH;

  const faceTop = 64;
  const faceH = 44;
  const faceBase = faceTop + faceH;

  const enrTop = 120;
  const enrH = 48;
  const enrBase = enrTop + enrH;

  const totTop = 182;
  const totH = 84;
  const totBase = totTop + totH;
  const svgH = 290;

  const barsSvg: string[] = [];
  const ticksSvg: string[] = [];
  let lastTickX = -999;

  buckets.forEach((b, idx) => {
    const x = padL + idx * colStep;
    const barX = zoomYear ? x + Math.floor((colStep - barW) / 2) : x;
    const fBarH = b.featured > 0 ? Math.max(2, Math.round((b.featured / maxFeatured) * featH)) : 0;
    const fsBarH = b.faceScanned > 0 ? Math.max(2, Math.round((b.faceScanned / maxFaceScanned) * faceH)) : 0;
    const fwBarH = b.faceWithFaces > 0 ? Math.max(2, Math.round((b.faceWithFaces / maxFaceScanned) * faceH)) : 0;
    const fnBarH = b.faceNamed > 0 ? Math.max(2, Math.round((b.faceNamed / maxFaceScanned) * faceH)) : 0;
    const eBarH = b.enriched > 0 ? Math.max(2, Math.round((b.enriched / maxEnriched) * enrH)) : 0;
    const tBarH = b.total > 0 ? Math.max(2, Math.round((b.total / maxTotal) * totH)) : 0;
    const fY = featBase - fBarH;
    const fsY = faceBase - fsBarH;
    const fwY = faceBase - fwBarH;
    const fnY = faceBase - fnBarH;
    const eY = enrBase - eBarH;
    const tY = totBase - tBarH;
    const enrPct = b.total > 0 ? ((b.enriched / b.total) * 100).toFixed(1) : '0.0';
    const frPct = b.total > 0 ? ((b.faceScanned / b.total) * 100).toFixed(1) : '0.0';
    const isSelected = isBucketInSelection(b.label);
    const backdropRect = `<rect x="${x}" y="${featTop}" width="${colStep}" height="${totBase - featTop}" fill="transparent" />`;

    const labelTopSvg = zoomYear && b.total > 0
      ? `<text x="${barX + barW / 2}" y="${tY - 3}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="ui-monospace, monospace">${b.total >= 1000 ? `${(b.total / 1000).toFixed(1)}k` : b.total}</text>`
      : '';

    barsSvg.push(
      `<g class="tl-col" data-idx="${idx}" data-label="${escapeHtml(b.label)}" data-total="${b.total}" data-enriched="${b.enriched}" data-featured="${b.featured}" data-enr-pct="${enrPct}" data-face-scanned="${b.faceScanned}" data-face-with-faces="${b.faceWithFaces}" data-face-named="${b.faceNamed}" data-fr-pct="${frPct}" data-selected="${isSelected ? '1' : '0'}" style="cursor: crosshair;">` +
        backdropRect +
        (fBarH > 0
          ? `<rect class="tl-bar-feat" x="${barX}" y="${fY}" width="${barW}" height="${fBarH}" rx="1.5" fill="#fbbf24" opacity="${isSelected ? '1' : '0.92'}" />`
          : '') +
        (fsBarH > 0
          ? `<rect class="tl-bar-face-scan" x="${barX}" y="${fsY}" width="${barW}" height="${fsBarH}" rx="1.5" fill="#0ea5e9" opacity="${isSelected ? '0.52' : '0.36'}" />`
          : '') +
        (fwBarH > 0
          ? `<rect class="tl-bar-face-with" x="${barX}" y="${fwY}" width="${barW}" height="${fwBarH}" rx="1.5" fill="#38bdf8" opacity="${isSelected ? '0.95' : '0.82'}" />`
          : '') +
        (fnBarH > 0
          ? `<rect class="tl-bar-face-named" x="${barX}" y="${fnY}" width="${barW}" height="${fnBarH}" rx="1.5" fill="#bae6fd" opacity="${isSelected ? '1' : '0.92'}" />`
          : '') +
        (eBarH > 0
          ? `<rect class="tl-bar-enr" x="${barX}" y="${eY}" width="${barW}" height="${eBarH}" rx="1.5" fill="#34d399" opacity="${isSelected ? '1' : '0.92'}" />`
          : '') +
        (tBarH > 0
          ? `<rect class="tl-bar-tot" x="${barX}" y="${tY}" width="${barW}" height="${tBarH}" rx="1.5" fill="#818cf8" opacity="${isSelected ? '1' : '0.88'}" />`
          : '') +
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
        const yrText = b.label.slice(0, 4);
        ticksSvg.push(
          `<line x1="${x}" y1="${totBase}" x2="${x}" y2="${totBase + 4}" stroke="rgba(148,163,184,0.35)" stroke-width="1" />` +
          `<text x="${x}" y="${totBase + 15}" fill="#94a3b8" font-size="9.5" font-family="ui-monospace, monospace">${escapeHtml(yrText)}</text>`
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
        return `<rect class="tl-range-sel" x="${rx}" y="${featTop - 4}" width="${rw}" height="${totBase - featTop + 8}" rx="3" fill="rgba(56, 189, 248, 0.14)" stroke="rgba(56, 189, 248, 0.48)" stroke-width="1" pointer-events="none" />`;
      })()
    : '';

  chartEl.innerHTML = `
    <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; min-width: 100%; user-select: none;">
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
      <rect id="tl-drag-overlay" x="0" y="${featTop - 4}" width="0" height="${totBase - featTop + 8}" rx="3" fill="rgba(56, 189, 248, 0.22)" stroke="#38bdf8" stroke-width="1.2" opacity="0" pointer-events="none" />
      ${ticksSvg.join('')}
      ${barsSvg.join('')}
    </svg>
  `;

  chartEl.querySelectorAll<SVGGElement>('.tl-col').forEach(g => {
    g.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const idx = Number(g.dataset.idx || '0');
      mainDragState = { startIdx: idx, curIdx: idx, buckets, padL, colStep, featTop, totBase };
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
      if (readoutEl) {
        const msg = `${lbl} · Tot: ${tot.toLocaleString()} · Enr: ${enr.toLocaleString()} (${enrPct}%) · FR: ${frSc.toLocaleString()} (${frPct}% · 👥 ${frWf.toLocaleString()} · ✓ ${frNm.toLocaleString()}) · Feat: ${feat.toLocaleString()}`;
        readoutEl.textContent = msg;
        readoutEl.title = `${msg} · Click or drag across bars to select range`;
        readoutEl.style.color = '#e2e8f0';
      }
      g.querySelectorAll('rect.tl-bar-feat, rect.tl-bar-face-with, rect.tl-bar-face-named, rect.tl-bar-enr, rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', '1'));
      g.querySelectorAll('rect.tl-bar-face-scan').forEach(r => r.setAttribute('opacity', '0.62'));
    });
    g.addEventListener('mouseleave', () => {
      const keepBright = g.dataset.selected === '1';
      g.querySelectorAll('rect.tl-bar-feat').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-face-scan').forEach(r => r.setAttribute('opacity', keepBright ? '0.52' : '0.36'));
      g.querySelectorAll('rect.tl-bar-face-with').forEach(r => r.setAttribute('opacity', keepBright ? '0.95' : '0.82'));
      g.querySelectorAll('rect.tl-bar-face-named').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-enr').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.88'));
    });
  });
}

async function loadAndRenderTimelineDetail(period: string): Promise<void> {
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

function closeTimelineDrawer(): void {
  isDetailOpen = false;
  selectedDayStart = null;
  selectedDayEnd = null;
  parentDailyContext = null;
  selectedPerson = null;
  activePopupMomentName = null;
  activePopupClusterId = null;
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl) {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
  }
}

function renderDailyMiniSvg(daily: TimelineDailyBucket[]): { html: string; step: number; svgH: number } {
  if (!daily.length) return { html: '', step: 18, svgH: 62 };
  const maxTot = Math.max(1, ...daily.map(d => d.total));
  const step = Math.max(18, Math.floor(820 / Math.max(1, daily.length)));
  const bw = Math.max(10, Math.floor(step * 0.65));
  const svgW = Math.max(480, daily.length * step + 16);
  const svgH = 62;
  const base = 44;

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
        return `<rect x="${rx}" y="4" width="${rw}" height="${svgH - 4}" rx="2" fill="rgba(56, 189, 248, 0.22)" stroke="rgba(56, 189, 248, 0.65)" stroke-width="1" pointer-events="none" />`;
      })()
    : '';

  const cols = daily.map((d, idx) => {
    const x = 8 + idx * step;
    const hTot = d.total > 0 ? Math.max(3, Math.round((d.total / maxTot) * 34)) : 0;
    const hEnr = d.enriched > 0 ? Math.max(3, Math.round((d.enriched / maxTot) * 34)) : 0;
    const hFace = (d.face_with_faces || 0) > 0 ? Math.max(3, Math.round(((d.face_with_faces || 0) / maxTot) * 34)) : 0;
    const hFeat = d.featured > 0 ? Math.max(3, Math.round((d.featured / maxTot) * 34)) : 0;
    const dayNum = d.day.slice(8, 10) || d.day;
    const showMonthPrefix = multiMonth && (idx === 0 || dayNum === '01');
    const lblText = showMonthPrefix ? `${d.day.slice(5, 7)}/${dayNum}` : dayNum;
    const isSel = Boolean(selStart && selEnd && d.day >= selStart && d.day <= selEnd);
    const dayTitle = `${d.day} · Total: ${d.total} · Enriched: ${d.enriched} · Featured: ${d.featured} · FR: ${d.face_scanned ?? 0} (👥 ${d.face_with_faces ?? 0}, ✓ ${d.face_named ?? 0})`;
    return `
      <g class="tl-day-col" data-day-idx="${idx}" data-day="${escapeHtml(d.day)}" style="cursor: crosshair;" title="${escapeHtml(dayTitle)}">
        <rect x="${x - 1}" y="4" width="${step}" height="${svgH - 4}" rx="2" fill="transparent" />
        ${hTot > 0 ? `<rect x="${x}" y="${base - hTot}" width="${bw}" height="${hTot}" rx="1.5" fill="#818cf8" opacity="0.72" />` : ''}
        ${hEnr > 0 ? `<rect x="${x}" y="${base - hEnr}" width="${bw}" height="${hEnr}" rx="1.5" fill="#34d399" opacity="0.92" />` : ''}
        ${hFace > 0 ? `<rect x="${x}" y="${base - hFace}" width="${bw}" height="${hFace}" rx="1.5" fill="#38bdf8" opacity="0.88" />` : ''}
        ${hFeat > 0 ? `<rect x="${x}" y="${base - hFeat}" width="${bw}" height="${hFeat}" rx="1.5" fill="#fbbf24" opacity="0.96" />` : ''}
        <text x="${x + bw / 2}" y="${base + 12}" text-anchor="middle" fill="${isSel ? '#38bdf8' : '#94a3b8'}" font-weight="${isSel ? '700' : '400'}" font-size="${showMonthPrefix ? '7.5' : '8.5'}" font-family="ui-monospace, monospace">${escapeHtml(lblText)}</text>
      </g>
    `;
  }).join('');

  return {
    step,
    svgH,
    html: `
    <div style="margin-bottom: 0.65rem; padding: 0.45rem 0.55rem; border-radius: var(--radius-sm); background: rgba(2, 6, 23, 0.42); border: 1px solid var(--border-subtle); overflow-x: auto;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.3rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.68rem;">📆 Daily Breakdown — click, Shift+click, or drag across days to select a sub-month range</span>
        ${dayKey ? `<button type="button" class="btn btn-xs btn-outline" id="tl-clear-day-filter">Days: ${escapeHtml(dayKey)} ✕</button>` : ''}
      </div>
      <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; user-select: none;">
        ${selSpanSvg}
        <rect id="tl-day-drag-overlay" x="0" y="4" width="0" height="${svgH - 4}" rx="2" fill="rgba(56, 189, 248, 0.28)" stroke="#38bdf8" stroke-width="1.2" opacity="0" pointer-events="none" />
        ${cols}
      </svg>
    </div>
  `,
  };
}

const MOMENT_PIPE_COLORS: Record<string, { bg: string; border: string; text: string }> = {
  v4: { bg: 'rgba(168, 85, 247, 0.24)', border: '#a855f7', text: '#e9d5ff' },
  v3: { bg: 'rgba(56, 189, 248, 0.22)', border: '#38bdf8', text: '#bae6fd' },
  v2: { bg: 'rgba(52, 211, 153, 0.22)', border: '#34d399', text: '#a7f3d0' },
  v1: { bg: 'rgba(148, 163, 184, 0.20)', border: '#94a3b8', text: '#e2e8f0' },
};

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

function parseIsoMs(iso: string): number {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return NaN;
  return Date.UTC(parts[0], parts[1] - 1, parts[2]);
}

function renderMomentsTimelinePlot(moments: TimelineDetailMoment[], dStart: string, dEnd: string): string {
  if (!moments.length) return '';
  const DAY_MS = 86_400_000;
  let minMs = parseIsoMs(dStart);
  let maxMs = parseIsoMs(dEnd);
  moments.forEach(m => {
    const sMs = m.date_min ? parseIsoMs(m.date_min) : NaN;
    const eMs = m.date_max ? parseIsoMs(m.date_max) : sMs;
    if (!Number.isNaN(sMs) && (Number.isNaN(minMs) || sMs < minMs)) minMs = sMs;
    if (!Number.isNaN(eMs) && (Number.isNaN(maxMs) || eMs > maxMs)) maxMs = eMs;
  });
  if (Number.isNaN(minMs)) minMs = Date.UTC(2026, 0, 1);
  if (Number.isNaN(maxMs)) maxMs = minMs + DAY_MS;
  if (maxMs <= minMs) maxMs = minMs + DAY_MS;
  const axisSpanMs = Math.max(DAY_MS, maxMs - minMs + DAY_MS);

  const svgW = 860;
  const padL = 10;
  const padR = 10;
  const plotW = svgW - padL - padR;
  const laneH = 24;
  const pillH = 19;
  const gapPx = 6;
  const axisTop = 8;

  const sorted = [...moments].sort((a, b) => {
    const aStart = a.date_min || dStart;
    const bStart = b.date_min || dStart;
    if (aStart !== bStart) return aStart.localeCompare(bStart);
    const aDur = (parseIsoMs(a.date_max || aStart) || 0) - (parseIsoMs(aStart) || 0);
    const bDur = (parseIsoMs(b.date_max || bStart) || 0) - (parseIsoMs(bStart) || 0);
    return bDur - aDur;
  });

  const laneRightEdges: number[] = [];
  const placed: Array<{
    m: TimelineDetailMoment;
    x: number;
    w: number;
    y: number;
    spanW: number;
    anchorPct: number;
    label: string;
  }> = [];

  sorted.forEach(m => {
    const sStr = m.date_min || dStart;
    const eStr = m.date_max || sStr;
    const sMs = parseIsoMs(sStr);
    const eMs = parseIsoMs(eStr);
    const x1 = Number.isNaN(sMs)
      ? padL
      : padL + Math.max(0, Math.min(1, (sMs - minMs) / axisSpanMs)) * plotW;
    const x2 = Number.isNaN(eMs)
      ? x1 + 10
      : padL + Math.max(0, Math.min(1, (eMs + DAY_MS - minMs) / axisSpanMs)) * plotW;
    const spanW = Math.max(6, x2 - x1);
    const maxChars = spanW > 180 ? 32 : 22;
    const truncName = m.moment_name.length > maxChars ? `${m.moment_name.slice(0, maxChars - 1)}…` : m.moment_name;
    const estTextW = Math.min(190, Math.max(66, truncName.length * 6.0 + 18));
    const pillW = Math.min(plotW, Math.max(spanW, estTextW));
    const pillX = Math.max(padL, Math.min(svgW - padR - pillW, x1));

    let laneIdx = laneRightEdges.findIndex(edge => edge + gapPx <= pillX);
    if (laneIdx === -1) {
      laneIdx = laneRightEdges.length;
      laneRightEdges.push(pillX + pillW);
    } else {
      laneRightEdges[laneIdx] = pillX + pillW;
    }
    const y = axisTop + laneIdx * laneH;
    const anchorPct = Math.max(8, Math.min(92, ((pillX + pillW / 2) / svgW) * 100));
    placed.push({ m, x: pillX, w: pillW, y, spanW, anchorPct, label: truncName });
  });

  const lanesCount = Math.max(1, laneRightEdges.length);
  const axisY = axisTop + lanesCount * laneH + 4;
  const svgH = axisY + 18;

  const tickCount = axisSpanMs / DAY_MS <= 10 ? Math.max(2, Math.round(axisSpanMs / DAY_MS)) : 6;
  const ticks: string[] = [];
  for (let i = 0; i <= tickCount; i++) {
    const frac = i / tickCount;
    const tx = padL + frac * plotW;
    const tMs = minMs + frac * (axisSpanMs - DAY_MS * (i === tickCount ? 1 : 0));
    const dtIso = new Date(tMs).toISOString().slice(0, 10);
    const lbl = axisSpanMs / DAY_MS > 120 ? dtIso.slice(0, 7) : dtIso.slice(5);
    const anchor = i === 0 ? 'start' : i === tickCount ? 'end' : 'middle';
    ticks.push(
      `<line x1="${tx}" y1="${axisTop}" x2="${tx}" y2="${axisY}" stroke="rgba(148,163,184,0.10)" stroke-width="1" />` +
      `<text x="${tx}" y="${axisY + 12}" text-anchor="${anchor}" fill="#94a3b8" font-size="8.5" font-family="ui-monospace, monospace">${escapeHtml(lbl)}</text>`
    );
  }

  const pillsSvg = placed.map(p => {
    const colors = MOMENT_PIPE_COLORS[p.m.pipeline_version] || MOMENT_PIPE_COLORS.v1;
    const isActive = activePopupMomentName === p.m.moment_name;
    const dateRangeTip = p.m.date_min
      ? (p.m.date_max && p.m.date_max !== p.m.date_min ? `${p.m.date_min}..${p.m.date_max}` : p.m.date_min)
      : '';
    const tip = `${p.m.moment_name}${dateRangeTip ? ` · ${dateRangeTip}` : ''} · ${p.m.memory_stage} (${p.m.pipeline_version}) · ${p.m.total_assets} assets · 🌟 ${p.m.featured_assets} · avg ${p.m.avg_score.toFixed(3)} · Click for details`;
    const featBar = p.m.featured_assets > 0
      ? `<rect x="${p.x}" y="${p.y}" width="3.5" height="${pillH}" rx="1.5" fill="#fbbf24" />`
      : '';
    return `
      <g class="tl-moment-pill" data-moment="${escapeHtml(p.m.moment_name)}" data-anchor-pct="${p.anchorPct.toFixed(1)}" style="cursor: pointer;">
        <title>${escapeHtml(tip)}</title>
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${pillH}" rx="4" fill="${colors.bg}" stroke="${isActive ? '#f8fafc' : colors.border}" stroke-width="${isActive ? '1.8' : '1'}" />
        ${featBar}
        <text x="${p.x + (p.m.featured_assets > 0 ? 7 : 6)}" y="${p.y + 13}" fill="${colors.text}" font-size="9.5" font-weight="600" font-family="ui-monospace, monospace">${escapeHtml(p.label)}</text>
      </g>
    `;
  }).join('');

  const popupMoment = activePopupMomentName
    ? moments.find(m => m.moment_name === activePopupMomentName) || null
    : null;
  const popupLeftStyle = activePopupAnchorPct > 55
    ? 'right: 8px;'
    : activePopupAnchorPct < 25
      ? 'left: 8px;'
      : `left: calc(${activePopupAnchorPct.toFixed(1)}% - 180px);`;
  const popupHtml = popupMoment
    ? `<div id="tl-moment-popup" style="position: absolute; top: 8px; ${popupLeftStyle} width: min(380px, calc(100% - 16px)); z-index: 40;">${renderMomentCardHtml(popupMoment, true)}</div>`
    : '';

  return `
    <div style="position: relative; border-radius: var(--radius-sm); background: rgba(2, 6, 23, 0.42); border: 1px solid var(--border-subtle); padding: 0.35rem 0.45rem;">
      <div style="max-height: 220px; overflow-y: auto; overflow-x: auto;">
        <svg viewBox="0 0 ${svgW} ${svgH}" style="display: block; width: 100%; min-width: 560px; height: auto;">
          ${ticks.join('')}
          <line x1="${padL}" y1="${axisY}" x2="${svgW - padR}" y2="${axisY}" stroke="rgba(148,163,184,0.28)" stroke-width="1" />
          ${pillsSvg}
        </svg>
      </div>
      ${popupHtml}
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
        ${c.sample_assets.length
          ? `<button type="button" class="btn btn-xs btn-outline tl-cluster-preview" data-cluster-id="${escapeHtml(c.cluster_id)}" title="Preview top assets from this cluster">🖼️ Preview (${c.sample_assets.length})</button>`
          : ''}
      </div>
    </div>
  `;
}

function renderClustersTimelinePlot(clusters: TimelineAssetCluster[], dStart: string, dEnd: string): string {
  if (!clusters.length) return '';
  const DAY_MS = 86_400_000;
  let minMs = parseIsoMs(dStart);
  let maxMs = parseIsoMs(dEnd);
  clusters.forEach(c => {
    const sMs = parseIsoMs(c.date_min);
    const eMs = parseIsoMs(c.date_max || c.date_min);
    if (!Number.isNaN(sMs) && (Number.isNaN(minMs) || sMs < minMs)) minMs = sMs;
    if (!Number.isNaN(eMs) && (Number.isNaN(maxMs) || eMs > maxMs)) maxMs = eMs;
  });
  if (Number.isNaN(minMs)) minMs = Date.UTC(2026, 0, 1);
  if (Number.isNaN(maxMs)) maxMs = minMs + DAY_MS;
  if (maxMs <= minMs) maxMs = minMs + DAY_MS;
  const axisSpanMs = Math.max(DAY_MS, maxMs - minMs + DAY_MS);

  const svgW = 860;
  const padL = 10;
  const padR = 10;
  const plotW = svgW - padL - padR;
  const laneH = 24;
  const pillH = 19;
  const gapPx = 5;
  const axisTop = 8;

  const laneRightEdges: number[] = [];
  const placed: Array<{
    c: TimelineAssetCluster;
    x: number;
    w: number;
    y: number;
    anchorPct: number;
    label: string;
  }> = [];

  clusters.forEach(c => {
    const sMs = parseIsoMs(c.date_min);
    const eMs = parseIsoMs(c.date_max || c.date_min);
    const x1 = Number.isNaN(sMs) ? padL : padL + Math.max(0, Math.min(1, (sMs - minMs) / axisSpanMs)) * plotW;
    const x2 = Number.isNaN(eMs) ? x1 + 10 : padL + Math.max(0, Math.min(1, (eMs + DAY_MS - minMs) / axisSpanMs)) * plotW;
    const spanW = Math.max(6, x2 - x1);
    const shortTag = c.assigned_moments.length > 0
      ? c.assigned_moments[0].slice(0, 14)
      : `${c.date_min.slice(5)}${c.start_utc.length >= 16 ? ` ${c.start_utc.slice(11, 16)}` : ''}`;
    const rawLbl = `${c.total_assets} · ${shortTag}`;
    const label = rawLbl.length > 22 ? `${rawLbl.slice(0, 21)}…` : rawLbl;
    const estTextW = Math.min(165, Math.max(58, label.length * 5.9 + 16));
    const pillW = Math.min(plotW, Math.max(spanW, estTextW));
    const pillX = Math.max(padL, Math.min(svgW - padR - pillW, x1));

    let laneIdx = laneRightEdges.findIndex(edge => edge + gapPx <= pillX);
    if (laneIdx === -1) {
      laneIdx = laneRightEdges.length;
      laneRightEdges.push(pillX + pillW);
    } else {
      laneRightEdges[laneIdx] = pillX + pillW;
    }
    const y = axisTop + laneIdx * laneH;
    const anchorPct = Math.max(8, Math.min(92, ((pillX + pillW / 2) / svgW) * 100));
    placed.push({ c, x: pillX, w: pillW, y, anchorPct, label });
  });

  const lanesCount = Math.max(1, laneRightEdges.length);
  const axisY = axisTop + lanesCount * laneH + 4;
  const svgH = axisY + 18;

  const tickCount = axisSpanMs / DAY_MS <= 10 ? Math.max(2, Math.round(axisSpanMs / DAY_MS)) : 6;
  const ticks: string[] = [];
  for (let i = 0; i <= tickCount; i++) {
    const frac = i / tickCount;
    const tx = padL + frac * plotW;
    const tMs = minMs + frac * (axisSpanMs - DAY_MS * (i === tickCount ? 1 : 0));
    const dtIso = new Date(tMs).toISOString().slice(0, 10);
    const lbl = axisSpanMs / DAY_MS > 120 ? dtIso.slice(0, 7) : dtIso.slice(5);
    const anchor = i === 0 ? 'start' : i === tickCount ? 'end' : 'middle';
    ticks.push(
      `<line x1="${tx}" y1="${axisTop}" x2="${tx}" y2="${axisY}" stroke="rgba(148,163,184,0.10)" stroke-width="1" />` +
      `<text x="${tx}" y="${axisY + 12}" text-anchor="${anchor}" fill="#94a3b8" font-size="8.5" font-family="ui-monospace, monospace">${escapeHtml(lbl)}</text>`
    );
  }

  const pillsSvg = placed.map(p => {
    const st = getClusterStyle(p.c);
    const isActive = activePopupClusterId === p.c.cluster_id;
    const tip = `${formatClusterTimeRange(p.c)} · ${p.c.total_assets} asset(s) (${p.c.unassigned_assets} unassigned) · 🌟 ${p.c.featured_assets} · 👥 ${p.c.face_with_faces_assets} · ★ max ${p.c.max_score.toFixed(3)}${p.c.assigned_moments.length ? ` · ${p.c.assigned_moments.join(', ')}` : ''} · Click for card`;
    const featBar = p.c.featured_assets > 0
      ? `<rect x="${p.x}" y="${p.y}" width="3.5" height="${pillH}" rx="1.5" fill="#fbbf24" />`
      : '';
    return `
      <g class="tl-cluster-pill" data-cluster-id="${escapeHtml(p.c.cluster_id)}" data-anchor-pct="${p.anchorPct.toFixed(1)}" style="cursor: pointer;">
        <title>${escapeHtml(tip)}</title>
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${pillH}" rx="4" fill="${st.bg}" stroke="${isActive ? '#f8fafc' : st.border}" stroke-width="${isActive ? '1.8' : '1'}" />
        ${featBar}
        <text x="${p.x + (p.c.featured_assets > 0 ? 7 : 6)}" y="${p.y + 13}" fill="${st.text}" font-size="9.2" font-weight="600" font-family="ui-monospace, monospace">${escapeHtml(p.label)}</text>
      </g>
    `;
  }).join('');

  const popupCluster = activePopupClusterId
    ? clusters.find(c => c.cluster_id === activePopupClusterId) || null
    : null;
  const popupLeftStyle = activePopupClusterAnchorPct > 55
    ? 'right: 8px;'
    : activePopupClusterAnchorPct < 25
      ? 'left: 8px;'
      : `left: calc(${activePopupClusterAnchorPct.toFixed(1)}% - 180px);`;
  const popupHtml = popupCluster
    ? `<div id="tl-cluster-popup" style="position: absolute; top: 8px; ${popupLeftStyle} width: min(390px, calc(100% - 16px)); z-index: 40;">${renderClusterCardHtml(popupCluster, true)}</div>`
    : '';

  return `
    <div style="position: relative; border-radius: var(--radius-sm); background: rgba(2, 6, 23, 0.42); border: 1px solid var(--border-subtle); padding: 0.35rem 0.45rem;">
      <div style="max-height: 220px; overflow-y: auto; overflow-x: auto;">
        <svg viewBox="0 0 ${svgW} ${svgH}" style="display: block; width: 100%; min-width: 560px; height: auto;">
          ${ticks.join('')}
          <line x1="${padL}" y1="${axisY}" x2="${svgW - padR}" y2="${axisY}" stroke="rgba(148,163,184,0.28)" stroke-width="1" />
          ${pillsSvg}
        </svg>
      </div>
      ${popupHtml}
    </div>
  `;
}

function renderTimelineDetailDrawer(data: TimelineDetailResponse): void {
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

  const matchesPerson = (a: TimelineDetailAsset): boolean => {
    if (selectedPerson) {
      const target = selectedPerson.toLowerCase();
      const people = a.recognized_people || [];
      if (!people.some(p => (p || '').toLowerCase() === target)) return false;
    }
    return true;
  };

  const baseAssets = allAssets.filter(matchesPerson);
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
  const clustersPlotHtml = visibleClusters.length
    ? renderClustersTimelinePlot(visibleClusters, dStart, dEnd)
    : '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.25rem 0;">No asset clusters match the current filter in this period.</div>';
  const clustersCardsHtml = visibleClusters.length && clustersCardsExpanded
    ? `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.45rem; margin-top: 0.5rem;">${visibleClusters
        .map(c => renderClusterCardHtml(c, false))
        .join('')}</div>`
    : '';

  const momentsPlotHtml = moments.length
    ? renderMomentsTimelinePlot(moments, dStart, dEnd)
    : '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.25rem 0;">No Moments tagged in this period.</div>';
  const momentsCardsHtml = moments.length && momentsCardsExpanded
    ? `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.45rem; margin-top: 0.5rem;">${moments
        .map(m => renderMomentCardHtml(m, false))
        .join('')}</div>`
    : '';

  const assetsHtml = !filteredAssets.length
    ? '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.35rem 0;">No Featured or Enriched assets match the current filter in this period.</div>'
    : `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 0.45rem;">${filteredAssets
        .map(a => {
          const fc = a.face_count || 0;
          const people = a.recognized_people || [];
          const bd = computePeopleRankBreakdown(a);
          const rankTip = formatPeopleRankTooltip(a);
          const statusBadges = [
            a.is_featured ? '<span class="badge badge-xs badge-amber font-mono">🌟 Feat</span>' : '',
            a.is_enriched ? '<span class="badge badge-xs badge-green font-mono">✨ Enr</span>' : '',
          ].filter(Boolean).join('');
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
            <div style="display: flex; flex-direction: column; gap: 0.32rem; padding: 0.42rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid rgba(148, 163, 184, 0.16);">
              <div class="tl-asset-preview-trigger" data-asset-id="${escapeHtml(a.asset_id)}" style="position: relative; cursor: pointer; border-radius: 4px; overflow: hidden; aspect-ratio: 4/3; background: rgba(15, 23, 42, 0.8);" title="Click to preview ${escapeHtml(a.original_filename)}">
                <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
                ${faceRankThumbBadge}
                <span class="font-mono" style="position: absolute; bottom: 4px; right: 4px; padding: 0.08rem 0.28rem; border-radius: 3px; background: rgba(2, 6, 23, 0.78); color: #fbbf24; font-size: 0.64rem; font-weight: 700;">★ ${a.score_normalized.toFixed(3)}</span>
                ${faceThumbBadge}
                ${a.media_type === 'video' ? '<span class="font-mono" style="position: absolute; top: 4px; left: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2, 6, 23, 0.78); color: #cbd5e1; font-size: 0.6rem;">🎬</span>' : ''}
              </div>
              <div class="font-mono" style="font-size: 0.67rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
              <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; flex-wrap: wrap;">
                <span class="font-mono text-muted" style="font-size: 0.62rem;">${escapeHtml(a.day || s.period)}</span>
                <div style="display: flex; gap: 0.2rem;">${statusBadges}</div>
              </div>
              ${faceRankLine}
              ${peopleLine}
              ${folderNote}
              ${momentBtn}
            </div>
          `;
        })
        .join('')}</div>`;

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
        <button type="button" class="btn btn-xs btn-outline" id="tl-detail-close" title="Close period details">✕ Close</button>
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

      ${topPeopleHtml}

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
              ${[0, 2, 6, 12, 24, 48].map(gVal => {
                const lbl = gVal === 0 ? 'Auto' : `${gVal}h`;
                return `<button type="button" class="cleanup-preview-sort-btn tl-cluster-gap-btn ${clusterGapHours === gVal ? 'active' : ''}" data-cl-gap="${gVal}">${lbl}</button>`;
              }).join('')}
            </div>
            ${visibleClusters.length
              ? `<button type="button" class="btn btn-xs btn-outline" id="tl-toggle-clusters-cards">${clustersCardsExpanded ? '▴ Collapse Cards' : `▾ Expand Cards (${visibleClusters.length})`}</button>`
              : ''}
          </div>
        </div>
        ${clustersPlotHtml}
        ${clustersCardsHtml}
      </div>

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
        ${assetsHtml}
      </div>
    </div>
  `;

  document.getElementById('tl-detail-close')?.addEventListener('click', closeTimelineDrawer);
  const triggerCustomDateRange = () => {
    const startInp = document.getElementById('tl-range-start') as HTMLInputElement | null;
    const endInp = document.getElementById('tl-range-end') as HTMLInputElement | null;
    const rs = (startInp?.value || '').trim();
    const re = (endInp?.value || '').trim();
    if (!rs && !re) return;
    applyExactDateRange(rs || re, re || rs, false);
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
      const endInp = document.getElementById('tl-range-end') as HTMLInputElement | null;
      const anchor = (endInp?.value || dEnd || '').trim();
      if (!anchor || anchor.length !== 10) return;
      const start = addDaysIso(anchor, -(Math.max(1, days) - 1));
      applyExactDateRange(start, anchor, false);
    });
  });
  document.getElementById('tl-clear-day-filter')?.addEventListener('click', () => {
    const backKey = parentDailyContext?.periodKey;
    selectedDayStart = null;
    selectedDayEnd = null;
    parentDailyContext = null;
    if (backKey) {
      const [bs, be] = backKey.includes('..') ? backKey.split('..', 2) : [backKey, backKey];
      selectRangeAndUpdate(bs, be, bs.slice(0, 4) === be.slice(0, 4) && Boolean(zoomYear));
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
    dayEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const idx = Number(dayEl.dataset.dayIdx || '0');
      dayDragState = { startIdx: idx, curIdx: idx, daily: dailyForBars, step: dailyRendered.step, svgH: dailyRendered.svgH };
      updateDayDragVisual();
    });
    dayEl.addEventListener('mouseenter', () => {
      if (dayDragState) {
        dayDragState.curIdx = Number(dayEl.dataset.dayIdx || '0');
        updateDayDragVisual();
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
      const key = getSelectedPeriodKey() || s.period;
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
        applyExactDateRange(dMin, dMax, false);
      }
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
        applyExactDateRange(dMin, dMax, false);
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
        groupLabel: `Timeline · ${getSelectedDayKey() || s.period}`,
        hideMarkRemoved: true,
      });
    });
  });
}
