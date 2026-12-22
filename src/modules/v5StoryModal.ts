import type {
  V5AssetStoriesResponse,
  V5DeviceFilterEntry,
  V5StoryCandidatesResponse,
  V5StoryItem,
  V5StorySlot,
} from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openAssetInAllMediaPhotos } from './assetStatusList.ts';

export interface V5AssetSeedContext {
  asset_id: string;
  original_filename?: string;
  date_created_utc?: string;
  device?: string;
  score_normalized?: number;
  people_rank_score?: number;
  recognized_people?: string[];
  selection_provenance?: Record<string, any>;
}

export interface V5StoryEditorOptions {
  storyId?: number | null;
  defaultKind?: 'theme' | 'milestone' | 'umbrella' | 'event';
  defaultSignificance?: 'low' | 'medium' | 'high';
  defaultTitle?: string;
  defaultStartUtc?: string;
  defaultEndUtc?: string;
  defaultAnchorUtc?: string;
  initialAssetId?: string;
  initialAssetFilename?: string;
  initialAssetWhen?: string;
  initialAssetPeople?: string[];
  initialProvenance?: Record<string, any>;
}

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

function notifyV5Mutated(): void {
  if (currentOnMutated) currentOnMutated();
  window.dispatchEvent(new CustomEvent('v5-stories-mutated'));
}
let selectedBindStoryId: number | null = null;
let editingBindRole: 'example' | 'featured' | 'curated' | 'include' | 'exclude' = 'featured';
let editingBindWhen = '';
let editingBindDetail = '';
let editingBindOverride = '';
let currentEditorOpts: V5StoryEditorOptions = {};
let storyFormDraft: {
  story_kind: 'theme' | 'milestone' | 'umbrella' | 'event';
  timeline_significance: 'low' | 'medium' | 'high';
  title: string;
  parent_story_id: number | null;
  since_milestone_id: number | null;
  narrative_template: string;
  story_prose: string;
  start_utc: string;
  end_utc: string;
  anchor_utc: string;
  date_precision: 'exact' | 'day' | 'month' | 'season' | 'year';
  who: string;
  passion: string;
  place: string;
  context: string;
  qualifier: string;
  device_filter: V5DeviceFilterEntry[];
  use_all_devices: boolean;
  initial_asset_detail: string;
  initial_asset_when: string;
  initial_binding_role: 'example' | 'featured' | 'curated' | 'include' | 'exclude';
} = createEmptyDraft();

function createEmptyDraft() {
  return {
    story_kind: 'event' as 'theme' | 'milestone' | 'umbrella' | 'event',
    timeline_significance: 'high' as 'low' | 'medium' | 'high',
    title: '',
    parent_story_id: null as number | null,
    since_milestone_id: null as number | null,
    narrative_template: '',
    story_prose: '',
    start_utc: '',
    end_utc: '',
    anchor_utc: '',
    date_precision: 'day' as 'exact' | 'day' | 'month' | 'season' | 'year',
    who: '',
    passion: '',
    place: '',
    context: '',
    qualifier: '',
    device_filter: [] as V5DeviceFilterEntry[],
    use_all_devices: true,
    initial_asset_detail: '',
    initial_asset_when: '',
    initial_binding_role: 'featured' as 'example' | 'featured' | 'curated' | 'include' | 'exclude',
  };
}

function setStatus(msg: string, tone: 'muted' | 'ok' | 'err' = 'muted'): void {
  const el = document.getElementById('v5-story-modal-status');
  if (!el) return;
  el.textContent = msg;
  el.style.color = tone === 'ok' ? '#6ee7b7' : tone === 'err' ? '#fca5a5' : '';
}

function computeSeasonFromUtc(dt?: string | null): string {
  const s = (dt || '').trim();
  if (s.length < 7) return '';
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  if (!y || !m) return '';
  if (m >= 3 && m <= 5) return `Spring ${y}`;
  if (m >= 6 && m <= 8) return `Summer ${y}`;
  if (m >= 9 && m <= 11) return `Fall ${y}`;
  return `Winter ${y}`;
}

function previewNarrativeClient(
  story: Partial<V5StoryItem>,
  opts: {
    filename?: string;
    when?: string;
    detail?: string;
    override?: string;
    sinceTitle?: string;
    parentTitle?: string;
  }
): string {
  if (opts.override && opts.override.trim()) {
    return opts.override.trim();
  }
  let base = (story.story_prose || story.narrative_template || story.title || '').trim();
  if (opts.when) base = base.replace(/\{when\}/g, `[${opts.when}]`);
  if (opts.detail) base = base.replace(/\{detail\}/g, `[${opts.detail}]`);
  if (opts.sinceTitle) base = base.replace(/\{since\}/g, `[${opts.sinceTitle}]`);
  if (opts.parentTitle) base = base.replace(/\{parent\}/g, `[${opts.parentTitle}]`);
  if (opts.filename) base = base.replace(/\{filename\}/g, opts.filename);
  base = base.replace(/\s{2,}/g, ' ').trim();

  const fn = (opts.filename || '').trim();
  if (fn && !base.includes(fn)) {
    if (base && !/[.!?]$/.test(base)) base += '.';
    const isLow = story.timeline_significance === 'low' || story.story_kind === 'theme';
    const w = (opts.when || '').trim();
    const d = (opts.detail || '').trim();
    let tail = '';
    if (isLow) {
      if (w && d) tail = `${fn} is an example from [${w}] of [${d}].`;
      else if (w) tail = `${fn} is an example from [${w}].`;
      else if (d) tail = `${fn} is an example of [${d}].`;
      else tail = `${fn} is an example of this story.`;
    } else {
      if (d && w) tail = `${fn} captures [${d}] from [{when}].`.replace('{when}', w);
      else if (d) tail = `${fn} captures [${d}].`;
      else if (w) tail = `${fn} from [${w}].`;
    }
    return tail ? `${base} ${tail}`.trim() : base;
  }
  return base;
}

function renderHighlightedSlots(text: string): string {
  return escapeHtml(text).replace(
    /\[([^\[\]]+)\]/g,
    '<span style="color:#a7f3d0;background:rgba(16,185,129,0.16);border:1px solid rgba(52,211,153,0.35);border-radius:3px;padding:0 0.22rem;">[$1]</span>'
  );
}

function slotsToFormFields(slots?: V5StorySlot[]): Pick<typeof storyFormDraft, 'who' | 'passion' | 'place' | 'context' | 'qualifier'> {
  const byType: Record<string, string[]> = {};
  (slots || []).forEach(sl => {
    const k = (sl.slot_type || '').toLowerCase();
    const v = (sl.slot_value || '').trim();
    if (!k || !v) return;
    if (!byType[k]) byType[k] = [];
    byType[k].push(v);
  });
  return {
    who: (byType.who || []).join(', '),
    passion: [...(byType.passion || []), ...(byType.activity || [])].join(', '),
    place: (byType.place || []).join(', '),
    context: [...(byType.context || []), ...(byType.when_label || [])].join(', '),
    qualifier: (byType.qualifier || []).join(', '),
  };
}

function formFieldsToSlots(): V5StorySlot[] {
  const out: V5StorySlot[] = [];
  const pushList = (type: string, csv: string) => {
    csv
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(v => out.push({ slot_type: type, slot_value: v }));
  };
  pushList('who', storyFormDraft.who);
  pushList(storyFormDraft.story_kind === 'theme' ? 'passion' : 'activity', storyFormDraft.passion);
  pushList('place', storyFormDraft.place);
  pushList('context', storyFormDraft.context);
  pushList('qualifier', storyFormDraft.qualifier);
  return out;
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
      tabsEl.innerHTML = `
        <button type="button" class="btn btn-xs ${currentMode === 'bind' ? 'btn-purple' : 'btn-outline'}" id="v5-tab-bind">🔗 Bind Asset</button>
        <button type="button" class="btn btn-xs ${currentMode === 'story' ? 'btn-purple' : 'btn-outline'}" id="v5-tab-story">${editingStoryId ? '✏️ Edit Story' : '➕ New Story'}</button>
      `;
      document.getElementById('v5-tab-bind')?.addEventListener('click', () => {
        currentMode = 'bind';
        syncHeaderAndTabs();
        renderModalBody();
      });
      document.getElementById('v5-tab-story')?.addEventListener('click', () => {
        currentMode = 'story';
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
  editingStoryId = null;
  editingStoryData = null;
  editingCandidates = null;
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
    renderBindAssetBody(bodyEl);
  } else {
    renderStoryEditorBody(bodyEl);
  }
}

function buildStorySelectOptions(selectedId: number | null): string {
  const groups: Array<{ label: string; items: V5StoryItem[] }> = [
    {
      label: '📅 Events & Umbrellas',
      items: allStoriesCache.filter(s => s.story_kind === 'event' || s.story_kind === 'umbrella'),
    },
    {
      label: '💫 Ongoing Themes (Low Timeline Significance)',
      items: allStoriesCache.filter(s => s.story_kind === 'theme'),
    },
    {
      label: '🚩 Milestones',
      items: allStoriesCache.filter(s => s.story_kind === 'milestone'),
    },
  ];
  const opts: string[] = [];
  groups.forEach(g => {
    if (!g.items.length) return;
    opts.push(`<optgroup label="${escapeHtml(g.label)}">`);
    g.items.forEach(s => {
      const range = s.start_utc ? ` (${s.start_utc.slice(0, 10)}${s.end_utc && s.end_utc.slice(0, 10) !== s.start_utc.slice(0, 10) ? `..${s.end_utc.slice(0, 10)}` : ''})` : s.anchor_utc ? ` (${s.anchor_utc.slice(0, 10)})` : ' (all time)';
      opts.push(
        `<option value="${s.story_id}"${s.story_id === selectedId ? ' selected' : ''}>${escapeHtml(s.title)}${escapeHtml(range)}</option>`
      );
    });
    opts.push('</optgroup>');
  });
  return opts.join('');
}

function renderBindAssetBody(bodyEl: HTMLElement): void {
  const data = currentAssetData;
  if (!data) {
    bodyEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem;">Loading...</div>';
    return;
  }
  const a = data.asset;
  const people = a.detected_people.length ? a.detected_people : (currentAssetSeed?.recognized_people || []);
  const selectedStory = allStoriesCache.find(s => s.story_id === selectedBindStoryId) || null;
  const parentStory = selectedStory?.parent_story_id ? allStoriesCache.find(s => s.story_id === selectedStory.parent_story_id) : undefined;
  const sinceStory = selectedStory?.since_milestone_id ? allStoriesCache.find(s => s.story_id === selectedStory.since_milestone_id) : undefined;
  const previewTxt = selectedStory
    ? previewNarrativeClient(selectedStory, {
        filename: a.original_filename,
        when: editingBindWhen,
        detail: editingBindDetail,
        override: editingBindOverride,
        parentTitle: parentStory?.title,
        sinceTitle: sinceStory?.title,
      })
    : '';

  const bindingsHtml = data.bindings.length
    ? data.bindings
        .map(b => {
          const kindIcon = b.story_kind === 'theme' ? '💫' : b.story_kind === 'milestone' ? '🚩' : b.story_kind === 'umbrella' ? '☂️' : '📅';
          return `
            <div style="padding: 0.55rem 0.65rem; border-radius: 6px; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(52, 211, 153, 0.3); display: flex; flex-direction: column; gap: 0.32rem;">
              <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
                <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
                  <strong style="font-size: 0.78rem; color: #f8fafc;">${kindIcon} ${escapeHtml(b.story_title || `Story #${b.story_id}`)}</strong>
                  <span class="badge badge-xs badge-green font-mono">${escapeHtml(b.binding_role)}</span>
                  ${b.asset_when_label ? `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(b.asset_when_label)}</span>` : ''}
                  ${b.asset_detail ? `<span class="badge badge-xs badge-cyan font-mono">${escapeHtml(b.asset_detail)}</span>` : ''}
                </div>
                <div style="display: flex; align-items: center; gap: 0.28rem;">
                  <button type="button" class="btn btn-xs btn-outline v5-copy-text" data-text="${escapeHtml(b.rendered_story)}" title="Copy shareable story text">📋 Copy</button>
                  <button type="button" class="btn btn-xs btn-outline v5-edit-binding" data-sid="${b.story_id}">✏️ Edit</button>
                  <button type="button" class="btn btn-xs btn-outline v5-open-story" data-sid="${b.story_id}">🛠️ Story</button>
                  <button type="button" class="btn btn-xs btn-red v5-unbind-asset" data-sid="${b.story_id}">🗑️</button>
                </div>
              </div>
              <div style="font-size: 0.74rem; color: #e2e8f0; line-height: 1.45;">${renderHighlightedSlots(b.rendered_story_marked || b.rendered_story)}</div>
            </div>
          `;
        })
        .join('')
    : '<div class="text-muted font-mono" style="font-size: 0.72rem;">Not yet bound to any v5 Story.</div>';

  const sugItems = [...data.suggested_events, ...data.suggested_themes];
  const suggestionsHtml = sugItems.length
    ? `
      <div style="display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.67rem;">SUGGESTED:</span>
        ${sugItems
          .map(s => {
            const ic = s.story_kind === 'theme' ? '💫' : '📅';
            return `<button type="button" class="badge badge-xs badge-purple font-mono v5-pick-suggestion" data-sid="${s.story_id}" style="cursor: pointer; border: none;">${ic} ${escapeHtml(s.title)}</button>`;
          })
          .join('')}
      </div>
    `
    : '';

  bodyEl.innerHTML = `
    <div style="display: flex; align-items: center; gap: 0.75rem; padding: 0.55rem 0.65rem; border-radius: 8px; background: rgba(15, 23, 42, 0.75); border: 1px solid var(--border-subtle);">
      <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" style="width: 60px; height: 60px; object-fit: cover; border-radius: 6px; flex-shrink: 0; border: 1px solid rgba(148,163,184,0.28);" />
      <div style="min-width: 0; flex: 1;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem;">
          <div class="font-mono" style="font-size: 0.8rem; font-weight: 700; color: #f8fafc;">${escapeHtml(a.original_filename)}</div>
          <button type="button" class="btn btn-xs btn-outline" id="v5-bind-open-all-media" title="Verify &amp; open '${escapeHtml(a.original_filename)}' in All-Media.photoslibrary (Source of Truth)" style="border-color: rgba(56, 189, 248, 0.45); color: #bae6fd;">📀 All-Media ↗</button>
        </div>
        <div class="font-mono text-muted" style="font-size: 0.7rem; margin-top: 0.15rem; display: flex; gap: 0.45rem; flex-wrap: wrap;">
          <span>UTC: ${escapeHtml(a.date_created_utc || '—')}</span>
          <span>Device: ${escapeHtml(a.camera_model || 'Unknown')} (${escapeHtml(a.owner_name)})</span>
          <span class="text-amber">⭐ ${(currentAssetSeed?.score_normalized ?? a.aesthetic_score).toFixed(4)}</span>
          ${typeof currentAssetSeed?.people_rank_score === 'number' ? `<span style="color:#38bdf8;">👥 Rank ${currentAssetSeed.people_rank_score.toFixed(4)}</span>` : ''}
        </div>
        ${people.length ? `<div style="margin-top: 0.22rem; display: flex; gap: 0.25rem; flex-wrap: wrap;">${people.map(p => `<span class="badge badge-xs badge-green font-mono">👥 ${escapeHtml(p)}</span>`).join('')}</div>` : ''}
      </div>
    </div>

    <div style="display: flex; flex-direction: column; gap: 0.4rem;">
      <div class="font-mono text-muted" style="font-size: 0.69rem; font-weight: 600;">BOUND v5 STORIES (${data.bindings.length})</div>
      ${bindingsHtml}
    </div>

    <div style="padding: 0.7rem; border-radius: 8px; background: rgba(30, 41, 59, 0.52); border: 1px solid rgba(168, 85, 247, 0.3); display: flex; flex-direction: column; gap: 0.55rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <strong style="font-size: 0.78rem; color: #e9d5ff;">🔗 Bind to Existing or New v5 Story</strong>
        <button type="button" class="btn btn-xs btn-cyan" id="v5-btn-create-from-asset">➕ New v5 Event / Theme for This Asset</button>
      </div>
      ${suggestionsHtml}
      ${
        allStoriesCache.length
          ? `
        <div style="display: grid; grid-template-columns: 2fr 1fr; gap: 0.5rem;">
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            Target Story
            <select id="v5-bind-story-select" class="form-control" style="margin-top: 0.2rem; font-size: 0.74rem;">${buildStorySelectOptions(selectedBindStoryId)}</select>
          </label>
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            Binding Role
            <select id="v5-bind-role-select" class="form-control" style="margin-top: 0.2rem; font-size: 0.74rem;">
              <option value="featured"${editingBindRole === 'featured' ? ' selected' : ''}>🌟 featured</option>
              <option value="example"${editingBindRole === 'example' ? ' selected' : ''}>💫 example (Theme)</option>
              <option value="curated"${editingBindRole === 'curated' ? ' selected' : ''}>✅ curated</option>
              <option value="include"${editingBindRole === 'include' ? ' selected' : ''}>➕ include (override)</option>
              <option value="exclude"${editingBindRole === 'exclude' ? ' selected' : ''}>🚫 exclude (override)</option>
            </select>
          </label>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 2fr; gap: 0.5rem;">
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            When Label (e.g. Summer 2026)
            <input type="text" id="v5-bind-when-input" class="form-control" value="${escapeHtml(editingBindWhen)}" placeholder="Summer 2026" style="margin-top: 0.2rem; font-size: 0.74rem;" />
          </label>
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            Asset Detail (what this photo captures)
            <input type="text" id="v5-bind-detail-input" class="form-control" value="${escapeHtml(editingBindDetail)}" placeholder="e.g. Horseshoe Falls, or blooming roses in our Garden" style="margin-top: 0.2rem; font-size: 0.74rem;" />
          </label>
        </div>
        <label class="font-mono text-muted" style="font-size: 0.68rem;">
          Optional Custom Story Override (blank = auto-render from template)
          <textarea id="v5-bind-override-input" class="form-control" rows="2" placeholder="Leave blank to use Story narrative template..." style="margin-top: 0.2rem; font-size: 0.73rem;">${escapeHtml(editingBindOverride)}</textarea>
        </label>
        <div style="padding: 0.5rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.55); border: 1px solid rgba(52, 211, 153, 0.25);">
          <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.2rem;">
            <span class="font-mono text-muted" style="font-size: 0.65rem;">LIVE SHAREABLE STORY PREVIEW</span>
            <button type="button" class="btn btn-xs btn-outline" id="v5-btn-copy-preview">📋 Copy Plain</button>
          </div>
          <div id="v5-bind-live-preview" style="font-size: 0.76rem; color: #f8fafc; line-height: 1.48;">${renderHighlightedSlots(previewTxt)}</div>
        </div>
        <div style="display: flex; justify-content: flex-end; gap: 0.45rem;">
          <button type="button" class="btn btn-sm btn-purple" id="v5-btn-save-binding">💾 Save Binding</button>
        </div>
      `
          : '<div class="text-muted font-mono" style="font-size: 0.74rem;">No v5 Stories exist yet. Click <strong>➕ New v5 Event / Theme for This Asset</strong> above to create your first one!</div>'
      }
    </div>
  `;

  document.getElementById('v5-bind-open-all-media')?.addEventListener('click', e => {
    void openAssetInAllMediaPhotos(a.asset_id, a.original_filename, e.currentTarget as HTMLButtonElement);
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-copy-text').forEach(btn => {
    btn.addEventListener('click', () => {
      void copyText(btn.dataset.text || '', btn);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-edit-binding').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      const b = data.bindings.find(x => x.story_id === sid);
      if (!b) return;
      selectedBindStoryId = sid;
      editingBindRole = b.binding_role;
      editingBindWhen = b.asset_when_label || '';
      editingBindDetail = b.asset_detail || '';
      editingBindOverride = b.rendered_story_override || '';
      renderBindAssetBody(bodyEl);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-open-story').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      if (!sid) return;
      editingStoryId = sid;
      currentMode = 'story';
      void loadStoryForEdit(sid);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-unbind-asset').forEach(btn => {
    btn.addEventListener('click', async () => {
      const sid = Number(btn.dataset.sid || '0');
      if (!sid || !window.confirm('Unbind this asset from the v5 Story?')) return;
      const res = await fetch(`/api/media/v5/stories/${sid}/assets/${encodeURIComponent(a.asset_id)}`, {
        method: 'DELETE',
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        setStatus(`Unbind failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
        return;
      }
      notifyV5Mutated();
      await reloadAssetBindData(a.asset_id);
      setStatus('Unbound asset from Story.', 'ok');
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-pick-suggestion').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      selectedBindStoryId = sid;
      const sObj = allStoriesCache.find(s => s.story_id === sid);
      if (sObj && (sObj.story_kind === 'theme' || sObj.timeline_significance === 'low')) {
        editingBindRole = 'example';
      } else {
        editingBindRole = 'featured';
      }
      renderBindAssetBody(bodyEl);
    });
  });
  document.getElementById('v5-btn-create-from-asset')?.addEventListener('click', () => {
    const dtDay = (a.date_created_utc || '').slice(0, 10);
    editingStoryId = null;
    editingStoryData = null;
    editingBoundAssets = [];
    editingCandidates = null;
    currentEditorOpts = {
      initialAssetId: a.asset_id,
      initialAssetFilename: a.original_filename,
      initialAssetWhen: a.default_when_label,
      initialAssetPeople: people,
      initialProvenance: currentAssetSeed?.selection_provenance || {},
    };
    storyFormDraft = {
      ...createEmptyDraft(),
      story_kind: 'event',
      timeline_significance: 'high',
      start_utc: dtDay ? `${dtDay} 00:00:00` : '',
      end_utc: dtDay ? `${dtDay} 23:59:59` : '',
      who: people.join(', '),
      initial_asset_when: a.default_when_label || '',
      initial_binding_role: 'featured',
    };
    currentMode = 'story';
    syncHeaderAndTabs();
    renderModalBody();
  });

  const updateLivePreview = () => {
    const prevEl = document.getElementById('v5-bind-live-preview');
    const st = allStoriesCache.find(s => s.story_id === selectedBindStoryId);
    if (!prevEl || !st) return;
    const pS = st.parent_story_id ? allStoriesCache.find(s => s.story_id === st.parent_story_id) : undefined;
    const sS = st.since_milestone_id ? allStoriesCache.find(s => s.story_id === st.since_milestone_id) : undefined;
    prevEl.innerHTML = renderHighlightedSlots(
      previewNarrativeClient(st, {
        filename: a.original_filename,
        when: editingBindWhen,
        detail: editingBindDetail,
        override: editingBindOverride,
        parentTitle: pS?.title,
        sinceTitle: sS?.title,
      })
    );
  };

  document.getElementById('v5-bind-story-select')?.addEventListener('change', e => {
    selectedBindStoryId = Number((e.target as HTMLSelectElement).value || '0') || null;
    updateLivePreview();
  });
  document.getElementById('v5-bind-role-select')?.addEventListener('change', e => {
    editingBindRole = (e.target as HTMLSelectElement).value as typeof editingBindRole;
  });
  document.getElementById('v5-bind-when-input')?.addEventListener('input', e => {
    editingBindWhen = (e.target as HTMLInputElement).value;
    updateLivePreview();
  });
  document.getElementById('v5-bind-detail-input')?.addEventListener('input', e => {
    editingBindDetail = (e.target as HTMLInputElement).value;
    updateLivePreview();
  });
  document.getElementById('v5-bind-override-input')?.addEventListener('input', e => {
    editingBindOverride = (e.target as HTMLTextAreaElement).value;
    updateLivePreview();
  });
  document.getElementById('v5-btn-copy-preview')?.addEventListener('click', e => {
    const plain = document.getElementById('v5-bind-live-preview')?.textContent || '';
    void copyText(plain.replace(/\[([^\[\]]+)\]/g, '$1'), e.currentTarget as HTMLButtonElement);
  });
  document.getElementById('v5-btn-save-binding')?.addEventListener('click', async () => {
    if (!selectedBindStoryId) return;
    setStatus('Saving binding...', 'muted');
    const res = await fetch(`/api/media/v5/stories/${selectedBindStoryId}/bind-asset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        asset_id: a.asset_id,
        binding_role: editingBindRole,
        asset_when_label: editingBindWhen.trim(),
        asset_detail: editingBindDetail.trim(),
        rendered_story_override: editingBindOverride.trim(),
        selection_provenance: currentAssetSeed?.selection_provenance || {},
      }),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d?.ok) {
      setStatus(`Failed saving binding: ${d?.error || `HTTP ${res.status}`}`, 'err');
      return;
    }
    notifyV5Mutated();
    editingBindDetail = '';
    editingBindOverride = '';
    await reloadAssetBindData(a.asset_id);
    setStatus('✅ Binding saved to v5 DB!', 'ok');
  });
}

function renderStoryEditorBody(bodyEl: HTMLElement): void {
  const dr = storyFormDraft;
  const isTemporal = dr.story_kind !== 'theme';
  const parentOpts = allStoriesCache
    .filter(s => s.story_id !== editingStoryId)
    .map(
      s =>
        `<option value="${s.story_id}"${s.story_id === dr.parent_story_id ? ' selected' : ''}>[${escapeHtml(s.story_kind)}] ${escapeHtml(s.title)}</option>`
    )
    .join('');
  const milestoneOpts = allMilestonesCache
    .filter(s => s.story_id !== editingStoryId)
    .map(
      s =>
        `<option value="${s.story_id}"${s.story_id === dr.since_milestone_id ? ' selected' : ''}>${escapeHtml(s.title)}${s.anchor_utc ? ` (${s.anchor_utc.slice(0, 10)})` : ''}</option>`
    )
    .join('');

  const devicesSection = editingStoryId && editingCandidates && isTemporal
    ? `
      <div style="padding: 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.45); border: 1px solid rgba(56, 189, 248, 0.28); display: flex; flex-direction: column; gap: 0.4rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <span class="font-mono" style="font-size: 0.7rem; color: #bae6fd; font-weight: 600;">
            📱 Parallel Events — Device / Owner Scope (${editingCandidates.effective_total} of ${editingCandidates.window_total} in UTC window${editingCandidates.filtered_out_by_device ? ` · ${editingCandidates.filtered_out_by_device} filtered out` : ''})
          </span>
          <label class="font-mono text-muted" style="font-size: 0.68rem; display: inline-flex; align-items: center; gap: 0.3rem; cursor: pointer;">
            <input type="checkbox" id="v5-use-all-devices" ${dr.use_all_devices ? 'checked' : ''} />
            Default: All devices in window
          </label>
        </div>
        ${
          editingCandidates.devices_in_window.length
            ? `<div style="display: flex; gap: 0.45rem; flex-wrap: wrap;">
                ${editingCandidates.devices_in_window
                  .map(
                    dv => `
                  <label class="font-mono" style="font-size: 0.68rem; padding: 0.2rem 0.45rem; border-radius: 5px; background: rgba(30, 41, 59, 0.7); border: 1px solid rgba(148, 163, 184, 0.25); display: inline-flex; align-items: center; gap: 0.3rem; cursor: pointer;">
                    <input type="checkbox" class="v5-device-filter-cb" data-owner="${escapeHtml(dv.owner_name)}" data-cam="${escapeHtml(dv.camera_model)}" ${dr.use_all_devices || dv.selected ? 'checked' : ''} ${dr.use_all_devices ? 'disabled' : ''} />
                    <span><strong>${escapeHtml(dv.owner_name)}</strong> · ${escapeHtml(dv.camera_model)} (${dv.asset_count})</span>
                  </label>
                `
                  )
                  .join('')}
              </div>`
            : '<div class="text-muted font-mono" style="font-size: 0.68rem;">No assets currently fall inside this UTC window.</div>'
        }
      </div>
    `
    : '';

  const boundSection = editingStoryId && editingBoundAssets.length
    ? `
      <div style="display: flex; flex-direction: column; gap: 0.3rem;">
        <div class="font-mono text-muted" style="font-size: 0.69rem; font-weight: 600;">BOUND ASSETS (${editingBoundAssets.length})</div>
        <div style="display: flex; flex-direction: column; gap: 0.28rem; max-height: 170px; overflow-y: auto;">
          ${editingBoundAssets
            .map(
              ba => `
            <div style="display: flex; align-items: center; gap: 0.5rem; padding: 0.3rem 0.45rem; border-radius: 5px; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(148, 163, 184, 0.16);">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(ba.asset_id)}" alt="" style="width: 32px; height: 32px; object-fit: cover; border-radius: 4px; cursor: pointer;" class="v5-bound-preview" data-aid="${escapeHtml(ba.asset_id)}" />
              <div style="min-width: 0; flex: 1;">
                <div class="font-mono" style="font-size: 0.7rem; color: #f8fafc;">${escapeHtml(ba.original_filename)} <span class="badge badge-xs badge-green">${escapeHtml(ba.binding_role)}</span>${ba.asset_detail ? ` · <span style="color:#7dd3fc;">${escapeHtml(ba.asset_detail)}</span>` : ''}</div>
                <div class="text-muted" style="font-size: 0.66rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(ba.rendered_story)}</div>
              </div>
              <button type="button" class="btn btn-xs btn-red v5-editor-unbind" data-aid="${escapeHtml(ba.asset_id)}">✕</button>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `
    : '';

  const initAssetSection = !editingStoryId && currentEditorOpts.initialAssetId
    ? `
      <div style="padding: 0.55rem 0.65rem; border-radius: 6px; background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(52, 211, 153, 0.28); display: grid; grid-template-columns: 1fr 1fr 2fr; gap: 0.45rem;">
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          Initial Asset Role
          <select id="v5-init-role" class="form-control" style="margin-top: 0.18rem; font-size: 0.72rem;">
            <option value="featured"${dr.initial_binding_role === 'featured' ? ' selected' : ''}>🌟 featured</option>
            <option value="example"${dr.initial_binding_role === 'example' ? ' selected' : ''}>💫 example</option>
            <option value="curated"${dr.initial_binding_role === 'curated' ? ' selected' : ''}>✅ curated</option>
          </select>
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          When Label
          <input type="text" id="v5-init-when" class="form-control" value="${escapeHtml(dr.initial_asset_when)}" placeholder="Summer 2026" style="margin-top: 0.18rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          Asset Detail (${escapeHtml(currentEditorOpts.initialAssetFilename || currentEditorOpts.initialAssetId.slice(0, 8))})
          <input type="text" id="v5-init-detail" class="form-control" value="${escapeHtml(dr.initial_asset_detail)}" placeholder="e.g. Horseshoe Falls" style="margin-top: 0.18rem; font-size: 0.72rem;" />
        </label>
      </div>
    `
    : '';

  bodyEl.innerHTML = `
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
      <div class="cleanup-filter-group" style="padding: 0.12rem 0.25rem;">
        ${(['event', 'umbrella', 'theme', 'milestone'] as const)
          .map(
            k =>
              `<button type="button" class="cleanup-preview-sort-btn v5-kind-btn ${dr.story_kind === k ? 'active' : ''}" data-kind="${k}">${
                k === 'event' ? '📅 Event' : k === 'umbrella' ? '☂️ Umbrella' : k === 'theme' ? '💫 Ongoing Theme' : '🚩 Milestone'
              }</button>`
          )
          .join('')}
      </div>
      <div class="cleanup-filter-group" style="padding: 0.12rem 0.25rem;" title="Timeline significance">
        <span class="font-mono text-muted" style="font-size: 0.64rem; padding: 0 0.25rem;">SIG:</span>
        ${(['high', 'medium', 'low'] as const)
          .map(
            s =>
              `<button type="button" class="cleanup-preview-sort-btn v5-sig-btn ${dr.timeline_significance === s ? 'active' : ''}" data-sig="${s}">${
                s === 'high' ? 'High' : s === 'medium' ? 'Medium' : 'Low (All-time)'
              }</button>`
          )
          .join('')}
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 0.5rem;">
      <label class="font-mono text-muted" style="font-size: 0.68rem;">
        Story Title *
        <input type="text" id="v5-story-title" class="form-control" value="${escapeHtml(dr.title)}" placeholder="e.g. Benny's Live Flowers, or Canadian Niagara Falls" style="margin-top: 0.2rem; font-size: 0.76rem;" />
      </label>
      <label class="font-mono text-muted" style="font-size: 0.68rem;">
        Parent Story (Theme / Umbrella)
        <select id="v5-story-parent" class="form-control" style="margin-top: 0.2rem; font-size: 0.72rem;">
          <option value="">— None —</option>
          ${parentOpts}
        </select>
      </label>
      <label class="font-mono text-muted" style="font-size: 0.68rem;">
        Since Milestone (optional)
        <select id="v5-story-since" class="form-control" style="margin-top: 0.2rem; font-size: 0.72rem;">
          <option value="">— None —</option>
          ${milestoneOpts}
        </select>
      </label>
    </div>

    ${
      isTemporal
        ? `
      <div style="display: grid; grid-template-columns: 1fr 1fr 1fr 0.75fr; gap: 0.5rem;">
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          start_utc (UTC)
          <input type="text" id="v5-story-start" class="form-control font-mono" value="${escapeHtml(dr.start_utc)}" placeholder="YYYY-MM-DD HH:MM:SS" style="margin-top: 0.2rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          end_utc (UTC)
          <input type="text" id="v5-story-end" class="form-control font-mono" value="${escapeHtml(dr.end_utc)}" placeholder="YYYY-MM-DD HH:MM:SS" style="margin-top: 0.2rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          anchor_utc (Milestone/point)
          <input type="text" id="v5-story-anchor" class="form-control font-mono" value="${escapeHtml(dr.anchor_utc)}" placeholder="YYYY-MM-DD HH:MM:SS" style="margin-top: 0.2rem; font-size: 0.72rem;" />
        </label>
        <label class="font-mono text-muted" style="font-size: 0.67rem;">
          Precision
          <select id="v5-story-prec" class="form-control" style="margin-top: 0.2rem; font-size: 0.72rem;">
            ${(['exact', 'day', 'month', 'season', 'year'] as const)
              .map(p => `<option value="${p}"${dr.date_precision === p ? ' selected' : ''}>${p}</option>`)
              .join('')}
          </select>
        </label>
      </div>
    `
        : '<div class="font-mono text-muted" style="font-size: 0.69rem; padding: 0.3rem 0.5rem; border-radius: 5px; background: rgba(168, 85, 247, 0.08); border: 1px solid rgba(168, 85, 247, 0.22);">💫 Ongoing Theme (low timeline significance) — does not stretch a bar across the timeline. Bound example assets pin to their capture dates.</div>'
    }

    <div style="display: flex; flex-direction: column; gap: 0.35rem;">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
        <span class="font-mono text-muted" style="font-size: 0.68rem;">NARRATIVE TEMPLATE (use <code>[slot]</code> brackets for structured story highlights)</span>
        <div style="display: flex; gap: 0.3rem; flex-wrap: wrap;">
          <button type="button" class="btn btn-xs btn-outline v5-preset-btn" data-preset="passion">💫 Passion Preset</button>
          <button type="button" class="btn btn-xs btn-outline v5-preset-btn" data-preset="trip">📅 Event / Trip Preset</button>
          <button type="button" class="btn btn-xs btn-outline v5-preset-btn" data-preset="milestone">🚩 Milestone Preset</button>
        </div>
      </div>
      <textarea id="v5-story-template" class="form-control" rows="3" placeholder="[Who] loves [passion] in [place] [all the time]. Since [milestone], ..." style="margin-top: 0; font-size: 0.75rem;">${escapeHtml(dr.narrative_template)}</textarea>
      <div id="v5-story-live-preview" style="padding: 0.45rem 0.6rem; border-radius: 6px; background: rgba(2, 6, 23, 0.5); border: 1px solid rgba(52, 211, 153, 0.24); font-size: 0.74rem; color: #f8fafc; line-height: 1.45;">${renderHighlightedSlots(dr.narrative_template || dr.title || 'Story preview will appear here...')}</div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.45rem;">
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Who (comma-sep)<input type="text" id="v5-slot-who" class="form-control" value="${escapeHtml(dr.who)}" placeholder="Benny, Roberto" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Passion / Activity<input type="text" id="v5-slot-passion" class="form-control" value="${escapeHtml(dr.passion)}" placeholder="fishing, plant flowers" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Place<input type="text" id="v5-slot-place" class="form-control" value="${escapeHtml(dr.place)}" placeholder="our Garden, Colonial Lake" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Context / When<input type="text" id="v5-slot-context" class="form-control" value="${escapeHtml(dr.context)}" placeholder="Summer 2022, visiting USA" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
      <label class="font-mono text-muted" style="font-size: 0.66rem;">Qualifiers<input type="text" id="v5-slot-qualifier" class="form-control" value="${escapeHtml(dr.qualifier)}" placeholder="multiday, four of us" style="margin-top: 0.16rem; font-size: 0.72rem;" /></label>
    </div>

    ${devicesSection}
    ${initAssetSection}
    ${boundSection}

    <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; padding-top: 0.3rem; border-top: 1px solid var(--border-subtle);">
      ${editingStoryId ? '<button type="button" class="btn btn-sm btn-red" id="v5-btn-delete-story">🗑️ Delete Story</button>' : '<span></span>'}
      <button type="button" class="btn btn-sm btn-purple" id="v5-btn-save-story">${editingStoryId ? '💾 Save Changes' : '✨ Create v5 Story'}</button>
    </div>
  `;

  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-kind-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      dr.story_kind = (btn.dataset.kind || 'event') as typeof dr.story_kind;
      if (dr.story_kind === 'theme') dr.timeline_significance = 'low';
      else if (dr.timeline_significance === 'low') dr.timeline_significance = 'high';
      renderStoryEditorBody(bodyEl);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-sig-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      dr.timeline_significance = (btn.dataset.sig || 'high') as typeof dr.timeline_significance;
      renderStoryEditorBody(bodyEl);
    });
  });
  document.getElementById('v5-story-title')?.addEventListener('input', e => {
    dr.title = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-story-parent')?.addEventListener('change', e => {
    const v = Number((e.target as HTMLSelectElement).value || '0');
    dr.parent_story_id = v > 0 ? v : null;
  });
  document.getElementById('v5-story-since')?.addEventListener('change', e => {
    const v = Number((e.target as HTMLSelectElement).value || '0');
    dr.since_milestone_id = v > 0 ? v : null;
  });
  document.getElementById('v5-story-start')?.addEventListener('input', e => {
    dr.start_utc = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-story-end')?.addEventListener('input', e => {
    dr.end_utc = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-story-anchor')?.addEventListener('input', e => {
    dr.anchor_utc = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-story-prec')?.addEventListener('change', e => {
    dr.date_precision = (e.target as HTMLSelectElement).value as typeof dr.date_precision;
  });
  document.getElementById('v5-story-template')?.addEventListener('input', e => {
    dr.narrative_template = (e.target as HTMLTextAreaElement).value;
    const prev = document.getElementById('v5-story-live-preview');
    if (prev) prev.innerHTML = renderHighlightedSlots(dr.narrative_template || dr.title || 'Story preview will appear here...');
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.preset;
      const who = dr.who || 'Who';
      const place = dr.place || 'place';
      if (p === 'passion') {
        dr.story_kind = 'theme';
        dr.timeline_significance = 'low';
        dr.narrative_template = `[${who}] is passionate about [${dr.passion || 'passion'}] in [${place}] [all the time]. Since [milestone], they love to revisit it.`;
      } else if (p === 'trip') {
        dr.story_kind = 'event';
        dr.timeline_significance = 'high';
        dr.narrative_template = `In [${dr.context || computeSeasonFromUtc(dr.start_utc) || 'Season Year'}] when [context], [${who}] travelled to [${place}] for [multiday] to [${dr.passion || 'explore'}].`;
      } else {
        dr.story_kind = 'milestone';
        dr.timeline_significance = 'high';
        dr.narrative_template = `[${who}] marked [${dr.title || 'milestone'}] at [${place}].`;
      }
      renderStoryEditorBody(bodyEl);
    });
  });

  (['who', 'passion', 'place', 'context', 'qualifier'] as const).forEach(k => {
    document.getElementById(`v5-slot-${k}`)?.addEventListener('input', e => {
      dr[k] = (e.target as HTMLInputElement).value;
    });
  });

  document.getElementById('v5-use-all-devices')?.addEventListener('change', e => {
    dr.use_all_devices = (e.target as HTMLInputElement).checked;
    if (dr.use_all_devices) dr.device_filter = [];
    else if (editingCandidates) {
      dr.device_filter = editingCandidates.devices_in_window.map(d => ({
        owner_name: d.owner_name,
        camera_model: d.camera_model,
      }));
    }
    renderStoryEditorBody(bodyEl);
  });
  bodyEl.querySelectorAll<HTMLInputElement>('.v5-device-filter-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const checked: V5DeviceFilterEntry[] = [];
      bodyEl.querySelectorAll<HTMLInputElement>('.v5-device-filter-cb').forEach(c => {
        if (c.checked) {
          checked.push({ owner_name: c.dataset.owner || '', camera_model: c.dataset.cam || '' });
        }
      });
      dr.device_filter = checked;
    });
  });

  document.getElementById('v5-init-role')?.addEventListener('change', e => {
    dr.initial_binding_role = (e.target as HTMLSelectElement).value as typeof dr.initial_binding_role;
  });
  document.getElementById('v5-init-when')?.addEventListener('input', e => {
    dr.initial_asset_when = (e.target as HTMLInputElement).value;
  });
  document.getElementById('v5-init-detail')?.addEventListener('input', e => {
    dr.initial_asset_detail = (e.target as HTMLInputElement).value;
  });

  bodyEl.querySelectorAll<HTMLElement>('.v5-bound-preview').forEach(img => {
    img.addEventListener('click', () => {
      const aid = img.dataset.aid || '';
      if (!aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: editingBoundAssets.map(x => x.asset_id),
        groupLabel: editingStoryData?.title || 'v5 Story Assets',
        hideMarkRemoved: true,
      });
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-editor-unbind').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.aid || '';
      if (!editingStoryId || !aid || !window.confirm('Unbind this asset from the v5 Story?')) return;
      const res = await fetch(`/api/media/v5/stories/${editingStoryId}/assets/${encodeURIComponent(aid)}`, {
        method: 'DELETE',
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        setStatus(`Unbind failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
        return;
      }
      notifyV5Mutated();
      await loadStoryForEdit(editingStoryId);
    });
  });

  document.getElementById('v5-btn-save-story')?.addEventListener('click', async () => {
    if (!dr.title.trim()) {
      setStatus('Story title is required.', 'err');
      return;
    }
    const payload: Record<string, any> = {
      title: dr.title.trim(),
      story_kind: dr.story_kind,
      timeline_significance: dr.timeline_significance,
      parent_story_id: dr.parent_story_id,
      since_milestone_id: dr.since_milestone_id,
      narrative_template: dr.narrative_template,
      story_prose: dr.story_prose,
      start_utc: isTemporal ? dr.start_utc.trim() || null : null,
      end_utc: isTemporal ? dr.end_utc.trim() || null : null,
      anchor_utc: isTemporal ? dr.anchor_utc.trim() || null : null,
      date_precision: dr.date_precision,
      device_filter: dr.use_all_devices ? [] : dr.device_filter,
      slots: formFieldsToSlots(),
    };
    setStatus('Saving v5 Story...', 'muted');
    if (editingStoryId) {
      const res = await fetch(`/api/media/v5/stories/${editingStoryId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        setStatus(`Save failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
        return;
      }
      notifyV5Mutated();
      await loadStoryForEdit(editingStoryId);
      setStatus('✅ v5 Story updated!', 'ok');
    } else {
      if (currentEditorOpts.initialAssetId) {
        payload.initial_asset_id = currentEditorOpts.initialAssetId;
        payload.initial_binding_role = dr.initial_binding_role;
        payload.initial_asset_when_label = dr.initial_asset_when.trim();
        payload.initial_asset_detail = dr.initial_asset_detail.trim();
        payload.initial_provenance = currentEditorOpts.initialProvenance || {};
      }
      const res = await fetch('/api/media/v5/stories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        setStatus(`Create failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
        return;
      }
      const createdId = d.story?.story_id;
      notifyV5Mutated();
      if (currentAssetSeed) {
        selectedBindStoryId = createdId;
        currentMode = 'bind';
        await reloadAssetBindData(currentAssetSeed.asset_id);
        setStatus(`✅ Created "${dr.title}" and bound asset!`, 'ok');
      } else if (createdId) {
        editingStoryId = createdId;
        await loadStoryForEdit(createdId);
        setStatus(`✅ Created v5 Story #${createdId}!`, 'ok');
      }
    }
  });

  document.getElementById('v5-btn-delete-story')?.addEventListener('click', async () => {
    if (!editingStoryId) return;
    if (!window.confirm(`Delete v5 Story "${dr.title}" and all its asset bindings? (All-Media & v1-v4 are untouched.)`)) return;
    const res = await fetch(`/api/media/v5/stories/${editingStoryId}`, { method: 'DELETE' });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d?.ok) {
      setStatus(`Delete failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
      return;
    }
    notifyV5Mutated();
    if (currentAssetSeed) {
      selectedBindStoryId = null;
      editingStoryId = null;
      currentMode = 'bind';
      await reloadAssetBindData(currentAssetSeed.asset_id);
      setStatus('Deleted v5 Story.', 'ok');
    } else {
      closeV5StoryModal();
    }
  });
}

async function copyText(text: string, btn?: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = '✓ Copied';
      window.setTimeout(() => {
        btn.textContent = orig;
      }, 1200);
    }
  } catch {
    window.prompt('Copy story text:', text);
  }
}
