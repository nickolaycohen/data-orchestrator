import type {
  DisjointNameSuggestion,
  MomentTagItem,
  MomentTagSessionSummary,
  SaveMomentTagsResponse,
  TagCatalogItem,
  TagLookupResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';

export interface TaggingEngineState {
  mountId: string;
  momentName: string;
  titleLabel: string;
  tags: MomentTagItem[];
  lastSession: MomentTagSessionSummary | null;
  tagDbCounts: Record<string, { assets: number; moments: number }>;
  tagCatalogByCategory: Record<string, TagCatalogItem[]>;
  familyPool: string[];
  removedTagValues: Set<string>;
  activeQueriedTagKey: string;
  isSaving: boolean;
  saveStatusMsg: string;
  saveStatusOk: boolean;
  queryTitle: string;
  queryData: TagLookupResponse | null;
  isQueryOpen: boolean;
  showCopyFromDisjointBtn: boolean;
  hideSaveUseBtn?: boolean;
  saveOnlyLabel?: string;
  isAssetLevel?: boolean;
  momentTagsLocked?: boolean;
  allowFeaturedCategory?: boolean;
  hasPeopleTags?: boolean;
  republishV4Label?: string;
  onRepublishAssetV4?: () => Promise<void>;
  onCreateMomentFromAsset?: () => void;
  onSavedTags?: (savedTags: MomentTagItem[]) => void;
  getSelectedAssetIds: () => string[];
  onTagsChanged: () => void;
  onUseForName: (composedName: string) => void;
  onCopyFromDisjoint?: () => void;
}

export interface TaggingEngineHooks {
  onDefaultTagsChanged?: () => void;
  onDefaultUseForName?: (composedName: string) => void;
  shouldHideInlineSaves?: (state: TaggingEngineState) => boolean;
  onQueryFillMoment?: (targetName: string) => void;
  shouldIncludeAllMomentAssets?: (state: TaggingEngineState) => boolean;
  onAfterSave?: (state: TaggingEngineState, data: SaveMomentTagsResponse) => void;
}

let hooks: TaggingEngineHooks = {};

export function configureTaggingEngine(next: TaggingEngineHooks): void {
  hooks = next;
}

export function createEmptyTaggingState(
  mountId: string,
  titleLabel: string,
  showCopyFromDisjointBtn: boolean,
  getSelectedAssetIds: () => string[]
): TaggingEngineState {
  return {
    mountId,
    momentName: '',
    titleLabel,
    tags: [],
    lastSession: null,
    tagDbCounts: {},
    tagCatalogByCategory: {},
    familyPool: ['Niki', 'Milena', 'Roberto', 'Eva', 'Benny'],
    removedTagValues: new Set<string>(),
    activeQueriedTagKey: '',
    isSaving: false,
    saveStatusMsg: '',
    saveStatusOk: true,
    queryTitle: '',
    queryData: null,
    isQueryOpen: false,
    showCopyFromDisjointBtn,
    getSelectedAssetIds,
    onTagsChanged: () => {
      hooks.onDefaultTagsChanged?.();
    },
    onUseForName: (composedName: string) => {
      if (composedName) {
        hooks.onDefaultUseForName?.(composedName);
      }
    }
  };
}

export function composeMomentNameFromTags(tags: MomentTagItem[], fallbackName: string): string {
  const picked = (cat: MomentTagItem['category']): string[] =>
    tags.filter(t => t.category === cat && t.include_in_name).map(t => t.tag_value);

  const feat = picked('featured').join(' & ');
  const fam = picked('family_member').join(' & ');
  const act = picked('activity').join(' & ');
  const loc = picked('location')
    .map(v => v.replace(/,/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
  const ppl = picked('people').join(', ');
  const when = picked('when').join(' / ');

  const parts: string[] = [];
  if (act) parts.push(act);
  if (loc) {
    if (!act || /\s+(to|at)$/i.test(act)) {
      parts.push(loc);
    } else {
      const prep = /\btrips?\b/i.test(act) ? 'to' : 'at';
      parts.push(`${prep} ${loc}`);
    }
  }
  if (ppl) parts.push(`with ${ppl}`);
  const body = parts.join(' ').trim();
  const head = fam && body ? `${fam} — ${body}` : fam || body;
  const baseName = !head ? when : when ? `${head} - ${when}` : head;
  if (feat) {
    return baseName ? `${feat} — ${baseName}` : feat;
  }
  return baseName || fallbackName;
}

export function buildTagListFromSuggestion(
  savedTags?: MomentTagItem[],
  sug?: DisjointNameSuggestion | null
): MomentTagItem[] {
  const out: MomentTagItem[] = [];
  const pushUniqueGlobal = (category: MomentTagItem['category'], val: string, include: boolean, taggedCnt?: number): void => {
    const clean = (val || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const existing = out.find(
      x => x.tag_value.toLowerCase() === clean.toLowerCase() && (x.category === 'featured') === (category === 'featured')
    );
    if (!existing) {
      out.push({ category, tag_value: clean, include_in_name: include, tagged_asset_count: taggedCnt });
    } else if (category === 'family_member' && existing.category === 'people') {
      existing.category = 'family_member';
    }
  };

  if (savedTags && savedTags.length > 0) {
    savedTags.forEach(t => pushUniqueGlobal(t.category, t.tag_value, t.include_in_name, t.tagged_asset_count));
    return out;
  }

  if (sug) {
    if (sug.activity) pushUniqueGlobal('activity', sug.activity, true);
    if (sug.location) pushUniqueGlobal('location', sug.location, true);
    (sug.location_candidates || []).forEach(lc => {
      if (lc && lc.toLowerCase() !== (sug.location || '').toLowerCase()) {
        pushUniqueGlobal('location', lc, false);
      }
    });
    (sug.family_members || []).forEach(fm => pushUniqueGlobal('family_member', fm, false));
    (sug.people_candidates || []).forEach((pc, idx) => {
      if (pc.short_name) pushUniqueGlobal('people', pc.short_name, idx < 3);
    });
    if (!sug.people_candidates?.length && sug.people) {
      sug.people.split(',').forEach(p => pushUniqueGlobal('people', p, true));
    }
    if (sug.when) pushUniqueGlobal('when', sug.when, true);
  }
  return out;
}

export function addTagToEngineState(
  state: TaggingEngineState,
  category: MomentTagItem['category'],
  rawValue: string,
  includeInName?: boolean
): void {
  if (state.isAssetLevel && state.momentTagsLocked && category !== 'featured') return;
  if (!state.isAssetLevel && !state.allowFeaturedCategory && category === 'featured') return;
  const clean = rawValue.replace(/\s+/g, ' ').trim();
  if (!clean) return;
  const effInclude = includeInName !== undefined ? includeInName : (category !== 'family_member' && category !== 'featured');
  const existing = state.tags.find(
    t => t.tag_value.toLowerCase() === clean.toLowerCase() && (t.category === 'featured') === (category === 'featured')
  );
  if (existing) {
    const catNames: Record<MomentTagItem['category'], string> = {
      activity: 'Activity',
      location: 'Location',
      people: 'People',
      when: 'When',
      family_member: 'Family Member',
      featured: 'Featured'
    };
    const existingCatLabel = catNames[existing.category] || existing.category;
    state.saveStatusOk = false;
    state.saveStatusMsg =
      existing.category === category
        ? `⚠️ "${existing.tag_value}" is already in ${existingCatLabel} — duplicate blocked.`
        : `⚠️ "${existing.tag_value}" is already tagged under ${existingCatLabel} — remove it there first to move it (duplicate blocked).`;
    renderTaggingEngineCard(state);
    return;
  }
  state.removedTagValues.delete(clean.toLowerCase());
  state.tags.push({
    category,
    tag_value: clean,
    include_in_name: effInclude
  });
  state.saveStatusOk = true;
  state.saveStatusMsg = '';
  state.onTagsChanged();
  renderTaggingEngineCard(state);
}

export function formatUnifiedMetadataSummary(tags: MomentTagItem[]): string {
  const order: Array<{ key: MomentTagItem['category']; label: string }> = [
    { key: 'featured', label: 'Featured' },
    { key: 'activity', label: 'Activity' },
    { key: 'location', label: 'Location' },
    { key: 'people', label: 'People' },
    { key: 'when', label: 'When' },
    { key: 'family_member', label: 'Family Member' }
  ];
  const parts: string[] = [];
  order.forEach(({ key, label }) => {
    const vals = tags.filter(t => t.category === key).map(t => t.tag_value);
    if (!vals.length) return;
    parts.push(vals.length === 1 ? `${label}: ${vals[0]}` : `${label}: [${vals.join(', ')}]`);
  });
  return `{${parts.join(', ')}}`;
}

function populateTagCategoryDropdownMenu(
  menuEl: HTMLElement,
  state: TaggingEngineState,
  category: MomentTagItem['category'],
  catLabel: string,
  filterText: string
): void {
  const catalog = state.tagCatalogByCategory[category] || [];
  const filterLc = filterText.trim().toLowerCase();
  const presentLc = new Set(
    state.tags
      .filter(t => (t.category === 'featured') === (category === 'featured'))
      .map(t => t.tag_value.toLowerCase())
  );

  const matching = catalog
    .filter(item => !filterLc || item.tag_value.toLowerCase().includes(filterLc))
    .sort((a, b) => {
      const aAdded = presentLc.has(a.tag_value.toLowerCase()) ? 1 : 0;
      const bAdded = presentLc.has(b.tag_value.toLowerCase()) ? 1 : 0;
      if (aAdded !== bAdded) return aAdded - bAdded;
      return b.moments - a.moments || b.assets - a.assets || a.tag_value.localeCompare(b.tag_value);
    });

  if (!matching.length) {
    menuEl.innerHTML = `<div class="tag-category-dropdown-empty">${catalog.length
      ? `No applied ${escapeHtml(catLabel)} tag matches "${escapeHtml(filterText.trim())}"`
      : `No applied DB tags in ${escapeHtml(catLabel)} yet`
      }</div>`;
    return;
  }

  const headerHtml = `<div class="tag-category-dropdown-header">Applied ${escapeHtml(catLabel)} tags (${matching.length})</div>`;
  const itemsHtml = matching
    .map(item => {
      const isAdded = presentLc.has(item.tag_value.toLowerCase());
      const metaText = isAdded
        ? `✓ · ${item.moments}m/${item.assets}a`
        : `${item.moments}m · ${item.assets}a`;
      return `
        <button type="button" class="tag-category-dropdown-item${isAdded ? ' already-added' : ''}" data-cat="${category}" data-val="${escapeHtml(item.tag_value)}">
          <span class="tag-category-dropdown-label">${escapeHtml(item.tag_value)}</span>
          <span class="tag-category-dropdown-meta">${metaText}</span>
        </button>
      `;
    })
    .join('');
  menuEl.innerHTML = `${headerHtml}${itemsHtml}`;

  menuEl.querySelectorAll<HTMLButtonElement>('.tag-category-dropdown-item').forEach(itemBtn => {
    itemBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const val = itemBtn.dataset.val || '';
      if (!val) return;
      menuEl.classList.remove('open');
      addTagToEngineState(state, category, val);
    });
  });
}

export function renderTaggingEngineCard(state: TaggingEngineState): void {
  const mountEl = document.getElementById(state.mountId);
  if (!mountEl) return;

  const showFeaturedCat = Boolean(state.isAssetLevel || state.allowFeaturedCategory);
  const cats: Array<{ key: MomentTagItem['category']; label: string; placeholder: string; optional?: boolean }> = [
    ...(showFeaturedCat
      ? [{ key: 'featured' as const, label: '🌟 Featured (Asset)', placeholder: '+ add featured category', optional: true }]
      : []),
    { key: 'activity', label: 'Activity', placeholder: '+ add activity' },
    { key: 'location', label: 'Location', placeholder: '+ add location' },
    { key: 'people', label: 'People', placeholder: '+ add person' },
    { key: 'when', label: 'When', placeholder: '+ add when' },
    { key: 'family_member', label: 'Family Member', placeholder: '+ add family', optional: true }
  ];

  const sessBadgeClass = state.lastSession ? 'badge-green' : 'badge-outline';
  const sessMetaSummary = state.lastSession
    ? state.lastSession.metadata_summary || formatUnifiedMetadataSummary(state.tags)
    : '';
  const sessBadgeText = state.lastSession
    ? state.lastSession.apply_to_folder_name
      ? `✓ Session #${state.lastSession.session_id} · Used in name (${state.lastSession.created_at_utc.slice(0, 10)})${sessMetaSummary ? ` · ${sessMetaSummary}` : ''}`
      : `✓ Session #${state.lastSession.session_id} · DB only (${state.lastSession.created_at_utc.slice(0, 10)})${sessMetaSummary ? ` · ${sessMetaSummary}` : ''}`
    : 'Not tagged yet (auto-suggested)';

  const composed = composeMomentNameFromTags(state.tags, state.momentName);

  const colsHtml = cats
    .map(c => {
      const isCatLocked = Boolean(state.isAssetLevel && state.momentTagsLocked && c.key !== 'featured');
      const catTags = state.tags.filter(t => t.category === c.key);
      const pillsHtml = !catTags.length
        ? `<span class="text-muted font-mono" style="font-size: 0.64rem; opacity: 0.7;">${c.optional ? 'Optional' : 'No tags'}</span>`
        : catTags
          .map(tag => {
            const dbStat = state.tagDbCounts[tag.tag_value.toLowerCase()];
            const dbCount = dbStat?.assets ?? tag.tagged_asset_count ?? 0;
            const dbMoments = dbStat?.moments ?? 0;
            const dbTitle =
              dbCount > 0
                ? `In DB (${dbCount} asset(s)${dbMoments > 0 ? ` across ${dbMoments} moment(s)` : ''}) — click to query DB assets tagged '${tag.tag_value}'`
                : `Query assets in DB tagged '${tag.tag_value}'`;
            const dbBadge = dbCount > 0 ? `<span class="tag-pill-db-count">DB</span>` : '';
            const queryKey = `${c.key}:${tag.tag_value.toLowerCase()}`;
            const isActive = state.activeQueriedTagKey === queryKey;
            const lockOrRemoveHtml = isCatLocked
              ? `<span class="font-mono text-muted" style="font-size: 0.6rem; padding-right: 0.22rem;" title="Moment is already tagged — change Moment tags at the Moment level">🔒</span>`
              : `<button type="button" class="tag-pill-remove-btn" data-cat="${c.key}" data-val="${escapeHtml(tag.tag_value)}" aria-label="Remove tag" title="Remove tag">×</button>`;
            return `
                <span class="tag-pill-card${tag.include_in_name ? ' included' : ''}${isActive ? ' active-query' : ''}">
                  <input type="checkbox" class="tag-pill-check" data-cat="${c.key}" data-val="${escapeHtml(tag.tag_value)}" ${tag.include_in_name ? 'checked' : ''} ${isCatLocked ? 'disabled' : ''} title="${isCatLocked ? 'Locked at Moment level' : `Include '${escapeHtml(tag.tag_value)}' when composing folder name`}" />
                  <button type="button" class="tag-pill-query-btn" data-cat="${c.key}" data-val="${escapeHtml(tag.tag_value)}" title="${escapeHtml(dbTitle)}">
                    <span>${escapeHtml(tag.tag_value)}</span>${dbBadge}
                  </button>
                  ${lockOrRemoveHtml}
                </span>
              `;
          })
          .join('');

      let extraHtml = '';
      if (c.key === 'family_member' && !isCatLocked) {
        const presentAllTags = new Set(
          state.tags.filter(t => t.category !== 'featured').map(t => t.tag_value.toLowerCase())
        );
        const remaining = state.familyPool.filter(f => !presentAllTags.has(f.toLowerCase()));
        extraHtml = `<div class="disjoint-mini-chips">${remaining
          .map(
            f =>
              `<button type="button" class="disjoint-mini-chip btn-quick-add-family" data-family="${escapeHtml(f)}" title="Add ${escapeHtml(f)} to Family Member tags (not added to folder name by default)">+ ${escapeHtml(f)}</button>`
          )
          .join('')}</div>`;
      }

      const labelHtml = isCatLocked
        ? `<label class="font-mono text-muted" style="font-size: 0.66rem; display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; margin-bottom: 0.25rem;"><span>${c.label}</span><span style="font-size: 0.57rem; color: #fbbf24;" title="Tags applied to Moments can only be changed at the Moment level">🔒 Moment</span></label>`
        : c.optional
          ? `<label class="font-mono text-muted" style="font-size: 0.66rem; display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; margin-bottom: 0.25rem;"><span>${c.label}</span><span style="font-size: 0.57rem; opacity: 0.78;">opt · DB only</span></label>`
          : `<label class="font-mono text-muted" style="font-size: 0.66rem; display: block; margin-bottom: 0.25rem;">${c.label}</label>`;

      const catCatalog = state.tagCatalogByCategory[c.key] || [];
      const addRowHtml = isCatLocked
        ? `<div class="font-mono text-muted" style="font-size: 0.6rem; opacity: 0.75; padding-top: 0.15rem;">Locked at Moment level</div>`
        : `<div class="tag-add-row">
            <input type="text" class="form-control tag-add-input tag-engine-add-input" data-cat="${c.key}" placeholder="${c.placeholder}" autocomplete="off" />
            <button type="button" class="btn btn-xs btn-outline tag-category-dropdown-toggle" data-cat="${c.key}" title="Show all applied tags in ${c.label} (${catCatalog.length})" aria-label="Show applied ${c.label} tags">▾</button>
            <button type="button" class="btn btn-xs btn-outline tag-engine-add-btn" data-cat="${c.key}">+</button>
            <div class="tag-category-dropdown-menu" data-cat="${c.key}"></div>
          </div>`;
      return `
        <div class="tag-category-col${c.optional ? ' tag-category-optional' : ''}">
          ${labelHtml}
          <div class="tag-pills-list">${pillsHtml}</div>
          ${extraHtml}
          ${addRowHtml}
        </div>
      `;
    })
    .join('');

  const copyBtnHtml = state.showCopyFromDisjointBtn
    ? `<button type="button" class="btn btn-xs btn-outline btn-engine-copy-disjoint" title="Copy tags from the Disjoint Moment box above into this existing Moment">📋 Copy from Disjoint</button>`
    : '';

  const saveStatusHtml = state.saveStatusMsg
    ? `<div class="font-mono ${state.saveStatusOk ? 'text-green' : 'text-red'}" style="font-size: 0.7rem;">${escapeHtml(state.saveStatusMsg)}</div>`
    : '';

  let queryPanelHtml = '';
  if (state.isQueryOpen) {
    const moments = state.queryData?.moments || [];
    const assets = state.queryData?.assets || [];
    const momentsHtml = moments
      .map(m => {
        const curNote = m.is_current ? ' · current' : ' · → fill target';
        return `<button type="button" class="disjoint-target-chip${m.is_current ? '' : ' suggested'} btn-query-fill-moment" data-tag-moment="${escapeHtml(m.moment_name)}" title="Click to set '${escapeHtml(m.moment_name)}' as Target Moment">
          ${escapeHtml(m.moment_name)} <span style="opacity:0.75;">(${m.asset_count}${curNote})</span>
        </button>`;
      })
      .join('');
    const assetsHtml = !state.queryData
      ? '<div class="text-muted font-mono" style="font-size: 0.7rem;">Loading matching DB assets...</div>'
      : !assets.length
        ? '<div class="text-muted font-mono" style="font-size: 0.7rem;">No assets in the DB are saved under this tag yet. Click "💾 Save Tags Only" to record it for future lookups.</div>'
        : assets
          .map(
            a => `
                <div class="tag-db-asset-card btn-query-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(a.moment_name)} · ${escapeHtml(a.original_filename)}">
                  <img class="tag-db-asset-thumb" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
                  <div style="min-width: 0; flex: 1;">
                    <div class="font-mono" style="font-size: 0.69rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                      ${escapeHtml(a.original_filename)}
                    </div>
                    <div class="font-mono text-muted" style="font-size: 0.63rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                      ${escapeHtml(a.moment_name)} · ${a.score_normalized.toFixed(4)}
                    </div>
                  </div>
                </div>
              `
          )
          .join('');

    queryPanelHtml = `
      <div class="tag-db-query-panel">
        <div class="tag-db-query-header">
          <span class="font-mono" style="font-size: 0.72rem; font-weight: 600;">${escapeHtml(state.queryTitle)}</span>
          <button type="button" class="btn btn-xs btn-icon btn-engine-close-query" aria-label="Close DB Matches">✕</button>
        </div>
        ${momentsHtml ? `<div class="tag-db-moments-row">${momentsHtml}</div>` : ''}
        <div class="tag-db-assets-grid">${assetsHtml}</div>
      </div>
    `;
  }

  const hideInlineEngineSaves = Boolean(hooks.shouldHideInlineSaves?.(state));
  const saveOnlyLabel = state.saveOnlyLabel || (state.hideSaveUseBtn ? '💾 Save DB Tags (This Batch)' : '💾 Save Tags Only (Keep Name)');
  const saveOnlyBtnHtml = hideInlineEngineSaves
    ? `<span class="badge badge-xs badge-amber font-mono" title="Use the bottom Retag &amp; Reset Pipeline button to apply modified tags and reset pipeline back to M100">⚠️ Submit below to Retag &amp; Reset Pipeline</span>`
    : `<button type="button" class="btn btn-xs btn-outline btn-engine-save-only" ${state.isSaving ? 'disabled' : ''} title="Record tagging session into media_organizer.db for ONLY this Moment's selected assets without changing folder names">
            ${saveOnlyLabel}
          </button>`;
  const saveUseBtnHtml =
    state.hideSaveUseBtn || hideInlineEngineSaves
      ? ''
      : `<button type="button" class="btn btn-xs btn-purple btn-engine-save-use" ${state.isSaving ? 'disabled' : ''} title="Record tagging session into DB AND copy checked tags into Target Moment Album Name">
            ✨ Save Tags &amp; Use for Name
          </button>`;

  const republishV4BtnHtml =
    state.isAssetLevel && state.onRepublishAssetV4
      ? `<button type="button" class="btn btn-xs btn-purple btn-engine-republish-v4" ${state.isSaving ? 'disabled' : ''} title="Publish/Republish this selected asset using the v4 Pipeline into Apple Photos under Featured/[Category] (or Featured/[Moment] for People/Family assets) and prompt for publishing links">
            ${state.republishV4Label || '🚀 Republish v4'}
          </button>`
      : '';
  const createMomentBtnHtml =
    state.isAssetLevel && state.onCreateMomentFromAsset
      ? `<button type="button" class="btn btn-xs btn-cyan btn-engine-create-moment" ${state.isSaving ? 'disabled' : ''} title="Create a new Moment seeded with just this 1 asset (instead of an Asset Featured folder), then add same-day assets during Curation">
            ✨ Create Moment
          </button>`
      : '';

  mountEl.innerHTML = `
    <div class="disjoint-suggestion-box">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <strong style="font-size: 0.84rem; color: #f5f3ff;">${escapeHtml(state.titleLabel)} · <code>${escapeHtml(state.momentName || '—')}</code></strong>
          <span class="badge badge-xs ${sessBadgeClass} font-mono" style="white-space: normal; text-align: left; line-height: 1.35;">${escapeHtml(sessBadgeText)}</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
          ${copyBtnHtml}
          ${saveOnlyBtnHtml}
          ${republishV4BtnHtml}
          ${createMomentBtnHtml}
          ${saveUseBtnHtml}
        </div>
      </div>
      <div class="disjoint-suggested-headline">
        <span class="font-mono text-muted" style="font-size: 0.66rem; font-weight: 400; display: block; margin-bottom: 0.12rem;">Picked Tags (✓) → Flat Folder Name Preview · Click any pill text to query DB assets already tagged</span>
        <span>${escapeHtml(composed || '—')}</span>
        ${state.isAssetLevel
          ? (() => {
              const selFeat =
                state.tags.find(t => t.category === 'featured' && t.include_in_name) ||
                state.tags.find(t => t.category === 'featured');
              const v4Target = selFeat
                ? `Featured/${selFeat.tag_value}`
                : 'Featured/(add a Featured tag)';
              return `<div class="font-mono" style="font-size: 0.72rem; margin-top: 0.25rem; color: #c4b5fd;">🚀 v4 Photos Folder to Create: <strong>${escapeHtml(v4Target)}</strong></div>`;
            })()
          : ''}
      </div>
      <div class="disjoint-paradigm-grid">${colsHtml}</div>
      ${saveStatusHtml}
      ${queryPanelHtml}
    </div>
  `;

  // Wire all interactive events cleanly on this rendered card
  mountEl.querySelectorAll<HTMLInputElement>('.tag-pill-check').forEach(cb => {
    cb.addEventListener('change', () => {
      const c = cb.dataset.cat as MomentTagItem['category'];
      const v = cb.dataset.val || '';
      const item = state.tags.find(t => t.category === c && t.tag_value === v);
      if (item) item.include_in_name = cb.checked;
      state.onTagsChanged();
      renderTaggingEngineCard(state);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-pill-query-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = (btn.dataset.cat as MomentTagItem['category']) || 'activity';
      const v = btn.dataset.val || '';
      if (v) void queryDbAssetsForEngineState(state, v, c);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-pill-remove-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = btn.dataset.cat as MomentTagItem['category'];
      const v = btn.dataset.val || '';
      state.tags = state.tags.filter(t => !(t.category === c && t.tag_value === v));
      if (v) {
        state.removedTagValues.add(v.toLowerCase());
      }
      if (state.activeQueriedTagKey === `${c}:${v.toLowerCase()}`) {
        state.activeQueriedTagKey = '';
        state.isQueryOpen = false;
      }
      state.onTagsChanged();
      renderTaggingEngineCard(state);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.btn-quick-add-family').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = btn.dataset.family || '';
      if (f) addTagToEngineState(state, 'family_member', f, false);
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-engine-add-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = (btn.dataset.cat as MomentTagItem['category']) || 'activity';
      const inp = mountEl.querySelector<HTMLInputElement>(`.tag-engine-add-input[data-cat="${c}"]`);
      const val = (inp?.value || '').trim();
      if (!val) return;
      addTagToEngineState(state, c, val);
    });
  });

  const closeAllDropdowns = (exceptMenu?: HTMLElement | null): void => {
    mountEl.querySelectorAll<HTMLElement>('.tag-category-dropdown-menu.open').forEach(m => {
      if (m !== exceptMenu) m.classList.remove('open');
    });
  };

  const openCatDropdown = (catKey: MomentTagItem['category'], filterVal: string): void => {
    const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${catKey}"]`);
    if (!menuEl) return;
    closeAllDropdowns(menuEl);
    const catMeta = cats.find(c => c.key === catKey);
    populateTagCategoryDropdownMenu(menuEl, state, catKey, catMeta?.label || catKey, filterVal);
    menuEl.classList.remove('open-upward');
    menuEl.style.maxHeight = '';
    menuEl.classList.add('open');

    const anchorEl = menuEl.parentElement || menuEl;
    const rect = anchorEl.getBoundingClientRect();
    const clipEl = menuEl.closest<HTMLElement>('.modal-body');
    const clipRect = clipEl ? clipEl.getBoundingClientRect() : null;
    const visibleBottom = clipRect ? Math.min(window.innerHeight, clipRect.bottom) : window.innerHeight;
    const visibleTop = clipRect ? Math.max(0, clipRect.top) : 0;
    const spaceBelow = visibleBottom - rect.bottom - 10;
    const spaceAbove = rect.top - visibleTop - 10;
    if (spaceBelow < 180 && spaceAbove > spaceBelow) {
      menuEl.classList.add('open-upward');
      menuEl.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(spaceAbove)))}px`;
    } else {
      menuEl.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(spaceBelow)))}px`;
    }
  };

  mountEl.querySelectorAll<HTMLElement>('.tag-category-dropdown-menu').forEach(menuEl => {
    menuEl.addEventListener('mousedown', (e) => {
      // Prevent input blur when clicking or dragging the dropdown scrollbar
      e.preventDefault();
    });
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.tag-category-dropdown-toggle').forEach(btn => {
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const c = (btn.dataset.cat as MomentTagItem['category']) || 'activity';
      const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${c}"]`);
      const inp = mountEl.querySelector<HTMLInputElement>(`.tag-engine-add-input[data-cat="${c}"]`);
      if (menuEl?.classList.contains('open')) {
        menuEl.classList.remove('open');
      } else {
        openCatDropdown(c, inp?.value || '');
        inp?.focus();
      }
    });
  });

  mountEl.querySelectorAll<HTMLInputElement>('.tag-engine-add-input').forEach(inp => {
    const c = (inp.dataset.cat as MomentTagItem['category']) || 'activity';
    inp.addEventListener('focus', () => {
      openCatDropdown(c, inp.value);
    });
    inp.addEventListener('input', () => {
      openCatDropdown(c, inp.value);
    });
    inp.addEventListener('blur', () => {
      const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${c}"]`);
      if (menuEl) menuEl.classList.remove('open');
    });
    inp.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      const menuEl = mountEl.querySelector<HTMLElement>(`.tag-category-dropdown-menu[data-cat="${c}"]`);
      if (ke.key === 'Escape') {
        menuEl?.classList.remove('open');
        return;
      }
      if (ke.key === 'ArrowDown' || ke.key === 'ArrowUp') {
        ke.preventDefault();
        if (menuEl && !menuEl.classList.contains('open')) {
          openCatDropdown(c, inp.value);
        }
        const items = Array.from(
          menuEl?.querySelectorAll<HTMLButtonElement>('.tag-category-dropdown-item:not(.already-added)') || []
        );
        if (!items.length) return;
        const curIdx = items.findIndex(el => el.classList.contains('highlighted'));
        items.forEach(el => el.classList.remove('highlighted'));
        const nextIdx =
          ke.key === 'ArrowDown'
            ? (curIdx + 1) % items.length
            : (curIdx - 1 + items.length) % items.length;
        items[nextIdx].classList.add('highlighted');
        items[nextIdx].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (ke.key === 'Enter') {
        ke.preventDefault();
        const highlighted = menuEl?.querySelector<HTMLButtonElement>('.tag-category-dropdown-item.highlighted');
        const val = (highlighted?.dataset.val || inp.value).trim();
        if (!val) return;
        menuEl?.classList.remove('open');
        addTagToEngineState(state, c, val);
      }
    });
  });

  mountEl.querySelector('.btn-engine-save-only')?.addEventListener('click', () => {
    void saveMomentTagsForState(state, false);
  });
  mountEl.querySelector('.btn-engine-republish-v4')?.addEventListener('click', () => {
    if (state.onRepublishAssetV4) void state.onRepublishAssetV4();
  });
  mountEl.querySelector('.btn-engine-create-moment')?.addEventListener('click', () => {
    if (state.onCreateMomentFromAsset) state.onCreateMomentFromAsset();
  });
  mountEl.querySelector('.btn-engine-save-use')?.addEventListener('click', () => {
    void saveMomentTagsForState(state, true);
  });
  mountEl.querySelector('.btn-engine-copy-disjoint')?.addEventListener('click', () => {
    if (state.onCopyFromDisjoint) state.onCopyFromDisjoint();
  });
  mountEl.querySelector('.btn-engine-close-query')?.addEventListener('click', () => {
    state.activeQueriedTagKey = '';
    state.isQueryOpen = false;
    renderTaggingEngineCard(state);
  });

  mountEl.querySelectorAll<HTMLButtonElement>('.btn-query-fill-moment').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetName = btn.dataset.tagMoment || '';
      if (targetName) {
        hooks.onQueryFillMoment?.(targetName);
      }
    });
  });

  const qAssets = state.queryData?.assets || [];
  const qIdsList = qAssets.map(a => a.asset_id);
  mountEl.querySelectorAll<HTMLElement>('.btn-query-preview-asset').forEach(card => {
    card.addEventListener('click', () => {
      const aid = card.dataset.assetId || '';
      if (aid) {
        openCleanupPreviewModal(aid, {
          assetIds: qIdsList,
          groupLabel: state.queryTitle || 'DB Tag Assets',
          hideMarkRemoved: true
        });
      }
    });
  });
}

async function queryDbAssetsForEngineState(
  state: TaggingEngineState,
  tagValue: string,
  category: MomentTagItem['category']
): Promise<void> {
  state.activeQueriedTagKey = `${category}:${tagValue.toLowerCase()}`;
  state.isQueryOpen = true;
  state.queryTitle = `🔎 Querying DB for tag "${tagValue}"...`;
  state.queryData = null;
  renderTaggingEngineCard(state);

  try {
    const qs = new URLSearchParams({
      tag_value: tagValue,
      category,
      exclude_moment: state.momentName
    });
    const res = await fetch(`/api/media/memories/tags/by-tag?${qs.toString()}`);
    const data: TagLookupResponse = await res.json();
    if (!res.ok || !data.ok) {
      state.queryTitle = `🔎 DB Query Error: ${data.error || `HTTP ${res.status}`}`;
      state.queryData = { ok: false, assets: [], moments: [] };
      renderTaggingEngineCard(state);
      return;
    }

    (data.assets || []).forEach(a => {
      if (!candidateAssetMeta.has(a.asset_id)) {
        candidateAssetMeta.set(a.asset_id, {
          asset_id: a.asset_id,
          filename: a.original_filename,
          original_filename: a.original_filename,
          camera_model: 'Library',
          primary_owner: '',
          month: (a.date_created_utc || '').slice(0, 7),
          date_created_utc: a.date_created_utc || '',
          capture_timestamp: a.date_created_utc || '',
          file_size_bytes: 0,
          bytes: 0,
          file_size_mb: 0,
          score_normalized: a.score_normalized,
          score_quartile: a.score_normalized > 0.5315 ? 'Top (>0.5315)' : 'Library',
          assigned_moment: a.moment_name,
          media_type: a.media_type,
          duration_sec: 0,
          width: 0,
          height: 0,
          fps: 0
        });
      }
    });

    const totalAssets = data.total_assets ?? 0;
    const totalMoments = data.total_moments ?? 0;
    state.queryTitle = `🔎 DB Assets Tagged "${tagValue}" · ${totalAssets} asset(s) across ${totalMoments} moment(s)`;
    state.queryData = data;
    renderTaggingEngineCard(state);
  } catch (err: any) {
    state.queryTitle = `🔎 Error querying tag "${tagValue}": ${err?.message || 'Unknown'}`;
    state.queryData = { ok: false, assets: [], moments: [] };
    renderTaggingEngineCard(state);
  }
}

export async function saveMomentTagsForState(state: TaggingEngineState, applyToFolderName: boolean): Promise<void> {
  const assetIds = state.getSelectedAssetIds();
  if ((!state.momentName && !assetIds.length) || state.isSaving) return;
  const composed = composeMomentNameFromTags(state.tags, state.momentName);

  state.isSaving = true;
  state.saveStatusMsg = `Saving DB tags for "${state.momentName}"...`;
  state.saveStatusOk = true;
  renderTaggingEngineCard(state);

  try {
    const res = await fetch('/api/media/memories/tags/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moment_name: state.momentName,
        tags: state.tags.map(t => ({
          category: t.category,
          tag_value: t.tag_value,
          include_in_name: t.include_in_name
        })),
        asset_ids: assetIds,
        apply_to_folder_name: applyToFolderName,
        composed_name: applyToFolderName ? composed : null,
        merge_existing: true,
        removed_tags: Array.from(state.removedTagValues),
        include_all_moment_assets: Boolean(hooks.shouldIncludeAllMomentAssets?.(state)),
        is_asset_level: Boolean(state.isAssetLevel)
      })
    });
    const rawText = await res.text();
    let data: SaveMomentTagsResponse;
    try {
      data = rawText ? JSON.parse(rawText) : { ok: false };
    } catch {
      state.saveStatusOk = false;
      state.saveStatusMsg = `❌ Server returned HTTP ${res.status}: ${rawText.slice(0, 140) || 'Invalid JSON'}`;
      return;
    }
    if (!res.ok || !data.ok) {
      state.saveStatusOk = false;
      state.saveStatusMsg = `❌ Failed saving tags: ${data.error || `HTTP ${res.status}`}`;
      return;
    }

    state.removedTagValues.clear();
    if (Array.isArray(data.saved_tags)) {
      state.tags = data.saved_tags.map(t => ({ ...t }));
    }
    state.onSavedTags?.(state.tags);
    if (!state.isAssetLevel || (data.session_id && data.session_id > 0) || !state.lastSession) {
      state.lastSession = {
        session_id: data.session_id || 0,
        moment_name: state.momentName,
        apply_to_folder_name: applyToFolderName,
        composed_name: applyToFolderName ? composed : '',
        asset_count: data.assets_tagged ?? assetIds.length,
        created_at_utc: data.created_at_utc || '',
        metadata_summary: data.metadata_summary || formatUnifiedMetadataSummary(state.tags)
      };
    } else if (state.lastSession) {
      state.lastSession = {
        ...state.lastSession,
        metadata_summary: data.metadata_summary || formatUnifiedMetadataSummary(state.tags)
      };
    }

    hooks.onAfterSave?.(state, data);

    const updatedComposed = composeMomentNameFromTags(state.tags, state.momentName);
    if (applyToFolderName && (updatedComposed || composed)) {
      state.onUseForName(updatedComposed || composed);
    }
    state.onTagsChanged();

    const mergedNote = (data.merged_existing_count ?? 0) > 0 ? ` · merged ${data.merged_existing_count} existing DB tag(s)` : '';
    state.saveStatusOk = true;
    state.saveStatusMsg = state.isAssetLevel && !data.session_id
      ? `✅ ${data.tags_saved ?? state.tags.length} asset tag(s) saved in DB for "${state.momentName}" (${data.assets_tagged ?? assetIds.length} asset(s), folder name unchanged).`
      : applyToFolderName
        ? `✅ Session #${data.session_id}: ${data.tags_saved} tag(s) saved for ${data.assets_tagged} "${state.momentName}" asset(s)${mergedNote} & applied "${updatedComposed || composed}" to Target.`
        : `✅ Session #${data.session_id}: ${data.tags_saved} tag(s) saved in DB for "${state.momentName}" (${data.assets_tagged} asset(s)${mergedNote}, folder name unchanged).`;
  } catch (err: any) {
    state.saveStatusOk = false;
    state.saveStatusMsg = `❌ Network error saving tags: ${err?.message || 'Unknown error'}`;
  } finally {
    state.isSaving = false;
    renderTaggingEngineCard(state);
  }
}
