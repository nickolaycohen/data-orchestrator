// ==========================================================================
// Mode [G] Expanded Grouping Body Renderer & Row Actions
// ==========================================================================

import type {
  AllGroupingsResponse,
  GroupingAssetsResponse,
  RemoveMomentAssetsResponse,
  UnifiedGroupingAssetItem,
  UnifiedGroupingItem,
} from '../types/api.ts';
import {
  PEOPLE_RANK_FORMULA_SUMMARY,
  compareAssetsByPeopleRank,
  computePeopleRankBreakdown,
  escapeHtml,
  formatBytes,
  formatDuration,
  formatPeopleRankTooltip,
} from '../utils/formatters.ts';
import { openPersonalOutboxFolder } from './assetStatusList.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openSplitSubeventsModal } from './splitSubeventsModal.ts';

export interface AllGroupingsExpandedDeps {
  getAllGroupingsData: () => AllGroupingsResponse | null;
  getSearchQuery: () => string;
  getShowAllMediaSourceLinks: () => boolean;
  setAllGroupingsLoaded: (val: boolean) => void;
  getAssetsCache: () => Map<string, UnifiedGroupingAssetItem[]>;
  getSelectedIdsMap: () => Map<string, Set<string>>;
  getCuratedOnlySet: () => Set<string>;
  registerUnifiedAssetsForPreview: (assets: UnifiedGroupingAssetItem[], groupName: string, histMin: number) => void;
  batchStatusBadgeClass: (code: string) => string;
  fetchAllUnifiedGroupings: (force?: boolean) => Promise<void>;
  computeExpectedCuratedStats: (poolTotal: number) => { expected: number; lnRaw: number };
  openResolveDisjointModal: (
    momentName: string,
    suggestedTarget?: string,
    options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
  ) => Promise<void>;
  openPublishMomentModal: (momentName: string) => Promise<void>;
  fetchPlannerOverview: (force?: boolean, modeTarget?: 'b' | 'm' | 'all') => Promise<void>;
  fetchMemoriesFolders: () => Promise<void>;
  beginApplePhotosSyncLock: (msg: string) => void;
  cancelApplePhotosSyncLock: () => void;
  refreshMediaMetrics: () => void;
}

let deps!: AllGroupingsExpandedDeps;

export function setupAllGroupingsExpanded(initDeps: AllGroupingsExpandedDeps): void {
  deps = initDeps;
}

export async function ensureGroupingAssetsLoaded(g: UnifiedGroupingItem): Promise<UnifiedGroupingAssetItem[]> {
  const assetsCache = deps.getAssetsCache();
  if (assetsCache.has(g.grouping_id)) {
    return assetsCache.get(g.grouping_id) || [];
  }
  if (g.inline_assets) {
    assetsCache.set(g.grouping_id, g.inline_assets);
    deps.registerUnifiedAssetsForPreview(g.inline_assets, g.name, deps.getAllGroupingsData()?.historical_min || 0.5315);
    return g.inline_assets;
  }
  const qs = new URLSearchParams({ moment_name: g.name });
  const res = await fetch(`/api/media/planner/grouping-assets?${qs.toString()}`);
  const data: GroupingAssetsResponse = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const assets = data.assets || [];
  assetsCache.set(g.grouping_id, assets);
  deps.registerUnifiedAssetsForPreview(assets, g.name, data.historical_min || deps.getAllGroupingsData()?.historical_min || 0.5315);
  return assets;
}

export function getOrInitGroupingSelectedSet(
  gid: string,
  assets: UnifiedGroupingAssetItem[],
  poolTotalHint?: number,
  isTaggingComplete = true,
  isUmbrella = false
): Set<string> {
  const selectedIdsMap = deps.getSelectedIdsMap();
  if (!selectedIdsMap.has(gid)) {
    const sel = new Set<string>();
    const nonDups = assets.filter(a => !a.is_duplicate_copy);
    if (isUmbrella) {
      // For Umbrella Events, check all current member assets so unchecking outliers lets you remove them in 1 click
      assets.forEach(a => sel.add(a.asset_id));
    } else if (!isTaggingComplete) {
      // Before Moment Tagging is complete, select ALL non-duplicate event assets for Step 1 Moment Creation
      (nonDups.length ? nonDups : assets).forEach(a => sel.add(a.asset_id));
    } else {
      const dupsCnt = Math.max(0, assets.length - nonDups.length);
      const rawPoolN = Math.max(poolTotalHint || 0, assets.length);
      const poolN = dupsCnt > 0 && nonDups.length > 0 ? Math.max(1, rawPoolN - dupsCnt) : rawPoolN;
      const { expected } = deps.computeExpectedCuratedStats(poolN);
      const existingCurated = assets.filter(a => a.in_curated && a.in_organizer_library);
      if (existingCurated.length > 0 && existingCurated.length === expected) {
        existingCurated.forEach(a => sel.add(a.asset_id));
      } else {
        const ranked = [...(nonDups.length ? nonDups : assets)].sort(compareAssetsByPeopleRank);
        ranked.slice(0, expected).forEach(a => sel.add(a.asset_id));
      }
    }
    selectedIdsMap.set(gid, sel);
  }
  return selectedIdsMap.get(gid)!;
}

export function renderExpandedGroupingBodyHtml(g: UnifiedGroupingItem, assets: UnifiedGroupingAssetItem[]): string {
  if (!assets.length) {
    return '<div class="text-muted font-mono" style="padding: 0.6rem;">No active assets found in this grouping.</div>';
  }
  const isPersonalAlbumExp = Boolean(g.is_personal_album);
  const isTaggingCompleteExp = g.kind === 'moment' && Boolean(g.is_tagged) && !isPersonalAlbumExp;
  const selSet = getOrInitGroupingSelectedSet(
    g.grouping_id,
    assets,
    g.event_total_assets || g.total_assets,
    isTaggingCompleteExp,
    Boolean(g.has_subevents)
  );
  const curatedOnly = deps.getCuratedOnlySet().has(g.grouping_id);
  const keeperRankMap = new Map<string, number>();
  let kCounter = 0;
  assets.forEach(a => {
    if (selSet.has(a.asset_id)) {
      kCounter += 1;
      keeperRankMap.set(a.asset_id, kCounter);
    }
  });
  const selCount = keeperRankMap.size;
  const allChecked = assets.length > 0 && assets.every(a => selSet.has(a.asset_id));

  const nonDupsForExp = assets.filter(a => !a.is_duplicate_copy);
  const dupsCountExp = Math.max(0, assets.length - nonDupsForExp.length);
  const rawEvTotExp = g.event_total_assets || g.total_assets;
  const evTotExp = dupsCountExp > 0 && nonDupsForExp.length > 0 ? Math.max(1, rawEvTotExp - dupsCountExp) : rawEvTotExp;
  const { expected: expCurExp, lnRaw: expLnExp } = deps.computeExpectedCuratedStats(evTotExp);
  const effectiveExpExp = dupsCountExp > 0 ? expCurExp : (g.expected_curated_count ?? expCurExp);
  const effectiveLnExp = dupsCountExp > 0 ? expLnExp : (g.expected_curated_ln ?? expLnExp);
  const isCuratedExp =
    Boolean(g.curation_matches_log) &&
    (g.moment_status === 'M300' ||
      g.moment_status === 'M400' ||
      g.moment_status === 'M450' ||
      g.moment_status === 'M500' ||
      g.curated_count > 0);
  const isCompletedM500Exp = g.moment_status === 'M500' && g.published_count > 0;
  const pendingPubExp = isCuratedExp ? (g.pending_publish_count ?? Math.max(0, g.curated_count - g.published_count)) : 0;

  const expAllMediaFolder =
    (g.photos_folders || []).find(pf => pf.library_scope !== 'organizer') || (g.source_all_media_folders || [])[0];
  const expRemoveAlbum = expAllMediaFolder?.album_name || g.name;
  const expRemovePath = expAllMediaFolder?.full_path || '';
  const expSampleAid = assets[0]?.asset_id || g.preview_assets?.[0]?.asset_id || '';
  const expDedupBtn =
    g.is_duplicate_group && !g.is_deduped_group && g.duplicate_of_moment
      ? `<button type="button" class="btn btn-xs btn-amber btn-ugrp-exp-dedup" data-grouping-id="${escapeHtml(g.grouping_id)}" title="${escapeHtml(`Deduplicate against '${g.duplicate_of_moment}' — merges DB tags & switches button to Remove (All-Media link)`)}">♻️ Dedup</button>`
      : '';

  const lockedCurateExpBtn = `<button type="button" class="btn btn-xs btn-outline" disabled style="opacity: 0.45; cursor: not-allowed;" title="Locked — complete Moment Tagging (Step 1: Tagging &amp; Moment Creation · Step 2: Merge Event Assets) first before Manual Curation">🔒 Curate (${effectiveExpExp})</button>`;
  const primaryActionBtn = isPersonalAlbumExp
    ? `<button type="button" class="btn btn-xs btn-cyan btn-ugrp-exp-open-personal-outbox" data-album-name="${escapeHtml(g.personal_album || '')}" title="Open Personal Outbox folder for 'Personal/${escapeHtml(g.personal_album || '')}' in Finder">📂 Open Outbox</button>`
    : g.is_deduped_group
    ? `<button type="button" class="btn btn-xs btn-red btn-ugrp-exp-open-photos" data-is-remove-link="1" data-library-scope="all_media" data-album-name="${escapeHtml(expRemoveAlbum)}" data-full-path="${escapeHtml(expRemovePath)}" data-sample-aid="${escapeHtml(expSampleAid)}" title="${escapeHtml(`Deduped into '${g.duplicate_of_moment || ''}' — open '${expRemoveAlbum}' in All-Media.photoslibrary to manually delete this Moment in Photos`)}">🗑️ Remove in All-Media ↗</button>`
    : g.has_subevents
      ? `${
          assets.length - selCount > 0 && g.in_organizer_library
            ? `<button type="button" class="btn btn-xs btn-red btn-ugrp-remove-unchecked" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Remove the ${assets.length - selCount} unchecked asset(s) from '${escapeHtml(g.name)}' (detaches from Media Organizer album &amp; restores to original All-Media Moment / Unassigned)">🚫 Remove Unchecked (${assets.length - selCount})</button>`
            : ''
        }
         <button type="button" class="btn btn-xs btn-cyan btn-ugrp-split-subevents" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Split Subevents dialog to inspect location/timestamp subgroupings &amp; their scores">🌿 Split Subevents</button>
         <button type="button" class="btn btn-xs btn-outline btn-ugrp-tag-merge" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Edit Umbrella Event tags or Subevents designation">🏷️ Moment Tagging</button>`
      : !isTaggingCompleteExp
      ? g.kind === 'unassigned'
        ? `<button type="button" class="btn btn-xs btn-cyan btn-ugrp-assign-selected" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Moment Tagging (Step 1: Tagging &amp; Moment Creation · Step 2: Merge Event Assets)">🏷️ Moment Tagging (${selCount})</button>
           ${lockedCurateExpBtn}`
        : `${expDedupBtn}
           <button type="button" class="btn btn-xs btn-cyan btn-ugrp-tag-merge" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Moment Tagging (Step 1: Tagging &amp; Moment Creation · Step 2: Merge Event Assets)">🏷️ Moment Tagging</button>
           ${lockedCurateExpBtn}`
      : isCuratedExp && pendingPubExp > 0
        ? `<button type="button" class="btn btn-xs ${g.published_count > 0 ? 'btn-purple' : 'btn-green'} btn-ugrp-publish" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Review & publish curated batch (Step 2B)">🚀 Publish (${g.propose_next_str || pendingPubExp})</button>${
            g.featured_kind === 'asset'
              ? ''
              : `
           <button type="button" class="btn btn-xs btn-outline btn-ugrp-curate" data-grouping-id="${escapeHtml(g.grouping_id)}">🎨 Re-Curate</button>`
          }`
        : isCompletedM500Exp
          ? `<button type="button" class="btn btn-xs btn-outline btn-ugrp-publish" data-grouping-id="${escapeHtml(g.grouping_id)}">🔄 Republish</button>${
              g.featured_kind === 'asset'
                ? ''
                : `
             <button type="button" class="btn btn-xs btn-outline btn-ugrp-curate" data-grouping-id="${escapeHtml(g.grouping_id)}">🎨 Re-Curate</button>`
            }`
          : `${expDedupBtn}
             <button type="button" class="btn btn-xs btn-purple btn-ugrp-curate" data-grouping-id="${escapeHtml(g.grouping_id)}" title="Open Manual Curation (target ${effectiveExpExp} keepers; tagging collapsed by default)">🎨 Manual Curate (${effectiveExpExp})</button>`;

  const nonDupExp = assets.filter(a => !a.is_duplicate_copy);
  const poolForFacesExp = nonDupExp.length ? nonDupExp : assets;
  const facesCountExp = poolForFacesExp.filter(
    a => (a.face_count || 0) > 0 || (a.named_face_count || 0) > 0
  ).length;
  const rankedRecExp = [...poolForFacesExp].sort(compareAssetsByPeopleRank);
  const expRecRankMap = new Map<string, number>();
  rankedRecExp.slice(0, effectiveExpExp).forEach((a, idx) => expRecRankMap.set(a.asset_id, idx + 1));

  const searchQuery = deps.getSearchQuery();
  const showAllMediaSourceLinks = deps.getShowAllMediaSourceLinks();

  const rowsHtml = assets
    .map((a, idx) => {
      const checked = selSet.has(a.asset_id);
      if (curatedOnly && !checked) return '';
      const kRank = keeperRankMap.get(a.asset_id) || 0;
      const expRecRank = expRecRankMap.get(a.asset_id) || 0;
      const recBadge =
        isTaggingCompleteExp && expRecRank > 0
          ? `<span class="badge badge-xs badge-purple font-mono" title="Top ${effectiveExpExp} recommended keeper by face recognition (People-first) + AI score: round(ln(${evTotExp})) = round(${effectiveLnExp.toFixed(2)}) = ${effectiveExpExp}">🎯 Rec #${expRecRank}/${effectiveExpExp} (ln ${evTotExp})</span>`
          : '';
      const bd = computePeopleRankBreakdown(a);
      const rankTip = formatPeopleRankTooltip(a);
      const peopleBadgeExp = bd.hasFaces
        ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml(rankTip)}">${bd.recognizedPeople.length > 0 ? `👥 ${escapeHtml(bd.recognizedPeople.slice(0, 3).join(', '))}${bd.recognizedPeople.length > 3 ? ` +${bd.recognizedPeople.length - 3}` : ''}` : `👤 ${bd.faceCount} face${bd.faceCount === 1 ? '' : 's'}`}</span>`
        : '';
      const peopleRankInlineExp = bd.hasFaces
        ? `<span class="font-mono" style="font-size: 0.69rem; color: #38bdf8; font-weight: 600;" title="${escapeHtml(rankTip)}">👥 Rank ${bd.peopleRankScore.toFixed(4)} (${bd.delta >= 0 ? '+' : ''}${bd.delta.toFixed(3)})</span>`
        : '';
      const expOverTarget = isTaggingCompleteExp && selCount > effectiveExpExp;
      const keeperBadge = checked
        ? isTaggingCompleteExp
          ? `<span class="badge badge-xs ${expOverTarget ? 'badge-amber' : 'badge-green'} font-mono" style="font-weight: 700;">${expOverTarget ? '⚠️' : '★'} Keeper ${kRank} / 🎯 ${effectiveExpExp}</span>`
          : `<span class="badge badge-xs badge-green font-mono" style="font-weight: 700;">★ Included ${kRank}/${selCount}</span>`
        : '<span class="badge badge-xs badge-amber font-mono">⏭️ Unselected</span>';
      const qualBadge = a.qualified
        ? '<span class="badge badge-xs badge-green font-mono">★ QUALIFIED</span>'
        : '<span class="badge badge-xs badge-outline font-mono">Below Thresh</span>';
      const typeBadge =
        a.media_type === 'video'
          ? `<span class="badge badge-xs badge-purple font-mono">VIDEO${a.duration ? ` ${formatDuration(a.duration)}` : ''}</span>`
          : '<span class="badge badge-xs badge-blue font-mono">PHOTO</span>';
      const batchBadge = a.month
        ? `<span class="badge badge-xs ${deps.batchStatusBadgeClass(a.batch_status)} font-mono" title="Month batch ${escapeHtml(a.month)} · Status ${escapeHtml(a.batch_status)}">📅 ${escapeHtml(a.month)} [${escapeHtml(a.batch_status)}]</span>`
        : '';
      const folderChips: string[] = [];
      if (a.in_organizer_library || (a.organizer_folders && a.organizer_folders.length > 0)) {
        const orgPaths = a.organizer_folders && a.organizer_folders.length > 0 ? a.organizer_folders.join(' + ') : 'Media Organizer';
        folderChips.push(
          `<span class="badge badge-xs badge-green font-mono" title="Copied into Media Organizer.photoslibrary: ${escapeHtml(orgPaths)}">⚡ Media Organizer: ${escapeHtml(orgPaths)}</span>`
        );
      }
      if (a.is_published || a.in_published_folder) {
        folderChips.push('<span class="badge badge-xs badge-green font-mono">📢 Published</span>');
      }
      if (a.in_curated && !a.in_published_folder) {
        folderChips.push('<span class="badge badge-xs badge-blue font-mono">✅ Curated</span>');
      }
      if (a.in_to_be_curated) folderChips.push('<span class="badge badge-xs badge-amber font-mono">🟡 TBC</span>');
      if (a.in_moments && !a.in_curated && !a.in_to_be_curated) {
        folderChips.push('<span class="badge badge-xs badge-outline font-mono">📁 Moments</span>');
      }
      const dupBadge = a.is_duplicate_copy
        ? `<span class="badge badge-xs badge-amber font-mono" title="Duplicate of ${escapeHtml(a.duplicate_keeper_filename || 'keeper')}">♻️ Dup</span>`
        : '';
      const sizeStr = a.file_size_bytes ? ` · ${formatBytes(a.file_size_bytes)}` : '';
      const dateStr = a.date_created_utc ? a.date_created_utc.slice(0, 10) : '';
      const tagsHtml =
        a.asset_tags && a.asset_tags.length > 0
          ? `<div style="display: flex; align-items: center; gap: 0.25rem; margin-top: 0.16rem; flex-wrap: wrap;">${a.asset_tags
            .map(t => `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.6rem;">🏷️ ${escapeHtml(t.tag_value)}</span>`)
            .join('')}</div>`
          : '';
      const isSearchFileMatch = Boolean(
        searchQuery &&
        ((a.original_filename || '').toLowerCase().includes(searchQuery) ||
          (a.asset_id || '').toLowerCase().includes(searchQuery))
      );
      const searchMatchBadge = isSearchFileMatch
        ? '<span class="badge badge-xs badge-blue font-mono" style="font-weight: 700;">🔍 Search Match</span>'
        : '';
      const rowStateCls = checked ? ' is-selected' : ' is-unselected-grey';
      return `
        <div class="publish-asset-row${rowStateCls}${a.is_duplicate_copy ? ' is-dup-copy' : ''}" ${isSearchFileMatch ? 'style="border-color: rgba(56, 189, 248, 0.75); box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25);"' : ''}>
          <div class="publish-asset-left">
            <input type="checkbox" class="ugrp-asset-cb" data-grouping-id="${escapeHtml(g.grouping_id)}" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer;" />
            <button type="button" class="disjoint-row-thumb-btn btn-ugrp-preview-asset" data-grouping-id="${escapeHtml(g.grouping_id)}" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Curation Lightbox (Space toggles selection)" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${idx + 1} · ${escapeHtml(a.original_filename || a.asset_id)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                ${searchMatchBadge}
                ${keeperBadge}
                ${recBadge}
                ${peopleBadgeExp}
                ${qualBadge}
                ${typeBadge}
                ${batchBadge}
                ${folderChips.join('')}
                ${dupBadge}
                ${a.primary_owner ? `<span class="badge badge-xs badge-outline font-mono" style="border-color: rgba(148, 163, 184, 0.35); color: #cbd5e1;" title="Asset Creator (device owner)">👤 ${escapeHtml(a.primary_owner)}</span>` : ''}
                <span class="font-mono text-amber" style="font-size: 0.69rem;">Score ${a.score_normalized.toFixed(4)}</span>
                ${peopleRankInlineExp}
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(dateStr)}${escapeHtml(sizeStr)}</span>
              </div>
              ${tagsHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  const orgTargets = g.organizer_target_folders || [];
  const srcAllMedia = g.source_all_media_folders || [];
  const sampleAidExp = assets[0]?.asset_id || g.preview_assets?.[0]?.asset_id || '';
  const orgSummaryBannerHtml =
    orgTargets.length > 0 || srcAllMedia.length > 0
      ? `<div style="display: flex; flex-direction: column; gap: 0.35rem; padding: 0.45rem 0.65rem; margin-bottom: 0.45rem; border-radius: 6px; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.32);">
          ${orgTargets.length > 0
        ? `<div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
                  <div class="font-mono" style="font-size: 0.72rem; color: #6ee7b7; display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                    <strong>⚡ Media Organizer Library:</strong>
                    ${orgTargets
          .map(
            ot =>
              `<button type="button" class="badge badge-xs badge-green font-mono pub-badge-link btn-ugrp-exp-open-photos" data-library-scope="organizer" data-album-name="${escapeHtml(ot.album_name)}" data-full-path="${escapeHtml(ot.full_path)}" data-sample-aid="${escapeHtml(sampleAidExp)}" title="Spotlight ${escapeHtml(ot.full_path)} in Media Organizer.photoslibrary">📁 ${escapeHtml(ot.full_path)} (${ot.matched_count}/${g.total_assets}) ↗</button>`
          )
          .join('')}
                  </div>
                  <span class="font-mono text-muted" style="font-size: 0.67rem;">~/Pictures/Media Organizer.photoslibrary</span>
                </div>`
        : ''
      }
          ${showAllMediaSourceLinks && srcAllMedia.length > 0
        ? `<div class="font-mono" style="font-size: 0.69rem; color: var(--text-secondary); display: flex; align-items: center; gap: 0.38rem; flex-wrap: wrap; padding-top: 0.2rem; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                  <span class="text-muted">📀 Legacy in All-Media (read-only — delete manually in Photos):</span>
                  ${srcAllMedia
          .map(
            am =>
              `<button type="button" class="badge badge-xs badge-outline font-mono pub-badge-link btn-ugrp-exp-open-photos" data-library-scope="all_media" data-album-name="${escapeHtml(am.album_name)}" data-full-path="${escapeHtml(am.full_path)}" data-sample-aid="${escapeHtml(sampleAidExp)}" title="Read-only spotlight in All-Media.photoslibrary: ${escapeHtml(am.full_path)} (${am.all_migrated ? 'all active assets migrated — safe to delete manually in Photos' : `${am.matched_count}/${am.source_total_count} migrated`})">📀 ${escapeHtml(am.parent_folder)}/${escapeHtml(am.album_name)}${am.all_migrated ? ' ✓' : ` (${am.matched_count}/${am.source_total_count})`} ↗</button>`
          )
          .join('')}
                </div>`
        : ''
      }
        </div>`
      : '';

  return `
    ${orgSummaryBannerHtml}
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
      <div style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
        <label style="display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.74rem; cursor: pointer;" class="font-mono">
          <input type="checkbox" class="ugrp-select-all-cb" data-grouping-id="${escapeHtml(g.grouping_id)}" ${allChecked ? 'checked' : ''} />
          <span>Select All</span>
        </label>
        <span class="badge badge-xs badge-green font-mono">${selCount} / ${assets.length} selected</span>
        ${facesCountExp > 0
      ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml(PEOPLE_RANK_FORMULA_SUMMARY)}">👥 ${facesCountExp}/${poolForFacesExp.length} with faces</span>`
      : ''}
        ${isPersonalAlbumExp
      ? `<span class="badge badge-xs badge-cyan font-mono" title="Routed to MBP Private.photoslibrary — excluded from v4 Featured DB">🔒 MBP Personal/${escapeHtml(g.personal_album || '')}</span>`
      : isTaggingCompleteExp
      ? `<span class="badge badge-xs badge-purple font-mono" title="Expected curated count = round(ln(${evTotExp})) = ${effectiveLnExp.toFixed(2)}">🎯 Expected Curated: ${effectiveExpExp} (ln ${evTotExp} = ${effectiveLnExp.toFixed(2)})</span>
               <button type="button" class="btn btn-xs ${curatedOnly ? 'btn-purple' : 'btn-outline'} btn-ugrp-curated-only" data-grouping-id="${escapeHtml(g.grouping_id)}">
                 ${curatedOnly ? `★ Curated Only (${selCount})` : '👁️ Curated Only'}
               </button>`
      : `<span class="badge badge-xs badge-outline font-mono" title="Complete Step 1 Moment Tagging first — Manual Curation unlocks afterward">🔒 Complete Moment Tagging before Curation</span>`
    }
      </div>
      <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
        ${primaryActionBtn}
      </div>
    </div>
    <div class="publish-asset-list" style="max-height: 360px;">
      ${rowsHtml || '<div class="text-center text-muted font-mono" style="padding: 0.75rem;">No selected assets match filter.</div>'}
    </div>
  `;
}

export function wireExpandedGroupingBodyEvents(bodyEl: HTMLElement, g: UnifiedGroupingItem): void {
  const assetsCache = deps.getAssetsCache();
  const selectedIdsMap = deps.getSelectedIdsMap();
  const curatedOnlySet = deps.getCuratedOnlySet();
  const assets = assetsCache.get(g.grouping_id) || [];
  const isTaggingComplete = g.kind === 'moment' && Boolean(g.is_tagged);
  const selSet = getOrInitGroupingSelectedSet(
    g.grouping_id,
    assets,
    g.event_total_assets || g.total_assets,
    isTaggingComplete,
    Boolean(g.has_subevents)
  );
  const rerenderBody = () => {
    bodyEl.innerHTML = renderExpandedGroupingBodyHtml(g, assets);
    wireExpandedGroupingBodyEvents(bodyEl, g);
  };

  bodyEl.querySelector<HTMLInputElement>('.ugrp-select-all-cb')?.addEventListener('change', e => {
    const checked = (e.target as HTMLInputElement).checked;
    selSet.clear();
    if (checked) assets.forEach(a => selSet.add(a.asset_id));
    rerenderBody();
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-curated-only')?.addEventListener('click', () => {
    if (curatedOnlySet.has(g.grouping_id)) {
      curatedOnlySet.delete(g.grouping_id);
    } else {
      curatedOnlySet.add(g.grouping_id);
    }
    rerenderBody();
  });

  bodyEl.querySelectorAll<HTMLInputElement>('.ugrp-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      if (cb.checked) selSet.add(aid);
      else selSet.delete(aid);
      rerenderBody();
    });
  });

  bodyEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-preview-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (!aid) return;
      const nonDupsPrev = assets.filter(a => !a.is_duplicate_copy);
      const dupsPrev = Math.max(0, assets.length - nonDupsPrev.length);
      const rawPoolN = Math.max(g.event_total_assets || g.total_assets, assets.length);
      const poolN = dupsPrev > 0 && nonDupsPrev.length > 0 ? Math.max(1, rawPoolN - dupsPrev) : rawPoolN;
      const { expected: expCnt } = deps.computeExpectedCuratedStats(poolN);
      openCleanupPreviewModal(aid, {
        assetIds: assets.map(a => a.asset_id),
        groupLabel: `${g.name} (${g.moment_status})`,
        hideMarkRemoved: true,
        selectedIds: selSet,
        targetSelectionCount: isTaggingComplete ? expCnt : undefined,
        logPoolTotal: isTaggingComplete ? poolN : undefined,
        defaultSort: 'people',
        onSelectionChange: () => rerenderBody()
      });
    });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-assign-selected')?.addEventListener('click', () => {
    const ids = assets.filter(a => selSet.has(a.asset_id)).map(a => a.asset_id);
    if (!ids.length) return;
    const prefill = /uncategorized/i.test(g.name) ? '' : g.name;
    void deps.openResolveDisjointModal(g.name, prefill, { assetIds: ids, isUnassignedCluster: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-curate-selected')?.addEventListener('click', () => {
    const allIds = assets.map(a => a.asset_id);
    if (!allIds.length) return;
    const prefill = /uncategorized/i.test(g.name) ? '' : g.name;
    void deps.openResolveDisjointModal(g.name, prefill, { assetIds: allIds, isUnassignedCluster: true, isCurateM200: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-curate')?.addEventListener('click', () => {
    void deps.openResolveDisjointModal(g.name, '', { isHistoricalMoment: true, isCurateM200: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-split-subevents')?.addEventListener('click', () => {
    void openSplitSubeventsModal(g.name);
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-remove-unchecked')?.addEventListener('click', async e => {
    const uncheckedIds = assets.filter(a => !selSet.has(a.asset_id)).map(a => a.asset_id);
    if (!uncheckedIds.length) return;
    const ok = window.confirm(
      `Remove ${uncheckedIds.length} unchecked asset(s) from "${g.name}"?\n\n` +
        `• Removes them from Media Organizer / Moments / ${g.name}\n` +
        `• Restores them to their other active All-Media Moment (or Unassigned)\n` +
        `• Leaves All-Media.photoslibrary 100% untouched.`
    );
    if (!ok) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Removing...';
    deps.beginApplePhotosSyncLock(`🍎 Removing ${uncheckedIds.length} asset(s) from ${g.name}…`);
    try {
      const res = await fetch('/api/media/memories/remove-moment-assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ moment_name: g.name, remove_asset_ids: uncheckedIds })
      });
      const out: RemoveMomentAssetsResponse = await res.json();
      deps.cancelApplePhotosSyncLock();
      if (!res.ok || !out.ok) {
        alert(`Failed removing assets: ${out.error || `HTTP ${res.status}`}`);
        btn.disabled = false;
        rerenderBody();
        return;
      }
      assetsCache.delete(g.grouping_id);
      selectedIdsMap.delete(g.grouping_id);
      deps.setAllGroupingsLoaded(false);
      await Promise.all([
        deps.fetchAllUnifiedGroupings(true),
        deps.fetchPlannerOverview(true, 'm'),
        deps.fetchMemoriesFolders()
      ]);
      if (deps.refreshMediaMetrics) deps.refreshMediaMetrics();
    } catch (err: any) {
      deps.cancelApplePhotosSyncLock();
      alert(`Network error removing assets: ${err?.message || 'Unknown error'}`);
      btn.disabled = false;
      rerenderBody();
    }
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-tag-merge')?.addEventListener('click', () => {
    void deps.openResolveDisjointModal(g.name, '', { isHistoricalMoment: true });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-publish')?.addEventListener('click', () => {
    void deps.openPublishMomentModal(g.name);
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-exp-dedup')?.addEventListener('click', async e => {
    const btn = e.currentTarget as HTMLButtonElement;
    await triggerDedupMomentGrouping(g, btn);
  });

  bodyEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-exp-open-photos').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const albName = btn.dataset.albumName || g.name;
      const fullPath = btn.dataset.fullPath || '';
      const sampleAid = btn.dataset.sampleAid || '';
      const libScope = btn.dataset.libraryScope || 'organizer';
      const isRemoveLink = btn.dataset.isRemoveLink === '1';
      const confirmMsg = isRemoveLink
        ? `Open All-Media.photoslibrary (Read-Only) and spotlight "${albName}" so you can manually delete this duplicate Moment in Apple Photos?\n\n(Data Orchestrator never deletes from All-Media directly — once you delete the album in Photos, switch back to Media Organizer.)`
        : `Switch Apple Photos to All-Media.photoslibrary (Read-Only) and spotlight "${albName}"?\n\nData Orchestrator never modifies All-Media — you can inspect or manually delete the legacy album in Photos, then switch back to Media Organizer when ready.`;
      if (libScope === 'all_media' && !window.confirm(confirmMsg)) {
        return;
      }
      btn.disabled = true;
      try {
        await fetch('/api/media/memories/open-photos-album', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            album_name: albName,
            full_path: fullPath,
            sample_asset_id: sampleAid,
            library_scope: libScope
          })
        });
      } finally {
        btn.disabled = false;
      }
    });
  });

  bodyEl.querySelector<HTMLButtonElement>('.btn-ugrp-tag-merge')?.addEventListener('click', () => {
    const ids = assets.filter(a => selSet.has(a.asset_id)).map(a => a.asset_id);
    void deps.openResolveDisjointModal(g.name, '', { assetIds: ids, isHistoricalMoment: true });
  });

  bodyEl.querySelectorAll<HTMLButtonElement>('.btn-ugrp-exp-open-personal-outbox').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      void openPersonalOutboxFolder(btn.dataset.albumName || null, btn);
    });
  });
}

export async function dismissDedupedMomentGrouping(g: UnifiedGroupingItem, btn?: HTMLButtonElement | null): Promise<void> {
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/media/memories/dismiss-deduped-grouping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ duplicate_moment: g.name })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert(`Failed dismissing "${g.name}": ${data.error || `HTTP ${res.status}`}`);
      return;
    }
    await deps.fetchAllUnifiedGroupings(true);
  } catch (err: any) {
    alert(`Network error dismissing "${g.name}": ${err?.message || 'Unknown error'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function triggerDedupMomentGrouping(g: UnifiedGroupingItem, btn?: HTMLButtonElement | null): Promise<void> {
  const canonical = (g.duplicate_of_moment || '').trim();
  if (!canonical) return;
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/media/memories/dedup-grouping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duplicate_moment: g.name,
        canonical_moment: canonical
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert(`Failed deduplicating "${g.name}": ${data.error || `HTTP ${res.status}`}`);
      return;
    }
    deps.getAssetsCache().clear();
    await deps.fetchAllUnifiedGroupings(true);
  } catch (err: any) {
    alert(`Network error deduplicating "${g.name}": ${err?.message || 'Unknown error'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function deleteOrganizerMomentGrouping(g: UnifiedGroupingItem, btn: HTMLButtonElement): Promise<void> {
  const mName = (g.name || '').trim();
  if (!mName) return;
  if (
    !window.confirm(
      `Delete "${mName}" from Media Organizer Photos Library and DB?\n\n(Underlying assets in All-Media are NOT deleted — only the '${mName}' album, DB moment tags/stage, and its links.)`
    )
  ) {
    return;
  }
  const typedConfirm = window.prompt(
    `Double confirmation required.\n\nType DELETE (or "${mName}") to permanently remove "${mName}" from Media Organizer & DB:`
  );
  if (!typedConfirm || (typedConfirm.trim().toUpperCase() !== 'DELETE' && typedConfirm.trim().toLowerCase() !== mName.toLowerCase())) {
    return;
  }
  const origText = btn.textContent || '🗑️';
  btn.disabled = true;
  btn.textContent = '⏳';
  try {
    const res = await fetch('/api/media/memories/delete-organizer-moment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moment_name: mName, sync_to_photos: true })
    });
    const out = await res.json();
    if (!res.ok || !out.ok) {
      alert(`Failed to delete "${mName}": ${out.error || `HTTP ${res.status}`}`);
      return;
    }
    await deps.fetchAllUnifiedGroupings(true);
  } catch (err: any) {
    alert(`Network error deleting "${mName}": ${err?.message || 'Unknown error'}`);
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
}
