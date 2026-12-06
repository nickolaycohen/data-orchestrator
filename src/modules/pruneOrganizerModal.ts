import type {
  PruneUnalbumedAssetItem,
  PruneUnalbumedExecuteResponse,
  PruneUnalbumedPreviewResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml, formatBytes, formatDuration } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

let pruneUnalbumedAssets: PruneUnalbumedAssetItem[] = [];
const pruneUnalbumedSelectedUuids = new Set<string>();
let pruneUnalbumedSearchQuery = '';
let pruneMinAgeDays = 14;
let pruneKeepAiProtected = true;
let isExecutingPruneUnalbumed = false;
let onRefreshGroupingsCb: (() => void) | null = null;

function applyEligibleSelectionByMinAge(): void {
  pruneUnalbumedSelectedUuids.clear();
  pruneUnalbumedAssets.forEach(a => {
    const ageDays = a.days_in_organizer ?? 0;
    const aiProtected = pruneKeepAiProtected && (Boolean(a.is_people_recognized) || Boolean(a.is_featured_in_organizer));
    if (a.backed_in_all_media && ageDays >= pruneMinAgeDays && !aiProtected) {
      pruneUnalbumedSelectedUuids.add(a.organizer_uuid);
    }
  });
}

export function setupPruneOrganizerModal(onRefreshGroupings?: () => void): void {
  onRefreshGroupingsCb = onRefreshGroupings || null;

  document.getElementById('btn-open-prune-unalbumed-modal')?.addEventListener('click', () => {
    void openPruneUnalbumedModal();
  });
  document.querySelectorAll('.btn-close-prune-unalbumed-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('modal-prune-unalbumed')?.classList.remove('open');
    });
  });
  document.getElementById('btn-prune-select-all-backed')?.addEventListener('click', () => {
    applyEligibleSelectionByMinAge();
    renderPruneUnalbumedList();
  });
  document.getElementById('btn-prune-select-none')?.addEventListener('click', () => {
    pruneUnalbumedSelectedUuids.clear();
    renderPruneUnalbumedList();
  });
  document.getElementById('prune-min-age-select')?.addEventListener('change', e => {
    pruneMinAgeDays = Number((e.target as HTMLSelectElement)?.value ?? '14');
    applyEligibleSelectionByMinAge();
    renderPruneUnalbumedList();
  });
  document.getElementById('prune-keep-ai-cb')?.addEventListener('change', e => {
    pruneKeepAiProtected = Boolean((e.target as HTMLInputElement)?.checked);
    applyEligibleSelectionByMinAge();
    renderPruneUnalbumedList();
  });
  document.getElementById('prune-unalbumed-search')?.addEventListener('input', e => {
    pruneUnalbumedSearchQuery = ((e.target as HTMLInputElement)?.value || '').trim().toLowerCase();
    renderPruneUnalbumedList();
  });
  document.getElementById('btn-execute-prune-unalbumed')?.addEventListener('click', () => {
    void executePruneUnalbumedAssets();
  });
}

function updatePruneUnalbumedSelectionSummary(): void {
  const pill = document.getElementById('prune-unalbumed-selected-pill');
  const execBtn = document.getElementById('btn-execute-prune-unalbumed') as HTMLButtonElement | null;
  let selBytes = 0;
  let selCount = 0;
  pruneUnalbumedAssets.forEach(a => {
    if (pruneUnalbumedSelectedUuids.has(a.organizer_uuid)) {
      selCount += 1;
      selBytes += a.file_size_bytes || 0;
    }
  });
  if (pill) {
    pill.textContent = `${selCount} selected · ${formatBytes(selBytes)}`;
  }
  if (execBtn && !isExecutingPruneUnalbumed) {
    execBtn.disabled = selCount === 0;
    execBtn.textContent =
      selCount > 0
        ? `🗑️ Stage ${selCount} Asset(s) (${formatBytes(selBytes)}) in "🗑️ Prune Queue"`
        : '🗑️ Stage Selected in "🗑️ Prune Queue"';
  }
}

function renderPruneUnalbumedList(): void {
  const listEl = document.getElementById('prune-unalbumed-asset-list');
  if (!listEl) return;

  const q = pruneUnalbumedSearchQuery;
  const filtered = q
    ? pruneUnalbumedAssets.filter(a => {
        const hay = `${a.original_filename} ${a.moment_name} ${a.date_created_utc} ${a.organizer_uuid}`.toLowerCase();
        return hay.includes(q);
      })
    : pruneUnalbumedAssets;

  if (!filtered.length) {
    listEl.innerHTML = pruneUnalbumedAssets.length
      ? '<div class="text-center text-muted font-mono" style="padding: 1.5rem; font-size: 0.76rem;">No unalbumed assets match your search filter.</div>'
      : '<div class="text-center text-green font-mono" style="padding: 1.5rem; font-size: 0.78rem;">✅ Zero unalbumed non-favorite assets found in Media Organizer.photoslibrary!</div>';
    updatePruneUnalbumedSelectionSummary();
    return;
  }

  const backedGroupIds = filtered.map(a => a.source_asset_id || '').filter(Boolean);
  filtered.forEach(a => {
    if (!a.source_asset_id) return;
    const sz = a.file_size_bytes || 0;
    candidateAssetMeta.set(a.source_asset_id, {
      asset_id: a.source_asset_id,
      filename: a.original_filename,
      original_filename: a.original_filename,
      camera_model: 'Media Organizer',
      primary_owner: '',
      month: (a.date_created_utc || '').slice(0, 7),
      date_created_utc: a.date_created_utc || '',
      capture_timestamp: a.date_created_utc || '',
      file_size_bytes: sz,
      bytes: sz,
      file_size_mb: sz / (1024 * 1024),
      score_normalized: a.score_normalized || 0,
      score_quartile: '',
      assigned_moment: a.moment_name || '',
      media_type: a.media_type,
      duration_sec: a.duration || 0,
      width: 0,
      height: 0,
      fps: 0,
    });
  });

  listEl.innerHTML = filtered
    .map((a, idx) => {
      const checked = pruneUnalbumedSelectedUuids.has(a.organizer_uuid);
      const thumbSrc = a.source_asset_id
        ? `/api/media/cleanup/thumbnail/${encodeURIComponent(a.source_asset_id)}`
        : `/api/media/organizer/thumbnail/${encodeURIComponent(a.organizer_uuid)}`;
      const backedBadge = a.backed_in_all_media
        ? '<span class="badge badge-xs badge-green font-mono" title="Original confirmed present in read-only All-Media.photoslibrary">📀 Backed in All-Media</span>'
        : '<span class="badge badge-xs badge-amber font-mono" title="Not mapped to an active All-Media asset — unchecked by default for safety">⚠️ Local-Only (Unmapped)</span>';
      const momentBadge = a.moment_name
        ? `<span class="badge badge-xs badge-purple font-mono">🏷️ ${escapeHtml(a.moment_name)}</span>`
        : '';
      const typeBadge =
        a.media_type === 'video'
          ? `<span class="badge badge-xs badge-purple font-mono">VIDEO${a.duration ? ` ${formatDuration(a.duration)}` : ''}</span>`
          : '<span class="badge badge-xs badge-blue font-mono">PHOTO</span>';
      const ageDays = a.days_in_organizer ?? 0;
      const isTooRecent = pruneMinAgeDays > 0 && ageDays < pruneMinAgeDays;
      const addedDateStr = a.added_to_organizer_utc ? a.added_to_organizer_utc.slice(0, 10) : '';
      const addedDateHtml = addedDateStr
        ? `<span class="font-mono text-muted" style="font-size: 0.68rem;" title="Added to Media Organizer / DB on ${escapeHtml(a.added_to_organizer_utc || '')}">🕒 Added ${escapeHtml(addedDateStr)} (${ageDays}d)</span>`
        : '';
      const recentBadge = isTooRecent
        ? `<span class="badge badge-xs badge-amber font-mono" title="Added ${escapeHtml(a.added_to_organizer_utc || '')} (${ageDays}d ago) — held back until ${pruneMinAgeDays}d so Apple Photos can index People / Featured">⏳ Recent (&lt;${pruneMinAgeDays}d)</span>`
        : '';
      const peopleBadge = a.is_people_recognized
        ? `<span class="badge badge-xs badge-cyan font-mono" title="Recognized by Apple Photos People AI &amp; harvested to media_organizer.db">👥 ${escapeHtml(a.recognized_people || 'People')}</span>`
        : '';
      const featuredBadge = a.is_featured_in_organizer
        ? '<span class="badge badge-xs badge-purple font-mono" title="Key asset in Apple Photos Memory / Featured AI">🌟 Featured AI</span>'
        : '';
      const dateStr = a.date_created_utc ? a.date_created_utc.slice(0, 10) : '';
      return `
        <div class="publish-asset-row${checked ? ' is-selected' : ' is-unselected-grey'}">
          <div class="publish-asset-left">
            <input type="checkbox" class="prune-unalbumed-cb" data-org-uuid="${escapeHtml(a.organizer_uuid)}" ${checked ? 'checked' : ''} style="cursor: pointer;" />
            <button type="button" class="disjoint-row-thumb-btn btn-preview-prune-asset" data-src-id="${escapeHtml(a.source_asset_id || '')}" title="${a.source_asset_id ? 'Open Asset Preview' : 'Local-only asset'}" style="width: 40px; height: 40px;">
              <img src="${thumbSrc}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${idx + 1} · ${escapeHtml(a.original_filename)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                ${backedBadge}
                ${recentBadge}
                ${peopleBadge}
                ${featuredBadge}
                ${typeBadge}
                ${momentBadge}
                <span class="font-mono text-amber" style="font-size: 0.69rem;">${formatBytes(a.file_size_bytes)}</span>
                ${a.score_normalized > 0 ? `<span class="font-mono text-muted" style="font-size: 0.68rem;">Score ${a.score_normalized.toFixed(4)}</span>` : ''}
                <span class="font-mono text-muted" style="font-size: 0.68rem;" title="Capture date: ${escapeHtml(a.date_created_utc || '')}">📷 Taken ${escapeHtml(dateStr)}</span>
                ${addedDateHtml}
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLInputElement>('.prune-unalbumed-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const ou = cb.dataset.orgUuid || '';
      if (!ou) return;
      if (cb.checked) pruneUnalbumedSelectedUuids.add(ou);
      else pruneUnalbumedSelectedUuids.delete(ou);
      renderPruneUnalbumedList();
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-preview-prune-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const srcId = btn.dataset.srcId || '';
      if (srcId) {
        openCleanupPreviewModal(srcId, {
          assetIds: backedGroupIds,
          groupLabel: 'Unalbumed in Media Organizer',
          hideMarkRemoved: true,
        });
      }
    });
  });

  updatePruneUnalbumedSelectionSummary();
}

export async function openPruneUnalbumedModal(): Promise<void> {
  const modal = document.getElementById('modal-prune-unalbumed');
  const badgeEl = document.getElementById('prune-unalbumed-summary-badge');
  const pillsEl = document.getElementById('prune-unalbumed-protection-pills');
  const statusEl = document.getElementById('prune-unalbumed-status');
  const listEl = document.getElementById('prune-unalbumed-asset-list');
  const searchInp = document.getElementById('prune-unalbumed-search') as HTMLInputElement | null;

  pruneUnalbumedAssets = [];
  pruneUnalbumedSelectedUuids.clear();
  pruneUnalbumedSearchQuery = '';
  if (searchInp) searchInp.value = '';
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.innerHTML = '';
  }
  if (badgeEl) badgeEl.textContent = 'Scanning...';
  if (pillsEl) pillsEl.innerHTML = '';
  if (listEl) {
    listEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem; font-size: 0.76rem;">Scanning Media Organizer.photoslibrary...</div>';
  }
  updatePruneUnalbumedSelectionSummary();
  modal?.classList.add('open');

  try {
    const res = await fetch('/api/media/organizer/prune-unalbumed/preview');
    const data: PruneUnalbumedPreviewResponse = await res.json();
    if (!res.ok || !data.ok || !data.summary) {
      if (badgeEl) badgeEl.textContent = 'Error';
      if (listEl) {
        listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.5rem;">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }

    const s = data.summary;
    pruneUnalbumedAssets = data.assets || [];
    applyEligibleSelectionByMinAge();
    const recentHeldCnt = pruneUnalbumedAssets.filter(
      a => pruneMinAgeDays > 0 && (a.days_in_organizer ?? 0) < pruneMinAgeDays
    ).length;

    if (badgeEl) {
      badgeEl.textContent = `${s.prunable_count} prunable · ${formatBytes(s.prunable_bytes)}`;
    }
    if (pillsEl) {
      pillsEl.innerHTML = `
        <span class="badge badge-xs badge-green font-mono">🛡️ ${s.in_albums_count} In Albums Protected</span>
        <span class="badge badge-xs badge-purple font-mono">❤️ ${s.favorites_protected} Favorites Protected</span>
        <span class="badge badge-xs badge-blue font-mono">👥 People Selection: ${s.people_selection_count}</span>
        <span class="badge badge-xs badge-blue font-mono">🏛️ Historical Featured Photos: ${s.historical_featured_count}</span>
        ${(s.people_recognized_count || 0) > 0 ? `<span class="badge badge-xs badge-cyan font-mono">🧠 ${s.people_recognized_count} People AI Recognized (Saved to DB)</span>` : ''}
        ${(s.featured_ai_count || 0) > 0 ? `<span class="badge badge-xs badge-purple font-mono">🌟 ${s.featured_ai_count} Featured AI</span>` : ''}
        ${recentHeldCnt > 0 ? `<span class="badge badge-xs badge-amber font-mono">⏳ ${recentHeldCnt} Recent (&lt;${pruneMinAgeDays}d) Held Back</span>` : ''}
        ${s.local_only_count > 0 ? `<span class="badge badge-xs badge-amber font-mono">⚠️ ${s.local_only_count} Local-Only (Unchecked)</span>` : ''}
      `;
    }

    renderPruneUnalbumedList();
  } catch (err: any) {
    if (badgeEl) badgeEl.textContent = 'Error';
    if (listEl) {
      listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.5rem;">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  }
}

async function executePruneUnalbumedAssets(): Promise<void> {
  if (isExecutingPruneUnalbumed || pruneUnalbumedSelectedUuids.size === 0) return;

  const uuids = Array.from(pruneUnalbumedSelectedUuids);
  const statusEl = document.getElementById('prune-unalbumed-status');
  const execBtn = document.getElementById('btn-execute-prune-unalbumed') as HTMLButtonElement | null;

  isExecutingPruneUnalbumed = true;
  if (execBtn) {
    execBtn.disabled = true;
    execBtn.textContent = `⏳ Staging ${uuids.length} asset(s) in Photos...`;
  }
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<span class="text-amber">⏳ Switching to Media Organizer.photoslibrary &amp; staging ${uuids.length} unalbumed non-favorite asset(s) into "🗑️ Prune Queue"...</span>`;
  }

  try {
    const res = await fetch('/api/media/organizer/prune-unalbumed/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ organizer_uuids: uuids }),
    });
    const out: PruneUnalbumedExecuteResponse = await res.json();
    if (!res.ok || !out.ok) {
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(out.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    const stagedCnt = out.staged_count ?? out.deleted_count ?? 0;
    const albName = escapeHtml(out.album_name || '🗑️ Prune Queue');
    const freedStr = formatBytes(out.freed_bytes ?? 0);
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-green">✅ Staged <strong>${stagedCnt}</strong> asset(s) (~<strong>${freedStr}</strong>) into album <code>${albName}</code> in Media Organizer.photoslibrary. In Photos.app: open <strong>${albName}</strong> ➜ press <strong>⌘A</strong> (Select All) ➜ press <strong>⌘⌫</strong> (Delete from Library), then empty <strong>Recently Deleted</strong>.</span>`;
    }

    const prevRes = await fetch('/api/media/organizer/prune-unalbumed/preview');
    const prevData: PruneUnalbumedPreviewResponse = await prevRes.json();
    if (prevRes.ok && prevData.ok && prevData.summary) {
      pruneUnalbumedAssets = prevData.assets || [];
      pruneUnalbumedSelectedUuids.clear();
      const badgeEl = document.getElementById('prune-unalbumed-summary-badge');
      if (badgeEl) {
        badgeEl.textContent = `${prevData.summary.prunable_count} prunable · ${formatBytes(prevData.summary.prunable_bytes)}`;
      }
      renderPruneUnalbumedList();
    }
    onRefreshGroupingsCb?.();
  } catch (err: any) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isExecutingPruneUnalbumed = false;
    updatePruneUnalbumedSelectionSummary();
  }
}
