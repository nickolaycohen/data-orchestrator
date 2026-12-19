// ==========================================================================
// Consolidate Dialog: Devices in Same Timeframe (Naming Clues & Photo Explorer)
// ==========================================================================

import type {
  DisjointDetailAsset,
  MomentTagItem,
  TimeframeDeviceAssetItem,
  TimeframeDevicesResponse,
} from '../types/api.ts';
import { candidateAssetMeta, escapeHtml } from '../utils/formatters.ts';
import { openCleanupPreviewModal } from './cleanup.ts';
import { type TaggingEngineState, addTagToEngineState } from './taggingEngine.ts';

export interface CombinedExtraMomentEntry {
  momentName: string;
  assetIds: Set<string>;
  totalAssets: number;
  tags: MomentTagItem[];
  isTimeframeDeviceSelection?: boolean;
  allAssets?: Array<{ asset_id: string; score_normalized: number; original_filename?: string; is_duplicate_copy?: boolean }>;
}

export interface DisjointTimeframeDevicesDeps {
  getSourceMomentName: () => string;
  getSourceAssets: () => DisjointDetailAsset[];
  getSourceTagState: () => TaggingEngineState;
  getCombinedExtraMoments: () => Map<string, CombinedExtraMomentEntry>;
  getIsCurateMode: () => boolean;
  onAddTimeframeAssetsToPool: (assets: TimeframeDeviceAssetItem[]) => void;
  onCandidateMomentPreview: (momentName: string) => Promise<void> | void;
  onConsolidationUpdated: () => void;
}

let deps!: DisjointTimeframeDevicesDeps;
let disjointTimeframeWindowDays = 1;
let disjointTimeframeData: TimeframeDevicesResponse | null = null;
let disjointTimeframeActiveDeviceKey: string | null = null;
let disjointTimeframeQualOnly = false;
const disjointTimeframeCheckedIds = new Set<string>();

export function setupDisjointTimeframeDevices(initDeps: DisjointTimeframeDevicesDeps): void {
  deps = initDeps;

  document.querySelectorAll<HTMLButtonElement>('.disjoint-tf-window-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLButtonElement>('.disjoint-tf-window-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      disjointTimeframeWindowDays = Number(btn.dataset.tfDays || '1');
      void fetchDisjointTimeframeDevices();
    });
  });

  document.getElementById('btn-disjoint-device-select-all')?.addEventListener('click', () => {
    toggleSelectAllVisibleTimeframeDeviceAssets();
  });

  document.getElementById('btn-disjoint-device-qual-toggle')?.addEventListener('click', () => {
    disjointTimeframeQualOnly = !disjointTimeframeQualOnly;
    renderDisjointTimeframeDevicesUI();
  });

  document.getElementById('btn-close-disjoint-device-panel')?.addEventListener('click', () => {
    disjointTimeframeActiveDeviceKey = null;
    renderDisjointTimeframeDevicesUI();
  });

  document.getElementById('btn-disjoint-device-add-checked')?.addEventListener('click', () => {
    addCheckedTimeframeDeviceAssetsToConsolidation();
  });
}

export function setDisjointTimeframeWindowDays(days: number): void {
  disjointTimeframeWindowDays = days;
  document.querySelectorAll<HTMLButtonElement>('.disjoint-tf-window-btn').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.tfDays || '1') === days);
  });
}

export function resetAndFetchDisjointTimeframeDevices(): void {
  disjointTimeframeData = null;
  disjointTimeframeActiveDeviceKey = null;
  disjointTimeframeCheckedIds.clear();
  void fetchDisjointTimeframeDevices();
}

export async function fetchDisjointTimeframeDevices(): Promise<void> {
  const chipsEl = document.getElementById('resolve-disjoint-device-chips');
  const rangePillEl = document.getElementById('resolve-disjoint-timeframe-range-pill');
  const hintsEl = document.getElementById('resolve-disjoint-timeframe-hints');
  const panelEl = document.getElementById('resolve-disjoint-device-preview-panel');
  if (!chipsEl) return;

  chipsEl.innerHTML =
    '<span class="text-muted font-mono" style="font-size: 0.68rem;">Scanning devices in timeframe...</span>';
  if (rangePillEl) rangePillEl.textContent = '...';
  if (hintsEl) {
    hintsEl.style.display = 'none';
    hintsEl.innerHTML = '';
  }

  const sourceAssets = deps.getSourceAssets();
  const dates = sourceAssets
    .map(a => (a.date_created_utc || '').trim())
    .filter(Boolean)
    .sort();
  const startDate = dates[0] || '';
  const endDate = dates[dates.length - 1] || startDate;
  const srcIds = sourceAssets.map(a => a.asset_id).slice(0, 60).join(',');

  const qs = new URLSearchParams({
    anchor_moment: deps.getSourceMomentName(),
    start_date: startDate,
    end_date: endDate,
    window_days: String(disjointTimeframeWindowDays),
    source_asset_ids: srcIds
  });

  try {
    const res = await fetch(`/api/media/memories/timeframe-devices?${qs.toString()}`);
    const data: TimeframeDevicesResponse = await res.json();
    if (!res.ok || !data.ok) {
      chipsEl.innerHTML = `<span class="text-muted font-mono" style="font-size: 0.68rem;">${escapeHtml(data.error || 'No timeframe device data')}</span>`;
      if (panelEl) panelEl.style.display = 'none';
      return;
    }

    disjointTimeframeData = data;
    (data.assets || []).forEach(a => {
      const sz = a.file_size_bytes || 0;
      const prev = candidateAssetMeta.get(a.asset_id);
      candidateAssetMeta.set(a.asset_id, {
        ...prev,
        asset_id: a.asset_id,
        filename: a.original_filename,
        original_filename: a.original_filename,
        camera_model: a.camera_model || 'Unknown Device',
        primary_owner: a.owner_name || '',
        month: (a.date_created_utc || '').slice(0, 7),
        date_created_utc: a.date_created_utc || '',
        capture_timestamp: a.date_created_utc || '',
        file_size_bytes: sz,
        bytes: sz,
        file_size_mb: sz / (1024 * 1024),
        score_normalized: a.score_normalized,
        score_quartile: a.qualified ? 'Qualified' : 'Below Threshold',
        assigned_moment: a.assigned_moment || 'Unassigned',
        asset_tags: a.asset_tags,
        media_type: a.media_type,
        duration_sec: a.duration || 0,
        width: prev?.width || 0,
        height: prev?.height || 0,
        fps: prev?.fps || 0,
        is_duplicate_copy: prev?.is_duplicate_copy,
        face_count: prev?.face_count,
        named_face_count: prev?.named_face_count,
        recognized_people: prev?.recognized_people,
        avg_face_quality: prev?.avg_face_quality,
        smiling_face_count: prev?.smiling_face_count,
        closed_eyes_count: prev?.closed_eyes_count,
        people_rank_score: prev?.people_rank_score,
      });
    });

    if (
      disjointTimeframeActiveDeviceKey &&
      disjointTimeframeActiveDeviceKey !== '__all__' &&
      !(data.devices || []).some(d => d.device_key === disjointTimeframeActiveDeviceKey)
    ) {
      disjointTimeframeActiveDeviceKey = null;
    }
    renderDisjointTimeframeDevicesUI();
  } catch (err: any) {
    chipsEl.innerHTML = `<span class="text-red font-mono" style="font-size: 0.68rem;">Error loading timeframe devices: ${escapeHtml(err?.message || 'Unknown')}</span>`;
  }
}

function getVisibleSelectableTimeframeAssets(): TimeframeDeviceAssetItem[] {
  if (!disjointTimeframeData || !disjointTimeframeActiveDeviceKey) return [];
  return (disjointTimeframeData.assets || []).filter(a => {
    if (a.in_source) return false;
    if (disjointTimeframeActiveDeviceKey !== '__all__' && a.device_key !== disjointTimeframeActiveDeviceKey) {
      return false;
    }
    if (disjointTimeframeQualOnly && !a.qualified) {
      return false;
    }
    return true;
  });
}

function toggleSelectAllVisibleTimeframeDeviceAssets(): void {
  const selectable = getVisibleSelectableTimeframeAssets();
  if (!selectable.length) return;
  const allChecked = selectable.every(a => disjointTimeframeCheckedIds.has(a.asset_id));
  if (allChecked) {
    selectable.forEach(a => disjointTimeframeCheckedIds.delete(a.asset_id));
  } else {
    selectable.forEach(a => disjointTimeframeCheckedIds.add(a.asset_id));
  }
  renderDisjointTimeframeDevicesUI();
}

export function renderDisjointTimeframeDevicesUI(): void {
  const chipsEl = document.getElementById('resolve-disjoint-device-chips');
  const rangePillEl = document.getElementById('resolve-disjoint-timeframe-range-pill');
  const hintsEl = document.getElementById('resolve-disjoint-timeframe-hints');
  const panelEl = document.getElementById('resolve-disjoint-device-preview-panel');
  const titleEl = document.getElementById('resolve-disjoint-device-preview-title');
  const gridEl = document.getElementById('resolve-disjoint-device-assets-grid');
  const selectAllBtn = document.getElementById('btn-disjoint-device-select-all') as HTMLButtonElement | null;
  const qualToggleBtn = document.getElementById('btn-disjoint-device-qual-toggle') as HTMLButtonElement | null;
  const addCheckedBtn = document.getElementById('btn-disjoint-device-add-checked') as HTMLButtonElement | null;
  if (!chipsEl || !disjointTimeframeData) return;

  const isCurate = deps.getIsCurateMode();
  const headingEl = document.getElementById('resolve-disjoint-timeframe-heading');
  if (headingEl) {
    headingEl.textContent = isCurate
      ? '📱 Add Same-Day / Timeframe Assets to Moment'
      : '📱 Devices in Same Timeframe';
  }
  if (rangePillEl) {
    rangePillEl.textContent = `📅 ${disjointTimeframeData.window_label} · ${disjointTimeframeData.total_assets} assets`;
  }

  // Naming clues strip (hidden when tags are locked in Manual Curation)
  if (hintsEl) {
    if (isCurate) {
      hintsEl.style.display = 'none';
      hintsEl.innerHTML = '';
    } else {
    const nh = disjointTimeframeData.naming_hints;
    const sourceTagState = deps.getSourceTagState();
    const presentTagLc = new Set(sourceTagState.tags.map(t => t.tag_value.toLowerCase()));
    const clueChips: string[] = [];

    (nh.locations || []).forEach(loc => {
      if (presentTagLc.has(loc.toLowerCase())) return;
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="location" data-val="${escapeHtml(loc)}" data-inc="1" title="Add '${escapeHtml(loc)}' to Location tags & folder name" style="border-color: rgba(251, 191, 36, 0.45); color: #fde68a;">+ 📍 ${escapeHtml(loc)}</button>`
      );
    });
    (nh.activities || []).forEach(act => {
      if (presentTagLc.has(act.toLowerCase())) return;
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="activity" data-val="${escapeHtml(act)}" data-inc="1" title="Add '${escapeHtml(act)}' to Activity tags & folder name" style="border-color: rgba(56, 189, 248, 0.45); color: #bae6fd;">+ 🏃 ${escapeHtml(act)}</button>`
      );
    });
    (nh.family_owners || []).forEach(fam => {
      if (presentTagLc.has(fam.toLowerCase())) return;
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="family_member" data-val="${escapeHtml(fam)}" data-inc="0" title="Device active in timeframe — add '${escapeHtml(fam)}' to Family Member tags" style="border-color: rgba(52, 211, 153, 0.45); color: #a7f3d0;">+ 📱 ${escapeHtml(fam)}</button>`
      );
    });
    (nh.people || []).forEach(per => {
      if (presentTagLc.has(per.toLowerCase()) || (nh.family_owners || []).some(f => f.toLowerCase() === per.toLowerCase())) {
        return;
      }
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-add-clue" data-cat="people" data-val="${escapeHtml(per)}" data-inc="1" title="Detected face in timeframe — add '${escapeHtml(per)}' to People tags" style="border-color: rgba(167, 139, 250, 0.45); color: #ddd6fe;">+ 👤 ${escapeHtml(per)}</button>`
      );
    });
    (nh.moments || []).slice(0, 4).forEach(m => {
      clueChips.push(
        `<button type="button" class="disjoint-mini-chip btn-tf-preview-moment" data-moment-name="${escapeHtml(m.moment_name)}" title="Preview '${escapeHtml(m.moment_name)}' (${m.count} asset(s) in this timeframe)">📂 ${escapeHtml(m.moment_name)} (${m.count})</button>`
      );
    });

    if (clueChips.length > 0) {
      hintsEl.style.display = 'flex';
      hintsEl.innerHTML = `<span class="font-mono text-muted" style="font-size: 0.64rem;">Clues in timeframe:</span>${clueChips.join('')}`;
      hintsEl.querySelectorAll<HTMLButtonElement>('.btn-tf-add-clue').forEach(btn => {
        btn.addEventListener('click', () => {
          const cat = (btn.dataset.cat || 'location') as MomentTagItem['category'];
          const val = btn.dataset.val || '';
          const inc = btn.dataset.inc === '1';
          if (val) {
            addTagToEngineState(deps.getSourceTagState(), cat, val, inc);
            renderDisjointTimeframeDevicesUI();
          }
        });
      });
      hintsEl.querySelectorAll<HTMLButtonElement>('.btn-tf-preview-moment').forEach(btn => {
        btn.addEventListener('click', () => {
          const mn = btn.dataset.momentName || '';
          if (mn) void deps.onCandidateMomentPreview(mn);
        });
      });
    } else {
      hintsEl.style.display = 'none';
      hintsEl.innerHTML = '';
    }
    }
  }

  const devices = disjointTimeframeData.devices || [];
  if (!devices.length) {
    chipsEl.innerHTML =
      '<span class="text-muted font-mono" style="font-size: 0.68rem;">No device photos found in this window — widen timeframe to ±3d or ±7d.</span>';
    if (panelEl) panelEl.style.display = 'none';
    return;
  }

  const otherTotal = (disjointTimeframeData.assets || []).filter(a => !a.in_source).length;
  const allChipHtml = `<button type="button" class="disjoint-target-chip${disjointTimeframeActiveDeviceKey === '__all__' ? ' active' : ''}" data-tf-device-key="__all__" title="Inspect all ${disjointTimeframeData.assets.length} photos across ${devices.length} device(s) in this timeframe">🌐 All Devices <span style="opacity:0.75;">(${otherTotal} other / ${disjointTimeframeData.assets.length} total)</span></button>`;
  const devChipsHtml = devices
    .map(d => {
      const isAct = disjointTimeframeActiveDeviceKey === d.device_key;
      const qualNote = d.qualified_count > 0 ? ` · ★${d.qualified_count}` : '';
      const momentsTip = d.moments_seen.length ? `\nMoments: ${d.moments_seen.join(', ')}` : '';
      return `<button type="button" class="disjoint-target-chip${isAct ? ' active' : ''}" data-tf-device-key="${escapeHtml(d.device_key)}" title="${escapeHtml(`${d.label}: ${d.total_count} photo(s) (${d.other_count} outside this Moment)${momentsTip}`)}">📱 ${escapeHtml(d.label)} <span style="opacity:0.75;">(${d.total_count}${qualNote})</span></button>`;
    })
    .join('');

  chipsEl.innerHTML = `${allChipHtml}${devChipsHtml}`;
  chipsEl.querySelectorAll<HTMLButtonElement>('[data-tf-device-key]').forEach(btn => {
    btn.addEventListener('click', () => {
      const dk = btn.dataset.tfDeviceKey || '';
      disjointTimeframeActiveDeviceKey = disjointTimeframeActiveDeviceKey === dk ? null : dk;
      renderDisjointTimeframeDevicesUI();
    });
  });

  if (!panelEl || !titleEl || !gridEl) return;
  if (!disjointTimeframeActiveDeviceKey) {
    panelEl.style.display = 'none';
    return;
  }

  panelEl.style.display = 'flex';
  const activeDev = devices.find(d => d.device_key === disjointTimeframeActiveDeviceKey);
  const matchingAssets = (disjointTimeframeData.assets || []).filter(a => {
    if (disjointTimeframeActiveDeviceKey !== '__all__' && a.device_key !== disjointTimeframeActiveDeviceKey) {
      return false;
    }
    if (disjointTimeframeQualOnly && !a.qualified) {
      return false;
    }
    return true;
  });

  const includedViaTimeframeIds = new Set<string>();
  deps.getCombinedExtraMoments().forEach(entry => {
    if (entry.isTimeframeDeviceSelection) {
      entry.assetIds.forEach(aid => includedViaTimeframeIds.add(aid));
    }
  });
  const isAlreadyIncluded = (a: TimeframeDeviceAssetItem): boolean =>
    Boolean(a.in_source || includedViaTimeframeIds.has(a.asset_id));

  const checkedOutsideCnt = (disjointTimeframeData.assets || []).filter(
    a => !isAlreadyIncluded(a) && disjointTimeframeCheckedIds.has(a.asset_id)
  ).length;
  titleEl.textContent = activeDev
    ? `📱 ${activeDev.label} · ${matchingAssets.length} photo(s) in ${disjointTimeframeData.window_label}`
    : `🌐 All Devices · ${matchingAssets.length} photo(s) in ${disjointTimeframeData.window_label}`;

  const selectableVisible = matchingAssets.filter(a => !isAlreadyIncluded(a));
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableVisible.every(a => disjointTimeframeCheckedIds.has(a.asset_id));

  if (selectAllBtn) {
    selectAllBtn.disabled = selectableVisible.length === 0;
    selectAllBtn.classList.toggle('btn-purple', allVisibleSelected);
    selectAllBtn.classList.toggle('btn-outline', !allVisibleSelected);
    selectAllBtn.textContent = allVisibleSelected
      ? `✕ Deselect All (${selectableVisible.length})`
      : `☑️ Select All (${selectableVisible.length})`;
  }

  if (qualToggleBtn) {
    qualToggleBtn.classList.toggle('btn-purple', disjointTimeframeQualOnly);
    qualToggleBtn.classList.toggle('btn-outline', !disjointTimeframeQualOnly);
    qualToggleBtn.textContent = disjointTimeframeQualOnly ? '★ Showing Qualified Only' : '★ Qualified Only';
  }
  if (addCheckedBtn) {
    const isCurate = deps.getIsCurateMode();
    addCheckedBtn.textContent = isCurate
      ? checkedOutsideCnt > 0
        ? `➕ Add Checked (${checkedOutsideCnt}) to Moment`
        : '➕ Add Checked to Moment'
      : checkedOutsideCnt > 0
        ? `➕ Include Checked (${checkedOutsideCnt}) in Consolidation`
        : '➕ Include Checked in Consolidation';
    addCheckedBtn.title = isCurate
      ? 'Add checked same-day / timeframe assets directly to this Moment pool and keep them selected for Curation'
      : 'Include checked photos from this timeframe into this Moment consolidation';
    addCheckedBtn.disabled = checkedOutsideCnt === 0;
  }

  if (!matchingAssets.length) {
    gridEl.innerHTML =
      '<div class="text-muted font-mono" style="font-size: 0.69rem; padding: 0.4rem;">No photos match filter on this device.</div>';
    return;
  }

  const previewIds = matchingAssets.map(a => a.asset_id);
  gridEl.innerHTML = matchingAssets
    .map((a: TimeframeDeviceAssetItem) => {
      const inViaTf = includedViaTimeframeIds.has(a.asset_id);
      const alreadyInc = isAlreadyIncluded(a);
      const checked = alreadyInc || disjointTimeframeCheckedIds.has(a.asset_id);
      const dtShort = (a.date_created_utc || '').replace('T', ' ').slice(5, 16);
      const ownerShort = a.owner_name && a.owner_name !== 'Shared/Other' ? `${a.owner_name} · ` : '';
      const momLabel = a.in_source
        ? '<span class="badge badge-xs badge-amber font-mono" style="font-size:0.56rem;">📌 This Moment</span>'
        : inViaTf
          ? '<span class="badge badge-xs badge-green font-mono" style="font-size:0.56rem;">✅ Included</span>'
          : a.assigned_moment
            ? `<button type="button" class="badge badge-xs badge-blue font-mono btn-tf-card-moment" data-moment-name="${escapeHtml(a.assigned_moment)}" style="font-size:0.56rem; cursor:pointer;" title="Click to preview Moment '${escapeHtml(a.assigned_moment)}'">📂 ${escapeHtml(a.assigned_moment)}</button>`
            : a.is_excluded
              ? '<span class="badge badge-xs badge-outline font-mono" style="font-size:0.56rem;">Ignored/Skip</span>'
              : '<span class="badge badge-xs badge-purple font-mono" style="font-size:0.56rem;">Unassigned</span>';
      return `
        <div class="tag-db-asset-card" style="${a.in_source ? 'border-color: rgba(245, 158, 11, 0.45);' : inViaTf ? 'border-color: rgba(16, 185, 129, 0.5);' : ''}" title="${escapeHtml(`${a.original_filename} · ${ownerShort}${a.camera_model} · ${a.date_created_utc}`)}">
          <input type="checkbox" class="disjoint-tf-asset-cb" data-asset-id="${escapeHtml(a.asset_id)}" ${checked ? 'checked' : ''} ${alreadyInc ? `disabled title="${a.in_source ? 'Already in primary Moment' : 'Already included in Consolidation'}"` : 'style="cursor: pointer; flex-shrink: 0;"'} />
          <img class="tag-db-asset-thumb btn-tf-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" src="/api/media/cleanup/thumbnail/${encodeURIComponent(a.asset_id)}" alt="${escapeHtml(a.original_filename)}" loading="lazy" />
          <div class="btn-tf-preview-asset" data-asset-id="${escapeHtml(a.asset_id)}" style="min-width: 0; flex: 1; cursor: pointer;">
            <div class="font-mono" style="font-size: 0.66rem; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              ${escapeHtml(dtShort || a.original_filename)} · ${a.qualified ? '★' : ''}${a.score_normalized.toFixed(3)}
            </div>
            <div class="font-mono text-muted" style="font-size: 0.6rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              ${escapeHtml(`${ownerShort}${a.camera_model}`)}
            </div>
            <div style="margin-top: 0.12rem; display: flex; align-items: center; gap: 0.2rem; flex-wrap: wrap;">
              ${momLabel}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  gridEl.querySelectorAll<HTMLInputElement>('.disjoint-tf-asset-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      const aid = cb.dataset.assetId || '';
      if (!aid) return;
      if (cb.checked) disjointTimeframeCheckedIds.add(aid);
      else disjointTimeframeCheckedIds.delete(aid);
      renderDisjointTimeframeDevicesUI();
    });
  });

  gridEl.querySelectorAll<HTMLButtonElement>('.btn-tf-card-moment').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const mn = btn.dataset.momentName || '';
      if (mn) void deps.onCandidateMomentPreview(mn);
    });
  });

  gridEl.querySelectorAll<HTMLElement>('.btn-tf-preview-asset').forEach(el => {
    el.addEventListener('click', () => {
      const aid = el.dataset.assetId || '';
      if (!aid) return;
      openCleanupPreviewModal(aid, {
        assetIds: previewIds,
        groupLabel: titleEl.textContent || 'Timeframe Devices',
        hideMarkRemoved: true,
        selectedIds: disjointTimeframeCheckedIds,
        onSelectionChange: () => renderDisjointTimeframeDevicesUI()
      });
    });
  });
}

export function flushCheckedTimeframeAssets(): number {
  if (!disjointTimeframeData) return 0;
  const includedViaTfIds = new Set<string>();
  deps.getCombinedExtraMoments().forEach(entry => {
    if (entry.isTimeframeDeviceSelection) {
      entry.assetIds.forEach(aid => includedViaTfIds.add(aid));
    }
  });
  const pending = (disjointTimeframeData.assets || []).filter(
    a => !a.in_source && !includedViaTfIds.has(a.asset_id) && disjointTimeframeCheckedIds.has(a.asset_id)
  );
  if (!pending.length) return 0;
  addCheckedTimeframeDeviceAssetsToConsolidation();
  return pending.length;
}

function addCheckedTimeframeDeviceAssetsToConsolidation(): void {
  if (!disjointTimeframeData) return;
  const includedViaTfIds = new Set<string>();
  deps.getCombinedExtraMoments().forEach(entry => {
    if (entry.isTimeframeDeviceSelection) {
      entry.assetIds.forEach(aid => includedViaTfIds.add(aid));
    }
  });
  const chosenAssets = (disjointTimeframeData.assets || []).filter(
    a => !a.in_source && !includedViaTfIds.has(a.asset_id) && disjointTimeframeCheckedIds.has(a.asset_id)
  );
  if (!chosenAssets.length) return;

  if (deps.getIsCurateMode()) {
    chosenAssets.forEach(a => {
      a.in_source = true;
      disjointTimeframeCheckedIds.delete(a.asset_id);
    });
    deps.onAddTimeframeAssetsToPool(chosenAssets);
    renderDisjointTimeframeDevicesUI();
    return;
  }

  const keyLabel = `📱 Timeframe (${disjointTimeframeData.window_label.split(' (')[0]})`;
  const combinedExtraMoments = deps.getCombinedExtraMoments();
  const existing = combinedExtraMoments.get(keyLabel);
  const nextSet = new Set<string>(existing ? Array.from(existing.assetIds) : []);
  chosenAssets.forEach(a => {
    nextSet.add(a.asset_id);
    disjointTimeframeCheckedIds.delete(a.asset_id);
  });

  combinedExtraMoments.set(keyLabel, {
    momentName: keyLabel,
    assetIds: nextSet,
    totalAssets: nextSet.size,
    tags: [],
    isTimeframeDeviceSelection: true,
    allAssets: (disjointTimeframeData.assets || [])
      .filter(a => nextSet.has(a.asset_id))
      .map(a => ({
        asset_id: a.asset_id,
        score_normalized: a.score_normalized,
        original_filename: a.original_filename
      }))
  });

  renderDisjointTimeframeDevicesUI();
  deps.onConsolidationUpdated();
}
