// fosteredPups.js — the one-time move of foster-in puppies onto the Fostered ownership
// (guide §25). Before Fostered existed, a pup of a foster-in litter was saved as Owned;
// once per device (settings flag), every such pup still a puppy becomes Fostered, its
// owner the litter's foster partner when it had none or had her as owner. A pup grown
// past Puppy stays as it is (she may have bought it). Through dogRepo, so sync and the
// backup reminder see it. Not over the tour's sample data, which makes Fostered pups
// itself. Loaded by app.js only in an edition with fostering, while the flag is unset.
// Saving a litter (litter.js) keeps its puppies in step the same way, every time
// (syncLitterPups): made foster-in, its Owned puppies become Fostered; its foster
// partner changed, the pups owned by the old one go to the new one; no longer
// foster-in, its Fostered puppies go back to Owned.
import { dogRepo } from './dogRepo.js';
import { litterRepo } from './litterRepo.js';
import { getMyContactId } from './kennelSetup.js';
import { hasSampleData, getFosteredPupsMigrated, markFosteredPupsMigrated } from './settings.js';

/** What a foster-in litter's Owned puppy changes to, or null when it stays. Pure. */
export function fosteredChanges(dog, litter, myContactId = null) {
  if (litter?.foster_direction !== 'foster_in' || !dog || dog.litter_id !== litter.id) return null;
  if (dog.ownership_type !== 'owned' || dog.status !== 'puppy' || dog.pedigree_only) return null;
  const changes = { ownership_type: 'fostered' };
  if (litter.foster_partner_contact_id && (!dog.owner_contact_id || dog.owner_contact_id === myContactId)) {
    changes.owner_contact_id = litter.foster_partner_contact_id;
  }
  return changes;
}

/** What a pup changes to when its litter is saved from `before` to `after`, or null. Pure. */
export function litterFosterChanges(dog, before, after, myContactId = null) {
  if (!dog || !after || dog.litter_id !== after.id || dog.pedigree_only) return null;
  const was = before?.foster_direction === 'foster_in' ? before.foster_partner_contact_id || null : undefined;
  if (after.foster_direction === 'foster_in') {
    const now = after.foster_partner_contact_id || null;
    if (dog.ownership_type === 'fostered') {
      return was !== undefined && was !== now && dog.owner_contact_id === was && now ? { owner_contact_id: now } : null;
    }
    return fosteredChanges(dog, after, myContactId);
  }
  if (was === undefined || dog.ownership_type !== 'fostered') return null;
  const changes = { ownership_type: 'owned' };
  if (!dog.owner_contact_id || dog.owner_contact_id === was) changes.owner_contact_id = myContactId || null;
  return changes;
}

/** Keeps a saved litter's puppies in step with its foster arrangement. → how many changed. */
export async function syncLitterPups(before, after) {
  const me = getMyContactId();
  let n = 0;
  for (const dog of await dogRepo.getByLitter(after.id)) {
    const changes = litterFosterChanges(dog, before, after, me);
    if (changes) { await dogRepo.update(dog.id, changes); n++; }
  }
  return n;
}

export async function migrateFosteredPups() {
  if (getFosteredPupsMigrated() || hasSampleData()) return;
  const me = getMyContactId();
  const litters = (await litterRepo.getAll({ includeArchived: true })).filter((l) => l.foster_direction === 'foster_in');
  for (const litter of litters) {
    for (const dog of await dogRepo.getByLitter(litter.id)) {
      const changes = fosteredChanges(dog, litter, me);
      if (changes) await dogRepo.update(dog.id, changes);
    }
  }
  markFosteredPupsMigrated();
}
