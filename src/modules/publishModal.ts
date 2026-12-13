import type {
  ArchiveLegacyShutterflyResponse,
  MomentAssetsPreviewResponse,
  MomentTagItem,
  PublishMomentAssetItem,
  PublishMomentInfoResponse,
  PublishMomentResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml, formatBytes, formatDuration } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

interface PublishTagState {
  tags: MomentTagItem[];
  [key: string]: any;
}

export interface PublishModalDeps {
  createEmptyTaggingState: (mountId: string, title: string, readOnly: boolean, getAssetIds: () => string[]) => PublishTagState;
  renderTaggingEngineCard: (state: any) => void;
  invalidateAllGroupingsCache: (clearSelected?: boolean) => void;
  fetchPlannerOverview: (force?: boolean, modeTarget?: 'b' | 'm' | 'all') => Promise<void>;
  fetchMemoriesFolders: () => Promise<void>;
  fetchAllUnifiedGroupings: (force?: boolean) => Promise<void>;
  isModeGActive: () => boolean;
  refreshMediaMetrics: () => void;
  buildTagListFromSuggestion: (savedTags: MomentTagItem[] | undefined, suggestion?: any) => MomentTagItem[];
  saveMomentTagsForState: (state: any, applyToFolderName: boolean) => Promise<void>;
  beginApplePhotosSyncLock: (msg: string) => void;
  cancelApplePhotosSyncLock: () => void;
}

let deps!: PublishModalDeps;
let publishMomentName = '';
let publishMomentAssets: PublishMomentAssetItem[] = [];
const publishSelectedAssetIds = new Set<string>();
const publishSkippedAssetIds = new Set<string>();
const publishAutoPromotedIds = new Set<string>();
let publishInitialSelectedKey = '';
let publishTargetBatchSize = 9;
let publishFilterCuratedOnly = false;
let isApplyingPublishCuration = false;
let isSubmittingPublishMoment = false;
let publishMomentCompleted = false;
let publishLegacySfConflict = false;
let publishLegacySfUrl = '';
let publishLegacySfRenamedAlbum = '';
let publishLegacyPubCount = 0;
let publishArchivedSfUrl = '';
let publishArchiveJustConfirmed = false;
let publishTagsDirty = false;
let isArchivingLegacySf = false;
let publishTagState!: PublishTagState;

export function setupPublishModal(initDeps: PublishModalDeps): void {
  deps = initDeps;
  publishTagState = deps.createEmptyTaggingState(
    'publish-moment-tagging-mount',
    '🏷️ Moment Tagging (Applied to Published Assets & Folder)',
    false,
    () => Array.from(publishSelectedAssetIds)
  );
  publishTagState.hideSaveUseBtn = true;
  publishTagState.allowFeaturedCategory = true;
  publishTagState.onTagsChanged = () => {
    publishTagsDirty = true;
  };

  document.querySelectorAll<HTMLElement>('.btn-close-publish-moment-modal').forEach(btn => {
    btn.addEventListener('click', () => closePublishMomentModal());
  });
  document.getElementById('modal-publish-moment')?.addEventListener('click', e => {
    if ((e.target as HTMLElement)?.id === 'modal-publish-moment') {
      closePublishMomentModal();
    }
  });
  document.getElementById('btn-publish-toggle-all')?.addEventListener('click', () => {
    if (!publishMomentAssets.length) return;
    resetPublishInitialTopSelection();
    renderPublishMomentAssets();
  });
  document.getElementById('btn-publish-hide-unselected')?.addEventListener('click', () => {
    publishFilterCuratedOnly = !publishFilterCuratedOnly;
    renderPublishMomentAssets();
  });
  document.getElementById('btn-publish-apply-curation')?.addEventListener('click', () => {
    void applyPublishBatchCuration(true);
  });
  document.getElementById('btn-publish-open-folder')?.addEventListener('click', async () => {
    if (!publishMomentName) return;
    if (isPublishCurationDirty()) {
      const ok = await applyPublishBatchCuration(false);
      if (!ok) return;
    }
    void openCuratedFolderForPublish(publishMomentName, 'pub_rec');
  });
  document.getElementById('btn-publish-open-curated')?.addEventListener('click', () => {
    if (!publishMomentName) return;
    void openCuratedFolderForPublish(publishMomentName, 'curated');
  });
  document.getElementById('btn-open-all-pub-rec-folder')?.addEventListener('click', () => {
    void openCuratedFolderForPublish('', 'pub_rec');
  });
  document.getElementById('btn-sync-all-pub-rec-folder')?.addEventListener('click', async e => {
    const btn = e.currentTarget as HTMLButtonElement;
    const prev = btn.textContent || '🔄 Sync Pub. Rec Folder';
    btn.disabled = true;
    btn.textContent = '🔄 Syncing...';
    try {
      const res = await fetch('/api/media/memories/sync-publishing-recommendations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!data.ok) {
        alert(`Sync failed: ${data.error || 'Unknown error'}`);
        return;
      }
      btn.textContent = `✅ Synced ${data.active_folders ?? 0} folders (+${data.copied ?? 0})`;
      window.setTimeout(() => {
        btn.textContent = prev;
      }, 3200);
    } catch (err: any) {
      alert(`Error syncing Publishing Recommendation folder: ${err?.message || 'Unknown error'}`);
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('btn-publish-export-curated')?.addEventListener('click', () => {
    if (!publishMomentName) return;
    void window.triggerTask('media_export_curated', [publishMomentName] as any, true, null, () => {
      void openPublishMomentModal(publishMomentName);
    });
  });
  const sfEl = document.getElementById('publish-moment-sf-url') as HTMLInputElement | null;
  const ytEl = document.getElementById('publish-moment-yt-url') as HTMLInputElement | null;
  [sfEl, ytEl].forEach(inp => {
    if (!inp) return;
    inp.addEventListener('focus', () => {
      if (inp.dataset.fullUrl !== undefined) {
        inp.value = inp.dataset.fullUrl;
      }
    });
    inp.addEventListener('input', () => {
      const clean = inp.value.trim();
      inp.dataset.fullUrl = clean;
      inp.title = clean;
      syncPublishOpenLinks();
    });
    inp.addEventListener('blur', () => {
      setUrlInputFullValue(inp, inp.value);
    });
  });
  document.getElementById('btn-submit-publish-moment')?.addEventListener('click', () => {
    void submitPublishMoment();
  });
}

function normalizeUrlForCompare(rawUrl: string): string {
  return (rawUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

function formatMiddleEllipsisUrl(rawUrl: string, maxChars = 44): string {
  const clean = (rawUrl || '').trim();
  if (!clean || clean.length <= maxChars) return clean;
  const qIdx = clean.indexOf('?');
  const lastSlash = clean.lastIndexOf('/');
  let tail = qIdx > 8 ? clean.slice(qIdx) : (lastSlash > 8 ? clean.slice(lastSlash) : '');
  if (!qIdx || qIdx < 0) {
    if (lastSlash > 8) {
      const prevSlash = clean.lastIndexOf('/', lastSlash - 1);
      if (prevSlash > 8 && clean.length - prevSlash <= maxChars - 14) {
        tail = clean.slice(prevSlash);
      }
    }
  }
  if (!tail || tail.length > maxChars - 10) {
    const keepHead = Math.min(16, Math.max(8, Math.floor(maxChars * 0.34)));
    const keepTail = Math.max(12, maxChars - keepHead - 1);
    return `${clean.slice(0, keepHead)}…${clean.slice(-keepTail)}`;
  }
  const headLen = Math.max(8, maxChars - tail.length - 1);
  return `${clean.slice(0, headLen)}…${tail}`;
}

function getUrlInputFullValue(inp: HTMLInputElement | null): string {
  if (!inp) return '';
  if (document.activeElement === inp) return inp.value.trim();
  return (inp.dataset.fullUrl ?? inp.value ?? '').trim();
}

function setUrlInputFullValue(inp: HTMLInputElement | null, rawUrl: string): void {
  if (!inp) return;
  const clean = (rawUrl || '').trim();
  inp.dataset.fullUrl = clean;
  inp.title = clean;
  inp.value = document.activeElement === inp ? clean : formatMiddleEllipsisUrl(clean);
}

function updatePublishSubmitLockState(): void {
  const btnSubmit = document.getElementById('btn-submit-publish-moment') as HTMLButtonElement | null;
  const sfInp = document.getElementById('publish-moment-sf-url') as HTMLInputElement | null;
  if (sfInp) {
    if (publishLegacySfConflict) {
      sfInp.disabled = true;
      sfInp.placeholder = `Rename old Shutterfly album to "${publishLegacySfRenamedAlbum || `${publishMomentName} [All-Media]`}" above first...`;
    } else {
      sfInp.disabled = publishMomentCompleted;
      sfInp.placeholder = publishArchivedSfUrl
        ? `Paste NEW Shutterfly Album URL for "${publishMomentName}"...`
        : 'https://photos3.shutterfly.com/album/...';
    }
  }
  if (!btnSubmit || isSubmittingPublishMoment) return;
  if (publishMomentCompleted) {
    btnSubmit.disabled = false;
    btnSubmit.className = 'btn btn-green';
    btnSubmit.textContent = '✅ OK';
    return;
  }
  if (publishLegacySfConflict) {
    btnSubmit.disabled = true;
    btnSubmit.className = 'btn btn-outline';
    btnSubmit.textContent = '🔒 Rename Old Shutterfly Album First';
    btnSubmit.title = `Publishing stopped until the existing Shutterfly album is renamed to "${publishLegacySfRenamedAlbum || `${publishMomentName} [All-Media]`}"`;
  } else {
    btnSubmit.disabled = false;
    btnSubmit.className = 'btn btn-purple';
    btnSubmit.textContent = '✅ Record Publication';
    btnSubmit.title = '';
  }
}

function renderPublishShutterflyConflictGate(): void {
  const gateEl = document.getElementById('publish-shutterfly-conflict-gate');
  if (!gateEl) return;

  const renamedAlbum = publishLegacySfRenamedAlbum || `${publishMomentName} [All-Media]`;
  if (publishLegacySfConflict) {
    gateEl.style.display = 'block';
    gateEl.innerHTML = `
      <div style="padding: 0.75rem 0.9rem; border-radius: 8px; background: rgba(245, 158, 11, 0.12); border: 1.5px solid rgba(245, 158, 11, 0.65); display: flex; flex-direction: column; gap: 0.55rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <strong style="font-size: 0.82rem; color: #fde68a;">
            🛑 Publishing Stopped — Existing Shutterfly Link Detected
          </strong>
          <span class="badge badge-xs badge-amber font-mono">Action Required</span>
        </div>
        <div style="font-size: 0.75rem; color: #e2e8f0; line-height: 1.45;">
          <code>${escapeHtml(publishMomentName)}</code> already has an existing Shutterfly album${publishLegacyPubCount > 0 ? ` (${publishLegacyPubCount} prior All-Media photo${publishLegacyPubCount === 1 ? '' : 's'})` : ''}.
          Before publishing, rename the old Shutterfly album by appending <code>[All-Media]</code> so you can use <code>${escapeHtml(publishMomentName)}</code> for the new Album:
        </div>
        <div style="display: flex; flex-direction: column; gap: 0.4rem; padding: 0.5rem 0.65rem; border-radius: 6px; background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(148, 163, 184, 0.2); font-size: 0.73rem;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
            <span><strong>1. Rename old Shutterfly album to:</strong> <code style="color: #fcd34d; font-weight: 700;">${escapeHtml(renamedAlbum)}</code></span>
            <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
              <button type="button" class="btn btn-xs btn-outline" id="btn-copy-legacy-sf-rename">📋 Copy "${escapeHtml(renamedAlbum)}"</button>
              <a href="${escapeHtml(publishLegacySfUrl || 'https://photos.shutterfly.com/')}" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-amber" style="text-decoration: none;">🔗 Open Existing Shutterfly Album ↗</a>
            </div>
          </div>
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
            <span><strong>2. Create new Shutterfly album named:</strong> <code style="color: #86efac; font-weight: 700;">${escapeHtml(publishMomentName)}</code></span>
            <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
              <button type="button" class="btn btn-xs btn-outline" id="btn-copy-new-sf-album-name">📋 Copy "${escapeHtml(publishMomentName)}"</button>
              <a href="https://photos.shutterfly.com/" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-outline" style="text-decoration: none;">📷 Open Shutterfly ↗</a>
            </div>
          </div>
        </div>
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <span class="font-mono text-muted" style="font-size: 0.67rem;">Old URL: <code>${escapeHtml(publishLegacySfUrl)}</code> (will be archived under <code>${escapeHtml(renamedAlbum)}</code>)</span>
          <button type="button" class="btn btn-xs btn-green" id="btn-confirm-archive-legacy-sf" ${isArchivingLegacySf ? 'disabled' : ''}>
            ${isArchivingLegacySf ? 'Archiving Old Link...' : `✅ Confirm Old Album Renamed to "${escapeHtml(renamedAlbum)}" & Continue`}
          </button>
        </div>
      </div>
    `;

    gateEl.querySelector<HTMLButtonElement>('#btn-copy-legacy-sf-rename')?.addEventListener('click', e => {
      const btn = e.currentTarget as HTMLButtonElement;
      void navigator.clipboard?.writeText(renamedAlbum);
      const prev = btn.textContent || '';
      btn.textContent = '✓ Copied!';
      window.setTimeout(() => {
        btn.textContent = prev;
      }, 1800);
    });
    gateEl.querySelector<HTMLButtonElement>('#btn-copy-new-sf-album-name')?.addEventListener('click', e => {
      const btn = e.currentTarget as HTMLButtonElement;
      void navigator.clipboard?.writeText(publishMomentName);
      const prev = btn.textContent || '';
      btn.textContent = '✓ Copied!';
      window.setTimeout(() => {
        btn.textContent = prev;
      }, 1800);
    });
    gateEl.querySelector<HTMLButtonElement>('#btn-confirm-archive-legacy-sf')?.addEventListener('click', () => {
      void confirmArchiveLegacyShutterflyAlbum();
    });
    updatePublishSubmitLockState();
    return;
  }

  if (publishArchiveJustConfirmed && publishArchivedSfUrl) {
    gateEl.style.display = 'block';
    gateEl.innerHTML = `
      <div style="padding: 0.6rem 0.8rem; border-radius: 8px; background: rgba(16, 185, 129, 0.12); border: 1px solid rgba(16, 185, 129, 0.45); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; font-size: 0.74rem;">
        <span>
          ✅ Old Shutterfly album archived as <code>${escapeHtml(renamedAlbum)}</code>.
          Create the new Shutterfly album named <code style="color: #86efac; font-weight: 700;">${escapeHtml(publishMomentName)}</code> and paste its new URL below.
        </span>
        <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
          <button type="button" class="btn btn-xs btn-outline" id="btn-copy-confirmed-new-sf-name">📋 Copy "${escapeHtml(publishMomentName)}"</button>
          <a href="https://photos.shutterfly.com/" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-outline" style="text-decoration: none;">📷 Open Shutterfly ↗</a>
        </div>
      </div>
    `;
    gateEl.querySelector<HTMLButtonElement>('#btn-copy-confirmed-new-sf-name')?.addEventListener('click', e => {
      const btn = e.currentTarget as HTMLButtonElement;
      void navigator.clipboard?.writeText(publishMomentName);
      const prev = btn.textContent || '';
      btn.textContent = '✓ Copied!';
      window.setTimeout(() => {
        btn.textContent = prev;
      }, 1800);
    });
    updatePublishSubmitLockState();
    return;
  }

  gateEl.style.display = 'none';
  gateEl.innerHTML = '';
  updatePublishSubmitLockState();
}

async function confirmArchiveLegacyShutterflyAlbum(): Promise<void> {
  if (!publishMomentName || isArchivingLegacySf) return;
  const statusEl = document.getElementById('publish-moment-status');
  const sfInp = document.getElementById('publish-moment-sf-url') as HTMLInputElement | null;
  isArchivingLegacySf = true;
  renderPublishShutterflyConflictGate();

  try {
    const res = await fetch('/api/media/memories/archive-legacy-shutterfly', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moment_name: publishMomentName })
    });
    const data: ArchiveLegacyShutterflyResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    publishLegacySfConflict = false;
    publishArchivedSfUrl = data.archived_shutterfly_url || publishLegacySfUrl;
    publishLegacySfRenamedAlbum = data.archived_moment_name || publishLegacySfRenamedAlbum;
    publishArchiveJustConfirmed = true;
    setUrlInputFullValue(sfInp, '');
    syncPublishOpenLinks();
    renderPublishShutterflyConflictGate();
    if (sfInp) {
      sfInp.focus();
    }
    if (statusEl) {
      statusEl.style.display = 'none';
      statusEl.innerHTML = '';
    }
    deps.refreshMediaMetrics();
  } catch (err: any) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error archiving old Shutterfly link: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isArchivingLegacySf = false;
    renderPublishShutterflyConflictGate();
  }
}

function setPublishModalCompletedState(completed: boolean): void {
  publishMomentCompleted = completed;
  const btnCancel = document.getElementById('btn-cancel-publish-moment') as HTMLButtonElement | null;
  if (btnCancel) {
    btnCancel.style.display = completed ? 'none' : '';
    btnCancel.disabled = false;
  }
  updatePublishSubmitLockState();
}

export function closePublishMomentModal(): void {
  document.getElementById('modal-publish-moment')?.classList.remove('open');
}

function syncPublishOpenLinks(): void {
  const sfInp = document.getElementById('publish-moment-sf-url') as HTMLInputElement | null;
  const ytInp = document.getElementById('publish-moment-yt-url') as HTMLInputElement | null;
  const sfLink = document.getElementById('publish-sf-open-link') as HTMLAnchorElement | null;
  const ytLink = document.getElementById('publish-yt-open-link') as HTMLAnchorElement | null;
  if (sfLink) {
    const val = getUrlInputFullValue(sfInp);
    sfLink.href = /^https?:\/\//i.test(val) ? val : 'https://photos.shutterfly.com/';
  }
  if (ytLink) {
    const val = getUrlInputFullValue(ytInp);
    ytLink.href = /^https?:\/\//i.test(val) ? val : 'https://www.youtube.com/';
  }
}

function getPublishSelectedKey(): string {
  return publishMomentAssets
    .filter(a => publishSelectedAssetIds.has(a.asset_id))
    .map(a => a.asset_id)
    .join(',');
}

function isPublishCurationDirty(): boolean {
  return publishSkippedAssetIds.size > 0 || getPublishSelectedKey() !== publishInitialSelectedKey;
}

function resetPublishInitialTopSelection(): void {
  publishSelectedAssetIds.clear();
  publishSkippedAssetIds.clear();
  publishAutoPromotedIds.clear();
  const targetN = Math.min(9, publishMomentAssets.length);
  publishTargetBatchSize = targetN || 9;
  publishMomentAssets.slice(0, targetN).forEach(a => publishSelectedAssetIds.add(a.asset_id));
  publishInitialSelectedKey = getPublishSelectedKey();
}

function applyPublishAssetToggle(aid: string, nextChecked: boolean): void {
  if (!aid) return;
  const targetGoal = Math.min(9, publishMomentAssets.length);
  if (!nextChecked) {
    publishSelectedAssetIds.delete(aid);
    publishAutoPromotedIds.delete(aid);
    publishSkippedAssetIds.add(aid);
    // Propose next available asset(s) from the ranked queue to stay at target (9)
    for (const cand of publishMomentAssets) {
      if (publishSelectedAssetIds.size >= targetGoal) break;
      if (!publishSelectedAssetIds.has(cand.asset_id) && !publishSkippedAssetIds.has(cand.asset_id)) {
        publishSelectedAssetIds.add(cand.asset_id);
        publishAutoPromotedIds.add(cand.asset_id);
      }
    }
  } else {
    publishSkippedAssetIds.delete(aid);
    publishSelectedAssetIds.add(aid);
    // If restoring a higher-ranked asset pushed selection above 9, return the lowest-ranked auto-promoted item to standby queue
    while (publishSelectedAssetIds.size > targetGoal && publishAutoPromotedIds.size > 0) {
      let lowestPromotedId = '';
      for (let i = publishMomentAssets.length - 1; i >= 0; i--) {
        const candId = publishMomentAssets[i].asset_id;
        if (candId !== aid && publishAutoPromotedIds.has(candId) && publishSelectedAssetIds.has(candId)) {
          lowestPromotedId = candId;
          break;
        }
      }
      if (!lowestPromotedId) break;
      publishSelectedAssetIds.delete(lowestPromotedId);
      publishAutoPromotedIds.delete(lowestPromotedId);
    }
  }
  renderPublishMomentAssets();
}

function updatePublishMomentSelectionSummary(): void {
  const headingEl = document.getElementById('publish-moment-assets-heading');
  const pill = document.getElementById('publish-moment-selected-pill');
  const skippedPill = document.getElementById('publish-moment-skipped-pill');
  const queuePill = document.getElementById('publish-moment-queue-pill');
  const applyCurBtn = document.getElementById('btn-publish-apply-curation') as HTMLButtonElement | null;
  const breakdownEl = document.getElementById('publish-moment-breakdown');

  const selected = publishMomentAssets.filter(a => publishSelectedAssetIds.has(a.asset_id));
  const skippedCount = publishSkippedAssetIds.size;
  const standbyCount = publishMomentAssets.filter(
    a => !publishSelectedAssetIds.has(a.asset_id) && !publishSkippedAssetIds.has(a.asset_id)
  ).length;
  const targetGoal = Math.min(9, Math.max(0, publishMomentAssets.length - skippedCount));

  if (headingEl) {
    headingEl.textContent = `Curate Next Publishing Batch (Target: ${Math.min(9, publishMomentAssets.length || 9)} Assets)`;
  }
  const photosCnt = selected.filter(a => a.media_type !== 'video').length;
  const videosCnt = selected.filter(a => a.media_type === 'video').length;
  if (pill) {
    pill.textContent = `${selected.length}${targetGoal > 0 ? ` / ${targetGoal}` : ''} selected`;
  }
  if (skippedPill) {
    skippedPill.style.display = skippedCount > 0 ? 'inline-flex' : 'none';
    skippedPill.textContent = `⏭️ ${skippedCount} ➜ SkipPublishing`;
  }
  if (queuePill) {
    queuePill.style.display = standbyCount > 0 ? 'inline-flex' : 'none';
    queuePill.textContent = `⏳ ${standbyCount} in queue`;
  }
  if (applyCurBtn) {
    const dirty = isPublishCurationDirty();
    applyCurBtn.style.display = dirty && !publishMomentCompleted ? 'inline-flex' : 'none';
    applyCurBtn.disabled = isApplyingPublishCuration || isSubmittingPublishMoment;
    if (!isApplyingPublishCuration) {
      applyCurBtn.textContent =
        skippedCount > 0
          ? `✅ Apply Curation (${skippedCount} ➜ SkipPublishing)`
          : '🔄 Sync Selected to Pub. Rec';
    }
  }
  if (breakdownEl) {
    const skipSuffix = skippedCount > 0 ? ` · ⏭️ ${skippedCount} unselected ➜ SkipPublishing` : '';
    breakdownEl.textContent = selected.length
      ? `📷 ${photosCnt} Photo(s) → Shutterfly · 🎥 ${videosCnt} Video(s) → YouTube${skipSuffix}`
      : 'Select at least 1 asset to record';
  }
}

function registerPublishAssetsForPreview(assets: PublishMomentAssetItem[], momentName: string): void {
  assets.forEach(a => {
    const bytes = a.file_size_bytes || 0;
    candidateAssetMeta.set(a.asset_id, {
      asset_id: a.asset_id,
      filename: a.filename,
      original_filename: a.filename,
      camera_model: a.camera_model || 'Library',
      primary_owner: a.primary_owner || '',
      month: (a.date_created_utc || '').slice(0, 7),
      date_created_utc: a.date_created_utc || '',
      capture_timestamp: a.date_created_utc || '',
      file_size_bytes: bytes,
      bytes,
      file_size_mb: bytes / (1024 * 1024),
      score_normalized: a.score,
      score_quartile: 'Curated',
      assigned_moment: momentName,
      asset_tags: a.asset_tags,
      media_type: a.media_type,
      duration_sec: a.duration || 0,
      width: a.width || 0,
      height: a.height || 0,
      fps: 0
    });
  });
}

function renderPublishMomentAssets(): void {
  const listEl = document.getElementById('publish-moment-asset-list');
  if (!listEl) return;

  if (!publishMomentAssets.length) {
    listEl.innerHTML =
      '<div class="text-center text-muted" style="padding: 1rem;">No unpublished curated assets remain for this Moment.</div>';
    updatePublishMomentSelectionSummary();
    return;
  }

  const allAssetIds = publishMomentAssets.map(a => a.asset_id);
  const activeRows: Array<{ asset: PublishMomentAssetItem; idx: number }> = [];
  const standbyRows: Array<{ asset: PublishMomentAssetItem; idx: number }> = [];
  const keeperRankMap = new Map<string, number>();
  let kCounter = 0;
  publishMomentAssets.forEach(a => {
    if (publishSelectedAssetIds.has(a.asset_id)) {
      kCounter += 1;
      keeperRankMap.set(a.asset_id, kCounter);
    }
  });
  const targetDenom = Math.min(9, Math.max(1, publishMomentAssets.length - publishSkippedAssetIds.size));

  const filterBtn = document.getElementById('btn-publish-hide-unselected');
  if (filterBtn) {
    filterBtn.classList.toggle('btn-purple', publishFilterCuratedOnly);
    filterBtn.classList.toggle('btn-outline', !publishFilterCuratedOnly);
    filterBtn.textContent = publishFilterCuratedOnly
      ? `★ Curated Only (${publishSelectedAssetIds.size})`
      : '👁️ Curated Only';
  }

  publishMomentAssets.forEach((a, idx) => {
    if (publishFilterCuratedOnly && !publishSelectedAssetIds.has(a.asset_id)) {
      return;
    }
    if (publishSelectedAssetIds.has(a.asset_id) || publishSkippedAssetIds.has(a.asset_id)) {
      activeRows.push({ asset: a, idx });
    } else {
      standbyRows.push({ asset: a, idx });
    }
  });

  const renderRow = (a: PublishMomentAssetItem, idx: number, isStandby: boolean): string => {
    const checked = publishSelectedAssetIds.has(a.asset_id);
    const isSkipped = publishSkippedAssetIds.has(a.asset_id);
    const isPromoted = checked && publishAutoPromotedIds.has(a.asset_id);
    const kRank = keeperRankMap.get(a.asset_id) || 0;
    const rowCls = checked ? ' is-selected' : isSkipped ? ' is-skip-pending' : isStandby ? ' is-standby' : '';
    const keeperBadge = checked
      ? `<span class="badge badge-xs badge-green font-mono" style="font-weight: 700;">★ Keeper ${kRank}/${targetDenom}</span>`
      : '';
    const typeBadge =
      a.media_type === 'video'
        ? '<span class="badge badge-xs badge-purple font-mono">VIDEO</span>'
        : '<span class="badge badge-xs badge-green font-mono">PHOTO</span>';
    const localNote =
      a.local_files && a.local_files.length > 0
        ? `<span class="badge badge-xs badge-outline font-mono" title="Exported on LaCie: ${escapeHtml(a.local_files.join(', '))}">✓ LaCie</span>`
        : '<span class="badge badge-xs badge-amber font-mono" title="Not yet exported in LaCie Curated folder">Not exported</span>';
    const statusBadge = isSkipped
      ? '<span class="badge badge-xs badge-amber font-mono" title="Unselected — will move to Moments / SkipPublishing">⏭️ ➜ SkipPublishing</span>'
      : isPromoted
        ? '<span class="badge badge-xs badge-purple font-mono" title="Auto-promoted from queue to keep 9 selected">✨ Promoted</span>'
        : isStandby
          ? '<span class="badge badge-xs badge-outline font-mono" title="Waiting in queue — auto-promotes if an asset above is unselected">⏳ Queue</span>'
          : '';
    const tagsHtml =
      a.asset_tags && a.asset_tags.length > 0
        ? `<div style="display: flex; align-items: center; gap: 0.25rem; margin-top: 0.16rem; flex-wrap: wrap;">${a.asset_tags
          .map(
            t =>
              `<span class="badge badge-xs badge-outline font-mono" style="font-size: 0.6rem;">🏷️ ${escapeHtml(t.tag_value)}</span>`
          )
          .join('')}</div>`
        : '';
    return `
      <div class="publish-asset-row${rowCls}">
        <div class="publish-asset-left">
          <input type="checkbox" class="publish-asset-checkbox" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} style="cursor: pointer;" />
          <button type="button" class="disjoint-row-thumb-btn btn-preview-publish-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="Click to open Curation Lightbox (Space toggles selection)" style="width: 40px; height: 40px;">
            <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.filename)}" loading="lazy" />
          </button>
          <div style="min-width: 0; flex: 1;">
            <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              #${idx + 1} · ${escapeHtml(a.filename || a.asset_id)}
            </div>
            <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
              ${keeperBadge}
              ${typeBadge}
              <span class="font-mono text-amber" style="font-size: 0.69rem;">Score ${a.score.toFixed(4)}</span>
              ${localNote}
              ${statusBadge}
            </div>
            ${tagsHtml}
          </div>
        </div>
      </div>
    `;
  };

  const activeHtml = activeRows.map(r => renderRow(r.asset, r.idx, false)).join('');
  const standbyDivider =
    standbyRows.length > 0
      ? `<div class="publish-queue-divider">⏳ Next in Queue (${standbyRows.length} standby — next item auto-promotes when an asset above is unselected)</div>`
      : '';
  const standbyHtml = standbyRows.map(r => renderRow(r.asset, r.idx, true)).join('');

  listEl.innerHTML = `${activeHtml}${standbyDivider}${standbyHtml}`;

  listEl.querySelectorAll<HTMLInputElement>('.publish-asset-checkbox').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      applyPublishAssetToggle(aid, cb.checked);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-preview-publish-asset').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (!aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: allAssetIds,
        groupLabel: `${publishMomentName} · Publish Queue`,
        hideMarkRemoved: true,
        selectedIds: publishSelectedAssetIds,
        targetSelectionCount: Math.min(9, Math.max(1, publishMomentAssets.length - publishSkippedAssetIds.size)),
        defaultSort: 'score',
        onSelectionChange: (changedId, checked) => {
          applyPublishAssetToggle(changedId, checked);
        }
      });
    });
  });

  updatePublishMomentSelectionSummary();
}

async function applyPublishBatchCuration(showStatusBanner = true): Promise<boolean> {
  if (!publishMomentName || isApplyingPublishCuration) return false;
  const selIds = publishMomentAssets
    .filter(a => publishSelectedAssetIds.has(a.asset_id))
    .map(a => a.asset_id);
  const skipIds = Array.from(publishSkippedAssetIds);
  const statusEl = document.getElementById('publish-moment-status');
  const applyBtn = document.getElementById('btn-publish-apply-curation') as HTMLButtonElement | null;
  const summaryEl = document.getElementById('publish-moment-summary-banner');
  const stageBadgeEl = document.getElementById('publish-moment-stage-badge');
  const openFolderBtn = document.getElementById('btn-publish-open-folder') as HTMLButtonElement | null;

  isApplyingPublishCuration = true;
  if (applyBtn) {
    applyBtn.disabled = true;
    applyBtn.textContent = 'Applying...';
  }
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>${skipIds.length > 0
      ? `Moving ${skipIds.length} unselected asset(s) to SkipPublishing & syncing ${selIds.length} selected to Pub. Rec folder...`
      : `Syncing ${selIds.length} selected asset(s) to Publishing Recommendation folder...`
      }</span>`;
  }

  try {
    const res = await fetch('/api/media/memories/curate-publish-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: publishMomentName,
        selected_asset_ids: selIds,
        skip_publishing_asset_ids: skipIds
      })
    });
    const data: PublishMomentInfoResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return false;
    }

    if (stageBadgeEl && data.memory_stage) stageBadgeEl.textContent = data.memory_stage;
    if (openFolderBtn) openFolderBtn.disabled = !(data.pub_rec_dir_exists || data.curated_dir_exists);

    const prevSelectedOrder = new Set(selIds);
    publishMomentAssets = data.assets || [];
    registerPublishAssetsForPreview(publishMomentAssets, publishMomentName);
    publishSelectedAssetIds.clear();
    publishSkippedAssetIds.clear();
    publishAutoPromotedIds.clear();

    publishMomentAssets.forEach(a => {
      if (prevSelectedOrder.has(a.asset_id)) {
        publishSelectedAssetIds.add(a.asset_id);
      }
    });
    const goal = Math.min(9, publishMomentAssets.length);
    for (const a of publishMomentAssets) {
      if (publishSelectedAssetIds.size >= goal) break;
      publishSelectedAssetIds.add(a.asset_id);
    }
    publishInitialSelectedKey = getPublishSelectedKey();
    renderPublishMomentAssets();

    if (summaryEl) {
      const pubCount = data.published_count ?? 0;
      const curCount = data.curated_count ?? 0;
      const unpubCount = data.unpublished_count ?? 0;
      const syncInfo = data.pub_rec_sync;
      const syncNote = syncInfo?.synced
        ? ` · <span class="text-green">✓ Pub. Rec Synced (${syncInfo.expected_files?.length ?? 0} files)</span>`
        : '';
      summaryEl.innerHTML = `
        <span>
          <strong>${pubCount > 0 ? '🔄 Republish' : '✨ First Publish'}</strong> ·
          Curated: <strong>${curCount}</strong> ·
          Already Published: <strong>${pubCount}</strong> ·
          Remaining Queue: <strong>${unpubCount}</strong>${syncNote}
        </span>
      `;
    }

    if (statusEl && showStatusBanner) {
      const movedMsg =
        (data.skip_publishing_moved ?? 0) > 0
          ? `Moved <strong>${data.skip_publishing_moved}</strong> unselected asset(s) to <code>Moments / SkipPublishing</code> · `
          : '';
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-green">✅ ${movedMsg}Synced <strong>${publishSelectedAssetIds.size}</strong> curated asset(s) into Publishing Recommendation folder.</span>`;
    }
    void Promise.all([deps.fetchPlannerOverview(true, 'm'), deps.fetchMemoriesFolders()]);
    deps.refreshMediaMetrics();
    return true;
  } catch (err: any) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
    return false;
  } finally {
    isApplyingPublishCuration = false;
    updatePublishMomentSelectionSummary();
  }
}

export async function openCuratedFolderForPublish(
  momentName: string,
  folderKind: 'pub_rec' | 'curated' = 'pub_rec'
): Promise<void> {
  try {
    const res = await fetch('/api/media/memories/open-curated-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moment_name: momentName, folder_kind: folderKind })
    });
    const data = await res.json();
    if (!data.ok) {
      alert(`Could not open folder: ${data.error || 'Unknown error'}`);
    }
  } catch (err: any) {
    alert(`Error opening folder: ${err?.message || 'Unknown error'}`);
  }
}

export async function openPublishMomentModal(momentName: string): Promise<void> {
  const modal = document.getElementById('modal-publish-moment');
  const titleEl = document.getElementById('publish-moment-modal-title');
  const stageBadgeEl = document.getElementById('publish-moment-stage-badge');
  const summaryEl = document.getElementById('publish-moment-summary-banner');
  const folderBarEl = document.getElementById('publish-moment-folder-bar');
  const curatedDirEl = document.getElementById('publish-moment-curated-dir');
  const sfInp = document.getElementById('publish-moment-sf-url') as HTMLInputElement | null;
  const ytInp = document.getElementById('publish-moment-yt-url') as HTMLInputElement | null;
  const statusEl = document.getElementById('publish-moment-status');
  const openFolderBtn = document.getElementById('btn-publish-open-folder') as HTMLButtonElement | null;
  const exportBtn = document.getElementById('btn-publish-export-curated') as HTMLButtonElement | null;
  if (!modal) return;

  publishMomentName = momentName;
  publishMomentAssets = [];
  publishSelectedAssetIds.clear();
  publishSkippedAssetIds.clear();
  publishAutoPromotedIds.clear();
  publishInitialSelectedKey = '';
  publishTargetBatchSize = 9;
  publishFilterCuratedOnly = false;
  publishTagsDirty = false;
  publishLegacySfConflict = false;
  publishLegacySfUrl = '';
  publishLegacySfRenamedAlbum = `${momentName} [All-Media]`;
  publishLegacyPubCount = 0;
  publishArchivedSfUrl = '';
  publishArchiveJustConfirmed = false;
  isArchivingLegacySf = false;
  publishTagState.momentName = momentName;
  publishTagState.tags = [];
  publishTagState.removedTagValues.clear();
  publishTagState.lastSession = null;
  publishTagState.tagDbCounts = {};
  publishTagState.tagCatalogByCategory = {};
  publishTagState.activeQueriedTagKey = '';
  publishTagState.saveStatusMsg = '';
  publishTagState.isQueryOpen = false;
  publishTagState.queryData = null;
  setPublishModalCompletedState(false);
  renderPublishShutterflyConflictGate();

  if (titleEl) titleEl.textContent = `📢 Publish / Republish: ${momentName}`;
  if (stageBadgeEl) stageBadgeEl.textContent = '…';
  if (summaryEl) {
    summaryEl.innerHTML = '<div class="spinner-sm"></div><span>Loading curated assets and publication URLs...</span>';
  }
  if (folderBarEl) folderBarEl.style.display = 'none';
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.innerHTML = '';
  }
  renderPublishMomentAssets();
  deps.renderTaggingEngineCard(publishTagState);
  modal.classList.add('open');

  try {
    const params = new URLSearchParams({ moment_name: momentName });
    const [res, tagRes] = await Promise.all([
      fetch(`/api/media/memories/publish-info?${params.toString()}`),
      fetch(`/api/media/memories/moment-assets?${params.toString()}`).catch(() => null)
    ]);
    const data: PublishMomentInfoResponse = await res.json();
    if (!data.ok) {
      if (summaryEl) {
        summaryEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || 'Failed to load publish info')}</span>`;
      }
      return;
    }

    if (stageBadgeEl) stageBadgeEl.textContent = data.memory_stage || 'M400';
    publishLegacySfConflict = Boolean(data.legacy_shutterfly_conflict);
    publishLegacySfUrl = (data.legacy_shutterfly_url || '').trim();
    publishLegacySfRenamedAlbum = (data.legacy_shutterfly_renamed_album || `${momentName} [All-Media]`).trim();
    publishLegacyPubCount = data.legacy_published_count ?? 0;
    publishArchivedSfUrl = (data.archived_shutterfly_url || '').trim();
    setUrlInputFullValue(sfInp, publishLegacySfConflict ? '' : (data.shutterfly_url || ''));
    setUrlInputFullValue(ytInp, data.youtube_url || '');
    syncPublishOpenLinks();
    renderPublishShutterflyConflictGate();

    if (summaryEl) {
      const pubCount = data.published_count ?? 0;
      const curCount = data.curated_count ?? 0;
      const unpubCount = data.unpublished_count ?? 0;
      const isRepublish = pubCount > 0;
      const syncInfo = data.pub_rec_sync;
      const syncNote = syncInfo?.synced
        ? ` · <span class="text-green">✓ Pub. Rec Synced (${syncInfo.expected_files?.length ?? 0} files${syncInfo.copied ? `, +${syncInfo.copied} copied` : ''}${syncInfo.removed ? `, -${syncInfo.removed} removed` : ''})</span>`
        : syncInfo?.reason
          ? ` · <span class="text-amber">⚠️ ${escapeHtml(syncInfo.reason)}</span>`
          : '';
      summaryEl.innerHTML = `
        <span>
          <strong>${isRepublish ? '🔄 Republish' : '✨ First Publish'}</strong> ·
          Curated: <strong>${curCount}</strong> ·
          Already Published: <strong>${pubCount}</strong> ·
          Remaining Queue: <strong>${unpubCount}</strong>${syncNote}
        </span>
      `;
    }

    if (folderBarEl && curatedDirEl) {
      folderBarEl.style.display = 'flex';
      curatedDirEl.textContent = data.pub_rec_dir || data.curated_dir || '—';
      if (openFolderBtn) openFolderBtn.disabled = !(data.pub_rec_dir_exists || data.curated_dir_exists);
      const openCuratedBtn = document.getElementById('btn-publish-open-curated') as HTMLButtonElement | null;
      if (openCuratedBtn) openCuratedBtn.disabled = !data.curated_dir_exists;
      if (exportBtn) {
        exportBtn.textContent = data.curated_dir_exists ? '🔄 Re-export Curated [2]' : '📤 Export Curated [2]';
      }
    }

    publishMomentAssets = data.assets || [];
    registerPublishAssetsForPreview(publishMomentAssets, momentName);
    resetPublishInitialTopSelection();
    renderPublishMomentAssets();

    if (tagRes && tagRes.ok) {
      try {
        const tagData: MomentAssetsPreviewResponse = await tagRes.json();
        if (tagData.ok) {
          publishTagState.tagDbCounts = tagData.tag_db_counts || {};
          publishTagState.tagCatalogByCategory = tagData.tag_catalog_by_category || {};
          publishTagState.lastSession = tagData.last_tag_session ?? null;
          if (tagData.name_suggestion?.family_member_pool?.length) {
            publishTagState.familyPool = tagData.name_suggestion.family_member_pool;
          }
          publishTagState.tags = deps.buildTagListFromSuggestion(tagData.saved_tags, tagData.name_suggestion);
          // Ensure high-rated / published Moment has a Featured asset tag applied for v4 pipeline
          const hasFeaturedTag = publishTagState.tags.some(t => t.category === 'featured');
          if (!hasFeaturedTag) {
            publishTagState.tags.push({
              category: 'featured',
              tag_value: 'Featured Photos',
              include_in_name: false
            });
            publishTagsDirty = true;
          } else {
            publishTagsDirty = false;
          }
          deps.renderTaggingEngineCard(publishTagState);
        }
      } catch {
        // Non-fatal: publish workflow still succeeds if tag preview fails to parse
      }
    }
  } catch (err: any) {
    if (summaryEl) {
      summaryEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  }
}

async function submitPublishMoment(): Promise<void> {
  if (publishMomentCompleted) {
    closePublishMomentModal();
    return;
  }
  if (isSubmittingPublishMoment || !publishMomentName) return;

  const assetIds = publishMomentAssets
    .filter(a => publishSelectedAssetIds.has(a.asset_id))
    .map(a => a.asset_id);
  const skipIds = Array.from(publishSkippedAssetIds);
  const statusEl = document.getElementById('publish-moment-status');
  const btnCancel = document.getElementById('btn-cancel-publish-moment') as HTMLButtonElement | null;
  const btnSubmit = document.getElementById('btn-submit-publish-moment') as HTMLButtonElement | null;
  const sfInp = document.getElementById('publish-moment-sf-url') as HTMLInputElement | null;
  const ytInp = document.getElementById('publish-moment-yt-url') as HTMLInputElement | null;
  const accInp = document.getElementById('publish-moment-account') as HTMLInputElement | null;

  if (publishLegacySfConflict) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-amber">🛑 Publishing stopped: rename the existing Shutterfly album to <code>${escapeHtml(publishLegacySfRenamedAlbum || `${publishMomentName} [All-Media]`)}</code> and click confirm above before publishing.</span>`;
    }
    document.getElementById('publish-shutterfly-conflict-gate')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }

  const enteredSfUrl = getUrlInputFullValue(sfInp);
  if (
    enteredSfUrl &&
    publishArchivedSfUrl &&
    normalizeUrlForCompare(enteredSfUrl) === normalizeUrlForCompare(publishArchivedSfUrl)
  ) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">⚠️ That Shutterfly URL belongs to the archived <code>${escapeHtml(publishLegacySfRenamedAlbum || `${publishMomentName} [All-Media]`)}</code> album. Create a new Shutterfly album named <code>${escapeHtml(publishMomentName)}</code> and enter its new URL.</span>`;
    }
    sfInp?.focus();
    return;
  }

  if (!assetIds.length) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">⚠️ Select at least one asset to record as published.</span>';
    }
    return;
  }

  isSubmittingPublishMoment = true;
  if (btnCancel) btnCancel.disabled = true;
  if (btnSubmit) {
    btnSubmit.disabled = true;
    btnSubmit.textContent = 'Recording...';
  }
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>${skipIds.length > 0
      ? `Moving ${skipIds.length} unselected asset(s) to SkipPublishing, recording publication of ${assetIds.length} asset(s), & moving Moment to Published...`
      : `Recording publication of ${assetIds.length} asset(s) & moving <code>${escapeHtml(publishMomentName)}</code> from Curated ➜ Published...`
      }</span>`;
  }

  deps.beginApplePhotosSyncLock(`🍎 Publishing ${assetIds.length} asset(s) to Published/${publishMomentName}…`);
  let succeeded = false;
  try {
    if (publishTagsDirty && (publishTagState.tags.length > 0 || publishTagState.removedTagValues.size > 0)) {
      await deps.saveMomentTagsForState(publishTagState, false);
      const featTags = publishTagState.tags.filter(t => t.category === 'featured');
      if (featTags.length > 0 && assetIds.length > 0) {
        await fetch('/api/media/memories/tags/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            moment_name: publishMomentName,
            tags: featTags.map(t => ({ category: t.category, tag_value: t.tag_value, include_in_name: false })),
            asset_ids: assetIds,
            apply_to_folder_name: false,
            merge_existing: true,
            is_asset_level: true
          })
        });
      }
    }
    const res = await fetch('/api/media/memories/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: publishMomentName,
        asset_ids: assetIds,
        skip_publishing_asset_ids: skipIds,
        shutterfly_url: getUrlInputFullValue(sfInp) || null,
        youtube_url: getUrlInputFullValue(ytInp) || null,
        account: (accInp?.value || 'nickolay.cohen@gmail.com').trim() || 'nickolay.cohen@gmail.com'
      })
    });
    const data: PublishMomentResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (data.legacy_shutterfly_conflict) {
        publishLegacySfConflict = true;
        publishLegacySfUrl = (data.legacy_shutterfly_url || publishLegacySfUrl).trim();
        publishLegacySfRenamedAlbum = (
          data.legacy_shutterfly_renamed_album ||
          publishLegacySfRenamedAlbum ||
          `${publishMomentName} [All-Media]`
        ).trim();
        publishLegacyPubCount = data.legacy_published_count ?? publishLegacyPubCount;
        renderPublishShutterflyConflictGate();
      }
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    publishSkippedAssetIds.clear();
    deps.invalidateAllGroupingsCache(false);
    await Promise.all([
      deps.fetchPlannerOverview(true, 'm'),
      deps.fetchMemoriesFolders(),
      ...(deps.isModeGActive() ? [deps.fetchAllUnifiedGroupings(true)] : [])
    ]);
    deps.refreshMediaMetrics();

    if (statusEl) {
      const syncInfo = data.pub_rec_sync;
      const moveInfo = data.published_folder_move;
      const skipNote =
        (data.skip_publishing_moved ?? 0) > 0 ? ` · ${data.skip_publishing_moved} unselected ➜ SkipPublishing` : '';
      const moveNote = moveInfo
        ? moveInfo.curated_album_removed
          ? ` · Moved Curated ➜ ${moveInfo.target_album_path || `Published/${data.moment_name || publishMomentName}`}`
          : ` · Added to ${moveInfo.target_album_path || `Published/${data.moment_name || publishMomentName}`} (${moveInfo.remaining_in_curated ?? 0} remaining in Curated)`
        : '';
      const moveWarn = moveInfo?.photos_warning ? ` (⚠️ Photos note: ${moveInfo.photos_warning})` : '';
      const syncSuffix = syncInfo?.removed_folder
        ? ' · Pub. Rec folder removed (M500 complete)'
        : syncInfo?.synced
          ? ` · Pub. Rec folder updated (+${syncInfo.copied ?? 0} copied, -${syncInfo.removed ?? 0} removed)`
          : '';
      statusEl.style.display = 'flex';
      statusEl.style.alignItems = 'center';
      statusEl.style.justifyContent = 'space-between';
      statusEl.style.gap = '0.5rem';
      statusEl.style.flexWrap = 'wrap';
      const targetShareName = data.moment_name || publishMomentName;
      statusEl.innerHTML = `
        <span class="text-green">
          ✅ Recorded <strong>${data.inserted_count ?? 0}</strong> asset(s) for
          <code>${escapeHtml(targetShareName)}</code>
          (Stage: <strong>${escapeHtml(data.new_stage || 'M450')}</strong> · Total Published: ${data.total_published ?? 0}/${data.curated_total ?? 0}${escapeHtml(moveNote)}${escapeHtml(skipNote)}${escapeHtml(syncSuffix)}${escapeHtml(moveWarn)}).
        </span>
        <button type="button" class="btn btn-xs btn-purple" id="btn-publish-next-share">🤝 Next: Share Moment</button>
      `;
      document.getElementById('btn-publish-next-share')?.addEventListener('click', () => {
        void openShareMomentModal(targetShareName);
      });
    }
    succeeded = true;
  } catch (err: any) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    deps.cancelApplePhotosSyncLock();
    isSubmittingPublishMoment = false;
    setPublishModalCompletedState(succeeded);
  }
}


export function getPublishTagState(): PublishTagState | null {
  return publishTagState || null;
}

export function clearPublishTagsDirty(): void {
  publishTagsDirty = false;
}

let shareMomentName = '';
let shareParticipants: string[] = [];
let shareOthers: string[] = [];
let shareSelectedSet = new Set<string>();
let shareContactChannels: Record<string, { email?: string; phone?: string; whatsapp?: string; other_channel?: string }> = {};
let shareLinkUrl = '';
let shareCooldownBlocked = false;
let shareOnSavedCb: ((sharedWith: string[]) => void) | null = null;
let shareModalBound = false;

function formatShareChipLabel(name: string): string {
  const ch = shareContactChannels[name.toLowerCase()];
  if (ch?.email) return `${name} (${ch.email})`;
  return name;
}

function renderShareMomentChips(): void {
  const partEl = document.getElementById('share-moment-participants');
  const otherEl = document.getElementById('share-moment-others');

  const isSelected = (name: string) =>
    Array.from(shareSelectedSet).some(s => s.toLowerCase() === name.toLowerCase());
  const toggleName = (name: string) => {
    const existing = Array.from(shareSelectedSet).find(s => s.toLowerCase() === name.toLowerCase());
    if (existing) shareSelectedSet.delete(existing);
    else shareSelectedSet.add(name);
    renderShareMomentChips();
  };

  if (partEl) {
    partEl.innerHTML = !shareParticipants.length
      ? '<span class="text-muted font-mono" style="font-size: 0.7rem;">No participants tagged or recognized in this Moment yet.</span>'
      : shareParticipants
          .map(
            p =>
              `<button type="button" class="disjoint-target-chip${isSelected(p) ? ' active' : ' suggested'} btn-share-chip" data-name="${escapeHtml(p)}">${isSelected(p) ? '✓ ' : '+ '}${escapeHtml(formatShareChipLabel(p))}</button>`
          )
          .join('');
  }

  const customSelected = Array.from(shareSelectedSet).filter(
    s =>
      !shareParticipants.some(p => p.toLowerCase() === s.toLowerCase()) &&
      !shareOthers.some(o => o.toLowerCase() === s.toLowerCase())
  );
  const allOtherChips = [...shareOthers, ...customSelected];
  if (otherEl) {
    otherEl.innerHTML = !allOtherChips.length
      ? '<span class="text-muted font-mono" style="font-size: 0.7rem;">No additional subjects found — add one below.</span>'
      : allOtherChips
          .map(
            o =>
              `<button type="button" class="disjoint-target-chip${isSelected(o) ? ' active' : ''} btn-share-chip" data-name="${escapeHtml(o)}">${isSelected(o) ? '✓ ' : '+ '}${escapeHtml(formatShareChipLabel(o))}</button>`
          )
          .join('');
  }

  document.querySelectorAll<HTMLButtonElement>('#modal-share-moment .btn-share-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const nm = btn.dataset.name || '';
      if (nm) toggleName(nm);
    });
  });
}

export async function openShareMomentModal(
  momentName: string,
  onSaved?: (sharedWith: string[]) => void
): Promise<void> {
  shareMomentName = (momentName || '').trim();
  shareOnSavedCb = onSaved || null;
  if (!shareMomentName) return;

  const modal = document.getElementById('modal-share-moment');
  const titleEl = document.getElementById('share-moment-title');
  const linkBar = document.getElementById('share-moment-link-bar');
  const linkText = document.getElementById('share-moment-link-text');
  const statusEl = document.getElementById('share-moment-status');
  const customInp = document.getElementById('share-moment-custom-input') as HTMLInputElement | null;

  if (titleEl) titleEl.textContent = `🤝 Share Moment: ${shareMomentName}`;
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.textContent = '';
  }
  if (customInp) customInp.value = '';

  if (!shareModalBound) {
    shareModalBound = true;
    document.querySelectorAll<HTMLElement>('.btn-close-share-moment').forEach(b => {
      b.addEventListener('click', () => modal?.classList.remove('open'));
    });
    modal?.addEventListener('click', e => {
      if ((e.target as HTMLElement)?.id === 'modal-share-moment') {
        modal.classList.remove('open');
      }
    });
    const addCustom = () => {
      const val = (customInp?.value || '').replace(/\s+/g, ' ').trim();
      if (!val) return;
      if (!Array.from(shareSelectedSet).some(s => s.toLowerCase() === val.toLowerCase())) {
        shareSelectedSet.add(val);
      }
      if (customInp) customInp.value = '';
      renderShareMomentChips();
    };
    document.getElementById('btn-add-share-custom')?.addEventListener('click', addCustom);
    customInp?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addCustom();
      }
    });
    document.getElementById('btn-copy-share-link')?.addEventListener('click', async () => {
      const msg = shareLinkUrl ? `${shareMomentName}: ${shareLinkUrl}` : shareMomentName;
      try {
        await navigator.clipboard.writeText(msg);
        const btn = document.getElementById('btn-copy-share-link');
        if (btn) {
          btn.textContent = '✓ Copied';
          setTimeout(() => {
            btn.textContent = '📋 Copy Share Text';
          }, 1500);
        }
      } catch {
        // Clipboard permission unavailable
      }
    });
    const submitShare = async (sendNotif: boolean, forceSend = false) => {
      const saveBtn = document.getElementById('btn-save-share-moment') as HTMLButtonElement | null;
      const sendBtn = document.getElementById('btn-send-share-notification') as HTMLButtonElement | null;
      const msgInp = document.getElementById('share-moment-message') as HTMLTextAreaElement | null;
      if (saveBtn) saveBtn.disabled = true;
      if (sendBtn) sendBtn.disabled = true;
      try {
        const res = await fetch('/api/media/memories/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            moment_name: shareMomentName,
            shared_with: Array.from(shareSelectedSet),
            send_notification: sendNotif,
            force_send: forceSend,
            message: (msgInp?.value || '').trim()
          })
        });
        const d = await res.json();
        if (!res.ok || !d?.ok) {
          if (statusEl) {
            statusEl.style.display = 'block';
            statusEl.className = 'font-mono text-red';
            statusEl.textContent = `❌ ${d?.error || `HTTP ${res.status}`}`;
          }
          return;
        }
        shareOnSavedCb?.(d.shared_with || Array.from(shareSelectedSet));
        if (sendNotif) {
          const emails: string[] = Array.isArray(d.notified_emails) ? d.notified_emails : [];
          const missing: string[] = Array.isArray(d.missing_channels) ? d.missing_channels : [];
          if (d.mail_error || (!emails.length && missing.length)) {
            if (statusEl) {
              statusEl.style.display = 'block';
              statusEl.className = 'font-mono text-amber';
              const parts: string[] = ['✅ Saved recipients'];
              if (emails.length) parts.push(`📧 Drafted email to: ${emails.join(', ')}`);
              if (missing.length) parts.push(`⚠️ No email in [P] Contacts for: ${missing.join(', ')}`);
              if (d.mail_error) parts.push(`⚠️ Mail.app: ${d.mail_error}`);
              statusEl.textContent = parts.join(' · ');
            }
            return;
          }
        }
        modal?.classList.remove('open');
      } catch (err: any) {
        if (statusEl) {
          statusEl.style.display = 'block';
          statusEl.className = 'font-mono text-red';
          statusEl.textContent = `❌ ${err?.message || 'Network error'}`;
        }
      } finally {
        if (saveBtn) saveBtn.disabled = false;
        if (sendBtn) sendBtn.disabled = false;
      }
    };
    document.getElementById('btn-save-share-moment')?.addEventListener('click', () => void submitShare(false));
    document.getElementById('btn-send-share-notification')?.addEventListener('click', e => {
      const force = Boolean(e.ctrlKey || e.metaKey);
      if (shareCooldownBlocked && !force) return;
      void submitShare(true, force);
    });
  }

  modal?.classList.add('open');

  try {
    const res = await fetch(`/api/media/memories/share-suggestions?moment_name=${encodeURIComponent(shareMomentName)}`);
    const data = await res.json();
    shareParticipants = Array.isArray(data?.participants) ? data.participants : [];
    shareOthers = Array.isArray(data?.other_subjects) ? data.other_subjects : [];
    shareContactChannels = data?.contact_channels && typeof data.contact_channels === 'object' ? data.contact_channels : {};
    const existingShared: string[] = Array.isArray(data?.shared_with) ? data.shared_with : [];
    // First suggestion: if not shared yet, pre-select participants in the Moment
    shareSelectedSet = new Set(existingShared.length ? existingShared : shareParticipants);
    shareLinkUrl = (data?.shutterfly_url || data?.youtube_url || '').trim();
    const msgInp = document.getElementById('share-moment-message') as HTMLTextAreaElement | null;
    if (msgInp) {
      const lines = [`Hi! Here are the photos from "${shareMomentName}":`];
      if (data?.shutterfly_url) lines.push(`Shutterfly: ${data.shutterfly_url}`);
      if (data?.youtube_url) lines.push(`YouTube: ${data.youtube_url}`);
      msgInp.value = lines.join('\n');
    }
    if (linkBar && linkText) {
      if (shareLinkUrl) {
        linkBar.style.display = 'flex';
        linkText.textContent = shareLinkUrl;
      } else {
        linkBar.style.display = 'none';
      }
    }
    shareCooldownBlocked = Boolean(data?.recent_share_blocked);
    const sendBtnInit = document.getElementById('btn-send-share-notification') as HTMLButtonElement | null;
    if (sendBtnInit) {
      sendBtnInit.disabled = false;
      sendBtnInit.style.opacity = shareCooldownBlocked ? '0.45' : '';
      sendBtnInit.classList.toggle('btn-purple', !shareCooldownBlocked);
      sendBtnInit.classList.toggle('btn-outline', shareCooldownBlocked);
      sendBtnInit.title = shareCooldownBlocked
        ? `Already shared on ${(data?.last_shared_at_utc || '').slice(0, 10)} — Ctrl+Click to override and send anyway`
        : 'Save recipients and send email notification';
    }
    if (statusEl && shareCooldownBlocked) {
      const sentDt = (data?.last_shared_at_utc || '').slice(0, 10);
      const daysRem = data?.days_until_next_share ?? 30;
      const prevEmails: string[] = Array.isArray(data?.recent_share_emails) ? data.recent_share_emails : [];
      statusEl.style.display = 'block';
      statusEl.className = 'font-mono text-amber';
      statusEl.textContent = `⏳ Already shared on ${sentDt}${prevEmails.length ? ` (${prevEmails.join(', ')})` : ''} — email submit greyed out for ${daysRem} more day(s) (Ctrl+Click to send anyway).`;
    }
    renderShareMomentChips();
  } catch {
    shareParticipants = [];
    shareOthers = [];
    shareSelectedSet = new Set();
    renderShareMomentChips();
  }
}
