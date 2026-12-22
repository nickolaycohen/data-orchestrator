import type { V5DeviceFilterEntry, V5StoryItem, V5StorySlot } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';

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

export type V5BindingRole = 'example' | 'featured' | 'curated' | 'include' | 'exclude';

export interface V5StoryFormDraft {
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
  initial_binding_role: V5BindingRole;
}

export function createEmptyDraft(): V5StoryFormDraft {
  return {
    story_kind: 'event',
    timeline_significance: 'high',
    title: '',
    parent_story_id: null,
    since_milestone_id: null,
    narrative_template: '',
    story_prose: '',
    start_utc: '',
    end_utc: '',
    anchor_utc: '',
    date_precision: 'day',
    who: '',
    passion: '',
    place: '',
    context: '',
    qualifier: '',
    device_filter: [],
    use_all_devices: true,
    initial_asset_detail: '',
    initial_asset_when: '',
    initial_binding_role: 'featured',
  };
}

export function computeSeasonFromUtc(dt?: string | null): string {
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

export function previewNarrativeClient(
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
      if (d && w) tail = `${fn} captures [${d}] from [${w}].`;
      else if (d) tail = `${fn} captures [${d}].`;
      else if (w) tail = `${fn} from [${w}].`;
    }
    return tail ? `${base} ${tail}`.trim() : base;
  }
  return base;
}

export function renderHighlightedSlots(text: string): string {
  return escapeHtml(text).replace(
    /\[([^\[\]]+)\]/g,
    '<span style="color:#a7f3d0;background:rgba(16,185,129,0.16);border:1px solid rgba(52,211,153,0.35);border-radius:3px;padding:0 0.22rem;">[$1]</span>'
  );
}

export function slotsToFormFields(
  slots?: V5StorySlot[]
): Pick<V5StoryFormDraft, 'who' | 'passion' | 'place' | 'context' | 'qualifier'> {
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

export function formFieldsToSlots(draft: V5StoryFormDraft): V5StorySlot[] {
  const out: V5StorySlot[] = [];
  const pushList = (type: string, csv: string) => {
    csv
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(v => out.push({ slot_type: type, slot_value: v }));
  };
  pushList('who', draft.who);
  pushList(draft.story_kind === 'theme' ? 'passion' : 'activity', draft.passion);
  pushList('place', draft.place);
  pushList('context', draft.context);
  pushList('qualifier', draft.qualifier);
  return out;
}

export function buildStorySelectOptions(allStories: V5StoryItem[], selectedId: number | null): string {
  const groups: Array<{ label: string; items: V5StoryItem[] }> = [
    {
      label: '📅 Events & Umbrellas',
      items: allStories.filter(s => s.story_kind === 'event' || s.story_kind === 'umbrella'),
    },
    {
      label: '💫 Ongoing Themes (Low Timeline Significance)',
      items: allStories.filter(s => s.story_kind === 'theme'),
    },
    {
      label: '🚩 Milestones',
      items: allStories.filter(s => s.story_kind === 'milestone'),
    },
  ];
  const opts: string[] = [];
  groups.forEach(g => {
    if (!g.items.length) return;
    opts.push(`<optgroup label="${escapeHtml(g.label)}">`);
    g.items.forEach(s => {
      const range = s.start_utc
        ? ` (${s.start_utc.slice(0, 10)}${s.end_utc && s.end_utc.slice(0, 10) !== s.start_utc.slice(0, 10) ? `..${s.end_utc.slice(0, 10)}` : ''})`
        : s.anchor_utc
          ? ` (${s.anchor_utc.slice(0, 10)})`
          : ' (all time)';
      opts.push(
        `<option value="${s.story_id}"${s.story_id === selectedId ? ' selected' : ''}>${escapeHtml(s.title)}${escapeHtml(range)}</option>`
      );
    });
    opts.push('</optgroup>');
  });
  return opts.join('');
}

export async function copyStoryText(text: string, btn?: HTMLButtonElement): Promise<void> {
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
