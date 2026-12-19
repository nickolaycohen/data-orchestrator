import type {
  DisjointDetailAsset,
  MomentAssetsPreviewResponse,
  MomentTagItem,
  MomentTagSessionSummary,
  SearchMomentItem,
  SearchMomentsResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { refreshExpectedCuratedUI, renderPropagateTagsPreview } from './disjointAssetsGrid.ts';
import type { CombinedExtraMomentEntry } from './disjointTimeframeDevices.ts';
import {
  type TaggingEngineState,
  buildTagListFromSuggestion,
  renderTaggingEngineCard,
} from './taggingEngine.ts';

export interface CandidateMomentChipItem {
  moment_name: string;
  qualified_count: number;
  total_count?: number;
  rel_label: string;
  is_suggested?: boolean;
}

export interface DisjointConsolidationDeps {
  getSourceMomentName: () => string;
  getSelectedIds: () => Set<string>;
  getSourceTagState: () => TaggingEngineState;
  getCandidateTagState: () => TaggingEngineState;
  getCombinedExtraMoments: () => Map<string, CombinedExtraMomentEntry>;
  getCandidateTagsCache: () => Map<string, { tags: MomentTagItem[]; lastSession: MomentTagSessionSummary | null }>;
  getPreviewedCandidateMomentName: () => string;
  setPreviewedCandidateMomentName: (name: string) => void;
  getPreviewedCandidateAssets: () => DisjointDetailAsset[];
  setPreviewedCandidateAssets: (assets: DisjointDetailAsset[]) => void;
  getPreviewedCandidateSelectedIds: () => Set<string>;
  getNearbyMomentCandidatesList: () => Array<{ moment_name: string; qualified_count: number; rel_label: string; is_suggested: boolean }>;
  getDisplayedCandidateMomentsList: () => CandidateMomentChipItem[];
  setDisplayedCandidateMomentsList: (list: CandidateMomentChipItem[]) => void;
  getExistingTargetAlbumInfo: (parentFolder: string, targetName: string) => { exists: boolean; assetCount: number };
  refreshResolveDisjointStep3SubeventsUI: () => void;
  updateResolveDisjointTargetPreview: () => void;
}

let deps!: DisjointConsolidationDeps;

export function setupDisjointConsolidation(initDeps: DisjointConsolidationDeps): void {
  deps = initDeps;
}

export function getConsolidatedTotalCount(): number {
  let total = deps.getSelectedIds().size;
  deps.getCombinedExtraMoments().forEach(entry => {
    total += entry.assetIds.size;
  });
  return total;
}

export function updateSingleAssetWarningVisibility(): void {
  const warnEl = document.getElementById('resolve-disjoint-single-warning');
  const countBadge = document.getElementById('resolve-disjoint-combine-count-badge');
  const targetInp = document.getElementById('resolve-disjoint-target-input') as HTMLInputElement | null;
  const parentSel = document.getElementById('resolve-disjoint-parent-select') as HTMLSelectElement | null;
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const nearbyMomentCandidatesList = deps.getNearbyMomentCandidatesList();
  const totalCount = getConsolidatedTotalCount();
  const targetVal = (targetInp?.value || '').trim();
  const existingInfo = deps.getExistingTargetAlbumInfo(parentSel?.value || 'Moments', targetVal);
  const isKnownExistingMulti =
    combinedExtraMoments.size > 0 ||
    (existingInfo.exists && existingInfo.assetCount >= 2) ||
    nearbyMomentCandidatesList.some(c => c.moment_name.toLowerCase() === targetVal.toLowerCase() && c.qualified_count >= 2);

  if (countBadge) {
    if (combinedExtraMoments.size > 0 || totalCount >= 2) {
      countBadge.className = 'badge badge-xs badge-green font-mono';
      countBadge.textContent = `${totalCount} assets combined (${1 + combinedExtraMoments.size} moments ✓)`;
    } else {
      countBadge.className = 'badge badge-xs badge-amber font-mono';
      countBadge.textContent = `${totalCount} asset (single-asset)`;
    }
  }
  if (warnEl) {
    warnEl.style.display = totalCount < 2 && !isKnownExistingMulti ? 'flex' : 'none';
  }
}

export function renderResolveDisjointCombineTray(): void {
  const trayEl = document.getElementById('resolve-disjoint-combine-tray');
  if (!trayEl) return;
  const resolveDisjointMomentName = deps.getSourceMomentName();
  const resolveDisjointSelectedIds = deps.getSelectedIds();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const chips: string[] = [
    `<span class="disjoint-target-chip active" title="Primary disjoint source Moment">📌 ${escapeHtml(resolveDisjointMomentName)} (${resolveDisjointSelectedIds.size})</span>`
  ];
  combinedExtraMoments.forEach((entry, name) => {
    chips.push(
      `<span class="disjoint-target-chip suggested" style="gap: 0.35rem;">
        <span>+ ${escapeHtml(name)} (${entry.assetIds.size})</span>
        <button type="button" class="tag-pill-remove-btn btn-remove-combine-moment" data-moment-name="${escapeHtml(name)}" title="Remove from consolidation list" aria-label="Remove combined Moment">×</button>
      </span>`
    );
  });
  trayEl.innerHTML = chips.join('');
  trayEl.querySelectorAll<HTMLButtonElement>('.btn-remove-combine-moment').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.momentName || '';
      combinedExtraMoments.delete(m);
      renderResolveDisjointCombineTray();
      renderCandidateMomentChips(deps.getDisplayedCandidateMomentsList());
      renderPropagateTagsPreview();
      deps.updateResolveDisjointTargetPreview();
    });
  });
  updateSingleAssetWarningVisibility();
  refreshExpectedCuratedUI();
  deps.refreshResolveDisjointStep3SubeventsUI();
}

export function renderCandidateMomentChips(candidates: CandidateMomentChipItem[]): void {
  deps.setDisplayedCandidateMomentsList(candidates);
  const chipsEl = document.getElementById('resolve-disjoint-nearby-chips');
  if (!chipsEl) return;
  if (!candidates.length) {
    chipsEl.innerHTML =
      '<span class="text-muted font-mono" style="font-size: 0.69rem;">No matching Moments found — try another search term above.</span>';
    return;
  }
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const previewedCandidateMomentName = deps.getPreviewedCandidateMomentName();
  chipsEl.innerHTML = candidates
    .map(c => {
      const isAdded = combinedExtraMoments.has(c.moment_name);
      const isPreviewed = previewedCandidateMomentName === c.moment_name;
      const cntLabel = c.total_count !== undefined && c.total_count !== c.qualified_count
        ? `${c.qualified_count}/${c.total_count}`
        : `${c.qualified_count}`;
      const relStr = c.rel_label ? ` · ${escapeHtml(c.rel_label)}` : '';
      return `<button type="button" class="disjoint-target-chip${isAdded ? ' suggested' : ''}${isPreviewed ? ' active' : ''}" data-candidate-moment="${escapeHtml(c.moment_name)}" title="Click to preview assets &amp; edit DB tags for '${escapeHtml(c.moment_name)}'">
        ${isAdded ? '✓ ' : c.is_suggested ? '★ ' : ''}${escapeHtml(c.moment_name)} <span style="opacity: 0.75;">(${cntLabel}${relStr})</span>
      </button>`;
    })
    .join('');

  chipsEl.querySelectorAll<HTMLButtonElement>('[data-candidate-moment]').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.dataset.candidateMoment || '';
      if (mName) void openCandidateMomentPreview(mName);
    });
  });
}

export async function searchMomentsForConsolidationUI(query: string): Promise<void> {
  if (!query) {
    renderCandidateMomentChips(deps.getNearbyMomentCandidatesList());
    return;
  }
  try {
    const resolveDisjointMomentName = deps.getSourceMomentName();
    const qs = new URLSearchParams({
      q: query,
      exclude_moment: resolveDisjointMomentName,
      anchor_moment: resolveDisjointMomentName,
      limit: '24'
    });
    const res = await fetch(`/api/media/memories/search-moments?${qs.toString()}`);
    const data: SearchMomentsResponse = await res.json();
    if (!res.ok || !data.ok) return;
    const mapped = (data.moments || []).map((m: SearchMomentItem) => ({
      moment_name: m.moment_name,
      qualified_count: m.qualified_count,
      total_count: m.total_count,
      rel_label: m.rel_label,
      is_suggested: false
    }));
    renderCandidateMomentChips(mapped);
  } catch (err) {
    console.warn('Error searching moments:', err);
  }
}

export async function openCandidateMomentPreview(momentName: string): Promise<void> {
  const panel = document.getElementById('resolve-disjoint-candidate-preview-panel');
  const titleEl = document.getElementById('resolve-disjoint-candidate-preview-title');
  const gridEl = document.getElementById('resolve-disjoint-candidate-assets-grid');
  const candMountEl = document.getElementById('resolve-disjoint-candidate-tagging-mount');
  if (!panel || !titleEl || !gridEl) return;

  const candidateTagState = deps.getCandidateTagState();
  const previewedCandidateSelectedIds = deps.getPreviewedCandidateSelectedIds();
  const sourceTagState = deps.getSourceTagState();
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const candidateTagsCache = deps.getCandidateTagsCache();

  deps.setPreviewedCandidateMomentName(momentName);
  deps.setPreviewedCandidateAssets([]);
  previewedCandidateSelectedIds.clear();
  candidateTagState.momentName = momentName;
  candidateTagState.tags = [];
  candidateTagState.removedTagValues.clear();
  candidateTagState.lastSession = null;
  candidateTagState.saveStatusMsg = '';
  candidateTagState.isQueryOpen = false;
  candidateTagState.activeQueriedTagKey = '';
  renderCandidateMomentChips(deps.getDisplayedCandidateMomentsList());

  panel.style.display = 'flex';
  titleEl.textContent = `📂 Loading "${momentName}" assets...`;
  gridEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.7rem;">Loading asset previews...</div>';
  if (candMountEl) candMountEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.7rem;">Loading Tagging &amp; Naming Engine...</div>';

  try {
    const qs = new URLSearchParams({ moment_name: momentName });
    const res = await fetch(`/api/media/memories/moment-assets?${qs.toString()}`);
    const data: MomentAssetsPreviewResponse = await res.json();
    if (!res.ok || !data.ok) {
      titleEl.textContent = `❌ Failed loading "${momentName}": ${data.error || `HTTP ${res.status}`}`;
      gridEl.innerHTML = '';
      if (candMountEl) candMountEl.innerHTML = '';
      return;
    }

    const assets = data.assets || [];
    deps.setPreviewedCandidateAssets(assets);
    const existingCombined = combinedExtraMoments.get(momentName);
    if (existingCombined) {
      existingCombined.assetIds.forEach(id => previewedCandidateSelectedIds.add(id));
    } else {
      const nonDups = assets.filter(a => !a.is_duplicate_copy);
      (nonDups.length ? nonDups : assets).forEach(a => previewedCandidateSelectedIds.add(a.asset_id));
    }

    const qualCnt = assets.filter(a => a.qualified).length;
    const candDupCnt = assets.filter(a => a.is_duplicate_copy).length;
    titleEl.textContent = `📂 "${momentName}" · ${assets.length} asset(s) (${qualCnt} qualified${candDupCnt > 0 ? ` · ♻️ ${candDupCnt} dup unchecked` : ''})`;

    const cached = candidateTagsCache.get(momentName);
    candidateTagState.tagDbCounts = data.tag_db_counts || sourceTagState.tagDbCounts || {};
    candidateTagState.tagCatalogByCategory = data.tag_catalog_by_category || sourceTagState.tagCatalogByCategory || {};
    if (data.name_suggestion?.family_member_pool?.length) {
      candidateTagState.familyPool = data.name_suggestion.family_member_pool;
    }
    candidateTagState.lastSession = cached?.lastSession ?? data.last_tag_session ?? null;
    candidateTagState.tags = cached?.tags?.length
      ? cached.tags.map(t => ({ ...t }))
      : buildTagListFromSuggestion(data.saved_tags, data.name_suggestion);
    renderTaggingEngineCard(candidateTagState);

    if (!assets.length) {
      gridEl.innerHTML = '<div class="text-muted font-mono" style="font-size: 0.7rem;">No active assets found in DB for this Moment.</div>';
      return;
    }

    const allIds = assets.map(a => a.asset_id);
    const histMinVal = data.historical_min ?? 0.5315;
    assets.forEach(a => {
      const prev = candidateAssetMeta.get(a.asset_id);
      candidateAssetMeta.set(a.asset_id, {
        ...prev,
        asset_id: a.asset_id,
        filename: a.original_filename,
        original_filename: a.original_filename,
        camera_model: a.camera_model || 'Library',
        primary_owner: a.primary_owner || '',
        month: a.month || (a.date_created_utc || '').slice(0, 7),
        date_created_utc: a.date_created_utc || '',
        capture_timestamp: a.date_created_utc || '',
        file_size_bytes: a.file_size_bytes || 0,
        bytes: a.file_size_bytes || 0,
        file_size_mb: (a.file_size_bytes || 0) / (1024 * 1024),
        score_normalized: a.score_normalized,
        score_quartile: a.qualified ? `Top (>${histMinVal.toFixed(4)})` : 'Below Threshold',
        assigned_moment: momentName,
        asset_tags: a.asset_tags,
        media_type: a.media_type,
        duration_sec: a.duration || 0,
        width: a.width || prev?.width || 0,
        height: a.height || prev?.height || 0,
        fps: prev?.fps || 0,
        is_duplicate_copy: Boolean(a.is_duplicate_copy),
        face_count: a.face_count ?? prev?.face_count,
        named_face_count: a.named_face_count ?? prev?.named_face_count,
        recognized_people: a.recognized_people?.length ? a.recognized_people : prev?.recognized_people,
        avg_face_quality: a.avg_face_quality ?? prev?.avg_face_quality,
        smiling_face_count: a.smiling_face_count ?? prev?.smiling_face_count,
        closed_eyes_count: a.closed_eyes_count ?? prev?.closed_eyes_count,
        people_rank_score: a.people_rank_score ?? prev?.people_rank_score,
      });
    });

    gridEl.innerHTML = assets
      .map(a => {
        const checked = previewedCandidateSelectedIds.has(a.asset_id);
        const enrichList = a.duplicate_enrichment_flags || [];
        const enrichTip = enrichList.length > 0
          ? ` · ★ Enriched (${enrichList.join(', ')}) — rolls up to keeper on dedup`
          : '';
        const dupTip = a.is_duplicate_copy
          ? ` · ♻️ Dup of ${a.duplicate_keeper_filename || 'keeper'}${a.duplicate_keeper_moment ? ` (${a.duplicate_keeper_moment})` : ''}${enrichTip}`
          : '';
        const dupTag = a.is_duplicate_copy
          ? `<span class="badge badge-xs badge-amber font-mono" style="font-size: 0.56rem; margin-left: 0.25rem;" title="${escapeHtml(dupTip)}">♻️ Dup${enrichList.length > 0 ? ' ★' : ''}</span>`
          : '';
        return `
          <div class="tag-db-asset-card${a.is_duplicate_copy ? ' is-dup-copy' : ''}" title="${escapeHtml(a.original_filename)} · Score ${a.score_normalized.toFixed(4)}${escapeHtml(dupTip)}">
            <input type="checkbox" class="candidate-preview-cb" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer; flex-shrink: 0;" />
            <img class="tag-db-asset-thumb btn-preview-cand-asset" data-asset-id="${escapeHtml(a.asset_id)}" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            <div class="btn-preview-cand-asset" data-asset-id="${escapeHtml(a.asset_id)}" style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.68rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                ${escapeHtml(a.original_filename)}
              </div>
              <div class="font-mono text-muted" style="font-size: 0.62rem; display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">
                <span>${a.qualified ? '★ ' : ''}${a.score_normalized.toFixed(4)} · ${escapeHtml((a.date_created_utc || '').slice(0, 10))}</span>${dupTag}
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    gridEl.querySelectorAll<HTMLInputElement>('.candidate-preview-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        const aid = cb.dataset.assetId || '';
        if (!aid) return;
        if (cb.checked) previewedCandidateSelectedIds.add(aid);
        else previewedCandidateSelectedIds.delete(aid);
      });
    });

    gridEl.querySelectorAll<HTMLElement>('.btn-preview-cand-asset').forEach(el => {
      el.addEventListener('click', () => {
        const aid = el.dataset.assetId || '';
        if (aid) {
          openCleanupPreviewModal(aid, {
            assetIds: allIds,
            groupLabel: momentName,
            hideMarkRemoved: true,
            selectedIds: previewedCandidateSelectedIds,
            onSelectionChange: (changedId, checked) => {
              const cb = gridEl.querySelector<HTMLInputElement>(
                `.candidate-preview-cb[data-asset-id="${CSS.escape(changedId)}"]`
              );
              if (cb) cb.checked = checked;
            }
          });
        }
      });
    });
  } catch (err: any) {
    titleEl.textContent = `❌ Error previewing "${momentName}"`;
    gridEl.innerHTML = `<div class="text-red font-mono" style="font-size: 0.7rem;">${escapeHtml(err?.message || 'Unknown error')}</div>`;
  }
}

export function addPreviewedCandidateToCombined(): boolean {
  const previewedCandidateMomentName = deps.getPreviewedCandidateMomentName();
  if (!previewedCandidateMomentName) return false;
  const previewedCandidateSelectedIds = deps.getPreviewedCandidateSelectedIds();
  const previewedCandidateAssets = deps.getPreviewedCandidateAssets();
  const candidateTagState = deps.getCandidateTagState();
  const candidateTagsCache = deps.getCandidateTagsCache();
  const combinedExtraMoments = deps.getCombinedExtraMoments();

  const chosenIds = new Set(
    previewedCandidateSelectedIds.size > 0
      ? Array.from(previewedCandidateSelectedIds)
      : previewedCandidateAssets.map(a => a.asset_id)
  );
  const clonedTags = candidateTagState.tags.map(t => ({ ...t }));
  candidateTagsCache.set(previewedCandidateMomentName, {
    tags: clonedTags,
    lastSession: candidateTagState.lastSession
  });
  combinedExtraMoments.set(previewedCandidateMomentName, {
    momentName: previewedCandidateMomentName,
    assetIds: chosenIds,
    totalAssets: previewedCandidateAssets.length || chosenIds.size,
    tags: clonedTags,
    allAssets: previewedCandidateAssets.map(a => ({
      asset_id: a.asset_id,
      score_normalized: a.score_normalized,
      original_filename: a.original_filename,
      is_duplicate_copy: a.is_duplicate_copy
    }))
  });
  renderResolveDisjointCombineTray();
  renderCandidateMomentChips(deps.getDisplayedCandidateMomentsList());
  renderPropagateTagsPreview();
  updateSingleAssetWarningVisibility();
  deps.updateResolveDisjointTargetPreview();
  return true;
}
