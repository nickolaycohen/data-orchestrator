import type {
  ModeMDedupApplyResponse,
  PlannerModeM,
  PlannerOverviewResponse,
} from '../types/api.ts';
import { escapeHtml, formatDuration } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openResolveDisjointModal } from './disjointModal.ts';
import {
  beginApplePhotosSyncLock,
  cancelApplePhotosSyncLock,
  finishApplePhotosActionSyncLock,
} from './photosSyncLock.ts';

export interface UnassignedClustersDeps {
  getPlannerOverviewData: () => PlannerOverviewResponse | null;
  fetchPlannerOverview: (force?: boolean, targetMode?: 'b' | 'm' | 'all') => Promise<void>;
  ensureModeMStepExpanded: (stepId: string) => void;
  refreshModeMFull: () => Promise<void>;
  renderModeMOverview: (modeM: Partial<PlannerModeM>) => void;
}

let deps: UnassignedClustersDeps = {
  getPlannerOverviewData: () => null,
  fetchPlannerOverview: async () => {},
  ensureModeMStepExpanded: () => {},
  refreshModeMFull: async () => {},
  renderModeMOverview: () => {},
};

let unassignedSortMode: 'size' | 'score' | 'date' = 'size';
let unassignedSearchQuery = '';
const expandedUnassignedFolders = new Set<string>();
const clusterPreviewAssetIds = new Map<string, string[]>();
const clusterAssetSelection = new Map<string, Set<string>>();
let groupingRulesPanelCollapsed = true;
let isUpdatingGroupingRules = false;

export type UnassignedClusterItem = NonNullable<NonNullable<PlannerModeM>['unassigned_clusters']>[number];

export function clearClusterSelection(folder: string): void {
  clusterAssetSelection.delete(folder);
}

export function setupUnassignedClusters(initDeps: UnassignedClustersDeps): void {
  deps = initDeps;

  // Unassigned High-Rank Assets cluster sort buttons
  document.querySelectorAll<HTMLElement>('.unassigned-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLElement>('.unassigned-sort-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      unassignedSortMode = (btn.dataset.unassignedSort as 'size' | 'score' | 'date') || 'size';
      renderUnassignedClustersList();
    });
  });

  // Unassigned cluster search input
  const unassignedSearchInput = document.getElementById('mode-m-unassigned-search') as HTMLInputElement | null;
  if (unassignedSearchInput) {
    unassignedSearchInput.addEventListener('input', (e) => {
      unassignedSearchQuery = ((e.target as HTMLInputElement).value || '').trim().toLowerCase();
      renderUnassignedClustersList();
    });
  }

  // Expand / Collapse all unassigned clusters
  const btnToggleAllClusters = document.getElementById('btn-toggle-all-unassigned-clusters');
  if (btnToggleAllClusters) {
    btnToggleAllClusters.addEventListener('click', () => {
      const clusters = deps.getPlannerOverviewData()?.mode_m?.unassigned_clusters || [];
      if (!clusters.length) return;
      const allExpanded = clusters.every(c => expandedUnassignedFolders.has(c.folder));
      if (allExpanded) {
        expandedUnassignedFolders.clear();
        btnToggleAllClusters.textContent = '⊞ Expand All';
      } else {
        clusters.forEach(c => expandedUnassignedFolders.add(c.folder));
        btnToggleAllClusters.textContent = '⊟ Collapse All';
      }
      renderUnassignedClustersList();
    });
  }

  // Grouping Rules Panel toggle & reset
  const btnToggleRulesPanel = document.getElementById('btn-toggle-grouping-rules-panel');
  if (btnToggleRulesPanel) {
    btnToggleRulesPanel.addEventListener('click', () => {
      groupingRulesPanelCollapsed = !groupingRulesPanelCollapsed;
      document.getElementById('mode-m-rules-body')?.classList.toggle('collapsed', groupingRulesPanelCollapsed);
      btnToggleRulesPanel.textContent = groupingRulesPanelCollapsed ? '▾ Show Rules' : '▴ Hide Rules';
    });
  }
  document.getElementById('btn-reset-grouping-rules')?.addEventListener('click', () => {
    void updateGroupingRules({ reset_defaults: true });
  });
}

function sortNormalizedClusters(clusters: UnassignedClusterItem[]): UnassignedClusterItem[] {
  const getClusterSortTier = (c: UnassignedClusterItem): number => {
    const cnt = c.assets.length || c.asset_count || 0;
    const uniqueCnt = Math.max(0, cnt - (c.duplicate_copy_count || 0));
    if (uniqueCnt === 0) return 2;
    if (c.rule_id === 'misdated_duplicate_triage') return 1;
    return 0;
  };

  return [...clusters].sort((a, b) => {
    const tierA = getClusterSortTier(a);
    const tierB = getClusterSortTier(b);
    if (tierA !== tierB) return tierA - tierB;
    const cntA = (a.assets || []).length || a.asset_count || 0;
    const cntB = (b.assets || []).length || b.asset_count || 0;
    const uniqueA = Math.max(0, cntA - (a.duplicate_copy_count || 0));
    const uniqueB = Math.max(0, cntB - (b.duplicate_copy_count || 0));
    if (unassignedSortMode === 'size') {
      if (uniqueB !== uniqueA) return uniqueB - uniqueA;
      if (cntB !== cntA) return cntB - cntA;
      if (b.max_score !== a.max_score) return b.max_score - a.max_score;
      return (a.folder || '').localeCompare(b.folder || '');
    } else if (unassignedSortMode === 'score') {
      if (b.max_score !== a.max_score) return b.max_score - a.max_score;
      if (uniqueB !== uniqueA) return uniqueB - uniqueA;
      if (cntB !== cntA) return cntB - cntA;
      return (a.folder || '').localeCompare(b.folder || '');
    } else {
      return (a.folder || '').localeCompare(b.folder || '');
    }
  });
}

export function jumpToUnassignedCluster(folder: string): void {
  if (!folder) return;
  deps.ensureModeMStepExpanded('mode-m-step-1');
  if (unassignedSearchQuery) {
    unassignedSearchQuery = '';
    const searchEl = document.getElementById('mode-m-unassigned-search') as HTMLInputElement | null;
    if (searchEl) searchEl.value = '';
    expandedUnassignedFolders.add(folder);
    renderUnassignedClustersList();
  } else {
    expandedUnassignedFolders.add(folder);
  }
  const listEl = document.getElementById('mode-m-unassigned-list');
  const cards = listEl?.querySelectorAll<HTMLElement>('.unassigned-cluster-card') || [];
  let targetCard: HTMLElement | null = null;
  cards.forEach(card => {
    if (card.dataset.clusterFolder === folder) targetCard = card;
  });
  if (targetCard) {
    const card = targetCard as HTMLElement;
    card.classList.add('expanded');
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('cluster-highlight');
    window.setTimeout(() => card.classList.remove('cluster-highlight'), 2200);
  }
}

export function updateThresholdDriverDisplay(
  allSorted: UnassignedClusterItem[],
  visibleSorted: UnassignedClusterItem[]
): void {
  const th = deps.getPlannerOverviewData()?.mode_m?.threshold;
  const thPill = document.getElementById('mode-m-threshold-pill');
  const driverSlot = document.getElementById('mode-m-threshold-driver-slot');
  if (!th || th.aligned) {
    if (driverSlot) driverSlot.innerHTML = '';
    return;
  }

  const backendDriver = th.driver || null;
  const findIn = (arr: UnassignedClusterItem[]) => {
    if (backendDriver?.asset_id) {
      const byAidIdx = arr.findIndex(c => (c.assets || []).some(a => a.asset_id === backendDriver.asset_id));
      if (byAidIdx >= 0) return { idx: byAidIdx + 1, cluster: arr[byAidIdx] };
    }
    if (backendDriver?.folder) {
      const byFolderIdx = arr.findIndex(c => c.folder === backendDriver.folder);
      if (byFolderIdx >= 0) return { idx: byFolderIdx + 1, cluster: arr[byFolderIdx] };
    }
    if (arr.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < arr.length; i++) {
        if ((arr[i].max_score || 0) > (arr[bestIdx].max_score || 0)) bestIdx = i;
      }
      return { idx: bestIdx + 1, cluster: arr[bestIdx] };
    }
    return null;
  };

  const visibleMatch = findIn(visibleSorted);
  const fullMatch = findIn(allSorted);
  const resolved = visibleMatch || fullMatch;

  const folderName = resolved?.cluster.folder || backendDriver?.folder || '';
  const posNum = visibleMatch?.idx ?? fullMatch?.idx ?? backendDriver?.position ?? 0;
  const isFilteredOut = !visibleMatch && Boolean(unassignedSearchQuery) && Boolean(fullMatch);

  const cnt = resolved
    ? (resolved.cluster.assets || []).length || resolved.cluster.asset_count || 0
    : backendDriver?.asset_count || 0;
  const uniqueCnt = resolved
    ? Math.max(0, cnt - (resolved.cluster.duplicate_copy_count || 0))
    : backendDriver?.unique_count || 0;
  const filenameNote = backendDriver?.filename ? ` (${backendDriver.filename})` : '';

  if (thPill && folderName && posNum > 0) {
    const shortName = folderName.length > 26 ? `${folderName.slice(0, 24)}…` : folderName;
    thPill.textContent = `⚠️ Threshold ${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0).toFixed(4)} · #${posNum} ${shortName}`;
    thPill.title = `Caused by group #${posNum}: ${folderName}${filenameNote} — ${uniqueCnt} unique / ${cnt} asset(s)`;
  }

  if (driverSlot) {
    if (!folderName || posNum <= 0) {
      driverSlot.innerHTML = '';
      return;
    }
    const statusNote = uniqueCnt === 0 ? `0 unique · ${cnt} dup` : `${uniqueCnt} unique`;
    const filterTag = isFilteredOut ? ' · hidden by filter' : '';
    driverSlot.innerHTML = `<button type="button" class="threshold-driver-pill" id="btn-jump-threshold-driver" title="Driven by${escapeHtml(filenameNote)} in cluster #${posNum} (${escapeHtml(folderName)}). Click to jump &amp; expand.">📌 #${posNum} ${escapeHtml(folderName)} (${escapeHtml(statusNote)}${escapeHtml(filterTag)})</button>`;
    document.getElementById('btn-jump-threshold-driver')?.addEventListener('click', () => {
      jumpToUnassignedCluster(folderName);
    });
  }
}

export function renderUnassignedClustersStatsBar(
  allSorted: UnassignedClusterItem[],
  visibleSorted: UnassignedClusterItem[]
): void {
  const bar = document.getElementById('mode-m-clusters-stats-bar');
  if (!bar) return;
  if (!allSorted.length) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }

  const outstanding = allSorted.filter(c => {
    const cnt = c.assets.length || c.asset_count || 0;
    return Math.max(0, cnt - (c.duplicate_copy_count || 0)) > 0;
  });
  const completeCount = allSorted.length - outstanding.length;
  const sourceForMonths = outstanding.length > 0 ? outstanding : allSorted;

  const monthStats = new Map<string, { groups: number; assets: number }>();
  for (const c of sourceForMonths) {
    const clusterMonths = new Set<string>();
    for (const a of c.assets || []) {
      const m = (a.month || '').trim();
      if (!m) continue;
      clusterMonths.add(m);
      const cur = monthStats.get(m) || { groups: 0, assets: 0 };
      cur.assets += 1;
      monthStats.set(m, cur);
    }
    if (clusterMonths.size === 0 && c.months) {
      for (const m of c.months.split(',').map(x => x.trim()).filter(Boolean)) {
        clusterMonths.add(m);
        if (!monthStats.has(m)) monthStats.set(m, { groups: 0, assets: 0 });
      }
    }
    clusterMonths.forEach(m => {
      const cur = monthStats.get(m);
      if (cur) cur.groups += 1;
    });
  }

  const sortedMonths = Array.from(monthStats.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const filterNote = unassignedSearchQuery
    ? `<span class="badge badge-xs badge-purple font-mono">Showing ${visibleSorted.length}/${allSorted.length}</span>`
    : '';
  const completeNote =
    completeCount > 0 ? `<span class="badge badge-xs badge-green font-mono">+${completeCount} complete</span>` : '';

  const monthChipsHtml = sortedMonths
    .map(([m, st]) => {
      const isActive = unassignedSearchQuery === m.toLowerCase();
      return `<button type="button" class="unassigned-month-chip${isActive ? ' active' : ''}" data-filter-month="${escapeHtml(m)}" title="Month batch ${escapeHtml(m)}: ${st.groups} group(s), ${st.assets} asset(s) — click to filter">${escapeHtml(m)} <span>(${st.groups})</span></button>`;
    })
    .join('');

  bar.style.display = 'flex';
  bar.innerHTML = `
    <div class="unassigned-stats-summary">
      <span>📁 <strong class="text-amber">${outstanding.length}</strong> outstanding group${outstanding.length === 1 ? '' : 's'}</span>
      ${completeNote}
      ${filterNote}
      <span>•</span>
      <span>📅 <strong>${sortedMonths.length}</strong> month batch${sortedMonths.length === 1 ? '' : 'es'}:</span>
    </div>
    <div class="unassigned-months-chips">${monthChipsHtml}</div>
  `;

  bar.querySelectorAll<HTMLButtonElement>('[data-filter-month]').forEach(btn => {
    btn.addEventListener('click', () => {
      const month = (btn.dataset.filterMonth || '').trim();
      if (!month) return;
      const nextQuery = unassignedSearchQuery === month.toLowerCase() ? '' : month;
      unassignedSearchQuery = nextQuery.toLowerCase();
      const searchEl = document.getElementById('mode-m-unassigned-search') as HTMLInputElement | null;
      if (searchEl) searchEl.value = nextQuery;
      renderUnassignedClustersList();
    });
  });
}

export function renderUnassignedClustersList(): void {
  const listEl = document.getElementById('mode-m-unassigned-list');
  if (!listEl) return;

  const rawClusters = deps.getPlannerOverviewData()?.mode_m?.unassigned_clusters || [];

  if (!rawClusters.length) {
    listEl.innerHTML = '<div class="text-center text-muted" style="padding: 1rem;">No unassigned high-rank asset clusters found.</div>';
    renderUnassignedClustersStatsBar([], []);
    updateThresholdDriverDisplay([], []);
    return;
  }

  const normalizedClusters = rawClusters
    .map(c => {
      const visibleAssets = c.assets || [];
      const dupCount = visibleAssets.filter(a => a.is_duplicate_copy).length;
      const maxScore = visibleAssets.length ? Math.max(...visibleAssets.map(a => a.score_normalized)) : c.max_score;
      const minScore = visibleAssets.length ? Math.min(...visibleAssets.map(a => a.score_normalized)) : c.min_score;
      const scoreSpan =
        visibleAssets.length <= 1 ? maxScore.toFixed(4) : `${maxScore.toFixed(4)} .. ${minScore.toFixed(4)}`;
      return {
        ...c,
        assets: visibleAssets,
        asset_count: visibleAssets.length,
        duplicate_copy_count: dupCount,
        max_score: maxScore,
        min_score: minScore,
        score_span: visibleAssets.length ? scoreSpan : c.score_span
      };
    })
    .filter(c => c.assets.length > 0);

  const allSorted = sortNormalizedClusters(normalizedClusters);

  let sorted = allSorted;
  if (unassignedSearchQuery) {
    sorted = allSorted.filter(c => {
      if ((c.folder || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.group_type || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.rule_label || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.rule_reason || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      if ((c.months || '').toLowerCase().includes(unassignedSearchQuery)) return true;
      return (c.assets || []).some(
        a =>
          (a.original_filename || '').toLowerCase().includes(unassignedSearchQuery) ||
          (a.notes || '').toLowerCase().includes(unassignedSearchQuery) ||
          (a.camera_model || '').toLowerCase().includes(unassignedSearchQuery)
      );
    });
  }

  renderUnassignedClustersStatsBar(allSorted, sorted);
  updateThresholdDriverDisplay(allSorted, sorted);

  if (!sorted.length) {
    listEl.innerHTML = unassignedSearchQuery
      ? `<div class="text-center text-muted" style="padding: 1rem;">No clusters match "${escapeHtml(unassignedSearchQuery)}".</div>`
      : '<div class="text-center text-muted" style="padding: 1rem;">All visible assets in these clusters are secondary Photos duplicate copies.</div>';
    return;
  }

  clusterPreviewAssetIds.clear();

  listEl.innerHTML = sorted
    .map((cluster, idx) => {
      const assets = cluster.assets || [];
      const count = assets.length || cluster.asset_count || 0;
      const uniqueCount = Math.max(0, count - (cluster.duplicate_copy_count || 0));
      const isCompleteGroup = uniqueCount === 0;
      const isExpanded = expandedUnassignedFolders.has(cluster.folder);
      const previewableAssets = assets.filter(a => a.asset_id);
      clusterPreviewAssetIds.set(
        cluster.folder,
        previewableAssets.map(a => a.asset_id)
      );

      let typeBadgeClass = 'badge-amber';
      if (cluster.rule_id === 'misdated_duplicate_triage') {
        typeBadgeClass = 'badge-red';
      } else if ((cluster.group_type || '').includes('Proposed New')) {
        typeBadgeClass = 'badge-purple';
      } else if ((cluster.group_type || '').includes('Existing')) {
        typeBadgeClass = 'badge-green';
      }

      const sizeBadgeClass = count >= 10 ? 'badge-purple' : count >= 3 ? 'badge-amber' : 'badge-outline';

      const previewAssets = previewableAssets.slice(0, 5);
      const nextExtraAsset = previewableAssets[5];
      const extraCount = Math.max(0, previewableAssets.length - previewAssets.length);
      const extraThumbHtml =
        extraCount > 0 && nextExtraAsset
          ? `<span class="unassigned-more-thumbs" data-preview-asset-id="${escapeHtml(nextExtraAsset.asset_id)}" style="cursor: pointer;" title="Preview remaining ${extraCount} asset(s) in ${escapeHtml(cluster.folder)}">+${extraCount}</span>`
          : extraCount > 0
            ? `<span class="unassigned-more-thumbs">+${extraCount}</span>`
            : '';
      const thumbStripHtml =
        previewAssets
          .map(a => {
            const thumbUrl = `/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}`;
            const isVideo = a.media_type === 'video';
            return `
        <div class="unassigned-mini-thumb" data-preview-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(a.original_filename)} · Score ${a.score_normalized.toFixed(4)} · ${escapeHtml(a.capture_timestamp)} (Click to preview)">
          <img src="${thumbUrl}" loading="lazy" alt="${escapeHtml(a.original_filename)}" onerror="this.style.display='none'" />
          ${isVideo ? '<span class="mini-play-dot">▶</span>' : ''}
        </div>
      `;
          })
          .join('') + extraThumbHtml;

      const selectedInCluster = clusterAssetSelection.get(cluster.folder) || new Set<string>();
      const dateMatch = (cluster.folder || '').match(/^(\d{4}-\d{2}-\d{2})/);
      const defaultSplitPlaceholder = dateMatch
        ? `${dateMatch[1]} - New Event Name`
        : 'New Moment / Event Name';

      const rowsHtml = assets
        .map((a, aIdx) => {
          const hasUuid = Boolean(a.asset_id);
          const isRowChecked = hasUuid && selectedInCluster.has(a.asset_id);
          const isVideo = a.media_type === 'video';
          const ext = (a.original_filename.split('.').pop() || '').toUpperCase();
          const thumbUrl = hasUuid ? `/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}` : '';
          const durStr = isVideo && a.duration_sec > 0 ? formatDuration(a.duration_sec) : '';
          const sizeStr =
            a.file_size_mb > 0
              ? a.file_size_mb >= 1024
                ? `${(a.file_size_mb / 1024).toFixed(2)} GB`
                : `${a.file_size_mb.toFixed(1)} MB`
              : '—';
          const resStr = a.width && a.height ? `${a.width}×${a.height}` : '';
          const devStr = a.camera_model
            ? `${a.camera_model}${a.primary_owner && a.primary_owner !== 'Unassigned' ? ' · ' + a.primary_owner : ''}`
            : '';

          const thumbCell = hasUuid
            ? `
        <div class="cleanup-thumb-wrap" data-preview-asset-id="${escapeHtml(a.asset_id)}" title="Click to preview ${escapeHtml(a.original_filename)}" style="width: 52px; height: 38px;">
          <img class="cleanup-thumb-img" src="${thumbUrl}" loading="lazy" alt="${escapeHtml(a.original_filename)}" onerror="this.style.display='none';" />
          <span class="cleanup-thumb-badge">${escapeHtml(ext.slice(0, 4))}</span>
          ${isVideo ? '<span class="cleanup-thumb-play">▶</span>' : ''}
        </div>
      `
            : `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(ext)}</span>`;

          const notesHtml = a.notes
            ? `<span class="text-amber" style="font-size: 0.68rem;">⟵ ${escapeHtml(a.notes)}</span>`
            : `<span class="text-muted" style="font-size: 0.68rem;">—</span>`;

          const actionBtn = hasUuid
            ? `<button class="btn btn-xs btn-outline btn-cleanup-preview" data-asset-id="${escapeHtml(a.asset_id)}" title="Preview full asset">👁️ Preview</button>`
            : `<span class="text-muted">—</span>`;

          const dupBadgeHtml = a.is_duplicate_copy
            ? `<span class="badge badge-xs badge-amber" style="font-size: 0.58rem; margin-left: 0.3rem;" title="Flagged by Media-Intake Dedup — click 'Intake Dedup &amp; Ignore' to move to Ignore album">♻️ Dup Copy</span>`
            : '';

          const checkboxCell =
            count > 1 && hasUuid
              ? `<td style="width: 28px;"><input type="checkbox" class="cluster-asset-checkbox" data-cluster-folder="${escapeHtml(cluster.folder)}" data-asset-id="${escapeHtml(a.asset_id)}" ${isRowChecked ? 'checked' : ''} /></td>`
              : count > 1
                ? `<td style="width: 28px;"></td>`
                : '';

          return `
        <tr>
          ${checkboxCell}
          <td class="text-muted font-mono" style="width: 28px;">${aIdx + 1}</td>
          <td style="width: 56px;">${thumbCell}</td>
          <td>
            <div class="font-mono" style="font-weight: 600; color: var(--text-primary); font-size: 0.75rem;">${escapeHtml(a.original_filename)}${dupBadgeHtml}</div>
            <div class="font-mono text-muted" style="font-size: 0.65rem;">
              ${escapeHtml([resStr, devStr].filter(Boolean).join(' · ') || a.month)}
            </div>
          </td>
          <td style="text-align: right;" class="font-mono text-amber"><strong>${a.score_normalized.toFixed(4)}</strong></td>
          <td class="font-mono" style="font-size: 0.71rem; white-space: nowrap;">${escapeHtml(a.capture_timestamp)}</td>
          <td class="font-mono" style="font-size: 0.7rem; white-space: nowrap;">
            ${isVideo ? `<span class="text-purple">🎥 ${escapeHtml(durStr || ext)}</span>` : `<span class="text-secondary">📷 ${escapeHtml(ext)}</span>`}
            <span class="text-muted"> · ${escapeHtml(sizeStr)}</span>
          </td>
          <td>${notesHtml}</td>
          <td style="text-align: right;">${actionBtn}</td>
        </tr>
      `;
        })
        .join('');

      const splitToolbarHtml =
        count > 1
          ? `
        <div class="cluster-split-toolbar" data-split-toolbar="${escapeHtml(cluster.folder)}">
          <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
            <span class="badge badge-xs ${selectedInCluster.size > 0 ? 'badge-purple' : 'badge-outline'} font-mono cluster-selected-count">${selectedInCluster.size} selected</span>
            <input
              type="text"
              class="form-control form-control-sm cluster-split-name-input"
              placeholder="${escapeHtml(defaultSplitPlaceholder)}"
              value="${dateMatch ? escapeHtml(`${dateMatch[1]} - `) : ''}"
              style="width: 250px; padding: 0.2rem 0.5rem; font-size: 0.72rem;"
            />
          </div>
          <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
            <button
              type="button"
              class="btn btn-xs btn-outline btn-split-selected-assets"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Move checked assets into a separate Proposed Moment cluster with the name above"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              ✂️ Split to Event
            </button>
            <button
              type="button"
              class="btn btn-xs btn-outline btn-remove-selected-assets"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Refuse grouping for checked assets and break them out individually"
              style="color: #fca5a5; border-color: rgba(239,68,68,0.35);"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              🚫 Remove from Group
            </button>
            <button
              type="button"
              class="btn btn-xs btn-danger btn-ignore-selected-assets"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Move checked assets directly to Apple Photos Ignore album"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              🗑️ Move Selected to Ignore
            </button>
            <button
              type="button"
              class="btn btn-xs btn-purple btn-create-moment-selected"
              data-split-source="${escapeHtml(cluster.folder)}"
              title="Apply or create an Apple Photos Moment directly from only the checked assets"
              ${selectedInCluster.size === 0 ? 'disabled' : ''}
            >
              ✨ Apply Moment (Selected)
            </button>
          </div>
        </div>
      `
          : '';

      return `
      <div class="unassigned-cluster-card ${isExpanded ? 'expanded' : ''}${isCompleteGroup ? ' cluster-complete' : ''}" data-cluster-folder="${escapeHtml(cluster.folder)}">
        <div class="unassigned-cluster-header" data-toggle-cluster="${escapeHtml(cluster.folder)}">
          <div class="unassigned-cluster-left">
            <span class="unassigned-cluster-chevron">▶</span>
            <span class="unassigned-cluster-rank font-mono">#${idx + 1}</span>
            <div class="unassigned-cluster-info">
              <div class="unassigned-cluster-title-row">
                <span class="unassigned-cluster-folder">${count === 1 && (cluster.rule_id === 'ungrouped' || cluster.rule_id === 'refused_cluster') ? '🖼️' : '📁'} ${escapeHtml(cluster.folder)}</span>
                ${isCompleteGroup
          ? `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.62rem;" title="Complete — all ${count} assets in this group are flagged as duplicate copies (no unique assets remain)">✅ Complete (0 unique)</span>`
          : `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.62rem;" title="Unique files identified after Media-Intake dedup (${count} total - ${cluster.duplicate_copy_count || 0} dup flagged)">✓ ${uniqueCount} unique</span>`
        }
                <span class="badge badge-xs ${sizeBadgeClass} font-mono">${count} asset${count === 1 ? '' : 's'}</span>
                <span class="badge badge-xs ${typeBadgeClass}" style="font-size: 0.64rem;">${escapeHtml(cluster.group_type)}</span>
                ${cluster.rule_label
          ? `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.61rem;" title="${escapeHtml(cluster.rule_reason || cluster.rule_label)}">⚖️ ${escapeHtml(cluster.rule_label)}</span>`
          : ''
        }
                ${(cluster.duplicate_copy_count || 0) > 0
          ? `<span class="badge badge-xs badge-amber font-mono" style="font-size: 0.62rem;" title="Potential duplicate copy flagged — review via Intake Dedup & Ignore">♻️ ${cluster.duplicate_copy_count} Dup Flagged</span>`
          : ''
        }
              </div>
              <div class="unassigned-cluster-meta-row font-mono">
                <span>Score: <strong class="text-amber">${escapeHtml(cluster.score_span)}</strong></span>
                <span>•</span>
                <span>Month(s): <strong>${escapeHtml(cluster.months)}</strong></span>
                ${cluster.rule_reason
          ? `<span>•</span><span class="text-secondary">${escapeHtml(cluster.rule_reason)}</span>`
          : ''
        }
                <span>•</span>
                <span>Log #[${cluster.orig_rank}]</span>
              </div>
            </div>
          </div>
          <div class="unassigned-cluster-right">
            <div class="unassigned-thumb-strip">
              ${thumbStripHtml}
            </div>
            ${cluster.rule_id === 'custom_split'
          ? `<button
              class="btn btn-xs btn-outline btn-clear-split-group"
              data-clear-split-group="${escapeHtml(cluster.folder)}"
              title="Undo manual event split and return assets to automatic grouping"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              ↩️ Undo Split
            </button>`
          : ''
        }
            ${count > 1
          ? `<button
              class="btn btn-xs btn-outline btn-refuse-cluster-group"
              data-refuse-cluster="${escapeHtml(cluster.folder)}"
              title="Refuse '${escapeHtml(cluster.rule_label || 'grouping')}' rule for this group and split into individual assets"
              style="white-space: nowrap; flex-shrink: 0; color: #fca5a5; border-color: rgba(239,68,68,0.35);"
            >
              🚫 Refuse Group
            </button>`
          : cluster.refused_from_group
            ? `<button
              class="btn btn-xs btn-outline btn-restore-cluster-group"
              data-restore-cluster="${escapeHtml(cluster.refused_from_group)}"
              title="Restore grouping for '${escapeHtml(cluster.refused_from_group)}'"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              ↩️ Re-group
            </button>`
            : ''
        }
            ${cluster.rule_id === 'misdated_duplicate_triage' || isCompleteGroup
          ? `<button
              class="btn btn-xs btn-danger btn-ignore-triage-cluster"
              data-ignore-cluster="${escapeHtml(cluster.folder)}"
              title="Move all ${count} duplicate/flagged assets into Apple Photos Ignore album"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              🗑️ Ignore All (${count})
            </button>`
          : ''
        }
            <button
              class="btn btn-xs btn-purple btn-create-moment-from-cluster"
              data-cluster-folder="${escapeHtml(cluster.folder)}"
              title="Apply or create this Moment album in Apple Photos via AppleScript"
              style="white-space: nowrap; flex-shrink: 0;"
            >
              ✨ Apply Moment
            </button>
          </div>
        </div>
        <div class="unassigned-cluster-body">
          ${splitToolbarHtml}
          <table class="cleanup-table planner-compact-table">
            <thead>
              <tr>
                ${count > 1 ? `<th style="width: 28px;"><input type="checkbox" class="cluster-select-all-checkbox" data-cluster-folder="${escapeHtml(cluster.folder)}" title="Select all assets in this cluster" /></th>` : ''}
                <th>#</th>
                <th>Preview</th>
                <th>Filename &amp; Device</th>
                <th style="text-align: right;">Score</th>
                <th>Captured Timestamp</th>
                <th>Type / Length</th>
                <th>Proximity / Notes</th>
                <th style="text-align: right;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
      </div>
    `;
    })
    .join('');

  listEl.querySelectorAll<HTMLElement>('[data-toggle-cluster]').forEach(headerEl => {
    headerEl.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-preview-asset-id], .btn-create-moment-from-cluster, .btn-refuse-cluster-group, .btn-restore-cluster-group, .btn-clear-split-group, .btn-ignore-triage-cluster')) return;
      const folder = headerEl.dataset.toggleCluster;
      if (!folder) return;
      if (expandedUnassignedFolders.has(folder)) {
        expandedUnassignedFolders.delete(folder);
      } else {
        expandedUnassignedFolders.add(folder);
      }
      const card = headerEl.closest('.unassigned-cluster-card');
      card?.classList.toggle('expanded', expandedUnassignedFolders.has(folder));
    });
  });

  const syncClusterToolbarUI = (cardEl: Element | null, folder: string) => {
    if (!cardEl) return;
    const sel = clusterAssetSelection.get(folder) || new Set<string>();
    const countBadge = cardEl.querySelector('.cluster-selected-count');
    if (countBadge) {
      countBadge.textContent = `${sel.size} selected`;
      countBadge.className = `badge badge-xs ${sel.size > 0 ? 'badge-purple' : 'badge-outline'} font-mono cluster-selected-count`;
    }
    cardEl.querySelectorAll<HTMLButtonElement>('.btn-split-selected-assets, .btn-remove-selected-assets, .btn-ignore-selected-assets, .btn-create-moment-selected').forEach(b => {
      b.disabled = sel.size === 0;
    });
  };

  listEl.querySelectorAll<HTMLInputElement>('.cluster-asset-checkbox').forEach(cb => {
    cb.addEventListener('change', () => {
      const folder = cb.dataset.clusterFolder || '';
      const aid = cb.dataset.assetId || '';
      if (!folder || !aid) return;
      if (!clusterAssetSelection.has(folder)) clusterAssetSelection.set(folder, new Set());
      const sel = clusterAssetSelection.get(folder)!;
      if (cb.checked) sel.add(aid);
      else sel.delete(aid);
      syncClusterToolbarUI(cb.closest('.unassigned-cluster-card'), folder);
    });
  });

  listEl.querySelectorAll<HTMLInputElement>('.cluster-select-all-checkbox').forEach(masterCb => {
    masterCb.addEventListener('change', () => {
      const folder = masterCb.dataset.clusterFolder || '';
      const cardEl = masterCb.closest('.unassigned-cluster-card');
      if (!folder || !cardEl) return;
      const sel = new Set<string>();
      cardEl.querySelectorAll<HTMLInputElement>('.cluster-asset-checkbox').forEach(cb => {
        cb.checked = masterCb.checked;
        if (masterCb.checked && cb.dataset.assetId) sel.add(cb.dataset.assetId);
      });
      clusterAssetSelection.set(folder, sel);
      syncClusterToolbarUI(cardEl, folder);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-split-selected-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const sel = Array.from(clusterAssetSelection.get(folder) || []);
      if (!folder || !sel.length) return;
      const toolbar = btn.closest('.cluster-split-toolbar');
      const inputEl = toolbar?.querySelector<HTMLInputElement>('.cluster-split-name-input');
      const rawName = (inputEl?.value || '').trim();
      const targetGroup = rawName && !rawName.endsWith(' -')
        ? rawName
        : `${rawName.replace(/\s*-\s*$/, '') || 'Separate Event'} - Split Event`;
      clusterAssetSelection.delete(folder);
      expandedUnassignedFolders.add(targetGroup);
      void updateGroupingRules({
        split_asset_ids: sel,
        split_target_group: targetGroup,
        split_source_group: folder
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-remove-selected-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const sel = Array.from(clusterAssetSelection.get(folder) || []);
      if (!folder || !sel.length) return;
      clusterAssetSelection.delete(folder);
      void updateGroupingRules({
        split_asset_ids: sel,
        split_target_group: '__INDIVIDUAL__',
        split_source_group: folder
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ignore-selected-assets').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const sel = Array.from(clusterAssetSelection.get(folder) || []);
      if (!folder || !sel.length) return;
      if (!window.confirm(`Move ${sel.length} selected asset(s) from "${folder}" to Apple Photos 'Ignore' album?`)) return;
      clusterAssetSelection.delete(folder);
      void moveAssetsToIgnoreAlbum(sel, btn);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-ignore-triage-cluster').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const folder = btn.dataset.ignoreCluster || '';
      const cluster = (deps.getPlannerOverviewData()?.mode_m?.unassigned_clusters || []).find(c => c.folder === folder);
      if (!cluster) return;
      const allIds = (cluster.assets || []).map(a => a.asset_id).filter(Boolean);
      if (!allIds.length) return;
      if (!window.confirm(`Move all ${allIds.length} duplicate/flagged asset(s) in "${folder}" to Apple Photos 'Ignore' album?`)) return;
      clusterAssetSelection.delete(folder);
      void moveAssetsToIgnoreAlbum(allIds, btn);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-create-moment-selected').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.splitSource || '';
      const selSet = clusterAssetSelection.get(folder);
      const cluster = (deps.getPlannerOverviewData()?.mode_m?.unassigned_clusters || []).find(c => c.folder === folder);
      if (!cluster || !selSet || !selSet.size) return;
      const selectedAssets = (cluster.assets || []).filter(a => a.asset_id && selSet.has(a.asset_id));
      const allIds = selectedAssets.map(a => a.asset_id);
      const toolbar = btn.closest('.cluster-split-toolbar');
      const typedName = (toolbar?.querySelector<HTMLInputElement>('.cluster-split-name-input')?.value || '').trim();
      const prefillName = typedName && !typedName.endsWith(' -') && !/uncategorized/i.test(typedName) ? typedName : '';
      void openResolveDisjointModal(folder, prefillName, {
        assetIds: allIds,
        isUnassignedCluster: true
      });
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-clear-split-group').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cg = btn.dataset.clearSplitGroup;
      if (cg) {
        void updateGroupingRules({ clear_split_group: cg });
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-refuse-cluster-group').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const clusterKey = btn.dataset.refuseCluster;
      if (clusterKey) {
        void updateGroupingRules({ refuse_cluster: clusterKey });
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-restore-cluster-group').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const clusterKey = btn.dataset.restoreCluster;
      if (clusterKey) {
        void updateGroupingRules({ restore_cluster: clusterKey });
      }
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-create-moment-from-cluster').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const folder = btn.dataset.clusterFolder || '';
      const cluster = (deps.getPlannerOverviewData()?.mode_m?.unassigned_clusters || []).find(c => c.folder === folder);
      if (!cluster) return;
      const allIds = (cluster.assets || []).map(a => a.asset_id).filter(Boolean);
      const isUncategorized = /uncategorized/i.test(cluster.folder);
      const prefillName = isUncategorized ? '' : cluster.folder;
      void openResolveDisjointModal(cluster.folder, prefillName, {
        assetIds: allIds,
        isUnassignedCluster: true
      });
    });
  });

  listEl.querySelectorAll<HTMLElement>('[data-preview-asset-id], .btn-cleanup-preview').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const aid = el.dataset.previewAssetId || el.dataset.assetId;
      if (!aid) return;
      const cardEl = el.closest<HTMLElement>('.unassigned-cluster-card');
      const folder = cardEl?.dataset.clusterFolder;
      const groupAssetIds = folder ? clusterPreviewAssetIds.get(folder) : undefined;
      if (folder && !clusterAssetSelection.has(folder)) {
        clusterAssetSelection.set(folder, new Set());
      }
      const selSet = folder ? clusterAssetSelection.get(folder) : undefined;
      const onSelectionChange =
        folder && cardEl && selSet
          ? (changedId: string, checked: boolean) => {
            const cb = cardEl.querySelector<HTMLInputElement>(
              `.cluster-asset-checkbox[data-asset-id="${CSS.escape(changedId)}"]`
            );
            if (cb) cb.checked = checked;
            const masterCb = cardEl.querySelector<HTMLInputElement>('.cluster-select-all-checkbox');
            if (masterCb) {
              const allCbs = Array.from(cardEl.querySelectorAll<HTMLInputElement>('.cluster-asset-checkbox'));
              masterCb.checked = allCbs.length > 0 && allCbs.every(item => item.checked);
            }
            syncClusterToolbarUI(cardEl, folder);
          }
          : undefined;
      openCleanupPreviewModal(
        aid,
        groupAssetIds && groupAssetIds.length > 0
          ? {
            assetIds: groupAssetIds,
            groupLabel: folder,
            hideMarkRemoved: true,
            selectedIds: selSet,
            onSelectionChange,
            onRemoveFromGroup:
              groupAssetIds.length > 1 && folder
                ? async (removingAid: string) => {
                  const activeSet = clusterAssetSelection.get(folder);
                  if (activeSet) activeSet.delete(removingAid);
                  return await updateGroupingRules({
                    split_asset_ids: [removingAid],
                    split_target_group: '__INDIVIDUAL__',
                    split_source_group: folder
                  });
                }
                : undefined
          }
          : { assetIds: [aid], hideMarkRemoved: true, selectedIds: selSet, onSelectionChange }
      );
    });
  });
}

async function moveAssetsToIgnoreAlbum(assetIds: string[], triggerBtn?: HTMLButtonElement | null): Promise<void> {
  if (!assetIds.length) return;
  const prevText = triggerBtn?.textContent || '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = `Ignoring ${assetIds.length}...`;
  }
  beginApplePhotosSyncLock(`🍎 Moving ${assetIds.length} asset(s) to Apple Photos Ignore album — UI paused until sync…`);
  try {
    const res = await fetch('/api/media/mode-m/dedup-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_ids: assetIds })
    });
    const data: ModeMDedupApplyResponse = await res.json();
    if (!res.ok || !data.ok) {
      cancelApplePhotosSyncLock();
      window.alert(`Failed moving assets to Ignore album: ${data.error || `HTTP ${res.status}`}`);
      return;
    }
    applyOptimisticClusterRemoval(new Set(assetIds));
    await deps.refreshModeMFull();
    finishApplePhotosActionSyncLock(
      `⏳ Moved ${assetIds.length} asset(s) to Ignore — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
    );
  } catch (err) {
    cancelApplePhotosSyncLock();
    window.alert(`Failed moving assets to Ignore album: ${String(err)}`);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevText;
    }
  }
}

export function applyOptimisticClusterRemoval(removedIds: Set<string>): void {
  const plannerOverviewData = deps.getPlannerOverviewData();
  if (!removedIds.size || !plannerOverviewData?.mode_m?.unassigned_clusters) return;
  const clusters = plannerOverviewData.mode_m.unassigned_clusters;
  const nextClusters = [];
  for (const c of clusters) {
    const remainingAssets = (c.assets || []).filter(a => !removedIds.has(a.asset_id));
    if (!remainingAssets.length) continue;
    const dupCnt = remainingAssets.filter(a => a.is_duplicate_copy).length;
    nextClusters.push({
      ...c,
      assets: remainingAssets,
      asset_count: remainingAssets.length,
      duplicate_copy_count: dupCnt
    });
  }
  plannerOverviewData.mode_m.unassigned_clusters = nextClusters;
  plannerOverviewData.mode_m.unassigned_total_clusters = nextClusters.length;
  plannerOverviewData.mode_m.unassigned_total_assets = nextClusters.reduce(
    (sum, c) => sum + (c.assets?.length || c.asset_count || 0),
    0
  );
  deps.renderModeMOverview(plannerOverviewData.mode_m);
}

export function renderGroupingRulesPanel(): void {
  const gr = deps.getPlannerOverviewData()?.mode_m?.grouping_rules;
  const gridEl = document.getElementById('mode-m-rules-grid');
  const summaryBadge = document.getElementById('mode-m-rules-summary-badge');
  const resetBtn = document.getElementById('btn-reset-grouping-rules') as HTMLButtonElement | null;
  const refusedBar = document.getElementById('mode-m-refused-clusters-bar');
  if (!gridEl || !gr) return;

  const rules = gr.rules || [];
  const refusedClusters = gr.refused_clusters || [];
  const customSplitGroups = gr.custom_split_groups || [];
  const activeCount = rules.filter(r => r.enabled).length;
  const refusedRuleCount = rules.length - activeCount;

  if (summaryBadge) {
    const parts = [`${activeCount}/${rules.length} active`];
    if (refusedRuleCount > 0) parts.push(`${refusedRuleCount} rule refused`);
    if (refusedClusters.length + customSplitGroups.length > 0) {
      parts.push(`${refusedClusters.length + customSplitGroups.length} group override`);
    }
    summaryBadge.textContent = parts.join(' · ');
  }

  const hasNonDefault =
    rules.some(r => {
      const def = r.id === 'time_gps_session' ? false : true;
      return r.enabled !== def;
    }) ||
    refusedClusters.length > 0 ||
    customSplitGroups.length > 0;
  if (resetBtn) {
    resetBtn.style.display = hasNonDefault ? 'inline-flex' : 'none';
  }

  gridEl.innerHTML = rules
    .map(r => {
      const stateBadge = r.enabled
        ? `<span class="badge badge-xs badge-green font-mono" style="font-size: 0.6rem;">ACTIVE</span>`
        : `<span class="badge badge-xs badge-red font-mono" style="font-size: 0.6rem;">REFUSED</span>`;
      const actionBtn = r.enabled
        ? `<button class="btn btn-xs btn-outline btn-toggle-grouping-rule" data-rule-id="${escapeHtml(r.id)}" data-next-enabled="0" title="Refuse this rule and re-evaluate groupings" style="color: #fca5a5; border-color: rgba(239,68,68,0.35);">🚫 Refuse Rule</button>`
        : `<button class="btn btn-xs btn-outline btn-toggle-grouping-rule" data-rule-id="${escapeHtml(r.id)}" data-next-enabled="1" title="Accept / enable this grouping rule" style="color: #6ee7b7; border-color: rgba(16,185,129,0.35);">✅ Enable Rule</button>`;
      const matchSummary =
        r.enabled && r.asset_count > 0
          ? `${r.cluster_count} group${r.cluster_count === 1 ? '' : 's'} · ${r.asset_count} assets`
          : r.enabled
            ? '0 matches'
            : 'Refused (disabled)';

      return `
        <div class="grouping-rule-card ${r.enabled ? 'rule-enabled' : 'rule-refused'}">
          <div>
            <div class="grouping-rule-top">
              <span class="grouping-rule-name">
                <span class="font-mono text-muted" style="font-size: 0.68rem;">#${r.priority}</span>
                ${escapeHtml(r.name)}
              </span>
              ${stateBadge}
            </div>
            <div class="grouping-rule-desc">${escapeHtml(r.description)}</div>
          </div>
          <div class="grouping-rule-footer">
            <span class="font-mono text-muted" style="font-size: 0.66rem;">${escapeHtml(matchSummary)}</span>
            ${actionBtn}
          </div>
        </div>
      `;
    })
    .join('');

  gridEl.querySelectorAll<HTMLButtonElement>('.btn-toggle-grouping-rule').forEach(btn => {
    btn.addEventListener('click', () => {
      const ruleId = btn.dataset.ruleId;
      const nextEnabled = btn.dataset.nextEnabled === '1';
      if (!ruleId) return;
      void updateGroupingRules({ rules: { [ruleId]: nextEnabled } });
    });
  });

  if (refusedBar) {
    if (!refusedClusters.length && !customSplitGroups.length) {
      refusedBar.style.display = 'none';
      refusedBar.innerHTML = '';
    } else {
      refusedBar.style.display = 'flex';
      const refusedHtml = refusedClusters
        .map(
          ck =>
            `<button type="button" class="grouping-refused-chip" data-restore-refused="${escapeHtml(ck)}" title="Click to restore grouping for ${escapeHtml(ck)}">🚫 ${escapeHtml(ck)} ✕</button>`
        )
        .join('');
      const splitHtml = customSplitGroups
        .map(
          sg =>
            `<button type="button" class="grouping-refused-chip grouping-split-chip" data-clear-split="${escapeHtml(sg)}" title="Click to undo split event '${escapeHtml(sg)}'">✂️ ${escapeHtml(sg)} ✕</button>`
        )
        .join('');
      refusedBar.innerHTML =
        `<span class="text-muted">Group Overrides:</span>` + refusedHtml + splitHtml;
      refusedBar.querySelectorAll<HTMLElement>('[data-restore-refused]').forEach(chip => {
        chip.addEventListener('click', () => {
          const ck = chip.dataset.restoreRefused;
          if (ck) void updateGroupingRules({ restore_cluster: ck });
        });
      });
      refusedBar.querySelectorAll<HTMLElement>('[data-clear-split]').forEach(chip => {
        chip.addEventListener('click', () => {
          const sg = chip.dataset.clearSplit;
          if (sg) void updateGroupingRules({ clear_split_group: sg });
        });
      });
    }
  }
}

export async function updateGroupingRules(payload: {
  rules?: Record<string, boolean>;
  refuse_cluster?: string;
  restore_cluster?: string;
  split_asset_ids?: string[];
  split_target_group?: string;
  split_source_group?: string;
  clear_split_group?: string;
  clear_split_asset_ids?: string[];
  reset_defaults?: boolean;
}): Promise<boolean> {
  if (isUpdatingGroupingRules) return false;
  isUpdatingGroupingRules = true;
  const badge = document.getElementById('mode-m-rules-summary-badge');
  if (badge) badge.textContent = 'Updating rules...';

  try {
    const res = await fetch('/api/media/mode-m/grouping-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert(`Failed updating grouping rules: ${data.error || `HTTP ${res.status}`}`);
      return false;
    }
    await deps.fetchPlannerOverview(true, 'm');
    return true;
  } catch (err: any) {
    console.error('Error updating grouping rules:', err);
    alert(`Network error updating grouping rules: ${err?.message || 'Unknown error'}`);
    return false;
  } finally {
    isUpdatingGroupingRules = false;
  }
}
