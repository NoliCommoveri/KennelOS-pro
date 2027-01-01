// pedigree-import.js — Import Pedigrees: read one or more pedigree PDFs or AKC
// pedigree links, review every dog on them in one list, then save. Reading is
// data/pedigreeReader.js (PDF text, or OCR for a picture) + data/pedigreeParse.js (the
// chart layout), or data/akcPedigreePage.js for a link;
// matching and saving are data/pedigreeImport.js. Nothing is written until
// Import, and the PDFs themselves are dropped afterwards unless a file's
// "Save to Documents" box is ticked (Pro — Lite has no document storage). A link is
// kept on its pedigree's dog and listed under the paste box, to open on AKC again.
// Where the edition has contacts, each chart's breeder is saved as one: the
// contact on file with that name, or a new one (its own control on the file card).
import { dogRepo, dogName } from '../data/dogRepo.js';
import { contactRepo } from '../data/contactRepo.js';
import { editionFlags } from '../data/editionConfig.js';
import { readPedigreeFile } from '../data/pedigreeReader.js';
import { wordsToSegments, parsePedigree } from '../data/pedigreeParse.js';
import { akcLinks, readAkcLink, NOT_A_LINK } from '../data/akcPedigreePage.js';
import { registryLabel } from '../data/registryCountries.js';
import { planImport, commitImport, breederName, matchBreederContacts } from '../data/pedigreeImport.js';
import { ownKennels, getActiveKennelId } from '../data/kennelScope.js';
import { titleSuggestions, splitTitleInput, normalizeTitles } from '../data/dogTitles.js';
import { esc, badge, fmtDate, safeHref } from '../assets/ui.js';
import { SEX } from '../data/vocab.js';

const els = {
  input: document.getElementById('ped-files'),
  drop: document.getElementById('ped-drop'),
  linkForm: document.getElementById('ped-link-form'),
  link: document.getElementById('ped-link'),
  savedLinks: document.getElementById('ped-saved-links'),
  fileList: document.getElementById('ped-file-list'),
  review: document.getElementById('ped-review'),
  tabs: document.getElementById('ped-review-tabs'),
  summary: document.getElementById('ped-summary'),
  rows: document.getElementById('ped-rows'),
  commit: document.getElementById('ped-commit'),
  commitNote: document.getElementById('ped-commit-note'),
  done: document.getElementById('ped-done'),
  error: document.getElementById('page-error')
};

// files: [{ id, file (null for a link), akc? (a link's { id, url }), status: 'reading'|'ready'|'failed', progress, source, parsed, breed, store, error }]
const state = { files: [], existing: [], kennels: [], contacts: [], edits: {}, decisions: {}, plan: null, view: null }; // view null = follow what needs attention
let nextId = 1;

const showError = (msg) => { els.error.innerHTML = msg ? `<div class="inline-error">${esc(msg)}</div>` : ''; };

async function addFiles(list) {
  showError('');
  els.done.innerHTML = '';
  for (const file of list) {
    const f = { id: `f${nextId++}`, file, status: 'reading', progress: 0, store: false };
    state.files.push(f);
    renderFiles();
    read(f);
  }
}

// Her AKC links, read like files. One already on the page isn't added twice.
function addLinks(text) {
  showError('');
  const links = akcLinks(text);
  if (!links.length) { showError(NOT_A_LINK); return; }
  els.done.innerHTML = '';
  els.link.value = '';
  // One that couldn't be read is tried again.
  state.files = state.files.filter((f) => !(f.status === 'failed' && links.some((l) => l.id === f.akc?.id)));
  for (const akc of links) {
    if (state.files.some((f) => f.akc?.id === akc.id)) continue;
    const f = { id: `f${nextId++}`, file: null, akc, status: 'reading', progress: 0, store: false };
    state.files.push(f);
    read(f);
  }
  renderFiles();
}

// What a file is called on this page: a link by its dog, once read.
const sourceName = (f) => (f.akc ? `AKC pedigree${f.parsed?.dogs.get('')?.registered_name ? ` of ${f.parsed.dogs.get('').registered_name}` : ''}` : f.file.name);

async function read(f) {
  try {
    const page = f.akc ? await readAkcLink(f.akc.url) : null;
    if (page?.file) f.file = page.file; // AKC sent a PDF
    if (page?.parsed) {
      f.source = 'link';
      f.parsed = page.parsed;
    } else {
      const got = await readPedigreeFile(f.file, {
        onProgress: (p) => { f.progress = p; renderFiles(); }
      });
      f.source = got.source;
      f.parsed = parsePedigree(wordsToSegments(got.words, { minConf: 30 }), got.page);
      if (got.pages > got.pagesUsed) f.parsed.warnings.unshift(`Only ${got.pagesUsed === 1 ? 'the first' : `the first ${got.pagesUsed}`} of ${got.pages} pages ${got.pagesUsed === 1 ? 'was' : 'were'} read.`);
    }
    f.breed = f.parsed.header.breed || '';
    // pick: null = the default (the one contact of that name, else a new one).
    f.breeder = { name: breederName(f.parsed.header.breeder), pick: null };
    f.status = f.parsed.dogs.size ? 'ready' : 'failed';
    if (!f.parsed.dogs.size) f.error = f.parsed.warnings[0] || 'No dogs were found in this file.';
  } catch (e) {
    f.status = 'failed';
    f.error = e?.message || String(e);
  }
  state.existing = await loadExisting();
  await loadContacts();
  replan();
}

function readyFiles() { return state.files.filter((f) => f.status === 'ready'); }

// A chart's breeder as it'll be saved: { name, matches, pick } where pick is
// 'contact:<id>', 'new' or 'skip'.
const recordsBreeders = () => Boolean(editionFlags.contactsSection);
function breederChoice(f) {
  const name = f.breeder?.name || '';
  const matches = matchBreederContacts(name, state.contacts);
  let pick = f.breeder?.pick;
  if (pick?.startsWith('contact:') && !matches.some((c) => `contact:${c.id}` === pick)) pick = null;
  if (pick === 'new' && !name) pick = null;
  if (!pick) pick = matches.length ? `contact:${matches[0].id}` : name ? 'new' : 'skip';
  return { name, matches, pick };
}

function breederField(f) {
  if (!recordsBreeders()) return '';
  const { name, matches, pick } = breederChoice(f);
  const opt = (v, label) => `<option value="${esc(v)}"${v === pick ? ' selected' : ''}>${esc(label)}</option>`;
  const extra = (c) => [c.phone, c.email].filter(Boolean).join(', ');
  return `<label class="field" style="margin:0;">Breeder
      <input type="text" data-breeder-name="${f.id}" value="${esc(name)}" placeholder="As it reads on the pedigree">
    </label>
    <label class="field" style="margin:0;">Save the breeder as
      <select data-breeder-pick="${f.id}">
        ${matches.map((c) => opt(`contact:${c.id}`, `Your contact ${c.name}${extra(c) ? ` (${extra(c)})` : ''}`)).join('')}
        ${name ? opt('new', matches.length ? `A new contact, ${name}` : `A new contact: ${name}`) : ''}
        ${opt('skip', 'Don’t add a contact')}
      </select>
    </label>`;
}

function replan() {
  const files = readyFiles().map((f) => ({ id: f.id, name: sourceName(f), breed: f.breed, dogs: f.parsed.dogs }));
  state.plan = files.length ? planImport({ files, existing: state.existing, edits: state.edits, decisions: state.decisions }) : null;
  renderFiles();
  renderReview();
}

// --- Files ------------------------------------------------------------------
function conflictsFromFile(fileId) {
  if (!state.plan) return 0;
  let n = 0;
  for (const r of state.plan.rows) {
    for (const side of ['sire', 'dam']) {
      if (r[`${side}Options`].length > 1 && r[`${side}Options`].some((k) => r[`${side}From`][k].includes(fileId))) n++;
    }
  }
  return n;
}

function fileCard(f) {
  const name = esc(sourceName(f));
  const remove = `<button class="btn btn-sm" data-remove="${f.id}">Remove</button>`;
  if (f.status === 'reading') {
    const pct = f.progress ? ` — reading text from the image, ${Math.round(f.progress * 100)}%` : '';
    return `<div class="ped-file"><div class="row-between"><div><strong>${name}</strong> <span class="muted">Reading…${pct}</span></div></div></div>`;
  }
  if (f.status === 'failed') {
    return `<div class="ped-file"><div class="row-between"><div><strong>${name}</strong> <span class="badge badge-red">Couldn’t read</span>
      <div class="muted" style="font-size:13px;">${esc(f.error)}</div></div>${remove}</div></div>`;
  }
  const p = f.parsed;
  const subject = p.dogs.get('');
  const conflicts = readyFiles().length > 1 ? conflictsFromFile(f.id) : 0;
  const warnings = p.warnings.map((w) => `<li>${esc(w)}</li>`).join('');
  return `<div class="ped-file">
    <div class="row-between">
      <div>
        <strong>${esc(subject?.registered_name || '(name not read)')}</strong>
        <span class="muted">· ${f.akc ? 'AKC link' : name} · ${p.dogs.size} dogs, ${p.generations} generation${p.generations === 1 ? '' : 's'}</span>
        ${f.source === 'ocr' ? '<span class="badge badge-amber">Read from an image — check names</span>' : '<span class="badge badge-green">Read exactly</span>'}
      </div>
      <div class="pill-row">${remove}</div>
    </div>
    ${warnings ? `<ul class="ped-warn">${warnings}</ul>` : ''}
    <div class="ped-file-opts">
      <label class="field" style="margin:0;">Breed <span class="req">*</span>
        <input type="text" data-breed="${f.id}" value="${esc(f.breed)}" placeholder="Breed for every dog on this pedigree">
      </label>
      ${breederField(f)}
      ${editionFlags.documents && f.file ? `<label class="check-inline"><input type="checkbox" data-store="${f.id}"${f.store ? ' checked' : ''}> Save this PDF to ${esc(subject?.registered_name || 'the dog')}’s Documents</label>` : ''}
      ${f.store && state.kennels.length > 1 && !getActiveKennelId() ? `<label class="field" style="margin:0;">File under
        <select data-kennel="${f.id}">${state.kennels.map((k) => `<option value="${esc(k.id)}"${k.id === f.kennelId ? ' selected' : ''}>${esc(k.kennel_name)}</option>`).join('')}</select></label>` : ''}
      ${conflicts ? `<button class="btn btn-sm" data-prefer="${f.id}">Use this pedigree’s answers where pedigrees disagree (${conflicts})</button>` : ''}
    </div>
  </div>`;
}

function renderFiles() {
  els.fileList.innerHTML = state.files.map(fileCard).join('');
}

els.fileList.addEventListener('click', (e) => {
  const rm = e.target.closest('[data-remove]');
  if (rm) {
    state.files = state.files.filter((f) => f.id !== rm.dataset.remove);
    replan();
    return;
  }
  const pref = e.target.closest('[data-prefer]');
  if (pref && state.plan) {
    const fid = pref.dataset.prefer;
    for (const r of state.plan.rows) {
      for (const side of ['sire', 'dam']) {
        const opts = r[`${side}Options`];
        if (opts.length < 2) continue;
        const pick = opts.find((k) => r[`${side}From`][k].includes(fid));
        if (pick) state.decisions[`${side}:${r.key}`] = pick;
      }
    }
    replan();
  }
});
els.fileList.addEventListener('change', (e) => {
  const bn = e.target.closest('[data-breeder-name]');
  if (bn) { const f = state.files.find((x) => x.id === bn.dataset.breederName); f.breeder = { name: bn.value.trim(), pick: null }; renderFiles(); return; }
  const bp = e.target.closest('[data-breeder-pick]');
  if (bp) { state.files.find((x) => x.id === bp.dataset.breederPick).breeder.pick = bp.value; return; }
  const b = e.target.closest('[data-breed]');
  if (b) { state.files.find((f) => f.id === b.dataset.breed).breed = b.value.trim(); replan(); return; }
  const s = e.target.closest('[data-store]');
  if (s) {
    const f = state.files.find((x) => x.id === s.dataset.store);
    f.store = s.checked;
    if (f.store && !f.kennelId) f.kennelId = state.kennels[0]?.id || null;
    renderFiles();
    return;
  }
  const k = e.target.closest('[data-kennel]');
  if (k) state.files.find((f) => f.id === k.dataset.kennel).kennelId = k.value;
});

// --- Links already imported --------------------------------------------------
// Newest first; past the first few, the rest fold away. An archived dog's are left out.
const LINKS_SHOWN = 5;
function renderSavedLinks(dogs) {
  const links = dogs.filter((d) => !d.is_archived)
    .flatMap((d) => (d.pedigree_links || []).map((l) => ({ ...l, name: d.registered_name || dogName(d) })))
    .sort((a, b) => b.added_on.localeCompare(a.added_on) || a.name.localeCompare(b.name));
  const list = (ls) => `<ul class="ped-links">${ls.map((l) => `<li><a href="${esc(safeHref(l.url))}" target="_blank" rel="noopener noreferrer">${esc(l.name)}</a> <span class="muted">${esc(fmtDate(l.added_on))}</span></li>`).join('')}</ul>`;
  const more = links.slice(LINKS_SHOWN);
  els.savedLinks.innerHTML = links.length ? `<h3>Open on AKC again</h3>${list(links.slice(0, LINKS_SHOWN))}
    ${more.length ? `<details><summary>${more.length} more</summary>${list(more)}</details>` : ''}` : '';
}

// --- Review -----------------------------------------------------------------
const needsAttention = (r) => r.action === 'review' || r.sireConflict || r.damConflict || !r.name || r.issues.length
  || (r.action === 'new' && !r.breed);

function rowName(key) { return state.plan.rows.find((r) => r.key === key)?.name || '—'; }
function fileName(id) { const f = state.files.find((x) => x.id === id); return f ? sourceName(f) : ''; }

function parentCell(r, side) {
  const opts = r[`${side}Options`];
  const chosen = r[`${side}Key`];
  if (opts.length > 1) {
    const pick = state.decisions[`${side}:${r.key}`] || '';
    const options = opts.map((k) => `<option value="${esc(k)}"${k === pick ? ' selected' : ''}>${esc(rowName(k))} (${esc(r[`${side}From`][k].map(fileName).join(', '))})</option>`).join('');
    return `<select data-parent="${side}" data-key="${esc(r.key)}"${r[`${side}Conflict`] ? ' class="ped-needs"' : ''}><option value="">Pedigrees disagree — choose…</option>${options}</select>`;
  }
  if (chosen) return esc(rowName(chosen));
  if (opts.length && r.existingId) return '<span class="muted">kept as recorded</span>';
  return '<span class="faint">—</span>';
}

function statusCell(r) {
  if (r.choices) {
    const options = r.choices.map((c) => `<option value="${esc(c.value)}"${state.decisions[r.key] === c.value ? ' selected' : ''}>${esc(c.label)}</option>`).join('');
    return `<select data-decide="${esc(r.key)}"${r.action === 'review' ? ' class="ped-needs"' : ''}><option value="">${r.recordedParent ? `Is this ${esc(r.recordedParent.name || 'the same dog')}, the ${r.recordedParent.side} you have for ${esc(r.recordedParent.of)}?` : 'Same name as another dog — choose…'}</option>${options}</select>`;
  }
  if (r.action === 'existing') {
    const d = state.existing.find((x) => x.id === r.existingId);
    return `<span class="badge badge-blue">Matches</span> <a href="dog.html?id=${encodeURIComponent(r.existingId)}" target="_blank" rel="noopener">${esc(dogName(d) || 'your dog')}</a>`;
  }
  return '<span class="badge badge-neutral">New · pedigree only</span>';
}

// Titles and where it comes from (Dog Titles Field Plan §4, §8 phase 4). A new
// dog's titles are chips she can remove or add to, its country an editable box,
// and Imported a tick when the chart suggests it (pre-ticked or not, D8). A dog
// she already has only gets what it lacks: ticked on a
// pedigree-only dog, unticked on one of her own.
const fillBox = (r, kind, label) => `<label class="check-inline" style="font-size:13px;"><input type="checkbox" data-fill="${kind}" data-key="${esc(r.key)}"${r.fill[`${kind}On`] ? ' checked' : ''}> ${label}</label>`;

function titlesCell(r) {
  if (r.action === 'existing') {
    return r.fill?.titles.length ? fillBox(r, 'titles', `Add ${esc(r.fill.titles.map((t) => t.abbr).join(' '))} to its titles`) : '<span class="faint">—</span>';
  }
  const chips = r.titles.map((t, i) => `<span class="title-chip"><strong>${esc(t.abbr)}</strong>${t.organization ? ` <span class="faint">${esc(t.organization)}</span>` : ''}<button type="button" class="title-chip-remove" data-title-remove="${i}" data-key="${esc(r.key)}" aria-label="Remove ${esc(t.abbr)}">×</button></span>`).join('');
  return `<div class="title-chips">${chips}</div>
    <input type="text" class="ped-title-add" data-title-add="${esc(r.key)}" list="ped-title-suggestions" placeholder="+ title" aria-label="Add a title" style="min-width:6em; width:7em; margin-top:4px;">`;
}

// A foreign registry and its country, when the Origin column isn't already saying it.
function foreignRegistry(r) {
  const label = registryLabel(r.registry, r.action === 'existing' ? r.fill?.country : r.country_of_origin);
  return label && label !== r.registry ? `<div class="faint" style="font-size:12px;">${esc(label)}</div>` : '';
}

function originCell(r) {
  if (r.action === 'existing') {
    const f = r.fill;
    const parts = [
      f?.country ? fillBox(r, 'country', `Country of origin: ${esc(f.country)}`) : '',
      f?.imported ? fillBox(r, 'imported', `Imported${f.importCountry ? ` from ${esc(f.importCountry)}` : ''}`) : ''
    ].filter(Boolean);
    return parts.length ? parts.join('<br>') : '<span class="faint">—</span>';
  }
  const from = !r.country_of_origin && r.importCountry ? ` from ${esc(r.importCountry)}` : '';
  return `<input type="text" data-edit="country_of_origin" data-key="${esc(r.key)}" value="${esc(r.country_of_origin)}" placeholder="Country of origin" aria-label="Country of origin" style="width:9em; min-width:8em;">
    ${r.importOffer ? `<label class="check-inline" style="font-size:13px; margin-top:4px;"><input type="checkbox" data-edit-check="imported" data-key="${esc(r.key)}"${r.imported ? ' checked' : ''}> Imported${from}</label>` : ''}`;
}

// A change to one row's field, written to every box it came from, so it re-matches.
function editRow(key, field, value) {
  const row = state.plan.rows.find((r) => r.key === key);
  if (!row) return;
  for (const s of row.sources) {
    const k = `${s.fileId}:${s.path}`;
    state.edits[k] = { ...(state.edits[k] || {}), [field]: value };
  }
  replan();
}

function renderReview() {
  const plan = state.plan;
  els.review.hidden = !plan;
  if (!plan) return;
  const attention = plan.rows.filter(needsAttention);
  const view = state.view || (attention.length ? 'attention' : 'all');
  els.tabs.innerHTML = `
    <button class="btn btn-sm${view === 'attention' ? ' btn-primary' : ''}" data-view="attention">Needs attention (${attention.length})</button>
    <button class="btn btn-sm${view === 'all' ? ' btn-primary' : ''}" data-view="all">All dogs (${plan.rows.length})</button>`;
  const { created, matched } = plan.counts;
  const filling = plan.rows.filter((r) => r.fill && ['titles', 'country', 'imported', 'reg', 'name'].some((k) => r.fill[`${k}On`])).length;
  els.summary.textContent = `${created} new pedigree-only dog${created === 1 ? '' : 's'}, ${matched} matched to dogs you already have${filling ? `, ${filling} of them getting details they were missing` : ''}.`;

  const depth = (r) => Math.min(...r.sources.map((s) => s.path.length));
  const shown = (view === 'attention' ? attention : plan.rows)
    .slice().sort((a, b) => depth(a) - depth(b) || a.name.localeCompare(b.name));
  els.rows.innerHTML = shown.length ? `<div class="ped-table-wrap"><table class="data ped-table">
    <thead><tr><th>Name</th><th>Registration #</th><th>Titles</th><th>Origin</th><th>Color</th><th>Sex</th><th>Sire</th><th>Dam</th><th>Status</th></tr></thead>
    <tbody>${shown.map((r) => `<tr>
      <td><input type="text" data-edit="registered_name" data-key="${esc(r.key)}" value="${esc(r.name)}"${r.name ? '' : ' class="ped-needs"'}>
        ${r.subjectOf.length ? '<div class="muted" style="font-size:12px;">The pedigree’s dog</div>' : ''}
        ${r.fill?.name ? fillBox(r, 'name', 'Move the titles saved in its name to Titles') : ''}
        ${r.issues.map((i) => `<div class="ped-issue">${esc(i)}</div>`).join('')}
        ${r.action === 'new' && !r.breed ? '<div class="ped-issue">Needs a breed — set it on the pedigree above.</div>' : ''}</td>
      <td><input type="text" data-edit="registration_number" data-key="${esc(r.key)}" value="${esc(r.registration_number)}" style="width:9.5em;">
        ${foreignRegistry(r)}
        ${r.fill?.reg ? fillBox(r, 'reg', `Correct the number saved as ${esc(r.fill.reg.was)}`) : ''}
        ${(r.additional_registrations || []).map((a) => `<div class="faint" style="font-size:12px;">also ${esc(a.registration_number)}</div>`).join('')}</td>
      <td>${titlesCell(r)}</td>
      <td>${originCell(r)}</td>
      <td><input type="text" data-edit="color_markings" data-key="${esc(r.key)}" value="${esc(r.color_markings)}" style="width:9em;"></td>
      <td>${badge(SEX, r.sex)}</td>
      <td>${parentCell(r, 'sire')}</td>
      <td>${parentCell(r, 'dam')}</td>
      <td>${statusCell(r)}</td>
    </tr>`).join('')}</tbody></table></div>
    <datalist id="ped-title-suggestions">${titleSuggestions().map((a) => `<option value="${esc(a)}"></option>`).join('')}</datalist>`
    : '<p class="muted">Nothing needs attention.</p>';

  els.commit.disabled = !plan.ready;
  els.commit.textContent = `Import ${plan.rows.length} dog${plan.rows.length === 1 ? '' : 's'}`;
  els.commitNote.textContent = plan.ready ? '' : 'Resolve the items under “Needs attention” first.';
  if (state.files.some((f) => f.status === 'reading')) {
    els.commit.disabled = true;
    els.commitNote.textContent = 'Still reading a file…';
  }
}

els.tabs.addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (b) { state.view = b.dataset.view; renderReview(); }
});

els.rows.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.edit) {
    // An edit applies to every box this dog came from, so it re-matches correctly.
    editRow(t.dataset.key, t.dataset.edit, t.value.trim());
  } else if (t.dataset.editCheck) {
    editRow(t.dataset.key, t.dataset.editCheck, t.checked);
  } else if (t.dataset.titleAdd) {
    const row = state.plan.rows.find((r) => r.key === t.dataset.titleAdd);
    const added = splitTitleInput(t.value).map((abbr) => ({ abbr, organization: '', earned_on: '' }));
    if (row && added.length) editRow(row.key, 'titles', normalizeTitles([...row.titles, ...added]));
  } else if (t.dataset.fill) {
    const k = `fill:${t.dataset.fill}:${t.dataset.key}`;
    state.decisions[k] = t.checked; // kept either way: some start ticked
    replan();
  } else if (t.dataset.decide) {
    if (t.value) state.decisions[t.dataset.decide] = t.value; else delete state.decisions[t.dataset.decide];
    replan();
  } else if (t.dataset.parent) {
    const k = `${t.dataset.parent}:${t.dataset.key}`;
    if (t.value) state.decisions[k] = t.value; else delete state.decisions[k];
    replan();
  }
});

els.rows.addEventListener('click', (e) => {
  const b = e.target.closest('[data-title-remove]');
  if (!b) return;
  const row = state.plan.rows.find((r) => r.key === b.dataset.key);
  if (row) editRow(row.key, 'titles', row.titles.filter((_, i) => i !== Number(b.dataset.titleRemove)));
});
// Enter in a title box adds it (a change event), not a form submit.
els.rows.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.dataset?.titleAdd) { e.preventDefault(); e.target.dispatchEvent(new Event('change', { bubbles: true })); }
});

els.commit.addEventListener('click', async () => {
  if (!state.plan?.ready) return;
  els.commit.disabled = true;
  els.commitNote.textContent = 'Saving…';
  showError('');
  try {
    const storeFiles = readyFiles().filter((f) => f.store).map((f) => ({ fileId: f.id, blob: f.file, filename: f.file.name, kennelId: f.kennelId }));
    const breeders = recordsBreeders() ? readyFiles().map((f) => {
      const { name, pick } = breederChoice(f);
      if (pick.startsWith('contact:')) return { fileId: f.id, contactId: pick.slice(8) };
      return pick === 'new' ? { fileId: f.id, name } : null;
    }).filter(Boolean) : [];
    const res = await commitImport(state.plan, { storeFiles, breeders, links: readyFiles().filter((f) => f.akc).map((f) => ({ fileId: f.id, url: f.akc.url })) });
    const subjects = [...new Map(readyFiles().filter((f) => res.subjects[f.id])
      .map((f) => [res.subjects[f.id], { name: f.parsed.dogs.get('')?.registered_name, id: res.subjects[f.id] }])).values()];
    els.done.innerHTML = `<section class="card">
      <h2 style="margin-top:0;">Imported</h2>
      <p>${res.created} new pedigree-only dog${res.created === 1 ? '' : 's'}${res.updated ? `, ${res.updated} existing dog${res.updated === 1 ? '' : 's'} filled in` : ''}${res.contactsCreated ? `, ${res.contactsCreated} new breeder contact${res.contactsCreated === 1 ? '' : 's'}` : ''}.</p>
      <ul>${subjects.map((s) => `<li><a href="pedigree.html?id=${encodeURIComponent(s.id)}">${esc(s.name)}</a> — view pedigree</li>`).join('')}</ul>
      ${res.fileErrors.length ? `<div class="inline-error">Some PDFs weren’t saved to Documents: ${esc(res.fileErrors.join('; '))}</div>` : ''}
    </section>`;
    // Start fresh: the files (and their PDFs) are dropped from the page.
    state.files = [];
    state.edits = {};
    state.decisions = {};
    state.view = null;
    state.existing = await loadExisting();
    await loadContacts();
    renderSavedLinks(state.existing);
    replan();
    els.done.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    showError(e?.message || String(e));
    els.commit.disabled = false;
    els.commitNote.textContent = '';
  }
});

// --- Picking files and links ------------------------------------------------
els.linkForm.addEventListener('submit', (e) => { e.preventDefault(); addLinks(els.link.value); });
els.input.addEventListener('change', () => { addFiles([...els.input.files]); els.input.value = ''; });
els.drop.addEventListener('dragover', (e) => { e.preventDefault(); els.drop.classList.add('ped-drop-over'); });
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('ped-drop-over'));
els.drop.addEventListener('drop', (e) => {
  e.preventDefault();
  els.drop.classList.remove('ped-drop-over');
  addFiles([...e.dataTransfer.files].filter((f) => f.type === 'application/pdf' || f.type.startsWith('image/') || /\.pdf$/i.test(f.name)));
});

// Every dog already in the app — archived and pedigree-only too — for matching.
// Re-read for each file, so a dog added or edited in another tab since this page
// opened is matched too.
function loadExisting() {
  return dogRepo.getAll({ includeArchived: true, includePedigreeOnly: true })
    .catch((e) => { showError(e?.message || String(e)); return state.existing; });
}
// Her contacts, to find the breeder a chart names among them (re-read like the dogs).
async function loadContacts() {
  if (!recordsBreeders()) return;
  state.contacts = await contactRepo.getAll({ includeArchived: false }).catch(() => state.contacts);
}

loadExisting().then(renderSavedLinks);

// Own kennels, for filing a kept PDF when there's more than one and none is active.
if (editionFlags.documents) ownKennels().then((ks) => { state.kennels = ks; }).catch(() => {});
