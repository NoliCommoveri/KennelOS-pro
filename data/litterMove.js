// litterMove.js — "Move to kennel…" on a litter (End-State guide §25, Multi-Kennel
// Scope Spec §6): which records go with a litter when she files it under another
// of her own kennels. PURE: no db, no DOM, so tests/litterMove.test.js runs it
// without a browser; the Litter page applies the plan through the repos.
//
// A litter's kennel decides whose waitlist offers its puppies, which website shows
// it and which kennel's reports count it, and it is stamped once, at create. A
// foster litter filed under her main kennel by mistake (the dam's kennel, or the
// kennel picked at the top) has to move with everything that copied that stamp:
//   - the litter;
//   - its puppies she owns (owned / co-owned) still filed under the old kennel;
//   - their sales, and the contracts and documents of those sales and puppies,
//     still filed under the old kennel;
//   - its pairing, when it is under the old kennel and has no other live litter
//     still there.
// Expenses aren't stamped: they follow their litter or dog (scopePredicates).
// Records already under some other kennel (a keeper moved since) stay where she put them.
//
// Refused while families on the old kennel's waitlist hold anything on the litter
// (an offer row, or a placement through one of its sales): moving it would take
// their turns or their pup off their own list.

const OWNED = new Set(['owned', 'co_owned', 'fostered']);

// → { blocked: string|null, edits: { litters, dogs, pairings, sales, contracts, documents } }
// each a list of record ids to give `toKennelId`.
export function planLitterMove({
  litter, toKennelId, kennelName = (id) => id,
  puppies = [], pairing = null, pairingLitters = [],
  sales = [], contracts = [], documents = [], offers = [], entries = []
} = {}) {
  const edits = { litters: [], dogs: [], pairings: [], sales: [], contracts: [], documents: [] };
  if (!litter) return { blocked: 'That litter is no longer here.', edits };
  const from = litter.kennel_id || null;
  if (!toKennelId) return { blocked: 'Pick the kennel to move it to.', edits };
  if (toKennelId === from) return { blocked: `It's already under ${kennelName(from)}.`, edits };

  const liveOffers = offers.filter((o) => o && o.litter_id === litter.id && !o.is_archived);
  if (liveOffers.length) {
    return {
      blocked: `Families on ${kennelName(from)}'s waitlist already have turns on this litter, so it has to stay on that list. Move it before you offer it to anyone.`,
      edits
    };
  }

  const fromOld = (r) => r && !r.is_archived && r.kennel_id === from;
  const fromOldAny = (r) => r && r.kennel_id === from; // archived history moves too
  edits.litters.push(litter.id);

  const pups = puppies.filter((d) => d && d.litter_id === litter.id && OWNED.has(d.ownership_type) && d.kennel_id === from);
  edits.dogs = pups.map((d) => d.id);
  const pupIds = new Set(edits.dogs);

  const pupSales = sales.filter((s) => fromOldAny(s) && pupIds.has(s.dog_id));
  edits.sales = pupSales.map((s) => s.id);
  const saleIds = new Set(edits.sales);

  const placed = entries.filter((e) => e && !e.is_archived && e.placed_sale_id && saleIds.has(e.placed_sale_id));
  if (placed.length) {
    return {
      blocked: `A family on ${kennelName(from)}'s waitlist was placed with a pup from this litter, so it has to stay on that list.`,
      edits: { litters: [], dogs: [], pairings: [], sales: [], contracts: [], documents: [] }
    };
  }

  edits.contracts = contracts
    .filter((c) => fromOldAny(c) && ((c.related_sale_id && saleIds.has(c.related_sale_id)) || (c.related_dog_id && pupIds.has(c.related_dog_id))))
    .map((c) => c.id);
  const contractIds = new Set(edits.contracts);
  edits.documents = documents
    .filter((d) => fromOldAny(d) && ((d.dog_id && pupIds.has(d.dog_id)) || (d.contract_id && contractIds.has(d.contract_id))))
    .map((d) => d.id);

  if (pairing && pairing.kennel_id === from) {
    const othersStay = pairingLitters.some((l) => l && l.id !== litter.id && fromOld(l));
    if (!othersStay) edits.pairings.push(pairing.id);
  }
  return { blocked: null, edits };
}

// One line for the confirm: what goes with the litter. → '6 puppies, 2 sales and the pairing'
export function moveSummary(edits) {
  const n = (count, one, many) => (count ? `${count} ${count === 1 ? one : many}` : '');
  const parts = [
    n(edits.dogs.length, 'puppy', 'puppies'),
    n(edits.sales.length, 'sale', 'sales'),
    n(edits.contracts.length, 'contract', 'contracts'),
    n(edits.documents.length, 'document', 'documents'),
    edits.pairings.length ? 'the pairing' : ''
  ].filter(Boolean);
  if (!parts.length) return '';
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
