import type { TopRatedAssetStatusItem } from '../types/api.ts';
import {
  computePeopleRankBreakdown,
  escapeHtml,
  formatPeopleRankTooltip,
  upsertCandidateAssetMeta,
} from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { openCuratedFolderForPublish } from './publishModal.ts';

export async function openAssetInAllMediaPhotos(
  assetId: string,
  filename?: string,
  btn?: HTMLButtonElement | null
): Promise<void> {
  const aid = (assetId || '').trim();
  if (!aid) return;
  const origHtml = btn?.innerHTML;
  const origDisabled = btn?.disabled ?? false;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '⏳';
  }
  const doCall = async (confirmSwitch: boolean) => {
    const res = await fetch('/api/media/photos-libraries/open-asset-in-all-media', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset_id: aid, confirm_switch: confirmSwitch }),
    });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    let out = await doCall(false);
    if (out.data?.requires_confirmation) {
      const activeLibs: string[] = Array.isArray(out.data.active_libraries) ? out.data.active_libraries : [];
      const activeStr = activeLibs.length ? activeLibs.join('\n  • ') : 'Another Photos library';
      const label = out.data.filename || filename || aid;
      const confirmed = window.confirm(
        `Switch Apple Photos to All-Media.photoslibrary (Read-Only Source of Truth) to view "${label}"?\n\nCurrently open:\n  • ${activeStr}\n\nTarget:\n  • ${out.data.target_library || 'All-Media.photoslibrary'}\n\nPhotos.app will be switched and verified before spotlighting this asset.`
      );
      if (!confirmed) return;
      out = await doCall(true);
    }
    if (!out.ok || !out.data?.ok) {
      alert(`Could not open in All-Media:\n\n${out.data?.error || `HTTP ${out.status}`}`);
    }
  } catch (err: any) {
    alert(`Network error opening All-Media: ${err?.message || 'Unknown error'}`);
  } finally {
    if (btn) {
      btn.disabled = origDisabled;
      if (origHtml !== undefined) btn.innerHTML = origHtml;
    }
  }
}

export async function openPersonalOutboxFolder(albumName?: string | null, btn?: HTMLButtonElement | null): Promise<void> {
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/media/personal/open-outbox', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ album_name: albumName || null }),
    });
    const d = await res.json();
    if (!res.ok || !d?.ok) {
      alert(`Could not open Outbox folder: ${d?.error || `HTTP ${res.status}`}`);
    }
  } catch (err: any) {
    alert(`Network error: ${err?.message || 'Unknown error'}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export type OpenResolveDisjointModalFn = (
  momentName: string,
  suggestedTarget?: string,
  options?: {
    assetIds?: string[];
    isUnassignedCluster?: boolean;
    isHistoricalMoment?: boolean;
    isCurateM200?: boolean;
    defaultTimeframeDays?: number;
  }
) => Promise<void>;

export interface RenderAssetStatusListOptions {
  listEl: HTMLElement;
  items: TopRatedAssetStatusItem[];
  emptyMessage: string;
  groupLabel: string;
  showFeaturedFolders?: boolean;
  singleAssetPreview?: boolean;
  showFaceInfo?: boolean;
  activeSort?: 'score' | 'people';
  onFilterPerson?: ((personName: string) => void) | null;
  onOpenV5Story?: ((asset: TopRatedAssetStatusItem) => void) | null;
  onMarkBadDate?: ((asset: TopRatedAssetStatusItem, btn: HTMLButtonElement) => void | Promise<void>) | null;
  onClearBadDate?: ((asset: TopRatedAssetStatusItem, btn: HTMLButtonElement) => void | Promise<void>) | null;
  openResolveDisjointModal?: OpenResolveDisjointModalFn | null;
  focusGroupingByName?: ((momentName: string) => void) | null;
  onRefresh?: (() => void) | null;
}

export function renderAssetStatusList(opts: RenderAssetStatusListOptions): void {
  const {
    listEl,
    items,
    emptyMessage,
    groupLabel,
    showFeaturedFolders = false,
    singleAssetPreview = false,
    showFaceInfo = false,
    activeSort = 'score',
    onFilterPerson = null,
    onOpenV5Story = null,
    onMarkBadDate = null,
    onClearBadDate = null,
    openResolveDisjointModal = null,
    focusGroupingByName = null,
    onRefresh = null,
  } = opts;

  if (!items.length) {
    listEl.innerHTML = `<div class="text-center text-muted font-mono" style="padding: 1.25rem; font-size: 0.76rem;">${escapeHtml(emptyMessage)}</div>`;
    return;
  }

  const groupIds = items.map(x => x.asset_id).filter(Boolean);
  items.forEach(a => {
    if (!a.asset_id) return;
    upsertCandidateAssetMeta({
      asset_id: a.asset_id,
      original_filename: a.original_filename,
      camera_model: a.device || 'Library',
      month: a.month || (a.date_created_utc || '').slice(0, 7),
      date_created_utc: a.date_created_utc || '',
      score_normalized: a.score_normalized,
      score_quartile: '',
      assigned_moment: a.subevent || a.organizer_moment_name || a.moment_name || '',
      media_type: /\.(mov|mp4|m4v|avi|mpg)$/i.test(a.original_filename) ? 'video' : 'photo',
      width: a.width || undefined,
      height: a.height || undefined,
      face_count: a.face_count,
      named_face_count: a.named_face_count,
      recognized_people: a.recognized_people,
      avg_face_quality: a.avg_face_quality,
      people_rank_score: a.people_rank_score,
    });
  });

  const itemsById = new Map(items.map(it => [it.asset_id, it]));

  listEl.innerHTML = items
    .map(a => {
      const hasSub = Boolean(a.subevent);
      const hasUmb = Boolean(a.umbrella_event);
      const eventName = a.organizer_moment_name || a.moment_name || '';
      const hasEvent = Boolean(eventName);

      const folderEntries = (a.media_organizer_folders || '')
        .split('|')
        .map(s => s.trim())
        .filter(Boolean);
      const curatedFolderMatch = folderEntries.find(entry => /^Curated\/.+/i.test(entry));
      const curatedMomentFromFolder = curatedFolderMatch ? curatedFolderMatch.replace(/^Curated\//i, '').trim() : '';
      const curatedAlbumTrimmed = (a.curated_album || '').trim();
      const isInCuratedMoment = Boolean(curatedMomentFromFolder || curatedAlbumTrimmed);
      const targetCuratedMoment =
        curatedMomentFromFolder || curatedAlbumTrimmed || a.subevent || a.organizer_moment_name || a.moment_name || '';
      const movedTargetLc = isInCuratedMoment && targetCuratedMoment ? targetCuratedMoment.toLowerCase() : '';
      const isTargetSubevent = Boolean(
        movedTargetLc && hasSub && (a.subevent || '').trim().toLowerCase() === movedTargetLc
      );

      const umbPill = hasUmb
        ? `<button type="button" class="badge badge-xs badge-cyan font-mono btn-asset-status-focus-pill" data-moment-name="${escapeHtml(a.umbrella_event || '')}" title="Filter Moment Picker to Umbrella Event '${escapeHtml(a.umbrella_event || '')}'" style="cursor: pointer; border: none;">☂️ ${escapeHtml(a.umbrella_event || '')}</button>`
        : '';
      const subPill =
        hasSub && (!movedTargetLc || (a.subevent || '').trim().toLowerCase() !== movedTargetLc)
          ? `<button type="button" class="badge badge-xs badge-purple font-mono btn-asset-status-focus-pill" data-moment-name="${escapeHtml(a.subevent || '')}" title="Filter Moment Picker to Subevent '${escapeHtml(a.subevent || '')}'" style="cursor: pointer; border: none;">🌿 ${escapeHtml(a.subevent || '')}</button>`
          : '';
      const evPill =
        hasEvent &&
        a.moment_name !== a.subevent &&
        (!movedTargetLc || eventName.trim().toLowerCase() !== movedTargetLc)
          ? `<button type="button" class="badge badge-xs badge-blue font-mono btn-asset-status-focus-pill" data-moment-name="${escapeHtml(eventName)}" title="Filter Moment Picker to Event / Moment '${escapeHtml(eventName)}'" style="cursor: pointer; border: none;">🏷️ ${escapeHtml(eventName)}</button>`
          : '';
      const statusPill = a.organizer_moment_status
        ? `<span class="badge badge-xs ${
            a.organizer_moment_status.startsWith('M500')
              ? 'badge-green'
              : a.organizer_moment_status.startsWith('M400')
                ? 'badge-purple'
                : 'badge-amber'
          } font-mono">${escapeHtml(a.organizer_moment_status)}</span>`
        : '';
      const unassignedPill =
        !hasEvent && !hasSub && !hasUmb
          ? '<span class="badge badge-xs badge-red font-mono">⚠️ Unassigned</span>'
          : '';
      const tagMomentBtn =
        !hasEvent && !hasSub && !hasUmb && openResolveDisjointModal
          ? `<button type="button" class="btn btn-xs btn-cyan btn-asset-status-tag-moment" data-asset-id="${escapeHtml(a.asset_id)}" data-filename="${escapeHtml(a.original_filename)}" data-date="${escapeHtml((a.date_created_utc || '').slice(0, 10))}" title="Open Moment Tagging dialog for this asset and nearby unassigned assets" style="padding: 0.1rem 0.45rem; font-size: 0.67rem;">🏷️ Tag Moment</button>`
          : '';
      const featuredFolderPills = showFeaturedFolders
        ? (a.featured_folders || [])
            .map(fnm => {
              const isPpl = fnm.toLowerCase().includes('people');
              return `<span class="badge badge-xs ${isPpl ? 'badge-cyan' : 'badge-blue'} font-mono" title="Featured Folder: ${escapeHtml(fnm)}">${isPpl ? '👥' : '🏛️'} ${escapeHtml(fnm)}</span>`;
            })
            .join(' ')
        : '';
      const orgFolders = a.media_organizer_folders
        ? `<span class="font-mono text-muted" style="font-size: 0.67rem;" title="${escapeHtml(a.media_organizer_folders)}">⚡ ${escapeHtml(a.media_organizer_folders)}</span>`
        : '';
      const pipelinePill = a.pipeline_version
        ? a.pipeline_version === 'v1'
          ? `<span class="badge badge-xs badge-amber font-mono" title="Legacy v1 (All-Media Library) pipeline — needs re-curation &amp; republishing">⚠️ v1 · All-Media</span>`
          : a.pipeline_version === 'v2'
            ? `<span class="badge badge-xs badge-blue font-mono" title="v2 (Media Organizer Photos Library) pipeline">📦 v2 · Media Organizer Lib</span>`
            : a.pipeline_version === 'v4'
              ? `<span class="badge badge-xs badge-purple font-mono" title="v4 (Featured DB) pipeline">🚀 v4 · Featured DB</span>`
              : a.pipeline_version === 'personal'
                ? `<span class="badge badge-xs badge-cyan font-mono" title="Branched to Personal Library (MBP Outbox) — excluded from v4 Featured DB">🔒 Personal</span>`
                : `<span class="badge badge-xs badge-green font-mono" title="v3 (Media Organizer DB-first) pipeline">🗄️ v3 · Media Organizer DB</span>`
        : '';
      const personalAlbumPill = a.personal_album
        ? `<button type="button" class="badge badge-xs badge-cyan font-mono btn-asset-status-open-personal" data-album-name="${escapeHtml(a.personal_album)}" title="Personal Outbox album 'Personal/${escapeHtml(a.personal_album)}' (${escapeHtml(a.personal_status || 'queued')}) — click to open in Finder" style="cursor: pointer; border: none;">${
            a.personal_status === 'imported' ? '✅' : a.personal_status === 'exported' ? '📦' : '⏳'
          } Personal/${escapeHtml(a.personal_album)}</button>`
        : '';
      const featuredKindPill =
        a.featured_kind === 'both'
          ? `<span class="badge badge-xs badge-purple font-mono" title="Featured via Asset Publish (Featured/[Category])">🌟 Asset Featured</span> <span class="badge badge-xs badge-cyan font-mono" title="Featured via Moment Publish (Featured/[Moment])">🏛️ Moment Featured</span>`
          : a.featured_kind === 'asset'
            ? `<span class="badge badge-xs badge-purple font-mono" title="Featured via Asset Publish (Featured/[Category])">🌟 Asset Featured</span>`
            : a.featured_kind === 'moment'
              ? `<span class="badge badge-xs badge-cyan font-mono" title="Featured via Moment Publish (Featured/[Moment])">🏛️ Moment Featured</span>`
              : '';
      const assetFeaturedTagPills = (a.asset_featured_tags || [])
        .map(
          t =>
            `<button type="button" class="badge badge-xs badge-purple font-mono btn-asset-status-focus-pill" data-moment-name="${escapeHtml(t)}" title="Featured Asset Tag '${escapeHtml(t)}' — click to open in Moment Picker to publish" style="cursor: pointer; border: none;">🌟 ${escapeHtml(t)}</button>`
        )
        .join(' ');

      let scoreMetricsHtml = `<span class="font-mono text-amber" style="font-size: 0.7rem; font-weight: 700;">⭐ ${a.score_normalized.toFixed(4)}</span>`;
      let faceMetaLineHtml = '';
      if (showFaceInfo) {
        const bd = computePeopleRankBreakdown(a);
        const rankTip = formatPeopleRankTooltip(a);
        const prVal = typeof a.people_rank_score === 'number' ? a.people_rank_score : bd.peopleRankScore;
        const deltaTxt = `${bd.delta >= 0 ? '+' : ''}${bd.delta.toFixed(3)}`;
        const qualPct = Math.round((a.avg_face_quality || 0) * 100);
        const hasFaces = Boolean(a.has_faces || bd.hasFaces);
        const peopleRankPill = hasFaces
          ? `<span class="badge badge-xs badge-cyan font-mono" title="${escapeHtml(rankTip)}" style="font-weight: 700;">👥 Rank ${prVal.toFixed(4)} (${deltaTxt})</span>`
          : activeSort === 'people'
            ? `<span class="badge badge-xs badge-outline font-mono" title="${escapeHtml(rankTip)}">Rank ${prVal.toFixed(4)}</span>`
            : '';
        const scoreRankNote =
          activeSort === 'people' && a.score_rank && a.score_rank !== a.rank
            ? `<span class="font-mono text-muted" style="font-size: 0.66rem;" title="Position in normal AI score ranking">(#${a.score_rank} score)</span>`
            : '';
        const qualNote =
          (a.avg_face_quality || 0) > 0
            ? `<span class="font-mono text-muted" style="font-size: 0.67rem;" title="Average detected face quality">Q${qualPct}%</span>`
            : '';
        const baseScoreHtml = `<span class="font-mono text-amber" style="font-size: 0.7rem; font-weight: 700;">⭐ ${a.score_normalized.toFixed(4)}</span>`;
        scoreMetricsHtml =
          activeSort === 'people'
            ? `${peopleRankPill}${baseScoreHtml}${scoreRankNote}${qualNote}`
            : `${baseScoreHtml}${peopleRankPill}${qualNote}`;

        const peopleChipsHtml =
          a.matched_people_details && a.matched_people_details.length > 0
            ? a.matched_people_details
                .map(p => {
                  const tagTxt = p.manual_verified ? '✓' : `${Math.round((p.confidence || 0) * 100)}%`;
                  return `<button type="button" class="badge badge-xs badge-green font-mono btn-asset-status-filter-person" data-person="${escapeHtml(p.name)}" title="Filter to ${escapeHtml(p.name)}" style="cursor: pointer; border: none;">👥 ${escapeHtml(p.name)} <span style="opacity:0.8;">${escapeHtml(tagTxt)}</span></button>`;
                })
                .join('')
            : (a.face_count || 0) > 0
              ? `<span class="badge badge-xs badge-amber font-mono">👤 ${a.face_count} unnamed face${a.face_count === 1 ? '' : 's'}</span>`
              : a.face_scanned
                ? '<span class="badge badge-xs badge-outline font-mono" style="opacity: 0.7;">🏞️ No faces</span>'
                : '';

        const orientPill =
          a.width && a.height
            ? a.orientation === 'portrait'
              ? `<span class="badge badge-xs badge-purple font-mono" title="Portrait (${a.width}×${a.height})">📱 Portrait · ${a.width}×${a.height}</span>`
              : a.orientation === 'landscape'
                ? `<span class="badge badge-xs badge-outline font-mono" title="Landscape (${a.width}×${a.height})">🖼️ Landscape · ${a.width}×${a.height}</span>`
                : `<span class="badge badge-xs badge-outline font-mono" title="Square (${a.width}×${a.height})">⬜ Square · ${a.width}×${a.height}</span>`
            : '';

        const shutterflyPill = a.shutterfly_url
          ? `<a href="${escapeHtml(a.shutterfly_url)}" target="_blank" rel="noopener noreferrer" class="badge badge-xs badge-amber font-mono pub-badge-link" title="${escapeHtml(
              `Open Shutterfly Album (${a.shutterfly_scope === 'asset' ? 'Asset Published' : 'Moment Published'}${a.shutterfly_label ? ` · ${a.shutterfly_label}` : ''}): ${a.shutterfly_url}`
            )}">📷 Shutterfly${a.shutterfly_scope === 'asset' ? ' ★' : ''} ↗</a>`
          : '';

        const allMediaPillInline = `<button type="button" class="badge badge-xs badge-outline font-mono pub-badge-link btn-asset-status-open-all-media" data-asset-id="${escapeHtml(a.asset_id)}" data-filename="${escapeHtml(a.original_filename)}" title="Verify &amp; open '${escapeHtml(a.original_filename)}' in All-Media.photoslibrary (Source of Truth)" style="cursor: pointer; border-color: rgba(56, 189, 248, 0.4); color: #bae6fd;">📀 All-Media ↗</button>`;

        faceMetaLineHtml = `<div style="margin-top: 0.14rem; display: flex; align-items: center; gap: 0.32rem; flex-wrap: wrap;">${peopleChipsHtml}${orientPill}${shutterflyPill}${allMediaPillInline}</div>`;
      }

      const activeV5Stories = (a.v5_stories || []).filter(vs => vs.binding_role !== 'exclude');
      const v5IconFor = (kind: string) =>
        kind === 'theme' ? '💫' : kind === 'milestone' ? '🚩' : kind === 'umbrella' ? '☂️' : '📅';
      const v5ExtraStories = onOpenV5Story ? activeV5Stories.slice(1) : activeV5Stories;
      const v5StoryPills = v5ExtraStories
        .map(vs => {
          const ic = v5IconFor(vs.story_kind);
          const tip = `v5 ${vs.story_kind} · ${vs.binding_role}${vs.asset_when_label ? ` · ${vs.asset_when_label}` : ''}${vs.asset_detail ? ` · ${vs.asset_detail}` : ''} — click to edit`;
          return `<button type="button" class="badge badge-xs badge-green font-mono btn-asset-status-v5-story" data-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(tip)}" style="cursor: pointer; border: none;">${ic} ${escapeHtml(vs.title)} · ${escapeHtml(vs.binding_role)}</button>`;
        })
        .join(' ');
      const allMediaThirdLinePill = !showFaceInfo
        ? `<button type="button" class="badge badge-xs badge-outline font-mono pub-badge-link btn-asset-status-open-all-media" data-asset-id="${escapeHtml(a.asset_id)}" data-filename="${escapeHtml(a.original_filename)}" title="Verify &amp; open '${escapeHtml(a.original_filename)}' in All-Media.photoslibrary (Source of Truth)" style="cursor: pointer; border-color: rgba(56, 189, 248, 0.4); color: #bae6fd;">📀 All-Media ↗</button>`
        : '';
      const badDatePill = a.bad_date_status === 'incorrect_unknown'
        ? `<span class="badge badge-xs badge-amber font-mono" title="${escapeHtml(a.bad_date_reason || 'Marked as Incorrect Date (hidden from default Top Assets & Timeline)')}">📅⚠️ Bad Date</span>`
        : '';
      const thirdLineHtml =
        allMediaThirdLinePill || badDatePill || v5StoryPills || featuredFolderPills || pipelinePill || personalAlbumPill || featuredKindPill || assetFeaturedTagPills || orgFolders
          ? `<div style="margin-top: 0.12rem; display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap;">${badDatePill}${v5StoryPills}${featuredFolderPills}${pipelinePill}${personalAlbumPill}${featuredKindPill}${assetFeaturedTagPills}${allMediaThirdLinePill}${orgFolders}</div>`
          : '';

      const dupCopiesBadge = (a.duplicate_count || 0) > 1
        ? `<button type="button" class="badge badge-xs badge-cyan font-mono btn-asset-status-dup-copies" data-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(`${(a.duplicate_filenames || []).join('\n')}\nClick to compare all ${a.duplicate_count} exact copies`)}" style="cursor: pointer; border: none;">🃏 ${a.duplicate_count} copies</button>`
        : '';

      const defaultPersonalAlbum = a.subevent || a.organizer_moment_name || a.moment_name || 'Unsorted';
      const activeV5StoryIds = new Set(activeV5Stories.map(vs => vs.story_id));
      const matchV5Ev = onOpenV5Story
        ? (a.v5_matching_events || []).find(ev => !activeV5StoryIds.has(ev.story_id))
        : undefined;
      const openV5EvBtn = matchV5Ev
        ? (() => {
            const shortMatchTitle =
              matchV5Ev.title.length > 22 ? `${matchV5Ev.title.slice(0, 21)}…` : matchV5Ev.title;
            const dateRange =
              matchV5Ev.date_max && matchV5Ev.date_max !== matchV5Ev.date_min
                ? `${matchV5Ev.date_min}..${matchV5Ev.date_max}`
                : matchV5Ev.date_min;
            return `<button type="button" class="btn btn-xs btn-cyan btn-asset-status-open-v5-event" data-asset-id="${escapeHtml(a.asset_id)}" data-story-id="${matchV5Ev.story_id}" data-date-min="${escapeHtml(matchV5Ev.date_min || '')}" data-date-max="${escapeHtml(matchV5Ev.date_max || matchV5Ev.date_min || '')}" title="${escapeHtml(`Open v5 Event "${matchV5Ev.title}" (${dateRange}) in deduplicated Card Deck preview to curate & bind unique shots`)}" style="padding: 0.18rem 0.48rem; font-size: 0.68rem; max-width: 230px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">🖼️ Open ${escapeHtml(shortMatchTitle)}</button>`;
          })()
        : '';
      const personalActionBtn = a.personal_album
        ? `<button type="button" class="btn btn-xs btn-outline btn-asset-status-unroute-personal" data-asset-id="${escapeHtml(a.asset_id)}" data-filename="${escapeHtml(a.original_filename)}" title="Remove from Personal Outbox routing" style="padding: 0.18rem 0.42rem; font-size: 0.68rem;">↩️</button>`
        : a.pipeline_version !== 'v4'
          ? `<button type="button" class="btn btn-xs btn-outline btn-asset-status-route-personal" data-asset-id="${escapeHtml(a.asset_id)}" data-default-album="${escapeHtml(defaultPersonalAlbum)}" data-filename="${escapeHtml(a.original_filename)}" title="Branch off v4 into Personal/[Album] (MBP Outbox)" style="padding: 0.18rem 0.45rem; font-size: 0.68rem;">🔒 Personal</button>`
          : '';

      const v5ActionBtn = onOpenV5Story
        ? activeV5Stories.length > 0
          ? (() => {
              const primary = activeV5Stories[0];
              const ic = v5IconFor(primary.story_kind);
              const shortTitle =
                primary.title.length > 22 ? `${primary.title.slice(0, 21)}…` : primary.title;
              const moreTxt = activeV5Stories.length > 1 ? ` +${activeV5Stories.length - 1}` : '';
              const tipLines = activeV5Stories.map(
                vs =>
                  `v5 ${vs.story_kind}: ${vs.title} (${vs.binding_role}${vs.asset_when_label ? ` · ${vs.asset_when_label}` : ''}${vs.asset_detail ? ` · ${vs.asset_detail}` : ''})`
              );
              tipLines.push('Click to edit v5 Story binding');
              return `<button type="button" class="btn btn-xs btn-green btn-asset-status-v5-story" data-asset-id="${escapeHtml(a.asset_id)}" title="${escapeHtml(tipLines.join('\n'))}" style="padding: 0.18rem 0.48rem; font-size: 0.68rem; max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${ic} ${escapeHtml(shortTitle)}${moreTxt}</button>`;
            })()
          : `<button type="button" class="btn btn-xs btn-green btn-asset-status-v5-story" data-asset-id="${escapeHtml(a.asset_id)}" title="Bind or edit v5 Timeline Story for this asset (DB-only)" style="padding: 0.18rem 0.45rem; font-size: 0.68rem;">📖 v5</button>`
        : '';
      const badDateActionBtn = a.bad_date_status === 'incorrect_unknown'
        ? (onClearBadDate
            ? `<button type="button" class="btn btn-xs btn-amber btn-asset-status-clear-bad-date" data-asset-id="${escapeHtml(a.asset_id)}" title="Restore this asset back to Top Assets &amp; Timeline" style="padding: 0.18rem 0.42rem; font-size: 0.68rem;">↩️ Restore Date</button>`
            : '')
        : (onMarkBadDate
            ? `<button type="button" class="btn btn-xs btn-outline btn-asset-status-mark-bad-date" data-asset-id="${escapeHtml(a.asset_id)}" title="Mark Incorrect Date (hide from Top Assets &amp; Timeline for later triage)" style="padding: 0.18rem 0.38rem; font-size: 0.68rem; border-color: rgba(251, 191, 36, 0.45); color: #fde68a;">📅⚠️</button>`
            : '');
      const rightActionHtml =
        a.personal_album
          ? `${openV5EvBtn}${v5ActionBtn}${personalActionBtn}${badDateActionBtn}`
          : isInCuratedMoment && targetCuratedMoment
            ? `${openV5EvBtn}${v5ActionBtn}<button type="button" class="badge badge-xs ${isTargetSubevent ? 'badge-purple' : 'badge-blue'} font-mono btn-asset-status-focus-pill" data-moment-name="${escapeHtml(targetCuratedMoment)}" title="Included in Curated assets for '${escapeHtml(targetCuratedMoment)}' — Asset Publishing disabled. Click to jump to this Moment in Moment Picker to Feature the Moment instead." style="cursor: pointer; border: none;">${isTargetSubevent ? '🌿' : '🏷️'} ${escapeHtml(targetCuratedMoment)}</button>${personalActionBtn}${badDateActionBtn}`
            : `${openV5EvBtn}${v5ActionBtn}<button type="button" class="btn btn-xs btn-purple btn-asset-status-publish-v4" data-mode="asset" data-asset-id="${escapeHtml(a.asset_id)}" data-moment-name="${escapeHtml(a.organizer_moment_name || a.moment_name || '')}" data-filename="${escapeHtml(a.original_filename)}" title="Open Asset Preview &amp; Tagging to confirm Featured tag and publish to Featured/[Category]" style="padding: 0.18rem 0.48rem; font-size: 0.68rem;">🌟 Asset Publish</button>${personalActionBtn}${badDateActionBtn}`;

      return `
        <div class="publish-asset-row${hasEvent || hasSub || hasUmb ? ' is-selected' : ' is-unselected-grey'}" data-asset-id="${escapeHtml(a.asset_id)}" style="justify-content: space-between; gap: 0.65rem;">
          <div class="publish-asset-left" style="min-width: 0; flex: 1;">
            <button type="button" class="disjoint-row-thumb-btn btn-asset-status-preview" data-asset-id="${escapeHtml(a.asset_id)}" title="Open Asset Preview" style="width: 40px; height: 40px;">
              <img src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
            </button>
            <div style="min-width: 0; flex: 1;">
              <div class="font-mono" style="font-size: 0.75rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                #${a.rank} · ${escapeHtml(a.original_filename)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.35rem; margin-top: 0.15rem; flex-wrap: wrap;">
                ${scoreMetricsHtml}
                <span class="font-mono text-muted" style="font-size: 0.68rem;">${escapeHtml(a.date_created_utc)}</span>
                ${a.device ? `<span class="badge badge-xs badge-outline font-mono">${escapeHtml(a.device)}</span>` : ''}
                ${dupCopiesBadge}
                ${statusPill}
                ${umbPill}
                ${subPill}
                ${evPill}
                ${unassignedPill}
                ${tagMomentBtn}
              </div>
              ${faceMetaLineHtml}
              ${thirdLineHtml}
            </div>
          </div>
          <div style="display: flex; align-items: center; gap: 0.35rem; flex-shrink: 0;">
            ${rightActionHtml}
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-preview').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (aid) {
        openCleanupPreviewModal(aid, {
          assetIds: singleAssetPreview ? [aid] : groupIds,
          groupLabel,
          hideMarkRemoved: true,
          onClose: (mutated) => {
            if (mutated && onRefresh) onRefresh();
          },
        });
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-focus-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const mName = btn.dataset.momentName || '';
      if (mName && focusGroupingByName) {
        focusGroupingByName(mName);
      }
    });
  });

  if (onFilterPerson) {
    listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-filter-person').forEach(btn => {
      btn.addEventListener('click', () => {
        const pName = btn.dataset.person || '';
        if (pName) onFilterPerson(pName);
      });
    });
  }

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-tag-moment').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.assetId || '';
      const fn = btn.dataset.filename || '';
      const dt = btn.dataset.date || 'Event';
      if (!aid || !openResolveDisjointModal) return;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '🏷️ Finding nearby...';
      try {
        const qs = new URLSearchParams({ asset_id: aid, hours: '24' });
        const res = await fetch(`/api/media/planner/unassigned-nearby?${qs.toString()}`);
        const d = await res.json();
        const assetIds: string[] = Array.isArray(d?.asset_ids) && d.asset_ids.length ? d.asset_ids : [aid];
        const title = d?.suggested_title || `Unassigned ${dt} (${fn || aid.slice(0, 8)})`;
        await openResolveDisjointModal(title, '', {
          assetIds,
          isUnassignedCluster: true,
        });
      } catch {
        await openResolveDisjointModal(`Unassigned ${dt} (${fn || aid.slice(0, 8)})`, '', {
          assetIds: [aid],
          isUnassignedCluster: true,
        });
      } finally {
        btn.disabled = false;
        if (origText) btn.textContent = origText;
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-dup-copies').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      const asset = itemsById.get(aid);
      if (!aid || !asset) return;
      const copyIds = asset.duplicate_asset_ids && asset.duplicate_asset_ids.length ? asset.duplicate_asset_ids : [aid];
      openCleanupPreviewModal(aid, {
        assetIds: copyIds,
        groupLabel: `Exact Copies (${asset.duplicate_count || copyIds.length})`,
        hideMarkRemoved: true,
        onClose: (mutated) => {
          if (mutated && onRefresh) onRefresh();
        },
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-open-v5-event').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      const sid = Number(btn.dataset.storyId || '0');
      const dMin = btn.dataset.dateMin || '';
      const dMax = btn.dataset.dateMax || dMin;
      if (sid <= 0) return;
      window.dispatchEvent(
        new CustomEvent('v5-focus-event-in-timeline', {
          detail: { storyId: sid, dateMin: dMin, dateMax: dMax, assetId: aid },
        })
      );
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-publish-v4').forEach(btn => {
    btn.addEventListener('click', () => {
      const aid = btn.dataset.assetId || '';
      if (!aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: singleAssetPreview ? [aid] : groupIds,
        groupLabel,
        hideMarkRemoved: true,
        onClose: (mutated) => {
          if (mutated && onRefresh) onRefresh();
        },
      });
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-route-personal').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.assetId || '';
      const defAlb = btn.dataset.defaultAlbum || 'Unsorted';
      const fn = btn.dataset.filename || aid;
      if (!aid) return;
      const chosen = window.prompt(
        `Branch "${fn}" off v4 into Personal Library (MBP Outbox).\n\nTarget album under Personal/:`,
        defAlb
      );
      if (chosen === null) return;
      const origTxt = btn.textContent || '🔒 Personal';
      btn.disabled = true;
      btn.textContent = '⏳';
      try {
        const res = await fetch('/api/media/personal/route-asset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ asset_id: aid, album_name: chosen.trim() || defAlb, export_now: true }),
        });
        const d = await res.json();
        if (!res.ok || !d?.ok) {
          alert(`Failed routing to Personal: ${d?.error || `HTTP ${res.status}`}`);
          return;
        }
        if (d.warning) alert(d.warning);
        if (onRefresh) onRefresh();
      } catch (err: any) {
        alert(`Network error: ${err?.message || 'Unknown error'}`);
      } finally {
        btn.disabled = false;
        btn.textContent = origTxt;
      }
    });
  });

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-unroute-personal').forEach(btn => {
    btn.addEventListener('click', async () => {
      const aid = btn.dataset.assetId || '';
      const fn = btn.dataset.filename || aid;
      if (!aid) return;
      if (!window.confirm(`Remove "${fn}" from Personal Outbox routing and delete its staged file?`)) return;
      btn.disabled = true;
      try {
        const res = await fetch('/api/media/personal/unroute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ asset_ids: [aid], delete_staged_files: true }),
        });
        const d = await res.json();
        if (!res.ok || !d?.ok) {
          alert(`Failed unrouting: ${d?.error || `HTTP ${res.status}`}`);
          return;
        }
        if (onRefresh) onRefresh();
      } catch (err: any) {
        alert(`Network error: ${err?.message || 'Unknown error'}`);
      } finally {
        btn.disabled = false;
      }
    });
  });

  if (onOpenV5Story) {
    listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-v5-story').forEach(btn => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.assetId || '';
        const item = items.find(x => x.asset_id === aid);
        if (item) onOpenV5Story(item);
      });
    });
  }

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-open-all-media').forEach(btn => {
    btn.addEventListener('click', () => {
      void openAssetInAllMediaPhotos(btn.dataset.assetId || '', btn.dataset.filename || '', btn);
    });
  });

  if (onMarkBadDate) {
    listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-mark-bad-date').forEach(btn => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.assetId || '';
        const item = items.find(x => x.asset_id === aid);
        if (item) void onMarkBadDate(item, btn);
      });
    });
  }

  if (onClearBadDate) {
    listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-clear-bad-date').forEach(btn => {
      btn.addEventListener('click', () => {
        const aid = btn.dataset.assetId || '';
        const item = items.find(x => x.asset_id === aid);
        if (item) void onClearBadDate(item, btn);
      });
    });
  }

  listEl.querySelectorAll<HTMLButtonElement>('.btn-asset-status-open-personal').forEach(btn => {
    btn.addEventListener('click', () => {
      void openPersonalOutboxFolder(btn.dataset.albumName || null, btn);
    });
  });
}

export interface V4PublishLinksCtx {
  assetId: string;
  momentName: string;
  albumName?: string;
  mode: 'asset' | 'moment';
  filename: string;
  folderPath: string;
  diskDir?: string;
  diskDirExists?: boolean;
  folderKind?: 'pub_rec' | 'curated' | 'featured';
  shutterflyUrl: string;
  youtubeUrl: string;
  photosWarning: string;
}

let activeV4PubLinksCtx: V4PublishLinksCtx | null = null;
let v4PubLinksModalBound = false;

export function openV4PublishLinksModal(ctx: V4PublishLinksCtx): void {
  activeV4PubLinksCtx = ctx;
  const modal = document.getElementById('modal-v4-publish-links');
  const titleEl = document.getElementById('v4-pub-links-title');
  const subEl = document.getElementById('v4-pub-links-subtitle');
  const bannerEl = document.getElementById('v4-pub-links-folder-banner');
  const diskBarEl = document.getElementById('v4-pub-links-disk-bar');
  const diskDirEl = document.getElementById('v4-pub-links-disk-dir');
  const openFolderBtn = document.getElementById('btn-v4-pub-open-folder') as HTMLButtonElement | null;
  const sfInp = document.getElementById('v4-pub-sf-url') as HTMLInputElement | null;
  const ytInp = document.getElementById('v4-pub-yt-url') as HTMLInputElement | null;
  const statusEl = document.getElementById('v4-pub-links-status');

  if (titleEl) {
    titleEl.textContent = ctx.mode === 'asset' ? '🌟 Asset Publish — Publishing Links' : '📢 Moment Publish — Publishing Links';
  }
  if (subEl) {
    subEl.textContent = `${ctx.filename}${ctx.momentName ? ` · ${ctx.momentName}` : ''}`;
  }
  if (bannerEl) {
    const warn = ctx.photosWarning ? ` (⚠️ Photos: ${ctx.photosWarning})` : '';
    bannerEl.textContent = `📁 Photos Folder Created: ${ctx.folderPath}${warn}`;
  }
  if (diskBarEl && diskDirEl) {
    if (ctx.diskDir) {
      diskBarEl.style.display = 'flex';
      diskDirEl.textContent = ctx.diskDir;
      if (openFolderBtn) openFolderBtn.disabled = !ctx.diskDirExists;
    } else {
      diskBarEl.style.display = 'none';
    }
  }
  if (sfInp) sfInp.value = ctx.shutterflyUrl || '';
  if (ytInp) ytInp.value = ctx.youtubeUrl || '';
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.textContent = '';
  }

  if (!v4PubLinksModalBound) {
    v4PubLinksModalBound = true;
    document.getElementById('btn-v4-pub-open-folder')?.addEventListener('click', () => {
      if (!activeV4PubLinksCtx) return;
      const fKind = activeV4PubLinksCtx.folderKind || 'pub_rec';
      const targetName = fKind === 'featured' ? (activeV4PubLinksCtx.albumName || '') : activeV4PubLinksCtx.momentName;
      if (!targetName) return;
      void openCuratedFolderForPublish(targetName, fKind as any);
    });
    document.querySelectorAll<HTMLElement>('.btn-close-v4-pub-links').forEach(b => {
      b.addEventListener('click', () => {
        modal?.classList.remove('open');
      });
    });
    modal?.addEventListener('click', e => {
      if ((e.target as HTMLElement)?.id === 'modal-v4-publish-links') {
        modal.classList.remove('open');
      }
    });
    document.getElementById('btn-save-v4-pub-links')?.addEventListener('click', async () => {
      if (!activeV4PubLinksCtx) return;
      const saveBtn = document.getElementById('btn-save-v4-pub-links') as HTMLButtonElement | null;
      const stEl = document.getElementById('v4-pub-links-status');
      const sf = (document.getElementById('v4-pub-sf-url') as HTMLInputElement | null)?.value.trim() || '';
      const yt = (document.getElementById('v4-pub-yt-url') as HTMLInputElement | null)?.value.trim() || '';
      const acc = (document.getElementById('v4-pub-account') as HTMLInputElement | null)?.value.trim() || 'nickolay.cohen@gmail.com';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }
      try {
        const targetMomentOrCat =
          activeV4PubLinksCtx.mode === 'asset'
            ? (activeV4PubLinksCtx.albumName || activeV4PubLinksCtx.momentName || null)
            : (activeV4PubLinksCtx.momentName || null);
        const res = await fetch('/api/media/memories/v4-publish-links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            asset_id: activeV4PubLinksCtx.assetId,
            moment_name: targetMomentOrCat,
            shutterfly_url: sf || null,
            youtube_url: yt || null,
            account: acc,
          }),
        });
        const d = await res.json();
        if (!res.ok || !d?.ok) {
          if (stEl) {
            stEl.style.display = 'block';
            stEl.className = 'font-mono text-red';
            stEl.textContent = `❌ ${d?.error || `HTTP ${res.status}`}`;
          }
          return;
        }
        modal?.classList.remove('open');
      } catch (err: any) {
        if (stEl) {
          stEl.style.display = 'block';
          stEl.className = 'font-mono text-red';
          stEl.textContent = `❌ ${err?.message || 'Network error'}`;
        }
      } finally {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = '💾 Save Publishing Links';
        }
      }
    });
  }

  modal?.classList.add('open');
}
