import type { CreateMomentResponse, MemoriesFoldersResponse } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';

export interface CreateMomentModalDeps {
  getActivePlannerModeView: () => string;
  getMemoriesFoldersData: () => MemoriesFoldersResponse | null;
  beginApplePhotosSyncLock: (msg?: string) => void;
  cancelApplePhotosSyncLock: () => void;
  finishApplePhotosActionSyncLock: (msg: string) => void;
  clearClusterSelection: (folder: string) => void;
  applyOptimisticClusterRemoval: (removedIds: Set<string>) => void;
  refreshModeMFull: () => Promise<void>;
  invalidateAllGroupingsCache: (clearData?: boolean) => void;
  fetchAllUnifiedGroupings: (force?: boolean) => Promise<void>;
}

interface CreateMomentContext {
  sourceClusterFolder?: string;
  uniqueAssetIds: string[];
  allAssetIds: string[];
  duplicateCount: number;
}

let deps!: CreateMomentModalDeps;
let createMomentCtx: CreateMomentContext = { uniqueAssetIds: [], allAssetIds: [], duplicateCount: 0 };
let isSubmittingCreateMoment = false;
let createMomentCompleted = false;
let createMomentCheckTimer: number | null = null;

export function setupCreateMomentModal(initDeps: CreateMomentModalDeps): void {
  deps = initDeps;
  document.getElementById('btn-open-create-moment-header')?.addEventListener('click', () => {
    openCreateMomentModal();
  });
  document.querySelectorAll<HTMLElement>('.btn-close-create-moment-modal').forEach(btn => {
    btn.addEventListener('click', () => closeCreateMomentModal());
  });
  document.getElementById('modal-create-moment')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'modal-create-moment') {
      closeCreateMomentModal();
    }
  });
  const cmNameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const cmParentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  if (cmNameInput) {
    cmNameInput.addEventListener('input', () => {
      updateCreateMomentTargetPath();
      if (createMomentCheckTimer !== null) window.clearTimeout(createMomentCheckTimer);
      createMomentCheckTimer = window.setTimeout(() => {
        void checkExistingMemoriesMatch(cmNameInput.value.trim());
      }, 180);
    });
  }
  if (cmParentSelect) {
    cmParentSelect.addEventListener('change', () => {
      updateCreateMomentTargetPath();
    });
  }
  document.getElementById('create-moment-exclude-dups')?.addEventListener('change', () => updateCreateMomentAssetsUI());
  document.getElementById('create-moment-ignore-dups')?.addEventListener('change', () => updateCreateMomentAssetsUI());
  document.getElementById('create-moment-empty-only')?.addEventListener('change', () => updateCreateMomentAssetsUI());
  document.getElementById('btn-submit-create-moment')?.addEventListener('click', () => {
    void submitCreateMoment();
  });
}

export function openCreateMomentModal(opts?: {
  prefillName?: string;
  parentFolder?: string;
  sourceClusterFolder?: string;
  uniqueAssetIds?: string[];
  allAssetIds?: string[];
  duplicateCount?: number;
}): void {
  const modal = document.getElementById('modal-create-moment');
  if (!modal) return;

  const nameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const parentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  const statusEl = document.getElementById('create-moment-status');
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  const ignoreDupsCb = document.getElementById('create-moment-ignore-dups') as HTMLInputElement | null;
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;

  createMomentCtx = {
    sourceClusterFolder: opts?.sourceClusterFolder,
    uniqueAssetIds: opts?.uniqueAssetIds || [],
    allAssetIds: opts?.allAssetIds || [],
    duplicateCount: opts?.duplicateCount || 0
  };

  if (parentSelect) {
    const desired = opts?.parentFolder || 'Moments';
    const hasOption = Array.from(parentSelect.options).some(o => o.value === desired);
    if (!hasOption && desired) {
      const opt = document.createElement('option');
      opt.value = desired;
      opt.textContent = desired;
      parentSelect.appendChild(opt);
    }
    parentSelect.value = desired;
  }

  if (nameInput) {
    nameInput.value = opts?.prefillName ?? '';
  }
  if (excludeDupsCb) excludeDupsCb.checked = true;
  if (ignoreDupsCb) ignoreDupsCb.checked = true;
  if (emptyOnlyCb) emptyOnlyCb.checked = false;
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.innerHTML = '';
  }

  updateCreateMomentTargetPath();
  updateCreateMomentAssetsUI();
  setCreateMomentModalCompletedState(false);
  modal.classList.add('open');
  void checkExistingMemoriesMatch((nameInput?.value || '').trim());
  window.setTimeout(() => nameInput?.focus(), 40);
}

function setCreateMomentModalCompletedState(completed: boolean): void {
  createMomentCompleted = completed;
  const btnCancel = document.getElementById('btn-cancel-create-moment') as HTMLButtonElement | null;
  const btnSubmit = document.getElementById('btn-submit-create-moment') as HTMLButtonElement | null;
  if (btnCancel) {
    btnCancel.style.display = completed ? 'none' : '';
    btnCancel.disabled = false;
  }
  if (btnSubmit) {
    btnSubmit.disabled = false;
    if (completed) {
      btnSubmit.className = 'btn btn-green';
      btnSubmit.textContent = '✅ OK';
    } else {
      btnSubmit.className = 'btn btn-purple';
      btnSubmit.textContent = '🍎 Apply Moment via AppleScript';
    }
  }
}


export function closeCreateMomentModal(): void {
  document.getElementById('modal-create-moment')?.classList.remove('open');
}

function updateCreateMomentTargetPath(): void {
  const nameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const parentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  const pathEl = document.getElementById('create-moment-target-path');
  if (!pathEl) return;
  const p = (parentSelect?.value || 'Moments').trim();
  const n = (nameInput?.value || '<Moment Name>').trim() || '<Moment Name>';
  pathEl.textContent =
    p === 'Media Organizer on LaCie' ? `Path: ${p}/${n}` : `Path: Media Organizer on LaCie/${p}/${n}`;
}

function getSelectedAssetIdsForCreateMoment(): string[] {
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  if (emptyOnlyCb?.checked) return [];
  if (excludeDupsCb?.checked) return createMomentCtx.uniqueAssetIds;
  return createMomentCtx.allAssetIds;
}

function getExcludedDuplicateIdsForCreateMoment(): string[] {
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  const ignoreDupsCb = document.getElementById('create-moment-ignore-dups') as HTMLInputElement | null;
  if (emptyOnlyCb?.checked || !excludeDupsCb?.checked || !ignoreDupsCb?.checked) return [];
  const uniqueSet = new Set(createMomentCtx.uniqueAssetIds);
  return createMomentCtx.allAssetIds.filter(id => !uniqueSet.has(id));
}

function updateCreateMomentAssetsUI(): void {
  const box = document.getElementById('create-moment-assets-box');
  const summaryEl = document.getElementById('create-moment-cluster-summary');
  const countPill = document.getElementById('create-moment-asset-count-pill');
  const dupLabel = document.getElementById('create-moment-exclude-dups-label');
  const excludeDupsCb = document.getElementById('create-moment-exclude-dups') as HTMLInputElement | null;
  const ignoreDupsRow = document.getElementById('create-moment-ignore-dups-row');
  const ignoreDupsCb = document.getElementById('create-moment-ignore-dups') as HTMLInputElement | null;
  const ignoreDupsLabel = document.getElementById('create-moment-ignore-dups-label');
  const emptyOnlyCb = document.getElementById('create-moment-empty-only') as HTMLInputElement | null;
  if (!box) return;

  if (!createMomentCtx.allAssetIds.length) {
    box.style.display = 'none';
    return;
  }

  box.style.display = 'block';
  const totalCount = createMomentCtx.allAssetIds.length;
  const uniqueCount = createMomentCtx.uniqueAssetIds.length;
  const dupCount = Math.max(createMomentCtx.duplicateCount, totalCount - uniqueCount);

  if (summaryEl) {
    summaryEl.textContent = createMomentCtx.sourceClusterFolder
      ? `Cluster: ${createMomentCtx.sourceClusterFolder} (${uniqueCount} unique / ${totalCount} total)`
      : `${uniqueCount} unique / ${totalCount} selected assets`;
  }
  if (dupLabel) {
    dupLabel.textContent =
      dupCount > 0
        ? `Exclude ${dupCount} duplicate-flagged asset(s) (add ${uniqueCount} unique only)`
        : `All ${totalCount} asset(s) are unique`;
  }
  if (excludeDupsCb) {
    excludeDupsCb.disabled = Boolean(emptyOnlyCb?.checked);
  }
  if (ignoreDupsRow) {
    const showIgnore = dupCount > 0 && Boolean(excludeDupsCb?.checked) && !emptyOnlyCb?.checked;
    ignoreDupsRow.style.display = showIgnore ? 'flex' : 'none';
    if (ignoreDupsCb) ignoreDupsCb.disabled = !showIgnore;
    if (ignoreDupsLabel) {
      ignoreDupsLabel.textContent = `Also move ${dupCount} excluded duplicate(s) to Apple Photos Ignore album`;
    }
  }

  const willAdd = getSelectedAssetIdsForCreateMoment().length;
  if (countPill) {
    countPill.textContent = willAdd > 0 ? `+${willAdd} asset${willAdd === 1 ? '' : 's'}` : '0 assets (empty album)';
  }
}

async function checkExistingMemoriesMatch(query: string): Promise<void> {
  const hintEl = document.getElementById('create-moment-existing-hint');
  if (!hintEl) return;

  const q = query.trim();
  if (!q) {
    const mfData = deps.getMemoriesFoldersData();
    const sampleCount = mfData?.scope_counts?.moments ?? mfData?.total ?? 0;
    hintEl.innerHTML = `Type a Moment name to match against <strong>${sampleCount}</strong> synced Moments folders in <code>media_organizer.db</code> (no Apple Photos DB query).`;
    return;
  }

  try {
    const params = new URLSearchParams({ scope: 'moments', q, limit: '8' });
    const res = await fetch(`/api/media/memories/folders?${params.toString()}`);
    const data: MemoriesFoldersResponse = await res.json();
    const matches = data.items || [];
    const exactMatch = matches.find(m => m.album_name.toLowerCase() === q.toLowerCase());

    if (exactMatch) {
      hintEl.innerHTML = `
        <span class="text-amber">
          ⚠️ Existing folder match in <code>media_organizer.db</code>:
          <strong>${escapeHtml(exactMatch.full_path)}</strong> (${exactMatch.asset_count} assets)
        </span>
      `;
    } else if (matches.length > 0) {
      const chips = matches
        .slice(0, 4)
        .map(
          m =>
            `<button type="button" class="create-moment-match-chip" data-pick-moment="${escapeHtml(m.album_name)}" title="${escapeHtml(m.full_path)}">${escapeHtml(m.album_name)} (${m.asset_count})</button>`
        )
        .join(' ');
      hintEl.innerHTML = `
        <div style="display:flex; align-items:center; gap:0.35rem; flex-wrap:wrap;">
          <span class="text-muted">Similar synced folders:</span> ${chips}
        </div>
      `;
      hintEl.querySelectorAll<HTMLElement>('[data-pick-moment]').forEach(chip => {
        chip.addEventListener('click', () => {
          const inp = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
          if (inp && chip.dataset.pickMoment) {
            inp.value = chip.dataset.pickMoment;
            updateCreateMomentTargetPath();
            void checkExistingMemoriesMatch(inp.value);
          }
        });
      });
    } else {
      hintEl.innerHTML = `<span class="text-green">✨ New Moment — no existing album named "<strong>${escapeHtml(q)}</strong>" found in <code>media_organizer.db</code>.</span>`;
    }
  } catch {
    // non-fatal hint check
  }
}


async function submitCreateMoment(): Promise<void> {
  if (createMomentCompleted) {
    closeCreateMomentModal();
    return;
  }
  if (isSubmittingCreateMoment) return;
  const nameInput = document.getElementById('create-moment-name-input') as HTMLInputElement | null;
  const parentSelect = document.getElementById('create-moment-parent-select') as HTMLSelectElement | null;
  const allowExistingCb = document.getElementById('create-moment-allow-existing') as HTMLInputElement | null;
  const statusEl = document.getElementById('create-moment-status');
  const btnCancel = document.getElementById('btn-cancel-create-moment') as HTMLButtonElement | null;
  const btnSubmit = document.getElementById('btn-submit-create-moment') as HTMLButtonElement | null;

  const momentName = (nameInput?.value || '').trim();
  const parentFolder = (parentSelect?.value || 'Moments').trim() || 'Moments';
  const allowExisting = allowExistingCb ? allowExistingCb.checked : true;
  const assetIds = getSelectedAssetIdsForCreateMoment();
  const ignoreAssetIds = getExcludedDuplicateIdsForCreateMoment();

  if (!momentName) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">⚠️ Please enter a Moment album name.</span>';
    }
    nameInput?.focus();
    return;
  }

  isSubmittingCreateMoment = true;
  if (btnCancel) btnCancel.disabled = true;
  if (btnSubmit) {
    btnSubmit.disabled = true;
    btnSubmit.textContent = 'Running AppleScript...';
  }
  deps.beginApplePhotosSyncLock(`🍎 Updating Apple Photos (${momentName}) — UI paused until sync…`);
  if (statusEl) {
    statusEl.style.display = 'flex';
    const ignNote = ignoreAssetIds.length ? ` and moving ${ignoreAssetIds.length} duplicate(s) to Ignore` : '';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>Applying Moment <code>${escapeHtml(momentName)}</code> in Apple Photos via AppleScript${assetIds.length ? ` and adding ${assetIds.length} asset(s)` : ''}${escapeHtml(ignNote)}...</span>`;
  }

  let succeeded = false;
  try {
    const res = await fetch('/api/media/memories/create-moment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: momentName,
        parent_folder: parentFolder,
        asset_ids: assetIds,
        ignore_asset_ids: ignoreAssetIds,
        allow_existing: allowExisting
      })
    });
    const data: CreateMomentResponse = await res.json();

    if (!res.ok || !data.ok) {
      deps.cancelApplePhotosSyncLock();
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    // Clear selection and immediately update UI cluster list while authoritative DB refresh runs
    if (createMomentCtx.sourceClusterFolder) {
      deps.clearClusterSelection(createMomentCtx.sourceClusterFolder);
    }
    deps.applyOptimisticClusterRemoval(new Set([...assetIds, ...ignoreAssetIds]));

    await deps.refreshModeMFull();
    deps.invalidateAllGroupingsCache(false);
    if (deps.getActivePlannerModeView() === 'g') {
      await deps.fetchAllUnifiedGroupings(true);
    }
    closeCreateMomentModal();
    if ((data as any).library_target === 'organizer') {
      deps.cancelApplePhotosSyncLock();
    } else {
      deps.finishApplePhotosActionSyncLock(
        `⏳ Apple Photos updated (${momentName}) — awaiting Background DB Copy & Sync Service refresh to re-enable UI & reload browser…`
      );
    }
    succeeded = true;
  } catch (err: any) {
    console.error('Error creating Moment via AppleScript:', err);
    deps.cancelApplePhotosSyncLock();
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isSubmittingCreateMoment = false;
    setCreateMomentModalCompletedState(succeeded);
  }
}

