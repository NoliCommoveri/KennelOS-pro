// guidedFoster.js — Kels's "Set up a foster litter" task, its data half (the
// screens are assets/guidedFosterUI.js, drawn by the shared step engine
// assets/kelsSteps.js). A foster-in arrangement (guide §25): somebody else's dam,
// her litter raised and sold by the breeder, from one chat:
//   1. The partner: the dam's owner, someone in her contacts or someone new.
//   2. Their kennel (skipped when the contact already has one): one she has, a
//      new outside kennel, or none.
//   3. With several own kennels possible (Pro multiKennel), which of hers sells
//      the pups: one she has, or a new one with its own waitlist, started from
//      another's setup (kennelSetupCopy.js).
//   4. The mom: one of the owner's dogs on file, another outside female, or a new
//      outside dog owned by the partner, in the partner's kennel.
//   5. The dad: on file (any male), or a new outside dog owned by the partner or
//      someone else (picked or new, with their kennel).
//   6. The terms: income split (% + basis), flat fee per pup, or not settled.
//   7. The breeding: bred (dates) or still planned; then, bred, whether the pups
//      are here, else the due date.
//   8. One review she approves before anything is written.
// The save writes the outside kennels and contacts, her new kennel, the dogs, the
// breeding (status bred / planned) and an Expected foster-in litter filed under
// the selling kennel. The pups themselves are recorded by "Record a new litter"
// (the UI hands her there when they're born), which marks the breeding whelped.
//
// Three parts, as in guidedPeople.js: the DRAFT (kept after every step through
// settings.js), pure helpers (steps, checks, review), and saveGuidedFoster(), every
// write through the repos. RESUMABLE: each id goes back on the draft as it's made,
// so a retry never makes anything twice.
import { contactRepo } from './contactRepo.js';
import { kennelRepo } from './kennelRepo.js';
import { dogRepo } from './dogRepo.js';
import { pairingRepo } from './pairingRepo.js';
import { litterRepo } from './litterRepo.js';
import { similarNamed } from './dogSearch.js';
import { findContactMatches } from './contactSearch.js';
import { newKennelNameProblem } from './kelsSetup.js';
import { addDaysToYMD, todayYMD } from './dateUtils.js';
import { FOSTER_SPLIT_BASIS, descriptor } from './vocab.js';

export const DRAFT_VERSION = 1;
export const DUE_DAYS_AFTER_BREEDING = 63;

const blank = (v) => v == null || String(v).trim() === '';
const trimmed = (v) => (blank(v) ? '' : String(v).trim());
const norm = (v) => trimmed(v).toLowerCase();
const check = (draft, key, message) => (draft.warned?.[key] ? null : { key, message });

const newDog = () => ({ dogId: null, isNew: false, call_name: '', registered_name: '', breed: '' });

export function emptyDraft() {
  const now = new Date().toISOString();
  return {
    v: DRAFT_VERSION,
    startedAt: now,
    updatedAt: now,
    step: null,
    label: '',
    history: [],
    warned: {},
    // The dam's owner: a contact on file (contactId) or a new one (name, phone, email).
    partner: { contactId: null, name: '', phone: '', email: '' },
    // Their kennel: has '' (not asked) | 'yes' (kennelId, or a new kennelName) | 'no'.
    partnerKennel: { has: '', kennelId: null, kennelName: '' },
    // Which own kennel sells the pups: kennelId, or isNew with a name and the
    // kennel whose setup it starts from ('' = from scratch).
    sellKennel: { kennelId: null, isNew: false, name: '', copyFrom: '' },
    dam: newDog(),
    // The dad: as the mom, plus his owner when new: 'partner' | 'other' (a contact
    // on file, ownerId, or a new one in `owner`, with their kennel).
    sire: { ...newDog(), ownerIs: 'partner', ownerId: null, owner: { name: '', phone: '', email: '' }, kennelId: null, kennelName: '' },
    // How the owner is paid: model '' = not settled yet | 'income_split' | 'flat_per_pup'.
    terms: { model: '', share: '', basis: '', flat: '', notes: '' },
    // The breeding: answer 'yes' (bredDate, lastBredDate) | 'planned' (plannedDate).
    bred: { answer: '', bredDate: '', lastBredDate: '', plannedDate: '' },
    // Bred: are the pups here? answer 'yes' | 'no' (dueDate, defaulting to bred + 63).
    born: { answer: '', dueDate: '' },
    saved: {},
    done: false
  };
}

export const pendingFosterDraft = (draft) => (draft && draft.v === DRAFT_VERSION && !draft.done ? draft : null);

// --- Names -------------------------------------------------------------------------

// `names`: { contact(id), kennel(id), dog(id) } → a name, from the live records.
export const partnerName = (draft, names = {}) =>
  trimmed(draft.partner.contactId ? names.contact?.(draft.partner.contactId) : draft.partner.name) || 'the owner';

export const dogName = (spec, names = {}, fallback = '') =>
  trimmed(spec.isNew ? spec.call_name : names.dog?.(spec.dogId)) || fallback;

export function draftLabel(draft, names = {}) {
  const dam = dogName(draft.dam, names);
  const who = trimmed(draft.partner.contactId ? names.contact?.(draft.partner.contactId) : draft.partner.name);
  if (dam && who) return `${dam}'s foster litter with ${who}`;
  if (dam) return `${dam}'s foster litter`;
  return who ? `a foster litter with ${who}` : '';
}

export const dueFromBred = (bredDate) => (blank(bredDate) ? '' : addDaysToYMD(bredDate, DUE_DAYS_AFTER_BREEDING));

// --- Steps --------------------------------------------------------------------------

// ctx (worked out by the UI from the live records):
//   partnerKennelId — the picked partner contact's kennel, if they have one (asked
//                     no further)
//   askSellKennel   — she may sell from more than one kennel (Pro multiKennel)
export function stepsFor(draft, ctx = {}) {
  const steps = ['partner'];
  if (!ctx.partnerKennelId) steps.push('partner-kennel');
  if (ctx.askSellKennel) steps.push('sell-kennel');
  steps.push('dam');
  if (draft.dam.isNew) steps.push('dam-new');
  steps.push('sire');
  if (draft.sire.isNew) steps.push('sire-new', 'sire-owner');
  steps.push('terms', 'bred');
  if (draft.bred.answer === 'yes') steps.push('born');
  steps.push('review');
  return steps;
}

// One plain-language problem with the step's answers (a string stays until fixed;
// a check() she can tap past), or null. ctx: { contacts, kennels, dogs, breeds }.
export function stepProblem(step, draft, ctx = {}) {
  const today = todayYMD();
  const contacts = ctx.contacts || [];
  const outside = (ctx.kennels || []).filter((k) => !k.is_own_kennel);
  switch (step) {
    case 'partner': {
      const p = draft.partner;
      if (p.contactId) return null;
      if (blank(p.name)) return 'Pick the owner from your contacts, or type their name.';
      const like = findContactMatches({ name: p.name, phone: p.phone, email: p.email }, contacts)[0];
      if (like) return check(draft, `partner:${norm(p.name)}|${norm(p.email)}|${norm(p.phone)}`, `${like.strength === 'certain' ? `That ${like.reason} is ${like.contact.name}'s` : `Is that ${like.contact.name}`}, already in your contacts? Pick them from the list if so.`);
      return null;
    }
    case 'partner-kennel': {
      const k = draft.partnerKennel;
      if (!k.has) return 'Tap Yes or No.';
      if (k.has !== 'yes' || k.kennelId) return null;
      if (blank(k.kennelName)) return 'Pick their kennel, or type its name.';
      const like = similarNamed(outside, k.kennelName, (x) => x.kennel_name);
      return like ? check(draft, `pkennel:${norm(k.kennelName)}`, `Is that ${like.kennel_name}, already in your kennels? Pick it from the list if so.`) : null;
    }
    case 'sell-kennel': {
      const s = draft.sellKennel;
      if (!s.isNew) return s.kennelId ? null : 'Tap the kennel that sells these puppies.';
      const p = newKennelNameProblem(s.name, ctx.kennels || []);
      if (typeof p === 'string') return p;
      return p ? check(draft, p.key, p.message.replace('tap Add again', 'tap Next again').replace(' If this is a different one, tap Next again.', '')) : null;
    }
    case 'dam':
    case 'sire': {
      const spec = draft[step];
      if (!spec.dogId && !spec.isNew) return `Tap the ${step === 'dam' ? 'mom' : 'dad'}.`;
      if (step === 'sire' && spec.dogId && spec.dogId === draft.dam.dogId) return 'The dad can\'t be the same dog as the mom.';
      return null;
    }
    case 'dam-new':
    case 'sire-new': {
      const spec = draft[step.split('-')[0]];
      if (blank(spec.call_name)) return `Type the ${step === 'dam-new' ? 'mom' : 'dad'}'s name.`;
      if (blank(spec.breed)) return 'Pick the breed, or type a new one.';
      const breeds = (ctx.breeds || []).filter((b) => norm(b) !== norm(spec.breed));
      const likeBreed = similarNamed(breeds, spec.breed, (b) => b);
      const breedCheck = likeBreed && check(draft, `breed:${step}:${norm(spec.breed)}`, `Did you mean ${likeBreed}? That's how your other dogs have it.`);
      if (breedCheck) return breedCheck;
      const sex = step === 'dam-new' ? 'female' : 'male';
      const likeDog = similarNamed((ctx.dogs || []).filter((d) => d.sex === sex && !d.is_archived), spec.call_name, (d) => d.call_name || d.registered_name);
      if (likeDog) return check(draft, `dog:${step}:${norm(spec.call_name)}`, `${likeDog.call_name || likeDog.registered_name} is already in KennelOS. Go Back and pick ${sex === 'female' ? 'her' : 'him'} if it's the same dog.`);
      return null;
    }
    case 'sire-owner': {
      const s = draft.sire;
      if (s.ownerIs === 'partner') return null;
      if (s.ownerIs !== 'other') return 'Tap who owns him.';
      if (!s.ownerId && blank(s.owner.name)) return 'Pick his owner, or type their name.';
      if (!s.ownerId) {
        const like = similarNamed(contacts, s.owner.name, (c) => c.name);
        const ownerCheck = like && check(draft, `sowner:${norm(s.owner.name)}`, `Is that ${like.name}, already in your contacts? Pick them from the list if so.`);
        if (ownerCheck) return ownerCheck;
      }
      if (!s.kennelId && !blank(s.kennelName)) {
        const like = similarNamed(outside, s.kennelName, (x) => x.kennel_name);
        if (like) return check(draft, `skennel:${norm(s.kennelName)}`, `Is that ${like.kennel_name}, already in your kennels? Pick it from the list if so.`);
      }
      return null;
    }
    case 'terms': {
      const t = draft.terms;
      if (t.model === 'income_split') {
        if (blank(t.share)) return 'Type your share of the puppy income, like 60.';
        const n = Number(t.share);
        if (!Number.isFinite(n) || n < 0 || n > 100) return 'Your share is a percent from 0 to 100.';
      }
      if (t.model === 'flat_per_pup') {
        if (blank(t.flat)) return 'Type the amount per puppy, like 300.';
        if (!(Number(t.flat) >= 0)) return 'The amount per puppy is a number, like 300.';
      }
      return null;
    }
    case 'bred': {
      const b = draft.bred;
      if (!b.answer) return 'Tap one of the choices.';
      if (b.answer === 'yes') {
        if (!blank(b.bredDate) && b.bredDate > today) return 'The breeding date can\'t be in the future.';
        if (!blank(b.lastBredDate) && !blank(b.bredDate) && b.lastBredDate < b.bredDate) return 'The last breeding date can\'t be before the first one.';
      }
      return null;
    }
    case 'born': {
      const b = draft.born;
      if (!b.answer) return 'Tap Yes or Not yet.';
      if (b.answer === 'no' && !blank(b.dueDate) && !blank(draft.bred.bredDate) && b.dueDate < draft.bred.bredDate) return 'The due date can\'t be before the breeding date.';
      return null;
    }
    default:
      return null;
  }
}

// --- What gets built -----------------------------------------------------------------

// The litter's foster fields (litterRepo checks them again).
export function fosterFields(draft, partnerId) {
  const t = draft.terms;
  return {
    foster_direction: 'foster_in',
    foster_partner_contact_id: partnerId,
    foster_comp_model: t.model || null,
    foster_our_share_pct: t.model === 'income_split' && !blank(t.share) ? Number(t.share) : null,
    foster_split_basis: t.model === 'income_split' && t.basis ? t.basis : null,
    foster_flat_fee_per_pup: t.model === 'flat_per_pup' && !blank(t.flat) ? Number(t.flat) : null,
    foster_split_notes: trimmed(t.notes) || null
  };
}

// The breeding's and litter's dates: bred → status bred, due bred + 63 (or the
// due date she gave); planned → status planned, due planned + 63. A litter whose
// pups are already here keeps no projected date: "Record a new litter" asks it.
export function datesFor(draft) {
  const b = draft.bred;
  if (b.answer === 'yes') {
    const due = draft.born.answer === 'no' ? (trimmed(draft.born.dueDate) || dueFromBred(b.bredDate)) : dueFromBred(b.bredDate);
    return {
      pairing: { pairing_type: 'actual', status: 'bred', planned_date: trimmed(b.bredDate) || null, last_observed_date: trimmed(b.lastBredDate) || null, expected_due_date: due || null },
      whelp_date: draft.born.answer === 'yes' ? null : (due || null)
    };
  }
  const due = dueFromBred(b.plannedDate);
  return {
    pairing: { pairing_type: 'planned', status: 'planned', planned_date: trimmed(b.plannedDate) || null, expected_due_date: due || null },
    whelp_date: due || null
  };
}

export function termsText(draft, money = (n) => `$${n}`) {
  const t = draft.terms;
  const notes = trimmed(t.notes) ? ` (${trimmed(t.notes)})` : '';
  if (t.model === 'income_split') return `You keep ${Number(t.share)}% of the puppy income${t.basis ? `, ${descriptor(FOSTER_SPLIT_BASIS, t.basis).label.toLowerCase()}` : ''}${notes}.`;
  if (t.model === 'flat_per_pup') return `The owner gets ${money(Number(t.flat))} per puppy${notes}.`;
  return `Not settled yet${notes}.`;
}

// The review, in sections, each with the step its Change goes to.
// names: { contact(id), kennel(id), dog(id) }; money(n).
export function reviewSections(draft, { names = {}, money, askSellKennel = false, partnerKennelId = null } = {}) {
  const who = partnerName(draft, names);
  const pk = draft.partnerKennel;
  const kennelLine = partnerKennelId ? `Their kennel: ${names.kennel?.(partnerKennelId) || 'on file'}.`
    : pk.has === 'yes' ? `Their kennel: ${pk.kennelId ? names.kennel?.(pk.kennelId) : `${trimmed(pk.kennelName)} (a new kennel)`}.` : 'No kennel.';
  const sections = [{
    title: 'The owner', step: 'partner',
    lines: [`${who}${draft.partner.contactId ? ', from your contacts' : ', a new contact'}. They're the foster partner on the litter.`, kennelLine]
  }];
  if (askSellKennel) {
    const s = draft.sellKennel;
    sections.push({
      title: 'Who sells the puppies', step: 'sell-kennel',
      lines: s.isNew
        ? [`A new kennel of yours: ${trimmed(s.name)}, with its own waitlist.`, s.copyFrom ? `Starting from ${names.kennel?.(s.copyFrom) || 'your other kennel'}'s setup.` : 'Set up from scratch.']
        : [`${names.kennel?.(s.kennelId) || 'Your kennel'}: its waitlist and website get the puppies.`]
    });
  }
  const dogLines = (spec, role) => {
    if (!spec.isNew) return [`${names.dog?.(spec.dogId) || 'On file'}, already in KennelOS.`];
    const owner = role === 'dam' || spec.ownerIs === 'partner' ? who
      : trimmed(spec.ownerId ? names.contact?.(spec.ownerId) : spec.owner.name);
    return [`${trimmed(spec.call_name)}${trimmed(spec.registered_name) ? ` (${trimmed(spec.registered_name)})` : ''}, ${trimmed(spec.breed)}: a new outside dog owned by ${owner}.`];
  };
  sections.push({ title: 'The mom', step: draft.dam.isNew ? 'dam-new' : 'dam', lines: dogLines(draft.dam, 'dam') });
  sections.push({ title: 'The dad', step: draft.sire.isNew ? 'sire-new' : 'sire', lines: dogLines(draft.sire, 'sire') });
  sections.push({ title: 'The terms', step: 'terms', lines: [termsText(draft, money)] });
  const { pairing, whelp_date } = datesFor(draft);
  const fmt = (d) => names.date?.(d) || d;
  const breeding = draft.bred.answer === 'yes'
    ? `Bred${pairing.planned_date ? ` ${fmt(pairing.planned_date)}` : ''}${pairing.last_observed_date ? ` and ${fmt(pairing.last_observed_date)}` : ''}.`
    : `Planned${pairing.planned_date ? ` for ${fmt(pairing.planned_date)}` : ''}.`;
  const litter = draft.born.answer === 'yes'
    ? 'The puppies are here: I\'ll record them with you right after this.'
    : `An Expected foster litter${whelp_date ? `, due ${fmt(whelp_date)}` : ''}.`;
  sections.push({ title: 'The breeding and litter', step: 'bred', lines: [breeding, litter] });
  return sections;
}

// --- The save --------------------------------------------------------------------------

// Write everything the review listed, in order. `ownKennelId`: the selling kennel
// when she isn't asked (one own kennel, or Lite-like). `copySetup(targetId,
// sourceId)`: kennelSetupCopy.copyKennelSetup (passed in, so this stays light).
// `onProgress(draft)` runs after every write. → { litterId, kennelId, pairingId,
// newKennel (true when the selling kennel was made here) }.
export async function saveGuidedFoster(draft, { ownKennelId = null, copySetup = null, onProgress = () => {} } = {}) {
  const s = draft.saved || (draft.saved = {});
  const step = async () => { draft.updatedAt = new Date().toISOString(); await onProgress(draft); };

  // 1. The owner's kennel, then the owner.
  const picked = draft.partner.contactId ? await contactRepo.getById(draft.partner.contactId) : null;
  let partnerKennelId = picked?.kennel_id || s.partnerKennelId || null;
  if (!partnerKennelId && draft.partnerKennel.has === 'yes') {
    partnerKennelId = draft.partnerKennel.kennelId
      || (await kennelRepo.findOrCreateOutside(draft.partnerKennel.kennelName)).kennel.id;
    s.partnerKennelId = partnerKennelId;
    await step();
  }
  let partnerId = picked?.id || s.partnerId || null;
  if (!partnerId) {
    const c = await contactRepo.create({
      name: trimmed(draft.partner.name), phone: trimmed(draft.partner.phone), email: trimmed(draft.partner.email),
      contact_type: ['breeder'], kennel_id: partnerKennelId
    });
    partnerId = s.partnerId = c.id;
    await step();
  } else if (!s.partnerLinked) {
    // One on file: their kennel filled in where it was blank, and tagged Breeder.
    if (picked && !picked.kennel_id && partnerKennelId) await contactRepo.update(picked.id, { kennel_id: partnerKennelId });
    await contactRepo.ensureType(partnerId, 'breeder');
    s.partnerLinked = true;
    await step();
  }

  // 2. The kennel that sells the pups.
  let kennelId = s.kennelId || (draft.sellKennel.isNew ? null : draft.sellKennel.kennelId) || ownKennelId;
  if (!kennelId && draft.sellKennel.isNew) {
    const k = await kennelRepo.create({ kennel_name: trimmed(draft.sellKennel.name), is_own_kennel: true });
    kennelId = s.kennelId = k.id;
    s.newKennel = true;
    await step();
  }
  if (!kennelId) throw new Error('Pick the kennel that sells these puppies.');
  if (s.newKennel && draft.sellKennel.copyFrom && !s.setupCopied && copySetup) {
    await copySetup(kennelId, draft.sellKennel.copyFrom);
    s.setupCopied = true;
    await step();
  }

  // 3. The dogs: on file, or new outside dogs.
  const makeDog = async (role) => {
    const spec = draft[role];
    if (!spec.isNew) return spec.dogId;
    const made = s[role] || (s[role] = {});
    if (made.dogId) return made.dogId;
    let ownerId = partnerId;
    let dogKennelId = partnerKennelId;
    if (role === 'sire' && spec.ownerIs === 'other') {
      dogKennelId = spec.kennelId || made.kennelId || null;
      if (!dogKennelId && !blank(spec.kennelName)) {
        dogKennelId = made.kennelId = (await kennelRepo.findOrCreateOutside(spec.kennelName)).kennel.id;
        await step();
      }
      ownerId = spec.ownerId || made.ownerId || null;
      if (ownerId && !spec.kennelId && !spec.kennelName) dogKennelId = (await contactRepo.getById(ownerId))?.kennel_id || dogKennelId;
      if (!ownerId) {
        const c = await contactRepo.create({
          name: trimmed(spec.owner.name), phone: trimmed(spec.owner.phone), email: trimmed(spec.owner.email),
          contact_type: ['breeder'], kennel_id: dogKennelId
        });
        ownerId = made.ownerId = c.id;
        await step();
      }
    }
    const dog = await dogRepo.create({
      call_name: trimmed(spec.call_name), registered_name: trimmed(spec.registered_name), breed: trimmed(spec.breed),
      sex: role === 'dam' ? 'female' : 'male', status: 'active_breeding',
      ownership_type: 'external', owner_contact_id: ownerId, kennel_id: dogKennelId || null
    });
    made.dogId = dog.id;
    await step();
    return dog.id;
  };
  const damId = await makeDog('dam');
  const sireId = await makeDog('sire');

  // 4. The breeding, then the Expected foster litter, both under the selling kennel.
  const { pairing, whelp_date } = datesFor(draft);
  let pairingId = s.pairingId || null;
  if (!pairingId) {
    pairingId = s.pairingId = (await pairingRepo.create({ dam_id: damId, sire_id: sireId, kennel_id: kennelId, ...pairing })).id;
    await step();
  }
  let litterId = s.litterId || null;
  if (!litterId) {
    litterId = s.litterId = (await litterRepo.create({
      dam_id: damId, sire_id: sireId, pairing_id: pairingId, kennel_id: kennelId,
      status: 'expected', whelp_date, ...fosterFields(draft, partnerId)
    })).id;
    await step();
  }
  return { litterId, kennelId, pairingId, newKennel: Boolean(s.newKennel) };
}
