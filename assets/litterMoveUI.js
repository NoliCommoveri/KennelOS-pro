// litterMoveUI.js — "Move to kennel…" on the Litter page (End-State guide §25):
// asks which of her own kennels, shows what goes with the litter
// (data/litterMove.js planLitterMove) or why it has to stay, then files the
// litter, its pups, their sales, contracts and documents, and its pairing under
// the new kennel through their repos. Loaded by litter.js only when she picks it.
import { litterRepo } from '../data/litterRepo.js';
import { pairingRepo } from '../data/pairingRepo.js';
import { dogRepo } from '../data/dogRepo.js';
import { saleRepo } from '../data/saleRepo.js';
import { contractRepo } from '../data/contractRepo.js';
import { documentRepo } from '../data/documentRepo.js';
import { waitlistOfferRepo } from '../data/waitlistOfferRepo.js';
import { waitlistEntryRepo } from '../data/waitlistEntryRepo.js';
import { assertOwnKennel } from '../data/kennelScope.js';
import { planLitterMove, moveSummary } from '../data/litterMove.js';
import { confirmModal, selectModal, alertModal } from './ui.js';

const uniqueById = (rows) => [...new Map(rows.map((r) => [r.id, r])).values()];

// `others`: her own live kennels other than the litter's, [{ id, kennel_name }].
// → true when it moved.
export async function moveLitterToKennel({ litter, others, kennelName, pairing = null }) {
  const to = others.length === 1 ? others[0].id : await selectModal({
    title: 'Move this litter to…',
    label: 'Kennel',
    options: others.map((k) => ({ value: k.id, label: k.kennel_name })),
    defaultValue: others[0].id,
    confirmLabel: 'Next'
  });
  if (!to) return false;
  await assertOwnKennel(to, 'Litter');

  const puppies = await dogRepo.getByLitter(litter.id);
  const sales = (await Promise.all(puppies.map((d) => saleRepo.getByDog(d.id)))).flat();
  const [byDog, bySale, dogDocs, offers, entries, pairingLitters] = await Promise.all([
    Promise.all(puppies.map((d) => contractRepo.getByDog(d.id))),
    Promise.all(sales.map((s) => contractRepo.getBySale(s.id))),
    Promise.all(puppies.map((d) => documentRepo.getByDog(d.id, { includeArchived: true }))),
    waitlistOfferRepo.getByLitter(litter.id),
    waitlistEntryRepo.getAll({ includeArchived: true }),
    litter.pairing_id ? litterRepo.getAllForPairing(litter.pairing_id) : []
  ]);
  const contracts = uniqueById([...byDog.flat(), ...bySale.flat()]);
  const contractDocs = (await Promise.all(contracts.map((c) => documentRepo.getByContract(c.id, { includeArchived: true })))).flat();
  const plan = planLitterMove({
    litter, toKennelId: to, kennelName, puppies, pairing, pairingLitters,
    sales, contracts, documents: uniqueById([...dogDocs.flat(), ...contractDocs]), offers, entries
  });
  if (plan.blocked) {
    await alertModal({ title: 'This litter stays put', message: plan.blocked });
    return false;
  }

  const goes = moveSummary(plan.edits);
  const ok = await confirmModal({
    title: `Move to ${kennelName(to)}?`,
    message: `${goes ? `Moving with it: ${goes}. ` : ''}Its puppies go on ${kennelName(to)}'s waitlist and website from now on, and its money counts in ${kennelName(to)}'s reports.`,
    confirmLabel: 'Move litter'
  });
  if (!ok) return false;

  const give = { kennel_id: to };
  for (const id of plan.edits.pairings) await pairingRepo.update(id, give);
  await litterRepo.update(litter.id, give);
  for (const id of plan.edits.dogs) await dogRepo.update(id, give);
  for (const id of plan.edits.sales) await saleRepo.update(id, give);
  for (const id of plan.edits.contracts) await contractRepo.update(id, give);
  for (const id of plan.edits.documents) await documentRepo.update(id, give);
  return true;
}
