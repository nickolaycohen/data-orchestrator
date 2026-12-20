import type { DisjointDetailAsset } from '../types/api.ts';
import {
  PEOPLE_RANK_FORMULA_SUMMARY,
  upsertCandidateAssetMeta,
  compareAssetsByPeopleRank,
  computePeopleRankBreakdown,
  escapeHtml,
  formatBytes,
  formatDuration,
  formatPeopleRankTooltip,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import type { CombinedExtraMomentEntry } from './disjointTimeframeDevices.ts';
import type { TaggingEngineState } from './taggingEngine.ts';

export interface DisjointAssetsGridDeps {
  getSourceMomentName: () => string;
  getSourceAssets: () => DisjointDetailAsset[];
  getSelectedIds: () => Set<string>;
  getCombinedExtraMoments: () => Map<string, CombinedExtraMomentEntry>;
  getSourceTagState: () => TaggingEngineState;
  getIsCurateM200: () => boolean;
  getEnforceLogRule: () => boolean;
  setEnforceLogRule: (enabled: boolean) => void;
  getIsCompleted: () => boolean;
  getFilterCuratedOnly: () => boolean;
  getFilterHideDuplicates: () => boolean;
  computeExpectedCuratedStats: (poolTotal: number) => { expected: number; lnRaw: number };
  renderResolveDisjointCombineTray: () => void;
  updateResolveDisjointTargetPreview: () => void;
}

let deps!: DisjointAssetsGridDeps;

export function setupDisjointAssetsGrid(initDeps: DisjointAssetsGridDeps): void {
  deps = initDeps;
}

export function getCombinedPoolTotalCount(onlyUnique = true): number {
  const resolveDisjointAssets = deps.getSourceAssets();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const baseAssets = onlyUnique
    ? resolveDisjointAssets.filter(a => !a.is_duplicate_copy)
    : resolveDisjointAssets;
  let pool = baseAssets.length > 0 ? baseAssets.length : resolveDisjointAssets.length;
  combinedExtraMoments.forEach(entry => {
    if (onlyUnique && entry.allAssets?.length) {
      const nonDupExtra = entry.allAssets.filter(a => !a.is_duplicate_copy).length;
      pool += nonDupExtra > 0 ? nonDupExtra : (entry.totalAssets || entry.assetIds.size);
    } else {
      pool += Math.max(entry.totalAssets || 0, entry.assetIds.size);
    }
  });
  return pool;
}

export function selectTopExpectedKeepersInDialog(): void {
  const resolveDisjointAssets = deps.getSourceAssets();
  if (!resolveDisjointAssets.length) return;
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const poolTotal = getCombinedPoolTotalCount(deps.getFilterHideDuplicates());
  const { expected } = deps.computeExpectedCuratedStats(poolTotal);
  let extraSelected = 0;
  combinedExtraMoments.forEach(entry => {
    extraSelected += entry.assetIds.size;
  });
  const primaryQuota = Math.max(1, expected - extraSelected);
  const nonDups = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
  const ranked = [...(nonDups.length ? nonDups : resolveDisjointAssets)].sort(compareAssetsByPeopleRank);
  resolveDisjointSelectedIds.clear();
  ranked.slice(0, primaryQuota).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
  renderResolveDisjointAssets();
  updateResolveDisjointSelectionSummary();
}

export function selectAllQualifiedKeepersInDialog(): void {
  const resolveDisjointAssets = deps.getSourceAssets();
  if (!resolveDisjointAssets.length) return;
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  resolveDisjointSelectedIds.clear();
  resolveDisjointAssets.forEach(a => {
    if (a.qualified && !a.is_duplicate_copy) {
      resolveDisjointSelectedIds.add(a.asset_id);
    }
  });
  if (resolveDisjointSelectedIds.size === 0) {
    const nonDups = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
    (nonDups.length ? nonDups : resolveDisjointAssets).forEach(a => resolveDisjointSelectedIds.add(a.asset_id));
  }
  renderResolveDisjointAssets();
  updateResolveDisjointSelectionSummary();
}

export function computeHighratedUnselectedPreview(): {
  maxKeeperScore: number;
  highratedIds: Set<string>;
  highratedAssets: Array<{ asset_id: string; score_normalized: number; original_filename?: string }>;
  otherUnselectedCount: number;
  allUnselectedIds: string[];
} {
  const resolveDisjointAssets = deps.getSourceAssets();
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const selectedScores: number[] = [];
  const unselectedItems: Array<{ asset_id: string; score_normalized: number; original_filename?: string }> = [];
  const seenUnsel = new Set<string>();

  resolveDisjointAssets.forEach(a => {
    if (resolveDisjointSelectedIds.has(a.asset_id)) {
      selectedScores.push(a.score_normalized ?? 0);
    } else if (!seenUnsel.has(a.asset_id)) {
      seenUnsel.add(a.asset_id);
      unselectedItems.push({
        asset_id: a.asset_id,
        score_normalized: a.score_normalized ?? 0,
        original_filename: a.original_filename
      });
    }
  });

  combinedExtraMoments.forEach(entry => {
    (entry.allAssets || []).forEach(a => {
      if (entry.assetIds.has(a.asset_id)) {
        selectedScores.push(a.score_normalized ?? 0);
      } else if (!entry.isTimeframeDeviceSelection && !seenUnsel.has(a.asset_id)) {
        seenUnsel.add(a.asset_id);
        unselectedItems.push({
          asset_id: a.asset_id,
          score_normalized: a.score_normalized ?? 0,
          original_filename: a.original_filename
        });
      }
    });
  });

  const poolTotal = getCombinedPoolTotalCount();
  if (!selectedScores.length || !unselectedItems.length || poolTotal < 2) {
    return {
      maxKeeperScore: selectedScores.length ? Math.max(...selectedScores) : 0,
      highratedIds: new Set<string>(),
      highratedAssets: [],
      otherUnselectedCount: unselectedItems.length,
      allUnselectedIds: unselectedItems.map(x => x.asset_id)
    };
  }

  const maxKeeperScore = Math.max(...selectedScores);
  const highratedAssets = unselectedItems
    .filter(a => a.score_normalized > maxKeeperScore)
    .sort((a, b) => b.score_normalized - a.score_normalized);
  const highratedIds = new Set(highratedAssets.map(a => a.asset_id));
  return {
    maxKeeperScore,
    highratedIds,
    highratedAssets,
    otherUnselectedCount: Math.max(0, unselectedItems.length - highratedAssets.length),
    allUnselectedIds: unselectedItems.map(x => x.asset_id)
  };
}

export function refreshExpectedCuratedUI(): void {
  const resolveDisjointMomentName = deps.getSourceMomentName();
  const resolveDisjointAssets = deps.getSourceAssets();
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const resolveDisjointIsCurateM200 = deps.getIsCurateM200();
  const disjointFilterHideDuplicates = deps.getFilterHideDuplicates();

  const pill = document.getElementById('resolve-disjoint-selected-pill');
  const selectedCount = resolveDisjointAssets.filter(a => resolveDisjointSelectedIds.has(a.asset_id)).length;
  const unselectedCount = Math.max(0, resolveDisjointAssets.length - selectedCount);
  let extraSel = 0;
  combinedExtraMoments.forEach(entry => {
    extraSel += entry.assetIds.size;
  });
  const totalSel = selectedCount + extraSel;
  const poolTotal = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const rawTotal = getCombinedPoolTotalCount(false);
  const totalDups = Math.max(0, rawTotal - poolTotal);
  const { expected, lnRaw } = deps.computeExpectedCuratedStats(poolTotal);
  const targetNamePreview =
    ((document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null)?.value || '').trim() ||
    resolveDisjointMomentName ||
    'Moment';
  const hrTargetLabel = `Highrated assets/${targetNamePreview}`;
  const hrPreview = computeHighratedUnselectedPreview();

  const enforceLog = deps.getEnforceLogRule();
  const enforceLogWrap = document.getElementById('resolve-disjoint-enforce-log-wrap');
  const enforceLogCb = document.getElementById('resolve-disjoint-enforce-log-cb') as HTMLInputElement | null;
  if (enforceLogWrap) enforceLogWrap.style.display = resolveDisjointIsCurateM200 ? 'inline-flex' : 'none';
  if (enforceLogCb) enforceLogCb.checked = enforceLog;

  if (pill) {
    pill.textContent = resolveDisjointIsCurateM200
      ? enforceLog
        ? `${selectedCount} / 🎯 ${expected} recommended (${poolTotal} unique${totalDups > 0 ? ` · ${totalDups} dups` : ''})`
        : `${selectedCount} selected (Custom · ln ${poolTotal} ref: ${expected})`
      : `${selectedCount} / ${resolveDisjointAssets.length} event asset(s) included`;
  }

  const expTextEl = document.getElementById('resolve-disjoint-expected-curated-text');
  if (expTextEl) {
    const diff = totalSel - expected;
    const matchCls = !enforceLog
      ? totalSel === 0
        ? 'badge-red'
        : 'badge-green'
      : totalSel === 0
        ? 'badge-red'
        : diff === 0
          ? 'badge-green'
          : resolveDisjointIsCurateM200
            ? 'badge-red'
            : 'badge-amber';
    const mismatchNote =
      enforceLog && resolveDisjointIsCurateM200 && diff !== 0 && poolTotal > 0
        ? `<div class="text-amber" style="width: 100%; font-size: 0.71rem;">⚠️ Must select exactly <strong>${expected}</strong> keeper${expected === 1 ? '' : 's'} (<code>round(ln(${poolTotal})) = ${expected}</code>) to mark Curated &amp; unlock Publish — ${diff > 0 ? `uncheck ${diff} item(s) or click "Select Top ${expected}"` : `check ${Math.abs(diff)} more item(s)`
        } (or uncheck <strong>📐 Log Rule</strong>).</div>`
        : '';
    const hrNote =
      resolveDisjointIsCurateM200 && hrPreview.highratedAssets.length > 0
        ? `<span class="badge badge-xs badge-purple font-mono" title="Unselected event assets scoring higher than highest curated keeper (${hrPreview.maxKeeperScore.toFixed(4)}) will be copied to ${escapeHtml(hrTargetLabel)} in Media Organizer">⚡ ${hrPreview.highratedAssets.length} (&gt; ${hrPreview.maxKeeperScore.toFixed(3)}) ➜ ${escapeHtml(hrTargetLabel)}</span>`
        : '';
    const dupPill =
      totalDups > 0
        ? `<span class="badge badge-xs badge-amber font-mono" title="${totalDups} duplicate copy asset(s) auto-excluded from recommendation scale">♻️ ${totalDups} dups excluded</span>`
        : '';
    const nonDupPool = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
    const poolForFaces = nonDupPool.length > 0 ? nonDupPool : resolveDisjointAssets;
    const facesCount = poolForFaces.filter(
      a => (a.face_count || 0) > 0 || (a.named_face_count || 0) > 0
    ).length;
    const namedAssetsCount = poolForFaces.filter(a => (a.named_face_count || 0) > 0).length;
    const uniquePeople = new Set<string>();
    poolForFaces.forEach(a => (a.recognized_people || []).forEach(p => { if (p) uniquePeople.add(p); }));
    const peopleListTip = uniquePeople.size > 0 ? `Recognized people: ${Array.from(uniquePeople).join(', ')}` : '';
    const faceBannerHtml =
      facesCount > 0
        ? `<div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; width: 100%; margin-top: 0.1rem;">
             <span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml([PEOPLE_RANK_FORMULA_SUMMARY, peopleListTip].filter(Boolean).join(' · '))}">👥 Face Ranking Active: ${facesCount}/${poolForFaces.length} with faces${namedAssetsCount > 0 ? ` · ${namedAssetsCount} named` : ''}</span>
             <span class="text-muted" style="font-size: 0.67rem;">${escapeHtml(PEOPLE_RANK_FORMULA_SUMMARY)}</span>
           </div>`
        : `<div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; width: 100%; margin-top: 0.1rem;">
             <span class="badge badge-xs badge-outline font-mono">🏞️ Face Ranking: 0/${poolForFaces.length} human faces detected — ranking by AI score</span>
           </div>`;
    expTextEl.innerHTML =
      poolTotal > 0
        ? enforceLog
          ? `<div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; width: 100%;">
             <span>📐 <strong>Logarithmic Curation Rule:</strong> <code>round(ln(${poolTotal})) = round(${lnRaw.toFixed(2)}) = ${expected}</code> Recommended Keeper${expected === 1 ? '' : 's'}</span>
             <span class="badge badge-xs ${matchCls} font-mono">${diff === 0
          ? `✅ ${totalSel} / 🎯 ${expected} Selected (Matches ln(${poolTotal}) ✓)`
          : diff > 0
            ? `⚠️ ${totalSel} / 🎯 ${expected} Selected (+${diff} over ln target)`
            : `⚠️ ${totalSel} / 🎯 ${expected} Selected (${diff} vs ln target)`
        }</span>
             ${hrNote}
             ${dupPill}
           </div>
           <div class="text-muted" style="font-size: 0.67rem; width: 100%;">
             📊 <strong>ln(N) Reference Scale:</strong> 1–4 assets ➜ <strong>1</strong> · 5–12 ➜ <strong>2</strong> · 13–33 ➜ <strong>3</strong> · 34–90 ➜ <strong>4</strong> · 91–244 ➜ <strong>5</strong> · 245+ ➜ <strong>6+</strong>
           </div>
           ${faceBannerHtml}
           ${mismatchNote}`
          : `<div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; width: 100%;">
             <span>📐 <strong>Logarithmic Curation Rule:</strong> <span style="color: #94a3b8;">Disabled (Custom count · ref <code>ln(${poolTotal}) = ${expected}</code>)</span></span>
             <span class="badge badge-xs ${matchCls} font-mono">${totalSel > 0
          ? `✅ ${totalSel} Keeper${totalSel === 1 ? '' : 's'} Selected (Custom)`
          : '⚠️ 0 Selected — pick at least 1 keeper'
        }</span>
             ${hrNote}
             ${dupPill}
           </div>
           ${faceBannerHtml}`
        : '<span>🎯 <strong>Expected Curated Target (ln N):</strong> —</span>';
  }

  const selExpBtn = document.getElementById('btn-disjoint-select-expected');
  if (selExpBtn) {
    const hasAnyFaces = resolveDisjointAssets.some(
      a => (a.face_count || 0) > 0 || (a.named_face_count || 0) > 0
    );
    selExpBtn.textContent =
      expected > 0
        ? hasAnyFaces
          ? `👥 Select Top ${expected} (ln ${poolTotal})`
          : `🎯 Select Top ${expected} (ln ${poolTotal})`
        : '🎯 Select Top ln(N)';
    selExpBtn.title = hasAnyFaces
      ? `Auto-select the top ${expected} keepers ranked by face recognition (People-first) + AI score`
      : `Auto-select the top ${expected} highest-scoring non-duplicate assets as curated keepers`;
  }

  const manCurTargetPill = document.getElementById('resolve-disjoint-manual-curate-target-pill');
  if (manCurTargetPill) {
    manCurTargetPill.textContent =
      poolTotal > 0
        ? enforceLog
          ? `🎯 Exp: ${expected} (ln ${poolTotal}) · Selected: ${totalSel}`
          : `Custom · Selected: ${totalSel} (ln ref: ${expected})`
        : `Selected: ${totalSel}`;
  }

  const curateCountsEl = document.getElementById('curate-m200-counts-summary');
  if (curateCountsEl) {
    const destLabel = resolveDisjointIsCurateM200 ? 'Curated' : 'Moments (M100)';
    const targetNote = enforceLog ? `🎯 exp ${expected}` : 'Custom';
    if (resolveDisjointIsCurateM200 && hrPreview.highratedAssets.length > 0) {
      curateCountsEl.textContent = `${totalSel} keeper(s) (${targetNote}) ➜ ${destLabel} · ⚡ ${hrPreview.highratedAssets.length} (> ${hrPreview.maxKeeperScore.toFixed(3)}) ➜ ${hrTargetLabel} · ${hrPreview.otherUnselectedCount} other unselected`;
    } else {
      curateCountsEl.textContent = `${totalSel} keeper(s) (🎯 exp ${expected}) ➜ ${destLabel} · ${unselectedCount} unselected`;
    }
  }
}

export function updateResolveDisjointSelectionSummary(): void {
  refreshExpectedCuratedUI();
  deps.renderResolveDisjointCombineTray();
  if (!deps.getIsCompleted()) {
    deps.updateResolveDisjointTargetPreview();
  }
}

export function renderResolveDisjointAssets(): void {
  const listEl = document.getElementById('resolve-disjoint-asset-list');
  if (!listEl) return;

  const resolveDisjointMomentName = deps.getSourceMomentName();
  const resolveDisjointAssets = deps.getSourceAssets();
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  const resolveDisjointIsCurateM200 = deps.getIsCurateM200();
  const disjointFilterCuratedOnly = deps.getFilterCuratedOnly();
  const disjointFilterHideDuplicates = deps.getFilterHideDuplicates();

  if (!resolveDisjointAssets.length) {
    listEl.innerHTML = '<div class="text-center text-muted" style="padding: 1rem;">No active assets found in DB for this Moment.</div>';
    updateResolveDisjointSelectionSummary();
    return;
  }

  const allAssetIds = resolveDisjointAssets.map(a => a.asset_id);
  const keeperRankMap = new Map<string, number>();
  let kCounter = 0;
  resolveDisjointAssets.forEach(a => {
    if (resolveDisjointSelectedIds.has(a.asset_id)) {
      kCounter += 1;
      keeperRankMap.set(a.asset_id, kCounter);
    }
  });
  const totalSelected = keeperRankMap.size;

  const disjFilterBtn = document.getElementById('btn-disjoint-hide-unselected');
  if (disjFilterBtn) {
    disjFilterBtn.classList.toggle('btn-purple', disjointFilterCuratedOnly);
    disjFilterBtn.classList.toggle('btn-outline', !disjointFilterCuratedOnly);
    disjFilterBtn.textContent = disjointFilterCuratedOnly
      ? `★ Curated Only (${totalSelected})`
      : '👁️ Curated Only';
  }

  const dupCount = resolveDisjointAssets.filter(a => a.is_duplicate_copy).length;
  const disjDupBtn = document.getElementById('btn-disjoint-toggle-duplicates') as HTMLButtonElement | null;
  if (disjDupBtn) {
    if (dupCount > 0) {
      disjDupBtn.style.display = 'inline-flex';
      disjDupBtn.classList.toggle('btn-amber', disjointFilterHideDuplicates);
      disjDupBtn.classList.toggle('btn-outline', !disjointFilterHideDuplicates);
      disjDupBtn.textContent = disjointFilterHideDuplicates
        ? `♻️ Auto-Dedup: ${dupCount} Hidden`
        : `♻️ Show All (${dupCount} Dups)`;
      disjDupBtn.title = disjointFilterHideDuplicates
        ? `${dupCount} duplicate copy assets hidden by auto-deduplication. Click to show all assets.`
        : 'Click to hide duplicate copy assets from manual curation list.';
    } else {
      disjDupBtn.style.display = 'none';
    }
  }

  const poolForCards = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
  const { expected: expForCards, lnRaw: lnForCards } = deps.computeExpectedCuratedStats(poolForCards);
  const nonDupCards = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
  const rankedRecCards = [...(nonDupCards.length ? nonDupCards : resolveDisjointAssets)].sort(compareAssetsByPeopleRank);
  const recommendedCardRank = new Map<string, number>();
  rankedRecCards.slice(0, expForCards).forEach((a, idx) => recommendedCardRank.set(a.asset_id, idx + 1));

  const hrCardTargetName =
    ((document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null)?.value || '').trim() ||
    resolveDisjointMomentName ||
    'Moment';
  const hrPreviewForCards = resolveDisjointIsCurateM200 ? computeHighratedUnselectedPreview() : null;

  listEl.innerHTML = resolveDisjointAssets
    .map((a, idx) => {
      const checked = resolveDisjointSelectedIds.has(a.asset_id);
      if (disjointFilterHideDuplicates && a.is_duplicate_copy && !checked) {
        return '';
      }
      if (disjointFilterCuratedOnly && !checked) {
        return '';
      }
      const kRank = keeperRankMap.get(a.asset_id) || 0;
      const recRank = recommendedCardRank.get(a.asset_id) || 0;
      const recBadge =
        resolveDisjointIsCurateM200 && recRank > 0
          ? `<span class="badge badge-xs badge-purple font-mono" title="Top ${expForCards} recommended keeper by face recognition (People-first) + AI score: round(ln(${poolForCards})) = round(${lnForCards.toFixed(2)}) = ${expForCards}">🎯 Rec #${recRank}/${expForCards} (ln ${poolForCards})</span>`
          : '';
      const bd = computePeopleRankBreakdown(a);
      const rankTip = formatPeopleRankTooltip(a);
      const faceCnt = bd.faceCount;
      const recPeopleList = bd.recognizedPeople;
      const peopleBadge =
        recPeopleList.length > 0 || bd.hasFaces
          ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml(rankTip)}">${recPeopleList.length > 0 ? `👥 ${escapeHtml(recPeopleList.slice(0, 3).join(', '))}${recPeopleList.length > 3 ? ` +${recPeopleList.length - 3}` : ''}` : `👤 ${faceCnt} face${faceCnt === 1 ? '' : 's'}`}</span>`
          : '';
      const peopleRankInline = bd.hasFaces
        ? `<span class="font-mono" style="font-size: 0.69rem; color: #38bdf8; font-weight: 600;" title="${escapeHtml(rankTip)}">👥 Rank ${bd.peopleRankScore.toFixed(4)} (${bd.delta >= 0 ? '+' : ''}${bd.delta.toFixed(3)})</span>`
        : '';
      const closedEyesBadge =
        bd.closedEyesCount > 0
          ? `<span class="badge badge-xs badge-amber font-mono" title="${bd.closedEyesCount} face(s) with closed eyes (−${bd.closedEyesPenalty.toFixed(4)})">😑 Eyes</span>`
          : '';
      const isHighratedUnselected = !checked && Boolean(hrPreviewForCards?.highratedIds.has(a.asset_id));
      const overTarget = resolveDisjointIsCurateM200 && totalSelected > expForCards;
      const keeperBadge = checked
        ? resolveDisjointIsCurateM200
          ? `<span class="badge badge-xs ${overTarget ? 'badge-amber' : 'badge-green'} font-mono" style="font-weight: 700;">${overTarget ? '⚠️' : '★'} Keeper ${kRank} / 🎯 ${expForCards}</span>`
          : `<span class="badge badge-xs badge-green font-mono" style="font-weight: 700;">★ Selected ${kRank}/${totalSelected}</span>`
        : isHighratedUnselected
          ? `<span class="badge badge-xs badge-purple font-mono" title="Score ${a.score_normalized.toFixed(4)} &gt; highest curated keeper (${(hrPreviewForCards?.maxKeeperScore ?? 0).toFixed(4)}) — will be copied to Highrated assets / ${escapeHtml(hrCardTargetName)} in Media Organizer">⚡ ➜ Highrated assets/${escapeHtml(hrCardTargetName)}</span>`
          : '<span class="badge badge-xs badge-amber font-mono">⏭️ Unselected</span>';
      const qualBadge = a.qualified
        ? '<span class="badge badge-xs badge-green font-mono">★ QUALIFIED</span>'
        : '<span class="badge badge-xs badge-outline font-mono">Below Threshold</span>';
      const typeBadge =
        a.media_type === 'video'
          ? `<span class="badge badge-xs badge-purple font-mono">VIDEO${a.duration ? ` ${formatDuration(a.duration)}` : ''}</span>`
          : '<span class="badge badge-xs badge-blue font-mono">PHOTO</span>';
      const enrichList = a.duplicate_enrichment_flags || [];
      const enrichTip = enrichList.length > 0
        ? ` · ★ Enriched (${enrichList.join(', ')}) — will auto-roll up to keeper on dedup`
        : '';
      const dupTip = a.is_duplicate_copy
        ? `Duplicate of ${a.duplicate_keeper_filename || 'another asset'}${a.duplicate_keeper_moment ? ` in "${a.duplicate_keeper_moment}"` : ''} (${a.duplicate_match_tier || 'Match'}${a.duplicate_similarity_pct ? ` · ${a.duplicate_similarity_pct}%` : ''})${enrichTip} — unchecked by default`
        : '';
      const dupBadge = a.is_duplicate_copy
        ? `<span class="badge badge-xs badge-amber font-mono" title="${escapeHtml(dupTip)}">♻️ Dup Copy${enrichList.length > 0 ? ' ★' : ''}</span>`
        : '';
      const sizeStr = a.file_size_bytes ? ` · ${formatBytes(a.file_size_bytes)}` : '';
      const dateStr = a.date_created_utc ? a.date_created_utc.slice(0, 10) : a.month || '';
      const assetTagsHtml =
        a.asset_tags && a.asset_tags.length > 0
          ? `<div style="display: flex; align-items: center; gap: 0.25rem; margin-top: 0.18rem; flex-wrap: wrap;">${a.asset_tags
            .map(
              t =>
                `<span class="badge badge-xs ${t.category === 'family_member'
                  ? 'badge-green'
                  : t.category === 'people'
                    ? 'badge-purple'
                    : t.category === 'activity'
                      ? 'badge-blue'
                      : t.category === 'location'
                        ? 'badge-amber'
                        : 'badge-outline'
                } font-mono" style="font-size: 0.62rem;">🏷️ ${escapeHtml(t.tag_value)}</span>`
            )
            .join('')}</div>`
          : '';
      const rowStateCls = checked ? ' is-selected' : ' is-unselected-grey';
      return `
        <div class="publish-asset-row${rowStateCls}${a.is_duplicate_copy ? ' is-dup-copy' : ''}" ${dupTip ? `title="${escapeHtml(dupTip)}"` : ''}>
          <div class="publish-asset-left">
            <input type="checkbox" class="resolve-disjoint-asset-cb" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer;" />
            <button type="button" class="disjoint-row-thumb-btn btn-preview-disjoint-modal-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Curation Lightbox (Space toggles selection)" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${idx + 1} · ${escapeHtml(a.original_filename || a.asset_id)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                ${keeperBadge}
                ${recBadge}
                ${peopleBadge}
                ${closedEyesBadge}
                ${qualBadge}
                ${typeBadge}
                ${dupBadge}
                <span class="font-mono text-amber" style="font-size: 0.69rem;">Score ${a.score_normalized.toFixed(4)}</span>
                ${peopleRankInline}
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(dateStr)}${escapeHtml(sizeStr)}</span>
              </div>
              ${assetTagsHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLInputElement>('.resolve-disjoint-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      if (cb.checked) resolveDisjointSelectedIds.add(aid);
      else resolveDisjointSelectedIds.delete(aid);
      renderResolveDisjointAssets();
      updateResolveDisjointSelectionSummary();
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-preview-disjoint-modal-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (aid) {
        // Re-sync authoritative per-asset face recognition metrics into candidateAssetMeta
        // in case an async timeframe/consolidation preview refreshed entries without them.
        resolveDisjointAssets.forEach(a => {
          upsertCandidateAssetMeta({
            asset_id: a.asset_id,
            original_filename: a.original_filename,
            camera_model: a.camera_model || undefined,
            primary_owner: a.primary_owner || undefined,
            month: a.month || (a.date_created_utc || '').slice(0, 7) || undefined,
            date_created_utc: a.date_created_utc || undefined,
            file_size_bytes: a.file_size_bytes || undefined,
            score_normalized: a.score_normalized,
            score_quartile: a.qualified ? 'Qualified' : 'Below Threshold',
            assigned_moment: resolveDisjointMomentName,
            asset_tags: a.asset_tags,
            media_type: a.media_type,
            duration_sec: a.duration || undefined,
            width: a.width || undefined,
            height: a.height || undefined,
            is_duplicate_copy: Boolean(a.is_duplicate_copy),
            face_count: a.face_count || 0,
            named_face_count: a.named_face_count || 0,
            recognized_people: a.recognized_people || [],
            avg_face_quality: a.avg_face_quality || 0,
            smiling_face_count: a.smiling_face_count || 0,
            closed_eyes_count: a.closed_eyes_count || 0,
            people_rank_score: a.people_rank_score,
          });
        });

        const nonDupPool = resolveDisjointAssets.filter(a => !a.is_duplicate_copy);
        const poolForFaces = nonDupPool.length > 0 ? nonDupPool : resolveDisjointAssets;
        const facesCount = poolForFaces.filter(
          a => (a.face_count || 0) > 0 || (a.named_face_count || 0) > 0
        ).length;
        const namedAssetsCount = poolForFaces.filter(a => (a.named_face_count || 0) > 0).length;
        const uniquePeople = new Set<string>();
        poolForFaces.forEach(a => (a.recognized_people || []).forEach(p => { if (p) uniquePeople.add(p); }));

        const poolNow = getCombinedPoolTotalCount(disjointFilterHideDuplicates);
        const { expected: expNow } = deps.computeExpectedCuratedStats(poolNow);
        openCleanupPreviewModal(aid, {
          assetIds: allAssetIds,
          groupLabel: resolveDisjointMomentName,
          hideMarkRemoved: true,
          selectedIds: resolveDisjointSelectedIds,
          targetSelectionCount: resolveDisjointIsCurateM200 ? expNow : undefined,
          logPoolTotal: resolveDisjointIsCurateM200 ? poolNow : undefined,
          enforceLogRule: deps.getEnforceLogRule(),
          onEnforceLogRuleChange: (enabled: boolean) => deps.setEnforceLogRule(enabled),
          faceStats: {
            facesCount,
            namedAssetsCount,
            poolCount: poolForFaces.length,
            recognizedPeople: Array.from(uniquePeople),
          },
          defaultSort: resolveDisjointIsCurateM200 || facesCount > 0 ? 'people' : 'score',
          defaultFilter: disjointFilterHideDuplicates ? 'unique' : 'all',
          onSelectionChange: () => {
            renderResolveDisjointAssets();
            updateResolveDisjointSelectionSummary();
          }
        });
      }
    });
  });

  updateResolveDisjointSelectionSummary();
}

export function renderPropagateTagsPreview(): void {
  const boxEl = document.getElementById('resolve-disjoint-propagate-tags-list');
  if (!boxEl) return;
  const savePerSource = (document.getElementById('resolve-disjoint-save-per-source-tags') as HTMLInputElement | null)?.checked ?? true;
  const shareDisjoint = (document.getElementById('resolve-disjoint-share-disjoint-tags') as HTMLInputElement | null)?.checked ?? false;

  if (!savePerSource && !shareDisjoint) {
    boxEl.innerHTML = '<span class="text-muted font-mono" style="font-size: 0.65rem;">No merge-time DB tags will be written (you can still save per-Moment tags independently above).</span>';
    return;
  }

  const resolveDisjointMomentName = deps.getSourceMomentName();
  const sourceTagState = deps.getSourceTagState();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const lines: string[] = [];
  if (sourceTagState.tags.length) {
    const pills = sourceTagState.tags.map(t => `${escapeHtml(t.category)}: ${escapeHtml(t.tag_value)}`).join(' · ');
    lines.push(`<span class="disjoint-mini-chip" style="border-color: rgba(245, 158, 11, 0.5); color: #fef3c7;">${escapeHtml(resolveDisjointMomentName)} → ${pills}</span>`);
  }
  combinedExtraMoments.forEach((entry, mName) => {
    const mTags = shareDisjoint
      ? [...entry.tags, ...sourceTagState.tags.filter(st => !entry.tags.some(et => et.tag_value.toLowerCase() === st.tag_value.toLowerCase()))]
      : entry.tags;
    const pills = mTags.length
      ? mTags.map(t => `${escapeHtml(t.category)}: ${escapeHtml(t.tag_value)}`).join(' · ')
      : 'no tags';
    lines.push(`<span class="disjoint-mini-chip">${escapeHtml(mName)} (${entry.assetIds.size}) → ${pills}</span>`);
  });
  boxEl.innerHTML = lines.join('');
}
