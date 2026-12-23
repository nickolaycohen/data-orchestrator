import { escapeHtml } from '../utils/formatters.ts';

export interface TimelineRawRow {
  month: string;
  total: number;
  enriched: number;
  featured: number;
  face_scanned?: number;
  face_with_faces?: number;
  face_named?: number;
  v5_events?: number;
  v5_assets?: number;
  v5_titles?: string[];
}

export interface TimelineBucket {
  label: string;
  shortLabel?: string;
  total: number;
  enriched: number;
  featured: number;
  faceScanned: number;
  faceWithFaces: number;
  faceNamed: number;
  v5Events: number;
  v5Assets: number;
  v5Titles: string[];
}

export interface TimelineDailyBucket {
  day: string;
  total: number;
  enriched: number;
  featured: number;
  face_scanned?: number;
  face_with_faces?: number;
  face_named?: number;
}

export interface TimelineDetailMoment {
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

export interface TimelineDetailAsset {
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
  v5_stories?: V5StoryBadge[];
}

export interface TimelineClusterSampleAsset {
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

export interface TimelineAssetCluster {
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

import type { V5StoryBadge, V5StoryItem, V5TimestampSpikeItem } from '../types/api.ts';

export type TimelineV5Story = V5StoryItem;

export interface TimelineOngoingV5Story {
  story_id: number;
  title: string;
  story_kind: 'theme' | 'milestone' | 'umbrella' | 'event';
  timeline_significance: 'low' | 'medium' | 'high';
  since_milestone_id: number | null;
  since_milestone_title: string;
  start_utc: string | null;
  start_month: string;
  end_utc: string | null;
  end_month: string;
  bound_assets_count: number;
  featured_count: number;
  asset_months: string[];
  rendered_story?: string;
  rendered_story_marked?: string;
}

export interface TimelineV5EventSummary {
  story_id: number;
  title: string;
  story_kind: 'theme' | 'milestone' | 'umbrella' | 'event';
  timeline_significance: 'low' | 'medium' | 'high';
  parent_story_id: number | null;
  parent_title?: string;
  start_utc: string | null;
  end_utc: string | null;
  anchor_utc: string | null;
  date_min: string;
  date_max: string;
  months: string[];
  bound_assets_count: number;
  featured_count: number;
  cover_asset_id: string;
  device_filter: Array<{ owner_name: string; camera_model: string }>;
  rendered_story?: string;
  child_story_ids?: number[];
  child_count?: number;
  child_titles?: string[];
  child_months?: string[];
  child_bound_assets_count?: number;
  included_event_count?: number;
  included_windows?: Array<{
    story_id: number;
    title: string;
    date_min: string;
    date_max: string;
  }>;
  has_explicit_dates?: boolean;
}

export interface TimelineDetailResponse {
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
  v5_stories?: TimelineV5Story[];
  bad_date_in_period_count?: number;
  timestamp_spikes?: V5TimestampSpikeItem[];
  clusters?: TimelineAssetCluster[];
  total_clusters_count?: number;
  cluster_gap_hours?: number;
  featured_assets?: TimelineDetailAsset[];
}

export interface TimelineChartDeps {
  openMomentInGroupings: (momentName: string) => void | Promise<void>;
  openMomentModal: (momentName: string) => void;
  onRefreshTimeline?: () => void | Promise<void>;
  onOpenBadDateTriage?: () => void | Promise<void>;
}

export function tokenKind(tok: string): 'day' | 'month' | 'year' | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(tok)) return 'day';
  if (/^\d{4}-\d{2}$/.test(tok)) return 'month';
  if (/^\d{4}$/.test(tok)) return 'year';
  return null;
}

export function parseIsoMs(iso: string): number {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return NaN;
  return Date.UTC(parts[0], parts[1] - 1, parts[2]);
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return isoDate;
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function getEffectiveDateBounds(
  s: NonNullable<TimelineDetailResponse['summary']>
): { dStart: string; dEnd: string } {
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

export interface SwimlaneItem {
  id: string;
  dateMin: string;
  dateMax: string;
  label: string;
  tooltip: string;
  bgColor: string;
  borderColor: string;
  textColor: string;
  hasFeaturedAccent?: boolean;
  isActive?: boolean;
  dataAttrName: string;
  pillClass: string;
  minPillWidth?: number;
  maxEstLabelWidth?: number;
  fontSize?: number;
}

export interface SwimlanePlotOptions {
  items: SwimlaneItem[];
  dStart: string;
  dEnd: string;
  popupHtml?: string;
  popupAnchorPct?: number;
  popupId: string;
  popupMaxWidth?: number;
  gapPx?: number;
}

/**
 * Shared chronological swimlane SVG plot used by both Moments and Asset Clusters.
 * Packs overlapping date spans greedily into horizontal lanes with date ticks
 * and renders an optional elevated popup card outside the scroll clip.
 */
export function renderSwimlaneTimelinePlot(options: SwimlanePlotOptions): string {
  const { items, dStart, dEnd, popupHtml = '', popupAnchorPct = 50, popupId, popupMaxWidth = 380, gapPx = 6 } = options;
  if (!items.length) return '';

  const DAY_MS = 86_400_000;
  let minMs = parseIsoMs(dStart);
  let maxMs = parseIsoMs(dEnd);
  items.forEach(item => {
    const sMs = item.dateMin ? parseIsoMs(item.dateMin) : NaN;
    const eMs = item.dateMax ? parseIsoMs(item.dateMax) : sMs;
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
  const axisTop = 8;

  const laneRightEdges: number[] = [];
  const placed: Array<{
    item: SwimlaneItem;
    x: number;
    w: number;
    y: number;
    anchorPct: number;
  }> = [];

  items.forEach(item => {
    const sStr = item.dateMin || dStart;
    const eStr = item.dateMax || sStr;
    const sMs = parseIsoMs(sStr);
    const eMs = parseIsoMs(eStr);
    const x1 = Number.isNaN(sMs)
      ? padL
      : padL + Math.max(0, Math.min(1, (sMs - minMs) / axisSpanMs)) * plotW;
    const x2 = Number.isNaN(eMs)
      ? x1 + 10
      : padL + Math.max(0, Math.min(1, (eMs + DAY_MS - minMs) / axisSpanMs)) * plotW;
    const spanW = Math.max(6, x2 - x1);
    const minW = item.minPillWidth ?? 66;
    const maxW = item.maxEstLabelWidth ?? 190;
    const estTextW = Math.min(maxW, Math.max(minW, item.label.length * 6.0 + 18));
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
    placed.push({ item, x: pillX, w: pillW, y, anchorPct });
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
    const it = p.item;
    const featBar = it.hasFeaturedAccent
      ? `<rect x="${p.x}" y="${p.y}" width="3.5" height="${pillH}" rx="1.5" fill="#fbbf24" />`
      : '';
    const fs = it.fontSize ?? 9.5;
    return `
      <g class="${escapeHtml(it.pillClass)}" ${it.dataAttrName}="${escapeHtml(it.id)}" data-anchor-pct="${p.anchorPct.toFixed(1)}" style="cursor: pointer;">
        <title>${escapeHtml(it.tooltip)}</title>
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${pillH}" rx="4" fill="${it.bgColor}" stroke="${it.isActive ? '#f8fafc' : it.borderColor}" stroke-width="${it.isActive ? '1.8' : '1'}" />
        ${featBar}
        <text x="${p.x + (it.hasFeaturedAccent ? 7 : 6)}" y="${p.y + 13}" fill="${it.textColor}" font-size="${fs}" font-weight="600" font-family="ui-monospace, monospace">${escapeHtml(it.label)}</text>
      </g>
    `;
  }).join('');

  const popupLeftStyle = popupAnchorPct > 55
    ? 'right: 8px;'
    : popupAnchorPct < 25
      ? 'left: 8px;'
      : `left: calc(${popupAnchorPct.toFixed(1)}% - 180px);`;
  const popupBlock = popupHtml
    ? `<div id="${escapeHtml(popupId)}" style="position: absolute; top: 8px; ${popupLeftStyle} width: min(${popupMaxWidth}px, calc(100% - 16px)); z-index: 40;">${popupHtml}</div>`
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
      ${popupBlock}
    </div>
  `;
}
