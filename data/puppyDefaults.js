// puppyDefaults.js — what a new puppy record inherits from its litter. Shared by
// the Litter page's Add Puppy / Add several puppies forms (assets/puppyForm.js)
// and the guided "Record a new litter" flow (data/guidedLitter.js), so a pup is
// filled in the same way whichever door she used. Pure: no db, no DOM.
import { todayYMD } from './dateUtils.js';

// Fields carried from the litter onto each new puppy record. whelp_date only
// carries into date_of_birth once it's an actual (not projected) date — a
// litter can still be "Expected" with a future whelp_date when placeholders
// get added, and Dog rejects a future date_of_birth outright.
// A pup's breeder kennel (also dog.js on linking a litter): your own dam's
// kennel; on a foster-in litter the outside dam's kennel (her owner bred it,
// guide §25); else none. Never the pup's filing kennel, which is the litter's.
export function breederKennelFor(litter, dam) {
  if (!dam || !dam.kennel_id) return null;
  if (['owned', 'co_owned'].includes(dam.ownership_type)) return dam.kennel_id;
  return litter?.foster_direction === 'foster_in' ? dam.kennel_id : null;
}

// A pup of a foster-in litter is Fostered (guide §25): in her care to sell, filed and
// offered like Owned, its owner the litter's foster partner. Null for any other litter.
export function fosterOwnership(litter) {
  if (litter?.foster_direction !== 'foster_in') return null;
  return { ownership_type: 'fostered', owner_contact_id: litter.foster_partner_contact_id || null };
}

export function baseFromLitter(litter, dam) {
  return {
    litter_id: litter.id,
    dam_id: litter.dam_id || null,
    sire_id: litter.sire_id || null,
    breed: dam?.breed || '',        // breed comes from the dam
    date_of_birth: (litter.whelp_date && litter.whelp_date <= todayYMD()) ? litter.whelp_date : '',
    status: 'puppy',
    ownership_type: 'owned',
    ...fosterOwnership(litter),
    breeder_kennel_id: breederKennelFor(litter, dam),
    // Kennel scope (Multi-Kennel Spec §6): the pup is ours (or fostered), so it is filed under
    // the LITTER's kennel, not the dam's (on foster-in that's somebody else's).
    kennel_id: litter.kennel_id || null
  };
}
