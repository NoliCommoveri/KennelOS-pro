// pairings.js — Pairing List screen. Shared listView with pairing-specific
// filters (status, type, sire, dam), columns, and row navigation.
import { pairingRepo } from '../data/pairingRepo.js';
import { dogRepo } from '../data/dogRepo.js';
import { createListView } from '../assets/listView.js';
import { inScope } from '../data/kennelScope.js';
import { badge, fmtDate, esc } from '../assets/ui.js';
import { PAIRING_STATUS, PAIRING_TYPE } from '../data/vocab.js';

const mount = document.getElementById('pairing-list');

async function init() {
  // Resolve sire/dam ids to names for display and search (include archived so a
  // pairing referencing a retired/archived dog still shows a name).
  const dogs = await dogRepo.getAll({ includeArchived: true });
  const dogsById = new Map(dogs.map((d) => [d.id, d]));
  const dogName = (id) => {
    const d = dogsById.get(id);
    return d ? d.call_name : '';
  };

  // Sire/dam filter options are the dogs actually used across pairings (keeps the
  // dropdowns short and relevant).
  const pairings = await pairingRepo.getAll({ includeArchived: true });
  const sireIds = [...new Set(pairings.map((p) => p.sire_id).filter(Boolean))];
  const damIds = [...new Set(pairings.map((p) => p.dam_id).filter(Boolean))];
  const nameOptions = (ids) => ids
    .map((id) => ({ value: id, label: dogName(id) || '(unknown)' }))
    .sort((a, b) => a.label.localeCompare(b.label));

  // Newest first: by its last breeding, else its planned date, else its due date, then the newest added.
  const when = (p) => p.last_observed_date || p.planned_date || p.expected_due_date || (p.created_at || '').slice(0, 10);
  createListView({
    mount,
    sort: (a, b) => when(b).localeCompare(when(a)) || (b.created_at || '').localeCompare(a.created_at || ''),
    // Active-kennel scope (Multi-Kennel Scope Spec §7) — a pairing carries its own
    // stamped kennel_id. Note the sire/dam FILTER options above still list every
    // dog used across pairings, including the other kennel's: filtering the option
    // list as well would make the dropdowns disagree with the pedigree.
    scope: inScope,
    search: {
      placeholder: 'Search by sire or dam name…',
      text: (p) => `${dogName(p.sire_id)} ${dogName(p.dam_id)}`
    },
    filters: [
      { id: 'status', label: 'Status', options: PAIRING_STATUS, match: (p, v) => p.status === v },
      { id: 'type', label: 'Type', options: PAIRING_TYPE, match: (p, v) => p.pairing_type === v },
      { id: 'sire', label: 'Sire', options: nameOptions(sireIds), match: (p, v) => p.sire_id === v },
      { id: 'dam', label: 'Dam', options: nameOptions(damIds), match: (p, v) => p.dam_id === v }
    ],
    columns: [
      { header: 'Sire', cell: (p) => `<strong>${esc(dogName(p.sire_id) || '—')}</strong>` },
      { header: 'Dam', cell: (p) => `<strong>${esc(dogName(p.dam_id) || '—')}</strong>` },
      { header: 'Type', cell: (p) => badge(PAIRING_TYPE, p.pairing_type) },
      { header: 'Planned', cell: (p) => p.planned_date ? esc(fmtDate(p.planned_date)) : '<span class="faint">—</span>' },
      { header: 'Due', cell: (p) => p.expected_due_date ? esc(fmtDate(p.expected_due_date)) : '<span class="faint">—</span>' },
      { header: 'Status', cell: (p) => badge(PAIRING_STATUS, p.status) }
    ],
    onRowClick: (p) => { location.href = `pairing.html?id=${encodeURIComponent(p.id)}`; },
    load: (o) => pairingRepo.getAll(o),
    emptyText: 'No pairings yet. Click “+ Add Pairing” to record the first breeding.'
  });
}

init();
