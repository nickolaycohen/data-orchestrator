import { escapeHtml } from '../utils/formatters.ts';
import type { TimelineOngoingV5Story, TimelineV5EventSummary } from './timelineSwimlane.ts';

export interface V5HoverPopoverCallbacks {
  onSelectEventAssets: (storyId: number, dMin: string, dMax: string, fallbackPeriod: string) => void;
  onEditStory: (storyId: number) => void;
  onZoomDates: (dMin: string, dMax: string) => void;
  onOpenOngoingStory: (story: TimelineOngoingV5Story) => void;
  onDeleteStory?: (storyId: number, title: string, boundCount: number) => void;
}

let popoverCallbacks: V5HoverPopoverCallbacks = {
  onSelectEventAssets: () => {},
  onEditStory: () => {},
  onZoomDates: () => {},
  onOpenOngoingStory: () => {},
};

let v5EventsCatalog: TimelineV5EventSummary[] = [];
let v5OngoingCatalog: TimelineOngoingV5Story[] = [];
let v5HoverHideTimer: number | null = null;
let v5HoverActiveKey: string | null = null;

export function configureV5HoverPopover(cbs: V5HoverPopoverCallbacks): void {
  popoverCallbacks = cbs;
}

export function setV5HoverCatalog(
  events: TimelineV5EventSummary[],
  ongoing: TimelineOngoingV5Story[]
): void {
  v5EventsCatalog = Array.isArray(events) ? events : [];
  v5OngoingCatalog = Array.isArray(ongoing) ? ongoing : [];
}

export function getV5TimelineEvents(): TimelineV5EventSummary[] {
  return v5EventsCatalog;
}

export function getV5OngoingStories(): TimelineOngoingV5Story[] {
  return v5OngoingCatalog;
}

export function getActiveV5HoverKey(): string | null {
  return v5HoverActiveKey;
}

export function getV5EventsForBucketLabel(label: string): TimelineV5EventSummary[] {
  if (!label || !v5EventsCatalog.length) return [];
  if (label.length === 4) {
    const prefix = `${label}-`;
    return v5EventsCatalog.filter(ev => ev.months.some(m => m.startsWith(prefix)));
  }
  return v5EventsCatalog.filter(ev => ev.months.includes(label));
}

export function cancelHideV5EventHoverCard(): void {
  if (v5HoverHideTimer !== null) {
    window.clearTimeout(v5HoverHideTimer);
    v5HoverHideTimer = null;
  }
}

export function hideV5EventHoverCard(): void {
  cancelHideV5EventHoverCard();
  v5HoverActiveKey = null;
  document.getElementById('tl-v5-event-hover-popover')?.remove();
}

export function scheduleHideV5EventHoverCard(delayMs = 260): void {
  cancelHideV5EventHoverCard();
  v5HoverHideTimer = window.setTimeout(() => {
    hideV5EventHoverCard();
  }, delayMs);
}

export function buildHoverV5EventCardHtml(ev: TimelineV5EventSummary, showClose: boolean): string {
  const isMilestone = ev.story_kind === 'milestone';
  const isUmbrella = ev.story_kind === 'umbrella';
  const icon = isMilestone ? '🚩' : isUmbrella ? '☂️' : '📅';
  const badgeCls = isMilestone ? 'badge-amber' : isUmbrella ? 'badge-cyan' : 'badge-green';
  const cardBorder = isMilestone
    ? 'rgba(245, 158, 11, 0.72)'
    : isUmbrella
      ? 'rgba(96, 165, 250, 0.72)'
      : 'rgba(52, 211, 153, 0.65)';
  const cardBg = isMilestone ? 'rgba(28, 25, 23, 0.98)' : 'rgba(15, 23, 42, 0.98)';
  const thumbBorder = isMilestone
    ? 'rgba(251, 191, 36, 0.4)'
    : isUmbrella
      ? 'rgba(96, 165, 250, 0.45)'
      : 'rgba(52, 211, 153, 0.35)';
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
  const zoomBtn = !isUmbrella && ev.date_min
    ? `<button type="button" class="btn btn-xs btn-outline tl-v5-hover-zoom" data-dmin="${escapeHtml(ev.date_min)}" data-dmax="${escapeHtml(ev.date_max || ev.date_min)}">🔍 Zoom Dates</button>`
    : '';
  const linkedOngoing = isMilestone
    ? v5OngoingCatalog.filter(o => o.since_milestone_id === ev.story_id)
    : [];
  const ongoingChipsHtml = linkedOngoing.length
    ? `<div style="display: flex; align-items: center; gap: 0.28rem; flex-wrap: wrap;">${linkedOngoing
        .map(
          o =>
            `<button type="button" class="btn btn-xs btn-outline tl-v5-hover-ongoing" data-ong-sid="${o.story_id}" style="border-color: rgba(45, 212, 191, 0.55); color: #99f6e4; background: rgba(20, 184, 166, 0.12);" title="Open all assets in ongoing story '${escapeHtml(o.title)}'">💫 Ongoing: ${escapeHtml(o.title)} (${o.bound_assets_count})</button>`
        )
        .join('')}</div>`
    : '';
  const childStories = v5EventsCatalog.filter(c => c.parent_story_id === ev.story_id);
  const childCount = isUmbrella
    ? (ev.included_event_count || ev.child_count || childStories.length)
    : (ev.child_count || childStories.length);
  const dateBadgeText = isUmbrella && childCount > 0
    ? `${childCount} event timeframe${childCount === 1 ? '' : 's'}`
    : dateRange;
  const childCountBadge = !isUmbrella && childCount > 0
    ? `<span class="badge badge-xs badge-purple font-mono">📅 ${childCount} event${childCount === 1 ? '' : 's'}</span>`
    : '';
  const parentBadge = !isUmbrella && childCount > 0
    ? '<span class="badge badge-xs badge-purple font-mono">☂️ parent</span>'
    : '';
  const boundCountText = (ev.child_bound_assets_count || 0) > 0
    ? `🔗 ${ev.bound_assets_count || 0} bound · ${ev.child_bound_assets_count} in children`
    : `🔗 ${ev.bound_assets_count || 0} bound`;
  const chipSource: Array<{ story_id: number; title: string; date_min: string; date_max: string }> =
    isUmbrella && ev.included_windows && ev.included_windows.length > 0
      ? ev.included_windows
      : childStories.map(c => ({
          story_id: c.story_id,
          title: c.title,
          date_min: c.date_min || '',
          date_max: c.date_max || c.date_min || '',
        }));
  const childChipsHtml = chipSource.length
    ? `<div style="display: flex; align-items: center; gap: 0.28rem; flex-wrap: wrap;">${chipSource
        .slice(0, 8)
        .map(
          c =>
            `<button type="button" class="btn btn-xs btn-outline tl-v5-hover-child" data-sid="${c.story_id}" data-dmin="${escapeHtml(c.date_min || '')}" data-dmax="${escapeHtml(c.date_max || c.date_min || '')}" style="border-color: rgba(96, 165, 250, 0.5); color: #bfdbfe; background: rgba(59, 130, 246, 0.12);" title="Open assets for included event '${escapeHtml(c.title)}'">📅 ${escapeHtml(c.title)}${c.date_min ? ` (${escapeHtml(c.date_min)}${c.date_max && c.date_max !== c.date_min ? `..${escapeHtml(c.date_max)}` : ''})` : ''}</button>`
        )
        .join('')}${chipSource.length > 8 ? `<span class="font-mono text-muted" style="font-size: 0.62rem;">+${chipSource.length - 8} more</span>` : ''}</div>`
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
            ${childCountBadge}
            <span class="badge badge-xs badge-outline font-mono">${escapeHtml(dateBadgeText)}</span>
            <span class="font-mono text-muted" style="font-size: 0.62rem;">${boundCountText}</span>
            ${devBadge}
          </div>
        </div>
      </div>
      ${snippet ? `<div class="text-muted" style="font-size: 0.68rem; line-height: 1.38;">${escapeHtml(snippet)}${rawSnippet.length > 180 ? '…' : ''}</div>` : ''}
      ${childChipsHtml}
      ${ongoingChipsHtml}
      <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
        <button type="button" class="btn btn-xs btn-cyan tl-v5-hover-assets" data-sid="${ev.story_id}" data-dmin="${escapeHtml(ev.date_min || '')}" data-dmax="${escapeHtml(ev.date_max || ev.date_min || '')}" title="Expand &amp; preview all assets belonging to this v5 ${escapeHtml(ev.story_kind)}">🖼️ Assets</button>
        <button type="button" class="btn btn-xs btn-green tl-v5-hover-edit" data-sid="${ev.story_id}">✏️ Edit Story</button>
        ${zoomBtn}
        <button type="button" class="btn btn-xs btn-red tl-v5-hover-delete" data-sid="${ev.story_id}" data-title="${escapeHtml(ev.title)}" data-bound="${ev.bound_assets_count || 0}" title="Delete this v5 Story (DB-only; All-Media untouched)">🗑️ Delete</button>
      </div>
    </div>
  `;
}

export function showV5EventHoverCard(bucketLabel: string, anchorRect: DOMRect): void {
  const rawEvents = getV5EventsForBucketLabel(bucketLabel);
  if (!rawEvents.length) return;
  showV5EventHoverCardForList(bucketLabel, rawEvents, bucketLabel, anchorRect);
}

export function showV5EventHoverCardForList(
  hoverKey: string,
  rawEvents: TimelineV5EventSummary[],
  fallbackPeriod: string,
  anchorRect: DOMRect
): void {
  if (!rawEvents.length) return;
  cancelHideV5EventHoverCard();

  const parentIds = new Set<number>();
  v5EventsCatalog.forEach(ev => {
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
  if (pop && v5HoverActiveKey === hoverKey) {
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

  v5HoverActiveKey = hoverKey;
  pop.innerHTML = events.map((ev, i) => buildHoverV5EventCardHtml(ev, i === 0)).join('');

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
      if (sid > 0) {
        popoverCallbacks.onSelectEventAssets(sid, dMin, dMax, fallbackPeriod);
      }
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-edit').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sid = Number(btn.dataset.sid || '0');
      hideV5EventHoverCard();
      if (sid > 0) {
        popoverCallbacks.onEditStory(sid);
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
        popoverCallbacks.onZoomDates(dMin, dMax);
      }
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-child').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sid = Number(btn.dataset.sid || '0');
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      hideV5EventHoverCard();
      if (sid > 0) {
        popoverCallbacks.onSelectEventAssets(sid, dMin, dMax, fallbackPeriod);
      }
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-ongoing').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ongSid = Number(btn.dataset.ongSid || '0');
      const st = v5OngoingCatalog.find(o => o.story_id === ongSid);
      hideV5EventHoverCard();
      if (st) {
        popoverCallbacks.onOpenOngoingStory(st);
      }
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('.tl-v5-hover-delete').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sid = Number(btn.dataset.sid || '0');
      const title = btn.dataset.title || `Story #${sid}`;
      const bound = Number(btn.dataset.bound || '0');
      hideV5EventHoverCard();
      if (sid > 0) {
        popoverCallbacks.onDeleteStory?.(sid, title, bound);
      }
    });
  });
}
