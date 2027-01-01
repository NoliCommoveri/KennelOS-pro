// registryNames.js — the one-time move of dogs saved with a registry's code onto its name
// ("KSS" → "Kinoloski Savez Republike Srbije"; registryCountries.registryName). The
// pedigree import fills in the name itself; this does the dogs already on file, once per
// device (settings flag): every dog, archived and pedigree-only ones too, its main registry
// and its additional ones. A registry not on the list stays as it is, and a number is never
// touched, so a code printed in one stays there. Through dogRepo, so sync, the backup
// reminder and the website strip see it. Not over the tour's sample data. Loaded by app.js
// while the flag is unset.
import { dogRepo } from './dogRepo.js';
import { registryName } from './registryCountries.js';
import { hasSampleData, getRegistryNamesFilled, markRegistryNamesFilled } from './settings.js';

/** What a dog's registries change to, or null when they stay. Pure. */
export function registryNameChanges(dog) {
  const changes = {};
  const named = registryName(dog?.registry);
  if (named && named !== String(dog.registry).trim()) changes.registry = named;
  const more = Array.isArray(dog?.additional_registrations) ? dog.additional_registrations : [];
  const moved = more.map((r) => (r ? { ...r, registry: registryName(r.registry) } : r));
  if (moved.some((r, i) => r && r.registry !== String(more[i].registry ?? '').trim())) changes.additional_registrations = moved;
  return Object.keys(changes).length ? changes : null;
}

/** → how many dogs changed. With no dogs yet it isn't done: a backup restored later brings them. */
export async function fillRegistryNames() {
  if (getRegistryNamesFilled() || hasSampleData()) return 0;
  let n = 0;
  const dogs = await dogRepo.getAll({ includeArchived: true, includePedigreeOnly: true });
  if (!dogs.length) return 0;
  for (const dog of dogs) {
    const changes = registryNameChanges(dog);
    if (!changes) continue;
    // An old record that can't be saved (no breed, say) stays as it is, and the rest go on.
    try { await dogRepo.update(dog.id, changes); n++; } catch { /* left as it was */ }
  }
  markRegistryNamesFilled();
  return n;
}
