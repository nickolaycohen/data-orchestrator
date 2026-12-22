import type { V5StoryCandidateItem } from '../types/api.ts';
import {
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  upsertCandidateAssetMeta,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

export type V5CandidateCardItem = V5StoryCandidateItem;

export interface V5PaginationOptions {
  filteredTotal: number;
  pageOffset: number;
  pageLimit: number;
  shownCount: number;
  btnClass: string;
  itemUnitLabel?: string;
  totalAssetsNote?: number;
}

export function renderV5CandidatePaginationHtml(opts: V5PaginationOptions): string {
  const { filteredTotal, pageOffset, pageLimit, shownCount, btnClass, itemUnitLabel, totalAssetsNote } = opts;
  if (filteredTotal <= pageLimit) return '';
  const pageStart = filteredTotal > 0 ? pageOffset + 1 : 0;
  const pageEnd = Math.min(filteredTotal, pageOffset + shownCount);
  const curPage = Math.floor(pageOffset / pageLimit) + 1;
  const totalPages = Math.max(1, Math.ceil(filteredTotal / pageLimit));
  const unitSuffix = itemUnitLabel ? ` ${escapeHtml(itemUnitLabel)}` : '';
  const assetsNote =
    typeof totalAssetsNote === 'number' && totalAssetsNote > filteredTotal
      ? ` <span style="opacity: 0.78;">(${totalAssetsNote.toLocaleString()} assets)</span>`
      : '';
  return `
    <div class="font-mono" style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap; padding: 0.26rem 0.5rem; border-radius: 5px; background: rgba(2, 6, 23, 0.35); border: 1px solid rgba(148, 163, 184, 0.16); font-size: 0.67rem;">
      <span class="text-muted">Showing <strong>${pageStart}–${pageEnd}</strong> of <strong>${filteredTotal.toLocaleString()}</strong>${unitSuffix}${assetsNote}</span>
      <div style="display: inline-flex; align-items: center; gap: 0.3rem;">
        <button type="button" class="btn btn-xs btn-outline ${escapeHtml(btnClass)}" data-offset="0" ${curPage <= 1 ? 'disabled' : ''}>« First</button>
        <button type="button" class="btn btn-xs btn-outline ${escapeHtml(btnClass)}" data-offset="${Math.max(0, pageOffset - pageLimit)}" ${curPage <= 1 ? 'disabled' : ''}>‹ Prev</button>
        <span>Page <strong>${curPage}</strong> / ${totalPages}</span>
        <button type="button" class="btn btn-xs btn-outline ${escapeHtml(btnClass)}" data-offset="${pageOffset + pageLimit}" ${curPage >= totalPages ? 'disabled' : ''}>Next ›</button>
        <button type="button" class="btn btn-xs btn-outline ${escapeHtml(btnClass)}" data-offset="${(totalPages - 1) * pageLimit}" ${curPage >= totalPages ? 'disabled' : ''}>Last »</button>
      </div>
    </div>
  `;
}

export interface V5CandidateCardOptions {
  currentStoryId: number;
  currentStoryTitle: string;
  thumbClass: string;
  defaultBoundBorderColor?: string;
  showBoundHereChip?: boolean;
  showWhenDetailLine?: boolean;
  showStorySnippet?: boolean;
  stackPillHtml?: string;
  similarityBadgeHtml?: string;
  isDeckStack?: boolean;
  isDeckExpanded?: boolean;
  extraCardStyle?: string;
  actionButtonsHtml: string;
}

export function renderV5CandidateCardHtml(
  a: V5CandidateCardItem,
  opts: V5CandidateCardOptions
): string {
  const bd = computePeopleRankBreakdown(a);
  const rankTip = formatPeopleRankTooltip(a);
  const people = a.recognized_people || [];
  const fc = Math.max(a.face_count || 0, a.named_face_count || 0);
  const isFeatured = a.binding_role === 'featured' || a.binding_role === 'example';
  const isExcluded = a.binding_role === 'exclude';
  const isBoundHere = Boolean(a.binding_role && !isExcluded);
  const otherStories = (a.v5_stories || []).filter(s => s.story_id !== opts.currentStoryId);

  const borderCol = isFeatured
    ? 'rgba(251, 191, 36, 0.72)'
    : isExcluded
      ? 'rgba(248, 113, 113, 0.45)'
      : isBoundHere
        ? opts.defaultBoundBorderColor || 'rgba(52, 211, 153, 0.65)'
        : otherStories.length > 0
          ? 'rgba(192, 132, 252, 0.5)'
          : opts.isDeckExpanded
            ? 'rgba(56, 189, 248, 0.85)'
            : 'rgba(148, 163, 184, 0.18)';

  const faceBadge = bd.hasFaces
    ? `<span class="font-mono" style="position: absolute; bottom: 4px; left: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2,6,23,0.82); color: #38bdf8; font-size: 0.62rem; font-weight: 700;" title="${escapeHtml(rankTip)}">👥 ${bd.peopleRankScore.toFixed(3)}</span>`
    : '';
  const vidBadge =
    a.media_type === 'video'
      ? '<span class="font-mono" style="padding: 0.05rem 0.22rem; border-radius: 3px; background: rgba(2,6,23,0.84); color: #cbd5e1; font-size: 0.58rem; line-height: 1.2;">🎬</span>'
      : '';

  const topLeftItems = [opts.stackPillHtml || '', opts.similarityBadgeHtml || '', vidBadge].filter(Boolean);
  const topLeftOverlay = topLeftItems.length
    ? `<div style="position: absolute; top: 4px; left: 4px; z-index: 4; display: inline-flex; align-items: center; gap: 0.2rem; max-width: calc(100% - 62px);">${topLeftItems.join('')}</div>`
    : '';

  let roleCorner = '';
  if (isBoundHere) {
    const extraIc = a.binding_role === 'featured' ? ' 🌟' : a.binding_role === 'example' ? ' 💫' : '';
    roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; z-index: 3; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(6, 78, 59, 0.92); border: 1px solid #34d399; color: #6ee7b7; font-size: 0.58rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);" title="Bound to '${escapeHtml(opts.currentStoryTitle)}' (${escapeHtml(a.binding_role || '')})">🔗 Bound${extraIc}</span>`;
  } else if (isExcluded) {
    roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; z-index: 3; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(127, 29, 29, 0.92); border: 1px solid #f87171; color: #fecaca; font-size: 0.58rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);">🚫 Excl</span>`;
  } else if (otherStories.length > 0) {
    const otherTip = `Bound to: ${otherStories.map(os => os.title).join(', ')}`;
    roleCorner = `<span class="font-mono" style="position: absolute; top: 4px; right: 4px; z-index: 3; padding: 0.08rem 0.3rem; border-radius: 4px; background: rgba(88, 28, 135, 0.92); border: 1px solid #c084fc; color: #e9d5ff; font-size: 0.57rem; font-weight: 700; box-shadow: 0 2px 6px rgba(2,6,23,0.65);" title="${escapeHtml(otherTip)}">🔗 Bound (other)</span>`;
  }

  const whenDetailParts = opts.showWhenDetailLine ? [a.asset_when_label, a.asset_detail].filter(Boolean) : [];
  const whenDetailLine = whenDetailParts.length
    ? `<div class="font-mono" style="font-size: 0.58rem; color: #99f6e4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(whenDetailParts.join(' · '))}">${escapeHtml(whenDetailParts.join(' · '))}</div>`
    : '';

  const boundChips: string[] = [];
  if (opts.showBoundHereChip && isBoundHere) {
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

  const storySnippet =
    opts.showStorySnippet && a.rendered_story
      ? `<div class="text-muted" style="font-size: 0.6rem; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;" title="${escapeHtml(a.rendered_story)}">${escapeHtml(a.rendered_story)}</div>`
      : '';

  const cardInner = `
    <div class="${opts.isDeckStack ? 'v5-deck-card' : ''}" style="display: flex; flex-direction: column; gap: 0.28rem; padding: 0.38rem; border-radius: var(--radius-sm); background: rgba(30, 41, 59, 0.72); border: 1px solid ${borderCol};${opts.extraCardStyle || ''}">
      <div class="${escapeHtml(opts.thumbClass)}" data-aid="${escapeHtml(a.asset_id)}" style="position: relative; cursor: pointer; border-radius: 4px; overflow: hidden; aspect-ratio: 4/3; background: rgba(15,23,42,0.8);" title="Preview ${escapeHtml(a.original_filename)}">
        <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
        ${topLeftOverlay}
        ${roleCorner}
        ${faceBadge}
        <span class="font-mono" style="position: absolute; bottom: 4px; right: 4px; padding: 0.06rem 0.25rem; border-radius: 3px; background: rgba(2,6,23,0.8); color: #fbbf24; font-size: 0.62rem; font-weight: 700;">★ ${a.score_normalized.toFixed(3)}</span>
      </div>
      <div class="font-mono" style="font-size: 0.65rem; font-weight: 600; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(a.original_filename)}">${escapeHtml(a.original_filename)}</div>
      <div class="font-mono text-muted" style="font-size: 0.58rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml((a.date_created_utc || '').slice(0, 16))} · ${escapeHtml(a.owner_name)}</div>
      ${whenDetailLine}
      ${boundLine}
      ${peopleLine}
      ${storySnippet}
      <div style="display: flex; align-items: center; gap: 0.22rem; margin-top: auto;">
        ${opts.actionButtonsHtml}
      </div>
    </div>
  `;

  if (opts.isDeckStack) {
    return `<div class="v5-deck-slot is-stack${opts.isDeckExpanded ? ' is-expanded' : ''}">${cardInner}</div>`;
  }
  return cardInner;
}

function upsertV5CandidatesMeta(candidates: V5CandidateCardItem[]): void {
  candidates.forEach(a => {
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
}

export function openV5DeckLightbox(
  clickedAssetId: string,
  deckMembers: V5CandidateCardItem[],
  groupLabel: string,
  defaultSort: 'timestamp' | 'score' | 'people' = 'people'
): void {
  if (!deckMembers.length) return;
  upsertV5CandidatesMeta(deckMembers);
  openCleanupPreviewModal(clickedAssetId, {
    assetIds: deckMembers.map(m => m.asset_id),
    groupLabel,
    hideMarkRemoved: true,
    defaultSort,
  });
}

export function wireV5CandidateThumbLightbox(
  container: HTMLElement,
  candidates: V5CandidateCardItem[],
  thumbSelector: string,
  groupLabel: string
): void {
  const visibleIds = candidates.map(c => c.asset_id);
  container.querySelectorAll<HTMLElement>(thumbSelector).forEach(el => {
    el.addEventListener('click', () => {
      const aid = el.dataset.aid || '';
      if (!aid) return;
      upsertV5CandidatesMeta(candidates);
      openCleanupPreviewModal(aid, {
        assetIds: visibleIds,
        groupLabel,
        hideMarkRemoved: true,
      });
    });
  });
}
