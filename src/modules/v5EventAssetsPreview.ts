import type { V5StoryCandidatesResponse } from '../types/api.ts';
import {
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  upsertCandidateAssetMeta,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openAssetInAllMediaPhotos } from './assetStatusList.ts';
import type { TimelineV5Story } from './timelineSwimlane.ts';
import { openV5AssetBindModal } from './v5StoryModal.ts';

let selectedStoryId: number | null = null;
let paneExpanded = false; // collapsed by default
let sortBy: 'score' | 'people' | 'date' = 'score';
let filterMode: 'all' | 'bound' | 'featured' | 'faces' | 'named' | 'excluded' = 'all';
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
  return Boolean(
    cachedResponse &&
      cachedResponse.ok &&
      selectedStoryId !== null &&
      cachedResponse.story?.story_id === selectedStoryId &&
      (cachedResponse.sort_by || 'score') === sortBy &&
      (cachedResponse.filter_mode || 'all') === filterMode &&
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

function buildRoleBadge(role: string | null): string {
  if (!role) return '';
  const cls =
    role === 'featured'
      ? 'badge-amber'
      : role === 'example'
        ? 'badge-purple'
        : role === 'curated'
          ? 'badge-green'
          : role === 'exclude'
            ? 'badge-red'
            : 'badge-cyan';
  const ic =
    role === 'featured'
      ? '🌟'
      : role === 'example'
        ? '💫'
        : role === 'curated'
          ? '✅'
          : role === 'exclude'
            ? '🚫'
            : '➕';
  return `<span class="badge badge-xs ${cls} font-mono" style="font-size: 0.58rem;">${ic} ${escapeHtml(role)}</span>`;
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
  const dateRange =
    headerStory?.start_utc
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
  const filteredTotal = data?.filtered_total ?? (data?.candidates?.length || 0);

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

  const pageStart = filteredTotal > 0 ? pageOffset + 1 : 0;
  const pageEnd = Math.min(filteredTotal, pageOffset + (data?.candidates?.length || 0));
  const curPage = Math.floor(pageOffset / pageLimit) + 1;
  const totalPages = Math.max(1, Math.ceil(filteredTotal / pageLimit));
  const paginationHtml =
    filteredTotal > pageLimit
      ? `
        <div class="font-mono" style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap; padding: 0.26rem 0.5rem; border-radius: 5px; background: rgba(2, 6, 23, 0.35); border: 1px solid rgba(148, 163, 184, 0.16); font-size: 0.67rem;">
          <span class="text-muted">Showing <strong>${pageStart}–${pageEnd}</strong> of <strong>${filteredTotal.toLocaleString()}</strong></span>
          <div style="display: inline-flex; align-items: center; gap: 0.3rem;">
            <button type="button" class="btn btn-xs btn-outline tl-v5-prev-page" data-offset="0" ${curPage <= 1 ? 'disabled' : ''}>« First</button>
            <button type="button" class="btn btn-xs btn-outline tl-v5-prev-page" data-offset="${Math.max(0, pageOffset - pageLimit)}" ${curPage <= 1 ? 'disabled' : ''}>‹ Prev</button>
            <span>Page <strong>${curPage}</strong> / ${totalPages}</span>
            <button type="button" class="btn btn-xs btn-outline tl-v5-prev-page" data-offset="${pageOffset + pageLimit}" ${curPage >= totalPages ? 'disabled' : ''}>Next ›</button>
            <button type="button" class="btn btn-xs btn-outline tl-v5-prev-page" data-offset="${(totalPages - 1) * pageLimit}" ${curPage >= totalPages ? 'disabled' : ''}>Last »</button>
          </div>
        </div>
      `
      : '';

  let gridHtml = '';
  if (isLoading && !data) {
    gridHtml = '<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.72rem;">⏳ Loading assets &amp; face recognition metrics for event...</div>';
  } else if (lastError) {
    gridHtml = `<div class="text-center text-red font-mono" style="padding: 1rem; font-size: 0.72rem;">❌ ${escapeHtml(lastError)}</div>`;
  } else if (!data || !data.candidates.length) {
    gridHtml = `<div class="text-center text-muted font-mono" style="padding: 1rem; font-size: 0.71rem;">No assets match this event filter${filterMode === 'all' && !deviceKey ? ' (check UTC range or bind assets manually)' : ''}.</div>`;
  } else {
    gridHtml = `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(156px, 1fr)); gap: 0.45rem;${isLoading ? ' opacity: 0.5; pointer-events: none;' : ''}">${data.candidates
      .map(a => {
        const bd = computePeopleRankBreakdown(a);
        const rankTip = formatPeopleRankTooltip(a);
        const people = a.recognized_people || [];
        const fc = Math.max(a.face_count || 0, a.named_face_count || 0);
        const isFeatured = a.binding_role === 'featured' || a.binding_role === 'example';
        const isExcluded = a.binding_role === 'exclude';
        const isBoundHere = Boolean(a.binding_role && !isExcluded);
        const otherStories = (a.v5_stories || []).filter(s => s.story_id !== data.story.story_id);
        const borderCol = isFeatured
          ? 'rgba(251, 191, 36, 0.72)'
          : isExcluded
            ? 'rgba(248, 113, 113, 0.45)'
            : isBoundHere
              ? 'rgba(52, 211, 153, 0.65)'
              : otherStories.length > 0
                ? 'rgba(192, 132, 252, 0.5)'
                : 'rgba(148, 163, 184, 0.18)';
        const faceBadge =
          bd.hasFaces
            ? `<span class="font-mono" style="position: absolute; bottom: 4px; left: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2,6,23,0.82); color: #38bdf8; font-size: 0.62rem; font-weight: 700;" title="${escapeHtml(rankTip)}">👥 ${bd.peopleRankScore.toFixed(3)}</span>`
            : '';
        const vidBadge =
          a.media_type === 'video'
            ? '<span class="font-mono" style="position: absolute; top: 4px; left: 4px; padding: 0.05rem 0.22rem; border-radius: 3px; background: rgba(2,6,23,0.8); color: #cbd5e1; font-size: 0.58rem;">🎬</span>'
            : '';
        let roleCorner = '';
        if (isBoundHere) {
          const extraIc = a.binding_role === 'featured' ? ' 🌟' : a.binding_role === 'example' ? ' 💫' : '';
          roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(6, 78, 59, 0.92); border: 1px solid #34d399; color: #6ee7b7; font-size: 0.58rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);" title="Bound to '${escapeHtml(data.story.title)}' (${escapeHtml(a.binding_role || '')})">🔗 Bound${extraIc}</span>`;
        } else if (isExcluded) {
          roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(127, 29, 29, 0.92); border: 1px solid #f87171; color: #fecaca; font-size: 0.58rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);">🚫 Excl</span>`;
        } else if (otherStories.length > 0) {
          const otherTip = `Bound to: ${otherStories.map(os => os.title).join(', ')}`;
          roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(88, 28, 135, 0.92); border: 1px solid #c084fc; color: #e9d5ff; font-size: 0.57rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);" title="${escapeHtml(otherTip)}">🔗 Bound (other)</span>`;
        }
        const boundChips: string[] = [];
        if (isBoundHere) {
          boundChips.push(`<span class="badge badge-xs badge-green font-mono" style="font-size: 0.57rem;">🔗 Bound · ${escapeHtml(a.binding_role || '')}</span>`);
        }
        otherStories.slice(0, 2).forEach(os => {
          boundChips.push(
            `<span class="badge badge-xs badge-purple font-mono" style="font-size: 0.57rem; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="Also bound to v5 ${escapeHtml(os.story_kind)}: ${escapeHtml(os.title)}">${os.story_kind === 'theme' ? '💫' : '📖'} ${escapeHtml(os.title)}</span>`
          );
        });
        if (otherStories.length > 2) {
          boundChips.push(`<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.55rem;">+${otherStories.length - 2}</span>`);
        }
        const boundLine = boundChips.length
          ? `<div style="display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">${boundChips.join('')}</div>`
          : '';
        const peopleLine = people.length
          ? `<div class="font-mono" style="font-size: 0.59rem; color: #38bdf8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(people.join(', '))}">👥 ${escapeHtml(people.join(', '))}</div>`
          : fc > 0
            ? `<div class="font-mono" style="font-size: 0.59rem; color: #7dd3fc;">👤 ${fc} unnamed</div>`
            : '';
        return `
          <div style="display: flex; flex-direction: column; gap: 0.26rem; padding: 0.36rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid ${borderCol};">
            <div class="tl-v5-prev-thumb" data-aid="${escapeHtml(a.asset_id)}" style="position: relative; cursor: pointer; border-radius: 4px; overflow: hidden; aspect-ratio: 4/3; background: rgba(15,23,42,0.8);" title="Preview ${escapeHtml(a.original_filename)}">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
              ${vidBadge}
              ${roleCorner}
              ${faceBadge}
              <span class="font-mono" style="position: absolute; bottom: 4px; right: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2,6,23,0.8); color: #fbbf24; font-size: 0.62rem; font-weight: 700;">★ ${a.score_normalized.toFixed(3)}</span>
            </div>
            <div class="font-mono" style="font-size: 0.64rem; font-weight: 600; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
            <div class="font-mono text-muted" style="font-size: 0.58rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml((a.date_created_utc || '').slice(0, 16))} · ${escapeHtml(a.owner_name)}</div>
            ${peopleLine}
            ${boundLine}
            <div style="display: flex; align-items: center; gap: 0.22rem; margin-top: auto;">
              <button type="button" class="btn btn-xs ${isFeatured ? 'btn-amber' : 'btn-outline'} tl-v5-prev-feature" data-aid="${escapeHtml(a.asset_id)}" data-role="${escapeHtml(a.binding_role || '')}" style="flex: 1; padding: 0.1rem 0.28rem; font-size: 0.6rem;" title="${isFeatured ? 'Remove featured binding' : 'Bind as featured in this v5 Event'}">${isFeatured ? '✓ Feat' : '🌟 Feat'}</button>
              <button type="button" class="btn btn-xs btn-outline tl-v5-prev-story" data-aid="${escapeHtml(a.asset_id)}" style="padding: 0.1rem 0.3rem; font-size: 0.6rem;" title="Edit v5 story details &amp; narrative">📖</button>
              <button type="button" class="btn btn-xs btn-outline tl-v5-prev-all-media" data-aid="${escapeHtml(a.asset_id)}" data-fn="${escapeHtml(a.original_filename)}" style="padding: 0.1rem 0.28rem; font-size: 0.6rem; border-color: rgba(56, 189, 248, 0.4); color: #bae6fd;" title="Verify &amp; open '${escapeHtml(a.original_filename)}' in All-Media.photoslibrary">📀</button>
              <button type="button" class="btn btn-xs ${isExcluded ? 'btn-red' : 'btn-outline'} tl-v5-prev-exclude" data-aid="${escapeHtml(a.asset_id)}" data-role="${escapeHtml(a.binding_role || '')}" style="padding: 0.1rem 0.28rem; font-size: 0.6rem;" title="${isExcluded ? 'Restore to event candidates' : 'Exclude from this event'}">${isExcluded ? '↩' : '🚫'}</button>
            </div>
          </div>
        `;
      })
      .join('')}</div>`;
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
        <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;">
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sort-btn ${sortBy === 'score' ? 'active' : ''}" data-sort="score">★ Score</button>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sort-btn ${sortBy === 'people' ? 'active' : ''}" data-sort="people">👥 Rank</button>
          <button type="button" class="cleanup-preview-sort-btn tl-v5-prev-sort-btn ${sortBy === 'date' ? 'active' : ''}" data-sort="date">🕒 Date</button>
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
      void fetchAndRenderPreview(false);
    }
  });

  document.getElementById('tl-v5-preview-refresh')?.addEventListener('click', () => {
    void fetchAndRenderPreview(true);
  });

  document.getElementById('tl-v5-preview-edit-story')?.addEventListener('click', () => {
    if (selectedStoryId !== null) lastCallbacks.onEditStory(selectedStoryId);
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.filter || 'all') as typeof filterMode;
      if (f === filterMode) return;
      filterMode = f;
      pageOffset = 0;
      void fetchAndRenderPreview(false);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = (btn.dataset.sort || 'score') as typeof sortBy;
      if (s === sortBy) return;
      sortBy = s;
      pageOffset = 0;
      void fetchAndRenderPreview(false);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-dev-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      deviceKey = btn.dataset.devKey || '';
      pageOffset = 0;
      void fetchAndRenderPreview(true);
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-page').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextOff = Number(btn.dataset.offset || '0');
      if (Number.isNaN(nextOff) || nextOff === pageOffset) return;
      pageOffset = nextOff;
      void fetchAndRenderPreview(false);
    });
  });

  const data = cachedResponse;
  if (!data || !data.candidates.length) return;

  const visibleIds = data.candidates.map(c => c.asset_id);
  host.querySelectorAll<HTMLElement>('.tl-v5-prev-thumb').forEach(el => {
    el.addEventListener('click', () => {
      const aid = el.dataset.aid || '';
      if (!aid) return;
      data.candidates.forEach(a => {
        upsertCandidateAssetMeta({
          asset_id: a.asset_id,
          original_filename: a.original_filename,
          camera_model: a.camera_model || 'Library',
          month: (a.date_created_utc || '').slice(0, 7),
          date_created_utc: a.date_created_utc || '',
          score_normalized: a.score_normalized,
          score_quartile: '',
          media_type: a.media_type || 'photo',
          face_count: a.face_count,
          named_face_count: a.named_face_count,
          recognized_people: a.recognized_people,
          avg_face_quality: a.avg_face_quality,
          people_rank_score: a.people_rank_score,
        });
      });
      openCleanupPreviewModal(aid, {
        assetIds: visibleIds,
        groupLabel: `v5 Event · ${data.story.title}`,
        hideMarkRemoved: true,
      });
    });
  });

  host.querySelectorAll<HTMLButtonElement>('.tl-v5-prev-story').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.aid || '';
      const item = data.candidates.find(x => x.asset_id === aid);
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
          const item = data.candidates.find(x => x.asset_id === aid);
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
