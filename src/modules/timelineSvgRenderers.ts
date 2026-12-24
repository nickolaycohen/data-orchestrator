import { escapeHtml } from '../utils/formatters.ts';
import type {
  TimelineBucket,
  TimelineOngoingV5Story,
  TimelineV5EventSummary,
} from './timelineSwimlane.ts';

export interface BucketV5Stats {
  milestones: TimelineV5EventSummary[];
  umbrellas: TimelineV5EventSummary[];
  regularEvents: TimelineV5EventSummary[];
  boundEvents: TimelineV5EventSummary[];
  baseEvents: TimelineV5EventSummary[];
  msCount: number;
  evCount: number;
  boundEvCount: number;
  baseEvCount: number;
}

export interface VisibleOngoingLine {
  story: TimelineOngoingV5Story;
  xStart: number;
  xEnd: number;
  startsBeforeView: boolean;
  isOngoingToPresent: boolean;
  assetDots: number[];
}

export interface VisibleUmbrellaCanopy {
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

export interface TimelineChartSvgInput {
  buckets: TimelineBucket[];
  bucketV5Stats: BucketV5Stats[];
  mediaTimelineOngoing: TimelineOngoingV5Story[];
  mediaTimelineV5Events: TimelineV5EventSummary[];
  canopyStoryIds: Set<number>;
  zoomYear: string | null;
  granularity: 'month' | 'year';
  presentKey: string;
  selectedOngoingStoryId: number | null;
  selectedUmbrellaStoryId: number | null;
  totalBoundEventsInView: number;
  totalMilestonesInView: number;
  isBucketInSelection: (label: string) => boolean;
}

export interface TimelineChartSvgResult {
  svgHtml: string;
  layout: {
    padL: number;
    colStep: number;
    v5Top: number;
    totBase: number;
  };
}

function buildVisibleOngoingLines(
  buckets: TimelineBucket[],
  ongoingStories: TimelineOngoingV5Story[],
  isYearMode: boolean,
  presentKey: string,
  padL: number,
  padR: number,
  svgW: number,
  colStep: number,
  barW: number,
  zoomYear: string | null,
  bucketCenterX: (idx: number) => number
): VisibleOngoingLine[] {
  const n = buckets.length;
  const visibleOngoing: VisibleOngoingLine[] = [];
  if (n <= 0 || ongoingStories.length <= 0) return visibleOngoing;

  const firstLabel = buckets[0].label;
  const lastLabel = buckets[n - 1].label;
  ongoingStories.forEach(st => {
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

  return visibleOngoing;
}

function buildVisibleUmbrellaCanopies(
  buckets: TimelineBucket[],
  v5Events: TimelineV5EventSummary[],
  canopyStoryIds: Set<number>,
  isYearMode: boolean,
  padL: number,
  padR: number,
  svgW: number,
  colStep: number,
  barW: number,
  zoomYear: string | null,
  bucketCenterX: (idx: number) => number
): { visibleUmbrellas: VisibleUmbrellaCanopy[]; umbrellaRowCount: number } {
  const n = buckets.length;
  const visibleUmbrellas: VisibleUmbrellaCanopy[] = [];
  if (n > 0 && canopyStoryIds.size > 0) {
    const firstLabel = buckets[0].label;
    const lastLabel = buckets[n - 1].label;
    v5Events.forEach(ev => {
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

  return { visibleUmbrellas, umbrellaRowCount: packedRows.length };
}

function renderOngoingLaneSvg(
  visibleOngoing: VisibleOngoingLine[],
  selectedOngoingStoryId: number | null,
  ongoingTop: number,
  ongoingBase: number,
  ongoingRowH: number,
  v5Base: number,
  padL: number,
  padR: number,
  svgW: number
): { headerSvg: string; linesSvg: string } {
  const headerSvg = visibleOngoing.length > 0
    ? `<text x="4" y="${ongoingTop + 10}" fill="#2dd4bf" font-size="8.6" font-family="ui-monospace, monospace">💫 ${visibleOngoing.length}</text>` +
      `<text x="4" y="${ongoingBase - 2}" fill="#0f766e" font-size="8" font-family="ui-monospace, monospace">Ongoing</text>` +
      `<line x1="${padL}" y1="${ongoingBase}" x2="${svgW - padR}" y2="${ongoingBase}" stroke="rgba(45,212,191,0.22)" stroke-width="1" stroke-dasharray="2,3" />`
    : '';

  const linesSvg = visibleOngoing.map((item, rowIdx) => {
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

  return { headerSvg, linesSvg };
}

function renderUmbrellaLaneSvg(
  visibleUmbrellas: VisibleUmbrellaCanopy[],
  selectedUmbrellaStoryId: number | null,
  umbrellaTop: number,
  umbrellaH: number,
  umbrellaBase: number,
  umbrellaRowH: number,
  v5Base: number,
  barW: number,
  padL: number,
  padR: number,
  svgW: number
): { headerSvg: string; canopiesSvg: string } {
  const headerSvg = umbrellaH > 0
    ? `<text x="4" y="${umbrellaTop + 10}" fill="#60a5fa" font-size="8.6" font-family="ui-monospace, monospace">☂️ ${visibleUmbrellas.length}</text>` +
      `<text x="4" y="${umbrellaBase - 2}" fill="#3b82f6" font-size="8" font-family="ui-monospace, monospace">Umbrellas</text>` +
      `<line x1="${padL}" y1="${umbrellaBase}" x2="${svgW - padR}" y2="${umbrellaBase}" stroke="rgba(96,165,250,0.2)" stroke-width="1" />`
    : '';

  const canopiesSvg = visibleUmbrellas.map(item => {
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

  return { headerSvg, canopiesSvg };
}

function renderTimelineBarsAndTicksSvg(params: {
  buckets: TimelineBucket[];
  bucketV5Stats: BucketV5Stats[];
  zoomYear: string | null;
  granularity: 'month' | 'year';
  padL: number;
  colStep: number;
  barW: number;
  v5Top: number;
  v5H: number;
  v5Base: number;
  featH: number;
  featBase: number;
  faceH: number;
  faceBase: number;
  enrH: number;
  enrBase: number;
  totH: number;
  totBase: number;
  maxTotal: number;
  maxEnriched: number;
  maxFeatured: number;
  maxFaceScanned: number;
  maxV5Bound: number;
  isBucketInSelection: (label: string) => boolean;
}): { barsSvg: string[]; v5EventHitsSvg: string[]; ticksSvg: string[] } {
  const {
    buckets,
    bucketV5Stats,
    zoomYear,
    granularity,
    padL,
    colStep,
    barW,
    v5Top,
    v5H,
    v5Base,
    featH,
    featBase,
    faceH,
    faceBase,
    enrH,
    enrBase,
    totH,
    totBase,
    maxTotal,
    maxEnriched,
    maxFeatured,
    maxFaceScanned,
    maxV5Bound,
    isBucketInSelection,
  } = params;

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
      const isYearTick = granularity === 'year' || b.label.endsWith('-01') || idx === 0;
      if (isYearTick && x - lastTickX >= 36) {
        ticksSvg.push(
          `<line x1="${x}" y1="${totBase}" x2="${x}" y2="${totBase + 4}" stroke="rgba(148,163,184,0.35)" stroke-width="1" />` +
          `<text x="${x}" y="${totBase + 15}" fill="#94a3b8" font-size="9.5" font-family="ui-monospace, monospace">${escapeHtml(b.label.slice(0, 4))}</text>`
        );
        lastTickX = x;
      }
    }
  });

  return { barsSvg, v5EventHitsSvg, ticksSvg };
}

export function buildTimelineChartSvg(input: TimelineChartSvgInput): TimelineChartSvgResult {
  const {
    buckets,
    bucketV5Stats,
    mediaTimelineOngoing,
    mediaTimelineV5Events,
    canopyStoryIds,
    zoomYear,
    granularity,
    presentKey,
    selectedOngoingStoryId,
    selectedUmbrellaStoryId,
    totalBoundEventsInView,
    totalMilestonesInView,
    isBucketInSelection,
  } = input;

  const maxTotal = Math.max(1, ...buckets.map(b => b.total));
  const maxEnriched = Math.max(1, ...buckets.map(b => b.enriched));
  const maxFeatured = Math.max(1, ...buckets.map(b => b.featured));
  const maxFaceScanned = Math.max(1, ...buckets.map(b => b.faceScanned));
  const maxV5Bound = Math.max(1, ...bucketV5Stats.map(st => st.boundEvCount));

  const n = buckets.length;
  const colStep = zoomYear
    ? Math.max(48, Math.floor(860 / Math.max(1, n)))
    : granularity === 'year'
      ? Math.max(24, Math.floor(880 / Math.max(1, n)))
      : 4;
  const barW = zoomYear
    ? Math.max(22, Math.floor(colStep * 0.56))
    : granularity === 'year'
      ? Math.max(12, Math.floor(colStep * 0.68))
      : 3;
  const padL = 52;
  const padR = 14;
  const svgW = Math.max(680, padL + n * colStep + padR);

  const isYearMode = !zoomYear && granularity === 'year';
  const bucketCenterX = (idx: number): number => {
    const x = padL + idx * colStep;
    const bx = zoomYear ? x + Math.floor((colStep - barW) / 2) : x;
    return bx + barW / 2;
  };

  const visibleOngoing = buildVisibleOngoingLines(
    buckets,
    mediaTimelineOngoing,
    isYearMode,
    presentKey,
    padL,
    padR,
    svgW,
    colStep,
    barW,
    zoomYear,
    bucketCenterX
  );

  const { visibleUmbrellas, umbrellaRowCount } = buildVisibleUmbrellaCanopies(
    buckets,
    mediaTimelineV5Events,
    canopyStoryIds,
    isYearMode,
    padL,
    padR,
    svgW,
    colStep,
    barW,
    zoomYear,
    bucketCenterX
  );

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

  const { barsSvg, v5EventHitsSvg, ticksSvg } = renderTimelineBarsAndTicksSvg({
    buckets,
    bucketV5Stats,
    zoomYear,
    granularity,
    padL,
    colStep,
    barW,
    v5Top,
    v5H,
    v5Base,
    featH,
    featBase,
    faceH,
    faceBase,
    enrH,
    enrBase,
    totH,
    totBase,
    maxTotal,
    maxEnriched,
    maxFeatured,
    maxFaceScanned,
    maxV5Bound,
    isBucketInSelection,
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

  const { headerSvg: ongoingLaneHeaderSvg, linesSvg: ongoingLinesSvg } = renderOngoingLaneSvg(
    visibleOngoing,
    selectedOngoingStoryId,
    ongoingTop,
    ongoingBase,
    ongoingRowH,
    v5Base,
    padL,
    padR,
    svgW
  );

  const { headerSvg: umbrellaLaneHeaderSvg, canopiesSvg: umbrellaCanopiesSvg } = renderUmbrellaLaneSvg(
    visibleUmbrellas,
    selectedUmbrellaStoryId,
    umbrellaTop,
    umbrellaH,
    umbrellaBase,
    umbrellaRowH,
    v5Base,
    barW,
    padL,
    padR,
    svgW
  );

  const svgHtml = `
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

  return {
    svgHtml,
    layout: { padL, colStep, v5Top, totBase },
  };
}
