// pedigree.js — the reusable ancestor-tree renderer (Build Brief B2). The
// pedigree is entirely DERIVED from Dog.sire_id / Dog.dam_id (Data Model §7),
// so there's no pedigree table and no charting dependency to vendor: an ancestor
// pedigree is a fixed binary structure (each dog has exactly a sire slot and a
// dam slot), which we lay out ourselves with a classic "leaves get rows,
// parents center over their children" pass and draw with absolutely-positioned
// nodes over an SVG connector layer.
//
// DELIBERATELY NOT KENNEL-SCOPED (Multi-Kennel Scope Spec §7). Ancestry crosses
// kennels by definition — a dam bought in from another program, a sire standing
// at your second kennel, an outside stud — so no read in this file consults the
// active scope. Truncating a pedigree at a kennel boundary is the single most
// damaging regression this feature could cause: it would look like a complete
// tree while silently omitting half the lineage.
//
// Dogs with unknown parents render as a visible placeholder node (never a
// truncated branch). Clicking a node re-centers the tree on that dog via the
// caller-supplied onNavigate; a small link opens the dog's full record.
//
// `editable`: every ancestor box gets a ✎ and every Unknown box a "+ Add", to fix
// that spot (its child's sire or dam) in place — a dog on file, a new
// pedigree-only dog, or cleared (data/pedigreeEdit.js). The tree redraws after.
import { dogRepo, dogName } from '../data/dogRepo.js';
import { esc, fmtDate, dogOptgroups, safeHref } from './ui.js';
import { setParent, addNewParent, spotCandidates, sexCorrectable, spotFixable, litterParentMismatch } from '../data/pedigreeEdit.js';
import { litterRepo } from '../data/litterRepo.js';
import { editionFlags } from '../data/editionConfig.js';
import { eventRepo } from '../data/eventRepo.js';
import { titlesOf, displayName } from '../data/dogTitles.js';

const NODE_W = 190;
const NODE_H = 56;
const COL_GAP = 46;
const ROW_H = 74;
const SEX_BORDER = { male: '#3f78b5', female: '#8a52b5', unknown: '#9aa4b0' };

// Build the ancestor tree rooted at rootId, `generations` ancestor levels deep.
// A known dog at depth < generations always gets sire+dam children (placeholders
// when the parent is unknown/missing). Placeholders and dogs at the deepest
// level are leaves.
function buildTree(rootId, byId, generations) {
  let leafSeq = 0;
  // childId/role: the spot this node fills (its child's sire or dam); none for the root.
  function node(dogId, depth, childId = null, role = null) {
    const dog = dogId ? byId.get(dogId) : null;
    const n = { dogId, dog, depth, placeholder: !dog, childId, role };
    if (dog && depth < generations) {
      n.sire = node(dog.sire_id || null, depth + 1, dog.id, 'sire');
      n.dam = node(dog.dam_id || null, depth + 1, dog.id, 'dam');
    }
    return n;
  }
  const root = node(rootId, 0);

  // Vertical layout: each leaf claims the next row; each internal node centers
  // between its two children.
  let maxDepth = 0;
  (function assign(n) {
    maxDepth = Math.max(maxDepth, n.depth);
    if (n.sire && n.dam) {
      assign(n.sire); assign(n.dam);
      n.row = (n.sire.row + n.dam.row) / 2;
    } else {
      n.row = leafSeq++;
    }
  })(root);

  return { root, leafCount: leafSeq, maxDepth };
}

function flatten(root) {
  const out = [];
  (function walk(n) { out.push(n); if (n.sire) walk(n.sire); if (n.dam) walk(n.dam); })(root);
  return out;
}

function fixAttrs(n) { return `data-fix-child="${esc(n.childId)}" data-fix-role="${esc(n.role)}"`; }

// A box's two names, with its titles (Dog Titles Field Plan §8 phase 2): the call
// name, and under it the registered name with titles; a dog with no call name is
// named by its registered name with titles.
function boxNames(d, titleEvents) {
  const titles = titlesOf(d, titleEvents.get(d.id) || []);
  const full = displayName(d, titles);
  if (!d.call_name) return { name: full || dogName(d), reg: '' };
  return { name: d.call_name, reg: d.registered_name || titles.length ? full : '' };
}

// A spot can be fixed only under a dog that can itself be edited (review K9-11): in
// Lite an archived (departed) dog's own sire and dam stay as they are. Its own spot,
// under its child, still can: that's how a dog put there by mistake comes out.
function nodeHtml(n, editable, titleEvents = new Map(), byId = new Map()) {
  const fixable = editable && n.childId && spotFixable(byId.get(n.childId), editionFlags);
  if (n.placeholder) {
    const add = fixable ? `<button type="button" class="btn btn-sm ped-add" ${fixAttrs(n)} title="Add the ${esc(n.role)}">+ Add ${esc(n.role)}</button>` : '';
    return `<div class="ped-node ped-unknown" style="width:${NODE_W}px;height:${NODE_H}px;">
      <span class="faint">Unknown</span>${add}
    </div>`;
  }
  const d = n.dog;
  const dob = d.date_of_birth ? fmtDate(d.date_of_birth) : '';
  const names = boxNames(d, titleEvents);
  const reg = names.reg ? `<div class="ped-reg">${esc(names.reg)}</div>` : '';
  // A departed (archived) ancestor in Lite must stay a static node (cap spec §7):
  // no re-center link, no "arch" badge, no ↗ open-record link — otherwise a
  // curious user could open it, see it's only "archived", and infer an un-archive
  // bypass. The name still renders for lineage; it's just not clickable.
  const hideArchive = d.is_archived && !editionFlags.archivedDogLinks;
  const nameHtml = hideArchive
    ? `<span class="ped-name ped-name-static">${esc(names.name || '(unnamed)')}</span>`
    : `<a href="#" class="ped-name" data-nav="${esc(d.id)}" title="Re-center on this dog">${esc(names.name || '(unnamed)')}</a>`;
  const archBadge = d.is_archived && !hideArchive ? '<span class="badge badge-gray ped-arch">arch</span>' : '';
  const openLink = hideArchive ? '' : `<a class="ped-open" href="dog.html?id=${encodeURIComponent(d.id)}" title="Open record">↗</a>`;
  const fix = fixable
    ? `<button type="button" class="ped-fix" ${fixAttrs(n)} title="Fix this spot" aria-label="Fix ${esc(n.role)} spot: ${esc(dogName(d) || 'this dog')}">✎</button>` : '';
  return `<div class="ped-node" style="width:${NODE_W}px;height:${NODE_H}px;border-left-color:${SEX_BORDER[d.sex] || SEX_BORDER.unknown};">
    <div class="ped-main">
      ${nameHtml}
      ${archBadge}
      ${openLink}
      ${fix}
    </div>
    ${reg}
    ${dob ? `<div class="ped-dob faint">${esc(dob)}</div>` : ''}
  </div>`;
}

// renderPedigree({ mount, rootId, generations=3, onNavigate, editable })
//   onNavigate(dogId) — called when a node name is clicked (re-center). If
//   omitted, name clicks fall back to navigating to the pedigree page.
//   editable — offer the fix-a-spot buttons (see the top of this file).
export async function renderPedigree(opts) {
  const { mount, rootId, generations = 3, onNavigate, editable = false } = opts;
  const [dogs, earned] = await Promise.all([
    dogRepo.getAll({ includeArchived: true, includePedigreeOnly: true }),
    eventRepo.getByType('title_earned')
  ]);
  const byId = new Map(dogs.map((d) => [d.id, d]));
  const rootDog = byId.get(rootId);
  const titleEvents = new Map();
  for (const e of earned) {
    if (e.subject_type !== 'dog') continue;
    if (!titleEvents.has(e.subject_id)) titleEvents.set(e.subject_id, []);
    titleEvents.get(e.subject_id).push(e);
  }

  if (!rootDog) {
    mount.innerHTML = `<div class="empty-state">Dog not found.</div>`;
    return;
  }

  const { root, leafCount, maxDepth } = buildTree(rootId, byId, generations);
  const nodes = flatten(root);

  const width = (maxDepth + 1) * NODE_W + maxDepth * COL_GAP;
  const height = Math.max(leafCount, 1) * ROW_H;

  const cx = (n) => n.depth * (NODE_W + COL_GAP);              // left edge
  const cyCenter = (n) => n.row * ROW_H + ROW_H / 2;           // vertical center

  // Connector paths: from a parent's right edge to each child's left edge (elbow).
  const paths = [];
  for (const n of nodes) {
    for (const child of [n.sire, n.dam]) {
      if (!child) continue;
      const x1 = cx(n) + NODE_W, y1 = cyCenter(n);
      const x2 = cx(child), y2 = cyCenter(child);
      const midX = x1 + COL_GAP / 2;
      paths.push(`M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`);
    }
  }

  const nodesHtml = nodes.map((n) => {
    const top = cyCenter(n) - NODE_H / 2;
    return `<div class="ped-pos" style="left:${cx(n)}px;top:${top}px;">${nodeHtml(n, editable, titleEvents, byId)}</div>`;
  }).join('');

  // Build offspring section
  const offspring = dogs.filter((d) => d.sire_id === rootId || d.dam_id === rootId);
  const offspringByLitter = new Map();
  for (const pup of offspring) {
    const litterId = pup.litter_id || 'no-litter';
    if (!offspringByLitter.has(litterId)) offspringByLitter.set(litterId, []);
    offspringByLitter.get(litterId).push(pup);
  }

  // Sort each litter: males first, then females, then unknown
  for (const pups of offspringByLitter.values()) {
    pups.sort((a, b) => {
      const sexOrder = { male: 0, female: 1, unknown: 2 };
      return (sexOrder[a.sex] ?? 2) - (sexOrder[b.sex] ?? 2);
    });
  }

  // Sort litters: by oldest pup date_of_birth, litters with no dates last
  const sortedLitters = Array.from(offspringByLitter.entries()).sort((a, b) => {
    const [, pupsA] = a;
    const [, pupsB] = b;
    const oldestA = pupsA.reduce((oldest, pup) => {
      if (!pup.date_of_birth) return oldest;
      if (!oldest) return pup.date_of_birth;
      return pup.date_of_birth < oldest ? pup.date_of_birth : oldest;
    }, null);
    const oldestB = pupsB.reduce((oldest, pup) => {
      if (!pup.date_of_birth) return oldest;
      if (!oldest) return pup.date_of_birth;
      return pup.date_of_birth < oldest ? pup.date_of_birth : oldest;
    }, null);

    if (oldestA === null && oldestB === null) return 0;
    if (oldestA === null) return 1;
    if (oldestB === null) return -1;
    return oldestA.localeCompare(oldestB);
  });

  let offspringHtml = '';
  if (offspring.length > 0) {
    offspringHtml = '<div id="offspring" style="scroll-margin-top: 16px; margin-top: 24px; border-top: 1px solid var(--border); padding-top: 16px;"><h3 style="margin: 0 0 12px 0;">Offspring</h3>';
    for (const [litterId, pups] of sortedLitters) {
      offspringHtml += '<div style="margin-bottom: 12px;">';
      for (const pup of pups) {
        const otherParentId = pup.sire_id === rootId ? pup.dam_id : pup.sire_id;
        const otherParent = otherParentId ? byId.get(otherParentId) : null;
        const role = pup.sire_id === rootId ? 'Dam' : 'Sire';
        const otherParentName = otherParent ? esc(dogName(otherParent) || '(unnamed)') : '[Unknown parent]';
        const dob = pup.date_of_birth ? fmtDate(pup.date_of_birth) : '';
        const genderIndicator = pup.sex === 'male' ? 'M' : pup.sex === 'female' ? 'F' : '?';
        // A departed (archived) offspring in Lite is plain text — re-centering the
        // tree on it would expose the departed record the same way an open link
        // would (cap spec §7).
        const pupName = `${esc(dogName(pup) || '(unnamed)')} ${genderIndicator}`;
        const pupHtml = pup.is_archived && !editionFlags.archivedDogLinks
          ? `<span style="font-weight: 500;">${pupName}</span>`
          : `<a href="#" class="ped-pup-nav" data-pup-id="${esc(pup.id)}" style="font-weight: 500; color: var(--link-color); text-decoration: none; cursor: pointer;">${pupName}</a>`;
        offspringHtml += `<div style="display: flex; align-items: center; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--border-subtle);">
          <span style="font-size: 14px; color: var(--text-muted);">× ${otherParentName} (${role})</span>
          ${pupHtml}
          ${dob ? `<span style="font-size: 14px; color: var(--text-muted); margin-left: auto;">${esc(dob)}</span>` : ''}
        </div>`;
      }
      offspringHtml += '</div>';
    }
    offspringHtml += '</div>';
  }

  mount.innerHTML = `
    <div class="ped-scroll">
      <div class="ped-canvas" style="width:${width}px;height:${height}px;">
        <svg class="ped-lines" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
          ${paths.map((d) => `<path d="${d}" fill="none" stroke="var(--border-strong)" stroke-width="1.5"/>`).join('')}
        </svg>
        ${nodesHtml}
      </div>
    </div>
    ${offspringHtml}`;

  mount.querySelectorAll('[data-nav]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const id = a.dataset.nav;
      if (onNavigate) onNavigate(id);
      else location.href = `pedigree.html?id=${encodeURIComponent(id)}`;
    });
  });

  mount.querySelectorAll('[data-fix-child]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.preventDefault();
      const changed = await fixSpotDialog({ dogs, childId: b.dataset.fixChild, role: b.dataset.fixRole });
      if (changed) await renderPedigree(opts);
    });
  });

  mount.querySelectorAll('[data-pup-id]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const id = a.dataset.pupId;
      if (onNavigate) onNavigate(id);
      else location.href = `pedigree.html?id=${encodeURIComponent(id)}`;
    });
  });
}

// --- Fixing one spot -------------------------------------------------------------
// A question with a few answers, one button each. Resolves the chosen value, or
// null on Cancel or the backdrop (nothing is written then).
function choose({ title, message, choices }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h2 style="margin-top:0;">${esc(title)}</h2>
      <p class="muted">${esc(message)}</p>
      <div class="form-actions" style="flex-wrap:wrap;">
        ${choices.map((c, i) => `<button class="btn${i === 0 ? ' btn-primary' : ''}" data-choice="${i}">${esc(c.label)}</button>`).join('')}
        <button class="btn" data-choice="cancel">Cancel</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const done = (v) => { overlay.remove(); resolve(v); };
    overlay.querySelectorAll('[data-choice]').forEach((b) => b.addEventListener('click', () => {
      done(b.dataset.choice === 'cancel' ? null : choices[Number(b.dataset.choice)].value);
    }));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
  });
}

// A pup's new sire or dam that isn't its litter's (review K9-8): the whole litter, or
// just this pup (a split litter)? → 'all' | 'this' | null (cancelled). 'this' with no
// question when nothing disagrees.
async function askLitterChange(child, role, parentName, parentId) {
  const litter = child.litter_id ? await litterRepo.getById(child.litter_id) : null;
  if (!litterParentMismatch(child, litter, role, parentId)) return 'this';
  const field = role === 'sire' ? 'sire_id' : 'dam_id';
  const was = litter[field] ? await dogRepo.getById(litter[field]) : null;
  const pup = dogName(child) || 'this pup';
  return choose({
    title: `Change the litter's ${role} too?`,
    message: `${pup}'s litter has ${dogName(was) || 'another dog'} as its ${role}. Is ${parentName || 'the new dog'} the ${role} of the whole litter, or just ${pup}'s (a split litter)?`,
    choices: [
      { value: 'all', label: `The whole litter (every pup on ${dogName(was) || 'the old one'})` },
      { value: 'this', label: `Just ${pup}` }
    ]
  });
}

// The child's sire or dam: a dog on file, a new one typed in, or cleared.
// Resolves true when something changed.
function fixSpotDialog({ dogs, childId, role }) {
  const child = dogs.find((d) => d.id === childId);
  if (!child) return Promise.resolve(false);
  const field = role === 'sire' ? 'sire_id' : 'dam_id';
  const currentId = child[field] || null;
  const current = currentId ? dogs.find((d) => d.id === currentId) : null;
  const word = role === 'sire' ? 'Sire' : 'Dam';
  const label = (d) => `${dogName(d) || '(unnamed)'}${d.registration_number ? ` · ${d.registration_number}` : ''}`;
  const option = (d) => `<option value="${esc(d.id)}"${d.id === currentId ? ' selected' : ''}>${esc(label(d))}${d.id === currentId ? ' (here now)' : ''}</option>`;
  // A pedigree-only dog recorded as the other sex can still go here (its sex is
  // corrected with it, for a dog the importer misplaced) — listed last, on its own.
  const cands = spotCandidates(dogs, childId, role, currentId);
  const wrongSex = cands.filter((d) => sexCorrectable(d, role))
    .sort((a, b) => dogName(a).localeCompare(dogName(b), undefined, { sensitivity: 'base', numeric: true }));
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h2 style="margin-top:0;">${esc(word)} of ${esc(dogName(child) || 'this dog')}</h2>
      <p class="muted">Here now: ${current ? `<strong>${esc(dogName(current))}</strong>${current.is_archived && !editionFlags.archivedDogLinks ? '' : ` <a href="dog.html?id=${encodeURIComponent(current.id)}">Edit ${esc(dogName(current))}’s details ↗</a>`}` : 'nobody recorded'}</p>
      <div class="field"><label for="pf-pick">Put here</label>
        <select id="pf-pick">
          <option value="new"${current ? '' : ' selected'}>A dog not in KennelOS — type it in…</option>
          ${dogOptgroups(cands.filter((d) => !sexCorrectable(d, role)), option, (d) => dogName(d))}
          ${wrongSex.length ? `<optgroup label="Recorded as ${role === 'sire' ? 'female' : 'male'}: made ${role === 'sire' ? 'male' : 'female'} if put here">${wrongSex.map(option).join('')}</optgroup>` : ''}
        </select></div>
      <div id="pf-new"${current ? ' hidden' : ''}>
        <div class="field"><label for="pf-name">Registered name <span class="req">*</span></label>
          <input id="pf-name" type="text" placeholder="As it reads on the pedigree"></div>
        <div class="field"><label for="pf-reg">Registration number</label>
          <input id="pf-reg" type="text" placeholder="Optional, e.g. NP806704/02"></div>
        <p class="field-hint">Added as a pedigree-only dog. If that registration number is already on a dog in KennelOS, that dog is used instead; if the name is, you're asked first.</p>
      </div>
      <div id="pf-err"></div>
      <div class="form-actions">
        <button class="btn btn-primary" id="pf-save">Save</button>
        ${current ? '<button class="btn" id="pf-clear" title="Leave this spot empty; the dog stays in KennelOS">Clear this spot</button>' : ''}
        <button class="btn" id="pf-cancel">Cancel</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const $ = (sel) => overlay.querySelector(sel);
    const done = (changed) => { overlay.remove(); resolve(changed); };
    const fail = (e) => { $('#pf-err').innerHTML = `<div class="inline-error">${esc(e?.message || String(e))}</div>`; };
    $('#pf-pick').addEventListener('change', () => { $('#pf-new').hidden = $('#pf-pick').value !== 'new'; });
    $('#pf-save').addEventListener('click', async () => {
      const pick = $('#pf-pick').value;
      try {
        if (pick === 'new') {
          const typed = { registered_name: $('#pf-name').value, registration_number: $('#pf-reg').value };
          let r = await addNewParent(childId, role, typed);
          let scope = null;
          if (r.matches) {
            // A name already on a pedigree-only dog (review K9-9): that one, or a new dog?
            const label = (d) => `${dogName(d)}${d.registration_number ? ` · ${d.registration_number}` : ''}`;
            const matchId = await choose({
              title: `Use ${dogName(r.matches[0])} already on file?`,
              message: `${r.matches.length > 1 ? 'Dogs with this name are' : 'A dog with this name is'} already on file. Using it keeps one record wherever that dog appears, so a shared ancestor shows as shared.`,
              choices: [...r.matches.slice(0, 3).map((d) => ({ value: d.id, label: `Use ${label(d)}` })), { value: 'new', label: 'No, a different dog' }]
            });
            if (matchId == null) return;
            const picked = matchId === 'new' ? null : r.matches.find((d) => d.id === matchId);
            if (picked) {
              scope = await askLitterChange(child, role, dogName(picked), picked.id);
              if (!scope) return;
            }
            r = await addNewParent(childId, role, { ...typed, matchId: picked ? picked.id : null, litter: scope || 'this' });
          }
          // Written to this pup; the litter follows only when she says so (review K9-8).
          if (!scope && r.dog && await askLitterChange(child, role, dogName(r.dog), r.dog.id) === 'all') {
            await setParent(childId, role, r.dog.id, { litter: 'all' });
          }
        } else if (pick !== currentId) {
          const scope = await askLitterChange(child, role, dogName(dogs.find((d) => d.id === pick)), pick);
          if (!scope) return;
          await setParent(childId, role, pick, { litter: scope });
        } else { done(false); return; }
        done(true);
      } catch (e) { fail(e); }
    });
    $('#pf-clear')?.addEventListener('click', async () => {
      try { await setParent(childId, role, null); done(true); } catch (e) { fail(e); }
    });
    $('#pf-cancel').addEventListener('click', () => done(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
    if (!current) $('#pf-name').focus();
  });
}

// The button that opens the AKC page a dog's pedigree was imported from (its newest
// link), or '' without one. On the dog page's Pedigree card and the Pedigree page.
export function akcPedigreeButton(dog) {
  const url = dog?.pedigree_links?.[0]?.url;
  return url ? `<a class="btn btn-sm" href="${esc(safeHref(url))}" target="_blank" rel="noopener noreferrer">See the AKC pedigree ↗</a>` : '';
}
