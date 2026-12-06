import type {
  CreateSubeventResponse,
  MomentTagItem,
  RemoveMomentAssetsResponse,
  SubeventSectionAssetItem,
  SubeventSuggestionSection,
  SubeventSuggestionsResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml, formatDuration } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

interface SubeventTagState {
  tags: MomentTagItem[];
  [key: string]: any;
}

export interface SplitSubeventsDeps {
  createEmptyTaggingState: (mountId: string, title: string, readOnly: boolean, getAssetIds: () => string[]) => SubeventTagState;
  renderTaggingEngineCard: (state: any) => void;
  addTagToEngineState: (state: any, category: MomentTagItem['category'], value: string, includeInName?: boolean) => void;
  composeMomentNameFromTags: (tags: MomentTagItem[], fallback: string) => string;
  computeExpectedCuratedStats: (poolTotal: number) => { expected: number; lnRaw: number };
  openResolveDisjointModal: (
    momentName: string,
    suggestedTarget?: string,
    options?: { assetIds?: string[]; isUnassignedCluster?: boolean; isHistoricalMoment?: boolean; isCurateM200?: boolean }
  ) => Promise<void>;
  refreshGroupings: () => void;
  refreshMediaMetrics: () => void;
  invalidateAndRefreshAfterSubeventChange: (clearSelected: boolean) => Promise<void>;
  beginApplePhotosSyncLock: (msg: string) => void;
  finishApplePhotosSyncLock: (msg: string) => void;
  cancelApplePhotosSyncLock: () => void;
}

let deps!: SplitSubeventsDeps;
let splitSubeventsParentMoment = '';
let splitSubeventsGranularity: 'auto' | '1h' | '4h' | 'day' = 'auto';
let splitSubeventsData: SubeventSuggestionsResponse | null = null;
const splitSubeventsActiveSectionIds = new Set<string>();
const splitSubeventsSelectedAssetIds = new Set<string>();
let splitSubeventsNameManuallyEdited = false;
let splitSubeventsLastAutoName = '';
let splitSubeventsSearchQuery = '';
let splitSubeventsAssignedFilter: 'all' | 'unassigned' | 'assigned' = 'all';
let isSubmittingCreateSubevent = false;
let subeventTagState!: SubeventTagState;

export function setupSplitSubeventsModal(initDeps: SplitSubeventsDeps): void {
  deps = initDeps;
  subeventTagState = deps.createEmptyTaggingState(
    'split-subevents-tagging-mount',
    '🏷️ Subevent Tagging & Naming Engine (Inherits When / People from Parent)',
    false,
    () => Array.from(splitSubeventsSelectedAssetIds)
  );
  subeventTagState.hideSaveUseBtn = true;
  subeventTagState.onTagsChanged = () => {
    const nameInp = document.getElementById('split-subevents-name-input') as HTMLInputElement | null;
    const curVal = (nameInp?.value || '').trim();
    if (!splitSubeventsNameManuallyEdited || curVal === '' || curVal === splitSubeventsLastAutoName) {
      const composed = deps.composeMomentNameFromTags(subeventTagState.tags, '');
      if (nameInp && composed) {
        nameInp.value = composed;
        splitSubeventsLastAutoName = composed;
      }
    }
  };

  document.querySelectorAll('.btn-close-split-subevents-modal').forEach(btn => {
    btn.addEventListener('click', closeSplitSubeventsModal);
  });
  document.getElementById('modal-split-subevents')?.addEventListener('click', e => {
    if ((e.target as HTMLElement)?.id === 'modal-split-subevents') {
      closeSplitSubeventsModal();
    }
  });
  document.querySelectorAll<HTMLButtonElement>('.subevent-granularity-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const gVal = (btn.dataset.subGran || 'auto') as 'auto' | '1h' | '4h' | 'day';
      splitSubeventsGranularity = gVal;
      document.querySelectorAll<HTMLButtonElement>('.subevent-granularity-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.subGran === gVal);
      });
      if (splitSubeventsParentMoment) {
        void loadSplitSubeventsSuggestions(splitSubeventsParentMoment, gVal);
      }
    });
  });
  document.getElementById('split-subevents-name-input')?.addEventListener('input', e => {
    const curVal = ((e.target as HTMLInputElement)?.value || '').trim();
    splitSubeventsNameManuallyEdited = curVal !== '' && curVal !== splitSubeventsLastAutoName;
  });
  document.getElementById('split-subevents-name-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void submitCreateSubevent();
    }
  });
  const subSearchInp = document.getElementById('split-subevents-search-input') as HTMLInputElement | null;
  const subClearBtn = document.getElementById('btn-split-subevents-clear-search') as HTMLButtonElement | null;
  subSearchInp?.addEventListener('input', () => {
    splitSubeventsSearchQuery = (subSearchInp.value || '').trim();
    renderSplitSubeventsModalContent();
  });
  subClearBtn?.addEventListener('click', () => {
    if (subSearchInp) subSearchInp.value = '';
    splitSubeventsSearchQuery = '';
    renderSplitSubeventsModalContent();
    subSearchInp?.focus();
  });
  document.querySelectorAll<HTMLButtonElement>('.subevent-assigned-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const fVal = (btn.dataset.subAssign || 'all') as 'all' | 'unassigned' | 'assigned';
      splitSubeventsAssignedFilter = fVal;
      document.querySelectorAll<HTMLButtonElement>('.subevent-assigned-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.subAssign === fVal);
      });
      renderSplitSubeventsModalContent();
    });
  });
  const cancelBuilderHandler = () => {
    splitSubeventsActiveSectionIds.clear();
    splitSubeventsSelectedAssetIds.clear();
    renderSplitSubeventsModalContent();
  };
  document.getElementById('btn-cancel-subevent-builder')?.addEventListener('click', cancelBuilderHandler);
  document.getElementById('btn-cancel-subevent-builder-x')?.addEventListener('click', cancelBuilderHandler);
  document.getElementById('btn-submit-create-subevent')?.addEventListener('click', () => {
    void submitCreateSubevent();
  });
  document.getElementById('btn-remove-selected-from-umbrella')?.addEventListener('click', () => {
    void removeAssetsFromUmbrellaInSplitModal(Array.from(splitSubeventsSelectedAssetIds));
  });
  document.getElementById('btn-remove-umbrella-album')?.addEventListener('click', () => {
    if (!splitSubeventsData?.moment_name) return;
    const btn = document.getElementById('btn-remove-umbrella-album') as HTMLButtonElement | null;
    void removeSplitUmbrellaAlbum(splitSubeventsData.moment_name, btn);
  });
}

// ==========================================================================
// Split Subevents Modal (Location / Timestamp Subgroupings + Scoring + Builder)
// ==========================================================================

function closeSplitSubeventsModal(): void {
  document.getElementById('modal-split-subevents')?.classList.remove('open');
}

export async function openSplitSubeventsModal(momentName: string): Promise<void> {
  const mClean = (momentName || '').trim();
  if (!mClean) return;
  splitSubeventsParentMoment = mClean;
  splitSubeventsGranularity = 'auto';
  splitSubeventsData = null;
  splitSubeventsActiveSectionIds.clear();
  splitSubeventsSelectedAssetIds.clear();
  splitSubeventsNameManuallyEdited = false;
  splitSubeventsLastAutoName = '';
  splitSubeventsSearchQuery = '';
  splitSubeventsAssignedFilter = 'all';

  const modal = document.getElementById('modal-split-subevents');
  const titleEl = document.getElementById('split-subevents-modal-title');
  const badgeEl = document.getElementById('split-subevents-badge');
  const listEl = document.getElementById('split-subevents-sections-list');
  const builderEl = document.getElementById('split-subevents-builder-panel');
  const statusEl = document.getElementById('split-subevents-status');
  const searchInp = document.getElementById('split-subevents-search-input') as HTMLInputElement | null;
  const clearBtn = document.getElementById('btn-split-subevents-clear-search') as HTMLButtonElement | null;
  const searchCountPill = document.getElementById('split-subevents-search-count-pill');

  if (searchInp) searchInp.value = '';
  if (clearBtn) clearBtn.style.display = 'none';
  if (searchCountPill) {
    searchCountPill.style.display = 'none';
    searchCountPill.textContent = '';
  }

  if (titleEl) titleEl.textContent = `🌿 Split Subevents — ${mClean}`;
  if (badgeEl) badgeEl.textContent = 'loading...';
  if (listEl) listEl.innerHTML = '';
  if (builderEl) builderEl.style.display = 'none';
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.innerHTML = '';
  }
  document.querySelectorAll<HTMLButtonElement>('.subevent-granularity-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.subGran === 'auto');
  });
  document.querySelectorAll<HTMLButtonElement>('.subevent-assigned-filter-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.subAssign === 'all');
  });

  modal?.classList.add('open');
  await loadSplitSubeventsSuggestions(mClean, 'auto');
}

async function loadSplitSubeventsSuggestions(
  momentName: string,
  granularity: 'auto' | '1h' | '4h' | 'day'
): Promise<void> {
  const bannerEl = document.getElementById('split-subevents-summary-banner');
  const badgeEl = document.getElementById('split-subevents-badge');
  const listEl = document.getElementById('split-subevents-sections-list');
  if (bannerEl) {
    bannerEl.innerHTML = '<div class="spinner-sm"></div><span>Analyzing location &amp; creation-timestamp subgroupings and calculating section scores...</span>';
  }
  if (listEl) {
    listEl.innerHTML = '<div class="text-muted font-mono" style="padding: 0.8rem;">Loading proposed Subevent sections...</div>';
  }

  try {
    const qs = new URLSearchParams({ moment_name: momentName, granularity });
    const res = await fetch(`/api/media/memories/subevent-suggestions?${qs.toString()}`);
    const data: SubeventSuggestionsResponse = await res.json();
    if (!res.ok || !data.ok) {
      if (bannerEl) {
        bannerEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(data.error || `HTTP ${res.status}`)}</span>`;
      }
      if (listEl) listEl.innerHTML = '';
      return;
    }

    splitSubeventsData = data;
    splitSubeventsActiveSectionIds.clear();
    splitSubeventsSelectedAssetIds.clear();

    const histMinVal = data.historical_min ?? 0.5315;
    (data.sections || []).forEach(sec => {
      sec.assets.forEach(a => {
        const sz = a.file_size_bytes || 0;
        candidateAssetMeta.set(a.asset_id, {
          asset_id: a.asset_id,
          filename: a.original_filename,
          original_filename: a.original_filename,
          camera_model: a.camera_model || 'Library',
          primary_owner: a.primary_owner || '',
          month: a.month || (a.date_created_utc || '').slice(0, 7),
          date_created_utc: a.date_created_utc || '',
          capture_timestamp: a.date_created_utc || '',
          file_size_bytes: sz,
          bytes: sz,
          file_size_mb: sz / (1024 * 1024),
          score_normalized: a.score_normalized,
          score_quartile: a.qualified ? `Top (>${histMinVal.toFixed(4)})` : 'Below Threshold',
          assigned_moment: a.already_in_subevent || momentName,
          asset_tags: a.asset_tags,
          media_type: a.media_type,
          duration_sec: a.duration || 0,
          width: 0,
          height: 0,
          fps: 0,
          is_duplicate_copy: Boolean(a.is_duplicate_copy)
        });
      });
    });

    if (badgeEl) {
      badgeEl.textContent = `${data.unsplit_assets} unsplit / ${data.total_assets} total`;
    }
    renderSplitSubeventsModalContent();
  } catch (err: any) {
    if (bannerEl) {
      bannerEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  }
}

function initSubeventTagsFromParentAndSections(activeSections: SubeventSuggestionSection[]): void {
  if (!splitSubeventsData) return;
  const parentTags = splitSubeventsData.parent_saved_tags || [];
  subeventTagState.momentName = splitSubeventsParentMoment;
  subeventTagState.tagDbCounts = splitSubeventsData.tag_db_counts || {};
  subeventTagState.tagCatalogByCategory = splitSubeventsData.tag_catalog_by_category || {};
  if (splitSubeventsData.family_member_pool?.length) {
    subeventTagState.familyPool = splitSubeventsData.family_member_pool;
  }
  subeventTagState.removedTagValues.clear();
  subeventTagState.saveStatusMsg = '';
  subeventTagState.tags = [];

  // Inherit When, People, and Family Member tags directly from the Umbrella Parent Event
  parentTags.forEach(pt => {
    if (pt.category === 'when' || pt.category === 'people' || pt.category === 'family_member') {
      subeventTagState.tags.push({
        category: pt.category,
        tag_value: pt.tag_value,
        include_in_name: pt.include_in_name
      });
    }
  });

  // Pre-add detected section location hint if Apple Photos ZMOMENT provided a specific location
  activeSections.forEach(sec => {
    const loc = (sec.location_hint || '').split(' - ')[0].trim();
    if (
      loc &&
      !subeventTagState.tags.some(t => t.tag_value.toLowerCase() === loc.toLowerCase())
    ) {
      subeventTagState.tags.push({
        category: 'location',
        tag_value: loc,
        include_in_name: true
      });
    }
  });

  splitSubeventsNameManuallyEdited = false;
  splitSubeventsLastAutoName = '';
  const nameInp = document.getElementById('split-subevents-name-input') as HTMLInputElement | null;
  const composed = deps.composeMomentNameFromTags(subeventTagState.tags, '');
  if (nameInp) {
    nameInp.value = composed;
    splitSubeventsLastAutoName = composed;
  }
}

function selectSubeventSectionForBuilder(sec: SubeventSuggestionSection, toggleMode: boolean): void {
  if (!splitSubeventsData) return;
  if (!toggleMode) {
    const alreadyOnlyThis = splitSubeventsActiveSectionIds.size === 1 && splitSubeventsActiveSectionIds.has(sec.section_id);
    if (!alreadyOnlyThis) {
      splitSubeventsActiveSectionIds.clear();
      splitSubeventsSelectedAssetIds.clear();
      splitSubeventsActiveSectionIds.add(sec.section_id);
      const unsplitNonDups = sec.assets.filter(a => !a.already_in_subevent && !a.is_duplicate_copy);
      const fallbackNonDups = sec.assets.filter(a => !a.is_duplicate_copy);
      const toPick = unsplitNonDups.length ? unsplitNonDups : (fallbackNonDups.length ? fallbackNonDups : sec.assets);
      toPick.forEach(a => splitSubeventsSelectedAssetIds.add(a.asset_id));
    }
  } else {
    if (splitSubeventsActiveSectionIds.has(sec.section_id)) {
      splitSubeventsActiveSectionIds.delete(sec.section_id);
      sec.assets.forEach(a => splitSubeventsSelectedAssetIds.delete(a.asset_id));
    } else {
      splitSubeventsActiveSectionIds.add(sec.section_id);
      const unsplitNonDups = sec.assets.filter(a => !a.already_in_subevent && !a.is_duplicate_copy);
      const fallbackNonDups = sec.assets.filter(a => !a.is_duplicate_copy);
      const toPick = unsplitNonDups.length ? unsplitNonDups : (fallbackNonDups.length ? fallbackNonDups : sec.assets);
      toPick.forEach(a => splitSubeventsSelectedAssetIds.add(a.asset_id));
    }
  }

  const activeSecs = splitSubeventsData.sections.filter(s => splitSubeventsActiveSectionIds.has(s.section_id));
  if (activeSecs.length > 0) {
    initSubeventTagsFromParentAndSections(activeSecs);
  }
  renderSplitSubeventsModalContent();
  if (activeSecs.length > 0) {
    const builderEl = document.getElementById('split-subevents-builder-panel');
    builderEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => {
      const nameInp = document.getElementById('split-subevents-name-input') as HTMLInputElement | null;
      nameInp?.focus();
      nameInp?.select();
    }, 80);
  }
}

function renderSplitSubeventsModalContent(): void {
  const data = splitSubeventsData;
  const bannerEl = document.getElementById('split-subevents-summary-banner');
  const secPillEl = document.getElementById('split-subevents-sections-pill');
  const existingBarEl = document.getElementById('split-subevents-existing-bar');
  const listEl = document.getElementById('split-subevents-sections-list');
  const builderEl = document.getElementById('split-subevents-builder-panel');
  const builderHeadEl = document.getElementById('split-subevents-builder-heading');
  const builderCntEl = document.getElementById('split-subevents-builder-count-pill');
  const locHintsEl = document.getElementById('split-subevents-parent-loc-hints');
  const submitBtn = document.getElementById('btn-submit-create-subevent') as HTMLButtonElement | null;
  if (!data || !listEl) return;

  const rawQuery = (splitSubeventsSearchQuery || '').trim();
  const q = rawQuery.toLowerCase();
  const clearBtn = document.getElementById('btn-split-subevents-clear-search') as HTMLButtonElement | null;
  const searchCountPill = document.getElementById('split-subevents-search-count-pill');

  if (clearBtn) {
    clearBtn.style.display = rawQuery ? 'inline-flex' : 'none';
  }

  const removeUmbrellaBtn = document.getElementById('btn-remove-umbrella-album') as HTMLButtonElement | null;
  if (removeUmbrellaBtn) {
    if (data.organizer_album_exists) {
      removeUmbrellaBtn.style.display = 'inline-flex';
      if (data.unsplit_assets === 0) {
        removeUmbrellaBtn.disabled = false;
        removeUmbrellaBtn.className = 'btn btn-xs btn-red';
        removeUmbrellaBtn.textContent = '🗑️ Remove Split Umbrella Album';
      } else {
        removeUmbrellaBtn.disabled = true;
        removeUmbrellaBtn.className = 'btn btn-xs btn-outline';
        removeUmbrellaBtn.textContent = `🗑️ Remove Umbrella Album (${data.unsplit_assets} unsplit left)`;
      }
    } else {
      removeUmbrellaBtn.style.display = 'none';
    }
  }

  const isAssetMatch = (a: SubeventSectionAssetItem): boolean => {
    if (!q) return false;
    return Boolean(
      (a.original_filename && a.original_filename.toLowerCase().includes(q)) ||
      (a.asset_id && a.asset_id.toLowerCase().includes(q)) ||
      (a.date_created_utc && a.date_created_utc.toLowerCase().includes(q))
    );
  };

  const totalSectionsCount = data.sections.length;
  const assignedSectionsCount = data.sections.filter(s => s.assigned_subevents.length > 0).length;
  const unassignedSectionsCount = totalSectionsCount - assignedSectionsCount;
  const filterAllBtn = document.getElementById('btn-subevent-filter-all');
  const filterUnassignedBtn = document.getElementById('btn-subevent-filter-unassigned');
  const filterAssignedBtn = document.getElementById('btn-subevent-filter-assigned');
  if (filterAllBtn) filterAllBtn.textContent = `All (${totalSectionsCount})`;
  if (filterUnassignedBtn) filterUnassignedBtn.textContent = `No Subevent (${unassignedSectionsCount})`;
  if (filterAssignedBtn) filterAssignedBtn.textContent = `Has Subevent (${assignedSectionsCount})`;

  let totalMatchingAssets = 0;
  const filteredSections = data.sections.filter(sec => {
    const hasSub = sec.assigned_subevents.length > 0;
    if (splitSubeventsAssignedFilter === 'unassigned' && hasSub) return false;
    if (splitSubeventsAssignedFilter === 'assigned' && !hasSub) return false;
    if (!q) return true;
    const secMatchesMeta =
      sec.title.toLowerCase().includes(q) ||
      (sec.basis_label && sec.basis_label.toLowerCase().includes(q)) ||
      (sec.location_hint && sec.location_hint.toLowerCase().includes(q)) ||
      (sec.date_label && sec.date_label.toLowerCase().includes(q)) ||
      `#${sec.index}`.includes(q);
    const matchingCount = sec.assets.filter(a => isAssetMatch(a)).length;
    if (matchingCount > 0) totalMatchingAssets += matchingCount;
    return secMatchesMeta || matchingCount > 0;
  });

  if (searchCountPill) {
    if (q) {
      searchCountPill.style.display = 'inline-flex';
      searchCountPill.textContent = `${filteredSections.length} section${filteredSections.length === 1 ? '' : 's'}${
        totalMatchingAssets > 0 ? ` · ${totalMatchingAssets} asset${totalMatchingAssets === 1 ? '' : 's'}` : ''
      } match`;
    } else {
      searchCountPill.style.display = 'none';
      searchCountPill.textContent = '';
    }
  }

  if (secPillEl) {
    if (q || splitSubeventsAssignedFilter !== 'all') {
      secPillEl.textContent = `${filteredSections.length} / ${data.sections.length} proposed section${data.sections.length === 1 ? '' : 's'}`;
    } else {
      secPillEl.textContent = `${data.sections.length} proposed section${data.sections.length === 1 ? '' : 's'}`;
    }
  }
  if (bannerEl) {
    const peakNote = data.parent_peak_asset
      ? ` · 🔥 Event Peak Asset: <code>${escapeHtml(data.parent_peak_asset.filename)}</code> (<strong>${data.parent_peak_asset.score.toFixed(4)}</strong>)`
      : '';
    bannerEl.innerHTML = `
      <span>
        <strong>Umbrella Event:</strong> <code>${escapeHtml(data.moment_name)}</code> (${data.total_assets} total · <strong>${data.unsplit_assets}</strong> unsplit)${peakNote}.
        Inspect the proposed subgroupings &amp; their scores below and click <strong>🌿 Identify Subevent</strong> (or check multiple sections to combine) to create a Subevent in <code>Moments</code>.
      </span>
    `;
  }

  const existingSubs = data.existing_subevents || [];
  if (existingBarEl) {
    if (existingSubs.length > 0) {
      existingBarEl.style.display = 'flex';
      existingBarEl.innerHTML = `
        <strong class="font-mono" style="color: #6ee7b7;">✅ Created Subevents (${existingSubs.length}):</strong>
        ${existingSubs
          .map(es => {
            const { expected } = deps.computeExpectedCuratedStats(es.total_assets);
            return `<span class="badge badge-xs badge-green font-mono" style="display: inline-flex; align-items: center; gap: 0.35rem; padding: 0.2rem 0.45rem;">
              <span> Moments/${escapeHtml(es.subevent_name)} (${es.total_assets} · ${escapeHtml(es.moment_status)})</span>
              <button type="button" class="btn btn-xs btn-purple btn-subevent-curate-now" data-subevent-name="${escapeHtml(es.subevent_name)}" style="padding: 0.06rem 0.35rem; font-size: 0.64rem;">🎨 Curate (${expected})</button>
            </span>`;
          })
          .join('')}
      `;
      existingBarEl.querySelectorAll<HTMLButtonElement>('.btn-subevent-curate-now').forEach(btn => {
        btn.addEventListener('click', () => {
          const sName = btn.dataset.subeventName || '';
          if (sName) {
            closeSplitSubeventsModal();
            void deps.openResolveDisjointModal(sName, '', { isHistoricalMoment: true, isCurateM200: true });
          }
        });
      });
    } else {
      existingBarEl.style.display = 'none';
      existingBarEl.innerHTML = '';
    }
  }

  if (filteredSections.length === 0) {
    const emptyMsg = q
      ? `No sections or assets matched "${escapeHtml(rawQuery)}"`
      : splitSubeventsAssignedFilter === 'unassigned'
        ? 'All proposed sections already have Subevents assigned'
        : 'No sections have Subevents assigned yet';
    listEl.innerHTML = `
      <div style="text-align: center; padding: 2.5rem 1rem; color: var(--text-muted); background: rgba(15, 23, 42, 0.4); border-radius: 8px; border: 1px dashed var(--border-subtle); margin: 0.5rem 0;">
        <div style="font-size: 1.8rem; margin-bottom: 0.4rem;">🔍</div>
        <div style="font-weight: 600; font-size: 0.88rem; color: var(--text-primary); margin-bottom: 0.25rem;">${emptyMsg}</div>
        <div style="font-size: 0.74rem; margin-bottom: 0.85rem;">Try clearing your search or switching the Subevent assignment filter.</div>
        <button type="button" class="btn btn-xs btn-outline" id="btn-split-subevents-reset-empty-search">✕ Reset Filters</button>
      </div>
    `;
    document.getElementById('btn-split-subevents-reset-empty-search')?.addEventListener('click', () => {
      const subSearchInp = document.getElementById('split-subevents-search-input') as HTMLInputElement | null;
      if (subSearchInp) subSearchInp.value = '';
      splitSubeventsSearchQuery = '';
      splitSubeventsAssignedFilter = 'all';
      document.querySelectorAll<HTMLButtonElement>('.subevent-assigned-filter-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.subAssign === 'all');
      });
      renderSplitSubeventsModalContent();
      subSearchInp?.focus();
    });
  } else {
    listEl.innerHTML = filteredSections
      .map(sec => {
        const isSecSelected = splitSubeventsActiveSectionIds.has(sec.section_id);
        const secCheckedCount = sec.assets.filter(a => splitSubeventsSelectedAssetIds.has(a.asset_id)).length;
        const allAssigned = sec.unsplit_assets === 0 && sec.assigned_subevents.length > 0;
        const secMatchesMeta = q !== '' && (
          sec.title.toLowerCase().includes(q) ||
          (sec.basis_label && sec.basis_label.toLowerCase().includes(q)) ||
          (sec.location_hint && sec.location_hint.toLowerCase().includes(q)) ||
          (sec.date_label && sec.date_label.toLowerCase().includes(q)) ||
          `#${sec.index}`.includes(q)
        );
        const matchingAssetsInSec = q ? sec.assets.filter(a => isAssetMatch(a)).length : 0;
        const searchMatchBadge =
          matchingAssetsInSec > 0
            ? `<span class="badge badge-xs badge-cyan font-mono" style="font-weight: 700;">🔍 ${matchingAssetsInSec} asset match${matchingAssetsInSec === 1 ? '' : 'es'}</span>`
            : secMatchesMeta
              ? `<span class="badge badge-xs badge-cyan font-mono" style="font-weight: 700;">🔍 Section Match</span>`
              : '';

        const peakBadge = sec.has_parent_peak_asset
          ? `<span class="badge badge-xs badge-amber font-mono" style="font-weight: 700;" title="Contains the highest-scoring asset of the entire Major Event (${escapeHtml(sec.peak_asset_filename)} · ${sec.peak_asset_score.toFixed(4)})">🔥 Event Peak: ${escapeHtml(sec.peak_asset_filename)} (${sec.peak_asset_score.toFixed(4)})</span>`
          : '';
        const assignedBadge =
          sec.assigned_subevents.length > 0
            ? `<span class="badge badge-xs badge-green font-mono">✅ Split ➜ ${escapeHtml(sec.assigned_subevents.join(', '))}${sec.unsplit_assets > 0 ? ` (${sec.unsplit_assets} unsplit)` : ''}</span>`
            : `<span class="badge badge-xs badge-outline font-mono">${sec.unsplit_assets} unsplit</span>`;

        // Sort matching assets to the front so they appear immediately in the thumbnail preview grid!
        const sortedAssets = [...sec.assets];
        if (q) {
          sortedAssets.sort((a, b) => {
            const aM = isAssetMatch(a) ? 1 : 0;
            const bM = isAssetMatch(b) ? 1 : 0;
            return bM - aM;
          });
        }

        const thumbsHtml = sortedAssets
          .slice(0, 12)
          .map(a => {
            const isChecked = splitSubeventsSelectedAssetIds.has(a.asset_id);
            const alreadySub = Boolean(a.already_in_subevent);
            const matches = isAssetMatch(a);
            return `
              <div class="tag-db-asset-card${a.is_duplicate_copy ? ' is-dup-copy' : ''}" style="${
                matches
                  ? 'border: 2px solid #06b6d4; background: rgba(6, 182, 212, 0.22); box-shadow: 0 0 8px rgba(6, 182, 212, 0.35);'
                  : isChecked
                    ? 'border-color: rgba(6, 182, 212, 0.75); background: rgba(6, 182, 212, 0.12);'
                    : alreadySub
                      ? 'opacity: 0.55;'
                      : ''
              }" title="${escapeHtml(`${a.original_filename} · Score ${a.score_normalized.toFixed(4)} · ${a.date_created_utc}${a.already_in_subevent ? ` · In Subevent: ${a.already_in_subevent}` : ''}${matches ? ' (Matches Search)' : ''}`)}">
                <input type="checkbox" class="subevent-sec-asset-cb" data-section-id="${escapeHtml(sec.section_id)}" data-asset-id="${escapeHtml(a.asset_id)}" ${isChecked ? 'checked' : ''} style="cursor: pointer; flex-shrink: 0;" />
                <img class="tag-db-asset-thumb btn-subevent-preview-asset" data-section-id="${escapeHtml(sec.section_id)}" data-asset-id="${escapeHtml(a.asset_id)}" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
                <div class="btn-subevent-preview-asset" data-section-id="${escapeHtml(sec.section_id)}" data-asset-id="${escapeHtml(a.asset_id)}" style="min-width: 0; flex: 1; cursor: pointer;">
                  <div class="font-mono" style="font-size: 0.67rem; font-weight: 600; color: ${matches ? '#38bdf8' : 'var(--text-primary)'}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                    ${escapeHtml(a.original_filename)}
                  </div>
                  <div class="font-mono text-muted" style="font-size: 0.61rem; display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">
                    <span style="color: #fbbf24; font-weight: 600;">${a.qualified ? '★ ' : ''}${a.score_normalized.toFixed(4)}</span>
                    <span>· ${escapeHtml((a.date_created_utc || '').slice(11, 16) || (a.date_created_utc || '').slice(0, 10))}</span>
                    ${matches ? '<span class="badge badge-xs badge-cyan font-mono" style="font-size:0.52rem; padding: 0.05rem 0.22rem;">🔍 Match</span>' : ''}
                    ${a.is_duplicate_copy ? '<span class="badge badge-xs badge-amber font-mono" style="font-size:0.54rem;">♻️ Dup</span>' : ''}
                  </div>
                </div>
              </div>
            `;
          })
          .join('');
        const extraCnt = Math.max(0, sec.assets.length - 12);

        return `
          <div class="subevent-section-card" data-section-id="${escapeHtml(sec.section_id)}" style="padding: 0.68rem 0.8rem; border-radius: 8px; background: ${
            isSecSelected ? 'rgba(6, 182, 212, 0.11)' : 'rgba(15, 23, 42, 0.65)'
          }; border: 1px solid ${
            isSecSelected
              ? 'rgba(6, 182, 212, 0.68)'
              : (secMatchesMeta || matchingAssetsInSec > 0)
                ? 'rgba(6, 182, 212, 0.55)'
                : sec.has_parent_peak_asset
                  ? 'rgba(245, 158, 11, 0.48)'
                  : 'rgba(148, 163, 184, 0.22)'
          }; display: flex; flex-direction: column; gap: 0.5rem;">
            <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 0.65rem; flex-wrap: wrap;">
              <div style="display: flex; align-items: flex-start; gap: 0.5rem; min-width: 0; flex: 1;">
                <input type="checkbox" class="subevent-section-toggle-cb" data-section-id="${escapeHtml(sec.section_id)}" ${isSecSelected ? 'checked' : ''} style="margin-top: 0.2rem; cursor: pointer;" title="Check multiple sections to combine them into a single Subevent" />
                <div style="min-width: 0; flex: 1;">
                  <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                    <span class="badge badge-xs badge-cyan font-mono">#${sec.index}</span>
                    <strong style="font-size: 0.84rem; color: var(--text-primary);">${escapeHtml(sec.title)}</strong>
                    ${searchMatchBadge}
                    ${peakBadge}
                    ${assignedBadge}
                  </div>
                  <div class="font-mono text-muted" style="font-size: 0.7rem; margin-top: 0.16rem;">
                    ${escapeHtml(sec.basis_label)}
                  </div>
                  <div style="display: flex; align-items: center; gap: 0.38rem; flex-wrap: wrap; margin-top: 0.3rem;">
                    <span class="badge badge-xs badge-amber font-mono" style="font-weight: 700;">⭐ Avg ${sec.avg_score.toFixed(4)}</span>
                    <span class="badge badge-xs badge-green font-mono">★ Qual Avg ${sec.qualified_avg_score.toFixed(4)} (${sec.qualified_assets}/${sec.total_assets})</span>
                    <span class="badge badge-xs badge-outline font-mono">Range ${sec.min_score.toFixed(3)}..${sec.max_score.toFixed(3)}</span>
                    <span class="badge badge-xs badge-blue font-mono" title="Aesthetic rank score = qual_avg * ln(qual_count + 1)">🏆 Rank ${sec.rank_score.toFixed(2)}</span>
                    <span class="badge badge-xs badge-purple font-mono" title="Expected curated keepers if split into its own Subevent: round(ln(${sec.unique_assets || sec.total_assets})) = ${sec.expected_curated_count}">🎯 Exp Cur: ${sec.expected_curated_count} (ln ${sec.unique_assets || sec.total_assets}=${sec.expected_curated_ln.toFixed(2)})</span>
                  </div>
                </div>
              </div>
              <div style="display: flex; align-items: center; gap: 0.4rem; flex-shrink: 0; flex-wrap: wrap;">
                ${
                  secCheckedCount > 0
                    ? `<span class="badge badge-xs badge-cyan font-mono">${secCheckedCount} checked</span>`
                    : ''
                }
                <button type="button" class="btn btn-xs btn-outline btn-subevent-preview-all" data-section-id="${escapeHtml(sec.section_id)}" title="Open all ${sec.assets.length} asset(s) in the Multi-Asset Lightbox Viewer (curation preview, zoom, logarithmic rule, filmstrip)">
                  🖼️ View All (${sec.assets.length})
                </button>
                <button type="button" class="btn btn-xs btn-outline btn-remove-subevent-sec" data-section-id="${escapeHtml(sec.section_id)}" style="border-color: rgba(239, 68, 68, 0.45); color: #fca5a5;" title="Remove all ${sec.assets.length} asset(s) in this subgrouping from '${escapeHtml(data.moment_name)}' (detaches from Media Organizer album &amp; restores to original All-Media Moment / Unassigned)">
                  🚫 Remove (${sec.assets.length})
                </button>
                <button type="button" class="btn btn-xs ${isSecSelected ? 'btn-purple' : allAssigned ? 'btn-outline' : 'btn-cyan'} btn-identify-subevent-sec" data-section-id="${escapeHtml(sec.section_id)}">
                  ${isSecSelected ? '✓ Active in Builder' : '🌿 Identify Subevent'}
                </button>
              </div>
            </div>
            <div class="tag-db-assets-grid" style="max-height: 175px; overflow-y: auto;">
              ${thumbsHtml}
            </div>
            ${
              extraCnt > 0
                ? `<div class="font-mono text-muted" style="font-size: 0.66rem;">+${extraCnt} more asset(s) in this section — click any thumbnail to browse &amp; toggle all ${sec.assets.length} section assets in the Lightbox.</div>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  }

  listEl.querySelectorAll<HTMLInputElement>('.subevent-section-toggle-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const sid = cb.dataset.sectionId || '';
      const sec = data.sections.find(s => s.section_id === sid);
      if (sec) selectSubeventSectionForBuilder(sec, true);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-identify-subevent-sec').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sid = btn.dataset.sectionId || '';
      const sec = data.sections.find(s => s.section_id === sid);
      if (sec) selectSubeventSectionForBuilder(sec, false);
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-remove-subevent-sec').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.sectionId || '';
      const sec = data.sections.find(s => s.section_id === sid);
      if (!sec) return;
      void removeAssetsFromUmbrellaInSplitModal(
        sec.assets.map(a => a.asset_id),
        `Section #${sec.index} (${sec.title})`
      );
    });
  });

  listEl.querySelectorAll<HTMLInputElement>('.subevent-sec-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const sid = cb.dataset.sectionId || '';
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      const hadAnyBefore = splitSubeventsSelectedAssetIds.size > 0;
      if (cb.checked) {
        splitSubeventsSelectedAssetIds.add(aid);
        if (sid) splitSubeventsActiveSectionIds.add(sid);
      } else {
        splitSubeventsSelectedAssetIds.delete(aid);
      }
      if (!hadAnyBefore && splitSubeventsSelectedAssetIds.size > 0) {
        const activeSecs = data.sections.filter(s => splitSubeventsActiveSectionIds.has(s.section_id));
        initSubeventTagsFromParentAndSections(activeSecs);
      }
      renderSplitSubeventsModalContent();
    });
  });

  listEl.querySelectorAll<HTMLElement>('.btn-subevent-preview-asset').forEach(el => {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      const sid = el.dataset.sectionId || '';
      const aid = el.dataset.assetId || '';
      const sec = data.sections.find(s => s.section_id === sid);
      if (!sec || !aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: sec.assets.map(x => x.asset_id),
        groupLabel: `#${sec.index} ${sec.title} (${sec.assets.length} assets)`,
        hideMarkRemoved: true,
        selectedIds: splitSubeventsSelectedAssetIds,
        targetSelectionCount: sec.expected_curated_count,
        logPoolTotal: sec.unique_assets || sec.total_assets,
        defaultSort: 'score',
        onSelectionChange: () => {
          if (splitSubeventsSelectedAssetIds.size > 0 && !splitSubeventsActiveSectionIds.size) {
            splitSubeventsActiveSectionIds.add(sec.section_id);
            initSubeventTagsFromParentAndSections([sec]);
          }
          renderSplitSubeventsModalContent();
        }
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-subevent-preview-all').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.sectionId || '';
      const sec = data.sections.find(s => s.section_id === sid);
      if (!sec || !sec.assets.length) return;
      const firstAid = sec.assets[0].asset_id;
      openCleanupPreviewModal(firstAid, {
        assetIds: sec.assets.map(x => x.asset_id),
        groupLabel: `#${sec.index} ${sec.title} (${sec.assets.length} assets)`,
        hideMarkRemoved: true,
        selectedIds: splitSubeventsSelectedAssetIds,
        targetSelectionCount: sec.expected_curated_count,
        logPoolTotal: sec.unique_assets || sec.total_assets,
        defaultSort: 'score',
        onSelectionChange: () => {
          if (splitSubeventsSelectedAssetIds.size > 0 && !splitSubeventsActiveSectionIds.size) {
            splitSubeventsActiveSectionIds.add(sec.section_id);
            initSubeventTagsFromParentAndSections([sec]);
          }
          renderSplitSubeventsModalContent();
        }
      });
    });
  });

  // Render Subevent Builder panel when assets are selected
  const selTotal = splitSubeventsSelectedAssetIds.size;
  if (builderEl) {
    if (selTotal > 0) {
      builderEl.style.display = 'flex';
      const { expected, lnRaw } = deps.computeExpectedCuratedStats(selTotal);
      const activeSecs = data.sections.filter(s => splitSubeventsActiveSectionIds.has(s.section_id));
      if (builderHeadEl) {
        builderHeadEl.textContent =
          activeSecs.length === 1
            ? `Identify Subevent from Section #${activeSecs[0].index} (${activeSecs[0].title})`
            : `Identify Subevent (${activeSecs.length || 1} section(s) · ${selTotal} assets)`;
      }
      if (builderCntEl) {
        builderCntEl.textContent = `${selTotal} selected · 🎯 Curate Target After Split: ${expected} (ln=${lnRaw.toFixed(2)})`;
      }
      if (submitBtn) {
        submitBtn.disabled = isSubmittingCreateSubevent;
        submitBtn.textContent = `🌿 Create Subevent in Moments (${selTotal} assets)`;
      }
      const remBtn = document.getElementById('btn-remove-selected-from-umbrella') as HTMLButtonElement | null;
      if (remBtn) {
        remBtn.disabled = isSubmittingCreateSubevent;
        remBtn.textContent = `🚫 Remove Checked from Umbrella (${selTotal})`;
      }

      // Render quick-pick chips for Parent Event's Location & Activity tags so user can pick the city/activity in 1 click
      const parentLocAndAct = (data.parent_saved_tags || []).filter(
        t => t.category === 'location' || t.category === 'activity'
      );
      if (locHintsEl) {
        if (parentLocAndAct.length > 0) {
          locHintsEl.style.display = 'flex';
          locHintsEl.innerHTML = `
            <span class="font-mono text-muted">Parent Event Clues (click to add/toggle on Subevent):</span>
            ${parentLocAndAct
              .map(pt => {
                const active = subeventTagState.tags.some(
                  st => st.tag_value.toLowerCase() === pt.tag_value.toLowerCase()
                );
                return `<button type="button" class="disjoint-target-chip${active ? ' active' : ''} btn-subevent-parent-clue" data-cat="${escapeHtml(pt.category)}" data-val="${escapeHtml(pt.tag_value)}">
                  ${pt.category === 'location' ? '📍' : '🎯'} ${escapeHtml(pt.tag_value)}
                </button>`;
              })
              .join('')}
          `;
          locHintsEl.querySelectorAll<HTMLButtonElement>('.btn-subevent-parent-clue').forEach(btn => {
            btn.addEventListener('click', () => {
              const cat = (btn.dataset.cat || 'location') as MomentTagItem['category'];
              const val = (btn.dataset.val || '').trim();
              if (!val) return;
              const idx = subeventTagState.tags.findIndex(t => t.tag_value.toLowerCase() === val.toLowerCase());
              if (idx >= 0) {
                subeventTagState.tags.splice(idx, 1);
              } else {
                deps.addTagToEngineState(subeventTagState, cat, val, true);
              }
              subeventTagState.onTagsChanged();
              renderSplitSubeventsModalContent();
            });
          });
        } else {
          locHintsEl.style.display = 'none';
          locHintsEl.innerHTML = '';
        }
      }
      deps.renderTaggingEngineCard(subeventTagState);
    } else {
      builderEl.style.display = 'none';
    }
  }
}

async function removeAssetsFromUmbrellaInSplitModal(assetIds: string[], contextLabel?: string): Promise<void> {
  if (isSubmittingCreateSubevent || !splitSubeventsParentMoment || !assetIds.length) return;
  const labelNote = contextLabel ? ` from ${contextLabel}` : '';
  const ok = window.confirm(
    `Remove ${assetIds.length} asset(s)${labelNote} from "${splitSubeventsParentMoment}"?\n\n` +
      `• Removes them from Media Organizer / Moments / ${splitSubeventsParentMoment}\n` +
      `• Restores them to their other active All-Media Moment (e.g. Eva, Six Flags) or Unassigned\n` +
      `• Leaves All-Media.photoslibrary 100% untouched.`
  );
  if (!ok) return;

  const statusEl = document.getElementById('split-subevents-status');
  const remBtn = document.getElementById('btn-remove-selected-from-umbrella') as HTMLButtonElement | null;
  isSubmittingCreateSubevent = true;
  if (remBtn) {
    remBtn.disabled = true;
    remBtn.textContent = 'Removing...';
  }
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>Removing ${assetIds.length} asset(s) from <code>${escapeHtml(splitSubeventsParentMoment)}</code>...</span>`;
  }

  deps.beginApplePhotosSyncLock(`🍎 Removing ${assetIds.length} asset(s) from ${splitSubeventsParentMoment}…`);
  try {
    const res = await fetch('/api/media/memories/remove-moment-assets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: splitSubeventsParentMoment,
        remove_asset_ids: assetIds
      })
    });
    const out: RemoveMomentAssetsResponse = await res.json();
    deps.cancelApplePhotosSyncLock();
    if (!res.ok || !out.ok) {
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(out.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    splitSubeventsActiveSectionIds.clear();
    splitSubeventsSelectedAssetIds.clear();
    await Promise.all([
      loadSplitSubeventsSuggestions(splitSubeventsParentMoment, splitSubeventsGranularity),
      deps.invalidateAndRefreshAfterSubeventChange(true)
    ]);
    deps.refreshMediaMetrics();

    const bannerEl = document.getElementById('split-subevents-summary-banner');
    if (bannerEl) {
      const restoredEntries = Object.entries(out.restored_moments || {});
      const restoredNote = restoredEntries.length
        ? ` · Restored to: ${restoredEntries.map(([m, c]) => `<code>${escapeHtml(m)}</code> (${c})`).join(', ')}`
        : '';
      const unassNote = (out.unassigned_count ?? 0) > 0 ? ` · ${out.unassigned_count} returned to Unassigned` : '';
      bannerEl.innerHTML = `
        <span class="text-green">
          ✅ Removed <strong>${out.removed_count ?? assetIds.length}</strong> asset(s) from <code>${escapeHtml(splitSubeventsParentMoment)}</code>
          (${out.remaining_count ?? 0} remaining in Umbrella Event${restoredNote}${unassNote}).
        </span>
      `;
    }
  } catch (err: any) {
    deps.cancelApplePhotosSyncLock();
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isSubmittingCreateSubevent = false;
    renderSplitSubeventsModalContent();
  }
}

async function submitCreateSubevent(): Promise<void> {
  if (isSubmittingCreateSubevent || !splitSubeventsParentMoment) return;
  const nameInp = document.getElementById('split-subevents-name-input') as HTMLInputElement | null;
  const statusEl = document.getElementById('split-subevents-status');
  const submitBtn = document.getElementById('btn-submit-create-subevent') as HTMLButtonElement | null;

  const subName = (nameInp?.value || '').trim();
  const assetIds = Array.from(splitSubeventsSelectedAssetIds);
  if (!subName) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">⚠️ Enter or compose a Subevent Moment name above.</span>';
    }
    return;
  }
  if (!assetIds.length) {
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = '<span class="text-red">⚠️ Select at least 1 asset for the Subevent.</span>';
    }
    return;
  }

  isSubmittingCreateSubevent = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating Subevent...';
  }
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.innerHTML = `<div class="spinner-sm"></div><span>Creating sibling Subevent <code>Moments/${escapeHtml(subName)}</code> (${assetIds.length} assets) in Media Organizer...</span>`;
  }

  deps.beginApplePhotosSyncLock(`🍎 Creating Subevent Moments/${subName} in Media Organizer…`);
  try {
    const cleanTags = subeventTagState.tags.map(t => ({
      category: t.category,
      tag_value: t.tag_value,
      include_in_name: t.include_in_name
    }));
    const res = await fetch('/api/media/memories/create-subevent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parent_moment: splitSubeventsParentMoment,
        subevent_name: subName,
        asset_ids: assetIds,
        tags: cleanTags
      })
    });
    const out: CreateSubeventResponse = await res.json();
    deps.cancelApplePhotosSyncLock();
    if (!res.ok || !out.ok) {
      if (statusEl) {
        statusEl.style.display = 'flex';
        statusEl.innerHTML = `<span class="text-red">❌ ${escapeHtml(out.error || `HTTP ${res.status}`)}</span>`;
      }
      return;
    }

    await Promise.all([
      loadSplitSubeventsSuggestions(splitSubeventsParentMoment, splitSubeventsGranularity),
      deps.invalidateAndRefreshAfterSubeventChange(false)
    ]);
    deps.refreshMediaMetrics();

    if (statusEl) {
      const expCur = out.expected_curated_count ?? deps.computeExpectedCuratedStats(assetIds.length).expected;
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `
        <span class="text-green" style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; width: 100%;">
          <span>✅ Created Subevent <code>Moments/${escapeHtml(subName)}</code> (${out.asset_count ?? assetIds.length} assets · 🎯 Expected Curated: ${expCur}).</span>
          <button type="button" class="btn btn-xs btn-purple" id="btn-curate-just-created-subevent">🎨 Curate "${escapeHtml(subName)}" (${expCur})</button>
        </span>
      `;
      document.getElementById('btn-curate-just-created-subevent')?.addEventListener('click', () => {
        closeSplitSubeventsModal();
        void deps.openResolveDisjointModal(subName, '', { isHistoricalMoment: true, isCurateM200: true });
      });
    }
  } catch (err: any) {
    deps.cancelApplePhotosSyncLock();
    if (statusEl) {
      statusEl.style.display = 'flex';
      statusEl.innerHTML = `<span class="text-red">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</span>`;
    }
  } finally {
    isSubmittingCreateSubevent = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '🌿 Create Subevent in Moments';
    }
  }
}

export async function removeSplitUmbrellaAlbum(parentMoment: string, btnEl?: HTMLButtonElement | null): Promise<void> {
  const mClean = (parentMoment || '').trim();
  if (!mClean) return;

  const confirmed = window.confirm(
    `Remove redundant album "Moments/${mClean}" from Media Organizer.photoslibrary?\n\n` +
      '• All Subevents and the Umbrella Event hierarchy in [G] will stay intact.\n' +
      '• Unselected assets from its curated Subevents will become eligible for "Prune Unalbumed" to free SSD space.'
  );
  if (!confirmed) return;

  const origText = btnEl?.textContent || '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '⏳ Removing...';
  }

  try {
    const res = await fetch('/api/media/memories/umbrella/remove-album', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent_moment: mClean })
    });
    const out = await res.json();
    if (!res.ok || !out.ok) {
      alert(`Could not remove Umbrella album:\n${out.error || `HTTP ${res.status}`}`);
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = origText;
      }
      return;
    }

    if (splitSubeventsData && splitSubeventsData.moment_name.toLowerCase() === mClean.toLowerCase()) {
      splitSubeventsData.organizer_album_exists = false;
      renderSplitSubeventsModalContent();
    }
    deps.refreshGroupings();
    deps.refreshMediaMetrics();
  } catch (err: any) {
    alert(`Network error: ${err?.message || 'Unknown error'}`);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = origText;
    }
  }
}

