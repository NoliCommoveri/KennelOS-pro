// pickupSetup.js — Kels's "Set up pickup" (End-State guide §33; the pickup rules are
// §29 Pickup and docs/KennelOS_Family_Requests_Plan.md §4–§5): what she already has
// in a few lines (her places and what each charges, her mileage settings, each
// upcoming litter's times), a place's fee as one of three kinds (by the mile, a flat
// fee, free), and the pups whose pickup she may have arranged outside the app. Pure:
// no db. The task's screens are assets/pickupSetupUI.js.
import { pickupLocations, cleanSlots, placeMiles } from './pickupSlots.js';
import { placeFee } from './transportFee.js';
import { transportSummary } from './waitlistRules.js';
import { pickupFor } from './goHome.js';
import { isOpenSale } from './vocab.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const money = (n) => `$${Number(n).toFixed(2)}`;

// A place's fee, as she thinks of it: a set fee above 0 is flat, a set 0 is free,
// none is her fee per mile on its miles.
export const FEE_KINDS = Object.freeze([
  { value: 'mile', label: 'By the mile' },
  { value: 'flat', label: 'Flat fee' },
  { value: 'free', label: 'Free' }
]);

export function feeKind(place) {
  if (Number.isFinite(place?.transport_fee)) return place.transport_fee > 0 ? 'flat' : 'free';
  return 'mile';
}

// The place's `transport_fee` for a kind and the amount she typed. → { fee, problem }
export function feeFromKind(kind, amount) {
  if (kind === 'free') return { fee: 0, problem: '' };
  if (kind === 'flat') {
    const n = Number(amount);
    if (String(amount ?? '').trim() === '' || !Number.isFinite(n) || n <= 0) return { fee: null, problem: 'Type the flat fee, or choose Free.' };
    return { fee: Math.round(n * 100) / 100, problem: '' };
  }
  return { fee: null, problem: '' };
}

// One place in a line: "Library lot · 12 mi · $25.00 flat". `config`: waitlistConfig.
export function placeLine(place, config = {}, fmtMoney = money) {
  const m = placeMiles(place);
  const parts = [place.label];
  if (place.is_standard) parts.push('your standard location');
  else parts.push(m == null ? 'miles not set' : `${m} mi`);
  const kind = feeKind(place);
  if (kind === 'flat') parts.push(`${fmtMoney(place.transport_fee)} flat`);
  else if (kind === 'free') parts.push('free');
  else {
    const f = placeFee(place, config);
    parts.push(f == null ? (m == null ? 'by the mile (add its miles)' : 'by the mile (no fee per mile set)') : f.fee > 0 ? `${fmtMoney(f.fee)} by the mile` : 'free by the mile');
  }
  if (!place.show_to_families) parts.push('hidden from families');
  return parts.join(' · ');
}

// The litters she'd set pickup times for: every one not closed or archived, the
// soonest ready first.
export function pickupLitters(litters) {
  const when = (l) => l.estimated_ready_date || l.whelp_date || '9999';
  return (litters || []).filter((l) => l && !l.is_archived && l.status !== 'closed').sort((a, b) => when(a).localeCompare(when(b)));
}

// A litter's times from today on. → { days, times, held, text }
export function litterTimes(litter, bookings = new Map(), today = '') {
  const up = cleanSlots(litter?.pickup_slots).filter((s) => s.date >= today);
  const days = new Set(up.map((s) => s.date)).size;
  const held = up.reduce((n, s) => n + Math.min(s.capacity, bookings.get(s.id) || 0), 0);
  const text = up.length ? `${plural(days, 'day')}, ${plural(up.length, 'time')}${held ? `, ${held} booked` : ', none booked yet'}` : 'no times yet';
  return { days, times: up.length, held, text };
}

// What she has, as lines for Kels's first message. `litterName`: litter → its name.
// → { lines: [string], any: boolean }
export function pickupSummary({ kennel, config, litters = [], bookings = new Map(), today = '', litterName = (l) => l.nickname || 'A litter', fmtMoney = money }) {
  const places = pickupLocations(kennel);
  const lines = [];
  if (places.length) {
    lines.push(`Pickup places: ${places.length}`);
    for (const p of places) lines.push(`• ${placeLine(p, config, fmtMoney)}`);
  } else lines.push('Pickup places: none yet');
  const fees = transportSummary(config, null, fmtMoney);
  lines.push(fees ? `Mileage: ${fees.replace(/^Transport /, '')}` : 'Mileage: no fee per mile set');
  const ls = pickupLitters(litters);
  for (const l of ls) lines.push(`${litterName(l)}: ${litterTimes(l, bookings, today).text}`);
  const any = places.length > 0 || Number(config?.mileage_rate) > 0 || ls.some((l) => litterTimes(l, bookings, today).times > 0);
  return { lines, any };
}

// Pups whose pickup she may have arranged outside the app: each open sale of a pup in
// these litters, with its buyer and the pickup it has from today on (or null). The
// ones with none first, then by pup name. `events`: the pups' placement events.
// → [{ sale, dog, buyer, pickup }]
export function pickupPups({ litters = [], dogs = [], sales = [], contacts = [], events = [], today = '' }) {
  const litterIds = new Set(litters.map((l) => l.id));
  const dogById = new Map(dogs.filter((d) => litterIds.has(d.litter_id)).map((d) => [d.id, d]));
  const contactById = new Map(contacts.map((c) => [c.id, c]));
  const name = (d) => d.call_name || d.registered_name || 'Puppy';
  return sales.filter((s) => isOpenSale(s) && dogById.has(s.dog_id)).map((sale) => {
    const pickup = events.filter((e) => e.subject_id === sale.dog_id && pickupFor(sale)(e) && e.event_date >= today)
      .sort((a, b) => a.event_date.localeCompare(b.event_date))[0] || null;
    return { sale, dog: dogById.get(sale.dog_id), buyer: contactById.get(sale.buyer_contact_id) || null, pickup };
  }).sort((a, b) => (a.pickup ? 1 : 0) - (b.pickup ? 1 : 0) || name(a.dog).localeCompare(name(b.dog)));
}
