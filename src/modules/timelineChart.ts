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
  type TimelineRawRow,
  tokenKind,
} from './timelineSwimlane.ts';

export { type TimelineChartDeps, type TimelineRawRow };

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

function applyExactDateRange(d1: string, d2: string, keepParentDaily = false): void {
  const s = d1 <= d2 ? d1 : d2;
  const e = d1 <= d2 ? d2 : d1;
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
      return;
    }

    handleDayDragMouseUp(e.shiftKey);
  });
}

export function setMediaTimelineData(rows: TimelineRawRow[]): void {
  mediaTimelineRaw = Array.isArray(rows) ? rows : [];
  clearTimelineDetailCache();
  renderMediaTimelineChart();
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
  zoomYear = null;
  selectedStart = null;
  selectedEnd = null;
  resetTimelineDrawerSelection();
  setTimelineDetailOpen(false);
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

  const distinctV5Titles = new Set<string>();
  let maxSingleV5 = 0;
  let totalV5BoundAssets = 0;
  buckets.forEach(b => {
    if (b.v5Events > maxSingleV5) maxSingleV5 = b.v5Events;
    b.v5Titles.forEach(t => distinctV5Titles.add(t));
    totalV5BoundAssets += b.v5Assets;
  });
  const totalV5EventsView = Math.max(distinctV5Titles.size, maxSingleV5);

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
    v5Pill.textContent = `📖 v5: ${totalV5EventsView.toLocaleString()}`;
    v5Pill.title = `v5 Timeline Events & Milestones in view: ${totalV5EventsView.toLocaleString()}${totalV5BoundAssets > 0 ? ` · ${totalV5BoundAssets.toLocaleString()} bound assets` : ''}`;
  }

  const maxTotal = Math.max(1, ...buckets.map(b => b.total));
  const maxEnriched = Math.max(1, ...buckets.map(b => b.enriched));
  const maxFeatured = Math.max(1, ...buckets.map(b => b.featured));
  const maxFaceScanned = Math.max(1, ...buckets.map(b => b.faceScanned));
  const maxV5Events = Math.max(1, ...buckets.map(b => b.v5Events));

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

  const v5Top = 12;
  const v5H = 34;
  const v5Base = v5Top + v5H;

  const featTop = 58;
  const featH = 40;
  const featBase = featTop + featH;

  const faceTop = 110;
  const faceH = 44;
  const faceBase = faceTop + faceH;

  const enrTop = 166;
  const enrH = 48;
  const enrBase = enrTop + enrH;

  const totTop = 228;
  const totH = 84;
  const totBase = totTop + totH;
  const svgH = 336;

  const barsSvg: string[] = [];
  const ticksSvg: string[] = [];
  let lastTickX = -999;

  buckets.forEach((b, idx) => {
    const x = padL + idx * colStep;
    const barX = zoomYear ? x + Math.floor((colStep - barW) / 2) : x;
    const v5BarH = b.v5Events > 0 ? Math.max(3, Math.round((b.v5Events / maxV5Events) * v5H)) : 0;
    const fBarH = b.featured > 0 ? Math.max(2, Math.round((b.featured / maxFeatured) * featH)) : 0;
    const fsBarH = b.faceScanned > 0 ? Math.max(2, Math.round((b.faceScanned / maxFaceScanned) * faceH)) : 0;
    const fwBarH = b.faceWithFaces > 0 ? Math.max(2, Math.round((b.faceWithFaces / maxFaceScanned) * faceH)) : 0;
    const fnBarH = b.faceNamed > 0 ? Math.max(2, Math.round((b.faceNamed / maxFaceScanned) * faceH)) : 0;
    const eBarH = b.enriched > 0 ? Math.max(2, Math.round((b.enriched / maxEnriched) * enrH)) : 0;
    const tBarH = b.total > 0 ? Math.max(2, Math.round((b.total / maxTotal) * totH)) : 0;
    const enrPct = b.total > 0 ? ((b.enriched / b.total) * 100).toFixed(1) : '0.0';
    const frPct = b.total > 0 ? ((b.faceScanned / b.total) * 100).toFixed(1) : '0.0';
    const isSelected = isBucketInSelection(b.label);
    const v5TopLabelSvg = zoomYear && b.v5Events > 0
      ? `<text x="${barX + barW / 2}" y="${v5Base - v5BarH - 2}" text-anchor="middle" fill="#f0abfc" font-size="8" font-family="ui-monospace, monospace">${b.v5Events}</text>`
      : '';
    const labelTopSvg = zoomYear && b.total > 0
      ? `<text x="${barX + barW / 2}" y="${totBase - tBarH - 3}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="ui-monospace, monospace">${b.total >= 1000 ? `${(b.total / 1000).toFixed(1)}k` : b.total}</text>`
      : '';

    barsSvg.push(
      `<g class="tl-col" data-idx="${idx}" data-label="${escapeHtml(b.label)}" data-total="${b.total}" data-enriched="${b.enriched}" data-featured="${b.featured}" data-enr-pct="${enrPct}" data-face-scanned="${b.faceScanned}" data-face-with-faces="${b.faceWithFaces}" data-face-named="${b.faceNamed}" data-fr-pct="${frPct}" data-v5-events="${b.v5Events}" data-v5-assets="${b.v5Assets}" data-v5-titles="${escapeHtml(b.v5Titles.join(' | '))}" data-selected="${isSelected ? '1' : '0'}" style="cursor: crosshair;">` +
        `<rect x="${x}" y="${v5Top}" width="${colStep}" height="${totBase - v5Top}" fill="transparent" />` +
        (v5BarH > 0 ? `<rect class="tl-bar-v5" x="${barX}" y="${v5Base - v5BarH}" width="${barW}" height="${v5BarH}" rx="1.5" fill="#e879f9" opacity="${isSelected ? '1' : '0.92'}" />` : '') +
        v5TopLabelSvg +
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

  chartEl.innerHTML = `
    <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; min-width: 100%; user-select: none;">
      <text x="4" y="${v5Top + 8}" fill="#e879f9" font-size="9" font-family="ui-monospace, monospace">📖 ${totalV5EventsView > 0 ? maxV5Events.toLocaleString() : '0'}</text>
      <text x="4" y="${v5Base - 2}" fill="#a21caf" font-size="8.2" font-family="ui-monospace, monospace">v5 Events</text>
      <line x1="${padL}" y1="${v5Base}" x2="${svgW - padR}" y2="${v5Base}" stroke="rgba(232,121,249,0.32)" stroke-width="1" />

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
    </svg>
  `;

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
      const v5Ev = Number(g.dataset.v5Events || '0');
      const v5TitlesStr = g.dataset.v5Titles || '';
      if (readoutEl) {
        const v5Part = v5Ev > 0 ? ` · 📖 v5: ${v5Ev}${v5TitlesStr ? ` (${v5TitlesStr})` : ''}` : '';
        const msg = `${lbl} · Tot: ${tot.toLocaleString()} · Enr: ${enr.toLocaleString()} (${enrPct}%) · FR: ${frSc.toLocaleString()} (${frPct}% · 👥 ${frWf.toLocaleString()} · ✓ ${frNm.toLocaleString()}) · Feat: ${feat.toLocaleString()}${v5Part}`;
        readoutEl.textContent = msg;
        readoutEl.title = `${msg} · Click or drag across bars to select range`;
        readoutEl.style.color = '#e2e8f0';
      }
      g.querySelectorAll('rect.tl-bar-v5, rect.tl-bar-feat, rect.tl-bar-face-with, rect.tl-bar-face-named, rect.tl-bar-enr, rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', '1'));
      g.querySelectorAll('rect.tl-bar-face-scan').forEach(r => r.setAttribute('opacity', '0.62'));
    });
    g.addEventListener('mouseleave', () => {
      const keepBright = g.dataset.selected === '1';
      g.querySelectorAll('rect.tl-bar-v5').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-feat').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-face-scan').forEach(r => r.setAttribute('opacity', keepBright ? '0.52' : '0.36'));
      g.querySelectorAll('rect.tl-bar-face-with').forEach(r => r.setAttribute('opacity', keepBright ? '0.95' : '0.82'));
      g.querySelectorAll('rect.tl-bar-face-named').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-enr').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.88'));
    });
  });
}
