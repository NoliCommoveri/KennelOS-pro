// pickupTransportStep.js — Kels's pickup and transport screens (Pro, editionFlags.waitlist):
// her standard pickup location (where every mileage figure starts), any pickup place
// on its own (placeForm), and the settings that work out a family's transport fee
// (data/transportFee.js) and decide who may suggest their own meetup place (Family
// Requests plan §4–§5). "Set up my waitlist" (assets/waitlistSetupUI.js) asks the
// standard place and the fees on one screen (askPickupTransport); "Set up pickup"
// (assets/pickupSetupUI.js) asks each place (placeForm) and the fees
// (askTransportFees). The Kennel page's Pickup places card edits the same things.
// After saving the fees, a worked example shows what her settings charge.
import { kennelRepo } from '../data/kennelRepo.js';
import { waitlistConfig, waitlistConfigProblem } from '../data/waitlistRules.js';
import { pickupLocations, standardLocation, locationsProblem } from '../data/pickupSlots.js';
import { transportQuote, MILEAGE_BASIS, mapsLink, milesErrorText } from '../data/transportFee.js';
import { FEE_KINDS, feeKind, feeFromKind } from '../data/pickupSetup.js';
import { field } from './litterCheckinUI.js';
import { esc, fmtMoney } from './ui.js';

const numOrNull = (v) => (String(v ?? '').trim() === '' ? null : Number(v));
const opt = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
const numInput = (id, v, unit, attrs = '') => `<span style="display:inline-flex; align-items:center; gap:6px;"><input id="${id}" type="number" min="0" step="any" inputmode="decimal" value="${esc(v ?? '')}" style="width:7em;"${attrs}> ${esc(unit)}</span>`;

// The transport fee settings, as one fieldset; `drive` adds her drive time.
function feesHtml(c, { drive = false } = {}) {
  return `<fieldset class="ws-group"><legend>Transport fee</legend>
        <p class="field-hint">For a family's own meetup address, and any place of yours charged by the mile. KennelOS measures the driving miles from your standard location (signed in to cloud backup) and suggests the fee, which you can change before approving.</p>
        <div class="ck-inline">
          ${field('Fee per mile', numInput('pt-rate', c.mileage_rate, '$ a mile'), 'Blank: no fee worked out.')}
          ${field('Count the miles', `<select id="pt-basis">${MILEAGE_BASIS.map((b) => opt(b.value, b.label, b.value === c.mileage_basis)).join('')}</select>`, 'Round trip doubles them.')}
        </div>
        <div class="ck-inline">
          ${field('No charge under', numInput('pt-free', c.mileage_free_under || '', 'miles'), 'A shorter trip is free; at or over it, every mile counts.')}
          ${field('Families can suggest their own meetup place if they live at least', numInput('pt-home', c.transport_min_home_miles || '', 'miles away'), 'Blank or 0: any family can.')}
        </div>
        <div class="ck-inline">
          ${field('Farther than this, you\'ll be in touch', numInput('pt-far', c.transport_far_miles, 'miles'), 'About driving or a flight nanny.')}
          ${field('Families can change their pickup time until', numInput('pt-change', c.pickup_change_days, 'days before'))}
        </div>
        <div class="ck-inline">
          ${field('Standard boarding rate (optional)', numInput('pt-board', c.boarding_rate, '$ a day'), 'For a pickup date you mark "standard boarding applies" on a litter.')}
          ${drive ? field('Drive time', numInput('pt-drive', c.pickup_minutes_per_mile, 'minutes a mile'), 'Blocks off your drive before and after a pickup at a place that far away, so families never book a time you can\'t make. 0 turns it off.') : ''}
        </div>
      </fieldset>`;
}

// The fee settings she typed, merged into the stored config. → { config } or a problem string.
function readFees(root, stored, { drive = false } = {}) {
  const q = (s) => root.querySelector(s);
  const config = {
    ...(stored || {}),
    mileage_rate: numOrNull(q('#pt-rate').value),
    mileage_basis: q('#pt-basis').value,
    mileage_free_under: numOrNull(q('#pt-free').value) || 0,
    transport_min_home_miles: numOrNull(q('#pt-home').value) || 0,
    transport_far_miles: numOrNull(q('#pt-far').value),
    pickup_change_days: numOrNull(q('#pt-change').value) ?? 2,
    boarding_rate: numOrNull(q('#pt-board').value),
    ...(drive ? { pickup_minutes_per_mile: numOrNull(q('#pt-drive').value) ?? 1.5 } : {})
  };
  const problem = waitlistConfigProblem(waitlistConfig({ waitlist_config: config }));
  return problem || { config };
}

// What her settings charge at a few distances, in a sentence or two.
export function transportExample(config) {
  const c = config;
  const far = Number(c.transport_far_miles) > 0 ? Number(c.transport_far_miles) : null;
  const sample = far ? Math.max(10, Math.min(60, Math.round(far / 2))) : 60;
  const q = transportQuote(sample, c);
  const lines = [];
  if (q.fee != null) lines.push(`A family ${sample} miles away: ${q.text}.`);
  else lines.push('No fee per mile is set, so I won\'t suggest a transport fee. You can still type one when you approve a request.');
  if (far) lines.push(`A family more than ${far} miles away is told you'll be in touch about driving or a flight nanny.`);
  if (Number(c.transport_min_home_miles) > 0) lines.push(`Only families living at least ${c.transport_min_home_miles} miles away can suggest their own meetup place, so City / state becomes a required question on your application form.`);
  return lines.join(' ');
}

// The screen. → true when something was saved.
export async function askPickupTransport(chat, kennel) {
  const c = waitlistConfig(kennel);
  const places = pickupLocations(kennel);
  const std = standardLocation(kennel) || { id: '', label: '', address: '', notes: '', show_to_families: true };
  const others = places.filter((l) => !l.is_standard);
  const res = await chat.form({
    title: '<strong>Pickup and transport.</strong><span class="kels-lead">Where families pick up, and what you charge to bring a pup to them.</span>',
    html: `<fieldset class="ws-group"><legend>Your standard pickup location</legend>
        <p class="field-hint">Every mileage figure starts here. Use a public place near you, like a library or store parking lot, not your home address.${others.length ? ` Your ${others.length} other place${others.length === 1 ? '' : 's'} stay${others.length === 1 ? 's' : ''} as ${others.length === 1 ? 'it is' : 'they are'}; change them on your kennel's Pickup places.` : ''}</p>
        <div class="ck-inline">
          ${field('Name', `<input id="pt-label" type="text" value="${esc(std.label)}" placeholder="e.g. Library parking lot">`)}
          ${field('Address', `<input id="pt-address" type="text" value="${esc(std.address)}" placeholder="Street, city, state">`)}
        </div>
        ${field('Notes for families (optional)', `<input id="pt-notes" type="text" value="${esc(std.notes)}" placeholder="e.g. by the north entrance">`)}
        <label class="check-inline ws-check"><input type="checkbox" id="pt-show"${std.show_to_families !== false ? ' checked' : ''}> Show this place to families</label>
      </fieldset>
      ${feesHtml(c)}`,
    submitLabel: 'Save',
    cancelLabel: 'Skip this',
    submit: async (root) => {
      const q = (s) => root.querySelector(s);
      const row = { ...std, id: std.id || crypto.randomUUID(), label: q('#pt-label').value.trim(), address: q('#pt-address').value.trim(), notes: q('#pt-notes').value.trim(), is_standard: true, show_to_families: q('#pt-show').checked };
      const placeProblem = locationsProblem([row]);
      if (placeProblem) return placeProblem;
      const fresh = await kennelRepo.getById(kennel.id);
      const read = readFees(root, fresh.waitlist_config);
      if (typeof read === 'string') return read;
      const { config } = read;
      // Her standard place replaced (or added, when she typed one), the others kept.
      const rest = pickupLocations(fresh).filter((l) => !l.is_standard).map((l) => ({ ...l, is_standard: false }));
      const list = row.label ? [row, ...rest] : rest;
      await kennelRepo.update(kennel.id, { waitlist_config: config, pickup_locations: pickupLocations({ pickup_locations: list }) });
      return { config: waitlistConfig({ waitlist_config: config }), place: row.label ? row : null };
    },
    reply: (r) => (r.place ? `Pickup at ${r.place.label}` : 'Saved')
  });
  if (!res.done) return false;
  await chat.say(esc(transportExample(res.result.config)), { typing: 500 });
  return true;
}

// The fee settings on their own (Set up pickup), with her drive time. → true when saved.
export async function askTransportFees(chat, kennel, { title = '<strong>Your mileage and fees.</strong><span class="kels-lead">What a pup\'s trip costs a family, worked out for you.</span>' } = {}) {
  const c = waitlistConfig(kennel);
  const res = await chat.form({
    title,
    html: feesHtml(c, { drive: true }),
    submitLabel: 'Save',
    cancelLabel: 'Skip this',
    submit: async (root) => {
      const fresh = await kennelRepo.getById(kennel.id);
      const read = readFees(root, fresh.waitlist_config, { drive: true });
      if (typeof read === 'string') return read;
      await kennelRepo.update(kennel.id, { waitlist_config: read.config });
      return waitlistConfig({ waitlist_config: read.config });
    },
    reply: (cfg) => (Number(cfg.mileage_rate) > 0 ? `${fmtMoney(cfg.mileage_rate)} a mile, ${cfg.mileage_basis === 'one_way' ? 'one way' : 'round trip'}` : 'No fee per mile')
  });
  if (!res.done) return false;
  await chat.say(esc(transportExample(res.result)), { typing: 500 });
  return true;
}

// One pickup place, new (`place` null) or one she has, in a chat form: name, address,
// notes, its miles from her standard location (Get driving miles with cloud backup),
// its fee (by the mile, flat, free), shown to families, and standard. Saved into the
// kennel's list, the others kept. → the saved place, or null on Never mind.
export async function placeForm(chat, kennel, place = null, { title = null } = {}) {
  const std = standardLocation(kennel);
  const isStd = place ? place.is_standard : !std;
  const p = place || { id: '', label: '', address: '', notes: '', is_standard: isStd, show_to_families: true, miles: null, transport_fee: null };
  const kind = feeKind(p);
  const radio = (k) => `<label class="check-inline"><input type="radio" name="pf-kind" value="${k.value}"${k.value === kind ? ' checked' : ''}> ${esc(k.label)}</label>`;
  const res = await chat.form({
    title: title || (place ? `<strong>${esc(place.label)}</strong><span class="kels-lead">Change anything, then Save.</span>` : '<strong>A new pickup place.</strong><span class="kels-lead">A public spot works best, like a library or store parking lot.</span>'),
    html: `<div class="ck-inline">
        ${field('Name', `<input id="pf-label" type="text" value="${esc(p.label)}" placeholder="e.g. Tractor Supply lot">`)}
        ${field('Address', `<input id="pf-address" type="text" value="${esc(p.address)}" placeholder="Street, city, state">`)}
      </div>
      ${field('Notes for families (optional)', `<input id="pf-notes" type="text" value="${esc(p.notes)}" placeholder="e.g. by the north entrance">`)}
      <div data-pf-away${isStd ? ' hidden' : ''}>
        ${field('Miles from your standard location', `${numInput('pf-miles', p.miles, 'miles, one way')}${std?.address ? ' <button type="button" class="gl-more" id="pf-measure">Get driving miles</button> <a class="gl-more" id="pf-maps" target="_blank" rel="noopener noreferrer">Open in Maps</a>' : ''}`, 'Times your drive, and works out a by-the-mile fee.')}
        <span class="field-hint" id="pf-working"></span>
      </div>
      <fieldset class="ws-group"><legend>Transport fee for a pickup here</legend>
        <div style="display:flex; flex-wrap:wrap; gap:6px 16px;">${FEE_KINDS.map(radio).join('')}</div>
        <div data-pf-flat${kind === 'flat' ? '' : ' hidden'} style="margin-top:6px;">${field('Flat fee', `$ <input id="pf-fee" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(kind === 'flat' ? p.transport_fee : '')}" style="width:7em;">`)}</div>
        <p class="field-hint" data-pf-mile${kind === 'mile' ? '' : ' hidden'}>Your fee per mile on its miles, as your mileage settings say.</p>
      </fieldset>
      <label class="check-inline ws-check"><input type="checkbox" id="pf-show"${p.show_to_families ? ' checked' : ''}> Show this place to families</label>
      ${isStd ? '<p class="field-hint">This is your standard location: every mileage figure starts here.</p>' : '<label class="check-inline ws-check"><input type="checkbox" id="pf-std"> Make this my standard location (where mileage starts)</label>'}`,
    wire: (root) => {
      const q = (s) => root.querySelector(s);
      const sync = () => {
        const k = root.querySelector('input[name="pf-kind"]:checked')?.value;
        q('[data-pf-flat]').hidden = k !== 'flat';
        q('[data-pf-mile]').hidden = k !== 'mile';
        q('[data-pf-away]').hidden = isStd || Boolean(q('#pf-std')?.checked);
        const maps = q('#pf-maps');
        if (maps) maps.href = mapsLink(std.address, q('#pf-address').value);
      };
      root.querySelectorAll('input[name="pf-kind"]').forEach((r) => r.addEventListener('change', sync));
      q('#pf-std')?.addEventListener('change', sync);
      q('#pf-address').addEventListener('input', sync);
      q('#pf-measure')?.addEventListener('click', async (ev) => {
        ev.target.disabled = true;
        q('#pf-working').textContent = 'Measuring…';
        try {
          const { drivingMiles } = await import('../data/cloud/cloudWaitlist.js');
          const d = await drivingMiles(std.address, q('#pf-address').value);
          q('#pf-miles').value = d.miles;
          q('#pf-working').textContent = '';
        } catch (err) {
          q('#pf-working').textContent = `Couldn't measure. ${milesErrorText(err)} Use Open in Maps and type the miles.`;
        }
        ev.target.disabled = false;
      });
      sync();
    },
    submitLabel: 'Save',
    cancelLabel: 'Never mind',
    submit: async (root) => {
      const q = (s) => root.querySelector(s);
      const makeStd = isStd || Boolean(q('#pf-std')?.checked);
      const { fee, problem } = feeFromKind(root.querySelector('input[name="pf-kind"]:checked')?.value, q('#pf-fee').value);
      if (problem) return problem;
      const miles = makeStd ? null : numOrNull(q('#pf-miles').value);
      if (miles != null && !(miles >= 0)) return 'Miles can\'t be negative.';
      const row = {
        id: p.id || crypto.randomUUID(), label: q('#pf-label').value.trim(), address: q('#pf-address').value.trim(), notes: q('#pf-notes').value.trim(),
        is_standard: makeStd, show_to_families: q('#pf-show').checked, miles, transport_fee: fee
      };
      if (!row.label && !row.address) return 'Give the place a name and an address.';
      const bad = locationsProblem([row]);
      if (bad) return bad;
      const fresh = await kennelRepo.getById(kennel.id);
      const have = pickupLocations(fresh);
      // A new standard goes first and the old one stops being it; otherwise the place
      // keeps its spot in her list (a new one goes last).
      const list = makeStd
        ? [row, ...have.filter((l) => l.id !== row.id).map((l) => ({ ...l, is_standard: false }))]
        : have.some((l) => l.id === row.id) ? have.map((l) => (l.id === row.id ? row : l)) : [...have, row];
      const saved = pickupLocations({ pickup_locations: list });
      await kennelRepo.update(kennel.id, { pickup_locations: saved });
      return saved.find((l) => l.id === row.id);
    },
    reply: (r) => r.label
  });
  return res.done ? res.result : null;
}
