import type { CleanupCandidateAsset } from '../types/api.ts';

// Shared map of asset_id -> asset metadata used by both Media Cleanup ([C]) and Planner Mode ([M]) preview modal
export const candidateAssetMeta = new Map<string, CleanupCandidateAsset>();

export type CandidateAssetPatch = Partial<CleanupCandidateAsset> & {
  asset_id: string;
};

const FACE_META_KEYS: ReadonlyArray<keyof CleanupCandidateAsset> = [
  'face_count',
  'named_face_count',
  'recognized_people',
  'avg_face_quality',
  'smiling_face_count',
  'closed_eyes_count',
  'people_rank_score',
];

/**
 * Safely insert or merge metadata for an asset into `candidateAssetMeta`.
 * Defined properties in `patch` win; omitted/`undefined` properties preserve any
 * existing values so sparse callers never wipe richer face or score metadata.
 */
export function upsertCandidateAssetMeta(
  patch: CandidateAssetPatch,
  options?: { onlyIfMissing?: boolean }
): CleanupCandidateAsset {
  const id = patch.asset_id;
  const prev = candidateAssetMeta.get(id);
  if (options?.onlyIfMissing && prev) {
    return prev;
  }

  const base: CleanupCandidateAsset = {
    asset_id: id,
    original_filename: '',
    filename: '',
    camera_model: 'Library',
    primary_owner: '',
    month: '',
    date_created_utc: '',
    capture_timestamp: '',
    file_size_bytes: 0,
    bytes: 0,
    file_size_mb: 0,
    score_normalized: 0,
    score_quartile: 'Library',
    assigned_moment: '',
    media_type: 'photo',
    duration_sec: 0,
    width: 0,
    height: 0,
    fps: 0,
  };

  const merged: CleanupCandidateAsset = prev ? { ...base, ...prev } : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      (merged as unknown as Record<string, unknown>)[k] = v;
    }
  }

  // Explicitly ensure face recognition fields are never wiped when omitted or undefined
  if (prev) {
    for (const fk of FACE_META_KEYS) {
      if (patch[fk] === undefined && prev[fk] !== undefined) {
        (merged as unknown as Record<string, unknown>)[fk] = prev[fk];
      }
    }
  }

  // Normalize paired/derived fields
  if (!merged.original_filename && merged.filename) {
    merged.original_filename = merged.filename;
  } else if (!merged.filename && merged.original_filename) {
    merged.filename = merged.original_filename;
  }

  const sz =
    patch.file_size_bytes !== undefined
      ? patch.file_size_bytes
      : patch.bytes !== undefined
        ? patch.bytes
        : merged.file_size_bytes || merged.bytes || 0;
  merged.file_size_bytes = sz;
  merged.bytes = sz;
  if (patch.file_size_mb === undefined && (patch.file_size_bytes !== undefined || patch.bytes !== undefined || !merged.file_size_mb)) {
    merged.file_size_mb = sz > 0 ? Number((sz / (1024 * 1024)).toFixed(2)) : 0;
  }

  if (!merged.capture_timestamp && merged.date_created_utc) {
    merged.capture_timestamp = merged.date_created_utc;
  } else if (!merged.date_created_utc && merged.capture_timestamp) {
    merged.date_created_utc = merged.capture_timestamp;
  }

  if (!merged.month) {
    merged.month = (merged.date_created_utc || merged.capture_timestamp || '').slice(0, 7);
  }

  candidateAssetMeta.set(id, merged);
  return merged;
}

export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * Format file sizes using Apple iOS / macOS decimal SI units (base-1000),
 * matching the iPhone Photos / Storage cleanup view (e.g. 960,217,094 B -> "960.2 MB").
 */
export function formatAppleBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes < 1_000_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  return `${(bytes / 1_000_000_000_000).toFixed(2)} TB`;
}

export function formatDuration(seconds: number | string): string {
  const sec = Number(seconds);
  if (!sec || sec <= 0) return '0:00';
  const totalSec = Math.round(sec);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const remSec = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}`;
  }
  return `${mins}:${String(remSec).padStart(2, '0')}`;
}

export interface CaptureTimestampParts {
  dateLine: string;
  isoDate?: string;
  timeLine: string;
}

export function formatCaptureTimestampParts(tsStr?: string | null): CaptureTimestampParts {
  if (!tsStr || tsStr === '—') {
    return { dateLine: '—', timeLine: '' };
  }
  const parts = tsStr.trim().split(' ');
  const datePart = parts[0] || tsStr;
  const timePart = parts[1] || '';

  let readableDate = datePart;
  const m = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monIdx = parseInt(m[2], 10) - 1;
    if (months[monIdx]) {
      readableDate = `${months[monIdx]} ${parseInt(m[3], 10)}, ${m[1]}`;
    }
  }
  return {
    dateLine: readableDate,
    isoDate: datePart,
    timeLine: timePart ? `${timePart} (${datePart})` : datePart
  };
}

// Helper: Trim surrounding single or double quotes (e.g. from Finder "Copy ... as Pathname")
export function cleanPath(p?: string | null): string {
  if (!p) return '';
  let str = p.trim();
  while ((str.startsWith("'") && str.endsWith("'")) || (str.startsWith('"') && str.endsWith('"'))) {
    str = str.slice(1, -1).trim();
  }
  str = str.replace(/^['"]+|['"]+$/g, '').trim();
  return str;
}

/** Render an animated progress bar + xxx/xxxx (xx%) counter inside a loading pane and return a cleanup function. */
export function renderPaneLoadingProgress(el: HTMLElement | null, message: string, totalEstimate = 100): () => void {
  if (!el) return () => {};
  const startMs = Date.now();
  const total = Math.max(1, Math.round(totalEstimate || 100));
  const uid = `pane-prog-${Math.random().toString(36).slice(2, 9)}`;
  el.innerHTML = `
    <div id="${uid}" style="padding: 1.5rem 1rem; display: flex; flex-direction: column; align-items: center; gap: 0.55rem;">
      <div class="font-mono text-muted" style="font-size: 0.78rem; display: flex; align-items: center; gap: 0.45rem;">
        <div class="spinner-sm" style="display: inline-block;"></div>
        <span>${escapeHtml(message)}</span>
        <span data-prog-counts style="color: #a78bfa;">0 / ${total.toLocaleString()} (0%)</span>
      </div>
      <div style="width: 100%; max-width: 360px; height: 6px; border-radius: 999px; background: rgba(148, 163, 184, 0.16); overflow: hidden;">
        <div data-prog-bar style="width: 5%; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #6366f1, #a855f7, #06b6d4); transition: width 220ms ease;"></div>
      </div>
    </div>
  `;
  const timer = window.setInterval(() => {
    const root = document.getElementById(uid);
    if (!root) {
      window.clearInterval(timer);
      return;
    }
    const elapsedSec = (Date.now() - startMs) / 1000;
    const pct = Math.min(95, 5 + 90 * (1 - Math.exp(-elapsedSec / 6)));
    const done = Math.min(total, Math.max(1, Math.round((pct / 100) * total)));
    const barEl = root.querySelector<HTMLElement>('[data-prog-bar]');
    const cntEl = root.querySelector<HTMLElement>('[data-prog-counts]');
    if (barEl) barEl.style.width = `${pct.toFixed(1)}%`;
    if (cntEl) cntEl.textContent = `${done.toLocaleString()} / ${total.toLocaleString()} (${Math.round(pct)}%)`;
  }, 150);
  return () => window.clearInterval(timer);
}

// Attach paste and blur sanitizers to text inputs to automatically strip Finder quotes
export function attachPathSanitizer(inputEl: HTMLInputElement | null, onSanitized: (() => void) | null = null): void {
  if (!inputEl) return;

  const sanitize = () => {
    const raw = inputEl.value;
    const cleaned = cleanPath(raw);
    if (raw !== cleaned) {
      inputEl.value = cleaned;
      if (onSanitized) onSanitized();
    }
  };

  inputEl.addEventListener('paste', (e: ClipboardEvent) => {
    const pasteText = e.clipboardData?.getData('text');
    if (pasteText && (pasteText.includes("'") || pasteText.includes('"'))) {
      e.preventDefault();
      const cleaned = cleanPath(pasteText);
      const start = inputEl.selectionStart ?? 0;
      const end = inputEl.selectionEnd ?? inputEl.value.length;
      const currentVal = inputEl.value;
      inputEl.value = currentVal.substring(0, start) + cleaned + currentVal.substring(end);
      inputEl.selectionStart = inputEl.selectionEnd = start + cleaned.length;
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });

  inputEl.addEventListener('input', () => {
    const val = inputEl.value.trim();
    if (
      (val.startsWith("'") && val.endsWith("'") && val.length > 1) ||
      (val.startsWith('"') && val.endsWith('"') && val.length > 1)
    ) {
      inputEl.value = cleanPath(val);
    }
  });

  inputEl.addEventListener('blur', sanitize);
}

export const PEOPLE_RANK_FORMULA_SUMMARY =
  'Tier 1: People photos ranked first · People Rank = AI Score + Named (≤+0.12) + Faces (≤+0.08) + Quality (≤+0.05) + Smiles (≤+0.03) − Closed Eyes (≤−0.04)';

export interface PeopleRankSortable {
  score_normalized?: number;
  face_count?: number;
  named_face_count?: number;
  recognized_people?: string[];
  avg_face_quality?: number;
  smiling_face_count?: number;
  closed_eyes_count?: number;
  people_rank_score?: number;
}

export interface PeopleRankBreakdown {
  hasFaces: boolean;
  faceCount: number;
  namedCount: number;
  recognizedPeople: string[];
  avgQuality: number;
  smilingCount: number;
  closedEyesCount: number;
  baseScore: number;
  namedBonus: number;
  faceBonus: number;
  qualityBonus: number;
  smileBonus: number;
  closedEyesPenalty: number;
  peopleRankScore: number;
  delta: number;
}

export function computePeopleRankBreakdown(asset?: PeopleRankSortable | null): PeopleRankBreakdown {
  const faceCount = Math.max(asset?.face_count || 0, asset?.named_face_count || 0);
  const namedCount = asset?.named_face_count || 0;
  const hasFaces = faceCount > 0 || namedCount > 0;
  const avgQuality = Math.max(0, Math.min(1, asset?.avg_face_quality || 0));
  const smilingCount = asset?.smiling_face_count || 0;
  const closedEyesCount = asset?.closed_eyes_count || 0;
  const baseScore = asset?.score_normalized ?? 0;
  const namedBonus = hasFaces ? 0.12 * Math.min(1, Math.log1p(namedCount) / Math.log1p(4)) : 0;
  const faceBonus = hasFaces ? 0.08 * Math.min(1, Math.log1p(faceCount) / Math.log1p(6)) : 0;
  const qualityBonus = hasFaces ? 0.05 * avgQuality : 0;
  const smileBonus = hasFaces ? 0.03 * (smilingCount / Math.max(1, faceCount)) : 0;
  const closedEyesPenalty = hasFaces ? 0.04 * (closedEyesCount / Math.max(1, faceCount)) : 0;
  const peopleRankScore =
    typeof asset?.people_rank_score === 'number'
      ? asset.people_rank_score
      : Number((baseScore + namedBonus + faceBonus + qualityBonus + smileBonus - closedEyesPenalty).toFixed(4));
  const delta = Number((peopleRankScore - baseScore).toFixed(4));
  return {
    hasFaces,
    faceCount,
    namedCount,
    recognizedPeople: asset?.recognized_people || [],
    avgQuality,
    smilingCount,
    closedEyesCount,
    baseScore,
    namedBonus,
    faceBonus,
    qualityBonus,
    smileBonus,
    closedEyesPenalty,
    peopleRankScore,
    delta,
  };
}

export function formatPeopleRankTooltip(asset?: PeopleRankSortable | null): string {
  const bd = computePeopleRankBreakdown(asset);
  if (!bd.hasFaces) {
    return `Tier 2 (No human faces detected) · Ranked by Base AI Score ${bd.baseScore.toFixed(4)}`;
  }
  const namesPart = bd.recognizedPeople.length > 0 ? ` (${bd.recognizedPeople.join(', ')})` : '';
  const parts: string[] = [`Base AI ${bd.baseScore.toFixed(4)}`];
  if (bd.namedCount > 0) {
    parts.push(`Named (+${bd.namedBonus.toFixed(4)})`);
  }
  parts.push(`Faces (+${bd.faceBonus.toFixed(4)})`);
  if (bd.avgQuality > 0) {
    parts.push(`Qual ${Math.round(bd.avgQuality * 100)}% (+${bd.qualityBonus.toFixed(4)})`);
  }
  if (bd.smilingCount > 0) {
    parts.push(`Smiles ${bd.smilingCount}/${bd.faceCount} (+${bd.smileBonus.toFixed(4)})`);
  }
  const closedPart =
    bd.closedEyesCount > 0
      ? ` − Closed Eyes ${bd.closedEyesCount}/${bd.faceCount} (−${bd.closedEyesPenalty.toFixed(4)})`
      : '';
  return `Tier 1 (People) · ${bd.faceCount} face${bd.faceCount === 1 ? '' : 's'}${namesPart} · People Rank ${bd.peopleRankScore.toFixed(4)} = ${parts.join(' + ')}${closedPart}`;
}

export function compareAssetsByPeopleRank(
  a?: PeopleRankSortable | null,
  b?: PeopleRankSortable | null
): number {
  const aHasFace = (a?.face_count || 0) > 0 || (a?.named_face_count || 0) > 0 ? 1 : 0;
  const bHasFace = (b?.face_count || 0) > 0 || (b?.named_face_count || 0) > 0 ? 1 : 0;
  if (bHasFace !== aHasFace) {
    return bHasFace - aHasFace;
  }
  const aRank = typeof a?.people_rank_score === 'number' ? a.people_rank_score : (a?.score_normalized ?? -1);
  const bRank = typeof b?.people_rank_score === 'number' ? b.people_rank_score : (b?.score_normalized ?? -1);
  if (bRank !== aRank) {
    return bRank - aRank;
  }
  const aScore = typeof a?.score_normalized === 'number' ? a.score_normalized : -1;
  const bScore = typeof b?.score_normalized === 'number' ? b.score_normalized : -1;
  return bScore - aScore;
}

