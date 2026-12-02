// pickupSetupUI.js — Kels's "Set up pickup" (Pro, editionFlags.waitlist; End-State guide
// §33, the pickup rules §29 Pickup): her pickup places, what each charges (by the mile,
// a flat fee, free), her mileage settings, and her pickup times for each upcoming
// litter, as a chat on pages/kels.html. She first says what's already set
// (data/pickupSetup.js `pickupSummary`); with nothing set she walks through each part,
// otherwise she asks what to change. It ends with the pickups she arranged outside the
// app (a pup and its sale's family, in the litter calendar's Set their pickup dialog)
// and, with a linked KennelPort website, an update to it. Every save is the one the
// pages make: places and fees through assets/pickupTransportStep.js (Set up my
// waitlist's screens), times through waitlistActions (addPickupTimes, editPickupTime,
// removeOpenPickupTimes, copyPickupTimes, setPickupDateRule; the Litter page's Pickup
// times uses the same), a place removed through removePickupPlace (kept while a pickup
// holds it, its open times removed with it, as on the Kennel page).
import { KELS_AS_YOU_GO_INTRO } from './kelsChat.js';
import { kennelRepo } from '../data/kennelRepo.js';
import { litterRepo } from '../data/litterRepo.js';
import { dogRepo } from '../data/dogRepo.js';
import { eventRepo } from '../data/eventRepo.js';
import { saleRepo } from '../data/saleRepo.js';
import { contactRepo } from '../data/contactRepo.js';
import { waitlistEntryRepo } from '../data/waitlistEntryRepo.js';
import { waitlistOfferRepo } from '../data/waitlistOfferRepo.js';
import { ownKennels, getActiveKennel } from '../data/kennelScope.js';
import { waitlistConfig } from '../data/waitlistRules.js';
import { pickupLocations, cleanSlots, makeSlots, slotConflicts, slotBookings, timeRange, ruleFor } from '../data/pickupSlots.js';
import { pickupSummary, placeLine, pickupLitters, litterTimes, pickupPups } from '../data/pickupSetup.js';
import { familySale } from '../data/familyExtras.js';
import { kennelChargeList } from '../data/extraCharges.js';
import { litterLabel } from '../data/litterCheckin.js';
import { kennelToday } from '../data/dateUtils.js';
import * as actions from '../data/waitlistActions.js';
import { editionFlags } from '../data/editionConfig.js';
import { placeForm, askTransportFees } from './pickupTransportStep.js';
import { field } from './litterCheckinUI.js';
import { esc, fmtDate, fmtMoney } from './ui.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const opt = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
const SHOW_TIMES = 14;

// Her times from today on, grouped by day and place, in order. → [{ date, location_id, slots }]
function dayGroups(slots) {
  const out = new Map();
  for (const s of slots) {
    const k = `${s.date}|${s.location_id}`;
    if (!out.has(k)) out.set(k, { date: s.date, location_id: s.location_id, slots: [] });
    out.get(k).slots.push(s);
  }
  return [...out.values()];
}

export async function runPickupSetupTask(chat, { onExit = () => {}, kennelId = null, litterId = null } = {}) {
  if (!(await chat.intro('Of course, let\'s get pickup ready for your families!', KELS_AS_YOU_GO_INTRO))) return onExit('nevermind');
  return new PickupSetup(chat, onExit, kennelId, litterId).start();
}

class PickupSetup {
  constructor(chat, onExit, kennelId, litterId) {
    Object.assign(this, { chat, onExit, kennelId, litterId, saved: 0 });
  }

  // Her kennel, its litters, and who holds each time, fresh from the records.
  async reload() {
    this.kennel = await kennelRepo.getById(this.kennel.id);
    this.config = waitlistConfig(this.kennel);
    this.places = pickupLocations(this.kennel);
    this.today = kennelToday(this.kennel);
    const [litters, dogs, events, entries, sales, offers] = await Promise.all([
      litterRepo.getAll(), dogRepo.getAll(), eventRepo.getByType('placement'),
      waitlistEntryRepo.getByKennel(this.kennel.id), saleRepo.getAll(), waitlistOfferRepo.getByKennel(this.kennel.id)
    ]);
    this.allLitters = litters.filter((l) => l.kennel_id === this.kennel.id && !l.is_archived);
    this.litters = pickupLitters(this.allLitters);
    this.dogs = dogs;
    this.dogsById = new Map(dogs.map((d) => [d.id, d]));
    this.events = events.filter((e) => !e.is_archived);
    this.sales = sales;
    this.bookings = slotBookings(events, entries, { live: (en) => Boolean(familySale(en, sales, offers, entries)) });
  }

  litterName(l) { return litterLabel(l, this.dogsById); }
  placeName(id) { return this.places.find((l) => l.id === id)?.label || 'a place that\'s gone'; }

  async start() {
    const kennels = (await ownKennels()).filter((k) => !k.is_archived);
    if (!kennels.length) {
      await this.chat.say('You\'ll need your kennel set up first. Once it is, come back and we\'ll get pickup ready together.');
      return this.onExit('done');
    }
    const fromLitter = this.litterId ? await litterRepo.getById(this.litterId) : null;
    if (fromLitter) this.kennelId = fromLitter.kennel_id;
    let kennel = kennels.find((k) => k.id === this.kennelId) || (kennels.length === 1 ? kennels[0] : null);
    if (!kennel) {
      const active = await getActiveKennel();
      await this.chat.say('<strong>Which kennel\'s pickup are we setting up?</strong>');
      const id = await this.chat.choose([
        ...kennels.map((k) => ({ label: k.kennel_name || 'Your kennel', value: k.id, primary: k.id === active?.id })),
        { label: 'Never mind', value: '' }
      ]);
      if (!id) return this.onExit('nevermind');
      kennel = kennels.find((k) => k.id === id);
    }
    this.kennel = kennel;
    await this.reload();

    const sum = pickupSummary({ kennel: this.kennel, config: this.config, litters: this.litters, bookings: this.bookings, today: this.today, litterName: (l) => this.litterName(l), fmtMoney });
    if (!sum.any) {
      await this.chat.say('You don\'t have any pickup places or times set yet, so let\'s start from the top: your places, what you charge, then your litter\'s times. Each one takes a minute.', { typing: 700 });
      for (const step of ['places', 'fees', 'times']) await this.runSection(step, { walk: true });
      return this.finish();
    }
    await this.chat.say(`Here's what ${esc(this.kennel.kennel_name || 'your kennel')} has for pickup now:<br>${sum.lines.map(esc).join('<br>')}`, { typing: 900 });
    if (fromLitter && this.litters.some((l) => l.id === fromLitter.id)) await this.times({ litter: fromLitter });
    return this.changeMenu(!fromLitter);
  }

  async changeMenu(first) {
    for (;;) {
      await this.chat.say(first ? '<strong>What would you like to change?</strong>' : '<strong>Anything else to change?</strong>', { typing: 400 });
      first = false;
      const pick = await this.chat.choose([
        { label: 'Pickup places', value: 'places' },
        { label: 'Mileage & fees', value: 'fees' },
        { label: 'Times for a litter', value: 'times' },
        { label: 'That\'s all', value: 'done', primary: true }
      ], { stagger: 100 });
      if (pick === 'done') return this.finish();
      await this.runSection(pick, { walk: false });
    }
  }

  runSection(step, opts) {
    if (step === 'places') return this.placesStep(opts);
    if (step === 'fees') return this.fees();
    if (step === 'times') return this.times(opts);
    return null;
  }

  // --- Her places --------------------------------------------------------------------

  async placesStep({ walk = false } = {}) {
    for (;;) {
      await this.reload();
      if (!this.places.length) {
        await this.chat.say('Let\'s add your first pickup place. It\'s your <strong>standard location</strong> too: every mileage figure starts there. A public spot near you works best.', { typing: 500 });
        const p = await placeForm(this.chat, this.kennel);
        if (!p) return;
        this.saved++;
        await this.chat.say(`Saved: ${esc(placeLine(p, this.config, fmtMoney))}. Families love a spot that's easy to find.`, { typing: 400 });
        continue;
      }
      await this.chat.say(`<strong>Your pickup places.</strong> Tap one to change or remove it, or add another.<br>${this.places.map((p) => esc(placeLine(p, this.config, fmtMoney))).join('<br>')}`, { typing: 400 });
      const pick = await this.chat.choose([
        ...this.places.map((p) => ({ label: p.label, value: p.id })),
        { label: '➕ Add a place', value: '__add' },
        { label: walk ? 'Next' : 'Done with places', value: '__done', primary: true }
      ], { stagger: 80 });
      if (pick === '__done') return;
      if (pick === '__add') {
        const p = await placeForm(this.chat, this.kennel);
        if (p) { this.saved++; await this.chat.say(`Added: ${esc(placeLine(p, this.config, fmtMoney))}.`, { typing: 400 }); }
        continue;
      }
      await this.onePlace(this.places.find((p) => p.id === pick));
    }
  }

  async onePlace(place) {
    if (!place) return;
    const what = await this.chat.choose([
      { label: 'Change it', value: 'change', primary: true },
      { label: 'Remove it', value: 'remove' },
      { label: 'Back', value: '' }
    ]);
    if (what === 'change') {
      const p = await placeForm(this.chat, this.kennel, place);
      if (p) { this.saved++; await this.chat.say(`Saved: ${esc(placeLine(p, this.config, fmtMoney))}.`, { typing: 400 }); }
      return;
    }
    if (what !== 'remove') return;
    const use = await actions.pickupPlaceUse(this.kennel.id, place.id);
    if (use.held) {
      await this.chat.say(esc(actions.placeHeldText(place.label, use.held, place.show_to_families ? 'I can hide it from families instead, so nobody new books there.' : '')), { typing: 400 });
      if (!place.show_to_families) return;
      const hide = await this.chat.choose([{ label: 'Hide it from families', value: 'hide', primary: true }, { label: 'Leave it', value: '' }]);
      if (hide !== 'hide') return;
      const list = this.places.map((l) => (l.id === place.id ? { ...l, show_to_families: false } : l));
      await kennelRepo.update(this.kennel.id, { pickup_locations: pickupLocations({ pickup_locations: list }) });
      this.saved++;
      await this.chat.say(`Done. ${esc(place.label)} is hidden from families; the pickups already there stay as they are.`, { typing: 400 });
      return;
    }
    const next = place.is_standard ? this.places.find((l) => l.id !== place.id) : null;
    const bits = [
      use.open.length ? `Its ${plural(use.open.length, 'open pickup time')} on your litters go${use.open.length === 1 ? 'es' : ''} with it.` : '',
      next ? `${esc(next.label)} becomes your standard location, where mileage starts.` : ''
    ].filter(Boolean).join(' ');
    await this.chat.say(`Remove <strong>${esc(place.label)}</strong>?${bits ? ` ${bits}` : ''}`, { typing: 300 });
    const sure = await this.chat.choose([{ label: 'Yes, remove it', value: 'yes', primary: true }, { label: 'Keep it', value: '' }]);
    if (sure !== 'yes') return;
    const res = await actions.removePickupPlace(this.kennel.id, place.id);
    this.saved++;
    await this.chat.say(`Removed ${esc(place.label)}${res.removedTimes ? `, with ${plural(res.removedTimes, 'open time')}` : ''}.`, { typing: 400 });
  }

  // --- Mileage and fees ------------------------------------------------------------------

  async fees() {
    await this.reload();
    if (await askTransportFees(this.chat, this.kennel)) this.saved++;
  }

  // --- Times for a litter ----------------------------------------------------------------

  async times({ litter = null } = {}) {
    await this.reload();
    if (!this.places.length) {
      await this.chat.say('Times need a place to happen, so let\'s add a pickup place first.', { typing: 400 });
      await this.placesStep();
      await this.reload();
      if (!this.places.length) return;
    }
    if (!this.litters.length) {
      await this.chat.say('You don\'t have an upcoming litter yet. Once you add one, ask me again and we\'ll set its pickup times.', { typing: 400 });
      return;
    }
    if (!litter) litter = await this.pickLitter('<strong>Which litter are these times for?</strong>');
    while (litter) {
      litter = await this.litterTimes(litter.id);
    }
  }

  async pickLitter(question, litters = this.litters) {
    if (litters.length === 1) return litters[0];
    await this.chat.say(question, { typing: 300 });
    const id = await this.chat.choose([
      ...litters.map((l) => ({ label: `${this.litterName(l)} (${litterTimes(l, this.bookings, this.today).text})`, value: l.id })),
      { label: 'Never mind', value: '' }
    ], { stagger: 80 });
    return litters.find((l) => l.id === id) || null;
  }

  // One litter: its times, then what to do. → the next litter to look at, or null.
  async litterTimes(litterId) {
    await this.reload();
    const litter = this.allLitters.find((l) => l.id === litterId);
    if (!litter) return null;
    const up = cleanSlots(litter.pickup_slots).filter((s) => s.date >= this.today);
    const name = this.litterName(litter);
    if (up.length) {
      const days = dayGroups(up);
      const shown = days.slice(0, SHOW_TIMES);
      const lines = shown.map((g) => this.dayLine(g, litter));
      await this.chat.say(`<strong>${esc(name)}'s pickup times:</strong><br>${lines.map(esc).join('<br>')}${days.length > shown.length ? `<br>…and ${plural(days.length - shown.length, 'more day')}.` : ''}`, { typing: 500 });
    } else {
      await this.chat.say(`${esc(name)} has no pickup times yet. Let's add some, so families can choose one on their status page.`, { typing: 400 });
    }
    const open = up.filter((s) => !this.bookings.get(s.id));
    const sources = this.litters.filter((l) => l.id !== litter.id && cleanSlots(l.pickup_slots).some((s) => s.date >= this.today));
    const pick = await this.chat.choose([
      { label: 'Add times', value: 'add', primary: !up.length },
      ...(up.length ? [{ label: 'Change a time', value: 'edit' }] : []),
      ...(open.length ? [{ label: 'Remove open times', value: 'remove' }] : []),
      ...(sources.length ? [{ label: 'Copy times from another litter', value: 'copy' }] : []),
      ...(up.length ? [{ label: 'A day\'s rule', sub: 'Standard boarding, or a package needed first', value: 'rule' }] : []),
      ...(this.litters.length > 1 ? [{ label: 'Another litter', value: 'other' }] : []),
      { label: 'Done with times', value: 'done', primary: Boolean(up.length) }
    ], { stagger: 80 });
    if (pick === 'add') await this.addTimes(litter);
    else if (pick === 'edit') await this.editTime(litter, up);
    else if (pick === 'remove') await this.removeTimes(open);
    else if (pick === 'copy') await this.copyTimes(litter, sources);
    else if (pick === 'rule') await this.dayRule(litter, up);
    else if (pick === 'other') return this.pickLitter('<strong>Which litter next?</strong>', this.litters.filter((l) => l.id !== litter.id));
    else return null;
    return litter;
  }

  // One day at one place: "Mar 6, 10:00 AM–2:00 PM at Library lot: 8 times, 2 booked
  // (Bean, Acorn); standard boarding applies".
  dayLine(g, litter) {
    const booked = g.slots.reduce((n, s) => n + Math.min(s.capacity, this.bookings.get(s.id) || 0), 0);
    const names = g.slots.flatMap((s) => this.events.filter((e) => e.details?.pickup_slot_id === s.id).map((e) => this.dogsById.get(e.subject_id)?.call_name)).filter(Boolean);
    const rule = ruleFor(litter, g.date);
    return `${fmtDate(g.date)}, ${timeRange({ start_time: g.slots[0].start_time, end_time: g.slots[g.slots.length - 1].end_time })} at ${this.placeName(g.location_id)}: `
      + `${plural(g.slots.length, 'time')}, ${booked ? `${booked} booked${names.length ? ` (${names.join(', ')})` : ''}` : 'all open'}${rule ? `; ${this.ruleText(rule)}` : ''}`;
  }

  heldText(slot) {
    const n = this.bookings.get(slot.id) || 0;
    const who = this.events.filter((e) => e.details?.pickup_slot_id === slot.id).map((e) => this.dogsById.get(e.subject_id)?.call_name).filter(Boolean);
    if (!n) return slot.capacity > 1 ? ` (${slot.capacity} families, open)` : ' (open)';
    return ` (${n >= slot.capacity ? 'full' : `${n} of ${slot.capacity}`}${who.length ? `: ${who.join(', ')}` : ', asked for'})`;
  }

  ruleText(r) {
    if (r?.boarding) return 'standard boarding applies';
    if (r?.requires_list_id) return `needs ${kennelChargeList(this.kennel).find((x) => x.id === r.requires_list_id)?.label || 'a package'}`;
    return 'nothing extra';
  }

  placeBoxes(checked = null) {
    const shown = this.places.filter((l) => l.show_to_families);
    const list = shown.length ? shown : this.places;
    return list.map((l, i) => `<label class="check-inline" style="display:block;"><input type="checkbox" class="kp-place" value="${esc(l.id)}"${(checked ? checked === l.id : i === 0) ? ' checked' : ''}> ${esc(l.label)}${l.show_to_families ? '' : ' <span class="faint">(hidden from families)</span>'}</label>`).join('');
  }

  // Times that overlap ones she has: said once, then Save again keeps them.
  overlapProblem(slots, made, skipId, warned) {
    const clash = slotConflicts(slots.filter((x) => x.id !== skipId), made);
    if (!clash.length) return '';
    const key = JSON.stringify(made.map((m) => [m.date, m.start_time, m.end_time, m.location_id]));
    if (warned.has(key)) return '';
    warned.add(key);
    const c = clash[0];
    return `${fmtDate(c.made.date)} ${timeRange(c.made)} at ${this.placeName(c.made.location_id)} overlaps your ${timeRange(c.existing)} at ${this.placeName(c.existing.location_id)}${clash.length > 1 ? ` (and ${clash.length - 1} more)` : ''}. If that's right, tap Save again.`;
  }

  async addTimes(litter) {
    const slots = cleanSlots(litter.pickup_slots);
    const warned = new Set();
    const ready = litter.estimated_ready_date && litter.estimated_ready_date > this.today ? litter.estimated_ready_date : '';
    const res = await this.chat.form({
      title: `<strong>New times for ${esc(this.litterName(litter))}.</strong><span class="kels-lead">One day at a time; a run of times is split for you.</span>`,
      html: `<div class="ck-inline">
          ${field('Date', `<input id="kp-date" type="date" min="${esc(this.today)}" value="${esc(ready)}">`, ready ? 'Their ready date, to start.' : '')}
          ${field('First time', '<input id="kp-from" type="time" value="10:00">')}
          ${field('Last one ends', '<input id="kp-to" type="time" value="14:00">')}
        </div>
        <div class="ck-inline">
          ${field('Each lasts', '<span style="display:inline-flex; gap:6px; align-items:center;"><input id="kp-len" type="number" min="5" step="5" value="30" style="width:6em;"> minutes</span>', 'Blank: one time, start to end.')}
          ${field('Families each', '<input id="kp-cap" type="number" min="1" step="1" value="1" style="width:6em;">')}
        </div>
        ${field('Where', this.placeBoxes())}`,
      submitLabel: 'Save',
      cancelLabel: 'Never mind',
      submit: async (root) => {
        const v = (s) => root.querySelector(s).value;
        const from = v('#kp-from');
        const to = v('#kp-to');
        const whole = /^\d\d:\d\d$/.test(from) && /^\d\d:\d\d$/.test(to) ? Number(to.slice(0, 2)) * 60 + Number(to.slice(3)) - (Number(from.slice(0, 2)) * 60 + Number(from.slice(3))) : 0;
        const { slots: made, error } = makeSlots({
          date: v('#kp-date'), from, to, length: v('#kp-len') || whole, capacity: v('#kp-cap'),
          locationIds: [...root.querySelectorAll('.kp-place:checked')].map((c) => c.value)
        });
        if (error) return error;
        if (made[0].date < this.today) return 'Pick today or a day after it.';
        const overlap = this.overlapProblem(slots, made, null, warned);
        if (overlap) return overlap;
        await actions.addPickupTimes(litter.id, made);
        return made;
      },
      reply: (made) => `Add ${plural(made.length, 'time')} on ${fmtDate(made[0].date)}`
    });
    if (!res.done) return;
    this.saved++;
    await this.chat.say(`Added ${plural(res.result.length, 'time')}. Families whose pup is picked can choose one on their status page.`, { typing: 400 });
  }

  async editTime(litter, up) {
    await this.chat.say('<strong>Which time?</strong> Anyone booked moves with it, and their status page shows the change.', { typing: 300 });
    const id = await this.chat.choose([
      ...up.slice(0, 30).map((s) => ({ label: `${fmtDate(s.date)}, ${timeRange(s)} at ${this.placeName(s.location_id)}${this.heldText(s)}`, value: s.id })),
      { label: 'Never mind', value: '' }
    ], { stagger: 40 });
    const s = up.find((x) => x.id === id);
    if (!s) return;
    const n = this.bookings.get(s.id) || 0;
    const warned = new Set();
    const res = await this.chat.form({
      title: '<strong>Change it here.</strong>',
      html: `<div class="ck-inline">
          ${field('Date', `<input id="ke-date" type="date" min="${esc(this.today)}" value="${esc(s.date)}">`)}
          ${field('Starts', `<input id="ke-from" type="time" value="${esc(s.start_time)}">`)}
          ${field('Ends', `<input id="ke-to" type="time" value="${esc(s.end_time)}">`)}
        </div>
        <div class="ck-inline">
          ${field('Where', `<select id="ke-place">${this.places.map((l) => opt(l.id, `${l.label}${l.show_to_families ? '' : ' (hidden from families)'}`, l.id === s.location_id)).join('')}</select>`)}
          ${field('Families', `<input id="ke-cap" type="number" min="${Math.max(1, n)}" step="1" value="${esc(s.capacity)}" style="width:6em;">`)}
        </div>`,
      submitLabel: 'Save',
      cancelLabel: 'Never mind',
      submit: async (root) => {
        const v = (q) => root.querySelector(q).value;
        const next = { date: v('#ke-date'), start_time: v('#ke-from'), end_time: v('#ke-to'), location_id: v('#ke-place'), capacity: v('#ke-cap') };
        if (next.start_time && next.end_time && next.start_time < next.end_time) {
          const overlap = this.overlapProblem(cleanSlots(litter.pickup_slots), [{ ...s, ...next }], s.id, warned);
          if (overlap) return overlap;
        }
        return actions.editPickupTime(litter.id, s.id, next);
      },
      reply: (r) => `${fmtDate(r.slot.date)}, ${timeRange(r.slot)}`
    });
    if (!res.done) return;
    this.saved++;
    const { moved, requests } = res.result;
    // Her say on a boarding charge or transport fee the move would replace.
    const { afterPickupApproval } = await import('./waitlistUI.js');
    for (const m of moved) if ((m.boardingKept || m.fee?.offer) && m.sale) await afterPickupApproval({ sale: m.sale, boardingKept: m.boardingKept, fee: m.fee });
    const who = moved.length + requests;
    await this.chat.say(`Saved.${who ? ` ${plural(who, 'family', 'families')} on it moved with it.` : ''}`, { typing: 400 });
  }

  async removeTimes(open) {
    const res = await this.chat.form({
      title: '<strong>Which open times should go?</strong><span class="kels-lead">Nobody has booked or asked for these.</span>',
      html: open.slice(0, 40).map((s) => `<label class="check-inline" style="display:flex;margin:6px 0;"><input type="checkbox" data-id="${esc(s.id)}"> ${esc(`${fmtDate(s.date)}, ${timeRange(s)} at ${this.placeName(s.location_id)}`)}</label>`).join(''),
      submitLabel: 'Remove these',
      cancelLabel: 'Never mind',
      submit: async (root) => {
        const ids = [...root.querySelectorAll('input[data-id]:checked')].map((b) => b.dataset.id);
        if (!ids.length) return 'Tick the times to remove, or tap Never mind.';
        return actions.removeOpenPickupTimes(ids);
      },
      reply: (n) => `Remove ${plural(n, 'time')}`
    });
    if (!res.done) return;
    this.saved++;
    await this.chat.say(`Removed ${plural(res.result, 'time')}.`, { typing: 300 });
  }

  async copyTimes(litter, sources) {
    const from = await this.pickLitter(`<strong>Copy which litter's times to ${esc(this.litterName(litter))}?</strong>`, sources);
    if (!from) return;
    const res = await actions.copyPickupTimes(from.id, litter.id, { today: this.today });
    this.saved++;
    const rules = [res.copied ? `${plural(res.copied, 'day rule')} came with them` : '', res.kept ? `${plural(res.kept, 'day')} kept ${res.kept === 1 ? 'its' : 'their'} own rule` : ''].filter(Boolean).join('; ');
    await this.chat.say(`Copied ${plural(res.count, 'time')} as open times${rules ? `; ${esc(rules)}` : ''}. Saves you typing them twice!`, { typing: 400 });
  }

  async dayRule(litter, up) {
    const dates = [...new Set(up.map((s) => s.date))];
    let date = dates[0];
    if (dates.length > 1) {
      await this.chat.say('<strong>Which day?</strong>', { typing: 300 });
      date = await this.chat.choose([
        ...dates.map((d) => ({ label: `${fmtDate(d)} (${this.ruleText(ruleFor(litter, d))})`, value: d })),
        { label: 'Never mind', value: '' }
      ], { stagger: 60 });
      if (!date) return;
    }
    const rate = Number(this.config.boarding_rate) || 0;
    await this.chat.say(`<strong>On ${esc(fmtDate(date))}…</strong>`, { typing: 300 });
    const pick = await this.chat.choose([
      { label: 'Nothing extra', value: 'none' },
      { label: 'Standard boarding applies', sub: rate ? `${fmtMoney(rate)} a day, from when the pup could go home until this day` : 'Set your standard boarding rate under Mileage & fees first', value: 'boarding' },
      ...kennelChargeList(this.kennel).map((x) => ({ label: `Requires: ${x.label}`, value: `x:${x.id}` })),
      { label: 'Never mind', value: '' }
    ], { stagger: 60 });
    if (!pick) return;
    const rule = pick === 'boarding' ? { boarding: true } : pick.startsWith('x:') ? { requires_list_id: pick.slice(2) } : null;
    await actions.setPickupDateRule(litter.id, date, rule);
    this.saved++;
    await this.chat.say(`Saved: ${esc(fmtDate(date))}, ${esc(this.ruleText(rule))}.`, { typing: 300 });
  }

  // --- Pickups she arranged outside the app ------------------------------------------------

  async outside() {
    await this.reload();
    const contacts = await contactRepo.getAll();
    const rows = () => pickupPups({ litters: this.litters, dogs: this.dogs, sales: this.sales, contacts, events: this.events, today: this.today });
    let list = rows();
    if (!list.length) return;
    const label = (r) => `${r.dog.call_name || r.dog.registered_name || 'Puppy'} — ${r.buyer?.name || 'their buyer'}${r.pickup ? ` (pickup ${fmtDate(r.pickup.event_date)})` : ''}`;
    await this.chat.say('<strong>One more: did you already set up any pickups outside the app?</strong> A time you agreed with a family by text or phone, say. Pick the pup and I\'ll put it on the calendar with their family from the sale.', { typing: 600 });
    for (;;) {
      const id = await this.chat.choose([
        ...list.map((r) => ({ label: label(r), value: r.sale.id })),
        { label: 'No, that\'s everyone', value: '', primary: true }
      ], { stagger: 60 });
      const row = list.find((r) => r.sale.id === id);
      if (!row) return;
      await this.chat.say(`Okay! I'll open the pickup form for ${esc(row.dog.call_name || 'this pup')}: one of your times, or any day, time and place, with the transport fee. I'll be right here.`, { typing: 400 });
      const { setPickupDialog } = await import('./setPickupDialog.js');
      const res = await setPickupDialog({ saleId: row.sale.id, name: row.buyer?.name || row.dog.call_name || 'their' });
      if (res) {
        const { afterPickupApproval } = await import('./waitlistUI.js');
        await afterPickupApproval(res);
        this.saved++;
        const e = res.event;
        await this.chat.say(`Got it: ${esc(row.dog.call_name || 'the pup')} goes home ${esc(fmtDate(e.event_date))}${e.details?.placement_time ? `, ${esc(e.details.placement_time)}` : ''}${e.details?.location ? ` at ${esc(e.details.location.split(',')[0])}` : ''}. One less thing to remember!`, { typing: 400 });
      } else {
        await this.chat.say('No change made.', { typing: 200 });
      }
      await this.reload();
      list = rows();
      if (!list.length) return;
      await this.chat.say('<strong>Any other pickups to add?</strong>', { typing: 300 });
    }
  }

  // --- Her website ---------------------------------------------------------------------

  async website() {
    if (editionFlags.demoMode) return;
    const { getWebsiteLink } = await import('../data/kennelportLinkStore.js');
    if (!(await getWebsiteLink(this.kennel.id))) return;
    await this.chat.say('Your KennelPort website is linked. <strong>Want me to send it an update now</strong>, so it matches everything here?', { typing: 500 });
    const go = await this.chat.choose([{ label: 'Update website', value: 'send', primary: true }, { label: 'Not now', value: '' }]);
    if (go !== 'send') { await this.chat.say('Okay. Ask me to <strong>Update my website</strong> whenever you\'re ready.', { typing: 300 }); return; }
    await this.chat.say('Sending…', { typing: 400 });
    const { pressUpdateWebsite } = await import('./websiteCard.js');
    const out = await pressUpdateWebsite(this.kennel);
    await this.chat.say(out.ok
      ? `Done! ${esc(out.text)}`
      : `That didn't go: ${esc(out.text)}${out.notLinked ? ' You can connect again in Settings, under Your website.' : ''}`);
  }

  async finish() {
    await this.outside();
    await this.website();
    await this.reload();
    const timed = this.litters.map((l) => [l, litterTimes(l, this.bookings, this.today)]).filter(([, t]) => t.times);
    const recap = [
      `${plural(this.places.length, 'pickup place')}`,
      ...timed.map(([l, t]) => `${this.litterName(l)}: ${t.text}`)
    ];
    await this.chat.say(this.saved
      ? `All set! Pickup's ready for your families: ${esc(recap.join('; '))}. They choose a time on their status page, and you approve it from your waitlist.`
      : 'Nothing changed this time; everything stays as it was. Pickup\'s in good shape!', { typing: 600 });
    return this.onExit('done');
  }
}
