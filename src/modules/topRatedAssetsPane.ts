import type { TopRatedAssetStatusItem, TopRatedAssetsResponse } from '../types/api.ts';
import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

let topRatedExpanded = false;
let topRatedLoaded = false;
let isFetchingTopRated = false;
let topRatedFilter: 'all' | 'assigned' | 'subevent' | 'umbrella_only' | 'unassigned' = 'all';
let topRatedLimit = 100;
let topRatedSearchQuery = '';
let topRatedSearchTimer: number | null = null;
let lastTopRatedData: TopRatedAssetsResponse | null = null;

export function setupTopRatedAssetsPane(): void {
  const toggleBtn = document.getElementById('btn-toggle-top-rated-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-top-rated') as HTMLButtonElement | null;
  const limitSel = document.getElementById('top-rated-limit-select') as HTMLSelectElement | null;
  const searchInp = document.getElementById('top-rated-search-input') as HTMLInputElement | null;

  toggleBtn?.addEventListener('click', () => {
    topRatedExpanded = !topRatedExpanded;
    syncTopRatedPaneVisibility();
    if (topRatedExpanded && !topRatedLoaded && !isFetchingTopRated) {
      void fetchTopRatedAssets(false);
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void fetchTopRatedAssets(true);
  });

  document.querySelectorAll<HTMLButtonElement>('.top-rated-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.trFilter || 'all') as typeof topRatedFilter;
      topRatedFilter = f;
      document.querySelectorAll<HTMLButtonElement>('.top-rated-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.trFilter === f);
      });
      void fetchTopRatedAssets(false);
    });
  });

  limitSel?.addEventListener('change', () => {
    topRatedLimit = Number(limitSel.value || '100') || 100;
    void fetchTopRatedAssets(false);
  });

  searchInp?.addEventListener('input', () => {
    topRatedSearchQuery = (searchInp.value || '').trim();
    if (topRatedSearchTimer !== null) window.clearTimeout(topRatedSearchTimer);
    topRatedSearchTimer = window.setTimeout(() => {
      void fetchTopRatedAssets(false);
    }, 220);
  });
}

function syncTopRatedPaneVisibility(): void {
  const bodyEl = document.getElementById('top-rated-assets-body');
  const toggleBtn = document.getElementById('btn-toggle-top-rated-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-top-rated') as HTMLButtonElement | null;
  if (bodyEl) bodyEl.style.display = topRatedExpanded ? 'flex' : 'none';
  if (toggleBtn) toggleBtn.textContent = topRatedExpanded ? '▴ Collapse' : '▾ Expand Top Rated';
  if (refreshBtn) refreshBtn.style.display = topRatedExpanded ? 'inline-flex' : 'none';
}

export async function fetchTopRatedAssets(refresh = false): Promise<void> {
  if (isFetchingTopRated) return;
  const listEl = document.getElementById('top-rated-assets-list');
  const totalBadge = document.getElementById('top-rated-badge-total');
  isFetchingTopRated = true;
  if (listEl && !lastTopRatedData) {
    listEl.innerHTML =
      '<div class="text-center text-muted font-mono" style="padding: 1.5rem; font-size: 0.76rem;">Querying ranked assets &amp; organizer assignments...</div>';
  }
  if (totalBadge && refresh) totalBadge.textContent = 'Refreshing...';

  try {
    const qs = new URLSearchParams({
      limit: String(topRatedLimit),
      offset: '0',
      filter_status: topRatedFilter,
      search: topRatedSearchQuery,
      refresh: refresh ? 'true' : 'false',
    });
    const res = await fetch(`/api/media/planner/top-rated-assets?${qs.toString()}`);
    const data: TopRatedAssetsResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (listEl) {
        listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.25rem;">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    lastTopRatedData = data;
    topRatedLoaded = true;
    renderTopRatedAssets(data);
  } catch (err: any) {
    if (listEl) {
      listEl.innerHTML = `<div class="text-center text-red font-mono" style="padding: 1.25rem;">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  } finally {
    isFetchingTopRated = false;
  }
}

function renderTopRatedAssets(data: TopRatedAssetsResponse): void {
  const listEl = document.getElementById('top-rated-assets-list');
  const totalBadge = document.getElementById('top-rated-badge-total');
  const assBadge = document.getElementById('top-rated-badge-assigned');
  const subBadge = document.getElementById('top-rated-badge-subevent');
  const unassBadge = document.getElementById('top-rated-badge-unassigned');
  const visPill = document.getElementById('top-rated-visible-pill');

  const s = data.summary;
  if (s) {
    if (totalBadge) totalBadge.textContent = `${s.total_ranked.toLocaleString()} ranked`;
    if (assBadge) {
      assBadge.style.display = 'inline-flex';
      assBadge.textContent = `✅ ${s.assigned_count.toLocaleString()} assigned`;
    }
    if (subBadge) {
      subBadge.style.display = 'inline-flex';
      subBadge.textContent = `🌿 ${s.subevent_count.toLocaleString()} subevent`;
    }
    if (unassBadge) {
      unassBadge.style.display = 'inline-flex';
      unassBadge.textContent = `⚠️ ${s.unassigned_count.toLocaleString()} unassigned`;
    }
    if (visPill) {
      const items = data.assets || [];
      visPill.textContent = `${items.length} of ${s.filtered_total.toLocaleString()} shown`;
    }
  }

  if (!listEl) return;
  const items: TopRatedAssetStatusItem[] = data.assets || [];
  if (!items.length) {
    listEl.innerHTML =
      '<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.76rem;">No ranked assets match the active filter/search.</div>';
    return;
  }

  const groupIds = items.map(x => x.asset_id).filter(Boolean);
  items.forEach(a => {
    if (!a.asset_id) return;
    candidateAssetMeta.set(a.asset_id, {
      asset_id: a.asset_id,
      filename: a.original_filename,
      original_filename: a.original_filename,
      camera_model: a.device || 'Library',
      primary_owner: '',
      month: a.month || (a.date_created_utc || '').slice(0, 7),
      date_created_utc: a.date_created_utc || '',
      capture_timestamp: a.date_created_utc || '',
      file_size_bytes: 0,
      bytes: 0,
      file_size_mb: 0,
      score_normalized: a.score_normalized,
      score_quartile: '',
      assigned_moment: a.subevent || a.organizer_moment_name || a.moment_name || '',
      media_type: /\.(mov|mp4|m4v|avi|mpg)$/i.test(a.original_filename) ? 'video' : 'photo',
      duration_sec: 0,
      width: 0,
      height: 0,
      fps: 0,
    });
  });

  listEl.innerHTML = items
    .map(a => {
      const hasSub = Boolean(a.subevent);
      const hasUmb = Boolean(a.umbrella_event);
      const eventName = a.organizer_moment_name || a.moment_name || '';
      const hasEvent = Boolean(eventName);

      const umbPill = hasUmb
        ? `<span class="badge badge-xs badge-cyan font-mono" title="Umbrella Event">☂️ ${escapeHtml(a.umbrella_event || '')}</span>`
        : '';
      const subPill = hasSub
        ? `<span class="badge badge-xs badge-purple font-mono" title="Subevent">🌿 ${escapeHtml(a.subevent || '')}</span>`
        : '';
      const evPill =
        hasEvent && a.moment_name !== a.subevent
          ? `<span class="badge badge-xs badge-blue font-mono" title="Assigned Event / Moment">🏷️ ${escapeHtml(eventName)}</span>`
          : '';
      const statusPill = a.organizer_moment_status
        ? `<span class="badge badge-xs ${
            a.organizer_moment_status.startsWith('M500')
              ? 'badge-green'
              : a.organizer_moment_status.startsWith('M400')
                ? 'badge-purple'
                : 'badge-amber'
          } font-mono">${escapeHtml(a.organizer_moment_status)}</span>`
        : '';
      const unassignedPill =
        !hasEvent && !hasSub && !hasUmb
          ? '<span class="badge badge-xs badge-red font-mono">⚠️ Unassigned</span>'
          : '';
      const orgFolders = a.media_organizer_folders
        ? `<span class="font-mono text-muted" style="font-size: 0.67rem;" title="${escapeHtml(a.media_organizer_folders)}">⚡ ${escapeHtml(a.media_organizer_folders)}</span>`
        : '';

      return `
        <div class="publish-asset-row${hasEvent || hasSub || hasUmb ? ' is-selected' : ' is-unselected-grey'}">
          <div class="publish-asset-left">
            <button type="button" class="disjoint-row-thumb-btn btn-preview-top-rated-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Asset Preview" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${a.rank} · ${escapeHtml(a.original_filename)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                <span class="font-mono text-amber" style="font-size: 0.7rem; font-weight: 700;">⭐ ${a.score_normalized.toFixed(4)}</span>
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(a.date_created_utc)}</span>
                ${a.device ? `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(a.device)}</span>` : ''}
                ${statusPill}
                ${umbPill}
                ${subPill}
                ${evPill}
                ${unassignedPill}
              </div>
              ${orgFolders ? `<div style="margin-top: 0.12rem;">${orgFolders}</div>` : ''}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLButtonElement>('.btn-preview-top-rated-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (aid) {
        openCleanupPreviewModal(aid, {
          assetIds: groupIds,
          groupLabel: 'Top Rated Assets',
          hideMarkRemoved: true,
        });
      }
    });
  });
}
