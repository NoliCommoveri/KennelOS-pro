// waitlistRules.js — the waitlist rules engine (Waitlist Spec §6; End-State guide
// §29). PURE functions over plain records: no Dexie, no DOM, no clock (callers pass
// `today` as a YYYY-MM-DD string), so every rule is unit-tested in
// tests/waitlistRules.test.js with no database.
//
// What this module decides, and what it deliberately does NOT store:
//  - POSITION is derived, never stored (§6.1). When someone ahead is placed or
//    removed, everyone behind moves up with nothing to write.
//  - PASSES are counted from offers' frozen `counts_as_pass` (§6.4), never kept as
//    a counter on the entry.
//  - Eligibility (§6.2) is computed per litter / per pup at the moment it's needed.
// The repos store; the pages call these functions to decide what to write.
import { addDaysToYMD, addMonthsToYMD, addOpenDays, ALL_WEEKDAYS } from './dateUtils.js';
import { findContactMatches, contactMatchReason } from './contactSearch.js';
import { WAITLIST_OPEN_STATUSES, WAITLIST_READY_TIMING, WAITLIST_AUTO_OFFER_TRIGGER, WAITLIST_PREF_SEX, PLACEMENT_PURPOSE, REGISTRATION_TYPE, cleanPurposes, registrationsForPurposes, RELEASED_SALE_STATUSES, isLostSale, isOpenSale, descriptor, WAITLIST_PROGRAM_ICON } from './vocab.js';

// --- Config (Spec §4.6) -------------------------------------------------------

// Defaults for Kennel.waitlist_config. Missing keys fall back here, so a kennel
// that predates the waitlist (no config at all) just works.
export const WAITLIST_CONFIG_DEFAULTS = Object.freeze({
  fee_amount: null,
  fee_credit_policy: 'credited_to_purchase',
  // A credited fee counts toward 'balance' (the rest of the price) or 'deposit'
  // (vocab.FEE_CREDIT_TOWARD). Read live, for every family of this kennel.
  fee_credit_toward: 'balance',
  fee_due_days: null,
  payment_instructions: '',
  // The fee paid online (Integrations plan §4): ask for it at the end of the
  // online application ('apply') or once approved ('approved'), through the
  // kennel's waitlist_fee_account_id; fee_links are the Stripe links made for it.
  fee_link_when: 'apply',
  fee_links: null,
  max_passes: 2,
  respond_days: 3, // days to accept AND send the deposit (§6.5)
  // A turn in hours instead (Waitlist Timers plan T1): null = respond_days, ending
  // 11:59 pm; whole hours = from when it's offered, counted on her open days, rounded
  // up to the half hour, and kept inside her families' waking hours.
  turn_hours: null,
  awake_from: '08:00', // families' waking hours, kennel time ('HH:MM', on :00 or :30)
  awake_until: '21:00',
  picks_open_time: null, // her usual time picks open on a litter's accept-deposits day ('HH:MM'); a litter's own picks_open_time wins
  online: false, // her list is published online (W2 Plan §5; only where isWaitlistOnlineOffered)
  online_form: false, // she takes applications through the online form (W2 Plan step 4)
  auto_offer_on: [], // which closings offer the next family by themselves (WAITLIST_AUTO_OFFER_TRIGGER); none = she offers
  // Turns at the same time (docs/KennelOS_Split_Turns_Plan.md): a family starts their
  // turn while others decide when nobody ahead of them, and no open turn, could take a
  // pup they'd be offered (turnGroups). Off = one turn at a time (§16.1).
  turns_at_once: false,
  no_response_counts_as_pass: true,
  color_matching: false,
  turn_prices: true, // a family's turn shows each litter's expected prices (males / females, full registration apart)
  parent_pedigree: false, // family pages show each parent's own sire and dam (their registered names, where known)
  parent_tests: 'off', // family pages show each parent's completed health tests (name + result): PARENT_TESTS_SHOWN 'off' | 'normal' | 'all'; Dog.waitlist_tests overrides per dog
  open_days: null, // the weekdays she does business (0 = Sunday … 6 = Saturday); deadlines count only these. null = every day
  closed_dates: [], // her blackout dates (YYYY-MM-DD), skipped like a closed weekday; dropped 7 days after they pass
  checkin_months: 6,
  soon_notice_text: '', // blank = SOON_NOTICE_DEFAULT
  status_popups: null, // { [kind]: her words } for the status page's pop-up; missing = default, '' = off
  public_intro_text: '', // blank = PUBLIC_INTRO_DEFAULT (the message under her public list's heading)
  public_show_paused: false, // paused families on the public list, "Skipped until …" in place of their preferences
  public_show_programs: false, // a program with an icon and a description for families shows its icon by the family's number on the public list (publicProgram)
  email_templates: null, // her wording per email kind (waitlistEmails.js; W2 step 6); null/blank = the defaults
  email_reminders: true, // the server's reminder and "Ready now?" emails while the list is online (W2 step 7)
  pass_reasons: null, // her reasons for a pass (Spec §16.5); null = DEFAULT_PASS_REASONS
  pass_other: true, // also offer "Other" with a short text box (Q33)
  show_upcoming: null, // pairings and early litters online (Spec §16.4); null = all off, see showUpcoming
  family_changes: null, // which status-page changes apply without her OK, before / after pups are born (Free Changes plan); null = none, see familyChanges
  unpause_allowed: false, // families may ask to end their pause early (Free Changes plan §5)
  online_since: null, // the day her list last went online (set by the Online list card); the ready check starts there
  ready_no_answer: 'keep_paused', // "Ready now?" unanswered (Spec §16.7): WAITLIST_READY_NO_ANSWER
  ready_answer_days: 14, // remove_after: days to answer; keep_paused: when Today flags them
  facebook_button: false, // "Message us on Facebook" on status pages (Spec §11, W2 step 8); needs facebook_page
  facebook_page: '', // her Facebook Page link, as she typed it (facebook.com/… or m.me/…)
  embed: false, // her own website may show the form and list in a frame (Integrations plan §1)
  embed_origins: [], // …only these sites (embedOrigin form, at most EMBED_ORIGINS_MAX); none = any site
  website_feed: false, // her KennelPort website may read the public list and draw it in its own style (End-State guide §29)
  extras_info_url: '', // her own page with the extras' details and prices (Family Requests plan §3); https only
  extras_intro_text: '', // her message above the extras on a family's status page; blank = EXTRAS_INTRO_DEFAULT
  featured_url: '', // her featured pup page, its own card on a waiting family's status page; https only
  featured_label: '', // that card's link words; blank = FEATURED_LABEL_DEFAULT
  // Pickup and transport (Family Requests plan §4–§5; transportFee.js):
  mileage_rate: null, // fee per mile for a family's own meetup address; blank = no fee worked out
  mileage_basis: 'round_trip', // 'one_way' | 'round_trip'
  mileage_free_under: 0, // a trip under this many miles (after round trip doubles it) is free
  transport_far_miles: 150, // over this, "she'll be in touch" (and the transport options email)
  transport_min_home_miles: 0, // families may suggest their own place only living this far away; 0 = any family
  pickup_change_days: 2, // a family may change or cancel their pickup time until this many days before
  boarding_rate: null, // her standard boarding, $ per day, for a pickup date marked "standard boarding applies"
  pickup_minutes_per_mile: 1.5, // her drive to a pickup place and back: minutes per mile, one way, blacked out before and after (pickupSlots.driveClash); 0 = off
  // Backing out (Family Requests plan §7; backOut.js):
  back_out_reasons: null, // [{ id, label }]; null = BACK_OUT_REASONS_DEFAULT ("Something else" always added)
  back_out_policy: [], // [{ reason_id, from_weeks?, until_weeks?, outcome: 'keep' | 'move' }]; first row that fits suggests
  back_out_policy_text: '', // what families read before sending; blank = BACK_OUT_POLICY_TEXT_DEFAULT
  // A new name a family asks for (End-State guide §29): her name box starts with
  // their name, and with this on, the pup's original name after it in parentheses.
  name_keep_original: false,
  // Her waitlist policies (Waitlist Policies plan; waitlistForm.waitlistPolicies): an
  // ordered [{ id, heading, body, topic?, basis? }], shown on every family page and her
  // website; while any exist, the online application asks "I've read the policies".
  policies: [],
  policies_updated: null // YYYY-MM-DD she last changed them; families who applied before see "updated"
});

// The default message above the extras on a family's status page (the owner's wording).
export const FEATURED_LABEL_DEFAULT = 'Meet our featured pup';
export const FEATURED_LABEL_MAX = 80;
// Each group of her extras links to its own page (2026-11-18), so the default points
// at those. The old default, if it was ever saved as her own words, reads as the new.
export const EXTRAS_INTRO_DEFAULT = 'We offer several paid extras to our families. Each group below links to its details and prices, so have a look before you choose.';
export const EXTRAS_INTRO_OLD_DEFAULT = 'We offer several paid extras to our families. Please click the link below to see the details before making your selection below.';
// Her extras page link, when it's a usable https address; else ''.
export const extrasInfoLink = (v) => (/^https:\/\/[^\s"'<>]{1,500}$/i.test(String(v || '').trim()) ? String(v).trim() : '');

// What's wrong with a kennel's waitlist settings, or '' (Waitlist settings card and
// Kels's "Set up my waitlist" both check with this before saving).
export function waitlistConfigProblem(c) {
  const whole = (v) => v == null || (Number.isInteger(Number(v)) && Number(v) >= 1);
  if (c.fee_amount != null && !(Number(c.fee_amount) >= 0)) return 'The application fee can\'t be negative.';
  if (!whole(c.fee_due_days)) return 'Days to pay must be a whole number, at least 1.';
  if (c.respond_days != null && !whole(c.respond_days)) return 'Days to accept and pay the deposit must be at least 1.';
  if (c.turn_hours != null && (!whole(c.turn_hours) || Number(c.turn_hours) > TURN_HOURS_MAX)) return `Hours to accept and pay the deposit must be a whole number from 1 to ${TURN_HOURS_MAX}.`;
  if (c.turn_hours != null || c.awake_from != null || c.awake_until != null) {
    const from = c.awake_from ?? WAITLIST_CONFIG_DEFAULTS.awake_from;
    const until = c.awake_until ?? WAITLIST_CONFIG_DEFAULTS.awake_until;
    if (!isDeadlineTime(from) || !isDeadlineTime(until)) return 'Waking hours are set on the hour or half hour.';
    if (toMinutes(from) >= toMinutes(until)) return 'Waking hours have to start before they end.';
  }
  if (c.picks_open_time != null && c.picks_open_time !== '' && !isDeadlineTime(c.picks_open_time)) return 'Picks open on the hour or half hour.';
  if (c.max_passes != null && !whole(c.max_passes)) return 'Passes before removal must be at least 1.';
  if (c.ready_answer_days != null && !whole(c.ready_answer_days)) return 'Days to answer must be at least 1.';
  if (Array.isArray(c.open_days) && !c.open_days.length) return 'Keep at least one day you do business ticked.';
  if (Array.isArray(c.pass_reasons) && !c.pass_reasons.length && c.pass_other === false) return 'Keep at least one reason for passing, or tick "Other".';
  if (c.facebook_button && !String(c.facebook_page || '').trim()) return 'Add your Page link first.';
  if (String(c.facebook_page || '').trim() && !messengerLink(c.facebook_page)) return 'That link isn\'t a Facebook Page. Use a facebook.com or m.me address.';
  if (String(c.extras_info_url || '').trim() && !extrasInfoLink(c.extras_info_url)) return 'The extras page link has to be a web address starting with https://.';
  if (String(c.featured_url || '').trim() && !extrasInfoLink(c.featured_url)) return 'The featured pup page link has to be a web address starting with https://.';
  const atLeast0 = (v) => v == null || v === '' || (Number.isFinite(Number(v)) && Number(v) >= 0);
  if (!atLeast0(c.mileage_rate)) return 'The fee per mile can\'t be negative.';
  if (!atLeast0(c.boarding_rate)) return 'The boarding rate can\'t be negative.';
  if (!atLeast0(c.mileage_free_under) || !atLeast0(c.transport_far_miles) || !atLeast0(c.transport_min_home_miles)) return 'Miles can\'t be negative.';
  if (!atLeast0(c.pickup_change_days)) return 'Days before pickup can\'t be negative.';
  if (!atLeast0(c.pickup_minutes_per_mile)) return 'Drive minutes per mile can\'t be negative.';
  return '';
}

// Her online switches applied to the stored config: applications online only with
// the list online, and the day the list (last) went online (the "Ready now?" check
// starts there, Spec §16.7). `next`: { online, online_form, embed?, embed_origins? }.
export function onlineConfig(before = {}, next = {}, today) {
  const online = Boolean(next.online);
  return {
    ...before,
    ...next,
    online,
    online_form: online && Boolean(next.online_form),
    ...(online && before.online !== true ? { online_since: today } : {})
  };
}

// Has this kennel's waitlist been set up at all (any setting saved)?
export const waitlistIsSetUp = (kennel) => Object.keys(kennel?.waitlist_config || {}).length > 0;

// What's set, in plain sentences, for Kels's "Set up my waitlist" (her summary
// before "what would you like to change?" and at the end). `programs`: the
// kennel's live programs; `fmtMoney(n)` formats an amount.
// `pickup`: her standard pickup location (pickupSlots.standardLocation), or null.
export function waitlistSummaryLines(config, { programs = [], online = false, fmtMoney = (n) => `$${n}`, pickup = null } = {}) {
  const c = config;
  const policy = { credited_to_purchase: c.fee_credit_toward === 'deposit' ? 'credited toward the deposit' : c.fee_credit_toward === 'final' ? 'credited toward the final payment' : 'credited to the purchase price', non_refundable: 'non-refundable', refundable: 'refundable' }[c.fee_credit_policy] || '';
  const lines = [];
  lines.push(c.fee_amount != null && Number(c.fee_amount) > 0
    ? `Application fee: ${fmtMoney(c.fee_amount)}${policy ? `, ${policy}` : ''}${c.fee_due_days ? `, due within ${c.fee_due_days} day${Number(c.fee_due_days) === 1 ? '' : 's'} of approval` : ''}.`
    : 'No application fee.');
  lines.push(`Families get ${turnLengthText(c, null)} to accept an offer and pay the deposit, and can pass ${c.max_passes} time${Number(c.max_passes) === 1 ? '' : 's'} before they're removed${c.no_response_counts_as_pass ? ' (no response counts as a pass)' : ''}.`);
  lines.push(autoOfferSummary(c));
  if (c.color_matching) lines.push('Offers only go to families who listed the pup\'s color.');
  if (online) lines.push(c.online ? `Online: your list is set to be online${c.online_form ? ', with applications online' : ''}.` : 'Your list isn\'t online.');
  if (programs.length) lines.push(`Programs: ${programs.map((p) => p.name).join(', ')}.`);
  const transport = transportSummary(c, pickup, fmtMoney);
  if (transport) lines.push(transport);
  return lines;
}

// Pickup and transport in a sentence (Family Requests plan §4–§5), or '' when
// neither a pickup place nor a fee per mile is set.
export function transportSummary(c, pickup, fmtMoney = (n) => `$${n}`) {
  const rate = Number(c.mileage_rate);
  if (!pickup && !(rate > 0)) return '';
  const parts = [];
  if (pickup) parts.push(`Pickup at ${pickup.label}`);
  if (rate > 0) {
    parts.push(`transport ${fmtMoney(rate)} a mile ${c.mileage_basis === 'one_way' ? 'one way' : 'round trip'}${Number(c.mileage_free_under) > 0 ? `, free under ${c.mileage_free_under} miles` : ''}`);
  } else parts.push('no transport fee per mile set');
  if (Number(c.transport_min_home_miles) > 0) parts.push(`families ${c.transport_min_home_miles}+ miles away can suggest their own meetup place`);
  if (Number(c.transport_far_miles) > 0) parts.push(`farther than ${c.transport_far_miles} miles, you'll be in touch`);
  const s = parts.join('; ');
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
}

// --- Embedding on her own website (Integrations plan §1) --------------------------

// The server checks the same rule (cloud/src/familyPages.js frameAncestors).
export const EMBED_ORIGINS_MAX = 10;

// What she typed for her website ("thornfieldkennels.com", "https://www.x.com/puppies")
// → its origin, "https://thornfieldkennels.com"; null when it isn't a web address. A
// bare name means https. Only the scheme and host (and port) matter to a browser
// deciding whether a page may be shown in a frame there.
export function embedOrigin(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname) && url.hostname !== 'localhost') return null;
  return url.origin;
}

// Her listed sites, cleaned: valid origins only, no repeats, at most EMBED_ORIGINS_MAX.
export function embedOrigins(config) {
  const raw = Array.isArray(config?.embed_origins) ? config.embed_origins : [];
  return [...new Set(raw.map(embedOrigin).filter(Boolean))].slice(0, EMBED_ORIGINS_MAX);
}

// Her Facebook Page link → the Messenger link the status page's button opens
// (https://m.me/<page>), or null when it isn't a facebook.com or m.me address
// naming a Page. A profile.php?id= link uses the id.
const FACEBOOK_NOT_A_PAGE = new Set([
  'groups', 'events', 'share', 'sharer', 'sharer.php', 'watch', 'marketplace', 'gaming', 'login', 'login.php',
  'home.php', 'search', 'photo', 'photo.php', 'story.php', 'permalink.php', 'messages', 'help', 'policies', 'pages'
]);
export function messengerLink(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch { return null; }
  let host = url.hostname.toLowerCase();
  if (/^(www|m|web|business)\.facebook\.com$/.test(host)) host = 'facebook.com';
  else if (host === 'www.m.me') host = 'm.me';
  if (host !== 'facebook.com' && host !== 'm.me') return null;
  let page = url.pathname.split('/').filter(Boolean)[0] || '';
  if (host === 'facebook.com' && page.toLowerCase() === 'profile.php') page = url.searchParams.get('id') || '';
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(page) || FACEBOOK_NOT_A_PAGE.has(page.toLowerCase())) return null;
  return `https://m.me/${page}`;
}

// The stages she can show before picks open (Spec §16.4), each on the public
// list and on family pages separately. All off unless she switches one on.
export const UPCOMING_STAGES = Object.freeze([
  { value: 'planned_heats', label: 'Planned heats (month and year only)' },
  { value: 'planned_pairings', label: 'Planned pairings' },
  { value: 'pairings', label: 'Pairings (bred or confirmed pregnant)' },
  { value: 'early_litters', label: 'Whelped litters, picks not open yet' }
]);

// → { planned_heats: { public, family }, planned_pairings: {…}, pairings: {…}, early_litters: {…} }, all booleans.
export function showUpcoming(config) {
  const stored = config && typeof config.show_upcoming === 'object' && config.show_upcoming ? config.show_upcoming : {};
  return Object.fromEntries(UPCOMING_STAGES.map(({ value }) => [value, {
    public: stored[value]?.public === true, family: stored[value]?.family === true
  }]));
}

// --- Free changes (docs/KennelOS_Family_Free_Changes_Plan.md) --------------------

// The changes a family makes on their status page that she can let apply without
// her OK, each set apart for before pups are born and after.
export const FAMILY_CHANGE_KINDS = Object.freeze([
  { value: 'pref_sex', label: 'Sex' },
  { value: 'pref_breed', label: 'Breed' },
  { value: 'pref_purposes', label: 'Looking for' },
  { value: 'pref_colors', label: 'Colors' },
  { value: 'ready_timing', label: 'Ready to buy' },
  { value: 'listen', label: 'Parents' },
  { value: 'pause', label: 'Pausing their place' },
  { value: 'unpause', label: 'Ending a pause early' }
]);

// → { pref_sex: { before, after }, …, unpause: {…} }, all booleans (true = applies
// without her OK in that phase). Anything but `true` is false, today's behaviour.
export function familyChanges(config) {
  const stored = config && typeof config.family_changes === 'object' && config.family_changes ? config.family_changes : {};
  return Object.fromEntries(FAMILY_CHANGE_KINDS.map(({ value }) => [value, {
    before: stored[value]?.before === true, after: stored[value]?.after === true
  }]));
}

// The litter statuses that mean pups are on the ground: born and not yet closed.
export const PUPS_ON_GROUND_STATUSES = Object.freeze(['whelped', 'weaning', 'ready', 'sold']);

// Pups on the ground for this kennel: any live litter of it born and not yet
// closed. A litter kept off the waitlist (waitlist_off) doesn't count: nothing on
// it is offered through the list (plan Q2). `litters`: an array or a Map.
export function pupsOnGround(litters, kennelId) {
  const list = litters instanceof Map ? [...litters.values()] : (litters || []);
  return list.some((l) => l && !l.is_archived && !l.waitlist_off && l.kennel_id === kennelId && PUPS_ON_GROUND_STATUSES.includes(l.status));
}
// 'before' (no pups on the ground) or 'after'.
export const changePhase = (litters, kennelId) => (pupsOnGround(litters, kennelId) ? 'after' : 'before');

// Which changes this family may make without her OK right now: her settings for
// the phase, `after` whatever the litters say while they hold an open turn (the
// safety net), and ending a pause early only where she offers it at all.
// → { pref_sex: bool, …, listen, pause, unpause }
export function freeChanges(entry, { config = WAITLIST_CONFIG_DEFAULTS, phase = 'after', offers = [] } = {}) {
  const openTurn = offers.some((o) => !o.is_archived && o.entry_id === entry.id && o.outcome === 'open');
  const at = openTurn ? 'after' : phase;
  const grid = familyChanges(config);
  const out = Object.fromEntries(FAMILY_CHANGE_KINDS.map(({ value }) => [value, grid[value][at]]));
  if (!config.unpause_allowed) out.unpause = false;
  return out;
}

// The effective config for a kennel record (or null/undefined → all defaults).
// A null/blank stored value counts as "not set" so the default applies.
export function waitlistConfig(kennel) {
  const stored = (kennel && kennel.waitlist_config) || {};
  const out = { ...WAITLIST_CONFIG_DEFAULTS };
  for (const [k, v] of Object.entries(stored)) {
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  // auto_offer_on replaced the all-or-nothing auto_offer_next (2026-10-08). A kennel
  // saved with it on and never re-saved keeps every moment on.
  if (!Array.isArray(stored.auto_offer_on)) {
    out.auto_offer_on = stored.auto_offer_next === true ? WAITLIST_AUTO_OFFER_TRIGGER.map((t) => t.value) : [];
  }
  delete out.auto_offer_next;
  return out;
}

// One sentence for the pages: when the next family is offered by itself.
export function autoOfferSummary(config) {
  const on = WAITLIST_AUTO_OFFER_TRIGGER.filter((t) => autoOffers(config, t.value));
  if (!on.length) return 'When an offer closes, you offer the next family with "Offer to them".';
  if (on.length === WAITLIST_AUTO_OFFER_TRIGGER.length) return 'When an offer closes, the next family is offered automatically.';
  const words = { accepted: 'accepts a pup', passed: 'passes', no_response: 'lets the deadline pass', no_deposit: 'picks a pup but misses the deposit deadline', left: 'leaves the list' };
  const list = on.map((t) => words[t.value]);
  const joined = list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
  return `The next family is offered automatically when the family holding the turn ${joined}; otherwise you offer them with "Offer to them".`;
}

// How an offer closing with `outcome` counts for automatic offers: a no response on
// an offer whose family had picked a pup is the missed deposit, `no_deposit`.
export function closingTrigger(offer, outcome) {
  return outcome === 'no_response' && offer && offer.chosen_dog_id ? 'no_deposit' : outcome;
}

// Does this moment (`accepted` / `passed` / `no_response` / `no_deposit` / `left` /
// `restored`) offer the next family by itself? Off for every moment unless she
// turned it on (§4.6).
export function autoOffers(config, trigger) {
  return Boolean(config && Array.isArray(config.auto_offer_on) && config.auto_offer_on.includes(trigger));
}

// --- Small helpers -------------------------------------------------------------

const key = (s) => String(s ?? '').trim().toLowerCase();

// "Is there a value": treats null/undefined/'' (and NaN) as unset, but 0 as set —
// a program fee_override of 0 means WAIVED, not "use the normal fee".
const isSet = (v) => v !== null && v !== undefined && v !== '' && !Number.isNaN(v);

const programOf = (entry, programsById) =>
  (entry && entry.waitlist_program_id && programsById && programsById.get(entry.waitlist_program_id)) || null;

// The fee a family owes: the program's override when set (0 = waived), else the
// kennel's normal fee. null = no fee configured.
export function feeForEntry(config, program) {
  if (program && isSet(program.fee_override)) return Number(program.fee_override);
  return isSet(config.fee_amount) ? Number(config.fee_amount) : null;
}

export function isFeeWaived(config, program) {
  return feeForEntry(config, program) === 0;
}

// Pay-by date for a family approved on `approvedDate`, or null when the kennel sets
// no fee window (then nothing ever expires).
export function feeDueDate(approvedDate, config) {
  if (!approvedDate || !isSet(config.fee_due_days)) return null;
  return addOpenDays(approvedDate, Number(config.fee_due_days), businessDays(config));
}

// The weekdays she does business (0 = Sunday … 6 = Saturday): every day unless she
// unticked some. Every deadline worked out from her day counts (deposit, fee,
// "Ready now?", pickup changes, extras plans) counts only these (dateUtils.addOpenDays).
// Her closed (blackout) dates, any reason: valid YYYY-MM-DD, unique, in order.
// Dates more than CLOSED_DATES_KEPT_DAYS past are dropped (liveClosedDates).
export const CLOSED_DATES_KEPT_DAYS = 7;
export function closedDates(config) {
  const list = Array.isArray(config?.closed_dates) ? config.closed_dates : [];
  return [...new Set(list.filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
}
export const liveClosedDates = (dates, today) => dates.filter((d) => d >= addDaysToYMD(today, -CLOSED_DATES_KEPT_DAYS));

// Everything a deadline skips: her closed weekdays and her closed dates
// (dateUtils.addOpenDays takes it as its calendar).
export function businessDays(config) {
  return { weekdays: openDays(config), closed: closedDates(config) };
}

export function openDays(config) {
  const d = Array.isArray(config?.open_days) ? [...new Set(config.open_days.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort() : [];
  return d.length ? d : [...ALL_WEEKDAYS];
}

// The respond-by date for an offer made on `offeredDate` — the program's longer
// window when it sets one (§7), else the kennel's.
export function respondByDate(offeredDate, config, program) {
  const days = program && isSet(program.respond_days_override)
    ? Number(program.respond_days_override)
    : Number(config.respond_days);
  return addOpenDays(offeredDate, days, businessDays(config));
}

// --- Deadlines at a time of day (Waitlist Timers plan §4) ------------------------
// A row's deadline is `respond_by_date` + `respond_by_time` ('HH:MM', kennel time).
// No time is the end of that day (11:59 pm), as every deadline made before the
// hours model reads. Deadlines are compared as keys, 'YYYY-MM-DDTHH:MM', with
// '24:00' for no time; "now" is the kennel's { date, time } (dateUtils.kennelNow), or
// a bare date read as that day's 00:00, so an old caller never closes one early.

export const TURN_HOURS_MAX = 336; // two weeks
export const DEADLINE_STEP_MINUTES = 30; // hours deadlines round up to :00 / :30 (T3, the Worker runs on them)
export const isTimeOfDay = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
export const isDeadlineTime = (v) => isTimeOfDay(v) && Number(v.slice(3)) % DEADLINE_STEP_MINUTES === 0;
export const toMinutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const fromMinutes = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export const deadlineKey = (date, time) => (date ? `${date}T${isTimeOfDay(time) ? time : '24:00'}` : '');
export function nowKey(now) {
  if (!now) return '';
  if (typeof now === 'string') return `${now}T00:00`;
  return `${now.date}T${isTimeOfDay(now.time) ? now.time : '00:00'}`;
}
// Is a deadline (date + time) reached at `now`?
export const isPastDeadline = (date, time, now) => Boolean(date) && nowKey(now) >= deadlineKey(date, time);

// The turn's length in hours (T1, T6: a program's longer window counts its days as
// 24 hours each), or null when she counts turns in days.
export function turnHours(config, program) {
  if (!config || !isSet(config.turn_hours)) return null;
  if (program && isSet(program.respond_days_override)) return Number(program.respond_days_override) * 24;
  return Number(config.turn_hours);
}

// Her families' waking hours: { from, until } in minutes from midnight.
export function awakeHours(config) {
  const d = WAITLIST_CONFIG_DEFAULTS;
  let from = isDeadlineTime(config?.awake_from) ? config.awake_from : d.awake_from;
  let until = isDeadlineTime(config?.awake_until) ? config.awake_until : d.awake_until;
  if (toMinutes(from) >= toMinutes(until)) { from = d.awake_from; until = d.awake_until; }
  return { from: toMinutes(from), until: toMinutes(until) };
}

// `hours` from `at` ({ date, time }), counted only on open days (T5), rounded up to
// the half hour, and moved into waking hours: before them, to their start that day;
// after them, to their start on her next open day. → { date, time }. The Worker's
// serverMoves.hoursDeadline is a copy (a test pins the two).
export function hoursDeadline(at, hours, calendar, awake = { from: 8 * 60, until: 21 * 60 }) {
  const isOpen = (d) => addOpenDays(addDaysToYMD(d, -1), 1, calendar) === d;
  const nextOpen = (d) => addOpenDays(d, 1, calendar);
  let date = at.date;
  let m = isTimeOfDay(at.time) ? toMinutes(at.time) : awake.from;
  if (!isOpen(date)) { date = nextOpen(date); m = 0; }
  let left = Math.max(1, Math.round(Number(hours) || 0)) * 60;
  while (left > 1440 - m) { left -= 1440 - m; date = nextOpen(date); m = 0; }
  m += left;
  m = Math.ceil(m / DEADLINE_STEP_MINUTES) * DEADLINE_STEP_MINUTES;
  if (m < awake.from) m = awake.from;
  else if (m > awake.until) { date = nextOpen(date); m = awake.from; }
  return { date, time: fromMinutes(m) };
}

// The deadline for a turn offered at `at` ({ date, time }, the kennel's now; a bare
// date starts at her waking hours): the hours model when she set turn_hours, else
// respondByDate with no time. → { date, time }.
export function respondBy(at, config, program) {
  const start = typeof at === 'string' ? { date: at, time: null } : at;
  const hours = turnHours(config, program);
  if (hours == null) return { date: respondByDate(start.date, config, program), time: null };
  return hoursDeadline(start, hours, businessDays(config), awakeHours(config));
}

// How long a turn lasts, in words: '24 hours' or '3 days' (a program's longer
// window when it sets one).
export function turnLengthText(config, program) {
  const h = turnHours(config, program);
  if (h != null) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = program && isSet(program.respond_days_override) ? Number(program.respond_days_override) : Number(config.respond_days);
  return `${d} day${d === 1 ? '' : 's'}`;
}

// Every half hour of the day, 'HH:MM' (the time pickers).
export const HALF_HOURS = Object.freeze(Array.from({ length: 48 }, (_, i) => fromMinutes(i * 30)));

// When picks are planned to open on a litter (Waitlist Timers plan Phase 2): its
// accept-deposits day, at its own picks_open_time, else her usual one. → { date,
// time } (time null: no time set, the start of that day), or null with no date.
export function plannedOpening(litter, config) {
  if (!litter || !litter.accept_deposits_date) return null;
  const time = isTimeOfDay(litter.picks_open_time) ? litter.picks_open_time : (isTimeOfDay(config?.picks_open_time) ? config.picks_open_time : null);
  return { date: litter.accept_deposits_date, time };
}
// Has a planned opening come at `now` (the kennel's { date, time }, or a date)?
export const isOpeningDue = (opening, now) => Boolean(opening) && nowKey(now) >= `${opening.date}T${opening.time || '00:00'}`;

// 'HH:MM' → '7:00 pm' (her pages and the emails). '' for no time.
export function timeLabel(t) {
  if (!isTimeOfDay(t)) return '';
  const h = Number(t.slice(0, 2));
  return `${h % 12 || 12}:${t.slice(3)} ${h < 12 ? 'am' : 'pm'}`;
}
// A deadline for her pages: the date as `fmt` writes it, then the time when it has one.
// Who a line of a family's activity is from (waitlistActions.addFamilyActivity), read from
// its id so lines saved by any version count: 'you' (a sale she recorded, linked or
// cancelled: never news to her), 'kennelos' (what followed from something else, or the
// server's moves), else 'family'.
export function activityBy(m) {
  const id = String(m?.id || '');
  if (m?.from === 'breeder' || /^(side-sale-(?!cancel-)|sale-)/.test(id)) return 'you';
  if (m?.from === 'server' || /^(side-sale-cancel|prepass-turn|pick-released|turn-emptied)-/.test(id)) return 'kennelos';
  return 'family';
}
// The lines and messages she hasn't seen, her own actions left out.
export const unreadActivity = (entry) => (entry?.messages || []).filter((m) => !m.read && activityBy(m) !== 'you');

export const deadlineLabel = (date, time, fmt = (d) => d) => (date ? `${fmt(date)}${isTimeOfDay(time) ? `, ${timeLabel(time)}` : ''}` : '');

// The first day on or after `ymd` that she's open (her open days and closed
// dates): a deadline set by hand lands there, as respondByDate's do.
export function onOpenDay(ymd, config) {
  if (!ymd) return ymd;
  return addOpenDays(addDaysToYMD(ymd, -1), 1, businessDays(config));
}

// --- Position (Spec §6.1) -------------------------------------------------------

// The date an entry is ordered by: her manual override, else the fee date. A
// fee-waived entry is anchored at its approval date (§5.3); the fee-received action
// stamps fee_received_date with it, and approved_date stays as a last resort so an
// active entry always has an anchor.
export function anchorDate(entry) {
  return entry.position_anchor_date || entry.fee_received_date || entry.approved_date || '';
}

export function isMovedByBreeder(entry) {
  return Boolean(entry.position_anchor_date);
}

// Priority group: 0 = an `ahead` program, 1 = everyone else. A program applies
// while it's linked, archived or not — archiving a program must not silently
// reorder the families already in it.
function priorityGroup(entry, programsById) {
  const p = programOf(entry, programsById);
  return p && p.priority === 'ahead' ? 0 : 1;
}

// Total order: priority group, anchor date, then the moment the fee was recorded
// (fee_received_at — so two families who paid on the same day stay in the order
// they paid, never the order they applied), approved_date, created_at, then id so
// two identical rows can never swap places between renders. An entry with no
// fee_received_at (imported, or recorded before it existed) sorts first among its
// same-day peers.
const NO_ANCHOR = '9999-12-31';
export function compareEntries(a, b, programsById) {
  return (priorityGroup(a, programsById) - priorityGroup(b, programsById))
    // A record with no date at all (only a restore or a sync of a row written
    // elsewhere makes one) goes to the end of its group, never to #1.
    || (anchorDate(a) || NO_ANCHOR).localeCompare(anchorDate(b) || NO_ANCHOR)
    || (a.fee_received_at || '').localeCompare(b.fee_received_at || '')
    || (a.approved_date || '').localeCompare(b.approved_date || '')
    || (a.created_at || '').localeCompare(b.created_at || '')
    || String(a.id).localeCompare(String(b.id));
}

// Families she just put on the list, in the order SHE wants them (Kels's Add people,
// "the order they'll be added"): each one's changes so they sort that way among
// themselves. The moment the fee was recorded (fee_received_at) orders same-day
// families, so each is stamped a second after the one before. Only a family she
// put after someone who paid later needs a moved-by-breeder date: it takes that
// later date (position_anchor_date). Families already on the list are untouched.
// → [{ id, changes }]
export function chosenOrderChanges(entries, now = new Date()) {
  let floor = '';
  return entries.map((e, i) => {
    const own = e.fee_received_date || e.approved_date || '';
    const date = own < floor ? floor : own;
    floor = date;
    const changes = { fee_received_at: new Date(now.getTime() + i * 1000).toISOString() };
    if (date !== own) changes.position_anchor_date = date;
    return { id: e.id, changes };
  });
}

// Is this entry ON the list (the rolling list's members)?
export const isOnList = (entry) => Boolean(entry) && !entry.is_archived && entry.status === 'active';

// A family page only (E3, Waitlist Fixes Plan §3.3): a record that gives a family who
// bought before the waitlist (or outside it) a status page, never a place. Always
// `placed` (or, once they back out, `withdrawn`); it never ranks, holds no number and
// shows on no list, funnel, report, year review or Kels review. `listRecords` drops
// them for every reader that counts the waitlist's families.
export const isFamilyPageOnly = (entry) => Boolean(entry && entry.off_list);
export const listRecords = (entries) => (entries || []).filter((e) => !isFamilyPageOnly(e));

// The rolling list for ONE kennel, in order. Callers pass every entry; this keeps
// the active, non-archived ones for `kennelId`.
export function rankedList(entries, kennelId, programsById = new Map()) {
  return entries
    .filter((e) => isOnList(e) && e.kennel_id === kennelId)
    .sort((a, b) => compareEntries(a, b, programsById));
}

// --- Placed families, and "Pup selected" (Waitlist Fixes Plan §3.1) ----------------

const saleLookup = (sales) => (sales instanceof Map ? (id) => sales.get(id) : (id) => (sales || []).find((s) => s.id === id));
const dogLookup = (dogs) => (dogs instanceof Map ? (id) => dogs.get(id) : (id) => (dogs || []).find((d) => d.id === id));

// A family the list placed, for the reports and E1: a placed sale that wasn't undone
// by a back-out or a lost pup (cancelled or voided). A returned sale still was a
// placement. With the sale missing from `sales` (array or Map by id), its status says.
export function isPlacedFamily(entry, sales) {
  if (!entry || !entry.placed_sale_id) return false;
  const sale = saleLookup(sales)(entry.placed_sale_id);
  if (!sale) return entry.status === 'placed';
  return !['cancelled', 'voided'].includes(sale.status);
}

// "Pup selected" (E1, decided 2026-11-11): a placed family keeps its place and its
// number until the pup has safely gone home. True for a record that is `placed`,
// not archived, not a family page only (`off_list`), whose placed sale is still open
// (vocab.isOpenSale: not Delivered, returned, cancelled or voided) and whose pup
// hasn't gone (deceased, pet home, External or archived). A family placed through a
// side sale holds its place the same way. `sales` / `dogs`: arrays or Maps by id.
export function holdsPlace(entry, { sales, dogs } = {}) {
  if (!entry || entry.is_archived || entry.status !== 'placed' || entry.off_list || !entry.placed_sale_id) return false;
  const sale = saleLookup(sales)(entry.placed_sale_id);
  if (!isOpenSale(sale)) return false;
  const dog = dogLookup(dogs)(sale.dog_id);
  return !dog || (!dog.is_archived && !GONE_DOG_STATUSES.includes(dog.status));
}

// Bought out of order: placed by a side sale (a sale outside the turn order, linked to
// their record by side_entry_id), not by a pick on their turn. On the public list
// such a family keeps a plain row at their number, never "Pup selected", so other
// families can't see a sale was made out of order (owner, 2026-11-21). A side sale
// marked in order (`side_in_order`, sideSaleInOrder) is treated as a turn sale: an
// early sale with nobody waiting ahead of them (owner, 2026-11-22). `sales`: array
// or Map by id.
export function boughtOutOfOrder(entry, sales) {
  if (!entry || !entry.placed_sale_id) return false;
  const sale = saleLookup(sales)(entry.placed_sale_id);
  return Boolean(sale && sale.side_entry_id === entry.id && sale.side_in_order !== true);
}

// Is a side sale shown as a turn sale on the public list (`side_in_order`)? Set when
// it's recorded with no waiting family ahead of them (sideSaleInOrderAt), and hers to
// change either way on the family's page. Older sales without it: out of order.
export const sideSaleInOrder = (sale) => Boolean(sale && sale.side_entry_id && sale.side_in_order === true);

// Recording a side sale: is it in order? True when no family numbered ahead of them
// is still waiting (on the list, not paused on `today`). Families with a pup selected
// ahead don't count. `entries`: the kennel's records.
export function sideSaleInOrderAt(entry, entries, { kennelId, programsById = new Map(), today, config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  const ranked = rankedList(entries, kennelId ?? entry.kennel_id, programsById);
  const at = ranked.findIndex((e) => e.id === entry.id);
  if (at < 0) return false;
  return !ranked.slice(0, at).some((e) => !isPaused(e, today, config));
}

// The waitlist record a contact's "Waitlist page" opens (owner, 2026-11-15): one that
// isn't closed, else the most recent. Not closed: still in the pipeline
// (WAITLIST_OPEN_STATUSES), or placed with its sale still open (their sale, charges and
// requests live on that page). Several not closed: the most recent of them. Archived
// records count only when every one is archived. Most recent: created_at, else the
// applied date. `sales`: array or Map by id. → the entry, or null.
export function entryForContact(entries, sales) {
  const all = (entries || []).filter(Boolean);
  const live = all.filter((e) => !e.is_archived);
  const pool = live.length ? live : all;
  const open = (e) => WAITLIST_OPEN_STATUSES.includes(e.status) || (e.status === 'placed' && !!e.placed_sale_id && isOpenSale(saleLookup(sales)(e.placed_sale_id)));
  const when = (e) => e.created_at || e.applied_date || '';
  const newest = (list) => [...list].sort((a, b) => when(b).localeCompare(when(a)))[0] || null;
  const notClosed = pool.filter(open);
  return newest(notClosed.length ? notClosed : pool);
}

function requireSalesAndDogs(opts, who) {
  if (!opts || !(Array.isArray(opts.sales) || opts.sales instanceof Map) || !(Array.isArray(opts.dogs) || opts.dogs instanceof Map)) {
    throw new Error(`${who} needs the sales and dogs (a family with a pup selected keeps its number).`);
  }
}

// The list as it's NUMBERED: waiting families and families holding a place (Pup
// selected), in one order (compareEntries). `rankedList` stays waiting-only: the turn
// rules read it, and a family with a pup selected is never offered a turn.
// `{ sales, dogs }` are required.
export function numberedList(entries, kennelId, programsById = new Map(), { sales, dogs } = {}) {
  requireSalesAndDogs({ sales, dogs }, 'numberedList');
  return entries
    .filter((e) => e.kennel_id === kennelId && (isOnList(e) || holdsPlace(e, { sales, dogs })))
    .sort((a, b) => compareEntries(a, b, programsById));
}

// Map entryId → overall position (1-based) on that kennel's list, counting families
// with a pup selected (numberedList). Its size is the "of 7" total.
export function overallPositions(entries, kennelId, programsById = new Map(), { sales, dogs } = {}) {
  const out = new Map();
  numberedList(entries, kennelId, programsById, { sales, dogs }).forEach((e, i) => out.set(e.id, i + 1));
  return out;
}

// A family's place for what they want (decided 2026-10-10), shown on their status
// page under their overall number: for each matching answer they narrowed, their
// place among the families who'd take such a pup too, and, when they narrowed more
// than one, their place for all of them together. A family ahead counts when it
// wants the same or wider on that answer (it would take every pup this family
// would): sex (Either covers both), breed (blank covers any), purposes (the
// registrations they fit; none chosen covers all) and, only with color matching on,
// colors (none covers any; else theirs include all of these). Her use case: #49
// overall, but 30 of the 48 ahead want only females and this family wants a male.
export const PREF_PLACE_FIELDS = Object.freeze(['sex', 'breed', 'purposes', 'colors']);

// Which matching answers a family narrowed (an answer left open is not narrowed).
export function narrowedPrefFields(entry, config = WAITLIST_CONFIG_DEFAULTS) {
  return PREF_PLACE_FIELDS.filter((f) => {
    if (f === 'sex') return (entry.pref_sex || 'any') !== 'any';
    if (f === 'breed') return Boolean(key(entry.pref_breed));
    if (f === 'purposes') return Boolean(registrationsForPurposes(entry.pref_purposes));
    return Boolean(config.color_matching) && prefColorTokens(entry).length > 0;
  });
}

// Does `other` want the same as `mine`, or more, on one matching answer?
export function prefCovers(field, other, mine) {
  if (field === 'sex') {
    const o = other.pref_sex || 'any';
    return o === 'any' || o === (mine.pref_sex || 'any');
  }
  if (field === 'breed') return !key(other.pref_breed) || key(other.pref_breed) === key(mine.pref_breed);
  if (field === 'purposes') {
    const o = registrationsForPurposes(other.pref_purposes);
    if (!o) return true;
    const m = registrationsForPurposes(mine.pref_purposes);
    return Boolean(m) && m.every((r) => o.includes(r));
  }
  const o = prefColorTokens(other);
  if (!o.length) return true;
  const m = prefColorTokens(mine);
  return m.length > 0 && m.every((c) => o.includes(c));
}

// Map entryId → { all?, sex?, breed?, purposes?, colors? }: their 1-based place
// counting only the families ahead who cover that answer (`all`: every answer they
// narrowed). Only the answers they narrowed are present, and `all` only when they
// narrowed two or more (with one, it's the same number). Empty for a family whose
// answers are all open: their overall place says it.
export function prefPlaces(entries, kennelId, programsById = new Map(), config = WAITLIST_CONFIG_DEFAULTS, { sales, dogs } = {}) {
  const ranked = numberedList(entries, kennelId, programsById, { sales, dogs });
  const out = new Map();
  ranked.forEach((e, i) => {
    const fields = narrowedPrefFields(e, config);
    const places = {};
    if (fields.length > 1) places.all = 1;
    for (const f of fields) places[f] = 1;
    for (let j = 0; j < i; j++) {
      const covers = fields.filter((f) => prefCovers(f, ranked[j], e));
      for (const f of covers) places[f]++;
      if (fields.length > 1 && covers.length === fields.length) places.all++;
    }
    out.set(e.id, places);
  });
  return out;
}

// --- Availability + preference matching (Spec §0, §6.2) ------------------------

// Dog statuses of a pup that has left: died, or gone home (a pet home, or an
// outside dog now). A pup that came back is a puppy again before it's offered.
const GONE_DOG_STATUSES = ['deceased', 'pet_home', 'external_reference'];

// Dispositions that take a pup out of the offers: not decided yet (decision 10 of
// the KennelPort plan: an Undecided pup isn't for sale anywhere), kept back,
// already placed, or on a health hold (not sellable right now). Unset reads as
// undecided (vocab DISPOSITION), so only an Available pup is offered.
const UNOFFERED_DISPOSITIONS = ['undecided', 'keeping', 'placed', 'health_hold'];

// Is this pup still available to offer? Undecided (or unset), kept back (`keeping`),
// already placed, on a health hold, deceased or gone home, archived, or carrying a
// live Sale → no. A sale that was
// returned, cancelled or voided (vocab.RELEASED_SALE_STATUSES) frees the pup; any
// other non-archived sale (open OR delivered) means it's spoken for.
// Only an `available` disposition is offered: the breeder marks a pup Available
// once she's decided to sell it, and Kels's Tidy up asks about pups left unset.
// Every live sale takes the pup, a side sale still waiting on its deposit included
// (Unified Sale plan U8): a sale she records herself is never taken from her by a
// turn.
export function isPupAvailable(dog, sales = []) {
  if (!dog || dog.is_archived) return false;
  if (GONE_DOG_STATUSES.includes(dog.status)) return false;
  if (UNOFFERED_DISPOSITIONS.includes(dog.disposition || 'undecided')) return false;
  return !sales.some((s) => s.dog_id === dog.id && !s.is_archived && !RELEASED_SALE_STATUSES.includes(s.status));
}

// "Already Reserved" (E2, decided 2026-11-11): disposition Placed, not archived, not
// deceased and not gone home as External. Exactly the website's rule (siteExport:
// its puppies leave out deceased and External pups, and puppyStatus reads Placed as
// placed; a test keeps them in step). Never both available and reserved: Available
// and Placed are two values of one field.
// The registration a pup goes with, as family pages show it (owner's call,
// 2026-11-23): the one on its live sale (not archived, not returned, cancelled or
// voided; the newest if there's more than one) once it's sold, else the one it's
// planned for (Dog.intended_registration). null: undecided.
export function pupRegistrationOf(dog, sales = []) {
  if (!dog) return null;
  const sold = sales
    .filter((s) => s && s.dog_id === dog.id && !s.is_archived && !RELEASED_SALE_STATUSES.includes(s.status) && s.registration_type)
    .sort((a, b) => String(b.sale_date || b.created_at || '').localeCompare(String(a.sale_date || a.created_at || '')))[0];
  return sold?.registration_type || dog.intended_registration || null;
}

export const RESERVED_GONE_STATUSES = Object.freeze(['deceased', 'external_reference']);
export function isPupReserved(dog) {
  if (!dog || dog.is_archived || RESERVED_GONE_STATUSES.includes(dog.status)) return false;
  return dog.disposition === 'placed';
}

// --- Side sales (Side Sale Spec) -------------------------------------------------
// She sells a pup to a family on her list outside the turn order. A deposit-pending
// Sale carrying `side_entry_id`; never a waitlist_offers row, so no turn rule sees it.

// A side sale still waiting on its deposit.
export const isSideSalePending = (s) => Boolean(s) && Boolean(s.side_entry_id) && !s.is_archived && s.status === 'deposit_pending';

// This family's pending side sale, or null.
export function sideSaleOf(entry, sales = []) {
  return (entry && sales.find((s) => isSideSalePending(s) && s.side_entry_id === entry.id)) || null;
}

// Every live claim on a pup: its live sales (side or not) and open turn picks whose
// sale isn't among them. Two or more is a conflict she's warned about.
// → [{ kind: 'sale' | 'side' | 'pick', sale_id?, entry_id?, offer_id? }]
export function pupClaims(dogId, { sales = [], offers = [] } = {}) {
  const live = sales.filter((s) => s.dog_id === dogId && !s.is_archived && !RELEASED_SALE_STATUSES.includes(s.status));
  const ids = new Set(live.map((s) => s.id));
  const pickOf = (saleId) => offers.find((o) => !o.is_archived && o.outcome === 'open' && o.sale_id === saleId) || null;
  return [
    ...live.map((s) => {
      const pick = pickOf(s.id);
      if (isSideSalePending(s)) return { kind: 'side', sale_id: s.id, entry_id: s.side_entry_id };
      return pick ? { kind: 'pick', sale_id: s.id, entry_id: pick.entry_id, offer_id: pick.id } : { kind: 'sale', sale_id: s.id, entry_id: s.side_entry_id || null };
    }),
    ...offers.filter((o) => !o.is_archived && o.outcome === 'open' && o.chosen_dog_id === dogId && !(o.sale_id && ids.has(o.sale_id)))
      .map((o) => ({ kind: 'pick', entry_id: o.entry_id, offer_id: o.id }))
  ];
}

// The pups a side sale can't be made on: placed, gone (deceased, gone home, an
// outside dog now) or archived. Anything else she may sell, told what doesn't fit.
export function sideSaleBlocker(dog) {
  if (!dog) return 'That pup no longer exists.';
  if (dog.is_archived) return `${dog.call_name} is archived.`;
  if (dog.status === 'deceased') return `${dog.call_name} is recorded as deceased.`;
  if (dog.status === 'pet_home') return `${dog.call_name} has gone home.`;
  if (dog.status === 'external_reference') return `${dog.call_name} is an outside dog now.`;
  if ((dog.disposition || 'undecided') === 'placed') return `${dog.call_name} is already placed.`;
  return '';
}

// What doesn't fit a side sale of `dog` to `entry`, for her to read before she
// records it (each is allowed): the pup's disposition, the family's answers that
// rule it out (sex, breed, purposes, colors; via pupMatchesPrefs with the others
// opened), their pause or readiness hold, listen-only, and other live claims on it.
// → { disposition: null | 'undecided' | 'keeping' | 'health_hold', fields: [],
//      paused: bool, listening: bool, claims: [...] }
export function sideSaleIssues(entry, dog, litter, { sales = [], offers = [], today, config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  const disp = dog.disposition || 'undecided';
  const fields = WHELP_NOTE_FIELDS.filter((f) => {
    const only = Object.assign({ ...entry }, ...WHELP_NOTE_FIELDS.filter((g) => g !== f).map((g) => g.open));
    return !pupMatchesPrefs(only, dog, config);
  }).map((f) => f.why);
  return {
    disposition: disp === 'available' ? null : disp,
    fields,
    paused: isPaused(entry, today, config),
    listening: litter ? !isListeningFor(entry, litter) : false,
    claims: pupClaims(dog.id, { sales, offers })
  };
}

// The answers to write so a family's answers fit `dog` sold at `registration`
// ("Also update their answers to match"): only the fields that rule it out.
// sex → the pup's sex; breed → the pup's breed; purposes → theirs plus the first
// purpose that fits the registration; colors → none (any).
export function answersToFit(entry, dog, registration, fields = []) {
  const out = {};
  if (fields.includes('sex') && (dog.sex === 'male' || dog.sex === 'female')) out.pref_sex = dog.sex;
  if (fields.includes('breed')) out.pref_breed = dog.breed || '';
  if (fields.includes('purposes')) {
    const fit = PLACEMENT_PURPOSE.find((p) => p.registrations.includes(registration || dog.intended_registration));
    out.pref_purposes = fit ? [...new Set([...cleanPurposes(entry.pref_purposes), fit.value])] : [];
  }
  if (fields.includes('colors')) out.pref_colors = [];
  return out;
}

// --- A lost pup (Spec §16.11) ----------------------------------------------------
// A waitlist family whose pup is lost through no fault of theirs gets their place
// back. "Lost" is a sale VOIDED (the pup died or failed a health check before going
// home) or RETURNED for a health problem within the guarantee. Never a cancelled
// sale or a buyer's-choice return: the family backed out themselves.
export function restoresFamily(sale) {
  // A family who backed out and was refunded isn't put back in line by this.
  return isLostSale(sale) && !sale.is_archived && sale.end_reason !== 'buyer_backed_out';
}

// The waitlist family a lost sale belongs to, or null:
//  - { kind: 'placed', entry, offer }: they were placed with it (deposit in). `offer`
//    is the accepted offer for it (null on an entry placed some other way).
//  - { kind: 'picked', entry, offer }: they picked it and their turn is still open.
// A family page only (E3) is never put back in line (D8): to join the list they apply.
export function lostSaleFamily(sale, entries, offers) {
  if (!restoresFamily(sale)) return null;
  const live = (o) => !o.is_archived && o.sale_id === sale.id;
  const placed = entries.find((e) => !e.is_archived && e.status === 'placed' && e.placed_sale_id === sale.id && !isFamilyPageOnly(e));
  if (placed) {
    const offer = offers.find((o) => live(o) && o.entry_id === placed.id && o.outcome === 'accepted')
      || offers.find((o) => !o.is_archived && o.entry_id === placed.id && o.outcome === 'accepted' && o.chosen_dog_id === sale.dog_id)
      || null;
    return { kind: 'placed', entry: placed, offer };
  }
  const picked = offers.find((o) => live(o) && o.outcome === 'open' && o.chosen_dog_id);
  const entry = picked && entries.find((e) => e.id === picked.entry_id && !e.is_archived && e.status === 'active');
  return entry ? { kind: 'picked', entry, offer: picked } : null;
}

// Litters whose deposits were planned to open by `today` (Spec §16.8): born
// (not expected, sold or closed), `accept_deposits_date` on or before today,
// picks not open, at least one pup available. Today suggests Open picks for each;
// nothing opens by itself.
// `today` is a date or the kennel's { date, time }, or (litter) => either; with
// `configFor` (litter → its kennel's config) a planned time counts too: due from that
// time (Waitlist Timers plan Phase 2), else from the start of the day.
export function depositsDueLitters(litters, pups, sales, today, { configFor = null } = {}) {
  const nowOf = (l) => (typeof today === 'function' ? today(l) : today);
  return litters.filter((l) => !l.is_archived && !l.waitlist_off && ['whelped', 'weaning', 'ready'].includes(l.status)
    && l.accept_deposits_date && isOpeningDue(plannedOpening(l, configFor ? configFor(l) : null), nowOf(l)) && !l.picks_opened_date
    && pups.some((d) => d.litter_id === l.id && isPupAvailable(d, sales)));
}

// Is a family's place number hidden from them? Only during their turn (decided
// 2026-10-08; "It's your turn!" instead). Since 2026-10-10 a turn they passed on
// or let lapse hides nothing: their page shows their number and the public list
// shows their row as usual. The public list keeps the row of a family holding a
// turn, number and all, but shows "Currently deciding" for the name (publicList
// `deciding`), so a family waiting below can't tell whom to press.
// → null | { reason: 'turn' }
export function placeHidden(entry, offers = []) {
  return offers.some((o) => o.entry_id === entry.id && !o.is_archived && o.outcome === 'open') ? { reason: 'turn' } : null;
}

// "A litter you match was born" / "Review your preferences" (Spec §16.6, Q30, Q34).
// For a born litter whose picks aren't open yet, with pups available: each active
// family on its kennel's list, not paused or held, gets `match` when they're
// eligible now, else `review` when they'd be eligible with All litters and open
// answers, with `why`: what narrows them ('listen', then the matching answers that
// rule out some of these pups: 'sex', 'breed', 'purposes', 'colors'). Derived,
// nothing stored. → [{ entry, kind: 'match' | 'review', why: [] }]
export const WHELP_NOTE_FIELDS = Object.freeze([
  { why: 'sex', open: { pref_sex: 'any' } },
  { why: 'breed', open: { pref_breed: '' } },
  { why: 'purposes', open: { pref_purposes: [] } },
  { why: 'colors', open: { pref_colors: [] } }
]);
export function isWhelpNoteLitter(litter) {
  return Boolean(litter) && !litter.is_archived && !litter.waitlist_off && ['whelped', 'weaning', 'ready'].includes(litter.status) && !litter.picks_opened_date;
}
export function whelpNotes(entries, litter, pups, sales = [], { today, config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  if (!isWhelpNoteLitter(litter)) return [];
  const available = pups.filter((d) => d.litter_id === litter.id && isPupAvailable(d, sales));
  if (!available.length) return [];
  const out = [];
  for (const entry of entries) {
    if (entry.is_archived || entry.status !== 'active' || entry.kennel_id !== litter.kennel_id || isPaused(entry, today, config)) continue;
    if (eligiblePupsFor(entry, litter, available, sales, { today, config }).length) {
      out.push({ entry, kind: 'match', why: [] });
      continue;
    }
    const why = [];
    if (!isListeningFor(entry, litter)) why.push('listen');
    for (const f of WHELP_NOTE_FIELDS) {
      const narrowed = available.some((d) => !pupMatchesPrefs(entry, d, config) && pupMatchesPrefs({ ...entry, ...f.open }, d, config));
      if (narrowed) why.push(f.why);
    }
    // No one answer rules a pup out by itself (two together do): name each answer
    // that, on its own, rules out at least one of these pups.
    if (!why.length) {
      const only = (f) => Object.assign({ ...entry }, ...WHELP_NOTE_FIELDS.filter((g) => g !== f).map((g) => g.open));
      for (const f of WHELP_NOTE_FIELDS) if (available.some((d) => !pupMatchesPrefs(only(f), d, config))) why.push(f.why);
    }
    if (why.length) out.push({ entry, kind: 'review', why });
  }
  return out;
}

// The breeds a family can ask for on this kennel's list (decided 2026-10-06: a
// dropdown, never free text, so a misspelling or shorthand can't make a family
// match no pup). The breeds of the kennel's own non-archived dogs — what its pups
// are actually recorded as — plus the kennel's preferred breeds, deduped
// case-insensitively (a dog's spelling wins), sorted.
export function kennelBreeds(kennel, dogs = []) {
  if (!kennel) return [];
  const seen = new Map();
  const add = (raw) => {
    const b = String(raw ?? '').trim();
    if (b && !seen.has(key(b))) seen.set(key(b), b);
  };
  for (const d of dogs) if (!d.is_archived && d.kennel_id === kennel.id) add(d.breed);
  for (const b of kennel.preferred_breeds || []) add(b);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// The kennel's own spelling of `value` (case-insensitive, trimmed), or null when
// it isn't one of `breeds`. Blank → '' (any breed).
export function resolveBreed(value, breeds) {
  const k = key(value);
  if (!k) return '';
  return breeds.find((b) => key(b) === k) || null;
}

// The family's listed colors as an array of lowercase tokens. Stored as an array,
// but tolerate a comma-separated string (CSV import / hand entry).
export function prefColorTokens(entry) {
  const raw = entry.pref_colors;
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  return list.map(key).filter(Boolean);
}

// Does one pup match one family's preferences? Each unset preference matches
// anything, and so does an unset fact on the pup (a pup with no intended registration
// or no breed recorded matches any).
export function pupMatchesPrefs(entry, dog, config = WAITLIST_CONFIG_DEFAULTS) {
  const sex = entry.pref_sex || 'any';
  if (sex !== 'any' && dog.sex !== sex) return false;

  // Breed (Spec §0): a full preference, case-insensitive + trimmed like every
  // other free-text match in the app.
  if (key(entry.pref_breed) && key(dog.breed) && key(entry.pref_breed) !== key(dog.breed)) return false;

  // Purposes (vocab PLACEMENT_PURPOSE): the pup's intended registration must be
  // one the family's purposes fit (pet → Limited/None, show → Full, …).
  const accepted = registrationsForPurposes(entry.pref_purposes);
  if (accepted && dog.intended_registration && !accepted.includes(dog.intended_registration)) return false;

  // Color decides eligibility only when she's turned it on (Q4). Then any one of
  // the family's colors appearing in the pup's color_markings is a match.
  if (config.color_matching) {
    const wanted = prefColorTokens(entry);
    if (wanted.length) {
      const markings = key(dog.color_markings);
      if (!wanted.some((c) => markings.includes(c))) return false;
    }
  }
  return true;
}

// --- Eligibility (Spec §6.2, §6.3) ---------------------------------------------

// Her own pause (paused_until, inclusive).
export function isManuallyPaused(entry, today) {
  return Boolean(entry.paused_until) && entry.paused_until >= today;
}

// The readiness hold (Spec §15.8): a family who said they won't be ready to buy
// ASAP isn't offered pups until `hold_months` after their fee was received
// (or, with no fee, after approval). DERIVED, never stored: change their answer, or
// record the fee, and the date follows. Returns the YYYY-MM-DD they're back in
// contention, or null for no hold (ASAP / not answered / no anchor date yet).
export function readyFromDate(entry) {
  const months = WAITLIST_READY_TIMING.find((t) => t.value === entry.ready_timing)?.hold_months || 0;
  const anchor = entry.fee_received_date || entry.approved_date;
  return months && anchor ? addMonthsToYMD(anchor, months) : null;
}

// "Ready now?" (Spec §16.7): when a readiness hold ends, the family is asked. It
// applies only to a list that's online, and only to holds ending while it is (both
// decided 2026-10-08), so an offline list, and a hold that ended before she put the
// list online, keep the plain rule: the hold ends on its date. `ready_check` on the
// entry (private) holds their answer, or `ask_from` when she undid a removal for no
// answer (the window starts again). Pure: entry + config + today.
// → null | { asked, answer_by, answer: 'yes' | 'no' | null }
export function readyCheck(entry, today, config) {
  if (!config || config.online !== true || !config.online_since) return null;
  const from = readyFromDate(entry);
  if (!from || today < from || from < config.online_since) return null;
  const rc = entry.ready_check || {};
  const asked = rc.ask_from && rc.ask_from > from ? rc.ask_from : from;
  const days = Math.max(1, Number(config.ready_answer_days) || WAITLIST_CONFIG_DEFAULTS.ready_answer_days);
  return {
    asked,
    answer_by: config.ready_no_answer === 'remove_after' ? addOpenDays(asked, days, businessDays(config)) : null,
    answer: rc.answer === 'yes' || rc.answer === 'no' ? rc.answer : null
  };
}

// Unanswered past her window under remove_after: her device removes them
// (removed_reason 'no_ready_answer', with the 7-day undo).
export function readyCheckLapsed(entry, today, config) {
  const rc = entry.status === 'active' && readyCheck(entry, today, config);
  return Boolean(rc && !rc.answer && rc.answer_by && today > rc.answer_by);
}

// Unanswered for longer than ready_answer_days under keep_paused: Today lists them.
export function readyCheckOverdue(entry, today, config) {
  const rc = entry.status === 'active' && readyCheck(entry, today, config);
  if (!rc || rc.answer || config.ready_no_answer !== 'keep_paused') return false;
  return today > addOpenDays(rc.asked, Math.max(1, Number(config.ready_answer_days) || WAITLIST_CONFIG_DEFAULTS.ready_answer_days), businessDays(config));
}

// The readiness hold: before readyFromDate, and after it while "Ready now?" is
// unanswered (unless she chose to unpause as normal), or answered No with their
// pause request still waiting for her. Without `config` (or offline), the plain rule.
export function isReadyHeld(entry, today, config = null) {
  const from = readyFromDate(entry);
  if (!from) return false;
  if (today < from) return true;
  const rc = readyCheck(entry, today, config);
  if (!rc || rc.answer === 'yes') return false;
  if (rc.answer === 'no') return Boolean(entry.pause_request && !entry.pause_request.decided);
  return config.ready_no_answer !== 'unpause';
}

// Paused for any reason: her own pause or the readiness hold. Both mean the same
// thing everywhere (decided 2026-10-06): no offers, so no passes to use up; their
// place is kept; and they're left off the public list with their number skipped.
export function isPaused(entry, today, config = null) {
  return isManuallyPaused(entry, today) || isReadyHeld(entry, today, config);
}

// When a paused family's pause ends, for the public list's "Skipped until …": her
// own pause's paused_until, or the readiness hold's readyFromDate (the later when
// both apply). Null when not paused, or when the hold has no end date yet ("Ready
// now?" unanswered, or answered No with their pause request waiting for her).
export function pausedUntil(entry, today, config = null) {
  const dates = [];
  if (isManuallyPaused(entry, today)) dates.push(entry.paused_until);
  if (isReadyHeld(entry, today, config)) {
    const from = readyFromDate(entry);
    if (!(from && today < from)) return null;
    dates.push(from);
  }
  return dates.length ? dates.sort().at(-1) : null;
}

// Is the family listening for this litter? Everyone is, unless they've chosen
// listen-only. `selected`: only litters by a sire OR out of a dam they picked.
// `except` (Spec §16.3): every litter but one by a sire OR out of a dam they
// listed. They pick parent dogs, never litters or pairings: which litters (and
// upcoming pairings) that covers is derived from the litter's own sire_id/dam_id.
export function isListeningFor(entry, litter) {
  const mode = entry.listen_mode || 'all';
  if (mode === 'all') return true;
  const hit = (Boolean(litter.sire_id) && (entry.listen_sire_ids || []).includes(litter.sire_id))
    || (Boolean(litter.dam_id) && (entry.listen_dam_ids || []).includes(litter.dam_id));
  return mode === 'except' ? !hit : hit;
}

// Is this a listen-only choice (anything but All litters)? An `except` with no
// parents listed skips nothing, so it counts as All.
export function isListenOnly(entry) {
  const mode = entry.listen_mode || 'all';
  if (mode === 'except') return Boolean((entry.listen_sire_ids || []).length || (entry.listen_dam_ids || []).length);
  return mode !== 'all';
}

// The litter and pairing statuses whose parents count as "live" for listen-only.
export const LISTEN_LIVE_LITTER = ['expected', 'whelped', 'weaning', 'ready'];
export const LISTEN_LIVE_PAIRING = ['planned', 'bred', 'confirmed_pregnant'];

// A litter the waitlist shows (one rule for the engine, the projection, Today and the
// waitlist pages): a live stage (LISTEN_LIVE_LITTER), not archived, this kennel, and
// not kept off the waitlist (`waitlist_off`, E3: sold before she used the list).
// `kennel`: the kennel or its id (null: any kennel).
export function isWaitlistLitter(litter, kennel = null) {
  const kid = kennel && typeof kennel === 'object' ? kennel.id : kennel;
  return Boolean(litter) && !litter.is_archived && !litter.waitlist_off && LISTEN_LIVE_LITTER.includes(litter.status) && (!kid || litter.kennel_id === kid);
}

// A litter whose picks are open, as every turn rule reads it: a `waitlist_off` litter
// never is, even with a stale picks date.
export const isPicksOpen = (litter) => Boolean(litter) && !litter.is_archived && !litter.waitlist_off && Boolean(litter.picks_opened_date);

// --- Family pages without the list (E3, Waitlist Fixes Plan §3.3) -------------------

// Why a sale can't be given a family page, or '' when it can: it has ended, it has no
// buyer, or another live record already claims it (its placed sale, or a pick on an
// open turn or a side sale). `entries`: the kennel's records.
export function familyPageBlocker(sale, entries = [], offers = []) {
  if (!sale || sale.is_archived) return 'That sale no longer exists.';
  if (RELEASED_SALE_STATUSES.includes(sale.status)) return 'That sale has ended (cancelled, voided or returned).';
  if (!sale.buyer_contact_id) return 'That sale has no buyer.';
  if (entries.some((e) => !e.is_archived && e.placed_sale_id === sale.id && ['placed', 'withdrawn'].includes(e.status) && (e.status === 'placed' || e.off_list))) {
    return 'That family already has a status page for this sale.';
  }
  if (sale.side_entry_id && entries.some((e) => e.id === sale.side_entry_id && !e.is_archived)) return 'That sale is a side sale to a family on your list.';
  if (offers.some((o) => !o.is_archived && o.outcome === 'open' && o.sale_id === sale.id)) return 'That sale is a pick on a family\'s turn.';
  return '';
}

// What "Non-Waitlist Sales…" would do on a litter, for her to read first:
// `rows` each pup with a live sale and a buyer ({ dog, sale, blocker }: blocker '' =
// a family page is made), `unsold` each pup with no live sale (a pup that has gone
// home without one isn't listed). Pups in name order.
export function familyPagePlan(litter, { pups = [], sales = [], entries = [], offers = [] } = {}) {
  const mine = pups.filter((d) => d.litter_id === litter.id && !d.is_archived)
    .sort((a, b) => String(a.call_name || '').localeCompare(String(b.call_name || '')));
  const rows = [];
  const unsold = [];
  for (const dog of mine) {
    const sale = sales.find((x) => x.dog_id === dog.id && !x.is_archived && !RELEASED_SALE_STATUSES.includes(x.status) && x.buyer_contact_id);
    if (sale) rows.push({ dog, sale, blocker: familyPageBlocker(sale, entries, offers) });
    else if (!sales.some((x) => x.dog_id === dog.id && !x.is_archived && !RELEASED_SALE_STATUSES.includes(x.status))) unsold.push(dog);
  }
  return { rows, unsold };
}
export const waitlistLitters = (kennel, litters) => (litters || []).filter((l) => isWaitlistLitter(l, kennel));

// A born litter with no pup left to offer: every pup gone, kept, reserved, on a health
// hold or sold (a released sale frees it). A held pup she later marks Available is
// offered when picks open. Undecided pups, or none recorded yet, keep it. Derived.
const SPOKEN_FOR_DISPOSITIONS = ['keeping', 'placed', 'health_hold'];
export function isLitterSpokenFor(litter, dogs = [], sales = []) {
  if (!litter || litter.status === 'expected') return false;
  const pups = dogs.filter((d) => d.litter_id === litter.id && !d.is_archived);
  if (!pups.length) return false;
  const sold = (d) => sales.some((s) => s.dog_id === d.id && !s.is_archived && !RELEASED_SALE_STATUSES.includes(s.status));
  return pups.every((d) => GONE_DOG_STATUSES.includes(d.status) || SPOKEN_FOR_DISPOSITIONS.includes(d.disposition) || sold(d));
}

// What a kennel has coming before picks open (Spec §16.4), one item per future
// litter: a pairing with no litter yet, an `expected` litter (shown with its
// pairing, decided 2026-10-08), or a whelped litter whose picks aren't open and
// that still may have a pup to offer (isLitterSpokenFor; pass `dogs` and `sales`).
// Every stage, unfiltered: the projection applies her switches (showUpcoming).
// → [{ id, kind: 'planned_pairing' | 'pairing' | 'early_litter', stage, pairing,
//      litter, pairing_id, litter_id, sire_id, dam_id }]. `id` is the pairing's id
// when there is one (so "Not this litter" on it carries over to its litter),
// else the litter's; an early litter is always its litter's id.
export function upcomingItems(kennel, { litters = [], pairings = [], dogs = [], sales = [] } = {}) {
  const own = (x) => !x.is_archived && x.kennel_id === kennel.id;
  const pairingsById = new Map(pairings.map((p) => [p.id, p]));
  const hasLitter = new Set(litters.filter((l) => !l.is_archived && l.pairing_id).map((l) => l.pairing_id));
  const out = [];
  for (const l of litters.filter((x) => own(x) && isWaitlistLitter(x) && !x.picks_opened_date && !isLitterSpokenFor(x, dogs, sales))) {
    const pairing = (l.pairing_id && pairingsById.get(l.pairing_id)) || null;
    const early = l.status !== 'expected';
    out.push({
      id: early ? l.id : (l.pairing_id || l.id), kind: early ? 'early_litter' : 'pairing', stage: early ? 'early_litters' : 'pairings',
      pairing, litter: l, pairing_id: l.pairing_id || null, litter_id: l.id, sire_id: l.sire_id || null, dam_id: l.dam_id || null
    });
  }
  for (const p of pairings.filter((x) => own(x) && LISTEN_LIVE_PAIRING.includes(x.status) && !hasLitter.has(x.id))) {
    const planned = p.status === 'planned';
    out.push({
      id: p.id, kind: planned ? 'planned_pairing' : 'pairing', stage: planned ? 'planned_pairings' : 'pairings',
      pairing: p, litter: null, pairing_id: p.id, litter_id: null, sire_id: p.sire_id || null, dam_id: p.dam_id || null
    });
  }
  const order = { early_litter: 0, pairing: 1, planned_pairing: 2 };
  const when = (x) => x.litter?.whelp_date || x.pairing?.expected_due_date || x.pairing?.planned_date || '9999';
  return out.sort((a, b) => order[a.kind] - order[b.kind] || when(a).localeCompare(when(b)) || String(a.id).localeCompare(String(b.id)));
}

// Her planned heats (Spec §16.4): each future-dated `heat_cycle` event (starting
// after `today`) of an active breeding female of this kennel, as the MONTH it's
// expected (`YYYY-MM`), never the day. One per dam per month; soonest first.
// → [{ id, kind: 'planned_heat', stage: 'planned_heats', dam_id, month }]; `id` is
// the event's id.
export function plannedHeats(kennel, { dogs = [], events = [], today } = {}) {
  const dams = new Map(dogs.filter((d) => !d.is_archived && d.kennel_id === kennel.id && d.sex === 'female' && d.status === 'active_breeding').map((d) => [d.id, d]));
  const seen = new Set();
  const out = [];
  const heats = events
    .filter((ev) => ev.event_type === 'heat_cycle' && ev.subject_type === 'dog' && !ev.is_archived && dams.has(ev.subject_id)
      && /^\d{4}-\d{2}-\d{2}$/.test(String(ev.event_date || '')) && ev.event_date > today)
    .sort((a, b) => a.event_date.localeCompare(b.event_date) || String(a.id).localeCompare(String(b.id)));
  for (const ev of heats) {
    const month = ev.event_date.slice(0, 7);
    const key = `${ev.subject_id}|${month}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: ev.id, kind: 'planned_heat', stage: 'planned_heats', dam_id: ev.subject_id, month });
  }
  return out;
}

// The parent dogs a family can pick for listen-only (Spec §15.7 item 1): this
// kennel's active breeding dogs of that sex, plus any parent of one of its live
// litters or upcoming pairings (an outside stud included), plus anything already
// in `selected` (so a retired dog a family picked never silently drops off).
// Her Edit form and the status page (W2 step 5) offer exactly these.
// → { sires: [dog], dams: [dog] }, each sorted by call name.
export function listenParentChoices(kennel, { dogs = [], litters = [], pairings = [], selectedSires = [], selectedDams = [] } = {}) {
  const live = (side) => new Set([
    ...waitlistLitters(kennel, litters).map((l) => l[side]),
    ...pairings.filter((p) => !p.is_archived && p.kennel_id === kennel.id && LISTEN_LIVE_PAIRING.includes(p.status)).map((p) => p[side])
  ].filter(Boolean));
  const pick = (sex, side, selected) => {
    const parents = live(side);
    return dogs
      .filter((d) => selected.includes(d.id) || (!d.is_archived && (parents.has(d.id)
        || (d.kennel_id === kennel.id && d.status === 'active_breeding' && d.sex === sex))))
      .sort((a, b) => (a.call_name || '').localeCompare(b.call_name || '') || String(a.id).localeCompare(String(b.id)));
  };
  return { sires: pick('male', 'sire_id', selectedSires), dams: pick('female', 'dam_id', selectedDams) };
}

// Is a family's own listen-only change wider or narrower (Spec §15.7 item 6,
// §16.3)? Wider (more `selected` parents, fewer `except` parents, or back to All
// litters) applies at once; narrower (leaving All, dropping a `selected` parent,
// adding an `except` one, or switching between `selected` and `except`) is a
// request she approves. An `except` with nobody listed is All.
// `next` is { listen_mode, listen_sire_ids, listen_dam_ids }. → 'same' | 'wider' | 'narrower'
export function listenChangeKind(entry, next) {
  const mode = (x) => (isListenOnly(x) ? x.listen_mode : 'all');
  const ids = (x) => new Set([...(x.listen_sire_ids || []).map((id) => `s:${id}`), ...(x.listen_dam_ids || []).map((id) => `d:${id}`)]);
  const [a, b] = [mode(entry), mode(next)];
  if (b === 'all') return a === 'all' ? 'same' : 'wider';
  if (a !== b) return 'narrower';
  const [before, after] = [ids(entry), ids(next)];
  const lost = [...before].some((x) => !after.has(x));
  const gained = [...after].some((x) => !before.has(x));
  if (b === 'except') return gained ? 'narrower' : lost ? 'wider' : 'same';
  return lost ? 'narrower' : gained ? 'wider' : 'same';
}

// The pups in `litter` this family could be offered right now: [] when the family
// isn't eligible at all. `pups` may be every dog — only this litter's are used.
export function eligiblePupsFor(entry, litter, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  if (!isOnList(entry) || entry.kennel_id !== litter.kennel_id) return [];
  if (isPaused(entry, today, config)) return [];
  // A family buying a pup through a side sale isn't offered turns meanwhile.
  if (sideSaleOf(entry, sales)) return [];
  if (!isListeningFor(entry, litter)) return [];
  return pups.filter((d) => d.litter_id === litter.id && isPupAvailable(d, sales) && pupMatchesPrefs(entry, d, config));
}

// The litter's queue: every eligible family in list order, each with the pups
// available to them and their position FOR THIS LITTER (the number the status
// page shows, §6.1).
export function litterQueue(entries, litter, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map() } = {}) {
  const queue = [];
  for (const entry of rankedList(entries, litter.kennel_id, programsById)) {
    const eligibleDogs = eligiblePupsFor(entry, litter, pups, sales, { today, config });
    if (eligibleDogs.length) queue.push({ entry, eligibleDogs, litterPosition: queue.length + 1 });
  }
  return queue;
}

// Offers that have already used a family's turn on a litter. A voided offer
// doesn't (she cancelled it), so that family can be offered again.
const SPENT_OUTCOMES = ['open', 'accepted', 'passed', 'no_response'];
// A turn on a litter is spent by those outcomes, or by backing out of the pup it gave
// them (Family Requests plan §7): never a pass, but that litter isn't offered again
// unless she offers it by hand.
const spentOffer = (o) => SPENT_OUTCOMES.includes(o.outcome) || Boolean(o.backed_out_date);

export function hasOpenOffer(offers, litterId) {
  return offers.some((o) => !o.is_archived && o.litter_id === litterId && o.outcome === 'open' && !isHeldPick(o));
}

// An open offer whose family has picked a pup but hasn't sent the deposit yet
// (Spec §6.5). The pick is held by a deposit-pending Sale (offer.sale_id); the
// offer only becomes `accepted`, and the turn only moves on, once the deposit is in.
export const isAwaitingDeposit = (o) => Boolean(o) && o.outcome === 'open' && Boolean(o.chosen_dog_id);

// A turn with no pup left in it (Spec §6.4: "a turn that reaches them with no pup
// matching their preferences" is never a pass). `rows`: the turn's rows. True when
// some row is open, no open row holds a pick waiting on its deposit, and none of the
// pups its open rows listed (`eligible_dog_ids`) is still available. Her keeping the
// pup, a Health hold, a death, another sale or another family's deposit all end a
// turn this way (waitlistActions.endEmptiedTurns), and a pass recorded on it never
// counts (recordOutcome).
export function turnIsEmpty(rows, pups, sales = []) {
  const open = (rows || []).filter((o) => !o.is_archived && o.outcome === 'open');
  if (!open.length || open.some(isAwaitingDeposit)) return false;
  const byId = new Map((pups || []).map((d) => [d.id, d]));
  return !open.some((o) => (o.eligible_dog_ids || []).some((id) => {
    const d = byId.get(id);
    return d && d.litter_id === o.litter_id && isPupAvailable(d, sales);
  }));
}

// The kennel's open turns with no pup left in them (turnIsEmpty), in openTurns' shape.
export function emptiedTurns(offers, pups, sales, kennelId) {
  return openTurns(offers, kennelId, { includeHeld: true }).filter((t) => turnIsEmpty(t.offers, pups, sales));
}

// The pups a family could switch their pick to: this litter's available pups that
// match their preferences, other than the one they hold now. Ignores list status on
// purpose — after the deposit the family is `placed`, and a switch is still allowed
// until the next family has been offered (see canSwitchAcceptedPick).
export function switchablePups(entry, litter, pups, sales, { currentDogId = null, config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  return pups.filter((d) => d.litter_id === litter.id && d.id !== currentDogId
    && isPupAvailable(d, sales) && pupMatchesPrefs(entry, d, config));
}

// An ACCEPTED offer's pup can still be switched while nobody else has been offered
// a turn since (Spec §6.5; kennel-wide since turns, §16.1, because a later turn may
// have listed this litter's pups). An offer made later and then voided doesn't
// count — the turn never really moved on. `offers` are the kennel's.
// With turns at the same time (`config.turns_at_once`, and `pups` given), only a later
// turn that listed a pup in one of this offer's groups (pupGroups) stops it: a boy
// turn offered after a girl family's deposit leaves their girls alone.
export function canSwitchAcceptedPick(offer, offers, { pups = null, config = null } = {}) {
  if (!offer || offer.outcome !== 'accepted' || !offer.chosen_dog_id) return false;
  const byGroup = Boolean(config && config.turns_at_once && pups);
  const mine = byGroup ? groupsOfDogIds([...(offer.eligible_dog_ids || []), offer.chosen_dog_id], pups) : null;
  return !offers.some((o) => o.id !== offer.id && !o.is_archived && turnIdOf(o) !== turnIdOf(offer)
    && (o.kennel_id ? o.kennel_id === offer.kennel_id : o.litter_id === offer.litter_id)
    && o.outcome !== 'voided' && (o.created_at || '') > (offer.created_at || '')
    && (!byGroup || groupsOfDogIds([...(o.eligible_dog_ids || []), ...(o.chosen_dog_id ? [o.chosen_dog_id] : [])], pups).some((g) => mine.includes(g))));
}

// Can this closed pass / no response be undone (Spec §6.4)? The family must still be
// on the list, or removed by THIS pass's second-pass removal within the undo window.
// Returns '' when it can, else the reason it can't.
export function undoPassBlocker(offer, entry, today) {
  if (!offer || !['passed', 'no_response'].includes(offer.outcome)) return 'Only a pass or a no response can be undone.';
  if (!entry) return 'That family no longer exists.';
  if (entry.is_archived) return 'That family\'s entry is archived.';
  if (entry.status === 'active') return '';
  if (entry.status === 'removed' && entry.removed_reason === 'second_pass') {
    return canUndoRemoval(entry, today) ? '' : 'Their removal can no longer be undone.';
  }
  return 'They\'re no longer on the list.';
}

// Who's next for this litter (Spec §6.5, sequential picks): the first family in
// the litter queue whose turn on this litter hasn't been spent. Returns null when
// an offer is already open on the litter (one at a time), or nobody is left.
// Skipped families (paused, listen-only, no matching pup) have nothing recorded
// against them — they simply aren't in the queue.
// Has this family already used its turn on this litter (an offer that wasn't voided)?
export function turnSpent(offers, litterId, entryId) {
  return offers.some((o) => !o.is_archived && o.litter_id === litterId && o.entry_id === entryId && spentOffer(o));
}

export function nextFamilyForLitter(entries, offers, litter, pups, sales, opts = {}) {
  if (hasOpenOffer(offers, litter.id)) return null;
  const spent = new Set(
    offers.filter((o) => !o.is_archived && o.litter_id === litter.id && spentOffer(o)).map((o) => o.entry_id)
  );
  return litterQueue(entries, litter, pups, sales, opts).find((q) => !spent.has(q.entry.id)) || null;
}

// --- Pass reasons and "Not this litter" (Spec §16.2, §16.5) ----------------------
// A family passing on their status page (a whole turn, or a litter ahead of time)
// picks one of her reasons, and is shown that reason's message. Her own recorded
// passes and no response carry none (decided 2026-10-08).

export const PASS_REASON_TEXT_MAX = 200;
export const DEFAULT_PASS_REASONS = Object.freeze([
  { id: 'timing', label: 'The timing isn\'t right for us', message: 'Thank you for letting us know. You keep your place for future litters.' },
  { id: 'finances', label: 'Financial reasons', message: 'We appreciate your feedback. Please contact us if you\'d like to discuss options for payment plans on your next turn.' },
  { id: 'fit', label: 'These pups aren\'t the right fit for us', message: 'Thank you for letting us know. You keep your place for future litters.' }
]);
export const OTHER_PASS_REASON = Object.freeze({ id: 'other', label: 'Other', message: 'Thank you for letting us know. You keep your place for future litters.' });

// Her reasons, as families see them: [{ id, label, message }] (stored ones that
// have a label, else the defaults), plus Other when it's on.
export function passReasons(config) {
  const stored = Array.isArray(config?.pass_reasons) ? config.pass_reasons : null;
  const list = (stored || DEFAULT_PASS_REASONS)
    .filter((r) => r && r.id && String(r.label || '').trim() && r.id !== 'other')
    .map((r) => ({ id: String(r.id), label: String(r.label).trim(), message: String(r.message || '').trim() }));
  return config?.pass_other === false ? list : [...list, { ...OTHER_PASS_REASON }];
}

// A family's chosen reason, checked against her list: { id, label, text } or null.
// "Other" needs its text.
export function passReasonOf(config, choice) {
  if (!choice || typeof choice !== 'object') return null;
  const r = passReasons(config).find((x) => x.id === choice.id);
  if (!r) return null;
  const text = String(choice.text ?? '').trim().slice(0, PASS_REASON_TEXT_MAX);
  if (r.id === 'other' && !text) return null;
  return { id: r.id, label: r.label, text: r.id === 'other' ? text : '' };
}

// The family's "Not this litter" for this litter (or for the pairing it was born
// of: a pass made on an upcoming pairing carries over, §16.4), or null.
export function prepassFor(entry, litter) {
  return (entry.prepasses || []).find((p) => (p.litter_id && p.litter_id === litter.id)
    || (p.pairing_id && litter.pairing_id && p.pairing_id === litter.pairing_id)) || null;
}

// What she can record "Not this litter" on for a family (Spec §16.2, on their behalf):
// the waitlist's litters (isWaitlistLitter) that aren't in their open turn, they
// haven't had their turn on, they listen for and haven't passed on yet; and pairings
// still to come (LISTEN_LIVE_PAIRING, no litter yet) they listen for.
// → { litters: [litter], pairings: [pairing] }
export function prepassTargets(entry, { litters = [], pairings = [], offers = [] } = {}) {
  const passed = (id) => (entry.prepasses || []).some((p) => p.pairing_id === id);
  return {
    litters: litters.filter((l) => isWaitlistLitter(l, entry.kennel_id)
      && !offers.some((o) => o.litter_id === l.id && o.entry_id === entry.id && o.outcome === 'open' && !o.is_archived)
      && !turnSpent(offers, l.id, entry.id) && isListeningFor(entry, l) && !prepassFor(entry, l)),
    pairings: pairings.filter((p) => p && !p.is_archived && p.kennel_id === entry.kennel_id && LISTEN_LIVE_PAIRING.includes(p.status)
      && !litters.some((l) => !l.is_archived && l.pairing_id === p.id) && isListeningFor(entry, p) && !passed(p.id))
  };
}

// A row written when a family's "Not this litter" was used up by their turn (the
// actions' recordPrepassed): closed by their own instruction, not by a pass she
// recorded. Read from its note, the only mark it has.
export const PREPASSED_NOTE = 'Passed ahead of time on ';
export const isPrepassedRow = (o) => Boolean(o) && o.outcome === 'passed' && String(o.notes || '').startsWith(PREPASSED_NOTE);

// Split a turn's litters ([{ litter, eligibleDogs }]) into the ones to offer and
// the ones the family already passed on ahead of time (each with its prepass).
// Nothing counts until the turn comes (§16.2): the caller records the prepassed
// ones as passed then, and when NOTHING is left to offer the whole turn is passed
// at once, counting once (§16.1 rule 6).
export function splitPrepassed(entry, ls) {
  const offer = [];
  const prepassed = [];
  for (const x of ls) {
    const p = prepassFor(entry, x.litter);
    if (p) prepassed.push({ ...x, prepass: p }); else offer.push(x);
  }
  return { offer, prepassed };
}

// --- Turns (Spec §16.1, decided 2026-10-08; settles Q9) -------------------------
// One family holds a TURN at a time across the kennel's open litters, and the turn
// lists every pup they're eligible for in every litter with open picks. A turn is
// stored as one waitlist_offers row per litter, sharing `turn_id` and
// `respond_by_date`; an offer made before turns existed has no turn_id and is its
// own turn. Turns are spent per litter as before (turnSpent): passing a whole turn
// spends it on the litters it covered, and the family stays in line for any litter
// that opens later.

export const turnIdOf = (offer) => (offer && (offer.turn_id || offer.id)) || null;

// The rows of one turn.
export function turnOffers(offers, turnId) {
  return offers.filter((o) => !o.is_archived && turnIdOf(o) === turnId);
}

// A pick held past its turn for its deposit (waitlistActions.holdPick; guide §29).
export const isHeldPick = (o) => Boolean(o) && !o.is_archived && o.outcome === 'open' && Boolean(o.held_date) && Boolean(o.chosen_dog_id);
export const heldPickOf = (offers, entryId) => (offers || []).find((o) => o.entry_id === entryId && isHeldPick(o)) || null;

// The open turns in a kennel, oldest first: [{ id, entry_id, offers, respond_by_date }].
// After 5c there is at most one; offers made before it (one per litter) can leave
// several, which still close the usual way. A held pick only with `includeHeld`.
export function openTurns(offers, kennelId, { includeHeld = false } = {}) {
  const groups = new Map();
  for (const o of offers) {
    if (o.is_archived || o.outcome !== 'open' || (kennelId && o.kennel_id !== kennelId)) continue;
    if (!includeHeld && isHeldPick(o)) continue;
    const id = turnIdOf(o);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(o);
  }
  return [...groups.entries()].map(([id, rows]) => ({
    id, entry_id: rows[0].entry_id, offers: rows,
    offered_date: rows.map((o) => o.offered_date || '').sort()[0] || null,
    respond_by_date: turnDeadline(rows).date,
    respond_by_time: turnDeadline(rows).time
  })).sort((a, b) => String(a.offered_date).localeCompare(String(b.offered_date)));
}

// A turn's deadline: the latest respond-by date among its rows. Every writer keeps
// the open rows of a turn on one date; this is the one place that reads it.
export function turnRespondBy(rows) {
  return turnDeadline(rows).date;
}
// The turn's deadline with its time: the row with the latest deadline key.
// → { date, time } (both null when no row has a date).
export function turnDeadline(rows) {
  let best = null;
  for (const o of rows || []) {
    if (!o.respond_by_date) continue;
    if (!best || deadlineKey(o.respond_by_date, o.respond_by_time) > deadlineKey(best.respond_by_date, best.respond_by_time)) best = o;
  }
  return { date: best?.respond_by_date || null, time: (best && isTimeOfDay(best.respond_by_time)) ? best.respond_by_time : null };
}

// Is this open turn (openTurns' shape, or anything with respond_by_date and
// respond_by_time) past its deadline at `now` (the kennel's { date, time }, or a date)?
export const isTurnOverdue = (turn, now) => Boolean(turn) && isPastDeadline(turn.respond_by_date, turn.respond_by_time, now);

// How a sale she records on the Sale page goes for a family (Unified Sale plan §2.3,
// Phase 2): 'turn' (they hold the current turn: the sale is their turn pick, U2),
// 'list' (on the list without the turn: linked to their place, shown to them as a
// pick), 'applied' (applied or owes the fee: the sale places them, U1), or null (any
// other record: an ordinary sale).
export function saleBuyerPath(entry, offers = []) {
  if (!entry || entry.is_archived || entry.off_list) return null;
  if (entry.status === 'active') return holdsTurn(offers, entry.id) ? 'turn' : 'list';
  if (entry.status === 'applied' || entry.status === 'approved') return 'applied';
  return null;
}

// Old sales (Unified Sale plan Phase 3, U7): a sale made to a family while they were
// on the list or applying, never linked to their place, so they're still offered
// turns and picks. A live sale (not archived, returned, cancelled or voided) whose
// buyer is the family's contact, dated on or after they applied (a sale before is an
// earlier pup: a repeat buyer back on the list), not their own (side_entry_id, a
// turn pick of theirs, placed_sale_id) and not claimed by another family.
// → [{ entry, sale }]
export function unlinkedListSales(entries = [], sales = [], offers = []) {
  const claimed = new Set();
  for (const e of entries) if (e.placed_sale_id) claimed.add(e.placed_sale_id);
  for (const s of sales) if (s.side_entry_id) claimed.add(s.id);
  for (const o of offers) if (!o.is_archived && o.sale_id) claimed.add(o.sale_id);
  const out = [];
  for (const e of entries) {
    if (e.is_archived || e.off_list || !e.contact_id || !['active', 'applied', 'approved'].includes(e.status)) continue;
    const since = e.applied_date || String(e.created_at || '').slice(0, 10) || '';
    for (const s of sales) {
      if (s.is_archived || RELEASED_SALE_STATUSES.includes(s.status) || s.buyer_contact_id !== e.contact_id || claimed.has(s.id)) continue;
      if (since && (s.sale_date || String(s.created_at || '').slice(0, 10)) < since) continue;
      out.push({ entry: e, sale: s });
    }
  }
  return out;
}

// Does this family hold an open turn? `offers` may be the kennel's or the family's.
export function holdsTurn(offers, entryId) {
  return openTurns(offers || [], null, { includeHeld: true }).some((t) => t.entry_id === entryId);
}

// The deadline when a litter joins an open turn (§16.1 rule 5): it restarts from
// today for the whole turn, but never earlier than the turn's own date, so time
// she gave them by hand is kept (K6-2).
// `now` is the kennel's { date, time } (or a date). → { date, time }.
export function joinRespondBy(turn, now, config, program) {
  const restart = respondBy(now, config, program);
  const was = turn && turn.respond_by_date ? { date: turn.respond_by_date, time: isTimeOfDay(turn.respond_by_time) ? turn.respond_by_time : null } : null;
  return was && deadlineKey(was.date, was.time) > deadlineKey(restart.date, restart.time) ? was : restart;
}

// The litters a family could be offered in a turn now: each open-picks litter (not
// archived) where they're eligible for an available pup and haven't spent their
// turn. → [{ litter, eligibleDogs }] in litter-id order.
export function turnLittersFor(entry, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  if (heldPickOf(offers, entry.id)) return [];
  return litters
    .filter((l) => isPicksOpen(l) && l.kennel_id === entry.kennel_id)
    .filter((l) => !turnSpent(offers, l.id, entry.id))
    .map((litter) => ({ litter, eligibleDogs: eligiblePupsFor(entry, litter, pups, sales, { today, config }) }))
    .filter((x) => x.eligibleDogs.length)
    .sort((a, b) => String(a.litter.id).localeCompare(String(b.litter.id)));
}

// Who gets the next turn (§16.1 rule 3): the highest-ranked family (§6.1) with at
// least one eligible, available pup in an open-picks litter they haven't spent a
// turn on. Recalculated each time, never a pointer down the list, so a family
// skipped on litter A (no match) comes first for litter B when B opens. Null while
// a turn is open in the kennel (one at a time) or when nobody is left.
// `litters` / `pups` may be every litter and dog; offers must be the kennel's.
// → { entry, litters: [{ litter, eligibleDogs }] }
export function nextTurn(entries, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map(), kennelId = null } = {}) {
  const kid = kennelId || litters.find(isPicksOpen)?.kennel_id || null;
  if (kid && config.turns_at_once) return nextTurns(entries, offers, litters, pups, sales, { today, config, programsById, kennelId: kid })[0] || null;
  if (!kid || openTurns(offers, kid).length) return null;
  for (const entry of rankedList(entries, kid, programsById)) {
    const ls = turnLittersFor(entry, offers, litters.filter((l) => l.kennel_id === kid), pups, sales, { today, config });
    if (ls.length) return { entry, litters: ls };
  }
  return null;
}

// --- Turns at the same time (docs/KennelOS_Split_Turns_Plan.md) --------------------
// The open litters' pups fall in groups, one per sex per litter ('<litter_id>:male').
// A pup whose sex isn't recorded is in both of its litter's groups (only a family who'll
// take either matches it). A family reaches the groups of the pups they'd be offered:
// their sex in the litters they listen for, never narrowed by color, breed or placement
// (those can change quickly; turns never split on them).
const GROUP_SEXES = ['female', 'male'];
export function pupGroups(dog) {
  if (!dog) return [];
  return (GROUP_SEXES.includes(dog.sex) ? [dog.sex] : GROUP_SEXES).map((s) => `${dog.litter_id}:${s}`);
}
const groupsOfDogs = (dogs) => [...new Set((dogs || []).flatMap(pupGroups))];
function groupsOfDogIds(ids, pups) {
  const byId = new Map((pups || []).map((d) => [d.id, d]));
  return groupsOfDogs((ids || []).map((id) => byId.get(id)).filter(Boolean));
}
// The groups a family would reach on these litters ([{ litter, eligibleDogs }]): their
// sex in each, whatever else they asked for.
export function reachedGroups(entry, ls) {
  const sexes = entry.pref_sex === 'male' || entry.pref_sex === 'female' ? [entry.pref_sex] : GROUP_SEXES;
  return ls.flatMap(({ litter }) => sexes.map((s) => `${litter.id}:${s}`));
}
// The groups an open turn (openTurns' shape) holds: those of every pup its open rows
// list, and its pick.
export function turnGroups(turn, pups) {
  return groupsOfDogIds((turn?.offers || []).filter((o) => o.outcome === 'open').flatMap((o) => [...(o.eligible_dog_ids || []), ...(o.chosen_dog_id ? [o.chosen_dog_id] : [])]), pups);
}
// "the girls in Litter A", "the girls and boys in Litter B": what a set of groups
// covers, for her. `litterName(id)` names a litter.
export function groupsText(groups, litterName = () => 'This litter') {
  const by = new Map();
  for (const g of groups || []) {
    const i = g.lastIndexOf(':');
    const lid = g.slice(0, i);
    if (!by.has(lid)) by.set(lid, new Set());
    by.get(lid).add(g.slice(i + 1));
  }
  return [...by.entries()].map(([lid, sx]) => `the ${sx.size > 1 ? 'girls and boys' : sx.has('female') ? 'girls' : 'boys'} in ${litterName(lid)}`).join(' and ');
}

// Every family who can start a turn now with turns at the same time, in list order:
// none of the groups they reach is held by an open turn or reached by a family still
// ahead of them (on the list, not held back, with a pup there and their turn there
// unspent). → [{ entry, litters: [{ litter, eligibleDogs }] }]. A family whose whole
// turn is "Not this litter" is listed when its turn has come (offerNextTurn passes them
// at once) and never holds anyone up. `exclude`: entry ids read as gone. Litters may
// carry a picks date they don't have yet (nextOfferedTurns' opening).
export function nextTurns(entries, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map(), kennelId = null, exclude = [] } = {}) {
  const kid = kennelId || litters.find(isPicksOpen)?.kennel_id || null;
  if (!kid) return [];
  const ls0 = litters.filter((l) => l.kennel_id === kid);
  if (!config.turns_at_once) {
    if (openTurns(offers, kid).length) return [];
    for (const entry of rankedList(entries, kid, programsById)) {
      if (exclude.includes(entry.id)) continue;
      const ls = turnLittersFor(entry, offers, ls0, pups, sales, { today, config });
      if (ls.length) return [{ entry, litters: ls }];
    }
    return [];
  }
  const turns = openTurns(offers, kid).filter((t) => !exclude.includes(t.entry_id));
  const busy = new Set(turns.flatMap((t) => turnGroups(t, pups)));
  const holders = new Set(turns.map((t) => t.entry_id));
  const ahead = new Set();
  const out = [];
  for (const entry of rankedList(entries, kid, programsById)) {
    if (exclude.includes(entry.id) || holders.has(entry.id)) continue;
    const ls = turnLittersFor(entry, offers, ls0, pups, sales, { today, config });
    if (!ls.length) continue;
    const { offer, prepassed } = splitPrepassed(entry, ls);
    const mine = reachedGroups(entry, offer.length ? offer : prepassed);
    const free = mine.every((g) => !busy.has(g) && !ahead.has(g));
    if (!offer.length) { if (free) out.push({ entry, litters: ls }); continue; }
    if (free) { out.push({ entry, litters: ls }); mine.forEach((g) => busy.add(g)); } else mine.forEach((g) => ahead.add(g));
  }
  return out;
}

// Undoing a pass gives the family their turn back (waitlistActions.undoPass): the open
// turns that gives way, voided (never a pass). Every other open turn, or with turns at
// the same time only those holding a group the returning turn reaches. `offers`,
// `litters`, `pups`: the kennel's.
export function undoPassHolders(offer, entry, { offers = [], litters = [], pups = [], config = WAITLIST_CONFIG_DEFAULTS } = {}) {
  const others = openTurns(offers, offer.kennel_id).filter((t) => t.id !== turnIdOf(offer));
  if (!config.turns_at_once) return others;
  const ls = turnOffers(offers, turnIdOf(offer)).map((o) => ({ litter: litters.find((l) => l.id === o.litter_id) })).filter((x) => x.litter);
  const theirs = new Set(reachedGroups(entry, ls));
  return others.filter((t) => turnGroups(t, pups).some((g) => theirs.has(g)));
}

// Can this family start a turn on these litters now alongside the open turns? '' when
// they can, else the open turn in the way: { entry_id, groups } (the groups they share).
export function overlapsOpenTurn(entry, ls, offers, pups, kennelId) {
  const mine = new Set(reachedGroups(entry, ls));
  for (const t of openTurns(offers, kennelId)) {
    if (t.entry_id === entry.id) continue;
    const shared = turnGroups(t, pups).filter((g) => mine.has(g));
    if (shared.length) return { entry_id: t.entry_id, groups: shared };
  }
  return null;
}

// Who'd really be offered the next turn if picks were open on `opening` (a litter
// a turn offered from a family's page opens, offerTo): nextTurn's rule, skipping a
// family whose whole turn they'd passed on ahead of time (they'd be passed, not
// offered). The out-of-turn guard asks this (K6-6), never the per-litter queue.
// → { entry, litters } or null (a turn is open, or nobody fits).
export function nextOfferedTurn(entries, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map(), kennelId = null, opening = null } = {}) {
  const kid = kennelId || opening?.kennel_id || litters.find(isPicksOpen)?.kennel_id || null;
  if (kid && config.turns_at_once) return nextOfferedTurns(entries, offers, litters, pups, sales, { today, config, programsById, kennelId: kid, opening })[0] || null;
  if (!kid || openTurns(offers, kid).length) return null;
  const ls = litters
    .filter((l) => l.kennel_id === kid)
    .map((l) => (opening && l.id === opening.id && !l.picks_opened_date ? { ...l, picks_opened_date: today } : l));
  for (const entry of rankedList(entries, kid, programsById)) {
    const mine = turnLittersFor(entry, offers, ls, pups, sales, { today, config });
    if (mine.length && splitPrepassed(entry, mine).offer.length) return { entry, litters: mine };
  }
  return null;
}

// With turns at the same time: the highest-ranked family ahead of `entryId`, not holding
// a turn, who'd reach one of the groups their turn would (so their turn comes first),
// if picks were open on `opening`; null when nobody is in the way.
export function aheadInTheWay(entryId, entries, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map(), kennelId = null, opening = null } = {}) {
  const kid = kennelId || opening?.kennel_id || litters.find(isPicksOpen)?.kennel_id || null;
  const me = entries.find((e) => e.id === entryId);
  if (!kid || !me) return null;
  const ls = litters
    .filter((l) => l.kennel_id === kid)
    .map((l) => (opening && l.id === opening.id && !l.picks_opened_date ? { ...l, picks_opened_date: today } : l));
  const holders = new Set(openTurns(offers, kid).map((t) => t.entry_id));
  const mine = new Set(reachedGroups(me, splitPrepassed(me, turnLittersFor(me, offers, ls, pups, sales, { today, config })).offer));
  for (const e of rankedList(entries, kid, programsById)) {
    if (e.id === entryId) return null;
    if (holders.has(e.id)) continue;
    const { offer } = splitPrepassed(e, turnLittersFor(e, offers, ls, pups, sales, { today, config }));
    if (offer.length && reachedGroups(e, offer).some((g) => mine.has(g))) return e;
  }
  return null;
}

// nextOfferedTurn for turns at the same time: every family who'd be offered a turn now
// if picks were open on `opening`, in list order, leaving out those whose whole turn is
// "Not this litter" (they'd be passed, not offered). → [{ entry, litters }].
export function nextOfferedTurns(entries, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map(), kennelId = null, opening = null } = {}) {
  const kid = kennelId || opening?.kennel_id || litters.find(isPicksOpen)?.kennel_id || null;
  if (!kid) return [];
  const ls = litters
    .filter((l) => l.kennel_id === kid)
    .map((l) => (opening && l.id === opening.id && !l.picks_opened_date ? { ...l, picks_opened_date: today } : l));
  return nextTurns(entries, offers, ls, pups, sales, { today, config, programsById, kennelId: kid })
    .filter((x) => splitPrepassed(x.entry, x.litters).offer.length);
}

// The families whose turn comes before `entryId`'s and is "Not this litter" in full
// (§16.2), if picks were open on `opening`: ranked ahead of them, every litter of
// their turn passed on ahead of time. Offering `entryId` their turn records these as
// passed first, as "Offer to them" does (offerTo). Only when `entryId` is really next
// after them: [] when another family would be offered before `entryId` (out of turn,
// their turns haven't come). → [{ entry, litters, prepassed }]
export function passedBefore(entryId, entries, offers, litters, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map(), kennelId = null, opening = null } = {}) {
  const kid = kennelId || opening?.kennel_id || litters.find(isPicksOpen)?.kennel_id || null;
  if (kid && config.turns_at_once) {
    // With turns at the same time: the families ahead of them whose turn has come and is
    // "Not this litter" in full, and who'd have reached one of their groups.
    const ls = litters
      .filter((l) => l.kennel_id === kid)
      .map((l) => (opening && l.id === opening.id && !l.picks_opened_date ? { ...l, picks_opened_date: today } : l));
    const list = nextTurns(entries, offers, ls, pups, sales, { today, config, programsById, kennelId: kid });
    const at = list.findIndex((x) => x.entry.id === entryId);
    if (at < 0) return [];
    const mine = new Set(reachedGroups(list[at].entry, splitPrepassed(list[at].entry, list[at].litters).offer));
    return list.slice(0, at).filter((x) => !splitPrepassed(x.entry, x.litters).offer.length)
      .filter((x) => reachedGroups(x.entry, x.litters).some((g) => mine.has(g)))
      .map((x) => ({ entry: x.entry, litters: x.litters, prepassed: splitPrepassed(x.entry, x.litters).prepassed }));
  }
  if (!kid || openTurns(offers, kid).length) return [];
  const ls = litters
    .filter((l) => l.kennel_id === kid)
    .map((l) => (opening && l.id === opening.id && !l.picks_opened_date ? { ...l, picks_opened_date: today } : l));
  const out = [];
  for (const entry of rankedList(entries, kid, programsById)) {
    if (entry.id === entryId) return out;
    const mine = turnLittersFor(entry, offers, ls, pups, sales, { today, config });
    if (!mine.length) continue;
    const { offer, prepassed } = splitPrepassed(entry, mine);
    if (offer.length) return [];
    out.push({ entry, litters: mine, prepassed });
  }
  return [];
}

// Can this family be offered a turn starting from `litter` now? '' when they can,
// else the reason, in her words. The offer dialog and offerTo both ask it, so the
// list she picks from and the action never disagree (K6-7). `nameOf(entryId)`
// names the family holding a turn; `readyText(entry)` words a ready-check hold.
// With turns at the same time, a turn open on other pups doesn't stop it; one that
// lists pups in the groups theirs would (overlapsOpenTurn) does. `litters`: the
// kennel's, so their turn's other open litters count too.
export function offerBlocker(entry, litter, { offers = [], pups = [], sales = [], litters = [], today, config = WAITLIST_CONFIG_DEFAULTS, nameOf = () => 'Another family', readyText = null, litterName = null } = {}) {
  if (!isOnList(entry) || isFamilyPageOnly(entry)) return 'Only families on the list can be offered a turn.';
  if (!litter || litter.is_archived) return 'That litter is archived.';
  if (litter.waitlist_off) return `${litter.nickname || 'This litter'} is kept off the waitlist (Non-Waitlist Sales). Put it back on the waitlist from its page first.`;
  if (heldPickOf(offers, entry.id)) return 'They have a pup held for them until their deposit is in. Settle that first.';
  const open = openTurns(offers, litter.kennel_id);
  if (config.turns_at_once) {
    if (open.some((t) => t.entry_id === entry.id)) return 'They hold a turn now.';
  } else if (open.length) {
    return open[0].entry_id === entry.id ? 'They hold the turn now.' : `${nameOf(open[0].entry_id)} holds the turn now; one family at a time.`;
  }
  if (turnSpent(offers, litter.id, entry.id)) return 'They\'ve already had their turn on this litter.';
  if (sideSaleOf(entry, sales)) return 'They\'re buying a pup from you already (a side sale). Settle or cancel it first.';
  if (isReadyHeld(entry, today, config)) return readyText ? readyText(entry) : 'They\'re not ready for a pup yet.';
  if (isManuallyPaused(entry, today)) return 'They\'re paused.';
  if (!isListeningFor(entry, litter)) return entry.listen_mode === 'except' ? 'They asked to skip litters from this sire or dam.' : 'They\'re only listening for litters from other sires/dams.';
  if (prepassFor(entry, litter)) return `${prepassFor(entry, litter).by === 'breeder' ? 'You recorded' : 'They said'} "Not this litter" for ${litter.nickname || 'this litter'}. Remove it under Not this litter on their page (Details) if they've changed their mind.`;
  const litterPups = pups.filter((d) => d.litter_id === litter.id);
  if (!litterPups.some((d) => isPupAvailable(d, sales))) return 'No pups available yet.';
  if (!eligiblePupsFor(entry, litter, litterPups, sales, { today, config }).length) return 'No available pup matches what they want.';
  if (config.turns_at_once && open.length) {
    const ls = [litter, ...litters.filter((l) => l.id !== litter.id && l.kennel_id === litter.kennel_id && isPicksOpen(l))]
      .map((l) => ({ litter: l, eligibleDogs: eligiblePupsFor(entry, l, pups, sales, { today, config }) }))
      .filter((x) => x.eligibleDogs.length && !turnSpent(offers, x.litter.id, entry.id));
    const hit = overlapsOpenTurn(entry, ls, offers, pups, litter.kennel_id);
    if (hit) {
      const nameOfLitter = litterName || ((id) => [litter, ...litters].find((l) => l.id === id)?.nickname || 'this litter');
      return `${nameOf(hit.entry_id)} is choosing from ${groupsText(hit.groups, nameOfLitter)} now. Offer once their turn ends.`;
    }
  }
  return '';
}

// A litter whose picks open while a turn is open (§16.1 rule 5) joins that turn
// only when its holder is eligible for it and nobody ranked above them is (and
// hasn't spent a turn on it). Otherwise it waits for the next turn.
// → the holder's eligible pups in it ([] = it doesn't join).
export function joinsOpenTurn(turn, litter, entries, offers, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map() } = {}) {
  if (!turn || turnOffers(offers, turn.id).some((o) => o.litter_id === litter.id)) return [];
  for (const entry of rankedList(entries, litter.kennel_id, programsById)) {
    if (turnSpent(offers, litter.id, entry.id) && entry.id !== turn.entry_id) continue;
    const eligible = eligiblePupsFor(entry, litter, pups, sales, { today, config });
    if (!eligible.length) continue;
    return entry.id === turn.entry_id ? eligible : [];
  }
  return [];
}

// joinsOpenTurn for turns at the same time: each group of a litter whose picks open
// while turns are open joins the turn whose holder is first in line for it (the
// highest-ranked family reaching it, their turn on it unspent), unless they said "Not
// this litter" to it. A pup whose sex isn't recorded joins only when both its groups
// go to the same turn. → [{ turn, dogs }] (each turn's joining pups; none = it waits).
export function joinsOpenTurns(turns, litter, entries, offers, pups, sales, { today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map() } = {}) {
  const ranked = rankedList(entries, litter.kennel_id, programsById);
  const holderOf = new Map();
  for (const g of GROUP_SEXES.map((s) => `${litter.id}:${s}`)) {
    for (const entry of ranked) {
      const t = turns.find((x) => x.entry_id === entry.id);
      if (turnSpent(offers, litter.id, entry.id) && !t) continue;
      const eligible = eligiblePupsFor(entry, litter, pups, sales, { today, config });
      if (!eligible.length || !reachedGroups(entry, [{ litter }]).includes(g)) continue;
      if (t && !turnOffers(offers, t.id).some((o) => o.litter_id === litter.id) && !prepassFor(entry, litter)) holderOf.set(g, { t, entry, eligible });
      break;
    }
  }
  const out = new Map();
  for (const [g, { t, eligible }] of holderOf) {
    for (const d of eligible) {
      const gs = pupGroups(d);
      if (!gs.includes(g) || !gs.every((x) => holderOf.get(x)?.t === t)) continue;
      if (!out.has(t.id)) out.set(t.id, { turn: t, dogs: [] });
      if (!out.get(t.id).dogs.includes(d)) out.get(t.id).dogs.push(d);
    }
  }
  return [...out.values()];
}

// Open turns whose respond-by date has passed: one per turn. `today` is a date, or
// (kennelId) => that kennel's date (each kennel's deadlines on its own clock, D11).
const dayFor = (today, kennelId) => (typeof today === 'function' ? today(kennelId) : today);
export function overdueTurns(offers, today) {
  return openTurns(offers, null, { includeHeld: true }).filter((t) => isTurnOverdue(t, dayFor(today, t.offers[0]?.kennel_id)));
}

// --- "Pups available soon" (Spec §15.5) -----------------------------------------

// The default "almost your turn" notice (her wording, decided 2026-10-06). The
// first line is the heading (the email subject); `[Kennel Name]` is filled in by
// soonNoticeText. She edits it in Waitlist settings (waitlist_config.soon_notice_text).
export const SOON_NOTICE_DEFAULT = "It's almost your turn!\n[Kennel Name] has puppies who will soon be searching for their furever families. You've been patiently waiting; based on your current waitlist position,  we anticipate being able to match you to your new furbaby this litter. Please be on the lookout for a communication with details about how to make your selection within the next few weeks.";

// The notice for one kennel, split for delivery: { subject, body, text }.
// `subject` is the first line, `body` the rest (an email shows the subject on its
// own), `text` the whole message (a status page shows it all; W2).
export function soonNoticeText(config, kennelName = '') {
  const text = String((config && config.soon_notice_text) || SOON_NOTICE_DEFAULT)
    .replace(/\[kennel name\]/gi, kennelName || 'Our kennel').trim();
  const [first, ...rest] = text.split('\n');
  return { subject: first.trim(), body: rest.join('\n').trim(), text };
}

// The pop-up a waiting family sees when they open their status page (owner,
// 2026-11-19): one per visit, closed with "Got it". The server picks the kind
// (familyPages.statusPopup): soon / soon_far (a born litter, picks not open yet, and a
// pup they want should be left for them / may run out first), open / open_far (the
// same with picks open), skipped (in line for none of it). The turn holder's
// countdown pop-up has fixed words. [Kennel] becomes her kennel's name; in `skipped`,
// [opening soon/open] becomes "opening soon" before picks open and "open" once they
// have. Her own words: waitlist_config.status_popups (Waitlist settings → Messages).
export const STATUS_POPUP_DEFAULTS = Object.freeze({
  soon: 'Picks will be opening soon, so please be on the lookout for a communication from us in the upcoming days or weeks saying your turn has arrived, and check your status page frequently for updates.',
  soon_far: "We'll be taking deposits soon and may be able to offer you a pup; please be on the lookout for a communication within the upcoming days or weeks.",
  open: "The wait is nearly over! Another family is currently choosing their pup; we'll let you know when it's your turn, but please check back here daily for updates.",
  open_far: 'We are taking deposits now and may be able to offer you a pup soon; please be on the lookout for a communication within the upcoming days or weeks.',
  skipped: "Deposits are [opening soon/open], but you are not scheduled to be offered pups from it. Please reach out to [Kennel] if you've changed your mind and are interested in being offered a puppy from the upcoming litter."
});
export const STATUS_POPUP_MAX = 1000;
// Her words for each kind ('' = off), as published.
export function statusPopupTexts(config) {
  const mine = config && config.status_popups && typeof config.status_popups === 'object' ? config.status_popups : {};
  return Object.fromEntries(Object.keys(STATUS_POPUP_DEFAULTS).map((kind) => [kind,
    (typeof mine[kind] === 'string' ? mine[kind].trim() : STATUS_POPUP_DEFAULTS[kind]).slice(0, STATUS_POPUP_MAX)]));
}

// The message under the heading of her public list page (decided 2026-10-08), with
// [Kennel Name] filled in. She edits it on the Publish list page
// (waitlist_config.public_intro_text; blank = this default); it's published with
// the list (waitlistProjection kennel.intro).
export const PUBLIC_INTRO_DEFAULT = 'Our waitlist is a rolling list of approved applicants for [Kennel Name] puppies. When puppies are ready for selection, applicants whose preferences match an available pup will be contacted by [Kennel Name] through one of the following methods: email, SMS, and/or the messaging platform used to communicate with the applicant previously. Once contacted, you will have a limited time to respond before we move on to the next waiting family, so we encourage you to check back regularly to see your place in line.';
export const PUBLIC_INTRO_MAX = 2000;

export function publicIntroText(config, kennelName = '') {
  return String((config && config.public_intro_text) || PUBLIC_INTRO_DEFAULT)
    .replace(/\[kennel name\]/gi, kennelName || 'our kennel').trim().slice(0, PUBLIC_INTRO_MAX);
}

const openOfferEntryIds = (offers) =>
  new Set(offers.filter((o) => !o.is_archived && o.outcome === 'open').map((o) => o.entry_id));

// Who is within reach of a litter's pups: walking the litter queue in order (§6.2
// eligibility — paused, listening elsewhere, or no matching pup → skipped), each
// family takes up one of the litter's available pups until they run out. Families
// whose turn on this litter already closed (passed / no response) are left out.
// A family holding an open offer — on THIS litter or ANY other — still takes a
// pup's worth of room but is marked `inFlight`: they're mid-decision and must not
// get an "almost your turn" notice. `offers` must be ALL the kennel's offers so
// offers on other litters are seen. Returns [{ entry, eligibleDogs, soonPosition,
// inFlight }] in queue order; the notice goes to the rows with !inFlight.
export function soonFamiliesForLitter(entries, offers, litter, pups, sales, opts = {}) {
  let slots = pups.filter((d) => d.litter_id === litter.id && isPupAvailable(d, sales)).length;
  const here = offers.filter((o) => !o.is_archived && o.litter_id === litter.id);
  const closedHere = new Set(here.filter((o) => o.outcome !== 'open' && SPENT_OUTCOMES.includes(o.outcome)).map((o) => o.entry_id));
  const inFlight = openOfferEntryIds(offers);
  const queue = litterQueue(entries, litter, pups, sales, opts).filter((q) => !closedHere.has(q.entry.id) && !heldPickOf(offers, q.entry.id));
  // An open offer here whose family has since dropped out of the queue (paused,
  // say) still holds this litter's turn, so it still takes a pup's worth of room.
  const queued = new Set(queue.map((q) => q.entry.id));
  slots -= here.filter((o) => o.outcome === 'open' && !isHeldPick(o) && !queued.has(o.entry_id)).length;
  if (slots <= 0) return [];
  return queue.slice(0, slots).map((q, i) => ({ ...q, soonPosition: i + 1, inFlight: inFlight.has(q.entry.id) }));
}

// The same across several litters (the Waitlist page; pass the live litters of
// one kennel). One row per family, listing every litter they're within reach of,
// in list order. A family with an open offer anywhere is `inFlight` and gets no
// notice, but still took up room on each litter above. Returns [{ entry, inFlight,
// litters: [{ litter, eligibleDogs, soonPosition }] }].
export function soonFamiliesForKennel(entries, offers, litters, pups, sales, opts = {}) {
  const byEntry = new Map();
  for (const litter of litters) {
    if (litter.is_archived) continue;
    for (const row of soonFamiliesForLitter(entries, offers, litter, pups, sales, opts)) {
      if (!byEntry.has(row.entry.id)) byEntry.set(row.entry.id, { entry: row.entry, inFlight: row.inFlight, litters: [] });
      byEntry.get(row.entry.id).litters.push({ litter, eligibleDogs: row.eligibleDogs, soonPosition: row.soonPosition });
    }
  }
  const kennelId = litters.find((l) => !l.is_archived)?.kennel_id;
  const order = new Map(rankedList(entries, kennelId, opts.programsById || new Map()).map((e, i) => [e.id, i + 1]));
  return [...byEntry.values()].sort((a, b) => (order.get(a.entry.id) || 0) - (order.get(b.entry.id) || 0));
}

// --- Changes to the matching answers (Spec §15.9) --------------------------------

// The entry fields behind the answers that decide which pups a family is offered
// (or, for readiness, when). Families can't change these themselves (W2 makes it a
// request she approves); every change is kept in `pref_change_log` so changing an
// answer and changing it back is visible to her.
export const PREF_CHANGE_FIELDS = ['pref_sex', 'pref_breed', 'pref_purposes', 'pref_colors', 'ready_timing'];

const holdMonths = (v) => WAITLIST_READY_TIMING.find((t) => t.value === v)?.hold_months || 0;
// One field's value in a comparable form: blank/'any' alike, breed and colors
// case-insensitive, colors order-free.
function prefValueKey(field, v) {
  if (field === 'pref_colors') return [...new Set(prefColorTokens({ pref_colors: v }))].sort().join(',');
  if (field === 'pref_sex') return key(v) || 'any';
  if (field === 'pref_purposes') return cleanPurposes(v).join(',');
  return key(v);
}
// The value as stored in the log: colors as a clean array, the rest as a string
// ('' for blank; sex blank → 'any').
function prefLogValue(field, v) {
  if (field === 'pref_colors') return (Array.isArray(v) ? v : String(v ?? '').split(',')).map((c) => String(c).trim()).filter(Boolean);
  if (field === 'pref_sex') return String(v ?? '').trim() || 'any';
  if (field === 'pref_purposes') return cleanPurposes(v);
  return String(v ?? '').trim();
}

// The matching answers in words, for her history, the family-page warning and a
// family's request on Today (Spec §15.9). Plain text.
export const PREF_FIELD_LABEL = {
  pref_sex: 'Sex', pref_breed: 'Breed', pref_purposes: 'Looking for', pref_colors: 'Colors', ready_timing: 'Ready to buy'
};
export function prefValueText(field, v) {
  switch (field) {
    case 'pref_sex': return descriptor(WAITLIST_PREF_SEX, v || 'any').label;
    case 'pref_breed': return v || 'Any breed';
    case 'pref_purposes': return cleanPurposes(v).map((p) => descriptor(PLACEMENT_PURPOSE, p).label).join(', ') || 'Any';
    case 'pref_colors': return (Array.isArray(v) ? v : []).join(', ') || 'None';
    case 'ready_timing': return v ? descriptor(WAITLIST_READY_TIMING, v).label : 'Not answered';
    default: return String(v ?? '');
  }
}
// "Sex: Either → Female; Breed: Any breed → French Bulldog": only what changes.
export function prefChangeSummary(entry, changes) {
  return prefChangeLines(entry, changes || {}, { date: '' })
    .map((l) => `${PREF_FIELD_LABEL[l.field] || l.field}: ${prefValueText(l.field, l.from)} → ${prefValueText(l.field, l.to)}`)
    .join('; ');
}

// The log lines for `changes` written over `before`: one per tracked field present
// in `changes` whose value actually differs. `by` is 'breeder' (her edit or her
// import) or, from W2, 'request' (a family's request she approved).
export function prefChangeLines(before, changes, { date, by = 'breeder' } = {}) {
  return PREF_CHANGE_FIELDS
    .filter((f) => changes[f] !== undefined && prefValueKey(f, before[f]) !== prefValueKey(f, changes[f]))
    .map((f) => ({ date, field: f, from: prefLogValue(f, before[f]), to: prefLogValue(f, changes[f]), by }));
}

// Which tracked fields got NARROWER from `before` to `after`: the new answer rules
// out a pup (or, for readiness, a month) the old one allowed. Colors only count
// while color matching is on (otherwise they're notes).
export function narrowedPrefs(before, after, config = WAITLIST_CONFIG_DEFAULTS) {
  const narrower = (f) => {
    const a = prefValueKey(f, before[f]);
    const b = prefValueKey(f, after[f]);
    if (a === b) return false;
    if (f === 'ready_timing') return holdMonths(after[f]) > holdMonths(before[f]);
    if (f === 'pref_purposes') {
      // Narrower when some registration they accepted before isn't accepted now.
      const all = REGISTRATION_TYPE.map((r) => r.value);
      const now = registrationsForPurposes(after[f]) || all;
      return (registrationsForPurposes(before[f]) || all).some((r) => !now.includes(r));
    }
    if (f === 'pref_colors') {
      if (!config.color_matching || !b) return false;
      const now = b.split(',');
      return !a || a.split(',').some((c) => !now.includes(c));
    }
    const any = f === 'pref_sex' ? 'any' : '';
    return b !== any; // any → specific, or one specific → another
  };
  return PREF_CHANGE_FIELDS.filter((f) => after[f] !== undefined && narrower(f));
}

// What narrowing this family's answers would do right now (Spec §15.9, W1 warning):
// the fields narrowed, their open offers (which stay open: a change never closes
// one), and the litters they're next for now that they'd be skipped on after.
// `litters` are the kennel's live litters; the rest is as for nextFamilyForLitter.
export function prefChangeEffect(entry, after, { litters = [], entries = [], offers = [], pups = [], sales = [], today, config = WAITLIST_CONFIG_DEFAULTS, programsById = new Map() } = {}) {
  const narrowed = narrowedPrefs(entry, after, config);
  if (!narrowed.length) return { narrowed, openOffers: [], skippedLitters: [] };
  const changed = { ...entry, ...after };
  const others = entries.filter((x) => x.id !== entry.id);
  const opts = { today, config, programsById };
  const openOffers = offers.filter((o) => !o.is_archived && o.entry_id === entry.id && o.outcome === 'open');
  const skippedLitters = litters.filter((l) => {
    const now = nextFamilyForLitter([...others, entry], offers, l, pups, sales, opts);
    if (!now || now.entry.id !== entry.id) return false;
    const then = nextFamilyForLitter([...others, changed], offers, l, pups, sales, opts);
    return !then || then.entry.id !== entry.id;
  });
  return { narrowed, openOffers, skippedLitters };
}

// --- Passes and removal (Spec §6.4) ---------------------------------------------

// Whether an offer outcome counts as a pass, decided ONCE when it's recorded and
// frozen into offer.counts_as_pass (a later rule change never rewrites history).
export function countsAsPass(outcome, { config = WAITLIST_CONFIG_DEFAULTS, program = null } = {}) {
  if (program && program.passes_count === false) return false;
  if (outcome === 'passed') return true;
  if (outcome === 'no_response') return Boolean(config.no_response_counts_as_pass);
  return false; // open / accepted / voided
}

const entryOffers = (entry, offers) => offers.filter((o) => o.entry_id === entry.id && !o.is_archived);

// How many counted passes a family has before they're removed: their program's own
// number (`max_passes_override`, a whole number 1 or more) when it sets one, else hers
// (Waitlist settings' max_passes).
export function maxPassesFor(config = WAITLIST_CONFIG_DEFAULTS, program = null) {
  const own = program?.max_passes_override;
  return own != null && own !== '' && Number.isInteger(Number(own)) && Number(own) >= 1 ? Number(own) : Number(config.max_passes);
}

export function passesUsed(entry, offers) {
  return entryOffers(entry, offers).filter((o) => o.counts_as_pass === true).length;
}

// Should this active entry now be removed for reaching the pass limit?
// `program`: theirs, whose own number of passes wins (maxPassesFor).
export function shouldRemoveForPasses(entry, offers, config = WAITLIST_CONFIG_DEFAULTS, program = null) {
  return isOnList(entry) && passesUsed(entry, offers) >= maxPassesFor(config, program);
}

export const REMOVAL_UNDO_DAYS = 7;

// The 7-day undo on a removal: the automatic ones (second pass, no answer to
// "Ready now?") and hers ("Remove them from the list"), worked out from
// removed_date (nothing extra stored).
export function canUndoRemoval(entry, today) {
  if (!entry || entry.is_archived || entry.status !== 'removed' || !['second_pass', 'no_ready_answer', 'by_breeder'].includes(entry.removed_reason) || !entry.removed_date) return false;
  return today <= addDaysToYMD(entry.removed_date, REMOVAL_UNDO_DAYS);
}

// The 7-day undo on an application she declined, from declined_date.
export function canUndoDecline(entry, today) {
  if (!entry || entry.is_archived || entry.status !== 'declined' || !entry.declined_date) return false;
  return today <= addDaysToYMD(entry.declined_date, REMOVAL_UNDO_DAYS);
}

// The 7-day undo on "The fee wasn't received in time", from expired_date (an
// application closed before that date was kept has none).
export function canUndoExpire(entry, today) {
  if (!entry || entry.is_archived || entry.status !== 'expired' || !entry.expired_date) return false;
  return today <= addDaysToYMD(entry.expired_date, REMOVAL_UNDO_DAYS);
}

// The 7-day undo on "Fee received" (feeReceived marked by her, which sets
// fee_received_manual; never a fee recorded from her payment service, and never an
// approval that put them straight on the list), from
// the day she recorded it (fee_received_at; the fee date itself may be earlier).
// Not once they've been offered a turn or had a side sale: by then the list has
// acted on their place. `sales` is required (a side sale has no offer row).
export function canUndoFeeReceived(entry, offers, today, sales) {
  if (!Array.isArray(sales)) throw new Error('canUndoFeeReceived needs the sales.');
  if (!entry || entry.is_archived || entry.status !== 'active' || !entry.fee_received_manual || !entry.fee_received_at) return false;
  if ((offers || []).some((o) => o.entry_id === entry.id && !o.is_archived)) return false;
  if (sales.some((s) => s.side_entry_id === entry.id && !s.is_archived)) return false;
  return today <= addDaysToYMD(String(entry.fee_received_at).slice(0, 10), REMOVAL_UNDO_DAYS);
}

// The 7-day undo on a withdrawal she entered herself ("They withdrew" on the
// family's page). Only that path stores `withdrawn_from` (the status they left);
// a withdrawal from the family's own status page or an approved back-out has none.
export function canUndoWithdrawal(entry, today) {
  if (!entry || entry.is_archived || entry.status !== 'withdrawn' || !entry.withdrawn_from || !entry.withdrawn_date) return false;
  return today <= addDaysToYMD(entry.withdrawn_date, REMOVAL_UNDO_DAYS);
}

// The offer an undo forgives: the most recent counted pass. Undo sets its
// counts_as_pass to false, or the entry would be removed again at once (Spec §0).
export function passToForgive(entry, offers) {
  const counted = entryOffers(entry, offers).filter((o) => o.counts_as_pass === true);
  counted.sort((a, b) => (b.outcome_date || '').localeCompare(a.outcome_date || '')
    || (b.created_at || '').localeCompare(a.created_at || ''));
  return counted[0] || null;
}

// --- Deadlines needing her confirmation (Spec §6.5, W1) -------------------------

// Approved entries whose pay-by date has passed — Today suggests "mark expired".
export function overdueFees(entries, today) {
  return entries.filter((e) => !e.is_archived && e.status === 'approved' && e.fee_due_date && e.fee_due_date < dayFor(today, e.kennel_id));
}

// --- Contact.waitlist_status, kept in step (Spec §0, §4.1) ---------------------

// The value a contact's waitlist_status should hold given all their entries:
// `active` while any run is still open; `fulfilled` when their latest run ended
// placed; otherwise `none`. Archived entries are ignored.
// A family page only (E3) was never on the list: it doesn't count.
export function deriveContactWaitlistStatus(entries) {
  const live = entries.filter((e) => !e.is_archived && !isFamilyPageOnly(e));
  if (live.some((e) => WAITLIST_OPEN_STATUSES.includes(e.status))) return 'active';
  const latest = [...live].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0];
  return latest && latest.status === 'placed' ? 'fulfilled' : 'none';
}

// --- Applicant ↔ Contact matching (Spec §5.2) ------------------------------------

// Existing contacts that might be this applicant — OFFERED at approval, never
// applied automatically. The one contact rule (contactSearch): the same email or
// phone is 'certain'; the same or a near name only 'possible'. Archived excluded.
// → [{ contact, strength, reason: 'email'|'phone'|'name'|'similar name' }].
export function contactMatches(application, contacts) {
  const a = application || {};
  return findContactMatches({ name: a.name, email: a.email, phone: a.phone }, contacts);
}

export { contactMatchReason };

// The contact an application's email already belongs to: the one live contact
// with exactly that address (case and spaces aside). A new application with it
// joins that person at once, online, typed in or imported, so one person keeps
// one set of details. None, or two contacts sharing it → null (she picks at
// approval, contactMatches).
export function contactForEmail(email, contacts) {
  const want = String(email ?? '').trim().toLowerCase();
  if (!want) return null;
  const hits = (contacts || []).filter((c) => c && !c.is_archived && String(c.email ?? '').trim().toLowerCase() === want);
  return hits.length === 1 ? hits[0] : null;
}

// A family's details as every screen shows them: once they're linked to a
// contact, that contact's name, email, phone and address, the only ones anything
// reads; before that, what they applied with (City / state as the address).
export const FAMILY_DETAIL_KEYS = ['name', 'email', 'phone', 'address'];
export function familyDetails(entry, contact) {
  const s = (v) => String(v ?? '').trim();
  if (contact) return { name: s(contact.name), email: s(contact.email), phone: s(contact.phone), address: s(contact.address) };
  const a = (entry && entry.application) || {};
  return { name: s(a.name), email: s(a.email), phone: s(a.phone), address: s(a.location) };
}

// The family's display name: the linked contact's, else the applicant's own.
export function entryName(entry, contact) {
  return (contact && contact.name) || (entry.application && entry.application.name) || 'Unnamed applicant';
}

// --- The public list (Spec §15.3) ------------------------------------------------

// The words of a name as the public list reads it (K7-8): "Smith, John" is read as
// "John Smith"; a leading "The" or title (Dr., Mrs. …) is dropped; a trailing
// "Family" / "Household" is dropped and remembered (`household`), so "The Smith
// Family" is the Smith household, never a first name "The" and a last initial "F".
const NAME_TITLES = ['the', 'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'rev'];
const HOUSEHOLD_WORDS = ['family', 'familys', 'families', 'household'];
const bareWord = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export function publicNameParts(fullName) {
  let raw = String(fullName ?? '').trim();
  const comma = raw.match(/^([^,]+),\s*(.+)$/);
  if (comma) raw = `${comma[2]} ${comma[1]}`;
  const words = raw.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  while (words.length > 1 && NAME_TITLES.includes(bareWord(words[0]))) words.shift();
  let household = false;
  if (words.length > 1 && HOUSEHOLD_WORDS.includes(bareWord(words[words.length - 1]))) {
    words.pop();
    household = true;
  }
  return { words, household, reordered: Boolean(comma) };
}
const initialOf = (word) => [...word][0].toUpperCase();

// "Jane S." from "Jane Smith" (first word + last word's initial), "John S." from
// "Smith, John", "S. Family" from "The Smith Family" (no first name to show). One
// word stays as is; a blank name becomes "Family". Contact details never appear (§15.3).
export function publicName(fullName) {
  const { words, household } = publicNameParts(fullName);
  if (!words.length) return 'Family';
  if (words.length === 1) return household ? `${initialOf(words[0])}. Family` : words[0];
  return `${words[0]} ${initialOf(words[words.length - 1])}.`;
}

// "A***** K" from "Andrea Kim": a family she let list privately (`private_listing`,
// asked for on the application, approved by her). The first letter, then one
// asterisk per letter hidden, then the last initial. One word: "A*****"; a household
// ("The Smith Family"): "S**** Family". Blank: "Family".
export function privateName(fullName) {
  const { words, household } = publicNameParts(fullName);
  if (!words.length) return 'Family';
  const first = [...words[0]];
  const masked = `${first[0].toUpperCase()}${'*'.repeat(first.length - 1)}`;
  if (words.length === 1) return household ? `${masked} Family` : masked;
  return `${masked} ${initialOf(words[words.length - 1])}`;
}

// The name the public list is built from (K7-8): the family's name (entryName),
// except when the linked contact is named as a household ("Smith Family") or
// "Last, First" and the application has a name of its own: then the applicant's.
export function publicSourceName(entry, contact) {
  const c = String(contact?.name ?? '').trim();
  const a = String(entry?.application?.name ?? '').trim();
  if (c && a) {
    const parts = publicNameParts(c);
    if (parts.household || parts.reordered) return a;
  }
  return entryName(entry, contact);
}

// The name a family shows under on the public list: "Jane S.", or "J*** S" when she
// approved their request to list privately.
export const listedName = (entry, fullName) => (entry && entry.private_listing ? privateName(fullName) : publicName(fullName));

// The public list for one kennel: the allow-listed fields only (position, first
// name + last initial, or the private form of it, sex preference, date added). Positions are the REAL §6.1
// positions; paused families are left out and their numbers skipped (#1, #2, #4),
// so nobody's public number shifts when a pause ends (decided 2026-10-06). With
// config.public_show_paused on, paused families show at their number instead, with
// `skipped: true` and `skipped_until` (pausedUntil, or null) in place of their sex
// preference.
// Listen-only families show, with no marker. Notes and money never do; a program
// only as `program` (publicProgram), with config.public_show_programs on.
// `nameOf(entry)` returns the family's full name.
// `deciding(entry)`: a family holding a turn (placeHidden). Their row stays, at
// their number, with their sex preference and date added, but the name reads
// DECIDING_LABEL and the row carries `deciding: true` (decided 2026-10-10). The online projection
// publishes rows unmasked and the server masks them as it serves the page, from
// who holds a turn at that moment (cloud/src/familyPages.js listView), so a turn
// the server closes or opens while her phone is off shows right away.
// Numbers come from numberedList (`sales` and `dogs` are required): a family with a
// pup selected keeps its number and isn't a row here (its number is a gap, as a
// paused family's is); publicSelected gives those rows. One placed by a side sale is
// a plain row here instead, with its answers as they were (boughtOutOfOrder), unless
// the side sale is marked in order: then, as a turn pick, Pup selected from the time
// it's recorded (sideSaleInOrder).
export const DECIDING_LABEL = 'Currently deciding';
// The labels for where a family stands on the picks open now (waitlistStanding.js).
export const PICKS_STANDING_LABEL = Object.freeze({ passed: 'Passed', no_response: 'No response', no_deposit: 'No deposit - expired', no_match: 'No matches' });

// `standing(entry)`: where they stand on the picks open now (waitlistStanding.picksStanding).
export function publicList(entries, kennelId, programsById = new Map(), { today, nameOf = (e) => entryName(e, null), deciding = () => false, config = null, wantsMore = () => [], sales, dogs, offers = [], standing = () => null } = {}) {
  return numberedList(entries, kennelId, programsById, { sales, dogs })
    .map((e, i) => ({ entry: e, position: i + 1 }))
    // A family that bought out of order keeps a plain row (boughtOutOfOrder).
    .filter(({ entry }) => (isOnList(entry) && !heldPickOf(offers, entry.id) && !sideSaleInOrder(sideSaleOf(entry, sales))) || boughtOutOfOrder(entry, sales))
    .map(({ entry, position }) => ({ entry, position, paused: isOnList(entry) && isPaused(entry, today, config) }))
    .filter(({ paused }) => !paused || Boolean(config && config.public_show_paused))
    .map(({ entry, position, paused }) => ({
      position,
      name: deciding(entry) ? DECIDING_LABEL : listedName(entry, nameOf(entry)),
      ...(paused ? { skipped: true, skipped_until: pausedUntil(entry, today, config) } : { pref_sex: entry.pref_sex || 'any', ...wantsMoreOf(wantsMore(entry)), ...(standing(entry) ? { closed: standing(entry) } : {}) }),
      added: anchorDate(entry),
      ...publicProgramOf(publicProgram(entry, programsById, config)),
      ...(deciding(entry) ? { deciding: true } : {})
    }));
}

// The families with a pup selected (E1), at their numbers: [{ position, name, added,
// program? }]. The name as listed (private names stay masked); never the pup, a date
// of sale or a price. Published beside public_list as `public_selected`.
export const PUP_SELECTED_LABEL = 'Pup selected';
export function publicSelected(entries, kennelId, programsById = new Map(), { nameOf = (e) => entryName(e, null), config = null, sales, dogs, offers = [] } = {}) {
  return numberedList(entries, kennelId, programsById, { sales, dogs })
    .map((e, i) => ({ entry: e, position: i + 1 }))
    .filter(({ entry }) => (!isOnList(entry) && !boughtOutOfOrder(entry, sales)) || (isOnList(entry) && (heldPickOf(offers, entry.id) || sideSaleInOrder(sideSaleOf(entry, sales)))))
    .map(({ entry, position }) => ({
      position,
      name: listedName(entry, nameOf(entry)),
      added: anchorDate(entry),
      ...publicProgramOf(publicProgram(entry, programsById, config))
    }));
}

// The program a public-list row shows, so families can see why someone who joined
// later is ahead of them (asked by the owner, 2026-11-04): only with
// config.public_show_programs on, and only a program she gave an icon
// (WAITLIST_PROGRAM_ICON) and a description for families. Its icon shows by the
// family's number; tapping it shows the description. The program's name never
// shows. → { icon, about } or null.
export function publicProgram(entry, programsById, config = null) {
  if (!config || !config.public_show_programs) return null;
  const p = programOf(entry, programsById);
  const about = String(p?.public_description ?? '').trim();
  const icon = WAITLIST_PROGRAM_ICON.some((i) => i.value === p?.public_icon) ? p.public_icon : null;
  return icon && about ? { icon, about } : null;
}
const publicProgramOf = (program) => (program ? { program } : {});

const wantsMoreOf = (list) => (Array.isArray(list) && list.length ? { wants_more: list } : {});

// What else a public-list row shows under "Wants", after the sex (asked by the
// owner, 2026-11-01): only what a family narrowed, never an answer left open.
// Their breed, only when the kennel has more than one (`breeds`, kennelBreeds);
// "Full registration" when their purposes rule Limited out but take Full (show,
// breeding); their colors, only with color matching on (else colors don't
// restrict); and their listen-only parents ("Only from Juniper or Ash" /
// "Not from Juniper"), by call name (`dogsById`). → [string].
export function publicWantsMore(entry, { config = WAITLIST_CONFIG_DEFAULTS, breeds = [], dogsById = new Map() } = {}) {
  const out = [];
  if (key(entry.pref_breed) && breeds.length > 1) out.push(String(entry.pref_breed).trim());
  const regs = registrationsForPurposes(entry.pref_purposes);
  if (regs && regs.includes('full') && !regs.includes('limited')) out.push('Full registration');
  if (config && config.color_matching) {
    const raw = Array.isArray(entry.pref_colors) ? entry.pref_colors : String(entry.pref_colors ?? '').split(',');
    const colors = raw.map((c) => String(c ?? '').trim()).filter(Boolean);
    if (colors.length) out.push(colors.join(' or '));
  }
  if (isListenOnly(entry)) {
    const names = [...new Set([...(entry.listen_sire_ids || []), ...(entry.listen_dam_ids || [])]
      .map((id) => dogsById.get(id)?.call_name).filter(Boolean))];
    if (names.length) out.push(`${entry.listen_mode === 'except' ? 'Not from' : 'Only from'} ${names.join(' or ')}`);
  }
  return out;
}

// What a public-list row shows under "Wants": the sex preference and anything
// else they narrowed (publicWantsMore), or for a paused family (shown only with
// public_show_paused) "Skipped until …" / "Skipped for now".
export function publicWants(row, fmtDate = (d) => d) {
  if (row.skipped) return row.skipped_until ? `Skipped until ${fmtDate(row.skipped_until)}` : 'Skipped for now';
  if (PICKS_STANDING_LABEL[row.closed] && !row.deciding) return PICKS_STANDING_LABEL[row.closed];
  return [PUBLIC_SEX[row.pref_sex] || 'Either', ...(Array.isArray(row.wants_more) ? row.wants_more : [])].join(' · ');
}

const PUBLIC_SEX = { male: 'Male', female: 'Female', any: 'Either' };

// The public list as plain text for a Facebook post or website (the W1 stand-in
// for the public link). `fmtDate` formats a YYYY-MM-DD for display.
// `selected`: publicSelected's rows, put in at their numbers ("✓ #3 Smith J. · Pup
// selected"), so they don't read as gaps.
export function publicListText(rows, { kennelName = '', today = '', fmtDate = (d) => d, selected = [] } = {}) {
  const head = `${kennelName ? `${kennelName} Waitlist` : 'Waitlist'}${today ? ` (updated ${fmtDate(today)})` : ''}`;
  rows = [...rows, ...selected.map((r) => ({ ...r, selected: true }))].sort((a, b) => a.position - b.position);
  if (!rows.length) return `${head}\nNo families to show right now.`;
  const emoji = (icon) => WAITLIST_PROGRAM_ICON.find((i) => i.value === icon)?.emoji || '';
  const lines = rows.map((r) => `${r.program ? `${emoji(r.program.icon)} ` : ''}${r.selected ? '✓ ' : ''}#${r.position} ${r.name} · ${r.selected ? PUP_SELECTED_LABEL : publicWants(r, fmtDate)}`);
  // Text can't be tapped: each program icon shown gets its description as a key.
  const key = [...new Map(rows.filter((r) => r.program).map((r) => [`${r.program.icon}\n${r.program.about}`, `${emoji(r.program.icon)} ${r.program.about}`])).values()];
  const gaps = rows.some((r, i) => r.position !== i + 1);
  return [head, '', ...lines, ...(key.length ? ['', ...key] : []), ...(gaps ? ['', 'Note: in special circumstances, some applicant names may not be displayed above. Their place is being held, but they are not currently eligible for available pups.'] : [])].join('\n');
}

// --- Telling her what an action did to offers -------------------------------------

// Plain-text lines for the offers an action closed or made on her behalf, so no
// offer is ever made silently: `voided` (offers that ended because the family left
// the list) and `next` / `offered` (families now holding a turn, whom she must
// contact — W1 sends nothing). `nameOf(entryId)` and `litterOf(litterId)` give
// display names; `fmtDate` formats a YYYY-MM-DD. [] when nothing changed.
//
// `waiting` lists the families who are next but were NOT offered because she has
// automatic offers turned off (waitlist_config.auto_offer_next): [{ litter_id,
// entry_id }]. She offers them herself.
// One auto-passed family (offerNextTurn's auto_passed item), as a sentence.
export function autoPassedLine(a, { nameOf, litterOf }) {
  const litters = (a.litter_ids || []).map(litterOf).join(', ');
  const count = a.counted ? ` (pass ${a.used} of ${a.max})` : '';
  const removed = a.removed ? ' That was their last pass, so they were removed from the list; you can undo it from their page for 7 days.' : '';
  return `${nameOf(a.entry_id)} had said "Not this litter" to ${litters}, so their turn was recorded as a pass${count} and the list moved on.${removed}`;
}

// The "Next turn" line's warning (Spec §16.2): which of the next family's turn
// litters they said "Not this litter" to, and what offering will do. '' when none.
// `ls` is nextTurn's litters; `litterOf(litter)` names one.
export function nextTurnPrepassNote(entry, ls, { offers = [], config = WAITLIST_CONFIG_DEFAULTS, program = null, litterOf, doing = '"Offer to them" records their turn as a pass', then = 'and offers the next family' }) {
  const { offer, prepassed } = splitPrepassed(entry, ls);
  if (!prepassed.length) return '';
  const names = prepassed.map((x) => litterOf(x.litter)).join(', ');
  if (offer.length) return `They said "Not this litter" to ${names}, so their turn will cover ${offer.map((x) => litterOf(x.litter)).join(', ')} only.`;
  const counts = countsAsPass('passed', { config, program });
  const used = passesUsed(entry, offers) + 1;
  const max = maxPassesFor(config, program);
  const last = counts && used >= max ? ' That will be their last pass, so they\'ll be removed from the list.' : '';
  return `They said "Not this litter" to ${prepassed.length === 1 ? names : `all of these (${names})`}. ${doing}${counts ? ` (pass ${used} of ${max})` : ''} ${then}.${last}`;
}

export function describeOfferChanges({ next = null, voided = [], offered = [], waiting = [], auto_passed = [], resolved = [], ended = [], side_released = [] } = {}, { nameOf, litterOf, fmtDate = (d) => d } = {}) {
  const lines = [];
  // A side sale still waiting on its deposit, cancelled because the family left the list.
  for (const r of side_released) {
    lines.push(`${nameOf(r.entry_id)}'s side sale was cancelled, since they're no longer on the list.${r.restored ? ` The pup is back to ${String(r.restored).replace('_', ' ')}.` : ' The pup is free for other families again.'}`);
  }
  // Turns left with no pup in them, ended (never a pass).
  for (const t of ended) {
    lines.push(`${(t.litter_ids || []).map(litterOf).join(', ')}: ${nameOf(t.entry_id)}'s turn ended because no pup was left in it. Not a pass; they keep their place. Let them know.`);
  }
  // A second claim on the same pup, ended by this deposit (Side Sale Spec §5).
  for (const r of resolved) {
    if (r.kind === 'side_cancelled') lines.push(`${nameOf(r.entry_id)}'s side sale on the same pup was cancelled. They keep their place; let them know.${r.restored ? ' The pup was put back to what it was before.' : ''}`);
    else if (r.kind === 'sale_cancelled') lines.push(`${r.buyer || 'Another buyer'}'s sale of the same pup, still waiting on its deposit, was cancelled. Let them know.`);
    else if (r.kind === 'pick_released') lines.push(`${nameOf(r.entry_id)} had picked the same pup: their pick was let go. ${r.voided ? 'No pup was left for them, so their turn ended (not a pass).' : 'Their turn stays open on the pups left.'} Let them know.`);
  }
  // Families whose turn was passed at once ("Not this litter" to all of it, §16.2):
  // always said, so a pass never happens out of her sight.
  for (const a of [...auto_passed, ...((next && next.auto_passed) || [])]) {
    lines.push(autoPassedLine(a, { nameOf, litterOf }));
  }
  if (voided.length) {
    lines.push(`Their open offer${voided.length === 1 ? '' : 's'} on ${voided.map((o) => litterOf(o.litter_id)).join(', ')} ${voided.length === 1 ? 'was' : 'were'} voided (not a pass).`);
  }
  // A turn (§16.1) names every litter it covers: { entry_id, litter_ids, respond_by_date }.
  const litters = (o) => (o.litter_ids || [o.litter_id]).map(litterOf).join(', ');
  for (const o of [next, ...offered].filter(Boolean)) {
    lines.push(`${litters(o)}: now ${nameOf(o.entry_id)}'s turn, respond by ${fmtDate(o.respond_by_date)}. Let them know.`);
  }
  for (const w of waiting) {
    const pre = w.prepassed_litter_ids || [];
    if (pre.length && pre.length === (w.litter_ids || []).length) {
      lines.push(`${litters(w)}: ${nameOf(w.entry_id)} is next, but they said "Not this litter" to ${pre.length === 1 ? 'it' : 'all of these'}. "Offer to them" will record that as a pass and offer the next family.`);
    } else {
      lines.push(`${litters(w)}: ${nameOf(w.entry_id)} is next${pre.length ? ` (they said "Not this litter" to ${pre.map(litterOf).join(', ')})` : ''}. No turn was offered (automatic offers are off); offer it when you're ready.`);
    }
  }
  if ((voided.length || (ended.length && !next)) && !offered.length && !waiting.length) lines.push('Nobody else on the list is eligible for those litters right now.');
  return lines;
}
