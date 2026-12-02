// kennelSetupCopy.js — which of one own kennel's settings a second own kennel
// starts from ("Start from my other kennel's setup", End-State guide §28.3).
// The rules are PURE (no db, no DOM), so tests/kennelSetupCopy.test.js runs them without a
// browser; copyKennelSetup() at the end applies them through the repos.
//
// A breeder who adds a kennel (a foster kennel with its own waitlist, say) runs
// the same business from it: the same payment methods, prices, extras, pickup
// places, waitlist rules and application form. What makes the kennel itself is
// NOT copied: its name, prefix, location, website, logo, public id, Furever
// identity, KennelPort portal and its application form's key pairs
// (`waitlist_form_keys`, which open that kennel's online applications only).
//
// Inside `waitlist_config`, what belongs to the other kennel's live list or
// website is left behind too, so the copy never puts a list online on its own:
// `online`, `online_form`, `online_since`, `fee_links` (Stripe links made for
// that kennel's fee), `embed`, `embed_origins`, `website_feed`,
// `extras_info_url`, `featured_url`, `featured_label` and `policies_updated`.
// Programs are per kennel, so her live programs are copied as new rows
// (`programsToCopy`), and a form question's suggested program (`program_link`)
// is pointed at the copy; one with no copy is dropped.

// Top-level Kennel fields a new kennel takes from the one it starts from.
export const COPIED_KENNEL_FIELDS = Object.freeze([
  'preferred_tests', 'preferred_breeds', 'preferred_test_breeds',
  'promote_nudge_enabled', 'promote_age_male_months', 'promote_age_female_months',
  'esign_signer_name', 'puppy_record_fields', 'time_zone',
  'waitlist_fee_account_id', 'pay_methods', 'final_payment_methods',
  'extra_charge_list', 'extra_charge_groups', 'cost_cover',
  'pickup_locations', 'payment_schedules', 'discounts',
  'waitlist_config'
]);

// waitlist_config keys that stay with the kennel they were set on.
export const KEPT_WAITLIST_KEYS = Object.freeze([
  'online', 'online_form', 'online_since', 'fee_links',
  'embed', 'embed_origins', 'website_feed',
  'extras_info_url', 'featured_url', 'featured_label', 'policies_updated'
]);

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

function copiedWaitlistConfig(config, programIdMap) {
  if (!config || typeof config !== 'object') return null;
  const out = clone(config);
  for (const key of KEPT_WAITLIST_KEYS) delete out[key];
  if (Array.isArray(out.form_questions)) {
    out.form_questions = out.form_questions.map((q) => {
      if (!q || typeof q !== 'object' || !('program_link' in q)) return q;
      const { program_link: link, ...rest } = q;
      const to = link && programIdMap.get(link.program_id);
      return to ? { ...rest, program_link: { ...link, program_id: to } } : rest;
    });
  }
  return out;
}

// → the fields to write onto the new kennel: deep copies, so editing one
// kennel's settings never changes the other's. A field the source doesn't have
// is left out (the new kennel keeps its own default). `programIdMap`: source
// program id → its copy's id on the new kennel.
export function setupToCopy(source, { programIdMap = new Map() } = {}) {
  const out = {};
  if (!source) return out;
  for (const field of COPIED_KENNEL_FIELDS) {
    if (source[field] === undefined) continue;
    out[field] = field === 'waitlist_config' ? copiedWaitlistConfig(source[field], programIdMap) : clone(source[field]);
  }
  return out;
}

// Program fields that describe the row itself rather than her rules.
const PROGRAM_OWN_FIELDS = ['id', 'kennel_id', 'created_at', 'updated_at', 'is_archived'];

// Her live programs on the source kennel that the target doesn't already have
// by name (so copying twice never doubles them up). → [{ fromId, data }], `data`
// ready for waitlistProgramRepo.create once given the target's kennel_id.
export function programsToCopy(sourcePrograms = [], targetPrograms = []) {
  const key = (p) => String(p?.name || '').trim().toLowerCase();
  const have = new Set(targetPrograms.filter((p) => !p.is_archived).map(key));
  return sourcePrograms
    .filter((p) => p && !p.is_archived && !have.has(key(p)))
    .map((p) => {
      const data = clone(p);
      for (const f of PROGRAM_OWN_FIELDS) delete data[f];
      return { fromId: p.id, data };
    });
}

// True when the kennel has any setup the copy would replace — the kennel page
// asks before overwriting it.
export function hasOwnSetup(kennel) {
  if (!kennel) return false;
  return COPIED_KENNEL_FIELDS.some((f) => {
    const v = kennel[f];
    if (v == null || v === '' || v === false) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
  });
}

// Applies the copy: the source own kennel's settings onto the target own kennel,
// and her live waitlist programs as new programs of the target, the form's
// program suggestions pointed at the copies. → { programs } (how many copied).
// The repos load only when she copies, so the pure half above stays db-free.
export async function copyKennelSetup(targetId, sourceId) {
  if (!targetId || !sourceId || targetId === sourceId) throw new Error('Pick a different kennel to copy from.');
  const [{ kennelRepo }, { waitlistProgramRepo }] = await Promise.all([
    import('./kennelRepo.js'), import('./waitlistProgramRepo.js')
  ]);
  const [target, source] = await Promise.all([kennelRepo.getById(targetId), kennelRepo.getById(sourceId)]);
  if (!target || !source) throw new Error('That kennel is no longer here.');
  if (!target.is_own_kennel || !source.is_own_kennel) throw new Error('Setup can only be copied between your own kennels.');
  const [fromPrograms, toPrograms] = await Promise.all([
    waitlistProgramRepo.getByKennel(sourceId), waitlistProgramRepo.getByKennel(targetId)
  ]);
  const nameKey = (p) => String(p?.name || '').trim().toLowerCase();
  // A program already on the target by name is reused for the form's links.
  const byName = new Map(toPrograms.map((p) => [nameKey(p), p.id]));
  const programIdMap = new Map();
  for (const p of fromPrograms) if (byName.has(nameKey(p))) programIdMap.set(p.id, byName.get(nameKey(p)));
  const copies = programsToCopy(fromPrograms, toPrograms);
  for (const { fromId, data } of copies) {
    const made = await waitlistProgramRepo.create({ ...data, kennel_id: targetId });
    programIdMap.set(fromId, made.id);
  }
  await kennelRepo.update(targetId, setupToCopy(source, { programIdMap }));
  return { programs: copies.length };
}
