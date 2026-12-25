import { openPersonalOutboxFolder } from './assetStatusList.ts';

export interface PersonalOutboxBarIds {
  barId: string;
  pillId: string;
  openBtnId: string;
  pushBtnId: string;
  reconcileBtnId: string;
}

export interface PersonalOutboxBarCallbacks {
  onAfterMutation: () => Promise<void>;
  isExpanded: () => boolean;
}

export function wirePersonalOutboxBar(
  ids: PersonalOutboxBarIds,
  callbacks: PersonalOutboxBarCallbacks
): void {
  document.getElementById(ids.openBtnId)?.addEventListener('click', () => {
    const btn = document.getElementById(ids.openBtnId) as HTMLButtonElement | null;
    void openPersonalOutboxFolder(null, btn);
  });

  document.getElementById(ids.pushBtnId)?.addEventListener('click', async () => {
    const btn = document.getElementById(ids.pushBtnId) as HTMLButtonElement | null;
    const origTxt = btn?.textContent || '🚀 Push to MBP';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ Pushing to MBP...';
    }
    try {
      const res = await fetch('/api/media/personal/push-mbp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false, dry_run: false }),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        alert(`Push to MBP failed:\n\n${d?.error || `HTTP ${res.status}`}`);
        await refreshPersonalOutboxBar(ids, callbacks.isExpanded(), true);
        return;
      }
      const rec = d.reconcile || {};
      const lines = [
        d.auto_exported_count ? `Auto-exported queued: ${d.auto_exported_count} file(s)` : '',
        d.stranded_transferred_count ? `Included unverified on disk: ${d.stranded_transferred_count} file(s)` : '',
        d.stdout || 'MBP import completed.',
        rec.ok ? `DB Reconciled: ${rec.reconciled_count ?? 0} asset(s)` : '',
        rec.archived_local_files ? `Local LaCie archived to _Imported/: ${rec.archived_local_files} file(s)` : '',
        Array.isArray(d.missing_originals) && d.missing_originals.length
          ? `Missing originals (${d.missing_originals.length}): ${d.missing_originals.slice(0, 5).join(', ')}`
          : '',
      ].filter(Boolean);
      alert(`✅ MBP Import Complete (${d.ssh_target}):\n\n${lines.join('\n\n')}`);
      await refreshPersonalOutboxBar(ids, callbacks.isExpanded(), true);
      await callbacks.onAfterMutation();
    } catch (err: any) {
      alert(`Network error pushing to MBP: ${err?.message || 'Unknown error'}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = origTxt;
      }
    }
  });

  document.getElementById(ids.reconcileBtnId)?.addEventListener('click', async () => {
    const btn = document.getElementById(ids.reconcileBtnId) as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/media/personal/reconcile-imported', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sync_ssh: true, mark_all_exported: false }),
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.ok) {
        alert(`Reconcile failed: ${d?.error || `HTTP ${res.status}`}`);
        return;
      }
      const mbpReachable = Boolean(d.mbp_ssh_online || d.mbp_library_online);
      const remaining = Number(d.remaining_pending_count || 0);
      const reconciled = Number(d.reconciled_count || 0);
      if (!mbpReachable && reconciled === 0 && remaining > 0) {
        alert(
          `MBP is offline — ${remaining} asset(s) remain safely staged on LaCie until you click Push to MBP.\n\nNo DB entries were marked imported without verified receipt or inventory.`
        );
        await refreshPersonalOutboxBar(ids, callbacks.isExpanded(), true);
        return;
      }
      const details = [
        `Total reconciled: ${reconciled}`,
        d.seeded_from_mbp ? `Seeded from MBP Private.photoslibrary: ${d.seeded_from_mbp}` : '',
        d.updated_existing ? `Updated existing staged: ${d.updated_existing}` : '',
        d.archived_local_files ? `Archived local LaCie files to _Imported/: ${d.archived_local_files}` : '',
        remaining > 0 ? `Still pending push: ${remaining}` : '',
        d.stranded_files_count ? `Unverified files on disk: ${d.stranded_files_count}` : '',
      ].filter(Boolean);
      alert(`Personal Library reconciliation complete.\n\n• ${details.join('\n• ')}`);
      await refreshPersonalOutboxBar(ids, callbacks.isExpanded(), true);
      await callbacks.onAfterMutation();
    } catch (err: any) {
      alert(`Network error: ${err?.message || 'Unknown error'}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

export async function refreshPersonalOutboxBar(
  ids: PersonalOutboxBarIds,
  isExpanded: boolean,
  forceProbe = false
): Promise<void> {
  const barEl = document.getElementById(ids.barId);
  const pillEl = document.getElementById(ids.pillId);
  const pushBtn = document.getElementById(ids.pushBtnId) as HTMLButtonElement | null;
  const recBtn = document.getElementById(ids.reconcileBtnId) as HTMLButtonElement | null;
  if (!barEl || !pillEl) return;
  try {
    const qs = forceProbe ? '?probe_ssh=true&force_probe=true' : '?probe_ssh=true';
    const res = await fetch(`/api/media/personal/summary${qs}`);
    const d = await res.json();
    if (!res.ok || !d?.ok) return;

    const tot = Number(d.total_assets || 0);
    const exp = Number(d.exported_count || 0);
    const q = Number(d.queued_count || 0);
    const imp = Number(d.imported_count || 0);
    const recPend = Number(d.receipt_pending_count || 0);
    const strandedCnt = Number(d.stranded_files_count || 0);
    const pendingPush = Number(d.pending_push_count ?? exp + q + strandedCnt);
    const mbpSshOnline = Boolean(d.mbp_ssh_online);
    const mbpSshError = String(d.mbp_ssh_error || '');
    const mbpOnline = Boolean(d.mbp_library_online);
    const mbpAssets = Number(d.mbp_library_assets || 0);
    const mbpInvSrc = String(d.mbp_inventory_source || 'none');

    barEl.style.display = tot > 0 || pendingPush > 0 || mbpOnline || mbpSshOnline || isExpanded ? 'flex' : 'none';

    const dot = mbpSshOnline || mbpOnline ? '🟢' : mbpSshError === 'auth_required' ? '🔑' : '🟡';
    const parts: string[] = [];
    if (exp > 0) parts.push(`${exp} staged`);
    if (q > 0) parts.push(`${q} queued`);
    if (strandedCnt > 0) parts.push(`⚠️ ${strandedCnt} on disk`);
    if (imp > 0) parts.push(`${imp} imported`);
    pillEl.textContent = `🔒 ${dot} Personal: ${parts.length ? parts.join(' · ') : '0'}`;

    const needsWarn = strandedCnt > 0 || mbpSshError === 'auth_required';
    pillEl.classList.toggle('badge-amber', needsWarn);
    pillEl.classList.toggle('badge-cyan', !needsWarn);

    const sshLabel = mbpSshOnline
      ? `online (${d.mbp_ssh_target || 'MBP'})`
      : mbpSshError === 'auth_required'
        ? `SSH key required (run ssh-copy-id ${d.mbp_ssh_target || 'MBP'})`
        : `offline (${d.mbp_ssh_target || 'MBP'})`;
    const invLabel =
      mbpInvSrc === 'smb'
        ? `online via SMB (${mbpAssets} assets)`
        : mbpInvSrc === 'inventory_cache'
          ? `cached inventory (${mbpAssets} assets)`
          : 'no inventory yet';
    const strandedList = Array.isArray(d.stranded_files)
      ? d.stranded_files.map((f: any) => f.relpath).filter(Boolean).slice(0, 6)
      : [];
    const tipLines = [
      `Outbox: ${d.outbox_root || ''}${d.outbox_exists ? '' : ' (drive offline)'}`,
      `MBP SSH: ${sshLabel}`,
      `MBP Library: ${invLabel}`,
      strandedList.length
        ? `Unverified files on disk (${strandedCnt}): ${strandedList.join(', ')}${strandedCnt > strandedList.length ? '…' : ''}`
        : '',
    ].filter(Boolean);
    pillEl.title = tipLines.join('\n');

    if (pushBtn) {
      pushBtn.style.display = pendingPush > 0 ? 'inline-flex' : 'none';
      pushBtn.classList.toggle('btn-purple', mbpSshOnline);
      pushBtn.classList.toggle('btn-outline', !mbpSshOnline);
      pushBtn.textContent = `🚀 Push to MBP (${pendingPush})`;
      pushBtn.title = mbpSshOnline
        ? `rsync local Outbox to ${d.mbp_ssh_target || 'MBP'} over SSH, import into Private.photoslibrary (${pendingPush} pending), pull receipt & reconcile`
        : `MBP appears offline right now — click to retry rsync + SSH push (${pendingPush} pending on LaCie)`;
    }

    if (recBtn) {
      recBtn.style.display = mbpSshOnline || mbpOnline || exp > 0 || recPend > 0 || strandedCnt > 0 ? 'inline-flex' : 'none';
      recBtn.classList.toggle('btn-green', recPend > 0 || (mbpOnline && tot === 0));
      recBtn.classList.toggle('btn-outline', recPend === 0 && !(mbpOnline && tot === 0));
      recBtn.textContent =
        recPend > 0
          ? `✅ Reconcile (${recPend})`
          : mbpAssets > 0
            ? `✅ Sync MBP (${mbpAssets})`
            : '✅ Reconcile MBP';
      recBtn.title = mbpSshOnline
        ? `Pull latest imported_receipt.json & personal_inventory.json from ${d.mbp_ssh_target || 'MBP'} over SSH and verify/reconcile DB`
        : mbpOnline
          ? `Scan mounted MBP Private.photoslibrary (${mbpAssets} assets) read-only and reconcile verified assets`
          : 'Verify imported_receipt.json / personal_inventory.json from local Outbox (never blindly marks staged files imported)';
    }
  } catch {
    // non-fatal
  }
}
