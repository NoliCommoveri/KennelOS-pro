// waitlistForm.js — her own application form (Waitlist Spec §15.1; End-State guide
// §29). PURE: no Dexie, no DOM, so it's unit-tested in tests/waitlistForm.test.js.
//
// The form is an ordered list of questions stored on the kennel as
// `waitlist_config.form_questions` (one form per kennel, riding the backup like the
// rest of the config). A kennel with no stored form uses DEFAULT_FORM_QUESTIONS.
//
// Two kinds of question:
//  - LOCKED questions carry a `key` because something depends on them: name and
//    email (contact matching, approval), the four preferences (eligibility, §6.2),
//    how soon they could buy (`ready_timing`, the readiness hold, §15.8), and the
//    public-list notice (§15.3). She can reword them but can't delete them
//    or change their type. Programs are never on the form: only she assigns them.
//  - Everything else is hers: add, delete, reorder, retype. The W1 defaults
//    (phone, city/state, household…) are ordinary questions whose ids happen to be
//    the old application keys, so W1 entries and contact creation keep working.
//
// A question of hers may show only when an earlier question is answered a certain
// way (`show_if`, below): her "Looking for" question, or a choice / yes-no question
// of her own. A family that isn't asked it never has to answer it.
//
// Answers live in `entry.application`, keyed by question id. Each entry also keeps
// `application_questions`, a copy of the wording it was answered under, so editing
// or deleting a question later never scrambles an old application.

// Her wording, kept as given (decided 2026-10-06). Default text for the locked
// notice; she can edit it but not remove it.
import { cleanProgramLink } from './programSuggest.js';
import { PLACEMENT_PURPOSE, cleanPurposes } from './vocab.js';

export const PUBLIC_LIST_NOTICE = 'Please note that to ensures transparency and give our applicants peace of mind that their position in line is being honored, our waitlist is publicly available for viewing by prospective and waiting families. Your contact information will never be displayed, but some data like first name and gender preference will appear on the public list once you are added.';

// Types only locked questions use. `preference` answers live on the entry's pref_*
// fields, not in `application`; `notice` has no answer at all.
export const LOCKED_ONLY_TYPES = ['email', 'preference', 'notice'];
export const CHOICE_TYPES = ['single_choice', 'checkboxes'];

// The pref_* entry field behind each preference question.
export const PREFERENCE_FIELDS = {
  pref_sex: 'pref_sex',
  pref_breed: 'pref_breed',
  pref_purposes: 'pref_purposes',
  pref_colors: 'pref_colors',
  ready_timing: 'ready_timing'
};

// Default wording for the locked readiness question (her wording,
// 2026-10-07). She
// can reword it; its answers are fixed (vocab WAITLIST_READY_TIMING) because they
// decide the readiness hold.
export const READY_TIMING_LABEL = 'What is the soonest you are able to commit to the purchase of a puppy, should one become available?';

// Her wording (2026-10-07), shown just above the preference questions that
// decide which pups a family is offered at all (MATCHING_PREF_KEYS), so applicants
// know a narrow answer narrows their offers.
export const MATCHING_NOTICE = 'The following questions are designed to match you with your perfect pup. Please note that only puppies matching your answers below will be offered. When in doubt, select the wider option.';

// The preference questions that filter offers (waitlistRules.pupMatchesPrefs): sex,
// breed and purposes always; colors only when she has color matching on. Readiness
// is a hold, not a match, so it isn't one of them.
export function matchingPrefKeys(config) {
  return ['pref_sex', 'pref_breed', 'pref_purposes', ...(config && config.color_matching ? ['pref_colors'] : [])];
}

const q = (o) => Object.freeze({ required: false, help: '', options: [], ...o });

export const DEFAULT_FORM_QUESTIONS = Object.freeze([
  q({ id: 'name', key: 'name', label: 'Name', type: 'short_text', required: true }),
  q({ id: 'email', key: 'email', label: 'Email', type: 'email', required: true }),
  q({ id: 'phone', label: 'Phone', type: 'short_text' }),
  q({ id: 'location', label: 'City / state', type: 'short_text' }),
  q({ id: 'pref_sex', key: 'pref_sex', label: 'Do you prefer a male or a female?', type: 'preference' }),
  q({ id: 'pref_breed', key: 'pref_breed', label: 'Which breed?', type: 'preference' }),
  q({ id: 'pref_purposes', key: 'pref_purposes', label: 'What are you looking for in a puppy? Choose all that apply.', type: 'preference' }),
  q({ id: 'pref_colors', key: 'pref_colors', label: 'Any color preferences?', type: 'preference' }),
  q({ id: 'ready_timing', key: 'ready_timing', label: READY_TIMING_LABEL, type: 'preference', required: true }),
  q({ id: 'household', label: 'Tell us about your household', type: 'long_text' }),
  q({ id: 'other_pets', label: 'Other pets', type: 'long_text' }),
  q({ id: 'experience', label: 'Experience with the breed', type: 'long_text' }),
  q({ id: 'heard_from', label: 'How did you hear about us?', type: 'short_text' }),
  q({ id: 'about', label: 'Tell us about your family', type: 'long_text' }),
  q({ id: 'public_notice', key: 'public_notice', label: 'About our public waitlist', type: 'notice', help: PUBLIC_LIST_NOTICE })
]);

// What a locked question's answer is, in her terms (the form page and Kels's
// "Set up my application form").
export const LOCKED_TYPE_LABEL = {
  name: 'Short answer · the family\'s name',
  email: 'Email address · used to spot returning families',
  pref_sex: 'Either / Male / Female · decides which pups they\'re offered',
  pref_breed: 'Breed · decides which pups they\'re offered',
  pref_purposes: 'Pet / Performance / Show / Breeding / Co-own, choose all · mapped to registration (Limited, Full, Co-own), decides which pups they\'re offered',
  pref_colors: 'Colors · notes, or matching if you turn color matching on',
  ready_timing: 'ASAP / 1 month / 3 months / 6+ months · anything but ASAP is on hold that long',
  public_notice: 'Shown to every applicant · no answer',
  location: 'Short answer, required · where they live, for your transport distance rule',
  policies_read: 'One box, required online · shown only while you have waitlist policies; "policies" links to them'
};

// City / state while her "families must live at least N miles away" rule is on
// (Family Requests plan §4.1, D17c): locked and required, so every new application
// says where they live. Off, it's an ordinary question again.
export const LOCATION_LOCK = Object.freeze({ id: 'location', key: 'location', label: 'City / state', type: 'short_text', required: true, help: '', options: [] });
export const locationRuleOn = (config) => Number(config?.transport_min_home_miles) > 0;

// "I've read the policies" (Waitlist Policies plan §3.1): locked, last, and on the
// form only while she has at least one waitlist policy, so a kennel without any
// never shows it or requires it. `link`: the renderers that know it make the word
// "policies" in the label a link to the page's Our policies section.
export const POLICIES_READ_LOCK = Object.freeze({
  id: 'policies_read', key: 'policies_read', label: 'Please read our waitlist policies.', type: 'checkboxes', required: true,
  help: '', options: Object.freeze(["I've read and agree to the policies"]), link: 'policies'
});

const LOCKED_DEFAULTS = DEFAULT_FORM_QUESTIONS.filter((x) => x.key);

// A form saved before the placement question became the purposes question
// (pet/show/breeding single choice → a multi-select mapped to registration) still
// holds the old key; it reads as the new one. Its old default wording is dropped
// for the new default, since it no longer fits a choose-all answer.
const LEGACY_KEYS = { pref_placement: { key: 'pref_purposes', oldLabel: 'Pet, show, or breeding?' } };
function upgradeLegacy(raw) {
  const legacy = raw && LEGACY_KEYS[raw.key];
  if (!legacy) return raw;
  return { ...raw, key: legacy.key, id: legacy.key, label: clean(raw.label) === legacy.oldLabel ? '' : raw.label };
}

export const isLocked = (question) => Boolean(question && question.key);
export const isChoice = (question) => CHOICE_TYPES.includes(question.type);
// Questions whose answer is stored in entry.application (not a preference, not the notice).
export const isAnswerQuestion = (question) => question.type !== 'preference' && question.type !== 'notice';

const clean = (v) => String(v ?? '').trim();

// The effective form for a kennel's config: her stored list (or the defaults),
// with every locked question guaranteed present exactly once and its type,
// required flag and key restored from the defaults. A locked question that has gone
// missing is put back where the defaults have it relative to its neighbours (or at
// the end). Ids are made unique; choice questions get an options array.
export function formQuestions(config) {
  const stored = config && Array.isArray(config.form_questions) && config.form_questions.length
    ? config.form_questions : DEFAULT_FORM_QUESTIONS;
  const out = [];
  const seenIds = new Set();
  const seenKeys = new Set();
  let policiesWording = null;
  for (const stale of stored) {
    if (!stale || typeof stale !== 'object') continue;
    let raw = upgradeLegacy(stale);
    // Her wording for "I've read the policies" is kept; the question itself is put
    // back below, last, only while she has a policy.
    if (raw.key === 'policies_read' || raw.id === 'policies_read') {
      if (raw.key === 'policies_read') policiesWording = { label: clean(raw.label), help: raw.help != null ? String(raw.help) : '' };
      continue;
    }
    // A City / state saved while the distance rule locked it reads as hers again;
    // the rule (below) locks it afresh while it's on.
    // Its "required" came from the rule, so it goes back to optional with the lock.
    if (raw.key === 'location') { const { key: _k, ...rest } = raw; raw = { ...rest, required: false }; }
    const locked = raw.key ? LOCKED_DEFAULTS.find((d) => d.key === raw.key) : null;
    if (raw.key && (!locked || seenKeys.has(raw.key))) continue; // unknown or duplicate lock
    const id = locked ? locked.id : clean(raw.id);
    if (!id || seenIds.has(id)) continue;
    const item = locked
      ? { ...locked, label: clean(raw.label) || locked.label, help: raw.help != null ? String(raw.help) : locked.help }
      : {
          id,
          label: clean(raw.label),
          type: LOCKED_ONLY_TYPES.includes(raw.type) || !raw.type ? 'short_text' : raw.type,
          required: Boolean(raw.required),
          help: String(raw.help ?? ''),
          options: []
        };
    if (locked && locked.type === 'notice' && !clean(item.help)) item.help = PUBLIC_LIST_NOTICE;
    if (!locked && isChoice(item)) item.options = (Array.isArray(raw.options) ? raw.options : []).map(clean).filter(Boolean);
    if (raw.source_header) item.source_header = clean(raw.source_header);
    // Checked against the finished order below, once every locked question is in.
    if (!locked && raw.show_if) item.show_if = raw.show_if;
    // Her link from this question to one of her programs (programSuggest.js).
    if (!locked && raw.program_link) {
      const link = cleanProgramLink(item, raw.program_link);
      if (link) item.program_link = link;
    }
    seenIds.add(id);
    if (locked) seenKeys.add(locked.key);
    out.push(item);
  }
  for (const d of LOCKED_DEFAULTS) {
    if (seenKeys.has(d.key)) continue;
    const at = DEFAULT_FORM_QUESTIONS.indexOf(d);
    const before = DEFAULT_FORM_QUESTIONS.slice(0, at).reverse().find((x) => out.some((o) => o.id === x.id));
    const idx = before ? out.findIndex((o) => o.id === before.id) + 1 : 0;
    out.splice(idx, 0, { ...d });
    seenIds.add(d.id);
  }
  if (locationRuleOn(config)) {
    const at = out.findIndex((q) => q.id === 'location');
    if (at >= 0) out[at] = { ...LOCATION_LOCK, label: out[at].label || LOCATION_LOCK.label, help: out[at].help || '' };
    else out.splice(Math.max(0, out.findIndex((q) => q.key === 'email') + 1), 0, { ...LOCATION_LOCK });
  }
  out.forEach((item, i) => {
    if (!item.show_if) return;
    const cond = cleanShowIf(item, item.show_if, out.slice(0, i));
    if (cond) item.show_if = cond; else delete item.show_if;
  });
  if (hasPolicies(config)) {
    out.push({ ...POLICIES_READ_LOCK, options: [...POLICIES_READ_LOCK.options], label: policiesWording?.label || POLICIES_READ_LOCK.label, help: policiesWording?.help ?? '' });
  }
  return out;
}

// Problems that block saving the form: blank wording, a choice question with no
// options, a "Show only if" whose question is gone, below it, or has none of its
// answers ticked. Returns an array of messages ([] = fine).
export function validateQuestions(questions) {
  const problems = [];
  questions.forEach((x, i) => {
    const n = `Question ${i + 1}`;
    if (!clean(x.label)) problems.push(`${n} needs some wording.`);
    if (isChoice(x) && !(x.options || []).filter((o) => clean(o)).length) problems.push(`${n} ("${clean(x.label) || 'untitled'}") needs at least one option.`);
    if (x.show_if && !cleanShowIf(x, x.show_if, questions.slice(0, i))) {
      problems.push(`${n} ("${clean(x.label) || 'untitled'}") shows only for some answers: pick a question above it and tick at least one answer, or set it to Always.`);
    }
  });
  return problems;
}

// --- Questions shown only for some answers (show_if) -------------------------------
//
// One of her own questions may carry
//   show_if: { question: <id of an earlier question>, any_of: [answer…] }
// and is asked only when that question's answer is one of `any_of`. The earlier
// question is her "Looking for" question (answers are PLACEMENT_PURPOSE values,
// 'breeding'…) or a yes/no ('Yes' / 'No') or choice question of hers (its option
// text). A question whose earlier question isn't asked isn't asked either.

export const SHOW_IF_TRIGGER_TYPES = Object.freeze(['yes_no', 'single_choice', 'checkboxes']);

// Can `question` decide whether a later one is asked?
export const canTrigger = (question) => Boolean(question)
  && (question.key === 'pref_purposes' || (!question.key && SHOW_IF_TRIGGER_TYPES.includes(question.type)));

// The answers a trigger question can be ticked on: [{ value, label }].
export function showIfChoices(question) {
  if (!question) return [];
  if (question.key === 'pref_purposes') return PLACEMENT_PURPOSE.map((p) => ({ value: p.value, label: p.label }));
  if (question.type === 'yes_no') return [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }];
  return (question.options || []).map(clean).filter(Boolean).map((o) => ({ value: o, label: o }));
}

// A question's condition, cleaned against the questions before it: null unless it's
// one of hers, names one of those that can trigger, and ticks at least one of its
// answers.
export function cleanShowIf(question, raw, earlier = []) {
  if (!question || question.key || !raw || typeof raw !== 'object') return null;
  const trigger = earlier.find((x) => x && x.id === clean(raw.question));
  if (!canTrigger(trigger)) return null;
  const choices = showIfChoices(trigger).map((c) => c.value);
  const anyOf = [...new Set((Array.isArray(raw.any_of) ? raw.any_of : []).map(clean).filter((v) => choices.includes(v)))];
  return anyOf.length ? { question: trigger.id, any_of: anyOf } : null;
}

// What a family answered to a trigger question, as show_if values. `application`
// holds answers by question id; `prefs.pref_purposes` the Looking for answer.
export function triggerValues(question, application = {}, prefs = {}) {
  if (!question) return [];
  if (question.key === 'pref_purposes') return cleanPurposes(prefs.pref_purposes);
  const v = (application || {})[question.id];
  if (question.type === 'yes_no') { const t = answerText(question, v); return t === 'Yes' || t === 'No' ? [t] : []; }
  if (Array.isArray(v)) return v.map(clean).filter(Boolean);
  const t = clean(v);
  return t ? (question.type === 'checkboxes' ? t.split(',').map(clean).filter(Boolean) : [t]) : [];
}

// Looking for is always asked, so a list of answer questions only (no preferences)
// still reads a condition on it.
const PURPOSES_TRIGGER = Object.freeze({ id: 'pref_purposes', key: 'pref_purposes', type: 'preference' });

// The ids of the questions this family is asked, given their answers so far, in
// form order. A question without a condition is always asked.
export function shownQuestionIds(questions, application = {}, prefs = {}) {
  const shown = new Set(['pref_purposes']);
  const byId = new Map([['pref_purposes', PURPOSES_TRIGGER]]);
  for (const q of questions || []) {
    byId.set(q.id, q);
    const cond = q.show_if;
    if (cond) {
      const trigger = byId.get(cond.question);
      if (!trigger || !shown.has(trigger.id)) continue;
      const given = triggerValues(trigger, application, prefs);
      if (!(cond.any_of || []).some((v) => given.includes(v))) continue;
    }
    shown.add(q.id);
  }
  return shown;
}

// "Asked only if Looking for is Breeding or Show", for her own screens. `form`
// is the whole form (to name the question it depends on).
export function showIfText(question, form = []) {
  const cond = question && question.show_if;
  if (!cond) return '';
  const trigger = (form || []).find((x) => x.id === cond.question) || (cond.question === 'pref_purposes' ? PURPOSES_TRIGGER : null);
  if (!trigger) return '';
  const labels = showIfChoices(trigger).filter((c) => cond.any_of.includes(c.value)).map((c) => c.label);
  const name = trigger.key === 'pref_purposes' ? 'Looking for' : `“${trigger.label}”`;
  return `Asked only if ${name} is ${labels.join(' or ')}.`;
}

// The answers with any to a question this family isn't asked taken out, so a pet
// family's application never carries a breeding-only agreement.
export function dropHiddenAnswers(questions, application = {}, prefs = {}) {
  const shown = shownQuestionIds(questions, application, prefs);
  const out = { ...application };
  for (const q of questions || []) if (q.show_if && !shown.has(q.id)) delete out[q.id];
  return out;
}

// Her conditional questions this entry is asked (by its answers and Looking for)
// but hasn't answered: a family who added Breeding on their page after applying
// never saw her breeding questions.
export function unansweredShown(entry, questions) {
  if (!entry) return [];
  const app = entry.application || {};
  const shown = shownQuestionIds(questions, app, entry);
  return (questions || []).filter((q) => q.show_if && isAnswerQuestion(q) && shown.has(q.id) && !hasValue(app[q.id]));
}

// A fresh question of `type`. `makeId` is injectable for tests.
export function newQuestion(type = 'short_text', makeId = () => crypto.randomUUID().slice(0, 8)) {
  return { id: `q_${makeId()}`, label: '', type, required: false, help: '', options: CHOICE_TYPES.includes(type) ? ['Option 1'] : [] };
}

// --- Answers -------------------------------------------------------------------

// The wording an entry's answers were given under: the questions stored in
// `application` (no preferences, no notice), trimmed to what's worth keeping.
export function snapshotQuestions(questions) {
  return questions.filter(isAnswerQuestion).map((x) => {
    const s = { id: x.id, label: x.label, type: x.type };
    if (isChoice(x)) s.options = [...(x.options || [])];
    return s;
  });
}

const humanize = (k) => {
  const s = String(k).replace(/_/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : String(k);
};

const hasValue = (v) => (Array.isArray(v) ? v.length > 0 : clean(v) !== '');

// The answer questions to show (and edit) for one entry. An entry that kept a
// snapshot shows its own wording, in its own order, followed by any question
// she's added since. An older entry (W1, or a CSV import before this) shows her
// current form, plus any stray answer keys it holds so nothing is hidden.
export function entryQuestions(entry, questions, { keepUnasked = false } = {}) {
  const current = questions.filter(isAnswerQuestion);
  const app = (entry && entry.application) || {};
  const snap = entry && Array.isArray(entry.application_questions) ? entry.application_questions : null;
  const out = [];
  const ids = new Set();
  const push = (x) => { if (!ids.has(x.id)) { ids.add(x.id); out.push(x); } };
  // A question this family isn't asked (show_if) shows only if it holds an answer.
  const shown = shownQuestionIds(questions, app, entry || {});
  const notAsked = (x) => !keepUnasked && x.show_if && !shown.has(x.id) && !hasValue(app[x.id]);
  if (snap) {
    for (const s of snap) {
      const now = current.find((c) => c.id === s.id);
      // Keep the snapshot's wording; locked name/email keep their lock.
      const x = { ...(now || {}), ...s, key: now ? now.key : undefined, required: now ? now.required : false, help: now ? now.help : '' };
      if (!notAsked(x)) push(x);
    }
  }
  // "I've read the policies" only on applications that answered it: an entry from
  // before she had policies (or typed in without it) doesn't show a blank box.
  for (const c of current) {
    if (c.key === 'policies_read' && !hasValue(app[c.id])) continue;
    if (!notAsked(c)) push(c);
  }
  for (const k of Object.keys(app)) {
    if (!ids.has(k) && hasValue(app[k])) push({ id: k, label: humanize(k), type: String(app[k]).length > 80 ? 'long_text' : 'short_text', required: false, help: '', options: [] });
  }
  return out;
}

// One answer as display text ('' when blank).
export function answerText(question, value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(clean).filter(Boolean).join(', ');
  if (question && question.type === 'yes_no') {
    const v = clean(value).toLowerCase();
    if (v === 'yes' || v === 'true') return 'Yes';
    if (v === 'no' || v === 'false') return 'No';
  }
  return String(value);
}

// Required answer questions left blank. Only name is enforced when she types an
// application in herself (Spec §15.1); the rest of "required" applies to the
// online form (W2). Returns the blank questions' labels.
export function missingRequired(questions, application, { manualEntry = true, prefs = {} } = {}) {
  const app = application || {};
  const shown = shownQuestionIds(questions, app, prefs);
  return questions
    .filter(isAnswerQuestion)
    .filter((x) => !x.show_if || shown.has(x.id))
    .filter((x) => (manualEntry ? x.key === 'name' : x.required))
    .filter((x) => !hasValue(app[x.id]))
    .map((x) => x.label);
}

// --- Importing questions from her old form's CSV (Spec §15.1) ----------------------

// Header normalization, identical to csvImport.parseCsv's transformHeader, so a
// question's `source_header` matches the importer's row keys.
export const normalizeHeader = (h) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, '_');

// Column aliases for the locked and default questions, shared with the CSV
// application importer (csvImport.js) so both read the same columns.
export const IMPORT_ALIASES = {
  name: ['name', 'full_name', 'your_name', 'applicant_name'],
  email: ['email', 'email_address', 'your_email'],
  phone: ['phone', 'phone_number', 'telephone'],
  location: ['location', 'city_state', 'city', 'city_/_state', 'where_do_you_live'],
  heard_from: ['heard_from', 'how_did_you_hear_about_us', 'referral', 'source'],
  household: ['household', 'household_members', 'tell_us_about_your_household'],
  other_pets: ['other_pets', 'pets', 'current_pets'],
  experience: ['experience', 'breed_experience', 'dog_experience'],
  about: ['about', 'about_your_family', 'tell_us_about_your_family', 'anything_else'],
  pref_sex: ['pref_sex', 'sex', 'preferred_sex', 'male_or_female', 'gender', 'gender_preference'],
  pref_breed: ['pref_breed', 'breed', 'preferred_breed'],
  pref_purposes: ['pref_purposes', 'purposes', 'purpose', 'looking_for', 'pref_placement', 'pref_placement_type', 'placement', 'placement_type'],
  pref_colors: ['pref_colors', 'colors', 'color', 'preferred_color'],
  ready_timing: ['ready_timing', 'ready', 'readiness', 'ready_to_purchase', 'how_soon', 'soonest', 'when_can_you_commit',
    'what_is_the_soonest_you_are_able_to_commit_to_the_purchase_of_a_puppy,_should_one_become_available?']
};

// Headers that are the form tool's own bookkeeping, not a question.
const BOOKKEEPING = ['timestamp', 'submitted', 'submission_date', 'applied_date', 'date', 'submitted_at', 'kennel_name', 'kennel', 'program', 'notes'];

const strip = (s) => normalizeHeader(s).replace(/[^a-z0-9_]/g, '');

// The question id a header maps to: one of hers that was imported from this same
// column before, an alias match, or a question whose wording is the header.
function matchHeader(header, questions) {
  const n = normalizeHeader(header);
  const bare = strip(header);
  const byId = (id) => questions.find((x) => x.id === id) || null;
  const prior = questions.find((x) => x.source_header && (x.source_header === n));
  if (prior) return prior;
  for (const [id, aliases] of Object.entries(IMPORT_ALIASES)) {
    if (aliases.includes(n) || aliases.includes(bare)) {
      const hit = byId(id);
      if (hit) return hit;
    }
  }
  return questions.find((x) => x.type !== 'notice' && strip(x.label) === bare) || null;
}

const YES_NO = new Set(['yes', 'no', 'y', 'n', 'true', 'false']);
const DATE_RE = /^(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})$/;

// Guess an answer type from a column's values. Google Forms writes checkbox
// answers as one cell joined by ", ".
export function guessType(values) {
  const vals = values.map(clean).filter(Boolean);
  if (!vals.length) return { type: 'short_text', options: [] };
  const lower = vals.map((v) => v.toLowerCase());
  if (lower.every((v) => YES_NO.has(v))) return { type: 'yes_no', options: [] };
  if (vals.every((v) => /^-?\d+(\.\d+)?$/.test(v.replace(/,/g, '')))) return { type: 'number', options: [] };
  if (vals.every((v) => DATE_RE.test(v))) return { type: 'date', options: [] };
  const longest = Math.max(...vals.map((v) => v.length));
  const distinct = [...new Set(vals)];
  if (vals.some((v) => v.includes(', '))) {
    const parts = vals.flatMap((v) => v.split(', ').map(clean)).filter(Boolean);
    const options = [...new Set(parts)];
    if (options.length <= 12 && options.length < parts.length && options.every((o) => o.length <= 60)) {
      return { type: 'checkboxes', options };
    }
  }
  if (distinct.length <= 6 && distinct.length < vals.length && longest <= 60) {
    return { type: 'single_choice', options: distinct };
  }
  return { type: longest > 80 ? 'long_text' : 'short_text', options: [] };
}

// One proposal per CSV column: map it onto one of her questions (`map`, with
// `targetId`), add it as a new question (`new`, with a guessed `question`), or skip
// it (`skip`, for the form tool's own columns and blank columns). She reviews and
// can change each one before anything is saved.
export function proposeQuestionImport(headers, rows, questions, makeId) {
  return headers.map((header) => {
    const n = normalizeHeader(header);
    const values = rows.map((r) => r[header]);
    const blank = !values.some((v) => clean(v));
    const target = matchHeader(header, questions);
    if (target) return { header, normalized: n, action: 'map', targetId: target.id, question: null };
    const guessed = guessType(values);
    const question = { ...newQuestion(guessed.type, makeId), label: clean(header), options: guessed.options };
    const skip = blank || BOOKKEEPING.includes(n);
    return { header, normalized: n, action: skip ? 'skip' : 'new', targetId: null, question };
  });
}

// Apply her reviewed proposals to the form. `map` stamps the target question's
// source_header (so the application importer reads that column into it); `new`
// appends the question (before the public-list notice) with its source_header.
export function applyQuestionImport(questions, proposals) {
  const out = questions.map((x) => ({ ...x }));
  const noticeAt = () => { const i = out.findIndex((x) => x.type === 'notice'); return i < 0 ? out.length : i; };
  for (const p of proposals) {
    if (p.action === 'map') {
      const t = out.find((x) => x.id === p.targetId);
      if (t) t.source_header = p.normalized;
    } else if (p.action === 'new' && p.question) {
      out.splice(noticeAt(), 0, { ...p.question, source_header: p.normalized });
    }
  }
  return out;
}

// The CSV columns the application importer should read for a question: its own
// imported column first, then the built-in aliases for that id.
export function columnsFor(question) {
  return [question.source_header, ...(IMPORT_ALIASES[question.id] || [])].filter(Boolean);
}

// --- The application FAQ (Spec §15.8) ----------------------------------------------

// Her questions and answers shown at the top of the application (price range, how
// the waitlist works…), stored as `waitlist_config.application_faq`: an ordered
// list of { id, question, answer }. Nothing depends on it, so it's entirely hers.
// The cleaned list: items with neither a question nor an answer are dropped.
export function formFaq(config) {
  const stored = config && Array.isArray(config.application_faq) ? config.application_faq : [];
  return stored
    .filter((x) => x && typeof x === 'object')
    .map((x, i) => ({ id: clean(x.id) || `faq_${i + 1}`, question: clean(x.question), answer: String(x.answer ?? '').trim() }))
    .filter((x) => x.question || x.answer);
}

// Problems that block saving the FAQ: an answer with no question, or the reverse.
export function validateFaq(items) {
  const problems = [];
  items.forEach((x, i) => {
    const has = (v) => clean(v) !== '';
    if (has(x.question) !== has(x.answer) && (has(x.question) || has(x.answer))) {
      problems.push(`FAQ ${i + 1} needs both a question and an answer.`);
    }
  });
  return problems;
}

export function newFaqItem(makeId = () => crypto.randomUUID().slice(0, 8)) {
  return { id: `faq_${makeId()}`, question: '', answer: '' };
}

// --- Her waitlist policies (Waitlist Policies plan §2) -------------------------------

// `waitlist_config.policies`: an ordered list of { id, heading, body, topic?, basis? }.
// topic: the starter topic a row came from (waitlistPolicies.js POLICY_TOPICS); basis:
// the settings its starter wording quoted, to say when they've changed since. Both
// optional. The cleaned list: rows with neither a heading nor a body are dropped.
export function waitlistPolicies(config) {
  const stored = config && Array.isArray(config.policies) ? config.policies : [];
  return stored
    .filter((x) => x && typeof x === 'object')
    .map((x, i) => ({
      id: clean(x.id) || `pol_${i + 1}`, heading: clean(x.heading), body: String(x.body ?? '').trim(),
      ...(clean(x.topic) ? { topic: clean(x.topic) } : {}),
      ...(x.basis && typeof x.basis === 'object' && !Array.isArray(x.basis) ? { basis: { ...x.basis } } : {})
    }))
    .filter((x) => x.heading || x.body);
}
export const hasPolicies = (config) => waitlistPolicies(config).length > 0;

// What families can be shown: the Worker keeps the first 30 policies, a heading's first 200
// characters and a body's first 5,000 (cloud/src/familyPages.js POLICY_LIMITS, which
// tests/waitlistPolicies.test.js holds equal). Save refuses past them, so nothing she
// writes is cut short in silence.
export const POLICY_LIMITS = Object.freeze({ count: 30, heading: 200, body: 5000 });

// Problems that block saving: a heading with no wording, or the reverse; more than the
// families' pages can show.
export function validatePolicies(items) {
  const problems = [];
  const has = (v) => clean(v) !== '';
  items.forEach((x, i) => {
    if (has(x.heading) !== has(x.body)) problems.push(`Policy ${i + 1} needs both a heading and its wording.`);
    const over = (v, max) => String(v ?? '').trim().length - max;
    const h = over(x.heading, POLICY_LIMITS.heading);
    if (h > 0) problems.push(`Policy ${i + 1}'s heading is ${h.toLocaleString('en-US')} character${h === 1 ? '' : 's'} over the ${POLICY_LIMITS.heading} families can see.`);
    const b = over(x.body, POLICY_LIMITS.body);
    if (b > 0) problems.push(`Policy ${i + 1}'s wording is ${b.toLocaleString('en-US')} character${b === 1 ? '' : 's'} over the ${POLICY_LIMITS.body.toLocaleString('en-US')} families can see: shorten it or split it into two policies.`);
  });
  const count = items.filter((x) => has(x.heading) || has(x.body)).length;
  if (count > POLICY_LIMITS.count) problems.push(`Families can see ${POLICY_LIMITS.count} policies; you have ${count}. Combine or delete ${count - POLICY_LIMITS.count}.`);
  return problems;
}

export function newPolicy(makeId = () => crypto.randomUUID().slice(0, 8)) {
  return { id: `pol_${makeId()}`, heading: '', body: '' };
}

