import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

export interface TimelineRawRow {
  month: string;
  total: number;
  featured: number;
  published?: number;
}

interface TimelineBucket {
  label: string;
  shortLabel?: string;
  total: number;
  featured: number;
  published: number;
}

interface TimelineDailyBucket {
  day: string;
  total: number;
  featured: number;
  published: number;
}

interface TimelineDetailMoment {
  moment_name: string;
  total_assets: number;
  featured_assets: number;
  published_assets: number;
  avg_score: number;
  memory_stage: string;
  pipeline_version: string;
  featured_folders: string[];
  shutterfly_url: string;
  cover_asset_id: string;
}

interface TimelineDetailAsset {
  asset_id: string;
  original_filename: string;
  date_created_utc: string;
  day: string;
  score_normalized: number;
  moment_name: string;
  is_featured: boolean;
  is_published: boolean;
  featured_folders: string[];
  camera_model: string;
  media_type: 'photo' | 'video';
}

interface TimelineDetailResponse {
  ok: boolean;
  error?: string;
  summary?: {
    period: string;
    granularity: 'month' | 'year';
    total: number;
    featured: number;
    published: number;
    moments_count: number;
    avg_score: number;
    date_min: string;
    date_max: string;
  };
  daily?: TimelineDailyBucket[];
  moments?: TimelineDetailMoment[];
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
let selectedPeriod: string | null = null;
let selectedDay: string | null = null;
let detailFilter: 'all' | 'published' | 'featured' = 'all';
let isDetailOpen = false;
let detailLoadingPeriod: string | null = null;
const detailCache = new Map<string, TimelineDetailResponse>();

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
      if (isDetailOpen && selectedPeriod && gran === 'year' && selectedPeriod.length === 7) {
        const yr = selectedPeriod.slice(0, 4);
        selectedPeriod = yr;
        selectedDay = null;
        void loadAndRenderTimelineDetail(yr);
      }
    });
  });
}

export function setMediaTimelineData(rows: TimelineRawRow[]): void {
  mediaTimelineRaw = Array.isArray(rows) ? rows : [];
  detailCache.clear();
  renderMediaTimelineChart();
  if (isDetailOpen && selectedPeriod) {
    void loadAndRenderTimelineDetail(selectedPeriod);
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

  if (!zoomYear && !selectedPeriod) {
    ctrlEl.style.display = 'none';
    ctrlEl.innerHTML = '';
    return;
  }

  const periods = getAvailableStepPeriods();
  const curIdx = selectedPeriod ? periods.indexOf(selectedPeriod) : -1;
  const canPrev = curIdx > 0;
  const canNext = curIdx >= 0 && curIdx < periods.length - 1;
  const isMonthSelected = Boolean(selectedPeriod && selectedPeriod.length === 7);
  const activeYr = zoomYear || (selectedPeriod ? selectedPeriod.slice(0, 4) : '');

  ctrlEl.style.display = 'flex';
  ctrlEl.innerHTML = `
    <button type="button" class="btn btn-xs btn-outline" id="tl-zoom-prev" ${canPrev ? '' : 'disabled'} title="Previous period">◀</button>
    <span class="badge badge-xs badge-cyan font-mono" title="Active zoom / inspection period">🔍 ${escapeHtml(selectedPeriod || zoomYear || '')}</span>
    <button type="button" class="btn btn-xs btn-outline" id="tl-zoom-next" ${canNext ? '' : 'disabled'} title="Next period">▶</button>
    ${isMonthSelected && activeYr
      ? `<button type="button" class="btn btn-xs btn-outline" id="tl-zoom-full-year" title="Inspect all months &amp; moments in ${escapeHtml(activeYr)}">📅 All ${escapeHtml(activeYr)}</button>`
      : ''}
    <button type="button" class="btn btn-xs btn-outline" id="tl-zoom-reset" title="Reset zoom back to full library timeline">✕ Reset Zoom</button>
  `;

  document.getElementById('tl-zoom-prev')?.addEventListener('click', () => {
    if (!canPrev) return;
    const prev = periods[curIdx - 1];
    selectPeriodAndZoom(prev);
  });
  document.getElementById('tl-zoom-next')?.addEventListener('click', () => {
    if (!canNext) return;
    const next = periods[curIdx + 1];
    selectPeriodAndZoom(next);
  });
  document.getElementById('tl-zoom-full-year')?.addEventListener('click', () => {
    if (!activeYr) return;
    selectedPeriod = activeYr;
    selectedDay = null;
    isDetailOpen = true;
    renderMediaTimelineChart();
    void loadAndRenderTimelineDetail(activeYr);
  });
  document.getElementById('tl-zoom-reset')?.addEventListener('click', () => {
    resetTimelineZoom();
  });
}

function resetTimelineZoom(): void {
  zoomYear = null;
  selectedPeriod = null;
  selectedDay = null;
  isDetailOpen = false;
  renderMediaTimelineChart();
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl) {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
  }
  const readoutEl = document.getElementById('media-timeline-hover-readout');
  if (readoutEl) {
    readoutEl.textContent = 'Hover to inspect · Click bar to zoom';
    readoutEl.style.color = '';
    readoutEl.title = '';
  }
}

function selectPeriodAndZoom(label: string): void {
  if (!label) return;
  selectedPeriod = label;
  selectedDay = null;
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
  const featPill = document.getElementById('media-timeline-featured-pill');
  const pubPill = document.getElementById('media-timeline-published-pill');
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
        featured: row?.featured || 0,
        published: row?.published || 0,
      };
    });
  } else if (mediaTimelineGranularity === 'year') {
    const byYear = new Map<string, TimelineBucket>();
    mediaTimelineRaw.forEach(r => {
      const y = (r.month || '').slice(0, 4);
      if (!y) return;
      const cur = byYear.get(y) || { label: y, total: 0, featured: 0, published: 0 };
      cur.total += r.total || 0;
      cur.featured += r.featured || 0;
      cur.published += r.published || 0;
      byYear.set(y, cur);
    });
    buckets = Array.from(byYear.values()).sort((a, b) => a.label.localeCompare(b.label));
  } else {
    buckets = mediaTimelineRaw.map(r => ({
      label: r.month,
      total: r.total || 0,
      featured: r.featured || 0,
      published: r.published || 0,
    }));
  }

  const sumTotal = buckets.reduce((s, b) => s + b.total, 0);
  const sumFeatured = buckets.reduce((s, b) => s + b.featured, 0);
  const sumPublished = buckets.reduce((s, b) => s + b.published, 0);
  const featPctAll = sumTotal > 0 ? ((sumFeatured / sumTotal) * 100).toFixed(1) : '0.0';
  const pubPctAll = sumTotal > 0 ? ((sumPublished / sumTotal) * 100).toFixed(1) : '0.0';
  if (totPill) {
    totPill.textContent = `${zoomYear ? `${zoomYear} ` : ''}Tot: ${sumTotal.toLocaleString()}`;
    totPill.title = `Total Assets: ${sumTotal.toLocaleString()}`;
  }
  if (featPill) {
    featPill.textContent = `Feat: ${sumFeatured.toLocaleString()} (${featPctAll}%)`;
    featPill.title = `Featured Assets: ${sumFeatured.toLocaleString()} (${featPctAll}%)`;
  }
  if (pubPill) {
    pubPill.textContent = `Pub: ${sumPublished.toLocaleString()} (${pubPctAll}%)`;
    pubPill.title = `Published (v3/v4) Assets: ${sumPublished.toLocaleString()} (${pubPctAll}%)`;
  }

  const maxTotal = Math.max(1, ...buckets.map(b => b.total));
  const maxFeatured = Math.max(1, ...buckets.map(b => b.featured));
  const maxPublished = Math.max(1, ...buckets.map(b => b.published));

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

  const pubTop = 12;
  const pubH = 42;
  const pubBase = pubTop + pubH;

  const featTop = 68;
  const featH = 52;
  const featBase = featTop + featH;

  const totTop = 136;
  const totH = 90;
  const totBase = totTop + totH;
  const svgH = 250;

  const barsSvg: string[] = [];
  const ticksSvg: string[] = [];
  let lastTickX = -999;

  buckets.forEach((b, idx) => {
    const x = padL + idx * colStep;
    const barX = zoomYear ? x + Math.floor((colStep - barW) / 2) : x;
    const pBarH = b.published > 0 ? Math.max(2, Math.round((b.published / maxPublished) * pubH)) : 0;
    const fBarH = b.featured > 0 ? Math.max(2, Math.round((b.featured / maxFeatured) * featH)) : 0;
    const tBarH = b.total > 0 ? Math.max(2, Math.round((b.total / maxTotal) * totH)) : 0;
    const pY = pubBase - pBarH;
    const fY = featBase - fBarH;
    const tY = totBase - tBarH;
    const pct = b.total > 0 ? ((b.featured / b.total) * 100).toFixed(1) : '0.0';
    const isSelected = Boolean(selectedPeriod && (b.label === selectedPeriod || (zoomYear === selectedPeriod && selectedPeriod.length === 4)));
    const backdropRect = b.label === selectedPeriod
      ? `<rect class="tl-col-sel" x="${x + 1}" y="${pubTop - 4}" width="${Math.max(4, colStep - 2)}" height="${totBase - pubTop + 8}" rx="3" fill="rgba(56, 189, 248, 0.14)" stroke="rgba(56, 189, 248, 0.48)" stroke-width="1" />`
      : `<rect x="${x}" y="${pubTop}" width="${colStep}" height="${totBase - pubTop}" fill="transparent" />`;

    const labelTopSvg = zoomYear && b.total > 0
      ? `<text x="${barX + barW / 2}" y="${tY - 3}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-family="ui-monospace, monospace">${b.total >= 1000 ? `${(b.total / 1000).toFixed(1)}k` : b.total}</text>`
      : '';

    barsSvg.push(
      `<g class="tl-col" data-label="${escapeHtml(b.label)}" data-total="${b.total}" data-featured="${b.featured}" data-published="${b.published}" data-pct="${pct}" data-selected="${isSelected ? '1' : '0'}" style="cursor: pointer;">` +
        backdropRect +
        (pBarH > 0
          ? `<rect class="tl-bar-pub" x="${barX}" y="${pY}" width="${barW}" height="${pBarH}" rx="1.5" fill="#fbbf24" opacity="${isSelected ? '1' : '0.92'}" />`
          : '') +
        (fBarH > 0
          ? `<rect class="tl-bar-feat" x="${barX}" y="${fY}" width="${barW}" height="${fBarH}" rx="1.5" fill="#34d399" opacity="${isSelected ? '1' : '0.92'}" />`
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
        `<text x="${lblX}" y="${totBase + 15}" text-anchor="middle" fill="${b.label === selectedPeriod ? '#38bdf8' : '#cbd5e1'}" font-weight="${b.label === selectedPeriod ? '700' : '400'}" font-size="10" font-family="ui-monospace, monospace">${escapeHtml(b.shortLabel || b.label)} ${escapeHtml(zoomYear)}</text>`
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

  chartEl.innerHTML = `
    <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block; min-width: 100%;">
      <text x="4" y="${pubTop + 8}" fill="#fbbf24" font-size="9" font-family="ui-monospace, monospace">📢 ${maxPublished.toLocaleString()}</text>
      <text x="4" y="${pubBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Pub (v3/4)</text>
      <line x1="${padL}" y1="${pubBase}" x2="${svgW - padR}" y2="${pubBase}" stroke="rgba(251,191,36,0.28)" stroke-width="1" />

      <text x="4" y="${featTop + 8}" fill="#34d399" font-size="9" font-family="ui-monospace, monospace">★ ${maxFeatured.toLocaleString()}</text>
      <text x="4" y="${featBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Featured</text>
      <line x1="${padL}" y1="${featBase}" x2="${svgW - padR}" y2="${featBase}" stroke="rgba(52,211,153,0.28)" stroke-width="1" />

      <text x="4" y="${totTop + 8}" fill="#a5b4fc" font-size="9" font-family="ui-monospace, monospace">${maxTotal.toLocaleString()}</text>
      <text x="4" y="${totBase - 2}" fill="#64748b" font-size="8.5" font-family="ui-monospace, monospace">Total</text>
      <line x1="${padL}" y1="${totBase}" x2="${svgW - padR}" y2="${totBase}" stroke="rgba(129,140,248,0.35)" stroke-width="1" />

      ${ticksSvg.join('')}
      ${barsSvg.join('')}
    </svg>
  `;

  chartEl.querySelectorAll<SVGGElement>('.tl-col').forEach(g => {
    g.addEventListener('mouseenter', () => {
      const lbl = g.dataset.label || '';
      const tot = Number(g.dataset.total || '0');
      const feat = Number(g.dataset.featured || '0');
      const pub = Number(g.dataset.published || '0');
      const pct = g.dataset.pct || '0.0';
      if (readoutEl) {
        const msg = `${lbl} · Tot: ${tot.toLocaleString()} · Feat: ${feat.toLocaleString()} (${pct}%) · Pub: ${pub.toLocaleString()}`;
        readoutEl.textContent = msg;
        readoutEl.title = `${msg} · Click to inspect`;
        readoutEl.style.color = '#e2e8f0';
      }
      g.querySelectorAll('rect.tl-bar-pub, rect.tl-bar-feat, rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', '1'));
    });
    g.addEventListener('mouseleave', () => {
      const keepBright = g.dataset.selected === '1';
      g.querySelectorAll('rect.tl-bar-pub').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-feat').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.92'));
      g.querySelectorAll('rect.tl-bar-tot').forEach(r => r.setAttribute('opacity', keepBright ? '1' : '0.88'));
    });
    g.addEventListener('click', () => {
      const lbl = g.dataset.label || '';
      if (lbl) selectPeriodAndZoom(lbl);
    });
  });
}

async function loadAndRenderTimelineDetail(period: string): Promise<void> {
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (!detailEl) return;

  const cached = detailCache.get(period);
  if (cached && cached.ok) {
    renderTimelineDetailDrawer(cached);
    return;
  }

  detailLoadingPeriod = period;
  detailEl.style.display = 'block';
  detailEl.innerHTML = `
    <div style="background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(56, 189, 248, 0.35); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem;">
      <div class="font-mono text-muted" style="font-size: 0.74rem;">⏳ Loading details for <strong>${escapeHtml(period)}</strong>...</div>
    </div>
  `;

  try {
    const res = await fetch(`/api/media/timeline/detail?period=${encodeURIComponent(period)}&limit=60`);
    const data: TimelineDetailResponse = await res.json();
    if (detailLoadingPeriod !== period || !isDetailOpen) return;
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
    detailCache.set(period, data);
    renderTimelineDetailDrawer(data);
  } catch (err: any) {
    if (detailLoadingPeriod !== period || !isDetailOpen) return;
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
  selectedDay = null;
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl) {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
  }
}

function renderDailyMiniSvg(daily: TimelineDailyBucket[]): string {
  if (!daily.length) return '';
  const maxTot = Math.max(1, ...daily.map(d => d.total));
  const step = Math.max(18, Math.floor(820 / Math.max(1, daily.length)));
  const bw = Math.max(10, Math.floor(step * 0.65));
  const svgW = Math.max(480, daily.length * step + 16);
  const svgH = 62;
  const base = 44;

  const cols = daily.map((d, idx) => {
    const x = 8 + idx * step;
    const hTot = d.total > 0 ? Math.max(3, Math.round((d.total / maxTot) * 34)) : 0;
    const hFeat = d.featured > 0 ? Math.max(3, Math.round((d.featured / maxTot) * 34)) : 0;
    const hPub = d.published > 0 ? Math.max(3, Math.round((d.published / maxTot) * 34)) : 0;
    const dayNum = d.day.slice(8, 10) || d.day;
    const isSel = selectedDay === d.day;
    return `
      <g class="tl-day-col" data-day="${escapeHtml(d.day)}" style="cursor: pointer;" title="${escapeHtml(d.day)} · Total: ${d.total} · Featured: ${d.featured} · Published: ${d.published}">
        <rect x="${x - 1}" y="4" width="${step}" height="${svgH - 4}" rx="2" fill="${isSel ? 'rgba(56, 189, 248, 0.18)' : 'transparent'}" stroke="${isSel ? 'rgba(56, 189, 248, 0.55)' : 'none'}" />
        ${hTot > 0 ? `<rect x="${x}" y="${base - hTot}" width="${bw}" height="${hTot}" rx="1.5" fill="#818cf8" opacity="0.72" />` : ''}
        ${hFeat > 0 ? `<rect x="${x}" y="${base - hFeat}" width="${bw}" height="${hFeat}" rx="1.5" fill="#34d399" opacity="0.92" />` : ''}
        ${hPub > 0 ? `<rect x="${x}" y="${base - hPub}" width="${bw}" height="${hPub}" rx="1.5" fill="#fbbf24" opacity="0.96" />` : ''}
        <text x="${x + bw / 2}" y="${base + 12}" text-anchor="middle" fill="${isSel ? '#38bdf8' : '#94a3b8'}" font-weight="${isSel ? '700' : '400'}" font-size="8.5" font-family="ui-monospace, monospace">${escapeHtml(dayNum)}</text>
      </g>
    `;
  }).join('');

  return `
    <div style="margin-bottom: 0.65rem; padding: 0.45rem 0.55rem; border-radius: var(--radius-sm); background: rgba(2, 6, 23, 0.42); border: 1px solid var(--border-subtle); overflow-x: auto;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.3rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.68rem;">📆 Daily Breakdown — click a day bar to filter Featured &amp; Published assets below</span>
        ${selectedDay ? `<button type="button" class="btn btn-xs btn-outline" id="tl-clear-day-filter">Day: ${escapeHtml(selectedDay)} ✕</button>` : ''}
      </div>
      <svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display: block;">${cols}</svg>
    </div>
  `;
}

function renderTimelineDetailDrawer(data: TimelineDetailResponse): void {
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (!detailEl || !data.summary) return;

  const s = data.summary;
  const daily = data.daily || [];
  const moments = data.moments || [];
  const allAssets = data.featured_assets || [];

  const filteredAssets = allAssets.filter(a => {
    if (selectedDay && a.day !== selectedDay) return false;
    if (detailFilter === 'published') return a.is_published;
    if (detailFilter === 'featured') return a.is_featured;
    return true;
  });

  const pubCnt = allAssets.filter(a => (!selectedDay || a.day === selectedDay) && a.is_published).length;
  const featCnt = allAssets.filter(a => (!selectedDay || a.day === selectedDay) && a.is_featured).length;
  const allCnt = allAssets.filter(a => !selectedDay || a.day === selectedDay).length;

  const momentsHtml = !moments.length
    ? '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.25rem 0;">No Moments tagged in this period.</div>'
    : `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.45rem;">${moments
        .map(m => {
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
          return `
            <div style="display: flex; flex-direction: column; gap: 0.35rem; padding: 0.5rem 0.6rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid rgba(148, 163, 184, 0.18);">
              <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
                ${thumbHtml}
                <div style="min-width: 0; flex: 1;">
                  <div style="font-size: 0.76rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(m.moment_name)}">${escapeHtml(m.moment_name)}</div>
                  <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap; margin-top: 0.18rem;">
                    <span class="badge badge-xs badge-outline font-mono">${escapeHtml(m.memory_stage)}</span>
                    <span class="badge badge-xs ${pipeBadgeClass} font-mono">${escapeHtml(m.pipeline_version)}</span>
                    <span class="font-mono text-muted" style="font-size: 0.64rem;">★ ${m.featured_assets} · 📢 ${m.published_assets} · ${m.total_assets} tot · ${m.avg_score.toFixed(3)}</span>
                  </div>
                </div>
              </div>
              ${folderChips ? `<div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">${folderChips}</div>` : ''}
              <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
                <button type="button" class="btn btn-xs btn-outline tl-moment-open-g" data-moment="${escapeHtml(m.moment_name)}">📂 Open in [G]</button>
                <button type="button" class="btn btn-xs btn-purple tl-moment-inspect" data-moment="${escapeHtml(m.moment_name)}">🏷️ Inspect / Tag</button>
                ${sfBtn}
              </div>
            </div>
          `;
        })
        .join('')}</div>`;

  const assetsHtml = !filteredAssets.length
    ? '<div class="text-muted font-mono" style="font-size: 0.7rem; padding: 0.35rem 0;">No Featured or Published assets match the current filter in this period.</div>'
    : `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 0.45rem;">${filteredAssets
        .map(a => {
          const statusBadges = [
            a.is_published ? '<span class="badge badge-xs badge-amber font-mono">📢 Pub</span>' : '',
            a.is_featured ? '<span class="badge badge-xs badge-green font-mono">★ Feat</span>' : '',
          ].filter(Boolean).join('');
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
                <span class="font-mono" style="position: absolute; bottom: 4px; right: 4px; padding: 0.08rem 0.28rem; border-radius: 3px; background: rgba(2, 6, 23, 0.78); color: #fbbf24; font-size: 0.64rem; font-weight: 700;">★ ${a.score_normalized.toFixed(3)}</span>
                ${a.media_type === 'video' ? '<span class="font-mono" style="position: absolute; top: 4px; left: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2, 6, 23, 0.78); color: #cbd5e1; font-size: 0.6rem;">🎬</span>' : ''}
              </div>
              <div class="font-mono" style="font-size: 0.67rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
              <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; flex-wrap: wrap;">
                <span class="font-mono text-muted" style="font-size: 0.62rem;">${escapeHtml(a.day || s.period)}</span>
                <div style="display: flex; gap: 0.2rem;">${statusBadges}</div>
              </div>
              ${folderNote}
              ${momentBtn}
            </div>
          `;
        })
        .join('')}</div>`;

  detailEl.style.display = 'block';
  detailEl.innerHTML = `
    <div style="background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(56, 189, 248, 0.35); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.6rem;">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <strong style="font-size: 0.82rem; color: #f8fafc;">📅 ${escapeHtml(s.period)} Breakdown</strong>
          <span class="badge badge-xs badge-purple font-mono">Total: ${s.total.toLocaleString()}</span>
          <span class="badge badge-xs badge-green font-mono">Featured: ${s.featured.toLocaleString()}</span>
          <span class="badge badge-xs badge-amber font-mono">Published: ${s.published.toLocaleString()}</span>
          <span class="badge badge-xs badge-cyan font-mono">Moments: ${s.moments_count.toLocaleString()}</span>
          <span class="badge badge-xs badge-outline font-mono">Avg Score: ${s.avg_score.toFixed(4)}</span>
        </div>
        <button type="button" class="btn btn-xs btn-outline" id="tl-detail-close" title="Close period details">✕ Close</button>
      </div>

      ${renderDailyMiniSvg(daily)}

      <div style="margin-bottom: 0.7rem;">
        <div class="font-mono text-muted" style="font-size: 0.7rem; font-weight: 600; margin-bottom: 0.35rem;">🧩 Moments in ${escapeHtml(s.period)} (${moments.length})</div>
        ${momentsHtml}
      </div>

      <div>
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.4rem;">
          <span class="font-mono text-muted" style="font-size: 0.7rem; font-weight: 600;">🌟 Featured &amp; Published Assets (${filteredAssets.length})</span>
          <div class="cleanup-filter-group" style="padding: 0.1rem 0.22rem;">
            <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'all' ? 'active' : ''}" data-tl-filter="all">All (${allCnt})</button>
            <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'published' ? 'active' : ''}" data-tl-filter="published">📢 Published (${pubCnt})</button>
            <button type="button" class="cleanup-preview-sort-btn tl-asset-filter-btn ${detailFilter === 'featured' ? 'active' : ''}" data-tl-filter="featured">★ Featured (${featCnt})</button>
          </div>
        </div>
        ${assetsHtml}
      </div>
    </div>
  `;

  document.getElementById('tl-detail-close')?.addEventListener('click', closeTimelineDrawer);
  document.getElementById('tl-clear-day-filter')?.addEventListener('click', () => {
    selectedDay = null;
    renderTimelineDetailDrawer(data);
  });
  detailEl.querySelectorAll<SVGGElement>('.tl-day-col').forEach(dayEl => {
    dayEl.addEventListener('click', () => {
      const d = dayEl.dataset.day || '';
      selectedDay = selectedDay === d ? null : d;
      renderTimelineDetailDrawer(data);
    });
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-asset-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      detailFilter = (btn.dataset.tlFilter || 'all') as 'all' | 'published' | 'featured';
      renderTimelineDetailDrawer(data);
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
        if (!candidateAssetMeta.has(a.asset_id)) {
          candidateAssetMeta.set(a.asset_id, {
            asset_id: a.asset_id,
            filename: a.original_filename,
            original_filename: a.original_filename,
            camera_model: a.camera_model || 'Library',
            primary_owner: '',
            month: (a.date_created_utc || '').slice(0, 7),
            date_created_utc: a.date_created_utc || '',
            capture_timestamp: a.date_created_utc || '',
            file_size_bytes: 0,
            bytes: 0,
            file_size_mb: 0,
            score_normalized: a.score_normalized,
            score_quartile: a.score_normalized > 0.5315 ? 'Top (>0.5315)' : 'Library',
            assigned_moment: a.moment_name,
            media_type: a.media_type,
            duration_sec: 0,
            width: 0,
            height: 0,
            fps: 0,
          });
        }
      });
      openCleanupPreviewModal(aid, {
        assetIds: visibleIds,
        groupLabel: `Timeline · ${selectedDay || s.period}`,
        hideMarkRemoved: true,
      });
    });
  });
}
