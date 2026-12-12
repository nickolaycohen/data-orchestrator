import { escapeHtml } from '../utils/formatters.ts';

export interface PersonChannelItem {
  person_name: string;
  source_categories: string[];
  moment_count: number;
  asset_count: number;
  email: string;
  phone: string;
  whatsapp: string;
  other_channel: string;
  notes: string;
  updated_at_utc?: string;
}

let peopleDirectoryLoaded = false;
let isFetchingPeople = false;
let peopleList: PersonChannelItem[] = [];
let peopleSearchQuery = '';
let peopleFilterMode: 'all' | 'has_email' | 'missing_email' = 'all';

export function isPeopleDirectoryLoaded(): boolean {
  return peopleDirectoryLoaded;
}

export function setupPeopleDirectory(): void {
  const searchInp = document.getElementById('people-dir-search') as HTMLInputElement | null;
  const refreshBtn = document.getElementById('btn-refresh-people-dir') as HTMLButtonElement | null;
  const addBtn = document.getElementById('btn-add-person-channel') as HTMLButtonElement | null;
  const addNameInp = document.getElementById('people-dir-add-name') as HTMLInputElement | null;
  const addEmailInp = document.getElementById('people-dir-add-email') as HTMLInputElement | null;

  refreshBtn?.addEventListener('click', () => {
    void fetchPeopleDirectory(true);
  });

  searchInp?.addEventListener('input', () => {
    peopleSearchQuery = (searchInp.value || '').trim().toLowerCase();
    renderPeopleDirectory();
  });

  document.querySelectorAll<HTMLButtonElement>('.people-dir-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const f = btn.dataset.peopleFilter;
      peopleFilterMode = f === 'has_email' || f === 'missing_email' ? f : 'all';
      document.querySelectorAll<HTMLButtonElement>('.people-dir-filter-btn').forEach(b => {
        b.classList.toggle('active', (b.dataset.peopleFilter || 'all') === peopleFilterMode);
      });
      renderPeopleDirectory();
    });
  });

  const handleQuickAdd = async () => {
    const nm = (addNameInp?.value || '').replace(/\s+/g, ' ').trim();
    const em = (addEmailInp?.value || '').trim();
    if (!nm) {
      addNameInp?.focus();
      return;
    }
    if (addBtn) {
      addBtn.disabled = true;
      addBtn.textContent = 'Saving...';
    }
    try {
      const res = await fetch('/api/media/people/channel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ person_name: nm, email: em }),
      });
      const d = await res.json();
      if (!res.ok || !d?.ok) {
        alert(`Failed adding person: ${d?.error || `HTTP ${res.status}`}`);
        return;
      }
      if (addNameInp) addNameInp.value = '';
      if (addEmailInp) addEmailInp.value = '';
      await fetchPeopleDirectory(true);
    } catch (err: any) {
      alert(`Network error: ${err?.message || 'Unknown error'}`);
    } finally {
      if (addBtn) {
        addBtn.disabled = false;
        addBtn.textContent = '+ Add Contact';
      }
    }
  };

  addBtn?.addEventListener('click', () => void handleQuickAdd());
  addEmailInp?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleQuickAdd();
    }
  });
}

export async function fetchPeopleDirectory(forceRefresh = false): Promise<void> {
  if (isFetchingPeople && !forceRefresh) return;
  const listEl = document.getElementById('people-directory-list');
  if (listEl && !peopleDirectoryLoaded) {
    listEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem;">Loading Contacts...</div>';
  }
  isFetchingPeople = true;
  try {
    const res = await fetch('/api/media/people/directory');
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      if (listEl) {
        listEl.innerHTML = `<div class="text-red font-mono" style="padding: 1rem;">❌ ${escapeHtml(data?.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    peopleList = Array.isArray(data.people) ? data.people : [];
    peopleDirectoryLoaded = true;
    renderPeopleDirectory();
  } catch (err: any) {
    if (listEl) {
      listEl.innerHTML = `<div class="text-red font-mono" style="padding: 1rem;">❌ Network error: ${escapeHtml(err?.message || 'Unknown error')}</div>`;
    }
  } finally {
    isFetchingPeople = false;
  }
}

function renderPeopleDirectory(): void {
  const listEl = document.getElementById('people-directory-list');
  const badgeEl = document.getElementById('people-dir-summary-badge');
  const countPillEl = document.getElementById('people-dir-visible-pill');

  const withEmailCount = peopleList.filter(p => Boolean(p.email && p.email.trim())).length;
  if (badgeEl) {
    badgeEl.textContent = `${peopleList.length} Contacts · ${withEmailCount} with Email`;
  }

  const filtered = peopleList.filter(p => {
    const hasEm = Boolean(p.email && p.email.trim());
    if (peopleFilterMode === 'has_email' && !hasEm) return false;
    if (peopleFilterMode === 'missing_email' && hasEm) return false;
    if (peopleSearchQuery) {
      const hay = `${p.person_name} ${p.email} ${p.phone} ${p.whatsapp} ${p.other_channel} ${p.source_categories.join(' ')}`.toLowerCase();
      if (!hay.includes(peopleSearchQuery)) return false;
    }
    return true;
  });

  if (countPillEl) {
    countPillEl.textContent = `${filtered.length} / ${peopleList.length} shown`;
  }

  if (!listEl) return;
  if (!filtered.length) {
    listEl.innerHTML = '<div class="text-center text-muted font-mono" style="padding: 1.5rem; font-size: 0.78rem;">No matching Contacts found.</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((p, idx) => {
      const hasEm = Boolean(p.email && p.email.trim());
      const catBadges = (p.source_categories || [])
        .map(c => {
          const isFam = c === 'family_member';
          return `<span class="badge badge-xs ${isFam ? 'badge-purple' : 'badge-cyan'} font-mono">${isFam ? '👨‍👩‍👧 Family' : c === 'recognized' ? '🤖 Recognized' : '👥 People'}</span>`;
        })
        .join(' ');
      return `
        <div class="publish-asset-row${hasEm ? ' is-selected' : ''}" data-person-row="${escapeHtml(p.person_name)}" style="flex-direction: column; align-items: stretch; gap: 0.5rem; padding: 0.65rem 0.8rem;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
            <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
              <strong style="font-size: 0.84rem; color: var(--text-primary);">${escapeHtml(p.person_name)}</strong>
              ${catBadges}
              <span class="badge badge-xs badge-outline font-mono">${p.moment_count} moment(s) · ${p.asset_count} asset(s)</span>
              ${hasEm ? `<span class="badge badge-xs badge-green font-mono">✉️ ${escapeHtml(p.email)}</span>` : `<span class="badge badge-xs badge-amber font-mono">⚠️ No Email</span>`}
            </div>
            <button type="button" class="btn btn-xs btn-purple btn-save-person-channel" data-idx="${idx}" data-person-name="${escapeHtml(p.person_name)}">💾 Save Channels</button>
          </div>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 0.45rem;">
            <div>
              <label class="font-mono text-muted" style="font-size: 0.65rem; display: block; margin-bottom: 0.15rem;">✉️ Email (Primary)</label>
              <input type="email" class="form-control person-ch-email" data-idx="${idx}" value="${escapeHtml(p.email || '')}" placeholder="email@example.com" style="margin-top: 0; padding: 0.28rem 0.5rem; font-size: 0.74rem;" />
            </div>
            <div>
              <label class="font-mono text-muted" style="font-size: 0.65rem; display: block; margin-bottom: 0.15rem;">📱 Phone / SMS</label>
              <input type="text" class="form-control person-ch-phone" data-idx="${idx}" value="${escapeHtml(p.phone || '')}" placeholder="+1 (555) ..." style="margin-top: 0; padding: 0.28rem 0.5rem; font-size: 0.74rem;" />
            </div>
            <div>
              <label class="font-mono text-muted" style="font-size: 0.65rem; display: block; margin-bottom: 0.15rem;">💬 WhatsApp</label>
              <input type="text" class="form-control person-ch-whatsapp" data-idx="${idx}" value="${escapeHtml(p.whatsapp || '')}" placeholder="WhatsApp handle / number" style="margin-top: 0; padding: 0.28rem 0.5rem; font-size: 0.74rem;" />
            </div>
            <div>
              <label class="font-mono text-muted" style="font-size: 0.65rem; display: block; margin-bottom: 0.15rem;">🔗 Other Channel</label>
              <input type="text" class="form-control person-ch-other" data-idx="${idx}" value="${escapeHtml(p.other_channel || '')}" placeholder="Instagram / Messenger / etc." style="margin-top: 0; padding: 0.28rem 0.5rem; font-size: 0.74rem;" />
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll<HTMLButtonElement>('.btn-save-person-channel').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = btn.dataset.idx || '';
      const pName = btn.dataset.personName || '';
      if (!pName) return;
      const emailEl = listEl.querySelector<HTMLInputElement>(`.person-ch-email[data-idx="${idx}"]`);
      const phoneEl = listEl.querySelector<HTMLInputElement>(`.person-ch-phone[data-idx="${idx}"]`);
      const waEl = listEl.querySelector<HTMLInputElement>(`.person-ch-whatsapp[data-idx="${idx}"]`);
      const otherEl = listEl.querySelector<HTMLInputElement>(`.person-ch-other[data-idx="${idx}"]`);

      const origText = btn.textContent || '💾 Save Channels';
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const res = await fetch('/api/media/people/channel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            person_name: pName,
            email: (emailEl?.value || '').trim(),
            phone: (phoneEl?.value || '').trim(),
            whatsapp: (waEl?.value || '').trim(),
            other_channel: (otherEl?.value || '').trim(),
          }),
        });
        const d = await res.json();
        if (!res.ok || !d?.ok) {
          alert(`Failed saving channels: ${d?.error || `HTTP ${res.status}`}`);
          return;
        }
        const match = peopleList.find(x => x.person_name.toLowerCase() === pName.toLowerCase());
        if (match && d.person) {
          match.email = d.person.email || '';
          match.phone = d.person.phone || '';
          match.whatsapp = d.person.whatsapp || '';
          match.other_channel = d.person.other_channel || '';
        }
        renderPeopleDirectory();
      } catch (err: any) {
        alert(`Network error: ${err?.message || 'Unknown error'}`);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  });
}
