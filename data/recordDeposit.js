// recordDeposit.js — a deposit recorded with Record a payment (assets/paymentScheduleUI.js):
// the sale's deposit is marked received, as Edit or Deposit received marks it, never
// added to the payments on the schedule. A family on the waitlist is placed through
// waitlistActions. Loaded only when the deposit is owed. Every edition.
import { saleRepo } from './saleRepo.js';
import { waitlistOfferRepo } from './waitlistOfferRepo.js';
import { waitlistEntryRepo } from './waitlistEntryRepo.js';
import { otherClaims } from './saleChecks.js';
import { depositPayChanges } from './discounts.js';
import { newPayment, paymentsWith } from './paymentSchedule.js';

const fmtMoney = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const cents = (n) => Math.round(n * 100) / 100;

// How many other live claims on the pup this deposit ends.
export async function claimsEndedBy(sale) {
  const [sales, offers] = await Promise.all([saleRepo.getByDog(sale.dog_id), waitlistOfferRepo.getAll()]);
  return otherClaims(sale.dog_id, { sales, offers, exceptSaleId: sale.id }).length;
}

// Record it. `owed`: what the statement still asks of the deposit; `discount`: the one
// given with it (discounts.methodSavings), or null. Less than what they send is refused:
// the deposit is received whole. Money beyond it is recorded as a payment on the schedule.
// → { sale, payment: that payment | null, placed: { entry_id, dog_id, sale_id, result } | null }
export async function recordDeposit(saleId, { owed, amount, date, method = '', accountId = '', reference = '', discount = null } = {}) {
  // Checks the amount and the date, and says what's missing.
  const money = newPayment({ amount, date, method, account_id: accountId, reference });
  const asked = cents(owed - (discount?.amount || 0));
  if (money.amount < asked) {
    throw new Error(`The deposit is ${fmtMoney(asked)}. If you agreed on less, change the deposit in the sale's Edit first.`);
  }
  const sale = await saleRepo.getById(saleId);
  if (!sale || sale.is_archived) throw new Error('This sale is no longer here.');
  if (sale.deposit_date || sale.status !== 'deposit_pending') throw new Error('This deposit is already recorded. Close this and look at Money received.');

  const paid = { paidVia: accountId || null, discount };
  const pick = (await waitlistOfferRepo.getAll()).find((o) => !o.is_archived && o.outcome === 'open' && o.sale_id === sale.id && o.chosen_dog_id === sale.dog_id);
  const entry = pick || sale.side_entry_id ? await waitlistEntryRepo.getById(pick ? pick.entry_id : sale.side_entry_id) : null;
  const listed = entry && !entry.is_archived && !entry.off_list && entry.status === 'active';
  const actions = await import('./waitlistActions.js');
  let placed = null;
  if (listed) {
    const result = pick ? await actions.confirmDeposit(pick.id, { date, ...paid }) : await actions.confirmSideDeposit(sale.id, { date, paidDate: date, ...paid });
    placed = { entry_id: entry.id, dog_id: sale.dog_id, sale_id: sale.id, result };
  } else {
    await saleRepo.update(sale.id, { status: 'deposit_paid', deposit_date: date, ...depositPayChanges(sale, paid) });
    if (await claimsEndedBy(sale)) await actions.settleOtherClaims(sale.id, { date });
  }

  // How it was paid, only into fields she left empty; the rest of the money, if any.
  const fresh = await saleRepo.getById(sale.id);
  const over = cents(money.amount - asked);
  const payment = over > 0 ? { ...money, amount: over } : null;
  const changes = {
    ...(method && !fresh.payment_method ? { payment_method: method } : {}),
    ...(money.reference && !fresh.payment_reference ? { payment_reference: money.reference } : {}),
    ...(payment ? { payments: paymentsWith(fresh, payment) } : {})
  };
  return { sale: Object.keys(changes).length ? await saleRepo.update(sale.id, changes) : fresh, payment, placed };
}
