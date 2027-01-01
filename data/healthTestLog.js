// healthTestLog.js — logging a completed health test: which test event type a
// test name goes with, the event it makes, and which of a dog's planned tests
// are still unlogged. Shared by the Dog page's Planned Tests card ("Log result")
// and Kels's "Log health test results" (assets/healthTestsUI.js). PURE: no
// repo, no DOM.
//
// A test's name always goes in its type's name field (genetic_test.panel_name,
// ofa_pennhip.joint, breed_specific_test.test_name), so eventRepo.testTokensOf
// reads it back exactly as planned and the planned test counts as logged; a
// result whose title is the test name counts too (eventRepo.testMatchTokensOf).
// The type only files it; matching is by name whatever the type.
import { testGapRows } from './breedingReports.js';
import { TEST_OUTCOME, TEST_RESULT_SUGGESTIONS } from './vocab.js';

export const TEST_TYPES = Object.freeze(['genetic_test', 'ofa_pennhip', 'breed_specific_test']);

// Each test type's name field and result field (vocab.js EVENT_TYPES' fields).
// Every test type's overall flag field: TEST_OUTCOME's 'Normal' / 'Abnormal', or unset.
export const TEST_OUTCOME_FIELD = 'outcome';

export const TEST_TYPE_FIELDS = Object.freeze({
  genetic_test: { name: 'panel_name', result: 'result', lab: 'lab' },
  ofa_pennhip: { name: 'joint', result: 'rating', lab: null },
  breed_specific_test: { name: 'test_name', result: 'result', lab: null }
});

const key = (s) => String(s ?? '').trim().toLowerCase();

// A test result's suggestions: TEST_RESULT_SUGGESTIONS in their own order, then
// every result she's typed before (`logged`, from any of the three types' result
// fields) not already listed, A→Z. Deduped case-insensitively; the first spelling
// wins.
export function testResultSuggestions(logged = []) {
  const seen = new Set(TEST_RESULT_SUGGESTIONS.map(key));
  const mine = [];
  for (const v of logged) {
    const t = String(v ?? '').trim();
    if (!t || seen.has(key(t))) continue;
    seen.add(key(t));
    mine.push(t);
  }
  return [...TEST_RESULT_SUGGESTIONS, ...mine.sort((a, b) => a.localeCompare(b))];
}

// A best guess from the name alone: OFA / PennHIP / hips / elbows are OFA /
// PennHIP; DNA, panels and the common genetic tests are Genetic; anything else
// (eye exams, hearing, cardiac…) Breed-specific.
const OFA = /\b(ofa|pennhip|penn ?hip|hips?|elbows?)\b/i;
const GENETIC = /\b(dna|genetic|genotype|panel|embark|wisdom|paw ?print|optigen|vgl|pra|prcd|dm|degenerative myelopathy|eic|cnm|mdr1|vwd|carrier)\b/i;
export function guessTestType(name) {
  const t = String(name ?? '');
  if (OFA.test(t)) return 'ofa_pennhip';
  if (GENETIC.test(t)) return 'genetic_test';
  return 'breed_specific_test';
}

// The type she's used most for this test name before (any dog), else the guess.
// `tokensOf` is eventRepo.testTokensOf (injected, keeping this module pure).
export function testTypeFor(name, events = [], tokensOf = () => []) {
  const k = key(name);
  const counts = new Map();
  for (const e of events) {
    if (e.is_archived || !TEST_TYPES.includes(e.event_type)) continue;
    if (tokensOf(e).some((t) => key(t) === k)) counts.set(e.event_type, (counts.get(e.event_type) || 0) + 1);
  }
  let best = null;
  for (const [type, n] of counts) if (!best || n > counts.get(best)) best = type;
  return best || guessTestType(name);
}

// The Dog page's event form prefill for one planned test (dated today).
export function testPrefill(name, type, today) {
  const f = TEST_TYPE_FIELDS[type] || TEST_TYPE_FIELDS.breed_specific_test;
  return { event_type: TEST_TYPE_FIELDS[type] ? type : 'breed_specific_test', event_date: today, title: String(name).trim(), details: { [f.name]: String(name).trim() } };
}

// The event for one completed test → an eventRepo.create candidate. `lab` is
// kept only where the type has a lab field (Genetic test); `outcome` only when
// it's one of TEST_OUTCOME.
export function testEvent({ dogId, name, type, date, result = '', lab = '', outcome = '' }) {
  const t = TEST_TYPE_FIELDS[type] ? type : 'breed_specific_test';
  const f = TEST_TYPE_FIELDS[t];
  const n = String(name ?? '').trim();
  const details = { [f.name]: n };
  if (String(result).trim()) details[f.result] = String(result).trim();
  if (f.lab && String(lab).trim()) details[f.lab] = String(lab).trim();
  if (TEST_OUTCOME.includes(outcome)) details[TEST_OUTCOME_FIELD] = outcome;
  return { subject_type: 'dog', subject_id: dogId, event_type: t, event_date: date, title: n, details };
}

// This dog's planned tests with no matching result logged, in plan order.
export function unloggedPlanned(dog, events, tokensOf) {
  return testGapRows([dog], events.filter((e) => !e.is_archived), tokensOf)[0].missing;
}

// One test event's name and result, as completedTestsByDog reads them (OFA: Method +
// Joint, else the type's name field, else the title). → { name, result } ('' when blank).
export function testNameAndResult(e) {
  const f = TEST_TYPE_FIELDS[e?.event_type];
  if (!f) return { name: '', result: '' };
  const named = e.event_type === 'ofa_pennhip' ? [e.details?.method, e.details?.joint].filter(Boolean).join(' ') : e.details?.[f.name];
  return { name: String(named ?? '').trim() || String(e.title ?? '').trim(), result: String(e.details?.[f.result] ?? '').trim() };
}

// One test's details moved to another test type's fields, when she changes the type of
// one already filled in: each type keeps its name and result under its own keys, and a
// result left behind reads as a test with none (off her website and family pages). The
// name goes over as it reads ("OFA Hips"), so it's the same test there. Keys both types
// have (outcome, family pages) stay. Not two test types: the details as they are.
export function carryTestDetails(details = {}, from, to) {
  const a = TEST_TYPE_FIELDS[from];
  const b = TEST_TYPE_FIELDS[to];
  if (!a || !b || from === to) return details;
  const { name, result } = testNameAndResult({ event_type: from, details });
  const { [a.name]: _n, [a.result]: _r, method: _m, ...rest } = details;
  return { ...rest, ...(name ? { [b.name]: name } : {}), ...(result ? { [b.result]: result } : {}) };
}

// Each dog's completed tests as family pages show them (Waitlist: parents' health
// tests): Map dogId → [{ name, result, outcome }], one row per test name (a retest replaces
// the older result: the latest event_date wins), in the order first tested. A
// result counts only when its type's result field is filled in; the name is the
// test's name as eventRepo.testTokensOf reads it (OFA: Method + Joint, "OFA
// Hips"), else the event title, as the Puppy Record names it. Archived events and
// non-dog subjects are skipped. `outcome` is 'Normal' / 'Abnormal' (TEST_OUTCOME)
// or '' when unflagged; `date` is the latest result's date, which her website
// shows (siteExport.js) and family pages don't (they copy name and result by
// name). Never the lab, notes or documents.
export function completedTestsByDog(events = []) {
  const latest = new Map(); // dogId → Map(nameKey → event)
  const sorted = events
    .filter((e) => e && !e.is_archived && e.subject_type === 'dog' && TEST_TYPES.includes(e.event_type))
    .sort((a, b) => String(a.event_date || '').localeCompare(String(b.event_date || '')) || String(a.id).localeCompare(String(b.id)));
  for (const e of sorted) {
    // eventRepo.testTokensOf's naming, kept here so this module stays pure.
    const { name, result } = testNameAndResult(e);
    if (!name || !result) continue;
    const byName = latest.get(e.subject_id) || new Map();
    const k = key(name);
    const flag = String(e.details?.[TEST_OUTCOME_FIELD] ?? '').trim();
    const outcome = TEST_OUTCOME.find((o) => o.toLowerCase() === flag.toLowerCase()) || '';
    // `type`: the latest result's event type (the website groups by it, siteExport's
    // health_detail section). A retest keeps the first test's place.
    // `family_pages`: her say on this test for waitlist family pages ('show' / 'hide',
    // '' = follow her setting), the latest result's (vocab TEST_FAMILY_PAGES).
    const fp = String(e.details?.family_pages ?? '').trim();
    byName.set(k, { name, result, outcome, date: e.event_date || null, type: e.event_type, family_pages: fp === 'show' || fp === 'hide' ? fp : '' });
    latest.set(e.subject_id, byName);
  }
  return new Map([...latest].map(([id, byName]) => [id, [...byName.values()]]));
}
