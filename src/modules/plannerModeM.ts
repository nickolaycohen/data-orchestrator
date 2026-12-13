// ==========================================================================
// Planner Mode [M]: Moments Organizer, CLI Step 2 Sim & Folders Explorer
// ==========================================================================

import type {
  CliStep2ConsoleMomentRow,
  CliStep2PendingPublishingRow,
  CliStep2Simulation,
  MemoriesFolderItem,
  MemoriesFoldersResponse,
  PlannerModeM,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openCreateMomentModal } from './createMomentModal.ts';
import { openResolveDisjointModal } from './disjointModal.ts';
import type { PlannerPathCard } from './planner.ts';
import { openPublishMomentModal } from './publishModal.ts';
import {
  renderGroupingRulesPanel,
  renderUnassignedClustersList,
  renderUnassignedClustersStatsBar,
  updateThresholdDriverDisplay,
} from './unassignedClusters.ts';

export interface PlannerModeMDeps {
  renderPlannerPathsSummary: (containerId: string, paths: PlannerPathCard[]) => void;
  renderMomentTaggedBadge: (
    isTagged?: boolean,
    paradigmConfirmed?: boolean,
    tagSummary?: string,
    extraLabel?: string
  ) => string;
  computeExpectedCuratedStats: (totalCount: number) => { expected: number; lnRaw: number };
  setFoldersLoaded: (loaded: boolean) => void;
}

let deps!: PlannerModeMDeps;
let memoriesFoldersScope: 'moments' | 'curated' | 'to_be_curated' | 'folders' | 'all' = 'moments';
let memoriesFoldersQuery = '';
let memoriesFoldersSort: 'name' | 'recent' | 'assets' = 'name';
let memoriesFoldersData: MemoriesFoldersResponse | null = null;
let memoriesFoldersCollapsed = false;
let memoriesFoldersSearchTimer: number | null = null;
let cliStep2bCollapsed = false;
const collapsedCliStep2bBuckets = new Set<string>();

export function getMemoriesFoldersData(): MemoriesFoldersResponse | null {
  return memoriesFoldersData;
}

export function setupPlannerModeM(initDeps: PlannerModeMDeps): void {
  deps = initDeps;

  // Moments Organizer: Query existing folders under Moments (local DB copy)
  document.querySelectorAll<HTMLElement>('.memories-scope-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const scope = (btn.dataset.foldersScope || 'moments') as typeof memoriesFoldersScope;
      memoriesFoldersScope = scope;
      document.querySelectorAll<HTMLElement>('.memories-scope-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.foldersScope === scope);
      });
      void fetchMemoriesFolders();
    });
  });

  const foldersSearchEl = document.getElementById('mode-m-folders-search') as HTMLInputElement | null;
  if (foldersSearchEl) {
    foldersSearchEl.addEventListener('input', () => {
      memoriesFoldersQuery = foldersSearchEl.value.trim();
      if (memoriesFoldersSearchTimer !== null) window.clearTimeout(memoriesFoldersSearchTimer);
      memoriesFoldersSearchTimer = window.setTimeout(() => {
        void fetchMemoriesFolders();
      }, 160);
    });
  }

  const foldersSortEl = document.getElementById('mode-m-folders-sort') as HTMLSelectElement | null;
  if (foldersSortEl) {
    foldersSortEl.addEventListener('change', () => {
      memoriesFoldersSort = (foldersSortEl.value as 'name' | 'recent' | 'assets') || 'name';
      void fetchMemoriesFolders();
    });
  }

  document.getElementById('btn-refresh-memories-folders')?.addEventListener('click', () => {
    void fetchMemoriesFolders();
  });

  const btnToggleFolders = document.getElementById('btn-toggle-memories-folders');
  if (btnToggleFolders) {
    btnToggleFolders.addEventListener('click', () => {
      memoriesFoldersCollapsed = !memoriesFoldersCollapsed;
      const bodyEl = document.getElementById('mode-m-folders-body');
      bodyEl?.classList.toggle('collapsed', memoriesFoldersCollapsed);
      btnToggleFolders.textContent = memoriesFoldersCollapsed ? '▾ Expand' : '▴ Collapse';
    });
  }
}

function cliStageBadgeClass(stage: string): string {
  switch (stage) {
    case 'M500':
      return 'badge-green';
    case 'M450':
    case 'M400':
      return 'badge-blue';
    case 'M300':
      return 'badge-purple';
    case 'M200':
      return 'badge-amber';
    default:
      return 'badge-muted';
  }
}

export function renderCliSimPendingSection(
  sim: CliStep2Simulation,
  startIdx: number
): string {
  const pp = sim.pending_publishing || {
    publishable_tbc: [],
    publishable_clean: [],
    pending_curation: [],
    pending_cooldown: [],
    disjoint: []
  };
  const c = sim.counts;
  const subsections: Array<{
    key: string;
    shortLabel: string;
    badgeCls: string;
    title: string;
    rows: CliStep2PendingPublishingRow[];
    totalCount: number;
    showTbc: boolean;
  }> = [
      {
        key: 'publishable_tbc',
        shortLabel: '⚠️ TBC',
        badgeCls: 'badge-amber',
        title: '⚠️ 🚀 Ready for Publishing (Action Required: Assets in ToBeCurated Need Review & Move to Curated)',
        rows: pp.publishable_tbc || [],
        totalCount: c.publishable_tbc_total ?? (pp.publishable_tbc || []).length,
        showTbc: true
      },
      {
        key: 'publishable_clean',
        shortLabel: '🚀 Clean',
        badgeCls: 'badge-green',
        title: '🚀 Ready for Publishing (Fully Curated — No Assets in ToBeCurated, Ready to Export)',
        rows: pp.publishable_clean || [],
        totalCount: c.publishable_clean_total ?? (pp.publishable_clean || []).length,
        showTbc: false
      },
      {
        key: 'pending_curation',
        shortLabel: '⏳ Curation',
        badgeCls: 'badge-purple',
        title: '⏳ Pending Curation (New Assets in ToBeCurated)',
        rows: pp.pending_curation || [],
        totalCount: c.pending_curation_total ?? (pp.pending_curation || []).length,
        showTbc: true
      },
      {
        key: 'pending_cooldown',
        shortLabel: '⏱️ Cooldown',
        badgeCls: 'badge-outline',
        title: '⏱️ Pending Time Restriction (Cooldown Delay < 30d)',
        rows: pp.pending_cooldown || [],
        totalCount: c.pending_cooldown_total ?? (pp.pending_cooldown || []).length,
        showTbc: false
      },
      {
        key: 'disjoint',
        shortLabel: '🔀 Disjoint',
        badgeCls: 'badge-red',
        title: '🔀 Disjoint Moments (< 2 Qualified Assets)',
        rows: pp.disjoint || [],
        totalCount: c.disjoint_pending_total ?? (pp.disjoint || []).length,
        showTbc: false
      }
    ];

  const totalPendingRows = subsections.reduce((acc, s) => acc + s.rows.length, 0);
  const totalPendingAll = subsections.reduce((acc, s) => acc + s.totalCount, 0);
  const headingTitle = sim.has_pending_curation
    ? '🔒 Step 2B Preview: Curated Moments Pending Publishing (Unlocks After M200/M300 Queue Clears)'
    : '🌟 Curated Moments Pending Publishing (Active CLI Step 2B Output)';

  const summaryPills = subsections
    .filter(s => s.totalCount > 0)
    .map(
      s =>
        `<span class="badge badge-xs ${s.badgeCls} font-mono">${escapeHtml(s.shortLabel)}: ${s.rows.length}${s.totalCount > s.rows.length ? `/${s.totalCount}` : ''
        }</span>`
    )
    .join(' ');

  if (totalPendingRows === 0) {
    return `
      <div class="cli-sim-section-block">
        <div class="cli-sim-section-heading">
          <span>${escapeHtml(headingTitle)}</span>
          <span class="badge badge-xs badge-muted font-mono">0 pending</span>
        </div>
        <div class="text-muted" style="font-size: 0.72rem; padding: 0.35rem 0;">
          No M400/M450 moments currently have pending unpublished curated assets.
        </div>
      </div>
    `;
  }

  let seq = startIdx;
  const bodyRows = subsections
    .filter(sub => sub.rows.length > 0)
    .map(sub => {
      const isBucketCollapsed = collapsedCliStep2bBuckets.has(sub.key);
      const countText = sub.totalCount > sub.rows.length ? `Top ${sub.rows.length} of ${sub.totalCount}` : `${sub.rows.length}`;
      const divider = `
        <tr class="cli-sim-subdivider-row cli-step2b-bucket-toggle" data-bucket-key="${escapeHtml(sub.key)}"
          style="cursor: pointer;" title="Click to expand or collapse this subsection">
          <td colspan="11">
            <span>${isBucketCollapsed ? '▸' : '▾'}</span>
            ${escapeHtml(sub.title)} · <strong>${escapeHtml(countText)}</strong>
          </td>
        </tr>
      `;
      const bucketRowsStartSeq = seq;
      seq += sub.rows.length;
      if (isBucketCollapsed) {
        return divider;
      }
      const rowsHtml = sub.rows
        .map((entry, idx) => {
          const rowNo = bucketRowsStartSeq + idx;
          const scoresStr = (entry.proposed_scores || []).map(s => s.toFixed(4)).join(', ') || '—';
          const filesStr = (entry.proposed_filenames || []).slice(0, 4).join(', ') +
            ((entry.proposed_filenames || []).length > 4 ? ` (+${entry.proposed_filenames.length - 4})` : '');
          const tbcPrefix =
            sub.showTbc && entry.to_be_curated_count > 0
              ? `ToBeCurated: ${entry.to_be_curated_count} ${entry.to_be_curated_count === 1 ? 'asset' : 'assets'} | `
              : '';
          const combinedDetail = filesStr ? `${tbcPrefix}${filesStr} · [${scoresStr}]` : `${tbcPrefix}${scoresStr}`;

          let actionCellHtml = `<span class="text-muted font-mono" style="font-size: 0.68rem;">Wait</span>`;
          if (sub.key === 'publishable_tbc') {
            actionCellHtml = `<div style="display: inline-flex; gap: 0.3rem; flex-wrap: nowrap;">
              <button type="button" class="btn btn-xs btn-purple btn-cli-sim-curate" data-moment-name="${escapeHtml(
              entry.moment_name
            )}" title="Curate ToBeCurated (${entry.to_be_curated_count}) into Curated & Ignore/Skip rejects">🎨 Curate (${entry.to_be_curated_count})</button>
              <button type="button" class="btn btn-xs ${entry.published > 0 ? 'btn-purple' : 'btn-green'
              } btn-cli-sim-publish" data-moment-name="${escapeHtml(
                entry.moment_name
              )}" title="Review & publish batch for '${escapeHtml(entry.moment_name)}'">🚀 Publish</button>
            </div>`;
          } else if (sub.key === 'publishable_clean') {
            actionCellHtml = `<button type="button" class="btn btn-xs ${entry.published > 0 ? 'btn-purple' : 'btn-green'
              } btn-cli-sim-publish" data-moment-name="${escapeHtml(
                entry.moment_name
              )}" title="Review & publish batch for '${escapeHtml(entry.moment_name)}'">🚀 Publish</button>`;
          } else if (sub.key === 'disjoint') {
            actionCellHtml = `<button type="button" class="btn btn-xs btn-amber btn-cli-sim-merge" data-moment-name="${escapeHtml(
              entry.moment_name
            )}" title="Merge or resolve disjoint moment '${escapeHtml(entry.moment_name)}'">🔀 Resolve</button>`;
          } else if (sub.key === 'pending_curation') {
            actionCellHtml = `<button type="button" class="btn btn-xs btn-purple btn-cli-sim-curate" data-moment-name="${escapeHtml(
              entry.moment_name
            )}" title="Curate ToBeCurated (${entry.to_be_curated_count}) assets into Curated & Ignore/Skip rejects">🎨 Curate (${entry.to_be_curated_count})</button>`;
          } else if (sub.key === 'pending_cooldown') {
            actionCellHtml = `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(entry.can_publish_str)}</span>`;
          }

          return `
            <tr>
              <td class="font-mono text-muted">${rowNo}</td>
              <td><strong class="text-primary">${escapeHtml(entry.moment_name)}</strong></td>
              <td><span class="badge badge-xs ${cliStageBadgeClass(entry.display_stage)} font-mono">${escapeHtml(entry.display_stage)}</span></td>
              <td style="text-align: right;" class="font-mono text-amber">${entry.avg_proposed.toFixed(4)}</td>
              <td style="text-align: right;" class="font-mono">${entry.curated}</td>
              <td style="text-align: right;" class="font-mono">${entry.published}</td>
              <td style="text-align: right;" class="font-mono">${entry.pending}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(entry.can_publish_str)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(entry.propose_str)}</td>
              <td class="font-mono text-muted" style="font-size: 0.68rem; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(combinedDetail)}">
                ${escapeHtml(combinedDetail)}
              </td>
              <td style="white-space: nowrap;">${actionCellHtml}</td>
            </tr>
          `;
        })
        .join('');
      return divider + rowsHtml;
    })
    .join('');

  return `
    <div class="cli-sim-section-block">
      <div class="cli-sim-section-heading">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <span>${escapeHtml(headingTitle)}</span>
          ${summaryPills}
        </div>
        <div style="display: flex; align-items: center; gap: 0.4rem;">
          <span class="badge badge-xs badge-purple font-mono">${totalPendingRows}${totalPendingAll > totalPendingRows ? ` / ${totalPendingAll}` : ''} shown</span>
          <button type="button" class="btn btn-xs btn-outline" id="btn-toggle-mode-m-cli-step2b"
            aria-expanded="${String(!cliStep2bCollapsed)}" title="Expand or collapse Step 2B Pending Publishing breakdown">
            ${cliStep2bCollapsed ? '▾ Expand' : '▴ Collapse'}
          </button>
        </div>
      </div>
      <div id="mode-m-cli-step2b-body" class="mode-m-step-body${cliStep2bCollapsed ? ' collapsed' : ''}">
        <div class="planner-table-wrap">
          <table class="cleanup-table planner-compact-table">
            <thead>
              <tr>
                <th>No.</th>
                <th>Moment Name</th>
                <th>Status</th>
                <th style="text-align: right;">Avg Score</th>
                <th style="text-align: right;">Curated</th>
                <th style="text-align: right;">Pub.</th>
                <th style="text-align: right;">Pending</th>
                <th>Can Publish?</th>
                <th>Propose Next</th>
                <th>Proposed Assets &amp; Scores</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>${bodyRows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

export function renderModeMCliStep2Sim(sim?: CliStep2Simulation | null): void {
  const badgeEl = document.getElementById('mode-m-cli-sim-gate-badge');
  const bannerEl = document.getElementById('mode-m-cli-sim-gate-banner');
  const contentEl = document.getElementById('mode-m-cli-sim-content');
  if (!badgeEl || !bannerEl || !contentEl) return;

  if (!sim) {
    badgeEl.className = 'badge badge-xs badge-muted font-mono';
    badgeEl.textContent = 'Unavailable';
    bannerEl.className = 'cli-sim-gate-banner';
    bannerEl.textContent = 'CLI Step 2 simulation telemetry not available.';
    contentEl.innerHTML = '';
    return;
  }

  let badgeClass = 'badge-amber';
  let bannerClass = 'gate-curation';
  if (sim.gate === 'unlocked_publishing_candidates') {
    badgeClass = 'badge-green';
    bannerClass = 'gate-unlocked';
  } else if (sim.gate === 'auto_option_2_export') {
    badgeClass = 'badge-blue';
    bannerClass = 'gate-auto-export';
  }
  badgeEl.className = `badge badge-xs ${badgeClass} font-mono`;
  badgeEl.textContent = sim.gate_label;

  const c = sim.counts;
  const lacieChip = sim.lacie_mounted
    ? '<span class="badge badge-xs badge-green font-mono">LaCie: Mounted</span>'
    : '<span class="badge badge-xs badge-amber font-mono">LaCie: Offline (DB Estimate)</span>';
  bannerEl.className = `cli-sim-gate-banner ${bannerClass}`;
  bannerEl.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.3rem;">
      <strong>Simulated CLI Gate:</strong>
      <span class="badge badge-xs ${badgeClass} font-mono">${escapeHtml(sim.gate_label)}</span>
      <span class="badge badge-xs badge-muted font-mono">Ranked Moments: ${c.ranked_total}</span>
      <span class="badge badge-xs badge-muted font-mono">M200: ${c.m200} · M300: ${c.m300} · M100: ${c.m100}</span>
      <span class="badge badge-xs badge-muted font-mono">Option [1] Sync Needed: ${c.needs_sync_option1}</span>
      ${lacieChip}
    </div>
    <div>👉 <strong>CLI Next Behavior:</strong> ${escapeHtml(sim.next_prompt)}</div>
  `;

  const consoleRows = sim.console_moments || [];
  let needsUpdateHeaderPrinted = false;
  let upToDateHeaderPrinted = false;

  const consoleBodyHtml = !consoleRows.length
    ? '<tr><td colspan="13" class="text-center text-muted">No ranked moments in CLI Step 2 console table.</td></tr>'
    : consoleRows
      .map((m: CliStep2ConsoleMomentRow) => {
        let divider = '';
        if (m.needs_update && !needsUpdateHeaderPrinted) {
          needsUpdateHeaderPrinted = true;
          divider = `
              <tr class="cli-sim-divider-row">
                <td colspan="13">--- Moments Requiring Curation Updates (Run Option [1] to sync proposed assets to ToBeCurated) ---</td>
              </tr>
            `;
        } else if (!m.needs_update && !upToDateHeaderPrinted) {
          upToDateHeaderPrinted = true;
          divider = `
              <tr class="cli-sim-divider-row">
                <td colspan="13">--- Up-To-Date Moments (All qualified assets are already curated or in ToBeCurated) ---</td>
              </tr>
            `;
        }
        const scoreRange = `${m.avg_score.toFixed(4)} (${m.min_score.toFixed(3)}..${m.max_score.toFixed(3)})`;
        const pubAvgDisplay = m.pub_count > 0 ? `${m.pub_avg_str} (${m.pub_range_str})` : '—';
        const showCurateBtn = m.display_stage === 'M200' || m.display_stage === 'M300' || m.to_be_curated_exists;
        const rowActionHtml = showCurateBtn
          ? `<button type="button" class="btn btn-xs btn-purple btn-cli-sim-curate" data-moment-name="${escapeHtml(
            m.moment_name
          )}" title="Open Tagging & M200 Curation dialog (approve keepers ➜ Curated, Ignore/Skip rejects, delete ToBeCurated, export)">🎨 Curate</button>`
          : '<span class="text-muted font-mono" style="font-size: 0.68rem;">—</span>';
        return `${divider}
            <tr>
              <td class="font-mono text-muted">${m.no}</td>
              <td><strong class="text-primary">${escapeHtml(m.moment_name)}</strong></td>
              <td><span class="badge badge-xs ${cliStageBadgeClass(m.display_stage)} font-mono">${escapeHtml(m.display_stage)}</span></td>
              <td style="text-align: right;" class="font-mono text-amber">${m.rank_score.toFixed(4)}</td>
              <td style="text-align: right;" class="font-mono" title="Avg (Min..Max unpublished)">${escapeHtml(scoreRange)}</td>
              <td style="text-align: right;" class="font-mono">${m.assets_display}</td>
              <td style="text-align: right;" class="font-mono">${m.pub_count > 0 ? m.pub_count : '—'}</td>
              <td class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(pubAvgDisplay)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(m.to_be_curated_str)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(m.curated_str)}</td>
              <td class="font-mono" style="white-space: nowrap;">${escapeHtml(m.published_str)}</td>
              <td class="font-mono" style="white-space: nowrap;" title="Last Published: ${escapeHtml(m.last_pub_str)}">${escapeHtml(m.can_publish_str)}</td>
              <td style="white-space: nowrap;">${rowActionHtml}</td>
            </tr>
          `;
      })
      .join('');

  const consoleSectionHtml = `
    <div class="cli-sim-section-block">
      <div class="cli-sim-section-heading">
        <span>${escapeHtml(sim.table_title)}</span>
        <span class="badge badge-xs badge-blue font-mono">${c.console_total} moments (${c.needs_update} Option [1] · ${c.up_to_date} up-to-date)</span>
      </div>
      <div class="planner-table-wrap">
        <table class="cleanup-table planner-compact-table">
          <thead>
            <tr>
              <th>No.</th>
              <th>Moment Name</th>
              <th>Status</th>
              <th style="text-align: right;">Rank Score</th>
              <th style="text-align: right;">Avg (Range)</th>
              <th style="text-align: right;">Assets</th>
              <th style="text-align: right;">Pub.</th>
              <th>Pub. Avg (Range)</th>
              <th>ToBeCurated?</th>
              <th>Curated?</th>
              <th>Published?</th>
              <th>Can Publish?</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>${consoleBodyHtml}</tbody>
        </table>
      </div>
    </div>
  `;

  const pendingStartIdx = Math.max(1, c.console_total + 1);
  contentEl.innerHTML = consoleSectionHtml + renderCliSimPendingSection(sim, pendingStartIdx);

  document.getElementById('btn-toggle-mode-m-cli-step2b')?.addEventListener('click', btnEv => {
    cliStep2bCollapsed = !cliStep2bCollapsed;
    const bodyEl = document.getElementById('mode-m-cli-step2b-body');
    const toggleBtn = btnEv.currentTarget as HTMLButtonElement | null;
    bodyEl?.classList.toggle('collapsed', cliStep2bCollapsed);
    if (toggleBtn) {
      toggleBtn.textContent = cliStep2bCollapsed ? '▾ Expand' : '▴ Collapse';
      toggleBtn.setAttribute('aria-expanded', String(!cliStep2bCollapsed));
    }
  });

  contentEl.querySelectorAll<HTMLElement>('.cli-step2b-bucket-toggle').forEach(rowEl => {
    rowEl.addEventListener('click', () => {
      const bKey = rowEl.dataset.bucketKey || '';
      if (!bKey) return;
      if (collapsedCliStep2bBuckets.has(bKey)) {
        collapsedCliStep2bBuckets.delete(bKey);
      } else {
        collapsedCliStep2bBuckets.add(bKey);
      }
      renderModeMCliStep2Sim(sim);
    });
  });

  contentEl.querySelectorAll<HTMLButtonElement>('.btn-cli-sim-publish').forEach(btn => {
    btn.addEventListener('click', () => {
      const momentName = btn.dataset.momentName || '';
      if (momentName) void openPublishMomentModal(momentName);
    });
  });

  contentEl.querySelectorAll<HTMLButtonElement>('.btn-cli-sim-merge').forEach(btn => {
    btn.addEventListener('click', () => {
      const momentName = btn.dataset.momentName || '';
      if (momentName) void openResolveDisjointModal(momentName, '', { isHistoricalMoment: true });
    });
  });

  contentEl.querySelectorAll<HTMLButtonElement>('.btn-cli-sim-curate').forEach(btn => {
    btn.addEventListener('click', () => {
      const momentName = btn.dataset.momentName || '';
      if (momentName) void openResolveDisjointModal(momentName, '', { isHistoricalMoment: true, isCurateM200: true });
    });
  });
}

export function renderModeMOverview(modeM: Partial<PlannerModeM>): void {
  const th: any = modeM.threshold || {};
  const sc: any = modeM.stage_counts || {};
  const needsSync = modeM.needs_sync_moments || [];
  const recs = modeM.actionable_recommendations || [];
  const disjoint = modeM.disjoint_recommendations || [];

  const thPill = document.getElementById('mode-m-threshold-pill');
  const momPill = document.getElementById('mode-m-moments-pill');

  if (thPill) {
    if (th.aligned) {
      thPill.className = 'badge badge-xs badge-green font-mono';
      thPill.textContent = `🎉 Threshold Aligned (${(th.current || 0.5315).toFixed(4)})`;
      thPill.title = '';
    } else {
      thPill.className = 'badge badge-xs badge-amber font-mono';
      thPill.textContent = `⚠️ Threshold ${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0).toFixed(4)}`;
      thPill.title = '';
    }
  }
  if (momPill) {
    momPill.textContent = `${sc.total_moments || 163} Moments (${sc.published_assets_total || 0} pub. assets)`;
  }

  const elSync = document.getElementById('mode-m-cnt-sync');
  const elM400 = document.getElementById('mode-m-cnt-m400');
  const elM450 = document.getElementById('mode-m-cnt-m450');
  const elM500 = document.getElementById('mode-m-cnt-m500');

  if (elSync) elSync.textContent = `${needsSync.length} moment${needsSync.length === 1 ? '' : 's'}`;
  if (elM400) elM400.textContent = `${sc.M400 || 0} moments`;
  if (elM450) elM450.textContent = `${sc.M450 || 0} moments`;
  if (elM500) elM500.textContent = `${sc.M500 || 0} moments`;

  const headlineEl = document.getElementById('mode-m-primary-headline');
  const detailEl = document.getElementById('mode-m-primary-detail');

  if (needsSync.length > 0) {
    const names = needsSync.map(m => m.moment_name).join(', ');
    if (headlineEl) {
      headlineEl.textContent = `Step 1: Sync ${needsSync.length} Moment(s) Requiring Curation Updates (${names}) ➜ Step 2: Publish Top ${recs.length} Ready Moments`;
    }
    if (detailEl) {
      detailEl.textContent = `👉 Run Option [1] to sync new qualified assets to ToBeCurated in Apple Photos, or publish top ready candidate: ${recs[0] ? `${recs[0].moment_name} (${recs[0].action})` : '—'
        }`;
    }
  } else if (!th.aligned) {
    if (headlineEl) {
      headlineEl.textContent = `Step 1: Resolve Threshold Mismatch (${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0).toFixed(4)}) before Step 2 Publishing`;
    }
    if (detailEl) {
      const unassignedCount = modeM.unassigned_total_assets || 0;
      const clusterCount = modeM.unassigned_total_clusters || (modeM.unassigned_clusters || []).length;
      detailEl.textContent = `👉 ToBeCurated sync is complete. Assign Moments to top unassigned assets (${unassignedCount} across ${clusterCount} clusters) to align threshold${recs[0] ? `; next ready candidate once aligned: ${recs[0].moment_name}` : ''
        }.`;
    }
  } else if (recs.length > 0) {
    if (headlineEl) {
      headlineEl.textContent = `Threshold Aligned (${(th.current || 0.5315).toFixed(4)}) · Top Next Candidate: "${recs[0].moment_name}" (${recs[0].action})`;
    }
    if (detailEl) {
      detailEl.textContent = `👉 ${recs.length} actionable moments ready for Shutterfly/YouTube publishing (up to 9 assets per batch) and ${disjoint.length} disjoint moments ready for merge.`;
    }
  } else {
    if (headlineEl) {
      headlineEl.textContent = `Threshold Aligned (${(th.current || 0.5315).toFixed(4)}) · ToBeCurated Synced`;
    }
    if (detailEl) {
      detailEl.textContent = `👉 No actionable moments currently ready for publishing${disjoint.length > 0 ? ` (${disjoint.length} disjoint moments ready for merge)` : ''}.`;
    }
  }

  const rawClustersForSummary = modeM.unassigned_clusters || [];
  const outstandingGroupsCount = rawClustersForSummary.filter(c => {
    const cnt = (c.assets || []).length || c.asset_count || 0;
    return Math.max(0, cnt - (c.duplicate_copy_count || 0)) > 0;
  }).length;
  const thDriverSummary = th.driver?.folder ? `#${th.driver.position} ${th.driver.folder}` : '';
  const formatMomentScoreBadge = (momentName: string, score: number) => {
    const shortName = momentName.length > 28 ? `${momentName.slice(0, 26)}…` : momentName;
    return `${shortName} · ${score.toFixed(4)}`;
  };

  const topRec = recs[0];
  const topDisjoint = disjoint[0];
  const topPublished = sc.top_published || null;
  const pubMomentsTotal = Number(sc.published_moments_total || 0);
  const pubUntaggedTotal = Number(sc.published_untagged_total ?? pubMomentsTotal);
  const pubAssetsTotal = Number(sc.published_assets_total || 0);
  const m450Count = Number(sc.M450 || 0);
  const m500Count = Number(sc.M500 || 0);

  deps.renderPlannerPathsSummary('mode-m-paths-summary', [
    {
      num: '1',
      numTone: th.aligned && needsSync.length === 0 ? 'green' : 'amber',
      title: 'Sync ToBeCurated & Align Threshold',
      badgeText: th.aligned
        ? `Aligned · ${(th.current || 0.5315).toFixed(4)}`
        : `${(th.current || 0).toFixed(4)} > ${(th.historical_min || 0.5315).toFixed(4)}`,
      badgeClass: th.aligned && needsSync.length === 0 ? 'badge-green' : 'badge-amber',
      badgeTitle: thDriverSummary ? `Click to jump & expand driver group: ${thDriverSummary}` : undefined,
      description: `Run Option [1] (${needsSync.length} moment(s) needing sync) and assign/ignore ${outstandingGroupsCount} outstanding unassigned group(s) until threshold aligns.`,
      footerMeta: thDriverSummary ? `Driver: ${thDriverSummary}` : `${rawClustersForSummary.length} total groups`,
      targetId: 'mode-m-step-1',
      linkLabel: 'Go to 1️⃣ Threshold & Groups ↓',
      active: !th.aligned || needsSync.length > 0 || outstandingGroupsCount > 0,
      focusItem: th.driver?.folder
        ? { containerId: 'mode-m-unassigned-list', itemName: th.driver.folder, isCluster: true }
        : undefined
    },
    {
      num: '2',
      numTone: 'green',
      title: 'Publish Top Ready Moments',
      badgeText: topRec ? formatMomentScoreBadge(topRec.moment_name, Number(topRec.avg_score || 0)) : '0 actionable',
      badgeClass: recs.length > 0 ? 'badge-green' : 'badge-outline',
      badgeTitle: topRec ? `Click to jump to publishing candidate: ${topRec.moment_name} (${Number(topRec.avg_score || 0).toFixed(4)})` : undefined,
      description: `Publish threshold-aligned Moments ready for Shutterfly / YouTube in curated batches (up to 9 assets).`,
      footerMeta: `${recs.length} actionable${th.aligned ? '' : ' · after Path 1'}`,
      targetId: 'mode-m-step-2',
      linkLabel: 'Go to 2️⃣ Publishing ↓',
      active: recs.length > 0,
      focusItem: topRec ? { containerId: 'mode-m-recs-tbody', itemName: topRec.moment_name } : undefined
    },
    {
      num: '3',
      numTone: 'purple',
      title: 'Consolidate Disjoint Moments (< 2)',
      badgeText: topDisjoint ? formatMomentScoreBadge(topDisjoint.moment_name, Number(topDisjoint.avg_score || 0)) : '0 disjoint',
      badgeClass: disjoint.length > 0 ? 'badge-amber' : 'badge-outline',
      badgeTitle: topDisjoint ? `Click to jump to disjoint Moment: ${topDisjoint.moment_name} (${Number(topDisjoint.avg_score || 0).toFixed(4)})` : undefined,
      description: `Review small single-asset disjoint Moments and merge them into neighboring chronological Moments.`,
      footerMeta: disjoint.length > 0 ? `${disjoint.length} disjoint` : '0 disjoint',
      targetId: 'mode-m-step-3',
      linkLabel: 'Go to 3️⃣ Disjoint Merge ↓',
      active: disjoint.length > 0,
      focusItem: topDisjoint ? { containerId: 'mode-m-disjoint-tbody', itemName: topDisjoint.moment_name } : undefined
    },
    {
      num: '4',
      numTone: 'blue',
      title: 'Published History',
      badgeText: topPublished
        ? formatMomentScoreBadge(topPublished.moment_name, Number(topPublished.avg_score || 0))
        : pubMomentsTotal > 0
          ? '✓ All tagged'
          : '0 published',
      badgeClass: topPublished ? 'badge-blue' : pubMomentsTotal > 0 ? 'badge-green' : 'badge-outline',
      badgeTitle: topPublished
        ? `Click to jump to top untagged published Moment: ${topPublished.moment_name} (${Number(topPublished.avg_score || 0).toFixed(4)}) · ${pubUntaggedTotal} untagged / ${pubMomentsTotal} Moments (${pubAssetsTotal} pub.)`
        : pubMomentsTotal > 0
          ? `All ${pubMomentsTotal} published Moments (${pubAssetsTotal} pub.) have been tagged`
          : undefined,
      description: 'Review Shutterfly & YouTube published albums, search history, or open live platform links.',
      footerMeta: `${pubUntaggedTotal} untagged · ${m500Count} M500 · ${m450Count} M450`,
      targetId: 'published-memories-card',
      linkLabel: 'Go to 4️⃣ Published History ↓',
      active: pubUntaggedTotal > 0,
      focusItem: topPublished ? { containerId: 'featured-moments-list', itemName: topPublished.moment_name } : undefined
    }
  ]);

  // Step 1: Sync Box
  const syncBox = document.getElementById('mode-m-sync-box');
  if (syncBox) {
    const thText = th.aligned
      ? `<span class="text-green">✅ <strong>Curation Threshold Aligned:</strong> Current <code>${(th.current || 0.5315).toFixed(4)}</code> matches target <code>${(th.historical_min || 0.5315).toFixed(4)}</code>.</span>`
      : `<span class="text-amber">⚠️ <strong>Threshold Mismatch:</strong> Current <code>${(th.current || 0).toFixed(4)}</code> exceeds target <code>${(th.historical_min || 0).toFixed(4)}</code> — assign Moments to top unassigned assets first.</span><span id="mode-m-threshold-driver-slot"></span>`;

    let syncMomentsHtml = '';
    if (needsSync.length > 0) {
      syncMomentsHtml =
        `<div style="margin-top: 0.35rem;">🔄 <strong>Moments Requiring Option [1] Sync to <code>ToBeCurated</code>:</strong> ` +
        needsSync
          .map(
            m =>
              `<span class="badge badge-xs badge-amber font-mono">${escapeHtml(m.moment_name)} (${m.stage} · ${m.assets} assets · Rank ${m.rank_score.toFixed(2)})</span>`
          )
          .join(' ') +
        `</div>`;
    } else {
      syncMomentsHtml = `<div style="margin-top: 0.3rem;" class="text-muted">All qualified assets are synced to <code>ToBeCurated</code> or <code>Curated</code>.</div>`;
    }
    syncBox.innerHTML = thText + syncMomentsHtml;
  }

  // Step 1b: Unassigned High-Rank Assets Above Threshold Clusters
  const unassignedClusters = modeM.unassigned_clusters || [];
  const totalUnassignedAssets = modeM.unassigned_total_assets || 0;
  const totalUnassignedClusters = modeM.unassigned_total_clusters || unassignedClusters.length;

  const unassignedSummaryBadge = document.getElementById('mode-m-unassigned-summary-badge');
  const unassignedSection = document.getElementById('mode-m-unassigned-section');
  const unassignedTitleEl = document.getElementById('mode-m-unassigned-title');

  unassignedClusters.forEach(cluster => {
    (cluster.assets || []).forEach(a => {
      if (a.asset_id) {
        candidateAssetMeta.set(a.asset_id, {
          ...a,
          bytes: a.file_size_bytes || 0,
          filename: a.original_filename,
          score_quartile: `Top (>${(th.historical_min || 0.5315).toFixed(4)})`,
          assigned_moment: `Proposed: ${cluster.folder} [${cluster.group_type}]`
        });
      }
    });
  });

  if (unassignedClusters.length > 0) {
    const totalDupFlagged = unassignedClusters.reduce((sum, c) => sum + (c.duplicate_copy_count || 0), 0);
    const totalUniqueAssets = Math.max(0, totalUnassignedAssets - totalDupFlagged);
    if (unassignedSummaryBadge) {
      unassignedSummaryBadge.style.display = 'inline-flex';
      unassignedSummaryBadge.textContent = `${totalUniqueAssets} unique · ${totalUnassignedAssets} unassigned · ${totalUnassignedClusters} folders`;
    }
    if (unassignedSection) {
      unassignedSection.style.display = 'block';
    }
    if (unassignedTitleEl) {
      unassignedTitleEl.textContent = `⚠️ Unassigned High-Rank Assets Above Threshold > ${(th.historical_min || 0.5315).toFixed(4)} (${totalUniqueAssets} Unique / ${totalUnassignedAssets} Total Grouped into ${totalUnassignedClusters} Proposed Moment Folder(s))`;
    }

    renderGroupingRulesPanel();
    renderUnassignedClustersList();
  } else {
    if (unassignedSummaryBadge) unassignedSummaryBadge.style.display = 'none';
    if (unassignedSection) unassignedSection.style.display = 'none';
    renderUnassignedClustersStatsBar([], []);
    updateThresholdDriverDisplay([], []);
  }

  // Step 2: Top Actionable Recommendations Table
  const recBadge = document.getElementById('mode-m-rec-badge');
  const recStatusSummary = document.getElementById('mode-m-rec-status-summary');
  const recTbody = document.getElementById('mode-m-recs-tbody');
  if (recBadge) recBadge.textContent = `${recs.length} actionable`;

  if (recStatusSummary) {
    if (!recs.length) {
      recStatusSummary.innerHTML = '';
    } else {
      const m400Cnt = recs.filter(r => r.display_stage === 'M400').length;
      const m450Cnt = recs.filter(r => r.display_stage === 'M450').length;
      const tbcReviewCnt = recs.filter(r => r.to_be_curated_exists).length;
      const cleanCnt = recs.length - tbcReviewCnt;
      const pills: string[] = [];
      if (cleanCnt > 0) {
        pills.push(`<span class="badge badge-xs badge-green font-mono" title="Fully curated with no pending ToBeCurated review">🚀 ${cleanCnt} clean</span>`);
      }
      if (tbcReviewCnt > 0) {
        pills.push(`<span class="badge badge-xs badge-amber font-mono" title="Also has uncurated assets in ToBeCurated needing review">⚠️ ${tbcReviewCnt} TBC</span>`);
      }
      if (m400Cnt > 0 || m450Cnt > 0) {
        pills.push(`<span class="badge badge-xs badge-blue font-mono">M400: ${m400Cnt} · M450: ${m450Cnt}</span>`);
      }
      recStatusSummary.innerHTML = pills.join('');
    }
  }

  if (recTbody) {
    if (!recs.length) {
      recTbody.innerHTML =
        '<tr><td colspan="10" class="text-center text-muted">No actionable publishing recommendations currently ready.</td></tr>';
    } else {
      recTbody.innerHTML = recs
        .map(r => {
          const isRepub = r.action.startsWith('Republish');
          const actionBtnClass = isRepub ? 'btn-purple' : 'btn-green';
          const actionBtn = `<button type="button" class="btn btn-xs ${actionBtnClass} btn-open-publish-moment" data-moment-name="${escapeHtml(r.moment_name)}" title="Open Publish / Republish workflow for '${escapeHtml(r.moment_name)}'">${escapeHtml(r.action)}</button>`;
          const tagBadgeHtml = deps.renderMomentTaggedBadge(r.is_tagged, r.paradigm_confirmed, r.tag_summary);
          const stage = r.display_stage || 'M400';
          const tbcStr = r.to_be_curated_exists && (r.to_be_curated_count || 0) > 0
            ? `⚠️ ${r.to_be_curated_count}`
            : r.to_be_curated_str || '❌ No';
          const curStr = r.curated_str || '✅ Yes';
          const canPubStr = r.can_publish_str || '✅ Yes';
          return `
          <tr data-moment-name="${escapeHtml(r.moment_name)}">
            <td><strong class="text-primary">${escapeHtml(r.moment_name)}</strong>${tagBadgeHtml}</td>
            <td><span class="badge badge-xs ${cliStageBadgeClass(stage)} font-mono">${escapeHtml(stage)}</span></td>
            <td style="text-align: right;" class="font-mono text-amber">${r.avg_score.toFixed(4)}</td>
            <td style="text-align: right;" class="font-mono">${r.files}</td>
            <td style="text-align: right;" class="font-mono">${r.published}</td>
            <td class="font-mono" style="white-space: nowrap;" title="ToBeCurated status: ${escapeHtml(r.to_be_curated_str || '❌ No')}">${escapeHtml(tbcStr)}</td>
            <td class="font-mono" style="white-space: nowrap;" title="Curated LaCie/Photos folder status">${escapeHtml(curStr)}</td>
            <td class="font-mono" style="white-space: nowrap;" title="Publish readiness / cooldown">${escapeHtml(canPubStr)}</td>
            <td>${actionBtn}</td>
            <td class="font-mono text-muted" style="font-size: 0.69rem; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(r.details)}">
              ${escapeHtml(r.details)}
            </td>
          </tr>
        `;
        })
        .join('');
      recTbody.querySelectorAll<HTMLButtonElement>('.btn-open-publish-moment').forEach(btn => {
        btn.addEventListener('click', () => {
          const momentName = btn.dataset.momentName || '';
          if (momentName) void openPublishMomentModal(momentName);
        });
      });
    }
  }
  renderModeMCliStep2Sim(modeM.cli_step2_sim);

  // Step 3: Disjoint Moments Table
  const disjBadge = document.getElementById('mode-m-disjoint-badge');
  const disjTbody = document.getElementById('mode-m-disjoint-tbody');
  if (disjBadge) disjBadge.textContent = `${disjoint.length} disjoint`;

  if (disjTbody) {
    if (!disjoint.length) {
      disjTbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted">No disjoint moments (&lt;2 assets) detected.</td></tr>';
    } else {
      disjTbody.innerHTML = disjoint
        .map(d => {
          const assetIds = d.asset_ids || [];
          const firstAssetId = assetIds[0] || '';
          const thumbHtml = firstAssetId
            ? `<button type="button" class="disjoint-row-thumb-btn btn-preview-disjoint-asset" data-asset-id="${escapeHtml(firstAssetId)}" data-moment-name="${escapeHtml(d.moment_name)}" title="Preview assets in ${escapeHtml(d.moment_name)}">
                <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(firstAssetId)}" alt="${escapeHtml(d.moment_name)}" loading="lazy" />
              </button>`
            : '';
          const sugTarget = d.suggested_target || '';
          const taggedBadgeHtml = deps.renderMomentTaggedBadge(
            d.is_tagged,
            d.paradigm_confirmed,
            d.tag_summary,
            'awaiting merge'
          );
          return `
            <tr data-moment-name="${escapeHtml(d.moment_name)}"${d.is_tagged ? ' style="opacity: 0.84;"' : ''}>
              <td>
                <div class="disjoint-row-title">
                  ${thumbHtml}
                  <strong class="text-primary">${escapeHtml(d.moment_name)}</strong>
                  ${taggedBadgeHtml}
                </div>
              </td>
              <td style="text-align: right;" class="font-mono">${d.avg_score.toFixed(4)}</td>
              <td style="text-align: right;" class="font-mono">${d.files}</td>
              <td style="font-size: 0.72rem; color: var(--accent-amber);">${escapeHtml(d.details)}</td>
              <td>
                <button
                  type="button"
                  class="btn btn-xs btn-amber btn-open-resolve-disjoint"
                  data-moment-name="${escapeHtml(d.moment_name)}"
                  data-suggested-target="${escapeHtml(sugTarget)}"
                  title="Inspect &amp; merge, skip publishing, or ignore '${escapeHtml(d.moment_name)}'"
                >🔀 Resolve</button>
              </td>
            </tr>
          `;
        })
        .join('');

      disjTbody.querySelectorAll<HTMLButtonElement>('.btn-open-resolve-disjoint').forEach(btn => {
        btn.addEventListener('click', () => {
          const momentName = btn.dataset.momentName || '';
          const suggestedTarget = btn.dataset.suggestedTarget || '';
          if (momentName) void openResolveDisjointModal(momentName, suggestedTarget);
        });
      });

      disjTbody.querySelectorAll<HTMLButtonElement>('.btn-preview-disjoint-asset').forEach(btn => {
        btn.addEventListener('click', () => {
          const aid = btn.dataset.assetId || '';
          const momentName = btn.dataset.momentName || '';
          const match = disjoint.find(item => item.moment_name === momentName);
          const ids = match?.asset_ids?.length ? match.asset_ids : aid ? [aid] : [];
          if (aid) {
            openCleanupPreviewModal(aid, {
              assetIds: ids,
              groupLabel: momentName,
              hideMarkRemoved: true
            });
          }
        });
      });
    }
  }
}

export async function fetchMemoriesFolders(): Promise<void> {
  const countBadge = document.getElementById('mode-m-folders-count-badge');
  const syncBadge = document.getElementById('mode-m-folders-sync-badge');
  const tbody = document.getElementById('mode-m-folders-tbody');

  try {
    const params = new URLSearchParams({
      scope: memoriesFoldersScope,
      q: memoriesFoldersQuery,
      sort: memoriesFoldersSort,
      limit: '300'
    });
    const res = await fetch(`/api/media/memories/folders?${params.toString()}`);
    const data: MemoriesFoldersResponse = await res.json();
    deps.setFoldersLoaded(true);
    memoriesFoldersData = data;

    if (!data.connected) {
      if (tbody) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-red">${escapeHtml(data.error || 'Database unavailable')}</td></tr>`;
      }
      return;
    }

    const sc = data.scope_counts || {};
    const scopeLabels: Record<string, string> = {
      moments: `Moments (${sc.moments ?? 0})`,
      curated: `Curated (${sc.curated ?? 0})`,
      published: `Published (${sc.published ?? 0})`,
      to_be_curated: `ToBeCurated (${sc.to_be_curated ?? 0})`,
      folders: `Top Folders (${sc.folders ?? 0})`,
      all: `All (${sc.all ?? 0})`
    };
    document.querySelectorAll<HTMLElement>('.memories-scope-btn').forEach(btn => {
      const k = btn.dataset.foldersScope || '';
      if (scopeLabels[k]) btn.textContent = scopeLabels[k];
    });

    if (countBadge) {
      countBadge.textContent = `${data.total ?? data.items.length} folder${(data.total ?? data.items.length) === 1 ? '' : 's'}`;
    }
    if (syncBadge) {
      const ts = data.synced_at_utc ? data.synced_at_utc.replace('T', ' ').slice(0, 16) : 'local';
      syncBadge.textContent = `DB Copy · ${ts}`;
    }

    renderMemoriesFolders(data.items || []);
  } catch (err: any) {
    console.error('Error querying Memories/Moments folders:', err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center text-red">Error querying folders: ${escapeHtml(err?.message || 'Unknown')}</td></tr>`;
    }
  }
}

export function renderMemoriesFolders(items: MemoriesFolderItem[]): void {
  const tbody = document.getElementById('mode-m-folders-tbody');
  if (!tbody) return;

  if (!items.length) {
    tbody.innerHTML =
      '<tr><td colspan="5" class="text-center text-muted">No matching folders/albums found in <code>media_organizer.db</code>.</td></tr>';
    return;
  }

  tbody.innerHTML = items
    .map(item => {
      const icon = item.is_folder ? '📁' : '📚';
      let stageHtml = '<span class="text-muted font-mono" style="font-size: 0.68rem;">—</span>';
      if (item.memory_stage) {
        const stLower = item.memory_stage.toLowerCase();
        const cls =
          stLower === 'deleted'
            ? 'badge-red'
            : item.memory_stage === 'M500'
              ? 'badge-green'
              : item.memory_stage === 'M450'
                ? 'badge-purple'
                : 'badge-blue';
        const pubNote = item.published_count > 0 ? ` · ${item.published_count} pub` : '';
        stageHtml = `<span class="badge badge-xs ${cls} font-mono">${escapeHtml(item.memory_stage)}${escapeHtml(pubNote)}</span>`;
      } else if (item.is_folder) {
        stageHtml = `<span class="badge badge-xs badge-outline font-mono">Folder</span>`;
      }

      const targetParent = item.is_folder
        ? item.album_name
        : item.parent_folder_name || 'Moments';
      const prefillName = item.is_folder ? '' : item.album_name;

      const taggedBadgeHtml = !item.is_folder
        ? deps.renderMomentTaggedBadge(item.is_tagged, item.paradigm_confirmed, item.tag_summary)
        : '';

      return `
        <tr>
          <td>
            <div style="font-weight: 600; color: var(--text-primary); font-size: 0.76rem; display: flex; align-items: center; flex-wrap: wrap; gap: 0.2rem;">
              <span>${icon} ${escapeHtml(item.album_name)}</span>${taggedBadgeHtml}
            </div>
            <div class="memories-folder-path">${escapeHtml(item.full_path)}</div>
          </td>
          <td class="font-mono" style="font-size: 0.7rem; color: var(--text-secondary);">
            ${escapeHtml(item.parent_folder_name || 'Root')}
          </td>
          <td style="text-align: right;" class="font-mono">
            <strong>${item.asset_count}</strong>
            ${!item.is_folder && item.asset_count > 0
          ? `<div class="text-muted" style="font-size: 0.63rem;" title="Expected curated count = round(ln(${item.asset_count})) = ${deps.computeExpectedCuratedStats(item.asset_count).lnRaw.toFixed(2)}">🎯 exp ${deps.computeExpectedCuratedStats(item.asset_count).expected}</div>`
          : ''
        }
          </td>
          <td>${stageHtml}</td>
          <td style="text-align: right;">
            <div style="display: inline-flex; align-items: center; gap: 0.35rem;">
              <button
                type="button"
                class="btn btn-xs btn-outline btn-retag-memories-folder"
                data-moment-name="${escapeHtml(item.album_name)}"
                title="Inspect, tag, or retag '${escapeHtml(item.album_name)}' in DB"
              >🏷️ Tag</button>
              <button
                type="button"
                class="btn btn-xs btn-outline btn-use-memories-folder"
                data-folder-name="${escapeHtml(prefillName)}"
                data-parent-folder="${escapeHtml(targetParent)}"
                title="Open AppleScript Create/Update Moment with this folder/album pre-selected"
              >
                ${item.is_folder ? '+ New Inside' : '✨ Select'}
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll<HTMLElement>('.btn-retag-memories-folder').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.dataset.momentName || '';
      if (mName) void openResolveDisjointModal(mName, '', { isHistoricalMoment: true });
    });
  });

  tbody.querySelectorAll<HTMLElement>('.btn-use-memories-folder').forEach(btn => {
    btn.addEventListener('click', () => {
      openCreateMomentModal({
        prefillName: btn.dataset.folderName || '',
        parentFolder: btn.dataset.parentFolder || 'Moments'
      });
    });
  });
}
