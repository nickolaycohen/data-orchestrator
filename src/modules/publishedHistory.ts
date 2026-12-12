// ==========================================================================
// Published Moments History (Shutterfly & YouTube) Module
// ==========================================================================

import { openResolveDisjointModal, renderMomentTaggedBadge } from './planner.ts';

let publishedMomentsCache: any[] = [];
let publishedSummaryCache: any = {};
let pubControlsAttached = false;

const pubHistoryState: {
  sortBy: string;
  sortDir: 'desc' | 'asc';
  platformFilter: string;
  searchQuery: string;
  editingMoment?: string | null;
} = {
  sortBy: 'score',
  sortDir: 'desc',
  platformFilter: 'all',
  searchQuery: '',
  editingMoment: null
};

export function setPublishedMomentsData(moments: any[], summary: any = {}): void {
  publishedMomentsCache = moments;
  publishedSummaryCache = summary || {};
  renderPublishedMomentsHistory();
}

export function renderPublishedMomentsHistory(): void {
  const momentsContainer = document.getElementById('featured-moments-list');
  if (!momentsContainer) return;

  const sfBadge = document.getElementById('pub-shutterfly-badge');
  const ytBadge = document.getElementById('pub-youtube-badge');
  const totBadge = document.getElementById('pub-moments-badge');

  if (sfBadge) {
    sfBadge.textContent = `📷 Shutterfly: ${(publishedSummaryCache.shutterfly_assets || 0).toLocaleString()} ↗`;
  }
  if (ytBadge) {
    ytBadge.textContent = `🎥 YouTube: ${(publishedSummaryCache.youtube_assets || 0).toLocaleString()} ↗`;
  }
  if (totBadge) {
    const mCount = publishedSummaryCache.total_moments || publishedMomentsCache.length || 0;
    const aCount = publishedSummaryCache.total_assets || 0;
    totBadge.textContent = `${mCount} Moments · ${aCount} Published`;
  }

  if (!pubControlsAttached) {
    pubControlsAttached = true;
    document.querySelectorAll<HTMLElement>('[data-pub-sort]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-pub-sort') || 'score';
        if (pubHistoryState.sortBy === key) {
          pubHistoryState.sortDir = pubHistoryState.sortDir === 'desc' ? 'asc' : 'desc';
        } else {
          pubHistoryState.sortBy = key;
          pubHistoryState.sortDir = 'desc';
        }
        renderPublishedMomentsHistory();
      });
    });

    document.querySelectorAll<HTMLElement>('[data-pub-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        pubHistoryState.platformFilter = btn.getAttribute('data-pub-filter') || 'all';
        document.querySelectorAll('[data-pub-filter]').forEach(b => b.classList.toggle('active', b === btn));
        renderPublishedMomentsHistory();
      });
    });

    const searchInput = document.getElementById('pub-history-search') as HTMLInputElement | null;
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        pubHistoryState.searchQuery = ((e.target as HTMLInputElement).value || '').trim().toLowerCase();
        renderPublishedMomentsHistory();
      });
    }
  }

  document.querySelectorAll<HTMLElement>('[data-pub-sort]').forEach(btn => {
    const key = btn.getAttribute('data-pub-sort');
    const isAct = key === pubHistoryState.sortBy;
    btn.classList.toggle('active', isAct);
    const arrow = isAct ? (pubHistoryState.sortDir === 'desc' ? ' ↓' : ' ↑') : '';
    if (key === 'score') {
      btn.textContent = `★ Normalized Score${arrow}`;
    } else if (key === 'date') {
      btn.textContent = `🕒 Date Published${arrow}`;
    }
  });

  let filtered = [...publishedMomentsCache];
  if (pubHistoryState.platformFilter === 'shutterfly') {
    filtered = filtered.filter(m => (m.shutterfly_count || 0) > 0);
  } else if (pubHistoryState.platformFilter === 'youtube') {
    filtered = filtered.filter(m => (m.youtube_count || 0) > 0);
  }

  if (pubHistoryState.searchQuery) {
    const q = pubHistoryState.searchQuery;
    filtered = filtered.filter(
      m =>
        (m.moment_name || '').toLowerCase().includes(q) ||
        (m.published_at_local || '').toLowerCase().includes(q) ||
        (m.capture_range || '').toLowerCase().includes(q)
    );
  }

  const dirMul = pubHistoryState.sortDir === 'desc' ? -1 : 1;
  filtered.sort((a, b) => {
    if (pubHistoryState.sortBy === 'date') {
      const da = a.published_at_utc || '';
      const db = b.published_at_utc || '';
      if (da !== db) return da < db ? -1 * dirMul : 1 * dirMul;
      return ((a.avg_score || 0) - (b.avg_score || 0)) * dirMul;
    } else {
      const sa = a.avg_score || 0;
      const sb = b.avg_score || 0;
      if (sa !== sb) return (sa - sb) * dirMul;
      const da = a.published_at_utc || '';
      const db = b.published_at_utc || '';
      return da < db ? 1 : -1;
    }
  });

  if (filtered.length === 0) {
    momentsContainer.innerHTML = `<div style="padding: 1.5rem; text-align: center; color: var(--text-muted); font-size: 0.8rem;">No published moments match the active filter.</div>`;
    return;
  }

  momentsContainer.innerHTML = filtered
    .map((m, idx) => {
      const hasSfUrl = Boolean(m.shutterfly_url);
      const hasYtUrl = Boolean(m.youtube_url);
      const isEditing = pubHistoryState.editingMoment === m.moment_name;
      const escapedMoment = (m.moment_name || '').replace(/"/g, '&quot;');

      let sfPill = '';
      if (m.shutterfly_count > 0) {
        if (hasSfUrl) {
          sfPill = `<a href="${m.shutterfly_url}" target="_blank" rel="noopener noreferrer" class="badge badge-xs badge-amber font-mono pub-badge-link" title="Open Shutterfly Album: ${m.shutterfly_url}">📷 Shutterfly: ${m.shutterfly_count} ↗</a>`;
        } else {
          sfPill = `<button type="button" class="badge badge-xs badge-amber font-mono pub-badge-link pub-badge-unset" data-edit-moment="${escapedMoment}" title="No Shutterfly Album URL saved yet — click to enter album link">📷 Shutterfly: ${m.shutterfly_count} +Link</button>`;
        }
      }

      let ytPill = '';
      if (m.youtube_count > 0) {
        if (hasYtUrl) {
          ytPill = `<a href="${m.youtube_url}" target="_blank" rel="noopener noreferrer" class="badge badge-xs badge-purple font-mono pub-badge-link" title="Open YouTube Video: ${m.youtube_url}">🎥 YouTube: ${m.youtube_count} ↗</a>`;
        } else {
          ytPill = `<button type="button" class="badge badge-xs badge-purple font-mono pub-badge-link pub-badge-unset" data-edit-moment="${escapedMoment}" title="No YouTube Video URL saved yet — click to enter video link">🎥 YouTube: ${m.youtube_count} +Link</button>`;
        }
      }

      const fallbackPill =
        !sfPill && !ytPill
          ? `<span class="badge badge-xs badge-outline font-mono">${m.published_count} published</span>`
          : '';
      const acctTitle =
        m.accounts && m.accounts.length ? `Account: ${m.accounts.join(', ')}` : 'Published Moment';

      const editorHtml = isEditing
        ? `
      <div class="pub-url-editor" data-editor-for="${escapedMoment}">
        <div class="pub-url-row">
          <span class="pub-url-label">📷 Shutterfly:</span>
          <input type="url" class="pub-url-input" data-sf-input="${escapedMoment}" placeholder="https://photos.shutterfly.com/album/..." value="${(m.shutterfly_url || '').replace(/"/g, '&quot;')}" />
          <a href="https://photos.shutterfly.com/" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-outline" title="Open Shutterfly to copy album link">Open ↗</a>
        </div>
        <div class="pub-url-row">
          <span class="pub-url-label">🎥 YouTube:</span>
          <input type="url" class="pub-url-input" data-yt-input="${escapedMoment}" placeholder="https://youtu.be/... or https://www.youtube.com/watch?v=..." value="${(m.youtube_url || '').replace(/"/g, '&quot;')}" />
          <a href="https://studio.youtube.com/" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-outline" title="Open YouTube Studio to copy video link">Studio ↗</a>
        </div>
        <div style="display: flex; justify-content: flex-end; gap: 0.4rem; margin-top: 0.15rem;">
          <button type="button" class="btn btn-xs btn-outline" data-cancel-url="${escapedMoment}">Cancel</button>
          <button type="button" class="btn btn-xs btn-green" data-save-url="${escapedMoment}">Save Links</button>
        </div>
      </div>
    `
        : '';

      const taggedBadgeHtml = renderMomentTaggedBadge(
        m.is_tagged,
        m.paradigm_confirmed,
        m.tag_summary
      );

      const stageVal = m.memory_stage || 'M500';
      const stageBadgeCls = stageVal.toLowerCase() === 'deleted' ? 'badge-red' : 'badge-outline';

      return `
      <div class="moment-card" data-moment-name="${escapedMoment}" style="flex-direction: column; align-items: stretch;" title="${acctTitle}">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.75rem;">
          <div style="min-width: 0; flex: 1;">
            <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
              <span class="pub-rank-num">#${idx + 1}</span>
              <span class="moment-name">${m.moment_name}</span>
              <span class="badge badge-xs ${stageBadgeCls} font-mono">${stageVal}</span>
              ${taggedBadgeHtml}
            </div>
            <div class="pub-meta-line">
              <span title="Published Timestamp (Local)">🕒 ${m.published_at_local}</span>
              <span title="Capture Date Range">📸 ${m.capture_range}</span>
            </div>
          </div>
          <div class="moment-counts">
            ${sfPill}
            ${ytPill}
            ${fallbackPill}
            <button type="button" class="btn btn-xs btn-outline btn-pub-tag-moment" data-tag-moment="${escapedMoment}" title="Inspect, tag, or retag '${escapedMoment}' in DB">🏷️ Tag</button>
            <button type="button" class="pub-edit-url-btn" data-edit-moment="${escapedMoment}" title="Set or Edit Shutterfly Album / YouTube Video URLs">🔗</button>
            <div class="pub-score-badge" title="Normalized Aesthetic + Favorites Score (Range: ${m.score_range})">
              <span class="pub-score-val">★ ${m.avg_score.toFixed(4)}</span>
              <span class="pub-score-rng">${m.score_range}</span>
            </div>
          </div>
        </div>
        ${editorHtml}
      </div>
    `;
    })
    .join('');

  momentsContainer.querySelectorAll<HTMLElement>('.btn-pub-tag-moment').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.getAttribute('data-tag-moment') || '';
      if (mName) void openResolveDisjointModal(mName, '', { isHistoricalMoment: true });
    });
  });

  momentsContainer.querySelectorAll<HTMLElement>('[data-edit-moment]').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.getAttribute('data-edit-moment');
      pubHistoryState.editingMoment = pubHistoryState.editingMoment === mName ? null : mName;
      renderPublishedMomentsHistory();
    });
  });

  momentsContainer.querySelectorAll<HTMLElement>('[data-cancel-url]').forEach(btn => {
    btn.addEventListener('click', () => {
      pubHistoryState.editingMoment = null;
      renderPublishedMomentsHistory();
    });
  });

  momentsContainer.querySelectorAll<HTMLButtonElement>('[data-save-url]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mName = btn.getAttribute('data-save-url') || '';
      const sfInput = momentsContainer.querySelector(`[data-sf-input="${CSS.escape(mName)}"]`) as HTMLInputElement | null;
      const ytInput = momentsContainer.querySelector(`[data-yt-input="${CSS.escape(mName)}"]`) as HTMLInputElement | null;
      const sfVal = sfInput ? sfInput.value.trim() : '';
      const ytVal = ytInput ? ytInput.value.trim() : '';
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const res = await fetch('/api/media/published-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            moment_name: mName,
            shutterfly_url: sfVal,
            youtube_url: ytVal
          })
        });
        const out = await res.json();
        if (out.ok) {
          const item = publishedMomentsCache.find(x => x.moment_name === mName);
          if (item) {
            item.shutterfly_url = sfVal;
            item.youtube_url = ytVal;
          }
          pubHistoryState.editingMoment = null;
          renderPublishedMomentsHistory();
        } else {
          alert(`Failed to save URL: ${out.error || 'Unknown error'}`);
          btn.disabled = false;
          btn.textContent = 'Save Links';
        }
      } catch (err: any) {
        alert(`Error saving URL: ${err.message}`);
        btn.disabled = false;
        btn.textContent = 'Save Links';
      }
    });
  });
}
