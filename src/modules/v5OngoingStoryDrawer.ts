import type { V5StoryCandidatesResponse } from '../types/api.ts';
import {
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  upsertCandidateAssetMeta,
} from '../utils/formatters.ts';
import { openAssetInAllMediaPhotos } from './assetStatusList.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import type { TimelineOngoingV5Story } from './timelineSwimlane.ts';
import { openV5AssetBindModal, openV5StoryEditorModal } from './v5StoryModal.ts';

export interface OngoingDrawerCallbacks {
  onClose: () => void;
  onJumpToPeriod: (period: string) => void;
  onMutated: () => void;
}

let activeStory: TimelineOngoingV5Story | null = null;
let activeCallbacks: OngoingDrawerCallbacks | null = null;
let sortBy: 'score' | 'people' | 'date' = 'date';
let filterMode: 'all' | 'featured' | 'faces' | 'named' | 'excluded' = 'all';
let pageLimit = 60;
let pageOffset = 0;
let cachedResponse: V5StoryCandidatesResponse | null = null;
let isLoading = false;
let lastError = '';
let abortCtrl: AbortController | null = null;

export function getActiveOngoingStoryId(): number | null {
  return activeStory?.story_id ?? null;
}

export function closeOngoingStoryDrawer(): void {
  abortCtrl?.abort();
  abortCtrl = null;
  activeStory = null;
  activeCallbacks = null;
  cachedResponse = null;
  isLoading = false;
  lastError = '';
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (detailEl && detailEl.dataset.drawerMode === 'ongoing') {
    detailEl.style.display = 'none';
    detailEl.innerHTML = '';
    delete detailEl.dataset.drawerMode;
  }
}

export function refreshActiveOngoingStoryDrawer(updatedStories?: TimelineOngoingV5Story[]): void {
  if (!activeStory) return;
  if (Array.isArray(updatedStories)) {
    const next = updatedStories.find(s => s.story_id === activeStory?.story_id);
    if (!next) {
      const cb = activeCallbacks;
      closeOngoingStoryDrawer();
      cb?.onClose();
      return;
    }
    activeStory = next;
  }
  void fetchAndRenderOngoing(true);
}

export async function openOngoingStoryDrawer(
  story: TimelineOngoingV5Story,
  callbacks: OngoingDrawerCallbacks
): Promise<void> {
  const isNewStory = activeStory?.story_id !== story.story_id;
  activeStory = story;
  activeCallbacks = callbacks;
  if (isNewStory) {
    sortBy = 'date';
    filterMode = 'all';
    pageOffset = 0;
    cachedResponse = null;
    lastError = '';
  }
  await fetchAndRenderOngoing(isNewStory);
}

async function fetchAndRenderOngoing(force = false): Promise<void> {
  if (!activeStory) return;
  const storyId = activeStory.story_id;

  if (
    !force &&
    cachedResponse &&
    cachedResponse.ok &&
    cachedResponse.story?.story_id === storyId &&
    (cachedResponse.sort_by || 'date') === sortBy &&
    (cachedResponse.filter_mode || 'all') === filterMode &&
    (cachedResponse.offset || 0) === pageOffset
  ) {
    renderDrawer();
    return;
  }

  abortCtrl?.abort();
  const ctrl = new AbortController();
  abortCtrl = ctrl;
  isLoading = true;
  lastError = '';
  renderDrawer();

  try {
    const qs = new URLSearchParams({
      limit: String(pageLimit),
      offset: String(pageOffset),
      sort_by: sortBy,
      filter_mode: filterMode,
    });
    const res = await fetch(`/api/media/v5/stories/${storyId}/candidates?${qs.toString()}`, {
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
    lastError = err?.message || 'Network error loading ongoing story assets';
    cachedResponse = null;
  } finally {
    if (abortCtrl === ctrl) {
      isLoading = false;
      renderDrawer();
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

function renderDrawer(): void {
  const detailEl = document.getElementById('media-stats-timeline-detail');
  if (!detailEl || !activeStory) return;

  const st = activeStory;
  const data = cachedResponse && cachedResponse.story?.story_id === st.story_id ? cachedResponse : null;
  const effTotal = data?.effective_total ?? st.bound_assets_count;
  const featCnt = data?.featured_count ?? st.featured_count;
  const facesCnt = data?.faces_count ?? 0;
  const namedCnt = data?.named_count ?? 0;
  const exclCnt = data?.excluded_count ?? 0;
  const filteredTotal = data?.filtered_total ?? (data?.candidates?.length || 0);

  const rangeBadgeText = st.start_month
    ? st.since_milestone_title
      ? `Ongoing since ${st.start_month} (🚩 ${st.since_milestone_title}) → ${st.end_month || 'Present'}`
      : `Ongoing since ${st.start_month} → ${st.end_month || 'Present'}`
    : `Ongoing → ${st.end_month || 'Present'}`;

  const narrative = data?.story?.rendered_story || st.rendered_story || '';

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
            <button type="button" class="btn btn-xs btn-outline tl-ong-page" data-offset="0" ${curPage <= 1 ? 'disabled' : ''}>« First</button>
            <button type="button" class="btn btn-xs btn-outline tl-ong-page" data-offset="${Math.max(0, pageOffset - pageLimit)}" ${curPage <= 1 ? 'disabled' : ''}>‹ Prev</button>
            <span>Page <strong>${curPage}</strong> / ${totalPages}</span>
            <button type="button" class="btn btn-xs btn-outline tl-ong-page" data-offset="${pageOffset + pageLimit}" ${curPage >= totalPages ? 'disabled' : ''}>Next ›</button>
            <button type="button" class="btn btn-xs btn-outline tl-ong-page" data-offset="${(totalPages - 1) * pageLimit}" ${curPage >= totalPages ? 'disabled' : ''}>Last »</button>
          </div>
        </div>
      `
      : '';

  let gridHtml = '';
  if (isLoading && !data) {
    gridHtml = '<div class="text-center text-muted font-mono" style="padding: 1.4rem; font-size: 0.72rem;">⏳ Loading assets in ongoing story...</div>';
  } else if (lastError) {
    gridHtml = `<div class="text-center text-red font-mono" style="padding: 1rem; font-size: 0.72rem;">❌ ${escapeHtml(lastError)}</div>`;
  } else if (!data || !data.candidates.length) {
    const emptyMsg =
      effTotal === 0
        ? 'No assets are bound to this ongoing story yet. Open any asset in Top Assets and click its v5 button to attach it here.'
        : 'No assets match the active filter.';
    gridHtml = `<div class="text-center text-muted font-mono" style="padding: 1.15rem; font-size: 0.72rem; border: 1px dashed rgba(45, 212, 191, 0.25); border-radius: var(--radius-sm);">${escapeHtml(emptyMsg)}</div>`;
  } else {
    gridHtml = `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 0.5rem;${isLoading ? ' opacity: 0.55; pointer-events: none;' : ''}">${data.candidates
      .map(a => {
        const bd = computePeopleRankBreakdown(a);
        const rankTip = formatPeopleRankTooltip(a);
        const people = a.recognized_people || [];
        const fc = Math.max(a.face_count || 0, a.named_face_count || 0);
        const isFeatured = a.binding_role === 'featured' || a.binding_role === 'example';
        const isExcluded = a.binding_role === 'exclude';
        const isBoundHere = Boolean(a.binding_role && !isExcluded);
        const otherStories = (a.v5_stories || []).filter(s => s.story_id !== st.story_id);
        const borderCol = isFeatured
          ? 'rgba(251, 191, 36, 0.72)'
          : isExcluded
            ? 'rgba(248, 113, 113, 0.45)'
            : 'rgba(45, 212, 191, 0.55)';
        const faceBadge = bd.hasFaces
          ? `<span class="font-mono" style="position: absolute; bottom: 4px; left: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2,6,23,0.82); color: #38bdf8; font-size: 0.62rem; font-weight: 700;" title="${escapeHtml(rankTip)}">👥 ${bd.peopleRankScore.toFixed(3)}</span>`
          : '';
        const vidBadge =
          a.media_type === 'video'
            ? '<span class="font-mono" style="position: absolute; top: 4px; left: 4px; padding: 0.05rem 0.22rem; border-radius: 3px; background: rgba(2,6,23,0.8); color: #cbd5e1; font-size: 0.58rem;">🎬</span>'
            : '';
        let roleCorner = '';
        if (isBoundHere) {
          const extraIc = a.binding_role === 'featured' ? ' 🌟' : a.binding_role === 'example' ? ' 💫' : '';
          roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(6, 78, 59, 0.92); border: 1px solid #34d399; color: #6ee7b7; font-size: 0.58rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);" title="Bound to '${escapeHtml(st.title)}' (${escapeHtml(a.binding_role || '')})">🔗 Bound${extraIc}</span>`;
        } else if (isExcluded) {
          roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(127, 29, 29, 0.92); border: 1px solid #f87171; color: #fecaca; font-size: 0.58rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);">🚫 Excl</span>`;
        }
        const otherLine = otherStories.length
          ? `<div style="display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">${otherStories
              .slice(0, 2)
              .map(
                os =>
                  `<span class="badge badge-xs badge-purple font-mono" style="font-size: 0.56rem; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="Also bound to v5 ${escapeHtml(os.story_kind)}: ${escapeHtml(os.title)}">${os.story_kind === 'theme' ? '💫' : '📖'} ${escapeHtml(os.title)}</span>`
              )
              .join('')}${otherStories.length > 2 ? `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.54rem;">+${otherStories.length - 2}</span>` : ''}</div>`
          : '';
        const peopleLine = people.length
          ? `<div class="font-mono" style="font-size: 0.59rem; color: #38bdf8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(people.join(', '))}">👥 ${escapeHtml(people.join(', '))}</div>`
          : fc > 0
            ? `<div class="font-mono" style="font-size: 0.59rem; color: #7dd3fc;">👤 ${fc} unnamed</div>`
            : '';
        const whenDetailParts = [a.asset_when_label, a.asset_detail].filter(Boolean);
        const whenDetailLine = whenDetailParts.length
          ? `<div class="font-mono" style="font-size: 0.58rem; color: #99f6e4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(whenDetailParts.join(' · '))}">${escapeHtml(whenDetailParts.join(' · '))}</div>`
          : '';
        const storySnippet = a.rendered_story
          ? `<div class="text-muted" style="font-size: 0.6rem; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;" title="${escapeHtml(a.rendered_story)}">${escapeHtml(a.rendered_story)}</div>`
          : '';

        return `
          <div style="display: flex; flex-direction: column; gap: 0.28rem; padding: 0.38rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.55); border: 1px solid ${borderCol};">
            <div class="tl-ong-thumb" data-aid="${escapeHtml(a.asset_id)}" style="position: relative; cursor: pointer; border-radius: 4px; overflow: hidden; aspect-ratio: 4/3; background: rgba(15,23,42,0.8);" title="Preview ${escapeHtml(a.original_filename)}">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
              ${vidBadge}
              ${roleCorner}
              ${faceBadge}
              <span class="font-mono" style="position: absolute; bottom: 4px; right: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2,6,23,0.8); color: #fbbf24; font-size: 0.62rem; font-weight: 700;">★ ${a.score_normalized.toFixed(3)}</span>
            </div>
            <div class="font-mono" style="font-size: 0.65rem; font-weight: 600; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
            <div class="font-mono text-muted" style="font-size: 0.58rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml((a.date_created_utc || '').slice(0, 16))} · ${escapeHtml(a.owner_name)}</div>
            ${whenDetailLine}
            ${otherLine}
            ${peopleLine}
            ${storySnippet}
            <div style="display: flex; align-items: center; gap: 0.22rem; margin-top: auto;">
              <button type="button" class="btn btn-xs btn-outline tl-ong-story" data-aid="${escapeHtml(a.asset_id)}" style="flex: 1; padding: 0.1rem 0.28rem; font-size: 0.6rem;" title="Edit v5 story details &amp; narrative">📖 Story</button>
              <button type="button" class="btn btn-xs btn-outline tl-ong-all-media" data-aid="${escapeHtml(a.asset_id)}" data-fn="${escapeHtml(a.original_filename)}" style="padding: 0.1rem 0.28rem; font-size: 0.6rem; border-color: rgba(56, 189, 248, 0.4); color: #bae6fd;" title="Verify &amp; open '${escapeHtml(a.original_filename)}' in All-Media.photoslibrary">📀</button>
              <button type="button" class="btn btn-xs btn-outline tl-ong-unbind" data-aid="${escapeHtml(a.asset_id)}" style="padding: 0.1rem 0.28rem; font-size: 0.6rem; color: #fca5a5; border-color: rgba(248, 113, 113, 0.35);" title="Unbind this asset from '${escapeHtml(st.title)}'">✕</button>
            </div>
          </div>
        `;
      })
      .join('')}</div>`;
  }

  detailEl.dataset.drawerMode = 'ongoing';
  detailEl.style.display = 'block';
  detailEl.innerHTML = `
    <div style="background: rgba(15, 23, 42, 0.88); border: 1px solid rgba(45, 212, 191, 0.48); border-radius: var(--radius-sm); padding: 0.75rem 0.85rem; display: flex; flex-direction: column; gap: 0.55rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
          <strong style="font-size: 0.84rem; color: #f0fdfa;">💫 ${escapeHtml(st.title)}</strong>
          <span class="badge badge-xs badge-cyan font-mono" style="border-color: rgba(45, 212, 191, 0.45); color: #99f6e4;">v5 · ${escapeHtml(st.story_kind)}</span>
          <span class="badge badge-xs badge-outline font-mono" style="color: #5eead4; border-color: rgba(45, 212, 191, 0.35);">${escapeHtml(rangeBadgeText)}</span>
          <span class="badge badge-xs badge-purple font-mono">${effTotal.toLocaleString()} asset${effTotal === 1 ? '' : 's'}</span>
          <span class="badge badge-xs badge-amber font-mono">🌟 ${featCnt.toLocaleString()} featured</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
          ${st.start_month ? `<button type="button" class="btn btn-xs btn-outline" id="tl-ong-jump-start" title="Inspect start month ${escapeHtml(st.start_month)}">🔍 Jump to ${escapeHtml(st.start_month)}</button>` : ''}
          <button type="button" class="btn btn-xs btn-green" id="tl-ong-edit-story">✏️ Edit Story</button>
          <button type="button" class="btn btn-xs btn-outline" id="tl-ong-refresh" title="Reload ongoing story assets">🔄</button>
          <button type="button" class="btn btn-xs btn-outline" id="tl-ong-close" title="Close ongoing story view">✕ Close</button>
        </div>
      </div>

      ${narrative ? `<div style="padding: 0.42rem 0.6rem; border-radius: 5px; background: rgba(20, 184, 166, 0.08); border: 1px solid rgba(45, 212, 191, 0.22); font-size: 0.72rem; color: #ccfbf1; line-height: 1.4;">${escapeHtml(narrative)}</div>` : ''}

      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
        <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;">
          <button type="button" class="cleanup-preview-sort-btn tl-ong-filter-btn ${filterMode === 'all' ? 'active' : ''}" data-filter="all">All (${effTotal})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-ong-filter-btn ${filterMode === 'featured' ? 'active' : ''}" data-filter="featured">🌟 Featured / Examples (${featCnt})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-ong-filter-btn ${filterMode === 'faces' ? 'active' : ''}" data-filter="faces">👥 Faces (${facesCnt})</button>
          <button type="button" class="cleanup-preview-sort-btn tl-ong-filter-btn ${filterMode === 'named' ? 'active' : ''}" data-filter="named">✓ Named (${namedCnt})</button>
          ${exclCnt > 0 ? `<button type="button" class="cleanup-preview-sort-btn tl-ong-filter-btn ${filterMode === 'excluded' ? 'active' : ''}" data-filter="excluded">🚫 Excl (${exclCnt})</button>` : ''}
        </div>
        <div class="cleanup-filter-group" style="padding: 0.08rem 0.2rem;">
          <button type="button" class="cleanup-preview-sort-btn tl-ong-sort-btn ${sortBy === 'score' ? 'active' : ''}" data-sort="score">★ Score</button>
          <button type="button" class="cleanup-preview-sort-btn tl-ong-sort-btn ${sortBy === 'people' ? 'active' : ''}" data-sort="people">👥 Rank</button>
          <button type="button" class="cleanup-preview-sort-btn tl-ong-sort-btn ${sortBy === 'date' ? 'active' : ''}" data-sort="date">🕒 Date</button>
        </div>
      </div>

      ${paginationHtml}
      ${gridHtml}
      ${paginationHtml}
    </div>
  `;

  wireDrawerEvents(detailEl, st, data);
}

function wireDrawerEvents(
  detailEl: HTMLElement,
  st: TimelineOngoingV5Story,
  data: V5StoryCandidatesResponse | null
): void {
  document.getElementById('tl-ong-close')?.addEventListener('click', () => {
    const cb = activeCallbacks;
    closeOngoingStoryDrawer();
    cb?.onClose();
  });

  document.getElementById('tl-ong-jump-start')?.addEventListener('click', () => {
    if (st.start_month) activeCallbacks?.onJumpToPeriod(st.start_month);
  });

  document.getElementById('tl-ong-edit-story')?.addEventListener('click', () => {
    void openV5StoryEditorModal({ storyId: st.story_id }, () => {
      activeCallbacks?.onMutated();
      void fetchAndRenderOngoing(true);
    });
  });

  document.getElementById('tl-ong-refresh')?.addEventListener('click', () => {
    void fetchAndRenderOngoing(true);
  });

  detailEl.querySelectorAll<HTMLButtonElement>('.tl-ong-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.filter || 'all') as typeof filterMode;
      if (f === filterMode) return;
      filterMode = f;
      pageOffset = 0;
      void fetchAndRenderOngoing(false);
    });
  });

  detailEl.querySelectorAll<HTMLButtonElement>('.tl-ong-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = (btn.dataset.sort || 'date') as typeof sortBy;
      if (s === sortBy) return;
      sortBy = s;
      pageOffset = 0;
      void fetchAndRenderOngoing(false);
    });
  });

  detailEl.querySelectorAll<HTMLButtonElement>('.tl-ong-page').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextOff = Number(btn.dataset.offset || '0');
      if (Number.isNaN(nextOff) || nextOff === pageOffset) return;
      pageOffset = nextOff;
      void fetchAndRenderOngoing(false);
    });
  });

  if (!data || !data.candidates.length) return;
  const visibleIds = data.candidates.map(c => c.asset_id);

  detailEl.querySelectorAll<HTMLElement>('.tl-ong-thumb').forEach(el => {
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
        groupLabel: `Ongoing Story · ${st.title}`,
        hideMarkRemoved: true,
      });
    });
  });

  detailEl.querySelectorAll<HTMLButtonElement>('.tl-ong-story').forEach(btn => {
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
            source: 'v5_ongoing_drawer',
            story_id: st.story_id,
          },
        },
        () => {
          activeCallbacks?.onMutated();
          void fetchAndRenderOngoing(true);
        }
      );
    });
  });

  detailEl.querySelectorAll<HTMLButtonElement>('.tl-ong-all-media').forEach(btn => {
    btn.addEventListener('click', () => {
      void openAssetInAllMediaPhotos(btn.dataset.aid || '', btn.dataset.fn || '', btn);
    });
  });

  detailEl.querySelectorAll<HTMLButtonElement>('.tl-ong-unbind').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.aid || '';
      if (!aid) return;
      btn.disabled = true;
      try {
        await fetch(`/api/media/v5/stories/${st.story_id}/assets/${encodeURIComponent(aid)}`, {
          method: 'DELETE',
        });
        window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
        activeCallbacks?.onMutated();
        await fetchAndRenderOngoing(true);
      } finally {
        btn.disabled = false;
      }
    });
  });
}
