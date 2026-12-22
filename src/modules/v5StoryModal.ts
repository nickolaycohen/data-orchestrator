import type {
  V5AssetStoriesResponse,
  V5StoryCandidatesResponse,
  V5StoryItem,
} from '../types/api.ts';
import { renderBindAssetTab } from './v5StoryBindTab.ts';
import { cancelRangePreviewFetch, renderStoryEditorTab } from './v5StoryEditorTab.ts';
import {
  type V5AssetSeedContext,
  type V5BindingRole,
  type V5StoryEditorOptions,
  type V5StoryFormDraft,
  computeSeasonFromUtc,
  createEmptyDraft,
  slotsToFormFields,
} from './v5StoryModalHelpers.ts';

export type { V5AssetSeedContext, V5StoryEditorOptions };

type ModalMode = 'bind' | 'story';

let modalInitialized = false;
let currentMode: ModalMode = 'bind';
let currentAssetSeed: V5AssetSeedContext | null = null;
let currentAssetData: V5AssetStoriesResponse | null = null;
let editingStoryId: number | null = null;
let editingStoryData: V5StoryItem | null = null;
let editingBoundAssets: Array<any> = [];
let editingCandidates: V5StoryCandidatesResponse | null = null;
let allStoriesCache: V5StoryItem[] = [];
let allMilestonesCache: V5StoryItem[] = [];
let currentOnMutated: (() => void) | null = null;
let selectedBindStoryId: number | null = null;
let editingBindRole: V5BindingRole = 'featured';
let editingBindWhen = '';
let editingBindDetail = '';
let editingBindOverride = '';
let currentEditorOpts: V5StoryEditorOptions = {};
let storyFormDraft: V5StoryFormDraft = createEmptyDraft();

function notifyV5Mutated(): void {
  if (currentOnMutated) currentOnMutated();
  window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
}

function setStatus(msg: string, tone: 'muted' | 'ok' | 'err' = 'muted'): void {
  const el = document.getElementById('v5-story-modal-status');
  if (!el) return;
  el.textContent = msg;
  el.style.color = tone === 'ok' ? '#6ee7b7' : tone === 'err' ? '#fca5a5' : '';
}

function resetStoryEditorState(): void {
  cancelRangePreviewFetch();
  editingStoryId = null;
  editingStoryData = null;
  editingBoundAssets = [];
  editingCandidates = null;
  currentEditorOpts = {};
  storyFormDraft = createEmptyDraft();
}

function syncHeaderAndTabs(): void {
  const titleEl = document.getElementById('v5-story-modal-title');
  const tabsEl = document.getElementById('v5-story-modal-mode-tabs');
  if (titleEl) {
    if (currentMode === 'bind') {
      const fn = currentAssetData?.asset.original_filename || currentAssetSeed?.original_filename || 'Asset';
      titleEl.textContent = `📖 Bind ${fn} to v5 Story & Timeline`;
    } else if (editingStoryId) {
      titleEl.textContent = `✏️ Edit v5 Story #${editingStoryId}`;
    } else {
      titleEl.textContent = '📖 New v5 Story / Timeline Event';
    }
  }
  if (tabsEl) {
    if (currentAssetSeed) {
      tabsEl.style.display = 'inline-flex';
      const showSeparateNewBtn = currentMode === 'story' && editingStoryId !== null;
      tabsEl.innerHTML = `
        <button type="button" class="btn btn-xs ${currentMode === 'bind' ? 'btn-purple' : 'btn-outline'}" id="v5-tab-bind">🔗 Bind Asset</button>
        <button type="button" class="btn btn-xs ${currentMode === 'story' ? 'btn-purple' : 'btn-outline'}" id="v5-tab-story">${editingStoryId ? '✏️ Edit Story' : '➕ New Story'}</button>
        ${showSeparateNewBtn ? '<button type="button" class="btn btn-xs btn-outline" id="v5-tab-new-story">➕ New Story</button>' : ''}
      `;
      document.getElementById('v5-tab-bind')?.addEventListener('click', () => {
        currentMode = 'bind';
        resetStoryEditorState();
        syncHeaderAndTabs();
        renderModalBody();
      });
      document.getElementById('v5-tab-story')?.addEventListener('click', () => {
        if (currentMode !== 'story') {
          resetStoryEditorState();
          currentMode = 'story';
          setStatus('Create a new v5 Timeline Event, Umbrella, Ongoing Theme, or Milestone.', 'muted');
        }
        syncHeaderAndTabs();
        renderModalBody();
      });
      document.getElementById('v5-tab-new-story')?.addEventListener('click', () => {
        resetStoryEditorState();
        currentMode = 'story';
        setStatus('Create a new v5 Timeline Event, Umbrella, Ongoing Theme, or Milestone.', 'muted');
        syncHeaderAndTabs();
        renderModalBody();
      });
    } else {
      tabsEl.style.display = 'none';
      tabsEl.innerHTML = '';
    }
  }
}

export function setupV5StoryModal(): void {
  if (modalInitialized) return;
  modalInitialized = true;
  document.querySelectorAll<HTMLElement>('.btn-close-v5-story').forEach(btn => {
    btn.addEventListener('click', closeV5StoryModal);
  });
  document.getElementById('modal-v5-story')?.addEventListener('click', e => {
    if ((e.target as HTMLElement)?.id === 'modal-v5-story') {
      closeV5StoryModal();
    }
  });
}

export function closeV5StoryModal(): void {
  cancelRangePreviewFetch();
  document.getElementById('modal-v5-story')?.classList.remove('open');
}

function openBackdrop(): void {
  setupV5StoryModal();
  document.getElementById('modal-v5-story')?.classList.add('open');
}

export async function openV5AssetBindModal(
  asset: V5AssetSeedContext,
  onMutated?: () => void
): Promise<void> {
  currentAssetSeed = asset;
  currentOnMutated = onMutated || null;
  currentMode = 'bind';
  resetStoryEditorState();
  selectedBindStoryId = null;
  editingBindWhen = computeSeasonFromUtc(asset.date_created_utc);
  editingBindDetail = '';
  editingBindOverride = '';
  editingBindRole = 'featured';

  openBackdrop();
  syncHeaderAndTabs();
  setStatus('Loading v5 stories & suggestions...', 'muted');
  const bodyEl = document.getElementById('v5-story-modal-body');
  if (bodyEl) {
    bodyEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem;">Loading v5 stories...</div>';
  }

  await reloadAssetBindData(asset.asset_id);
}

async function reloadAssetBindData(assetId: string): Promise<void> {
  try {
    const res = await fetch(`/api/media/v5/asset/${encodeURIComponent(assetId)}/stories`);
    const data: V5AssetStoriesResponse = await res.json();
    if (!res.ok || !data.ok) {
      setStatus(`Error: ${data.error || `HTTP ${res.status}`}`, 'err');
      return;
    }
    currentAssetData = data;
    allStoriesCache = data.all_stories || [];
    allMilestonesCache = data.all_milestones || [];
    if (!editingBindWhen) editingBindWhen = data.asset.default_when_label || '';
    if (selectedBindStoryId === null) {
      selectedBindStoryId =
        data.suggested_events[0]?.story_id ??
        data.suggested_themes[0]?.story_id ??
        data.all_stories[0]?.story_id ??
        null;
      if (selectedBindStoryId !== null) {
        const sObj = allStoriesCache.find(s => s.story_id === selectedBindStoryId);
        if (sObj && (sObj.story_kind === 'theme' || sObj.timeline_significance === 'low')) {
          editingBindRole = 'example';
        }
      }
    }
    setStatus(
      `${data.bindings.length} bound · ${allStoriesCache.length} total v5 stories in DB`,
      'muted'
    );
    syncHeaderAndTabs();
    renderModalBody();
  } catch (err: any) {
    setStatus(`Network error: ${err?.message || 'Unknown error'}`, 'err');
  }
}

export async function openV5StoryEditorModal(
  opts: V5StoryEditorOptions,
  onMutated?: () => void
): Promise<void> {
  currentOnMutated = onMutated || null;
  currentEditorOpts = opts;
  if (!opts.initialAssetId) {
    currentAssetSeed = null;
    currentAssetData = null;
  }
  currentMode = 'story';
  editingStoryId = opts.storyId ?? null;
  editingStoryData = null;
  editingBoundAssets = [];
  editingCandidates = null;
  storyFormDraft = createEmptyDraft();

  openBackdrop();
  syncHeaderAndTabs();
  const bodyEl = document.getElementById('v5-story-modal-body');
  if (bodyEl) {
    bodyEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem;">Loading v5 story...</div>';
  }

  if (editingStoryId) {
    await loadStoryForEdit(editingStoryId);
  } else {
    try {
      const res = await fetch('/api/media/v5/stories');
      const d = await res.json();
      if (d?.ok) {
        allStoriesCache = d.all_stories || [];
        allMilestonesCache = d.milestones || [];
      }
    } catch {
      // non-fatal
    }
    storyFormDraft.story_kind = opts.defaultKind || 'event';
    storyFormDraft.timeline_significance =
      opts.defaultSignificance || (storyFormDraft.story_kind === 'theme' ? 'low' : 'high');
    storyFormDraft.title = opts.defaultTitle || '';
    storyFormDraft.start_utc = opts.defaultStartUtc || '';
    storyFormDraft.end_utc = opts.defaultEndUtc || '';
    storyFormDraft.anchor_utc = opts.defaultAnchorUtc || '';
    storyFormDraft.initial_asset_when =
      opts.initialAssetWhen || computeSeasonFromUtc(opts.defaultStartUtc || opts.defaultAnchorUtc);
    storyFormDraft.initial_binding_role =
      storyFormDraft.story_kind === 'theme' ? 'example' : 'featured';
    if (opts.initialAssetPeople?.length) {
      storyFormDraft.who = opts.initialAssetPeople.join(', ');
    }
    setStatus('Create a new v5 Timeline Event, Umbrella, Ongoing Theme, or Milestone.', 'muted');
    syncHeaderAndTabs();
    renderModalBody();
  }
}

async function loadStoryForEdit(storyId: number): Promise<void> {
  try {
    const [detailRes, candRes] = await Promise.all([
      fetch(`/api/media/v5/stories/${storyId}`),
      fetch(`/api/media/v5/stories/${storyId}/candidates?limit=100`),
    ]);
    const d = await detailRes.json();
    const c: V5StoryCandidatesResponse = await candRes.json().catch(() => ({ ok: false } as any));
    if (!detailRes.ok || !d?.ok) {
      setStatus(`Error: ${d?.error || `HTTP ${detailRes.status}`}`, 'err');
      return;
    }
    editingStoryData = d.story;
    editingBoundAssets = d.bound_assets || [];
    allStoriesCache = d.all_stories || [];
    allMilestonesCache = d.all_milestones || [];
    editingCandidates = c?.ok ? c : null;
    const s: V5StoryItem = d.story;
    const sl = slotsToFormFields(s.slots || d.slots);
    storyFormDraft = {
      ...createEmptyDraft(),
      story_kind: s.story_kind,
      timeline_significance: s.timeline_significance,
      title: s.title,
      parent_story_id: s.parent_story_id,
      since_milestone_id: s.since_milestone_id,
      narrative_template: s.narrative_template,
      story_prose: s.story_prose,
      start_utc: s.start_utc || '',
      end_utc: s.end_utc || '',
      anchor_utc: s.anchor_utc || '',
      date_precision: s.date_precision || 'day',
      device_filter: s.device_filter || [],
      use_all_devices: !(s.device_filter && s.device_filter.length > 0),
      ...sl,
    };
    setStatus(
      `Loaded Story #${storyId} · ${editingBoundAssets.length} bound asset(s)${
        editingCandidates ? ` · ${editingCandidates.window_total} in window` : ''
      }`,
      'muted'
    );
    syncHeaderAndTabs();
    renderModalBody();
  } catch (err: any) {
    setStatus(`Network error: ${err?.message || 'Unknown error'}`, 'err');
  }
}

function renderModalBody(): void {
  const bodyEl = document.getElementById('v5-story-modal-body');
  if (!bodyEl) return;
  if (currentMode === 'bind') {
    renderBindAssetTab(bodyEl, {
      data: currentAssetData,
      assetSeed: currentAssetSeed,
      allStories: allStoriesCache,
      getSelectedStoryId: () => selectedBindStoryId,
      setSelectedStoryId: id => {
        selectedBindStoryId = id;
      },
      getRole: () => editingBindRole,
      setRole: role => {
        editingBindRole = role;
      },
      getWhen: () => editingBindWhen,
      setWhen: val => {
        editingBindWhen = val;
      },
      getDetail: () => editingBindDetail,
      setDetail: val => {
        editingBindDetail = val;
      },
      getOverride: () => editingBindOverride,
      setOverride: val => {
        editingBindOverride = val;
      },
      setStatus,
      notifyMutated: notifyV5Mutated,
      reloadAssetBindData,
      onOpenStoryForEdit: sid => {
        editingStoryId = sid;
        currentMode = 'story';
        void loadStoryForEdit(sid);
      },
      onCreateStoryFromAsset: seed => {
        const dtDay = (seed.date_created_utc || '').slice(0, 10);
        editingStoryId = null;
        editingStoryData = null;
        editingBoundAssets = [];
        editingCandidates = null;
        currentEditorOpts = {
          initialAssetId: seed.asset_id,
          initialAssetFilename: seed.original_filename,
          initialAssetWhen: seed.default_when_label,
          initialAssetPeople: seed.people,
          initialProvenance: currentAssetSeed?.selection_provenance || {},
        };
        storyFormDraft = {
          ...createEmptyDraft(),
          story_kind: 'event',
          timeline_significance: 'high',
          start_utc: dtDay ? `${dtDay} 00:00:00` : '',
          end_utc: dtDay ? `${dtDay} 23:59:59` : '',
          who: seed.people.join(', '),
          initial_asset_when: seed.default_when_label || '',
          initial_binding_role: 'featured',
        };
        currentMode = 'story';
        syncHeaderAndTabs();
        renderModalBody();
      },
    });
  } else {
    renderStoryEditorTab(bodyEl, {
      editingStoryId,
      editingStoryData,
      editingBoundAssets,
      editingCandidates,
      allStories: allStoriesCache,
      allMilestones: allMilestonesCache,
      editorOpts: currentEditorOpts,
      draft: storyFormDraft,
      setStatus,
      notifyMutated: notifyV5Mutated,
      onReloadStory: loadStoryForEdit,
      onStorySaved: async (storyId, isNew) => {
        if (!isNew) {
          await loadStoryForEdit(storyId);
          setStatus('✅ v5 Story updated!', 'ok');
        } else if (currentAssetSeed) {
          selectedBindStoryId = storyId;
          currentMode = 'bind';
          await reloadAssetBindData(currentAssetSeed.asset_id);
          setStatus(`✅ Created "${storyFormDraft.title}" and bound asset!`, 'ok');
        } else {
          editingStoryId = storyId;
          await loadStoryForEdit(storyId);
          setStatus(`✅ Created v5 Story #${storyId}!`, 'ok');
        }
      },
      onStoryDeleted: async () => {
        if (currentAssetSeed) {
          selectedBindStoryId = null;
          editingStoryId = null;
          currentMode = 'bind';
          await reloadAssetBindData(currentAssetSeed.asset_id);
          setStatus('Deleted v5 Story.', 'ok');
        } else {
          closeV5StoryModal();
        }
      },
    });
  }
}
