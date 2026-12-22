import type { V5AssetStoriesResponse, V5StoryItem } from '../types/api.ts';
import { escapeHtml } from '../utils/formatters.ts';
import { openAssetInAllMediaPhotos } from './assetStatusList.ts';
import {
  type V5AssetSeedContext,
  type V5BindingRole,
  buildStorySelectOptions,
  copyStoryText,
  previewNarrativeClient,
  renderHighlightedSlots,
} from './v5StoryModalHelpers.ts';

export interface V5BindTabContext {
  data: V5AssetStoriesResponse | null;
  assetSeed: V5AssetSeedContext | null;
  allStories: V5StoryItem[];
  getSelectedStoryId: () => number | null;
  setSelectedStoryId: (id: number | null) => void;
  getRole: () => V5BindingRole;
  setRole: (role: V5BindingRole) => void;
  getWhen: () => string;
  setWhen: (val: string) => void;
  getDetail: () => string;
  setDetail: (val: string) => void;
  getOverride: () => string;
  setOverride: (val: string) => void;
  setStatus: (msg: string, tone?: 'muted' | 'ok' | 'err') => void;
  notifyMutated: () => void;
  reloadAssetBindData: (assetId: string) => Promise<void>;
  onOpenStoryForEdit: (storyId: number) => void;
  onCreateStoryFromAsset: (seed: {
    asset_id: string;
    original_filename: string;
    date_created_utc: string;
    default_when_label: string;
    people: string[];
  }) => void;
}

export function renderBindAssetTab(bodyEl: HTMLElement, ctx: V5BindTabContext): void {
  const data = ctx.data;
  if (!data) {
    bodyEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem;">Loading...</div>';
    return;
  }
  const a = data.asset;
  const people = a.detected_people.length ? a.detected_people : (ctx.assetSeed?.recognized_people || []);
  const selectedStoryId = ctx.getSelectedStoryId();
  const selectedStory = ctx.allStories.find(s => s.story_id === selectedStoryId) || null;
  const parentStory = selectedStory?.parent_story_id
    ? ctx.allStories.find(s => s.story_id === selectedStory.parent_story_id)
    : undefined;
  const sinceStory = selectedStory?.since_milestone_id
    ? ctx.allStories.find(s => s.story_id === selectedStory.since_milestone_id)
    : undefined;

  const previewTxt = selectedStory
    ? previewNarrativeClient(selectedStory, {
        filename: a.original_filename,
        when: ctx.getWhen(),
        detail: ctx.getDetail(),
        override: ctx.getOverride(),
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

  const curRole = ctx.getRole();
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
          <span class="text-amber">⭐ ${(ctx.assetSeed?.score_normalized ?? a.aesthetic_score).toFixed(4)}</span>
          ${typeof ctx.assetSeed?.people_rank_score === 'number' ? `<span style="color:#38bdf8;">👥 Rank ${ctx.assetSeed.people_rank_score.toFixed(4)}</span>` : ''}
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
        ctx.allStories.length
          ? `
        <div style="display: grid; grid-template-columns: 2fr 1fr; gap: 0.5rem;">
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            Target Story
            <select id="v5-bind-story-select" class="form-control" style="margin-top: 0.2rem; font-size: 0.74rem;">${buildStorySelectOptions(ctx.allStories, selectedStoryId)}</select>
          </label>
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            Binding Role
            <select id="v5-bind-role-select" class="form-control" style="margin-top: 0.2rem; font-size: 0.74rem;">
              <option value="featured"${curRole === 'featured' ? ' selected' : ''}>🌟 featured</option>
              <option value="example"${curRole === 'example' ? ' selected' : ''}>💫 example (Theme)</option>
              <option value="curated"${curRole === 'curated' ? ' selected' : ''}>✅ curated</option>
              <option value="include"${curRole === 'include' ? ' selected' : ''}>➕ include (override)</option>
              <option value="exclude"${curRole === 'exclude' ? ' selected' : ''}>🚫 exclude (override)</option>
            </select>
          </label>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 2fr; gap: 0.5rem;">
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            When Label (e.g. Summer 2026)
            <input type="text" id="v5-bind-when-input" class="form-control" value="${escapeHtml(ctx.getWhen())}" placeholder="Summer 2026" style="margin-top: 0.2rem; font-size: 0.74rem;" />
          </label>
          <label class="font-mono text-muted" style="font-size: 0.68rem;">
            Asset Detail (what this photo captures)
            <input type="text" id="v5-bind-detail-input" class="form-control" value="${escapeHtml(ctx.getDetail())}" placeholder="e.g. Horseshoe Falls, or blooming roses in our Garden" style="margin-top: 0.2rem; font-size: 0.74rem;" />
          </label>
        </div>
        <label class="font-mono text-muted" style="font-size: 0.68rem;">
          Optional Custom Story Override (blank = auto-render from template)
          <textarea id="v5-bind-override-input" class="form-control" rows="2" placeholder="Leave blank to use Story narrative template..." style="margin-top: 0.2rem; font-size: 0.73rem;">${escapeHtml(ctx.getOverride())}</textarea>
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
      void copyStoryText(btn.dataset.text || '', btn);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-edit-binding').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      const b = data.bindings.find(x => x.story_id === sid);
      if (!b) return;
      ctx.setSelectedStoryId(sid);
      ctx.setRole(b.binding_role);
      ctx.setWhen(b.asset_when_label || '');
      ctx.setDetail(b.asset_detail || '');
      ctx.setOverride(b.rendered_story_override || '');
      renderBindAssetTab(bodyEl, ctx);
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-open-story').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      if (sid) ctx.onOpenStoryForEdit(sid);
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
        ctx.setStatus(`Unbind failed: ${d?.error || `HTTP ${res.status}`}`, 'err');
        return;
      }
      ctx.notifyMutated();
      await ctx.reloadAssetBindData(a.asset_id);
      ctx.setStatus('Unbound asset from Story.', 'ok');
    });
  });
  bodyEl.querySelectorAll<HTMLButtonElement>('.v5-pick-suggestion').forEach(btn => {
    btn.addEventListener('click', () => {
      const sid = Number(btn.dataset.sid || '0');
      ctx.setSelectedStoryId(sid);
      const sObj = ctx.allStories.find(s => s.story_id === sid);
      ctx.setRole(sObj && (sObj.story_kind === 'theme' || sObj.timeline_significance === 'low') ? 'example' : 'featured');
      renderBindAssetTab(bodyEl, ctx);
    });
  });
  document.getElementById('v5-btn-create-from-asset')?.addEventListener('click', () => {
    ctx.onCreateStoryFromAsset({
      asset_id: a.asset_id,
      original_filename: a.original_filename,
      date_created_utc: a.date_created_utc,
      default_when_label: a.default_when_label,
      people,
    });
  });

  const updateLivePreview = () => {
    const prevEl = document.getElementById('v5-bind-live-preview');
    const st = ctx.allStories.find(s => s.story_id === ctx.getSelectedStoryId());
    if (!prevEl || !st) return;
    const pS = st.parent_story_id ? ctx.allStories.find(s => s.story_id === st.parent_story_id) : undefined;
    const sS = st.since_milestone_id ? ctx.allStories.find(s => s.story_id === st.since_milestone_id) : undefined;
    prevEl.innerHTML = renderHighlightedSlots(
      previewNarrativeClient(st, {
        filename: a.original_filename,
        when: ctx.getWhen(),
        detail: ctx.getDetail(),
        override: ctx.getOverride(),
        parentTitle: pS?.title,
        sinceTitle: sS?.title,
      })
    );
  };

  document.getElementById('v5-bind-story-select')?.addEventListener('change', e => {
    ctx.setSelectedStoryId(Number((e.target as HTMLSelectElement).value || '0') || null);
    updateLivePreview();
  });
  document.getElementById('v5-bind-role-select')?.addEventListener('change', e => {
    ctx.setRole((e.target as HTMLSelectElement).value as V5BindingRole);
  });
  document.getElementById('v5-bind-when-input')?.addEventListener('input', e => {
    ctx.setWhen((e.target as HTMLInputElement).value);
    updateLivePreview();
  });
  document.getElementById('v5-bind-detail-input')?.addEventListener('input', e => {
    ctx.setDetail((e.target as HTMLInputElement).value);
    updateLivePreview();
  });
  document.getElementById('v5-bind-override-input')?.addEventListener('input', e => {
    ctx.setOverride((e.target as HTMLTextAreaElement).value);
    updateLivePreview();
  });
  document.getElementById('v5-btn-copy-preview')?.addEventListener('click', e => {
    const plain = document.getElementById('v5-bind-live-preview')?.textContent || '';
    void copyStoryText(plain.replace(/\[([^\[\]]+)\]/g, '$1'), e.currentTarget as HTMLButtonElement);
  });
  document.getElementById('v5-btn-save-binding')?.addEventListener('click', async () => {
    const sid = ctx.getSelectedStoryId();
    if (!sid) return;
    ctx.setStatus('Saving binding...', 'muted');
    const res = await fetch(`/api/media/v5/stories/${sid}/bind-asset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        asset_id: a.asset_id,
        binding_role: ctx.getRole(),
        asset_when_label: ctx.getWhen().trim(),
        asset_detail: ctx.getDetail().trim(),
        rendered_story_override: ctx.getOverride().trim(),
        selection_provenance: ctx.assetSeed?.selection_provenance || {},
      }),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok || !d?.ok) {
      ctx.setStatus(`Failed saving binding: ${d?.error || `HTTP ${res.status}`}`, 'err');
      return;
    }
    ctx.notifyMutated();
    ctx.setDetail('');
    ctx.setOverride('');
    await ctx.reloadAssetBindData(a.asset_id);
    ctx.setStatus('✅ Binding saved to v5 DB!', 'ok');
  });
}
