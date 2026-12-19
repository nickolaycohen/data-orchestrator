import type { FaceRankedAssetItem, FaceRankedAssetsResponse } from '../types/api.ts';
import {
  candidateAssetMeta,
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  renderPaneLoadingProgress,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

let facePaneExpanded = false;
let facePaneLoaded = false;
let facePaneAbortCtrl: AbortController | null = null;
let facePaneFilter: 'with_faces' | 'named' | 'unnamed' | 'all_scanned' = 'with_faces';
let facePanePerson = '';
let facePaneOrientation: 'all' | 'portrait' | 'landscape' | 'square' = 'all';
let facePaneLimit = 100;
let facePaneOffset = 0;
let facePaneSearchQuery = '';
let facePaneSearchTimer: number | null = null;
let facePaneSummaryLoaded = false;

let facePaneFocusGroupingByName: ((momentName: string) => void) | null = null;

export function setupFaceRecognitionPane(
  focusUnifiedGroupingByName?: (momentName: string) => void
): void {
  facePaneFocusGroupingByName = focusUnifiedGroupingByName || null;

  const toggleBtn = document.getElementById('btn-toggle-face-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-face-pane') as HTMLButtonElement | null;
  const personSel = document.getElementById('face-pane-person-select') as HTMLSelectElement | null;
  const orientSel = document.getElementById('face-pane-orientation-select') as HTMLSelectElement | null;
  const limitSel = document.getElementById('face-pane-limit-select') as HTMLSelectElement | null;
  const searchInp = document.getElementById('face-pane-search-input') as HTMLInputElement | null;

  toggleBtn?.addEventListener('click', () => {
    facePaneExpanded = !facePaneExpanded;
    syncFacePaneVisibility();
    if (facePaneExpanded && !facePaneLoaded) {
      void fetchFaceRankedAssets();
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void fetchFaceRankedAssets();
  });

  document.querySelectorAll<HTMLButtonElement>('.face-pane-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = (btn.dataset.frFilter || 'with_faces') as typeof facePaneFilter;
      facePaneFilter = f;
      facePaneOffset = 0;
      document.querySelectorAll<HTMLButtonElement>('.face-pane-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.frFilter === f);
      });
      void fetchFaceRankedAssets();
    });
  });

  personSel?.addEventListener('change', () => {
    facePanePerson = personSel.value || '';
    facePaneOffset = 0;
    void fetchFaceRankedAssets();
  });

  orientSel?.addEventListener('change', () => {
    const v = orientSel.value;
    facePaneOrientation = v === 'portrait' || v === 'landscape' || v === 'square' ? v : 'all';
    facePaneOffset = 0;
    void fetchFaceRankedAssets();
  });

  limitSel?.addEventListener('change', () => {
    facePaneLimit = Number(limitSel.value || '100') || 100;
    facePaneOffset = 0;
    void fetchFaceRankedAssets();
  });

  searchInp?.addEventListener('input', () => {
    facePaneSearchQuery = (searchInp.value || '').trim();
    facePaneOffset = 0;
    if (facePaneSearchTimer !== null) window.clearTimeout(facePaneSearchTimer);
    facePaneSearchTimer = window.setTimeout(() => {
      void fetchFaceRankedAssets();
    }, 200);
  });
}

function syncFacePaneVisibility(): void {
  const bodyEl = document.getElementById('face-recognition-pane-body');
  const toggleBtn = document.getElementById('btn-toggle-face-pane') as HTMLButtonElement | null;
  const refreshBtn = document.getElementById('btn-refresh-face-pane') as HTMLButtonElement | null;
  if (bodyEl) bodyEl.style.display = facePaneExpanded ? 'flex' : 'none';
  if (toggleBtn) toggleBtn.textContent = facePaneExpanded ? '▴ Collapse' : '▾ Expand Face Ranking';
  if (refreshBtn) refreshBtn.style.display = facePaneExpanded ? 'inline-flex' : 'none';
}

function updateFacePaneHeaderBadges(data: Pick<FaceRankedAssetsResponse, 'scanned_total' | 'with_faces_total' | 'named_total' | 'unnamed_total'>): void {
  const bScan = document.getElementById('face-pane-badge-scanned');
  const bFaces = document.getElementById('face-pane-badge-faces');
  const bNamed = document.getElementById('face-pane-badge-named');
  const bUnnamed = document.getElementById('face-pane-badge-unnamed');
  if (bScan) bScan.textContent = `${data.scanned_total.toLocaleString()} scanned`;
  if (bFaces) bFaces.textContent = `${data.with_faces_total.toLocaleString()} with faces`;
  if (bNamed) bNamed.textContent = `${data.named_total.toLocaleString()} named`;
  if (bUnnamed) bUnnamed.textContent = `${data.unnamed_total.toLocaleString()} unnamed`;
}

export async function refreshFacePaneSummary(force = false): Promise<void> {
  if (facePaneSummaryLoaded && !force) return;
  try {
    const res = await fetch('/api/media/faces/ranked-assets?limit=1&filter_mode=with_faces');
    const data: FaceRankedAssetsResponse = await res.json();
    if (!res.ok || !data?.ok) return;
    facePaneSummaryLoaded = true;
    updateFacePaneHeaderBadges(data);
    populatePersonSelect(data.people_counts || []);
    if (facePaneExpanded && force) {
      await fetchFaceRankedAssets();
    }
  } catch {
    // ignore transient error
  }
}

function populatePersonSelect(peopleCounts: Array<{ name: string; count: number }>): void {
  const sel = document.getElementById('face-pane-person-select') as HTMLSelectElement | null;
  if (!sel) return;
  const current = facePanePerson;
  sel.innerHTML =
    '<option value="">All People</option>' +
    peopleCounts
      .map(p => `<option value="${escapeHtml(p.name)}"${p.name.toLowerCase() === current.toLowerCase() ? ' selected' : ''}>${escapeHtml(p.name)} (${p.count})</option>`)
      .join('');
}

function renderPaginationBar(data: FaceRankedAssetsResponse): void {
  const pagEl = document.getElementById('face-pane-pagination');
  if (!pagEl) return;
  const total = data.filtered_total || 0;
  if (total <= data.limit) {
    pagEl.style.display = 'none';
    return;
  }
  const start = data.offset + 1;
  const end = Math.min(total, data.offset + data.items.length);
  const page = Math.floor(data.offset / data.limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / data.limit));
  pagEl.style.display = 'flex';
  pagEl.innerHTML = `
    <span class="text-muted">Showing <strong class="text-primary">${start}–${end}</strong> of <strong class="text-primary">${total.toLocaleString()}</strong></span>
    <div style="display: inline-flex; align-items: center; gap: 0.35rem;">
      <button type="button" class="btn btn-xs btn-outline btn-fr-page" data-offset="0" ${page <= 1 ? 'disabled' : ''}>« First</button>
      <button type="button" class="btn btn-xs btn-outline btn-fr-page" data-offset="${Math.max(0, data.offset - data.limit)}" ${page <= 1 ? 'disabled' : ''}>‹ Prev</button>
      <span style="padding: 0 0.25rem;">Page <strong>${page}</strong> / ${totalPages}</span>
      <button type="button" class="btn btn-xs btn-outline btn-fr-page" data-offset="${data.offset + data.limit}" ${page >= totalPages ? 'disabled' : ''}>Next ›</button>
      <button type="button" class="btn btn-xs btn-outline btn-fr-page" data-offset="${(totalPages - 1) * data.limit}" ${page >= totalPages ? 'disabled' : ''}>Last »</button>
    </div>
  `;
  pagEl.querySelectorAll<HTMLButtonElement>('.btn-fr-page').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextOff = Number(btn.dataset.offset || '0');
      if (Number.isNaN(nextOff) || nextOff === facePaneOffset) return;
      facePaneOffset = nextOff;
      void fetchFaceRankedAssets();
    });
  });
}

function registerItemForPreview(a: FaceRankedAssetItem): void {
  const prev = candidateAssetMeta.get(a.asset_id);
  candidateAssetMeta.set(a.asset_id, {
    ...prev,
    asset_id: a.asset_id,
    filename: a.original_filename,
    original_filename: a.original_filename,
    camera_model: a.device || prev?.camera_model || 'Library',
    primary_owner: prev?.primary_owner || '',
    month: a.month || (a.date_created_utc || '').slice(0, 7),
    date_created_utc: a.date_created_utc || prev?.date_created_utc || '',
    capture_timestamp: a.date_created_utc || prev?.capture_timestamp || '',
    file_size_bytes: prev?.file_size_bytes || 0,
    bytes: prev?.bytes || 0,
    file_size_mb: prev?.file_size_mb || 0,
    score_normalized: a.score_normalized,
    score_quartile: prev?.score_quartile || '',
    assigned_moment: a.moment_name || prev?.assigned_moment || '',
    media_type: /\.(mov|mp4|m4v|avi|mpg)$/i.test(a.original_filename) ? 'video' : 'photo',
    duration_sec: prev?.duration_sec || 0,
    width: a.width || prev?.width || 0,
    height: a.height || prev?.height || 0,
    fps: prev?.fps || 0,
    face_count: a.face_count,
    named_face_count: a.named_face_count,
    recognized_people: a.recognized_people,
    avg_face_quality: a.avg_face_quality,
    people_rank_score: a.people_rank_score,
  });
}

export async function fetchFaceRankedAssets(): Promise<void> {
  const listEl = document.getElementById('face-recognition-pane-list');
  if (!listEl) return;

  if (facePaneAbortCtrl) facePaneAbortCtrl.abort();
  facePaneAbortCtrl = new AbortController();

  const stopProg = renderPaneLoadingProgress(listEl, 'Loading InsightFace-ranked assets...', facePaneLimit);
  try {
    const qs = new URLSearchParams({
      limit: String(facePaneLimit),
      offset: String(facePaneOffset),
      filter_mode: facePaneFilter,
    });
    if (facePanePerson) qs.set('person', facePanePerson);
    if (facePaneOrientation !== 'all') qs.set('orientation', facePaneOrientation);
    if (facePaneSearchQuery) qs.set('q', facePaneSearchQuery);

    const res = await fetch(`/api/media/faces/ranked-assets?${qs.toString()}`, {
      signal: facePaneAbortCtrl.signal,
    });
    const data: FaceRankedAssetsResponse = await res.json();
    if (!res.ok || !data?.ok) {
      listEl.innerHTML = `<div class="text-red font-mono" style="padding: 1rem;">❌ ${escapeHtml(data?.error || `HTTP ${res.status}`)}</div>`;
      return;
    }

    facePaneLoaded = true;
    facePaneSummaryLoaded = true;
    updateFacePaneHeaderBadges(data);
    populatePersonSelect(data.people_counts || []);
    renderPaginationBar(data);

    const items = data.items || [];
    if (!items.length) {
      listEl.innerHTML =
        data.scanned_total === 0
          ? '<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.76rem;">No photos scanned by InsightFace yet — start the Local Face Recognition Engine in the <strong>Background Processes</strong> tab.</div>'
          : '<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.76rem;">No face recognition results match the current filters.</div>';
      return;
    }

    items.forEach(registerItemForPreview);

    listEl.innerHTML = items
      .map(a => {
        const bd = computePeopleRankBreakdown(a);
        const rankTip = formatPeopleRankTooltip(a);
        const qualPct = Math.round((a.avg_face_quality || 0) * 100);
        const peopleHtml =
          a.matched_people_details && a.matched_people_details.length > 0
            ? a.matched_people_details
                .map(p => {
                  const tagTxt = p.manual_verified ? '✓' : `${Math.round((p.confidence || 0) * 100)}%`;
                  return `<button type="button" class="badge badge-xs badge-green font-mono btn-fr-person-chip" data-person="${escapeHtml(p.name)}" title="Filter to ${escapeHtml(p.name)}" style="cursor: pointer; border: none;">👥 ${escapeHtml(p.name)} <span style="opacity:0.8;">${escapeHtml(tagTxt)}</span></button>`;
                })
                .join('')
            : a.face_count > 0
              ? `<span class="badge badge-xs badge-amber font-mono">👤 ${a.face_count} unnamed face${a.face_count === 1 ? '' : 's'}</span>`
              : '<span class="badge badge-xs badge-outline font-mono">🏞️ No faces</span>';

        const momentHtml = a.moment_name
          ? `<button type="button" class="badge badge-xs badge-blue font-mono btn-fr-focus-moment" data-moment-name="${escapeHtml(a.moment_name)}" title="Filter Moment Picker to '${escapeHtml(a.moment_name)}'" style="cursor: pointer; border: none;">🏷️ ${escapeHtml(a.moment_name)}</button>`
          : '<span class="badge badge-xs badge-outline font-mono" style="opacity: 0.65;">Unassigned</span>';
        const sfHtml = a.shutterfly_url
          ? `<a href="${escapeHtml(a.shutterfly_url)}" target="_blank" rel="noopener noreferrer" class="badge badge-xs badge-amber font-mono pub-badge-link" title="${escapeHtml(
              `Open Shutterfly Album (${a.shutterfly_scope === 'asset' ? 'Asset Published' : 'Moment Published'}${a.shutterfly_label ? ` · ${a.shutterfly_label}` : ''}): ${a.shutterfly_url}`
            )}">📷 Shutterfly${a.shutterfly_scope === 'asset' ? ' ★' : ''} ↗</a>`
          : '';

        const deltaTxt = `${bd.delta >= 0 ? '+' : ''}${bd.delta.toFixed(3)}`;
        const rankBadgeHtml = a.has_faces
          ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml(rankTip)}" style="font-weight: 700;">👥 Rank ${a.people_rank_score.toFixed(4)} (${deltaTxt})</span>`
          : `<span class="badge badge-xs badge-outline font-mono" title="${escapeHtml(rankTip)}">Rank ${a.people_rank_score.toFixed(4)}</span>`;
        const orientBadgeHtml =
          a.width && a.height
            ? a.orientation === 'portrait'
              ? `<span class="badge badge-xs badge-purple font-mono" title="Portrait (${a.width}×${a.height})">📱 Portrait · ${a.width}×${a.height}</span>`
              : a.orientation === 'landscape'
                ? `<span class="badge badge-xs badge-outline font-mono" title="Landscape (${a.width}×${a.height})">🖼️ Landscape · ${a.width}×${a.height}</span>`
                : `<span class="badge badge-xs badge-outline font-mono" title="Square (${a.width}×${a.height})">⬜ Square · ${a.width}×${a.height}</span>`
            : '';

        return `
          <div class="publish-asset-row" style="padding: 0.42rem 0.65rem; gap: 0.65rem; align-items: center;">
            <div class="publish-asset-left" style="gap: 0.65rem; min-width: 0; flex: 1;">
              <button type="button" class="disjoint-row-thumb-btn btn-fr-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Lightbox &amp; confirm/name faces inside ⓘ Details" style="width: 42px; height: 42px; flex-shrink: 0;">
                <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
              </button>
              <div style="min-width: 0; flex: 1;">
                <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                  <span class="font-mono" style="font-size: 0.76rem; font-weight: 700; color: var(--text-primary);">#${a.rank} · ${escapeHtml(a.original_filename)}</span>
                  ${rankBadgeHtml}
                  <span class="font-mono text-amber" style="font-size: 0.69rem;">⭐ ${a.score_normalized.toFixed(4)}</span>
                  ${a.avg_face_quality > 0 ? `<span class="font-mono text-muted" style="font-size: 0.68rem;">Q${qualPct}%</span>` : ''}
                  ${orientBadgeHtml}
                </div>
                <div style="display: flex; align-items: center; gap: 0.32rem; margin-top: 0.2rem; flex-wrap: wrap;">
                  ${peopleHtml}
                  ${momentHtml}
                  ${sfHtml}
                  <span class="font-mono text-muted" style="font-size: 0.67rem;">${escapeHtml(a.date_created_utc)}${a.device ? ` · ${escapeHtml(a.device)}` : ''}</span>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll<HTMLButtonElement>('.btn-fr-preview-asset').forEach(btn => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.assetId || '';
        if (!aid) return;
        const item = items.find(x => x.asset_id === aid);
        openCleanupPreviewModal(aid, {
          assetIds: [aid],
          groupLabel: item ? `#${item.rank} · ${item.original_filename}` : 'Face Recognition Asset',
          hideMarkRemoved: true,
          onClose: mutated => {
            if (mutated) void fetchFaceRankedAssets();
          },
        });
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('.btn-fr-person-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const pname = btn.dataset.person || '';
        facePanePerson = pname;
        facePaneOffset = 0;
        const sel = document.getElementById('face-pane-person-select') as HTMLSelectElement | null;
        if (sel) sel.value = pname;
        void fetchFaceRankedAssets();
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('.btn-fr-focus-moment').forEach(btn => {
      btn.addEventListener('click', () => {
        const mn = btn.dataset.momentName || '';
        if (mn && facePaneFocusGroupingByName) facePaneFocusGroupingByName(mn);
      });
    });
  } catch (err: any) {
    if (err?.name === 'AbortError') return;
    listEl.innerHTML = `<div class="text-red font-mono" style="padding: 1rem;">❌ ${escapeHtml(err?.message || 'Error loading face results')}</div>`;
  } finally {
    stopProg();
  }
}
