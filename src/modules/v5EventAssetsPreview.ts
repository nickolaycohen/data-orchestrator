import type { V5StoryCandidateItem, V5StoryCandidatesResponse } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';
import { openAssetInAllMediaPhotos } from './assetStatusList.ts';
import type { TimelineV5EventSummary, TimelineV5Story } from './timelineSwimlane.ts';
import {
  openV5DeckLightbox,
  renderV5CandidateCardHtml,
  renderV5CandidatePaginationHtml,
  wireV5CandidateThumbLightbox,
} from './v5AssetCard.ts';
import { openV5AssetBindModal } from './v5StoryModal.ts';

let selectedStoryId: number | null = null;
let paneExpanded = false; // collapsed by default
let sortBy: 'score' | 'people' | 'date' = 'people';
let filterMode: 'all' | 'bound' | 'featured' | 'faces' | 'named' | 'excluded' = 'all';
let stackSimilar = true; // default ON for Card Deck similarity grouping
let similarityLevel: 'tight' | 'balanced' | 'loose' = 'balanced';
let expandedStackId: string | null = null;
let deviceKey = '';
let pageLimit = 60;
let pageOffset = 0;
let cachedResponse: V5StoryCandidatesResponse | null = null;
let isLoading = false;
let lastError = '';
let abortCtrl: AbortController | null = null;

interface WireCallbacks {
  onMutated: () => void;
  onEditStory: (storyId: number) => void;
}

let lastStoriesInPeriod: TimelineV5Story[] = [];
let lastCallbacks: WireCallbacks = {
  onMutated: () => {},
  onEditStory: () => {},
};

interface StandaloneUmbrellaCallbacks {
  onClose: () => void;
  onEditStory: (storyId: number) => void;
  onJumpToChildEvent: (storyId: number, dMin: string, dMax: string) => void;
  onMutated: () => void;
}

let activeStandaloneUmbrellaId: number | null = null;
let activeStandaloneCallbacks: StandaloneUmbrellaCallbacks | null = null;
let activeStandaloneAllEvents: TimelineV5EventSummary[] = [];

export function getActiveUmbrellaStoryId(): number | null {
  return activeStandaloneUmbrellaId;
}

export function closeStandaloneUmbrellaDrawer(): void {
  activeStandaloneUmbrellaId = null;
  activeStandaloneCallbacks = null;
  activeStandaloneAllEvents = [];
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl && detailEl.dataset.drawerMode === 'umbrella') {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
    delete detailEl.dataset.drawerMode;
  }
}

export function getSelectedV5PreviewStoryId(): number | null {
  return selectedStoryId;
}

export function clearV5EventPreviewCache(): void {
  cachedResponse = null;
  lastError = '';
}

export function resetV5EventPreviewSelection(): void {
  abortCtrl?.abort();
  selectedStoryId = null;
  paneExpanded = false;
  deviceKey = '';
  pageOffset = 0;
  expandedStackId = null;
  cachedResponse = null;
  lastError = '';
  isLoading = false;
}

export function selectV5EventForPreview(storyId: number | null, autoExpand = true): void {
  if (storyId !== selectedStoryId) {
    selectedStoryId = storyId;
    deviceKey = '';
    pageOffset = 0;
    filterMode = 'all';
    expandedStackId = null;
    cachedResponse = null;
    lastError = '';
  }
  if (autoExpand && storyId !== null) {
    paneExpanded = true;
  }
  if (storyId !== null && paneExpanded) {
    void fetchAndRenderPreview(false);
  }
}

function cacheMatchesSelection(): boolean {
  const effectiveStack = stackSimilar && filterMode !== 'excluded';
  return Boolean(
    cachedResponse &&
      cachedResponse.ok &&
      selectedStoryId !== null &&
      cachedResponse.story?.story_id === selectedStoryId &&
      (cachedResponse.sort_by || 'people') === sortBy &&
      (cachedResponse.filter_mode || 'all') === filterMode &&
      Boolean(cachedResponse.stack_similar) === effectiveStack &&
      (!effectiveStack || (cachedResponse.similarity_level || 'balanced') === similarityLevel) &&
      (cachedResponse.offset || 0) === pageOffset &&
      (cachedResponse.limit || pageLimit) === pageLimit
  );
}

async function fetchAndRenderPreview(force = false): Promise<void> {
  if (selectedStoryId === null) return;
  if (!force && cacheMatchesSelection()) {
    rerenderHostInPlace();
    return;
  }
  abortCtrl?.abort();
  const ctrl = new AbortController();
  abortCtrl = ctrl;
  isLoading = true;
  lastError = '';
  rerenderHostInPlace();

  try {
    const qs = new URLSearchParams({
      limit: String(pageLimit),
      offset: String(pageOffset),
      sort_by: sortBy,
      filter_mode: filterMode,
      stack_similar: stackSimilar ? 'true' : 'false',
      similarity_level: similarityLevel,
    });
    if (deviceKey) qs.set('device_key', deviceKey);
    const res = await fetch(`/api/media/v5/stories/${selectedStoryId}/candidates?${qs.toString()}`, {
      signal: ctrl.signal,
    });
    const data: V5StoryCandidatesResponse = await res.json();
    if (ctrl.signal.aborted) return;
    if (!res.ok || !data?.ok) {
      lastError = data?.error || `HTTP ${res.status}`;
      cachedResponse = null;
    } else {
      cachedResponse = data;
      if (
        expandedStackId &&
        !data.candidates.some(c => c.stack_id === expandedStackId && (c.stack_members?.length || 0) > 1)
      ) {
        expandedStackId = null;
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
    lastError = err?.message || 'Network error loading event assets';
    cachedResponse = null;
  } finally {
    if (abortCtrl === ctrl) {
      isLoading = false;
      rerenderHostInPlace();
    }
  }
}

function buildCardActionButtonsHtml(a: V5StoryCandidateItem): string {
  const isFeatured = a.binding_role === 'featured' || a.binding_role === 'example';
  const isExcluded = a.binding_role === 'exclude';
  return `
    <button type="button" class="btn btn-xs ${isFeatured ? 'btn-amber' : 'btn-outline'} tl-v5-prev-feature" data-aid="${escapeHtml(a.asset_id)}" data-role="${escapeHtml(a.binding_role || '')}" style="flex: 1; padding: 0.1rem 0.28rem; font-size: 0.6rem;" title="${isFeatured ? 'Remove featured binding' : 'Bind as featured in this v5 Event'}">${isFeatured ? '✓ Feat' : '🌟 Feat'}</button>
    <button type="button" class="btn btn-xs btn-outline tl-v5-prev-story" data-aid="${escapeHtml(a.asset_id)}" style="padding: 0.1rem 0.3rem; font-size: 0.6rem;" title="Edit v5 story details &amp; narrative">📖</button>
    <button type="button" class="btn btn-xs btn-outline tl-v5-prev-all-media" data-aid="${escapeHtml(a.asset_id)}" data-fn="${escapeHtml(a.original_filename)}" style="padding: 0.1rem 0.28rem; font-size: 0.6rem; border-color: rgba(56, 189, 248, 0.4); color: #bae6fd;" title="Verify &amp; open '${escapeHtml(a.original_filename)}' in All-Media.photoslibrary">📀</button>
    <button type="button" class="btn btn-xs ${isExcluded ? 'btn-red' : 'btn-outline'} tl-v5-prev-exclude" data-aid="${escapeHtml(a.asset_id)}" data-role="${escapeHtml(a.binding_role || '')}" style="padding: 0.1rem 0.28rem; font-size: 0.6rem;" title="${isExcluded ? 'Restore to event candidates' : 'Exclude from this event'}">${isExcluded ? '↩' : '🚫'}</button>
  `;
}

function findCandidateAcrossDecks(data: V5StoryCandidatesResponse, aid: string): V5StoryCandidateItem | undefined {
  for (const c of data.candidates) {
    if (c.asset_id === aid) return c;
    if (c.stack_members) {
      const m = c.stack_members.find(x => x.asset_id === aid);
      if (m) return m;
    }
  }
  return undefined;
}

function buildPreviewInnerHtml(storiesInPeriod: TimelineV5Story[]): string {
  const activeStory =
    (selectedStoryId !== null ? storiesInPeriod.find(s => s.story_id === selectedStoryId) : undefined) ||
    (cachedResponse && cachedResponse.story?.story_id === selectedStoryId ? cachedResponse.story : undefined) ||
    null;

  if (!paneExpanded) {
    const labelText = activeStory
      ? `${activeStory.title} (${activeStory.date_min || 'all time'}${activeStory.date_max && activeStory.date_max !== activeStory.date_min ? `..${activeStory.date_max}` : ''})`
      : 'Click a v5 Event bar above or Expand to preview event assets';
    const countBadge =
      cachedResponse && activeStory && cachedResponse.story?.story_id === activeStory.story_id
        ? `<span class="badge badge-xs badge-green font-mono">${cachedResponse.effective_total.toLocaleString()} assets</span>`
        : '';
    return `
      <div style="margin-bottom: 0.7rem; padding: 0.44rem 0.65rem; border-radius: var(--radius-sm); background: rgba(16, 185, 129, 0.05); border: 1px solid rgba(52, 211, 153, 0.25); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.45rem; min-width: 0; flex: 1;">
          <span class="font-mono" style="font-size: 0.7rem; font-weight: 600; color: #a7f3d0; white-space: nowrap;">🖼️ v5 Event Assets Preview</span>
          <span class="font-mono text-muted" style="font-size: 0.67rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(labelText)}</span>
          ${countBadge}
        </div>
        <button type="button" class="btn btn-xs btn-green" id="tl-v5-preview-toggle">▾ Expand Assets Preview</button>
      </div>
    `;
  }

  const data = cachedResponse && cachedResponse.story?.story_id === selectedStoryId ? cachedResponse : null;
  const headerStory = data?.story || activeStory;
  const isUmbrellaHeader = headerStory?.story_kind === 'umbrella';
  const dateRange =
    isUmbrellaHeader && data?.included_events && data.included_events.length > 0
      ? `${data.included_events.length} event timeframe${data.included_events.length === 1 ? '' : 's'}`
      : headerStory?.start_utc
        ? `${headerStory.start_utc.slice(0, 10)}${headerStory.end_utc && headerStory.end_utc.slice(0, 10) !== headerStory.start_utc.slice(0, 10) ? `..${headerStory.end_utc.slice(0, 10)}` : ''}`
        : 'All time';

  const storyPickerOptions = storiesInPeriod
    .map(
      st =>
        `<option value="${st.story_id}"${st.story_id === selectedStoryId ? ' selected' : ''}>${escapeHtml(st.title)} (${escapeHtml(st.story_kind)})</option>`
    )
    .join('');

  const effTotal = data?.effective_total ?? 0;
  const boundCnt = data?.bound_count ?? 0;
  const featCnt = data?.featured_count ?? 0;
  const facesCnt = data?.faces_count ?? 0;
  const namedCnt = data?.named_count ?? 0;
  const exclCnt = data?.excluded_count ?? 0;
  const recCnt = data?.recommended_count ?? 0;
  const rawFilteredTotal = data?.filtered_total ?? (data?.candidates?.length || 0);
  const isStackedView = Boolean(data?.stack_similar && filterMode !== 'excluded');
  const displayTotal = isStackedView ? (data?.stacks_total ?? rawFilteredTotal) : rawFilteredTotal;
  const collapsedCount = isStackedView ? (data?.collapsed_duplicates_count ?? 0) : 0;

  const devicesHtml =
    data && data.devices_in_window.length > 0
      ? `
        <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
          <span class="font-mono text-muted" style="font-size: 0.62rem;">DEVICES:</span>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-dev-btn ${deviceKey === '' ? 'active' : ''}" data-dev-key="">All (${data.window_total})</button>
          ${data.devices_in_window
            .map(
              dv =>
                `<button type="button" class="cleanup-preview-sort-btn tl-v5-prev-dev-btn ${deviceKey === dv.device_key ? 'active' : ''}" data-dev-key="${escapeHtml(dv.device_key)}" title="${dv.selected ? 'Included in event device filter' : 'Excluded by event device filter'}">${escapeHtml(dv.owner_name)} · ${escapeHtml(dv.camera_model)} (${dv.asset_count})</button>`
            )
            .join('')}
        </div>
      `
      : '';

  const paginationHtml = renderV5CandidatePaginationHtml({
    filteredTotal: displayTotal,
    pageOffset,
    pageLimit,
    shownCount: data?.candidates?.length || 0,
    btnClass: 'tl-v5-prev-page',
    itemUnitLabel: isStackedView ? 'decks' : undefined,
    totalAssetsNote: isStackedView ? rawFilteredTotal : undefined,
  });

  const visionEngineTip = data?.vision_engine && data.vision_engine !== 'off'
    ? `Apple Vision (${data.vision_engine}) · cached ${data.vision_cached_count ?? 0}${data.vision_computed_now ? ` · +${data.vision_computed_now} new` : ''}`
    : 'Group visually similar shots into card decks using Apple Vision FeaturePrint';

  const stackBadgeHtml =
    isStackedView && data
      ? `<span class="badge badge-xs badge-cyan font-mono" style="font-size: 0.57rem;" title="${escapeHtml(visionEngineTip)}">${displayTotal} decks${collapsedCount > 0 ? ` · -${collapsedCount}` : ''}</span>`
      : '';

  let gridHtml = '';
  if (isLoading && !data) {
    gridHtml = `<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.72rem;">⏳ Loading assets, face recognition${stackSimilar ? ' &amp; Apple Vision similarity decks' : ''} for event...</div>`;
  } else if (lastError) {
    gridHtml = `<div class="text-center text-red font-mono" style="padding: 1rem; font-size: 0.72rem;">❌ ${escapeHtml(lastError)}</div>`;
  } else if (!data || !data.candidates.length) {
    gridHtml = `<div class="text-center text-muted font-mono" style="padding: 1rem; font-size: 0.71rem;">No assets match this event filter${filterMode === 'all' && !deviceKey ? ' (check UTC range or bind assets manually)' : ''}.</div>`;
  } else {
    const cardsHtml: string[] = [];
    for (const a of data.candidates) {
      const members = a.stack_members || [];
      const stackSize = a.stack_size || members.length || 1;
      const isStack = isStackedView && stackSize > 1 && members.length > 1;
      const stackId = a.stack_id || a.asset_id;
      const isExpanded = isStack && expandedStackId === stackId;
      const boundInDeck = a.stack_bound_count ?? 0;

      const stackPillHtml = isStack
        ? `<button type="button" class="v5-deck-pill tl-v5-prev-deck-toggle${isExpanded ? ' is-expanded' : ''}" data-stack-id="${escapeHtml(stackId)}" title="${isExpanded ? 'Collapse deck' : `Expand ${stackSize} similar shots`} · ${boundInDeck > 0 ? `${boundInDeck} bound inside deck` : 'Click photo to compare in Lightbox'}">🃏 ${stackSize}${boundInDeck > 0 ? ` · 🔗${boundInDeck}` : ''} ${isExpanded ? '▴' : '▾'}</button>`
        : undefined;

      cardsHtml.push(
        renderV5CandidateCardHtml(a, {
          currentStoryId: data.story.story_id,
          currentStoryTitle: data.story.title,
          thumbClass: 'tl-v5-prev-thumb',
          defaultBoundBorderColor: 'rgba(52, 211, 153, 0.65)',
          showBoundHereChip: true,
          stackPillHtml,
          isDeckStack: isStack,
          isDeckExpanded: isExpanded,
          actionButtonsHtml: buildCardActionButtonsHtml(a),
        })
      );

      if (isExpanded) {
        const othersCount = Math.max(0, members.length - 1);
        const topCard = members[0];
        const trayCardsHtml = members
          .map((m, idx) => {
            const simPct = typeof m.similarity_pct === 'number' ? Math.round(m.similarity_pct) : 0;
            const simBadge =
              idx === 0
                ? '<span class="v5-deck-sim-badge is-top" title="Top-ranked shot for active sort">#1 Top</span>'
                : `<span class="v5-deck-sim-badge" title="Apple Vision cosine similarity ${m.similarity_pct?.toFixed(1) ?? ''}% (L2 dist ${m.similarity_distance?.toFixed(3) ?? ''})">${simPct}%</span>`;
            return renderV5CandidateCardHtml(m, {
              currentStoryId: data.story.story_id,
              currentStoryTitle: data.story.title,
              thumbClass: 'tl-v5-deck-member-thumb',
              defaultBoundBorderColor: 'rgba(52, 211, 153, 0.65)',
              showBoundHereChip: true,
              similarityBadgeHtml: simBadge,
              actionButtonsHtml: buildCardActionButtonsHtml(m),
            });
          })
          .join('');

        cardsHtml.push(`
          <div class="v5-deck-tray" data-tray-stack-id="${escapeHtml(stackId)}">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
              <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
                <span class="font-mono" style="font-size: 0.7rem; font-weight: 700; color: #7dd3fc;">🃏 Similar Deck (${members.length} assets)</span>
                <span class="badge badge-xs badge-outline font-mono" style="font-size: 0.57rem;" title="${escapeHtml(visionEngineTip)}">Apple Vision · ${escapeHtml(data.similarity_level || similarityLevel)}</span>
                ${boundInDeck > 0 ? `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.57rem;">🔗 ${boundInDeck} bound</span>` : ''}
              </div>
              <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
                <button type="button" class="btn btn-xs btn-outline tl-v5-deck-compare-btn" data-stack-id="${escapeHtml(stackId)}" style="border-color: rgba(56, 189, 248, 0.55); color: #bae6fd;">🔍 Compare in Lightbox</button>
                ${othersCount > 0 ? `<button type="button" class="btn btn-xs btn-amber tl-v5-deck-exclude-rest-btn" data-stack-id="${escapeHtml(stackId)}" title="Keep '${escapeHtml(topCard.original_filename)}'${topCard.binding_role ? '' : ' (bind as featured)'} and exclude the other ${othersCount} similar shot${othersCount === 1 ? '' : 's'}">🌟 Keep Top &amp; Exclude ${othersCount}</button>` : ''}
                <button type="button" class="btn btn-xs btn-outline tl-v5-deck-close-btn">✕ Close</button>
              </div>
            </div>
            <div class="v5-deck-tray-grid">${trayCardsHtml}</div>
          </div>
        `);
      }
    }

    gridHtml = `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(156px, 1fr)); gap: 0.45rem;${isLoading ? ' opacity: 0.5; pointer-events: none;' : ''}">${cardsHtml.join('')}</div>`;
  }

  return `
    <div style="margin-bottom: 0.7rem; padding: 0.55rem 0.65rem; border-radius: var(--radius-sm); background: rgba(16, 185, 129, 0.05); border: 1px solid rgba(52, 211, 153, 0.38); display: flex; flex-direction: column; gap: 0.45rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
          <span class="font-mono" style="font-size: 0.72rem; font-weight: 700; color: #a7f3d0;">🖼️ v5 Event Assets:</span>
          ${storiesInPeriod.length > 1
            ? `<select id="tl-v5-preview-story-sel" class="form-control font-mono" style="width: auto; margin-top: 0; padding: 0.14rem 0.4rem; font-size: 0.68rem;">${storyPickerOptions}</select>`
            : `<strong style="font-size: 0.78rem; color: #f8fafc;">${escapeHtml(headerStory?.title || 'Event')}</strong>`}
          <span class="badge badge-xs badge-outline font-mono">${escapeHtml(dateRange)}</span>
          <span class="badge badge-xs badge-purple font-mono">${effTotal.toLocaleString()} assets</span>
          ${recCnt > 0 ? `<span class="badge badge-xs badge-cyan font-mono" title="Suggested ln(N) highlights target">🎯 ln(${effTotal})=${recCnt}</span>` : ''}
          <span class="badge badge-xs badge-green font-mono">🔗 ${boundCnt} bound</span>
          ${stackBadgeHtml}
          ${data && data.filtered_out_by_device > 0 ? `<span class="badge badge-xs badge-amber font-mono" title="Assets hidden by event device filter">📱 -${data.filtered_out_by_device} other dev</span>` : ''}
        </div>
        <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: nowrap;">
          ${headerStory ? `<button type="button" class="btn btn-xs btn-outline" id="tl-v5-preview-edit-story">✏️ Edit Story</button>` : ''}
          <button type="button" class="btn btn-xs btn-outline" id="tl-v5-preview-refresh" title="Reload event assets">🔄</button>
          <button type="button" class="btn btn-xs btn-outline" id="tl-v5-preview-toggle">▴ Collapse</button>
        </div>
      </div>

      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
        <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;">
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-filter-btn ${filterMode === 'all' ? 'active' : ''}" data-filter="all">All (${effTotal})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-filter-btn ${filterMode === 'bound' ? 'active' : ''}" data-filter="bound">🔗 Bound (${boundCnt})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-filter-btn ${filterMode === 'featured' ? 'active' : ''}" data-filter="featured">🌟 Featured (${featCnt})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-filter-btn ${filterMode === 'faces' ? 'active' : ''}" data-filter="faces">👥 Faces (${facesCnt})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-filter-btn ${filterMode === 'named' ? 'active' : ''}" data-filter="named">✓ Named (${namedCnt})</button>
          ${exclCnt > 0 ? `<button type="button" class="cleanup-preview-sort-btn tl-v5-prev-filter-btn ${filterMode === 'excluded' ? 'active' : ''}" data-filter="excluded">🚫 Excl (${exclCnt})</button>` : ''}
        </div>
        <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
          <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;" title="${escapeHtml(visionEngineTip)}">
            <button type="button" id="tl-v5-prev-stack-toggle" class="cleanup-preview-sort-btn ${stackSimilar ? 'active' : ''}" ${filterMode === 'excluded' ? 'disabled' : ''}>🃏 Stack Similar</button>
            ${stackSimilar && filterMode !== 'excluded'
              ? `
                <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sim-btn ${similarityLevel === 'tight' ? 'active' : ''}" data-sim="tight" title="Tight threshold (strict bursts)">Tight</button>
                <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sim-btn ${similarityLevel === 'balanced' ? 'active' : ''}" data-sim="balanced" title="Balanced threshold (same scene + cross-device people/time)">Balanced</button>
                <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sim-btn ${similarityLevel === 'loose' ? 'active' : ''}" data-sim="loose" title="Loose threshold (wider scene grouping)">Loose</button>
              `
              : ''}
          </div>
          <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;">
            <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sort-btn ${sortBy === 'score' ? 'active' : ''}" data-sort="score">★ Score</button>
            <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sort-btn ${sortBy === 'people' ? 'active' : ''}" data-sort="people">👥 Rank</button>
            <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sort-btn ${sortBy === 'date' ? 'active' : ''}" data-sort="date">🕒 Date</button>
          </div>
        </div>
      </div>

      ${devicesHtml}
      ${paginationHtml}
      ${gridHtml}
      ${paginationHtml}
    </div>
  `;
}

export function renderV5EventPreviewSectionHtml(storiesInPeriod: TimelineV5Story[]): string {
  if (!storiesInPeriod.length) {
    return '';
  }
  if (selectedStoryId !== null && !storiesInPeriod.some(s => s.story_id === selectedStoryId)) {
    selectedStoryId = null;
    paneExpanded = false;
    expandedStackId = null;
    cachedResponse = null;
  }
  return `<div id="tl-v5-event-preview-host">${buildPreviewInnerHtml(storiesInPeriod)}</div>`;
}

function rerenderHostInPlace(): void {
  const host = document.getElementById('tl-v5-event-preview-host');
  if (!host) return;
  host.innerHTML = buildPreviewInnerHtml(lastStoriesInPeriod);
  bindPreviewHostEvents(host);
}

function bindPreviewHostEvents(host: HTMLElement): void {
  document.getElementById('tl-v5-preview-toggle')?.addEventListener('click', () => {
    if (!paneExpanded) {
      if (selectedStoryId === null && lastStoriesInPeriod.length > 0) {
        selectedStoryId = lastStoriesInPeriod[0].story_id;
      }
      paneExpanded = true;
      void fetchAndRenderPreview(false);
    } else {
      paneExpanded = false;
      rerenderHostInPlace();
    }
  });

  document.getElementById('tl-v5-preview-story-sel')?.addEventListener('change', e => {
    const nextId = Number((e.target as HTMLSelectElement).value || '0');
    if (nextId > 0) {
      selectedStoryId = nextId;
      deviceKey = '';
      pageOffset = 0;
      filterMode = 'all';
      expandedStackId = null;
      void fetchAndRenderPreview(false);
    }
  });

  document.getElementById('tl-v5-preview-refresh')?.addEventListener('click', () => {
    void fetchAndRenderPreview(true);
  });

  document.getElementById('tl-v5-preview-edit-story')?.addEventListener('click', () => {
    if (selectedStoryId !== null) lastCallbacks.onEditStory(selectedStoryId);
  });

  document.getElementById('tl-v5-prev-stack-toggle')?.addEventListener('click', () => {
    if (filterMode === 'excluded') return;
    stackSimilar = !stackSimilar;
    expandedStackId = null;
    pageOffset = 0;
    void fetchAndRenderPreview(false);
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-sim-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextSim = (btn.dataset.sim || 'balanced') as typeof similarityLevel;
      if (nextSim === similarityLevel) return;
      similarityLevel = nextSim;
      expandedStackId = null;
      pageOffset = 0;
      void fetchAndRenderPreview(false);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.filter || 'all') as typeof filterMode;
      if (f === filterMode) return;
      filterMode = f;
      expandedStackId = null;
      pageOffset = 0;
      void fetchAndRenderPreview(false);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = (btn.dataset.sort || 'people') as typeof sortBy;
      if (s === sortBy) return;
      sortBy = s;
      expandedStackId = null;
      pageOffset = 0;
      void fetchAndRenderPreview(false);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-dev-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      deviceKey = btn.dataset.devKey || '';
      expandedStackId = null;
      pageOffset = 0;
      void fetchAndRenderPreview(true);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-page').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextOff = Number(btn.dataset.offset || '0');
      if (Number.isNaN(nextOff) || nextOff === pageOffset) return;
      expandedStackId = null;
      pageOffset = nextOff;
      void fetchAndRenderPreview(false);
    });
  });

  const data = cachedResponse;
  if (!data || !data.candidates.length) return;

  // Card Deck inline expand/collapse pill (stopPropagation so it doesn't open Lightbox)
  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-deck-toggle').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const sid = btn.dataset.stackId || '';
      if (!sid) return;
      expandedStackId = expandedStackId === sid ? null : sid;
      rerenderHostInPlace();
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-deck-close-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      expandedStackId = null;
      rerenderHostInPlace();
    });
  });

  const deckLightboxSort: 'timestamp' | 'score' | 'people' =
    sortBy === 'date' ? 'timestamp' : sortBy === 'score' ? 'score' : 'people';

  // Thumbnail click: stacked card opens deck-scoped Lightbox; singleton opens page Lightbox
  host.querySelectorAll<HTMLElement>('.tl-v5-prev-thumb').forEach(el => {
    el.addEventListener('click', () => {
      const aid = el.dataset.aid || '';
      if (!aid) return;
      const card = data.candidates.find(c => c.asset_id === aid);
      const members = card?.stack_members || [];
      if (data.stack_similar && members.length > 1) {
        openV5DeckLightbox(
          aid,
          members,
          `🃏 Similar Deck (${members.length}) · ${data.story.title}`,
          deckLightboxSort
        );
        return;
      }
      // Singleton: open Lightbox across visible page leaders
      const tmpLabel = `v5 Event · ${data.story.title}`;
      openV5DeckLightbox(aid, data.candidates, tmpLabel, deckLightboxSort);
    });
  });

  // Inside expanded deck tray: member thumbnail opens deck-scoped Lightbox starting at clicked member
  if (expandedStackId) {
    const activeDeck = data.candidates.find(c => (c.stack_id || c.asset_id) === expandedStackId);
    const activeMembers = activeDeck?.stack_members || [];
    if (activeDeck && activeMembers.length > 1) {
      wireV5CandidateThumbLightbox(
        host,
        activeMembers,
        '.tl-v5-deck-member-thumb',
        `🃏 Similar Deck (${activeMembers.length}) · ${data.story.title}`
      );
      host.querySelectorAll<HTMLButtonElement>('.tl-v5-deck-compare-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          openV5DeckLightbox(
            activeMembers[0].asset_id,
            activeMembers,
            `🃏 Similar Deck (${activeMembers.length}) · ${data.story.title}`,
            deckLightboxSort
          );
        });
      });
      host.querySelectorAll<HTMLButtonElement>('.tl-v5-deck-exclude-rest-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (selectedStoryId === null) return;
          const topItem = activeMembers[0];
          const otherIds = activeMembers.slice(1).map(m => m.asset_id);
          if (!otherIds.length) return;
          btn.disabled = true;
          try {
            if (!topItem.binding_role || topItem.binding_role === 'exclude') {
              const role = data.story.story_kind === 'theme' ? 'example' : 'featured';
              await fetch(`/api/media/v5/stories/${selectedStoryId}/bind-asset`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  asset_id: topItem.asset_id,
                  binding_role: role,
                  asset_when_label: topItem.asset_when_label || '',
                  selection_provenance: {
                    source: 'v5_event_deck_keep_top',
                    story_id: selectedStoryId,
                    sort_by: sortBy,
                    deck_size: activeMembers.length,
                  },
                }),
              });
            }
            await fetch(`/api/media/v5/stories/${selectedStoryId}/batch-bind-assets`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                asset_ids: otherIds,
                binding_role: 'exclude',
              }),
            });
            expandedStackId = null;
            clearV5EventPreviewCache();
            window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
            await fetchAndRenderPreview(true);
          } finally {
            btn.disabled = false;
          }
        });
      });
    }
  }

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-story').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.aid || '';
      const item = findCandidateAcrossDecks(data, aid);
      if (!item) return;
      void openV5AssetBindModal(
        {
          asset_id: item.asset_id,
          original_filename: item.original_filename,
          date_created_utc: item.date_created_utc,
          device: item.camera_model,
          score_normalized: item.score_normalized,
          people_rank_score: item.people_rank_score,
          recognized_people: item.recognized_people,
          selection_provenance: {
            source: 'v5_event_preview',
            story_id: data.story.story_id,
            sort_by: sortBy,
          },
        },
        () => {
          clearV5EventPreviewCache();
          void fetchAndRenderPreview(true);
          lastCallbacks.onMutated();
        }
      );
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-feature').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.aid || '';
      const curRole = btn.dataset.role || '';
      if (!aid || selectedStoryId === null) return;
      btn.disabled = true;
      try {
        if (curRole === 'featured' || curRole === 'example') {
          await fetch(`/api/media/v5/stories/${selectedStoryId}/assets/${encodeURIComponent(aid)}`, {
            method: 'DELETE',
          });
        } else {
          const item = findCandidateAcrossDecks(data, aid);
          const role = data.story.story_kind === 'theme' ? 'example' : 'featured';
          await fetch(`/api/media/v5/stories/${selectedStoryId}/bind-asset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              asset_id: aid,
              binding_role: role,
              asset_when_label: item?.asset_when_label || '',
              selection_provenance: {
                source: 'v5_event_preview',
                story_id: selectedStoryId,
                sort_by: sortBy,
                score_normalized: item?.score_normalized,
                people_rank_score: item?.people_rank_score,
              },
            }),
          });
        }
        clearV5EventPreviewCache();
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        await fetchAndRenderPreview(true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-all-media').forEach(btn => {
    btn.addEventListener('click', () => {
      void openAssetInAllMediaPhotos(btn.dataset.aid || '', btn.dataset.fn || '', btn);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-exclude').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.aid || '';
      const curRole = btn.dataset.role || '';
      if (!aid || selectedStoryId === null) return;
      btn.disabled = true;
      try {
        if (curRole === 'exclude') {
          await fetch(`/api/media/v5/stories/${selectedStoryId}/assets/${encodeURIComponent(aid)}`, {
            method: 'DELETE',
          });
        } else {
          await fetch(`/api/media/v5/stories/${selectedStoryId}/bind-asset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              asset_id: aid,
              binding_role: 'exclude',
            }),
          });
        }
        clearV5EventPreviewCache();
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        await fetchAndRenderPreview(true);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

export function wireV5EventPreviewSection(
  storiesInPeriod: TimelineV5Story[],
  callbacks: WireCallbacks
): void {
  lastStoriesInPeriod = storiesInPeriod;
  lastCallbacks = callbacks;
  const host = document.getElementById('tl-v5-event-preview-host');
  if (!host) return;
  bindPreviewHostEvents(host);
  if (paneExpanded && selectedStoryId !== null && !cacheMatchesSelection() && !isLoading) {
    void fetchAndRenderPreview(false);
  }
}

function toTimelineV5StoryStub(ev: TimelineV5EventSummary): TimelineV5Story {
  return {
    story_id: ev.story_id,
    parent_story_id: ev.parent_story_id,
    since_milestone_id: null,
    story_kind: ev.story_kind,
    timeline_significance: ev.timeline_significance,
    title: ev.title,
    narrative_template: '',
    story_prose: ev.rendered_story || '',
    start_utc: ev.start_utc,
    end_utc: ev.end_utc,
    anchor_utc: ev.anchor_utc,
    date_precision: 'day',
    device_filter: ev.device_filter || [],
    curation_rules: {},
    created_at_utc: '',
    updated_at_utc: '',
    rendered_story: ev.rendered_story,
    bound_assets_count: ev.bound_assets_count,
    featured_count: ev.featured_count,
    cover_asset_id: ev.cover_asset_id,
    date_min: ev.date_min,
    date_max: ev.date_max,
    parent_title: ev.parent_title,
  };
}

export function openStandaloneUmbrellaDrawer(
  story: TimelineV5EventSummary,
  allEvents: TimelineV5EventSummary[],
  callbacks: StandaloneUmbrellaCallbacks
): void {
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (!detailEl) return;

  activeStandaloneUmbrellaId = story.story_id;
  activeStandaloneCallbacks = callbacks;
  activeStandaloneAllEvents = allEvents;

  const windows: Array<{ story_id: number; title: string; date_min: string; date_max: string }> =
    story.included_windows && story.included_windows.length > 0
      ? story.included_windows
      : allEvents
          .filter(c => c.parent_story_id === story.story_id)
          .map(c => ({
            story_id: c.story_id,
            title: c.title,
            date_min: c.date_min || '',
            date_max: c.date_max || c.date_min || '',
          }));

  const chipsHtml = windows.length
    ? `<div style="display: flex; align-items: center; gap: 0.32rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.65rem;">INCLUDED EVENTS:</span>
        ${windows
          .map(
            w =>
              `<button type="button" class="btn btn-xs btn-outline tl-umb-drawer-child" data-sid="${w.story_id}" data-dmin="${escapeHtml(w.date_min)}" data-dmax="${escapeHtml(w.date_max || w.date_min)}" style="border-color: rgba(96, 165, 250, 0.5); color: #bfdbfe; background: rgba(59, 130, 246, 0.12);" title="Jump to '${escapeHtml(w.title)}'">📅 ${escapeHtml(w.title)}${w.date_min ? ` (${escapeHtml(w.date_min)}${w.date_max && w.date_max !== w.date_min ? `..${escapeHtml(w.date_max)}` : ''})` : ''}</button>`
          )
          .join('')}
      </div>`
    : '<div class="font-mono text-muted" style="font-size: 0.68rem;">No dated child events attached yet.</div>';

  const stub = toTimelineV5StoryStub(story);
  selectV5EventForPreview(story.story_id, true);

  detailEl.dataset.drawerMode = 'umbrella';
  detailEl.style.display = 'block';
  detailEl.innerHTML = `
    <div style="background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(96, 165, 250, 0.52); border-radius: var(--radius-sm); padding: 0.72rem 0.85rem; display: flex; flex-direction: column; gap: 0.55rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
          <strong style="font-size: 0.84rem; color: #eff6ff;">☂️ ${escapeHtml(story.title)}</strong>
          <span class="badge badge-xs badge-cyan font-mono" style="border-color: rgba(96, 165, 250, 0.55); color: #bfdbfe;">v5 · umbrella</span>
          <span class="badge badge-xs badge-outline font-mono" style="color: #93c5fd; border-color: rgba(96, 165, 250, 0.35);">${windows.length} included event timeframe${windows.length === 1 ? '' : 's'} · assets from included events only</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.3rem;">
          <button type="button" class="btn btn-xs btn-green" id="tl-umb-drawer-edit">✏️ Edit Story</button>
          <button type="button" class="btn btn-xs btn-outline" id="tl-umb-drawer-close" title="Close umbrella view">✕ Close</button>
        </div>
      </div>
      ${chipsHtml}
      ${renderV5EventPreviewSectionHtml([stub])}
    </div>
  `;

  document.getElementById('tl-umb-drawer-close')?.addEventListener('click', () => {
    const cb = activeStandaloneCallbacks;
    closeStandaloneUmbrellaDrawer();
    cb?.onClose();
  });
  document.getElementById('tl-umb-drawer-edit')?.addEventListener('click', () => {
    callbacks.onEditStory(story.story_id);
  });
  detailEl.querySelectorAll<HTMLButtonElement>('.tl-umb-drawer-child').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      const dMin = btn.dataset.dmin || '';
      const dMax = btn.dataset.dmax || dMin;
      if (sid > 0) {
        callbacks.onJumpToChildEvent(sid, dMin, dMax);
      }
    });
  });

  wireV5EventPreviewSection([stub], {
    onMutated: callbacks.onMutated,
    onEditStory: callbacks.onEditStory,
  });
}

export function refreshActiveUmbrellaDrawer(updatedEvents: TimelineV5EventSummary[]): void {
  if (activeStandaloneUmbrellaId === null || !activeStandaloneCallbacks) return;
  const next = updatedEvents.find(e => e.story_id === activeStandaloneUmbrellaId);
  if (!next) {
    const cb = activeStandaloneCallbacks;
    closeStandaloneUmbrellaDrawer();
    cb.onClose();
    return;
  }
  activeStandaloneAllEvents = updatedEvents;
  openStandaloneUmbrellaDrawer(next, activeStandaloneAllEvents, activeStandaloneCallbacks);
}
