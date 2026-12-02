// guidedFosterUI.js — Kels's "Set up a foster litter" task (Pro: fosterArrangement,
// externalOwnership, contactsSection): the screens, drawn by the shared step engine
// (assets/kelsSteps.js) in the chat on pages/kels.html. The dam's owner and their
// kennel, which of her kennels sells the pups (a new one with its own waitlist,
// started from another's setup), the mom and dad (on file or new outside dogs with
// their owner), the terms, the breeding, and one review she approves. The steps,
// checks, review lines and the save live in data/guidedFoster.js; this module
// draws them and keeps the draft (settings.js guidedFosterDraft).
//
// After the save, with the waitlist: the selling kennel's waitlist (Set up my
// waitlist, run here with `within`), then its application form (Set up my
// application form, the same); then, with the pups already here, Record a new
// litter for this litter (`handoff`), which records them and marks it whelped.
// Pro-only (proPages.js); pages/kels.js imports it on start.
import { contactRepo } from '../data/contactRepo.js';
import { kennelRepo } from '../data/kennelRepo.js';
import { dogRepo } from '../data/dogRepo.js';
import { ownKennels, resolveKennelIdForWrite } from '../data/kennelScope.js';
import { editionFlags } from '../data/editionConfig.js';
import { getMyKennelId, getGuidedFosterDraft, setGuidedFosterDraft, clearGuidedFosterDraft, getGuidedFormDraft } from '../data/settings.js';
import { pendingFormDraft } from '../data/guidedForm.js';
import { isReadOnly } from '../data/demoMode.js';
import { FOSTER_SPLIT_BASIS } from '../data/vocab.js';
import { breedChoices } from '../data/dogSearch.js';
import * as G from '../data/guidedFoster.js';
import { esc, fmtDate, fmtMoney } from './ui.js';
import {
  StepConversation, tile, field, input, options, val, pagesPrefix,
  kennelPicker, wireKennelPicker, readKennelPicker, contactFields, readContactFields,
  breedPicker, wireBreedPicker, readBreedPicker
} from './kelsSteps.js';

// --- The data the screens read ----------------------------------------------------

async function loadData() {
  const [contacts, kennels, own, dogs, breedPool] = await Promise.all([
    contactRepo.getAll({ includeArchived: false }),
    kennelRepo.getAll({ includeArchived: false }),
    ownKennels(),
    dogRepo.getAll({ includeArchived: false }),
    kennelRepo.getBreedVocabulary()
  ]);
  return {
    contacts: contacts.sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    contactsById: new Map(contacts.map((c) => [c.id, c])),
    kennels,
    kennelsById: new Map(kennels.map((k) => [k.id, k])),
    own: own.filter((k) => !k.is_archived),
    outsideKennels: kennels.filter((k) => !k.is_own_kennel),
    dogs,
    dogsById: new Map(dogs.map((d) => [d.id, d])),
    breeds: breedChoices({ dogs, pool: breedPool })
  };
}

const dogLabel = (d) => `${esc(d.call_name || d.registered_name)}${d.registered_name && d.call_name ? ` <span class="faint">${esc(d.registered_name)}</span>` : ''}`;
const isOutside = (d) => ['external', 'leased_in'].includes(d.ownership_type);
const byName = (a, b) => (a.call_name || a.registered_name || '').localeCompare(b.call_name || b.registered_name || '');

function names(data) {
  return {
    contact: (id) => data.contactsById.get(id)?.name,
    kennel: (id) => data.kennelsById.get(id)?.kennel_name,
    dog: (id) => { const d = data.dogsById.get(id); return d ? (d.call_name || d.registered_name) : ''; },
    date: (ymd) => fmtDate(ymd)
  };
}

function stepCtx(draft, data) {
  return {
    partnerKennelId: data.contactsById.get(draft.partner.contactId)?.kennel_id || null,
    askSellKennel: Boolean(editionFlags.multiKennel)
  };
}

// --- Screens ------------------------------------------------------------------------

function screens(draft, data) {
  const n = names(data);
  const who = () => esc(G.partnerName(draft, n));
  const damName = () => esc(G.dogName(draft.dam, n, 'the mom'));

  // "Who's the mom / dad?": the owner's dogs first, then (shown on asking) every
  // dog of that sex; and a new outside dog.
  function pick(role) {
    const spec = draft[role];
    const sex = role === 'dam' ? 'female' : 'male';
    const showKey = role === 'dam' ? 'showAllDams' : 'showAllSires';
    const partnerId = draft.partner.contactId;
    const all = data.dogs.filter((d) => d.sex === sex && !d.pedigree_only && d.id !== (role === 'sire' ? draft.dam.dogId : null));
    const theirs = all.filter((d) => partnerId && d.owner_contact_id === partnerId).sort(byName);
    // The dad may well be hers: her breeding boys show without asking.
    const hers = role === 'sire' ? all.filter((d) => !isOutside(d) && d.status === 'active_breeding').sort(byName) : [];
    const shown = draft[showKey] ? all.sort(byName) : [...theirs, ...hers];
    const list = [...new Map(shown.map((d) => [d.id, d])).values()];
    const word = role === 'dam' ? 'mom' : 'dad';
    return {
      title: `Who's the ${word}?`,
      html: `${role === 'dam' ? `<p class="gl-lead">${who()}'s dog, the one whose litter you're raising.</p>` : ''}
        <div class="gl-tiles">
          ${list.map((d) => tile(role, d.id, dogLabel(d), {
            selected: !spec.isNew && spec.dogId === d.id,
            sub: d.owner_contact_id && d.owner_contact_id === partnerId ? `${G.partnerName(draft, n)}'s` : isOutside(d) ? 'Outside dog' : 'Your dog'
          })).join('')}
          ${tile(role, '__new', '➕ A dog that isn\'t in KennelOS yet', { selected: spec.isNew, sub: `I'll ask ${role === 'dam' ? 'her' : 'his'} name` })}
        </div>
        <button type="button" class="btn gl-more" data-act="toggle">${draft[showKey] ? 'Show fewer' : `Show all ${role === 'dam' ? 'girls' : 'boys'}`}</button>`,
      onTile: (value) => {
        if (value === '__new') {
          spec.isNew = true;
          spec.dogId = null;
          if (role === 'sire' && !spec.breed) spec.breed = draft.dam.isNew ? draft.dam.breed : (data.dogsById.get(draft.dam.dogId)?.breed || '');
        } else {
          spec.isNew = false;
          spec.dogId = value;
        }
        return true;
      },
      onAct: (act) => { if (act === 'toggle') { draft[showKey] = !draft[showKey]; return 'redraw'; } return null; }
    };
  }

  function newDog(role) {
    const spec = draft[role];
    const her = role === 'dam';
    return {
      title: `Tell me about the ${her ? 'mom' : 'dad'}`,
      html: `<p class="gl-lead">Just the basics. ${her ? `She'll be an outside dog owned by ${who()}.` : 'You can add more on his page later.'}</p>
        ${field(`${her ? 'Her' : 'His'} name`, input('gf-nd-name', spec.call_name, { placeholder: her ? 'e.g. Daisy' : 'e.g. Duke' }))}
        ${breedPicker('gf-nd-breed', spec.breed, data.breeds)}
        ${field('Registered name (if you know it)', input('gf-nd-reg', spec.registered_name))}`,
      wire: (root) => { wireBreedPicker(root, 'gf-nd-breed'); root.querySelector('#gf-nd-name')?.focus({ preventScroll: true }); },
      read: (root) => {
        spec.call_name = val(root, 'gf-nd-name');
        spec.breed = readBreedPicker(root, 'gf-nd-breed');
        spec.registered_name = val(root, 'gf-nd-reg');
      }
    };
  }

  return {
    partner: () => {
      const p = draft.partner;
      return {
        title: 'Who owns the mom?',
        html: `<p class="gl-lead">They're your foster partner: you raise and sell the litter for them.</p>
          ${data.contacts.length ? field('Someone already in your contacts', `<select id="gf-p-pick"><option value="">Someone new…</option>${data.contacts.map((c) => `<option value="${esc(c.id)}"${p.contactId === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`) : ''}
          <div id="gf-p-new"${p.contactId ? ' hidden' : ''}>${contactFields('gf-p', p, { nameLabel: 'Owner\'s name' })}</div>`,
        wire: (root) => {
          root.querySelector('#gf-p-pick')?.addEventListener('change', (e) => { root.querySelector('#gf-p-new').hidden = Boolean(e.target.value); });
        },
        read: (root) => {
          const was = p.contactId;
          p.contactId = val(root, 'gf-p-pick') || null;
          Object.assign(p, readContactFields(root, 'gf-p'));
          // Someone else picked: the dogs shown as theirs change.
          if (was !== p.contactId) { draft.partnerKennel = { has: '', kennelId: null, kennelName: '' }; }
        }
      };
    },

    'partner-kennel': () => {
      const k = draft.partnerKennel;
      return {
        title: `Does ${who()} have a kennel?`,
        html: `<p class="gl-lead">Their kennel bred these puppies, so it goes on the puppies as their breeder.</p>
          <div class="gl-tiles gl-tiles-small">
            ${tile('has', 'yes', 'Yes', { selected: k.has === 'yes' })}
            ${tile('has', 'no', 'No, or not sure', { selected: k.has === 'no' })}
          </div>
          ${k.has === 'yes' ? kennelPicker('gf-pk', k, data.outsideKennels) : ''}`,
        onTile: (value) => {
          k.has = value;
          if (value === 'no') { k.kennelId = null; k.kennelName = ''; return true; }
          return 'redraw';
        },
        wire: (root) => wireKennelPicker(root, 'gf-pk'),
        read: (root) => { if (k.has === 'yes') Object.assign(k, readKennelPicker(root, 'gf-pk')); }
      };
    },

    'sell-kennel': () => {
      const s = draft.sellKennel;
      return {
        title: 'Which of your kennels sells these puppies?',
        html: `<p class="gl-lead">Its waitlist and website get the puppies. A kennel of their own gives them a waitlist of their own, apart from yours.</p>
          <div class="gl-tiles">
            ${data.own.map((k) => tile('sell', k.id, esc(k.kennel_name), { selected: !s.isNew && s.kennelId === k.id, sub: 'Its waitlist gets them' })).join('')}
            ${tile('sell', '__new', '➕ A new kennel, with its own waitlist', { selected: s.isNew, sub: 'Started from your setup' })}
          </div>
          ${s.isNew ? `${field('The new kennel\'s name', input('gf-sk-name', s.name, { placeholder: 'e.g. Second Chance Pups' }), 'Families see this name when they apply.')}
            ${data.own.length ? field('Start from the setup of', `<select id="gf-sk-copy">${data.own.map((k) => `<option value="${esc(k.id)}"${s.copyFrom === k.id ? ' selected' : ''}>${esc(k.kennel_name)}</option>`).join('')}<option value=""${s.copyFrom === '' ? ' selected' : ''}>Nothing: set it up from scratch</option></select>`, 'Payment methods, prices, extras, pickup places, waitlist rules, application form and programs.') : ''}` : ''}`,
        onTile: (value) => {
          if (value === '__new') {
            s.isNew = true;
            s.kennelId = null;
            if (!s.copyFrom) s.copyFrom = (data.own.find((k) => k.id === getMyKennelId()) || data.own[0])?.id || '';
            return 'redraw';
          }
          s.isNew = false;
          s.kennelId = value;
          return true;
        },
        wire: (root) => root.querySelector('#gf-sk-name')?.focus({ preventScroll: true }),
        read: (root) => {
          if (!s.isNew) return;
          s.name = val(root, 'gf-sk-name');
          const copy = root.querySelector('#gf-sk-copy');
          if (copy) s.copyFrom = copy.value;
        }
      };
    },

    dam: () => pick('dam'),
    'dam-new': () => newDog('dam'),
    sire: () => pick('sire'),
    'sire-new': () => newDog('sire'),

    'sire-owner': () => {
      const s = draft.sire;
      const name = esc(s.call_name || 'him');
      return {
        title: `Who owns ${name}?`,
        html: `<div class="gl-tiles gl-tiles-small">
            ${tile('owner', 'partner', who(), { selected: s.ownerIs === 'partner', sub: 'The mom\'s owner' })}
            ${tile('owner', 'other', 'Someone else', { selected: s.ownerIs === 'other' })}
          </div>
          ${s.ownerIs === 'other' ? `${data.contacts.length ? field('Someone already in your contacts', `<select id="gf-so-pick"><option value="">Someone new…</option>${data.contacts.map((c) => `<option value="${esc(c.id)}"${s.ownerId === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select>`) : ''}
            <div id="gf-so-new"${s.ownerId ? ' hidden' : ''}>
              ${contactFields('gf-so', s.owner, { nameLabel: 'Owner\'s name' })}
              ${kennelPicker('gf-sok', s, data.outsideKennels, { pickLabel: 'Their kennel (optional)', newLabel: 'None, or a new one…' })}
            </div>` : ''}`,
        onTile: (value) => { s.ownerIs = value; return value === 'partner' ? true : 'redraw'; },
        wire: (root) => {
          root.querySelector('#gf-so-pick')?.addEventListener('change', (e) => { root.querySelector('#gf-so-new').hidden = Boolean(e.target.value); });
          wireKennelPicker(root, 'gf-sok');
        },
        read: (root) => {
          if (s.ownerIs !== 'other') return;
          s.ownerId = val(root, 'gf-so-pick') || null;
          Object.assign(s.owner, readContactFields(root, 'gf-so'));
          if (!s.ownerId && root.querySelector('#gf-sok-name')) Object.assign(s, readKennelPicker(root, 'gf-sok'));
          if (s.ownerId) { s.kennelId = null; s.kennelName = ''; }
        }
      };
    },

    terms: () => {
      const t = draft.terms;
      return {
        title: `How is ${who()} paid for the litter?`,
        html: `<p class="gl-lead">I'll keep it on the litter. When puppies sell, record what you pay them as a Foster compensation expense.</p>
          <div class="gl-tiles gl-tiles-small">
            ${tile('model', 'income_split', 'A share of the puppy income', { selected: t.model === 'income_split' })}
            ${tile('model', 'flat_per_pup', 'A set amount per puppy', { selected: t.model === 'flat_per_pup' })}
            ${tile('model', 'none', 'Not settled yet', { selected: !t.model && Boolean(draft.termsAsked) })}
          </div>
          ${t.model === 'income_split' ? `${field('Your share (%)', input('gf-t-share', t.share, { type: 'number', min: 0, max: 100, step: 1, inputmode: 'decimal' }), 'What you keep. The rest is theirs.')}
            ${field('Worked out on', `<select id="gf-t-basis">${options(FOSTER_SPLIT_BASIS, t.basis, 'Not decided')}</select>`)}` : ''}
          ${t.model === 'flat_per_pup' ? field('Amount per puppy', input('gf-t-flat', t.flat, { type: 'number', min: 0, step: '0.01', inputmode: 'decimal', placeholder: 'e.g. 300' })) : ''}
          <div class="field gl-field"><label>The terms in your words (optional)</label><textarea id="gf-t-notes" rows="2" placeholder="e.g. Owner keeps pick of the litter">${esc(t.notes)}</textarea></div>`,
        onTile: (value) => {
          draft.termsAsked = true;
          t.model = value === 'none' ? '' : value;
          return 'redraw';
        },
        read: (root) => {
          draft.termsAsked = true;
          if (t.model === 'income_split') { t.share = val(root, 'gf-t-share'); t.basis = root.querySelector('#gf-t-basis')?.value || ''; }
          if (t.model === 'flat_per_pup') t.flat = val(root, 'gf-t-flat');
          t.notes = root.querySelector('#gf-t-notes')?.value.trim() || '';
        }
      };
    },

    bred: () => {
      const b = draft.bred;
      return {
        title: `Has ${damName()} been bred yet?`,
        html: `<div class="gl-tiles gl-tiles-small">
            ${tile('bred', 'yes', 'Yes', { selected: b.answer === 'yes' })}
            ${tile('bred', 'planned', 'Not yet, it\'s planned', { selected: b.answer === 'planned' })}
          </div>
          ${b.answer === 'yes' ? `<p class="gl-q">Leave a date blank if you don't know it.</p>
            ${field('First breeding date', input('gf-b-first', b.bredDate, { type: 'date' }))}
            ${field('Last breeding date (if bred more than once)', input('gf-b-last', b.lastBredDate, { type: 'date' }))}` : ''}
          ${b.answer === 'planned' ? field('When it\'s planned (optional)', input('gf-b-plan', b.plannedDate, { type: 'date' })) : ''}`,
        onTile: (value) => { b.answer = value; return 'redraw'; },
        read: (root) => {
          if (b.answer === 'yes') { b.bredDate = val(root, 'gf-b-first'); b.lastBredDate = val(root, 'gf-b-last'); }
          if (b.answer === 'planned') b.plannedDate = val(root, 'gf-b-plan');
        }
      };
    },

    born: () => {
      const b = draft.born;
      if (b.answer === 'no' && !b.dueDate) b.dueDate = G.dueFromBred(draft.bred.bredDate);
      return {
        title: `Are ${damName()}'s puppies here yet?`,
        html: `<div class="gl-tiles gl-tiles-small">
            ${tile('born', 'yes', 'Yes, they\'re here', { selected: b.answer === 'yes', sub: 'We\'ll record them right after this' })}
            ${tile('born', 'no', 'Not yet', { selected: b.answer === 'no' })}
          </div>
          ${b.answer === 'no' ? field('Due date', input('gf-due', b.dueDate, { type: 'date' }), draft.bred.bredDate ? '63 days after the first breeding. Change it if your vet said otherwise.' : '') : ''}`,
        onTile: (value) => { b.answer = value; return value === 'yes' ? true : 'redraw'; },
        read: (root) => { if (b.answer === 'no') b.dueDate = val(root, 'gf-due'); }
      };
    },

    review: () => {
      const ctx = stepCtx(draft, data);
      const sections = G.reviewSections(draft, { names: n, money: fmtMoney, ...ctx });
      return {
        title: 'I think I got it all. Here\'s what I\'ll save:',
        html: `<p class="gl-lead">Look it over. Tap <strong>Change</strong> to fix anything, or <strong>Yes, build it</strong> when it's right.</p>
          ${sections.map((s) => `<section class="gl-review-section">
            <div class="row-between"><h3>${esc(s.title)}</h3><button type="button" class="btn btn-sm" data-goto="${esc(s.step)}">Change</button></div>
            <ul>${s.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></section>`).join('')}`,
        isReview: true
      };
    }
  };
}

// --- Her answers, as she'd have said them -------------------------------------------

function answerFor(stepId, draft, data) {
  const n = names(data);
  const dogAnswer = (spec) => (spec.isNew ? 'A dog that isn\'t in KennelOS yet' : n.dog(spec.dogId));
  switch (stepId) {
    case 'partner': return G.partnerName(draft, n);
    case 'partner-kennel': {
      const k = draft.partnerKennel;
      if (k.has !== 'yes') return 'No, or not sure';
      return k.kennelId ? n.kennel(k.kennelId) : k.kennelName;
    }
    case 'sell-kennel': return draft.sellKennel.isNew ? `A new kennel: ${draft.sellKennel.name}` : n.kennel(draft.sellKennel.kennelId);
    case 'dam': return dogAnswer(draft.dam);
    case 'sire': return dogAnswer(draft.sire);
    case 'dam-new':
    case 'sire-new': {
      const s = draft[stepId.split('-')[0]];
      return [s.call_name, s.breed, s.registered_name].filter(Boolean).join(' · ');
    }
    case 'sire-owner': {
      const s = draft.sire;
      if (s.ownerIs === 'partner') return G.partnerName(draft, n);
      return s.ownerId ? n.contact(s.ownerId) : s.owner.name;
    }
    case 'terms': return G.termsText(draft, fmtMoney).replace(/\.$/, '');
    case 'bred': {
      const b = draft.bred;
      if (b.answer === 'planned') return b.plannedDate ? `Planned for ${fmtDate(b.plannedDate)}` : 'Not yet, it\'s planned';
      return b.bredDate ? `Bred ${fmtDate(b.bredDate)}${b.lastBredDate ? ` and ${fmtDate(b.lastBredDate)}` : ''}` : 'Yes';
    }
    case 'born': return draft.born.answer === 'yes' ? 'Yes, they\'re here' : `Not yet${draft.born.dueDate ? `, due ${fmtDate(draft.born.dueDate)}` : ''}`;
    default: return '';
  }
}

// --- The conversation -----------------------------------------------------------------

// Run "Set up a foster litter" in `chat` (assets/kelsChat.js). `resume`: carry on the
// unfinished draft. `onExit(reason)` hands the chat back to Kels's menu; `onSaved()`
// runs once the records are built; `handoff(taskId, opts)` moves her to another task.
export async function runFosterTask(chat, { resume = false, onExit = () => {}, onSaved = () => {}, handoff = null } = {}) {
  const data = await loadData();
  let draft = resume ? G.pendingFosterDraft(getGuidedFosterDraft()) : null;
  if (draft) {
    // A contact, kennel or dog the draft names that's gone since is asked again.
    const p = draft.partner;
    if (p.contactId && !data.contactsById.has(p.contactId)) p.contactId = null;
    if (draft.partnerKennel.kennelId && !data.kennelsById.has(draft.partnerKennel.kennelId)) draft.partnerKennel.kennelId = null;
    if (draft.sellKennel.kennelId && !data.kennelsById.has(draft.sellKennel.kennelId)) draft.sellKennel.kennelId = null;
    for (const role of ['dam', 'sire']) if (draft[role].dogId && !data.dogsById.has(draft[role].dogId)) draft[role].dogId = null;
    await chat.say(`Welcome back! Here's what we have so far for ${esc(draft.label || 'your foster litter')}:`, { typing: 500 });
    await StepConversation.replay(chat, draft.history);
    await chat.say('Let\'s pick up where we left off.', { typing: 500 });
  } else {
    draft = G.emptyDraft();
    if (!(await chat.intro('Love that you\'re helping out! Let\'s set up this foster litter.'))) { onExit('nevermind'); return; }
  }
  return new FosterConversation(chat, draft, data, { onExit, onSaved, handoff }).start();
}

class FosterConversation extends StepConversation {
  constructor(chat, draft, data, { onExit, onSaved, handoff }) {
    super(chat, draft);
    Object.assign(this, { data, onExit, onSaved, handoff });
  }

  persist() {
    const d = this.draft;
    d.updatedAt = new Date().toISOString();
    d.label = G.draftLabel(d, names(this.data));
    // The Demo keeps no draft (K11-5).
    if (!d.done && !isReadOnly()) setGuidedFosterDraft(d);
  }

  dropDraft() { clearGuidedFosterDraft(); }

  async loadSteps() { return G.stepsFor(this.draft, stepCtx(this.draft, this.data)); }

  screenFor(stepId) { return screens(this.draft, this.data)[stepId](); }

  problem(stepId) {
    return G.stepProblem(stepId, this.draft, {
      contacts: this.data.contacts, kennels: this.data.kennels, dogs: this.data.dogs, breeds: this.data.breeds
    });
  }

  answerText(stepId) { return answerFor(stepId, this.draft, this.data); }

  async save() {
    if (this.busy) return;
    this.busy = true;
    const btn = this.panel.querySelector('[data-k="save"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Building…'; }
    this.showError('');
    try {
      // With one kennel she isn't asked: the one the app is on, else her first.
      const ownKennelId = editionFlags.multiKennel ? null : (await resolveKennelIdForWrite()) || this.data.own[0]?.id || null;
      const copySetup = async (target, source) => (await import('../data/kennelSetupCopy.js')).copyKennelSetup(target, source);
      const result = await G.saveGuidedFoster(this.draft, { ownKennelId, copySetup, onProgress: () => setGuidedFosterDraft(this.draft) });
      this.draft.done = true;
      clearGuidedFosterDraft();
      this.onSaved();
      this.panel.closest('.kels-row').remove();
      this.chat.you('Yes, build it');
      await this.afterSave(result);
    } catch (e) {
      setGuidedFosterDraft(this.draft);
      if (btn) { btn.disabled = false; btn.textContent = 'Try again'; }
      this.showError(`Hmm, that didn't save: ${e.message || String(e)} Your answers are kept, so you can fix it and try again.`);
    } finally {
      this.busy = false;
    }
  }

  async afterSave({ litterId, kennelId, newKennel }) {
    const kennel = await kennelRepo.getById(kennelId);
    const kName = esc(kennel?.kennel_name || 'your kennel');
    await this.chat.say(`Done! ✓ ${esc(G.draftLabel(this.draft, names(await loadData())) || 'The foster litter')} is set up under ${kName}${newKennel ? ', your new kennel' : ''}. Its puppies go on ${kName}'s waitlist and website.`, { typing: 1100 });
    if (editionFlags.waitlist && kennel) await this.waitlist(kennel);
    if (this.draft.born.answer === 'yes' && this.handoff) {
      await this.chat.say('Now let\'s record the puppies: their names, sexes and weights.', { typing: 500 });
      const go = await this.chat.choose([{ label: 'Record the puppies', value: 'go', primary: true }, { label: 'Later', value: '' }]);
      if (go) return this.handoff('record-litter', { litterId });
    }
    return this.finish(litterId);
  }

  // The selling kennel's waitlist, then its application form, each run here and
  // coming back (`within`), so families can apply for these puppies.
  async waitlist(kennel) {
    const name = esc(kennel.kennel_name || 'your kennel');
    await this.chat.say(`Next, ${name}'s waitlist, so families can apply for these puppies. ${kennel.waitlist_config ? 'It starts from the setup you copied; we\'ll check it fits.' : 'A few short screens: the fee, offers and programs.'}`, { typing: 600 });
    const go = await this.chat.choose([{ label: `Set up ${kennel.kennel_name || 'the'} waitlist`, value: 'go', primary: true }, { label: 'Not now', value: '' }]);
    if (!go) return;
    const { runWaitlistSetupTask } = await import('./waitlistSetupUI.js');
    await new Promise((resolve) => { runWaitlistSetupTask(this.chat, { kennelId: kennel.id, onExit: resolve, within: true }); });
    // A form she hasn't finished would be replaced by a new one: that one first.
    if (pendingFormDraft(getGuidedFormDraft())) {
      await this.chat.say('You have an application form you didn\'t finish, so I\'ll leave this one for now. Finish that one from my menu, then set this one up.', { typing: 500 });
      return;
    }
    await this.chat.say(`Now ${name}'s application form: the questions families answer when they apply.`, { typing: 500 });
    const form = await this.chat.choose([{ label: 'Set up the application form', value: 'go', primary: true }, { label: 'Use it as it is', value: '' }]);
    if (!form) return;
    const { runFormTask } = await import('./guidedFormUI.js');
    await new Promise((resolve) => { runFormTask(this.chat, { kennelId: kennel.id, onExit: resolve, within: true }); });
    await this.chat.say('Your foster litter\'s waitlist is ready for families!', { typing: 400 });
  }

  async finish(litterId) {
    await this.chat.say('All set. Anything else I can do for you?');
    const where = await this.chat.choose([
      { label: 'See the litter', value: 'see', primary: true },
      { label: 'Help me with something else', value: 'menu' }
    ]);
    if (where === 'see') location.href = `${pagesPrefix()}litter.html?id=${encodeURIComponent(litterId)}`;
    else this.onExit('done');
  }
}
