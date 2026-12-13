// ==========================================================================
// Planner Mode [B]: Batch Management Overview Renderer
// ==========================================================================

import type { BatchDeviceSummary, PlannerBatchCandidate, PlannerModeB } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';
import type { PlannerPathCard } from './planner.ts';

export interface PlannerModeBDeps {
  renderPlannerPathsSummary: (containerId: string, paths: PlannerPathCard[]) => void;
}

let deps!: PlannerModeBDeps;

export function setupPlannerModeB(initDeps: PlannerModeBDeps): void {
  deps = initDeps;
}

export function renderModeBOverview(modeB: Partial<PlannerModeB>): void {
  const sb = modeB.status_breakdown || {};
  const qList = modeB.active_queue || [];
  const c400 = modeB.manual_400_candidates || [];
  const c500 = modeB.pipeline_500_candidates || [];
  const c000 = modeB.pipeline_000_candidates || [];
  const primary = modeB.primary_suggestion || null;

  const qPill = document.getElementById('mode-b-queue-pill');
  const compPill = document.getElementById('mode-b-completed-pill');
  if (qPill) {
    qPill.textContent =
      qList.length > 0 ? `${qList.length} Queued (${qList.map(q => q.month).join(', ')})` : '0 Queued';
  }
  const cnt650 = sb['650']?.count || 0;
  const assets650 = sb['650']?.assets || 0;
  if (compPill) {
    compPill.textContent = `${cnt650} Finalized (${assets650.toLocaleString()} assets)`;
  }

  const cnt000 = sb['000']?.count || 0;
  const assets000 = sb['000']?.assets || 0;
  const cnt400 = sb['400']?.count || 0;
  const assets400 = sb['400']?.assets || 0;
  const cnt500 = (sb['500']?.count || 0) + (sb['550']?.count || 0);
  const assets500 = (sb['500']?.assets || 0) + (sb['550']?.assets || 0);

  const el000 = document.getElementById('mode-b-cnt-000');
  const el400 = document.getElementById('mode-b-cnt-400');
  const el500 = document.getElementById('mode-b-cnt-500');
  const el650 = document.getElementById('mode-b-cnt-650');

  if (el000) el000.textContent = `${cnt000} batches (${assets000.toLocaleString()})`;
  if (el400) el400.textContent = `${cnt400} batches (${assets400.toLocaleString()})`;
  if (el500) el500.textContent = `${cnt500} batches (${assets500.toLocaleString()})`;
  if (el650) el650.textContent = `${cnt650} batches (${assets650.toLocaleString()})`;

  const headlineEl = document.getElementById('mode-b-primary-headline');
  const detailEl = document.getElementById('mode-b-primary-detail');
  const secEl = document.getElementById('mode-b-primary-secondary');

  const total000Batches = modeB.total_000_batches || cnt000;
  const unlockInfo = modeB.month_ingestion_unlock || null;
  const isIntakeUnlocked = Boolean(unlockInfo?.unlocked && unlockInfo.pending_months?.length);
  const pendingIntakeMonths = unlockInfo?.pending_months || [];
  if (headlineEl) {
    const unlockPrefix = isIntakeUnlocked
      ? `${pendingIntakeMonths.length} unlocked for 050 Intake (${pendingIntakeMonths.join(', ')}) · `
      : '';
    headlineEl.textContent = `Summary: ${unlockPrefix}${c400.length} at 400 (Path 2 Confirm) · ${c500.length} in 500/550 (Path 3 Schedule) · ${total000Batches} unprocessed in 000 (Path 1 Upload)`;
  }
  if (primary) {
    if (detailEl) detailEl.textContent = `👉 Recommended Next Step: ${primary.headline} — ${primary.detail}`;
    if (secEl) secEl.textContent = primary.secondary || '';
  } else {
    if (detailEl) detailEl.textContent = 'No pending manual or pipeline transitions detected across Paths 1–3.';
    if (secEl) secEl.textContent = '';
  }

  const c400MonthsPreview = c400.slice(0, 3).map(x => x.month).join(', ') + (c400.length > 3 ? '…' : '');
  const c500MonthsPreview = c500.slice(0, 3).map(x => x.month).join(', ') + (c500.length > 3 ? '…' : '');
  const modeBPathCards: PlannerPathCard[] = [];
  if (isIntakeUnlocked && unlockInfo) {
    const devPreview = unlockInfo.active_devices?.length
      ? ` Active sources: ${unlockInfo.active_devices.join(', ')}.`
      : '';
    modeBPathCards.push({
      num: '0',
      numTone: 'green',
      title: 'Ingest Completed Month (050 Intake)',
      badgeText: `🔓 ${unlockInfo.target_month} Unlocked`,
      badgeClass: 'badge-green',
      description: `Completed month ${pendingIntakeMonths.join(', ')} has not been ingested yet.${devPreview}`,
      footerMeta: 'New month unlocked for ingestion',
      targetId: 'mode-b-step-0',
      linkLabel: `Go to 0️⃣ Ingest ${unlockInfo.target_month} ↓`,
      active: true
    });
  }
  modeBPathCards.push(
    {
      num: '1',
      numTone: 'blue',
      title: 'Ingest & Google Upload (000 ➜ 399)',
      badgeText: `${total000Batches} batch${total000Batches === 1 ? '' : 'es'}`,
      badgeClass: total000Batches > 0 ? 'badge-blue' : 'badge-outline',
      description: `Schedule an unprocessed batch${c000[0] ? ` (top: ${c000[0].month}, ${c000[0].total_assets.toLocaleString()} assets)` : ''} to verify DB, export originals, dedupe, and upload to Google Photos.`,
      footerMeta: qList.length > 0 ? `${qList.length} currently queued` : total000Batches > 0 ? 'Ready to queue' : 'All uploaded',
      targetId: 'mode-b-step-1',
      linkLabel: 'Go to 1️⃣ Ingest & Upload ↓',
      active: total000Batches > 0
    },
    {
      num: '2',
      numTone: 'amber',
      title: 'Confirm Google AI–Rated Batches (400 ➜ 500)',
      badgeText: `${c400.length} at 400`,
      badgeClass: c400.length > 0 ? 'badge-amber' : 'badge-outline',
      description: `Confirm batches rated by Google AI${c400MonthsPreview ? ` (${c400MonthsPreview})` : ''} after confirming Best-of lists are generated and Favorites are manually added (Confirm 500).`,
      footerMeta: c400.length > 0 ? 'Awaiting confirmation / bypass' : 'None in 400',
      targetId: 'mode-b-step-2',
      linkLabel: 'Go to 2️⃣ Confirm 400➜500 ↓',
      active: c400.length > 0
    },
    {
      num: '3',
      numTone: 'purple',
      title: 'Schedule Favorites Pull & Ranking (500 ➜ 650)',
      badgeText: `${c500.length} in 500/550`,
      badgeClass: c500.length > 0 ? 'badge-purple' : 'badge-outline',
      description: `Schedule any batch currently in status 500/550${c500MonthsPreview ? ` (${c500MonthsPreview})` : ''} to pull Favorites (550), run AI ranking (600), and finalize cleanup (650).`,
      footerMeta: c500.length > 0 ? `${c500.filter(x => x.in_queue).length} scheduled` : '0 batches in 500/550',
      targetId: 'mode-b-step-3',
      linkLabel: 'Go to 3️⃣ Schedule 500➜650 ↓',
      active: c500.length > 0
    }
  );
  deps.renderPlannerPathsSummary('mode-b-paths-summary', modeBPathCards);

  // 0. Step 0: Month Ingestion Unlocked (only visible when a completed calendar month has un-ingested assets)
  const step0Block = document.getElementById('mode-b-step-0');
  const b050Badge = document.getElementById('mode-b-050-badge');
  const b050Tbody = document.getElementById('mode-b-050-tbody');
  if (step0Block) {
    step0Block.style.display = isIntakeUnlocked ? 'block' : 'none';
  }
  if (isIntakeUnlocked && unlockInfo) {
    if (b050Badge) {
      b050Badge.textContent = `${pendingIntakeMonths.length} unlocked`;
    }
    if (b050Tbody) {
      const devicesLabel = unlockInfo.active_devices?.length
        ? unlockInfo.active_devices.join(', ')
        : 'All configured active sources';
      b050Tbody.innerHTML = pendingIntakeMonths
        .map(m => `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(m)}</strong></td>
            <td><span class="badge badge-xs badge-green font-mono">🔓 Unlocked</span></td>
            <td style="font-size: 0.72rem;">${escapeHtml(devicesLabel)}</td>
            <td style="font-size: 0.72rem;">Completed calendar month has not been ingested yet — run 050 Managed Intake to import assets.</td>
            <td style="text-align: right; white-space: nowrap;">
              <button type="button" class="btn btn-xs btn-green" onclick="window.openManagedIntakeModal('${escapeHtml(m)}')" title="Open Managed Intake (050) pre-filled for ${escapeHtml(m)}">
                📥 Ingest ${escapeHtml(m)} (050)
              </button>
            </td>
          </tr>
        `)
        .join('');
    }
  }

  const renderAppleMonthSelectionCell = (
    item: PlannerBatchCandidate,
    sourceStep: 'step2' | 'step3'
  ): string => {
    const ms = item.month_selection;
    if (!ms) {
      return `<button type="button" class="badge badge-xs badge-outline font-mono" style="cursor: pointer;" onclick="window.openMonthSelectionDialog('${escapeHtml(
        item.month
      )}', { sourceStep: '${sourceStep}' })" title="Inspect Apple Photos Month Selection folder">Check</button>`;
    }
    const albLabel = ms.matched_album_name || ms.expected_album;
    const cls = ms.ready ? 'badge-green' : ms.exists ? 'badge-amber' : sourceStep === 'step3' ? 'badge-red' : 'badge-amber';
    const label = ms.ready
      ? `✓ ${albLabel} (${ms.asset_count})`
      : ms.exists
        ? `⚠️ ${albLabel} Folder is empty`
        : `⚠️ Missing (${ms.expected_album})`;
    const title = ms.ready
      ? `Click for details: Apple Photos Month Selection / ${albLabel} (${ms.asset_count} assets)`
      : ms.exists
        ? `Click for details: ${albLabel} Folder exists under Apple Photos Month Selection with 0 assets`
        : `Click for details: Missing folder '${ms.expected_album}' under Apple Photos Month Selection`;
    const mainBtn = `<button type="button" class="badge badge-xs ${cls} font-mono" style="cursor: pointer;" onclick="window.openMonthSelectionDialog('${escapeHtml(
      item.month
    )}', { sourceStep: '${sourceStep}' })" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
    if (!ms.exists) {
      const createBtn = `<button type="button" class="btn btn-xs btn-outline" onclick="window.createEmptyMonthSelectionFolder('${escapeHtml(
        item.month
      )}', '${escapeHtml(
        ms.expected_album
      )}')" title="Create empty folder '${escapeHtml(
        ms.expected_album
      )}' in Apple Photos under Media Organizer on LaCie / Apple Photos Month Selection">📁 Create Folder</button>`;
      return `<div style="display: inline-flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">${mainBtn}${createBtn}</div>`;
    }
    return mainBtn;
  };

  // 1. Manual 400 -> 500 Table
  const b400Badge = document.getElementById('mode-b-400-badge');
  const b400Tbody = document.getElementById('mode-b-400-tbody');
  if (b400Badge) b400Badge.textContent = `${c400.length} batch${c400.length === 1 ? '' : 'es'}`;

  if (b400Tbody) {
    if (!c400.length) {
      b400Tbody.innerHTML =
        '<tr><td colspan="7" class="text-center text-muted">No batches currently awaiting manual Google Photos curation (400).</td></tr>';
    } else {
      b400Tbody.innerHTML = c400
        .map(item => {
          const favBadge =
            (item.fav_assets || 0) > 0
              ? `<span class="badge badge-xs badge-green font-mono">⭐ ${item.fav_assets}</span>`
              : `<span class="text-muted font-mono">0</span>`;
          const msCell = renderAppleMonthSelectionCell(item, 'step2');
          const elapsedStr =
            item.elapsed_days !== null && item.elapsed_days !== undefined ? ` (${item.elapsed_days}d ago)` : '';
          return `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(item.month)}</strong></td>
            <td><span class="badge badge-xs badge-amber font-mono">400</span></td>
            <td style="text-align: right;" class="font-mono">${item.total_assets.toLocaleString()}</td>
            <td style="text-align: right;">${favBadge}</td>
            <td>${msCell}</td>
            <td style="font-size: 0.72rem;">${escapeHtml(item.next_step)}${escapeHtml(elapsedStr)}</td>
            <td style="text-align: right; white-space: nowrap;">
              <button class="btn btn-xs btn-green" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'confirm_500')" title="Confirm Google Photos curation complete (400 ➜ 500)">
                ✓ Confirm 500
              </button>
              <button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'bypass_500')" title="Bypass manual starring & proceed with AI aesthetic ranking (400 ➜ 500)">
                ⚡ Bypass
              </button>
            </td>
          </tr>
        `;
        })
        .join('');
    }
  }

  // 2. Pipeline 500 -> 550 -> 600 -> 650 Table
  const b500Badge = document.getElementById('mode-b-500-badge');
  const b500Tbody = document.getElementById('mode-b-500-tbody');
  const btnReturnAll400 = document.getElementById('btn-mode-b-return-all-400') as HTMLButtonElement | null;
  if (b500Badge) b500Badge.textContent = `${c500.length} batch${c500.length === 1 ? '' : 'es'}`;
  if (btnReturnAll400) {
    if (c500.length > 0) {
      btnReturnAll400.style.display = 'inline-flex';
      btnReturnAll400.dataset.months = c500.map(item => item.month).join(',');
      btnReturnAll400.textContent = c500.length > 1 ? `↩ Return All to 400 (${c500.length})` : '↩ Return to 400';
    } else {
      btnReturnAll400.style.display = 'none';
      btnReturnAll400.dataset.months = '';
    }
  }

  if (b500Tbody) {
    if (!c500.length) {
      b500Tbody.innerHTML =
        '<tr><td colspan="7" class="text-center text-muted">No batches at stage 500 waiting for favorites pull & ranking.</td></tr>';
    } else {
      b500Tbody.innerHTML = c500
        .map(item => {
          const favBadge =
            (item.fav_assets || 0) > 0
              ? `<span class="badge badge-xs badge-green font-mono">⭐ ${item.fav_assets}</span>`
              : item.is_bypassed
                ? `<span class="badge badge-xs badge-outline">Bypassed</span>`
                : `<span class="text-muted font-mono">0</span>`;
          const msBadge = renderAppleMonthSelectionCell(item, 'step3');
          const actionBtn = item.in_queue
            ? `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'remove_queue')" title="Remove from planned_execution queue">✓ Queued (Dequeue)</button>`
            : `<button class="btn btn-xs btn-purple" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'queue')" title="Add ${escapeHtml(item.month)} to planned_execution queue">➕ Queue (500➜650)</button>`;
          const demoteBtn = `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'demote_400')" style="border-color: rgba(245, 158, 11, 0.4); color: #fbbf24; margin-left: 0.35rem;" title="Curating incomplete at Google: dequeue if needed and move ${escapeHtml(item.month)} back to Step 2 (status 400)">↩ Back to 400</button>`;

          return `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(item.month)}</strong></td>
            <td><span class="badge badge-xs badge-purple font-mono">${escapeHtml(item.status_code)}</span></td>
            <td style="text-align: right;" class="font-mono">${item.total_assets.toLocaleString()}</td>
            <td style="text-align: right;">${favBadge}</td>
            <td>${msBadge}</td>
            <td class="font-mono" style="font-size: 0.7rem; color: var(--text-secondary);">500 ➜ 550 (Pull Favs) ➜ 600 (Rank) ➜ 650</td>
            <td style="text-align: right; white-space: nowrap;">${actionBtn}${demoteBtn}</td>
          </tr>
        `;
        })
        .join('');
    }
  }

  // 3. Pipeline 000 -> 100 -> 200 -> 210 -> 399 Table
  const b000Badge = document.getElementById('mode-b-000-badge');
  const b000Tbody = document.getElementById('mode-b-000-tbody');
  if (b000Badge) {
    b000Badge.textContent = `Top ${c000.length} of ${modeB.total_000_batches || 0} batches`;
  }

  if (b000Tbody) {
    if (!c000.length) {
      b000Tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted">No unprocessed 000 batches remaining.</td></tr>';
    } else {
      b000Tbody.innerHTML = c000
        .map(item => {
          const actionBtn = item.in_queue
            ? `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'remove_queue')">✓ Queued (Remove)</button>`
            : `<button class="btn btn-xs btn-outline" onclick="window.runPlannerBatchAction('${escapeHtml(item.month)}', 'queue')" title="Queue ${escapeHtml(item.month)} for Verify, Export & Google Upload">➕ Queue (000➜399)</button>`;

          const deviceCellHtml = formatDeviceSummaryCell(item.device_summary);

          return `
          <tr>
            <td><strong class="font-mono text-primary">${escapeHtml(item.month)}</strong></td>
            <td><span class="badge badge-xs badge-outline font-mono">${escapeHtml(item.status_code)}</span></td>
            <td style="text-align: right;" class="font-mono">${item.total_assets.toLocaleString()}</td>
            <td class="batch-device-cell">${deviceCellHtml}</td>
            <td class="font-mono" style="font-size: 0.7rem; color: var(--text-muted);">000 ➜ 100 ➜ 200 ➜ 210 ➜ 399 (Upload)</td>
            <td style="text-align: right; white-space: nowrap;">${actionBtn}</td>
          </tr>
        `;
        })
        .join('');
    }
  }
}

export function formatDeviceSummaryCell(ds: BatchDeviceSummary | null | undefined): string {
  if (!ds) {
    return '<span class="text-muted font-mono" style="font-size: 0.72rem;">—</span>';
  }

  let badgeClass = 'badge-green';
  if (ds.active_family_count === 0) {
    badgeClass = 'badge-outline';
  } else if (ds.matched_family_count === ds.active_family_count) {
    badgeClass = 'badge-green';
  } else if (ds.coverage_percent >= 50) {
    badgeClass = 'badge-blue';
  } else if (ds.matched_family_count > 0) {
    badgeClass = 'badge-amber';
  } else {
    badgeClass = 'badge-red';
  }

  const coverageBadge = ds.active_family_count > 0
    ? `<span class="badge badge-xs ${badgeClass} font-mono">${ds.matched_family_count}/${ds.active_family_count} Active Family (${ds.coverage_percent.toFixed(0)}%)</span>`
    : `<span class="badge badge-xs badge-outline font-mono">No registered family devices</span>`;

  const matchedPills = ds.matched_family_devices.map(d => `
    <span class="batch-dev-chip chip-matched" title="${escapeHtml(d.camera_model)} • Owner: ${escapeHtml(d.owner_name)} • ${d.count.toLocaleString()} assets">
      <span>${escapeHtml(d.camera_model)}</span>
      <span class="batch-dev-owner">(${escapeHtml(d.owner_name)})</span>
      <span class="batch-dev-count">${d.count.toLocaleString()}</span>
    </span>
  `).join('');

  let missingPill = '';
  if (ds.missing_family_devices && ds.missing_family_devices.length > 0) {
    const missingTitle = ds.missing_family_devices.map(d => `${d.camera_model} (${d.owner_name})`).join(', ');
    const missingShort = ds.missing_family_devices.map(d => `${d.camera_model.replace(/\s*\([^)]*\)/g, '')} (${d.owner_name})`).join(', ');
    missingPill = `
      <span class="batch-dev-chip chip-missing" title="Active family devices with 0 assets in this batch: ${escapeHtml(missingTitle)}">
        ⚠️ Missing (${ds.missing_family_devices.length}): ${escapeHtml(missingShort)}
      </span>
    `;
  }

  let otherPill = '';
  if (ds.other_devices && ds.other_devices.length > 0) {
    const otherDetails = ds.other_devices.map(d => `${d.camera_model}${d.owner_name ? ` (${d.owner_name})` : ''}: ${d.count}`).join(', ');
    otherPill = `
      <span class="batch-dev-chip chip-other" title="${escapeHtml(otherDetails)}">
        +${ds.other_assets_count.toLocaleString()} other (${ds.other_devices.length} dev)
      </span>
    `;
  }

  return `
    <div class="batch-device-header">${coverageBadge}</div>
    <div class="batch-device-list">
      ${matchedPills}
      ${missingPill}
      ${otherPill}
    </div>
  `;
}
