// waitlistActions.js — the waitlist's multi-step writes (Waitlist Spec §5–§6;
// End-State guide §29): approve, decline, fee received, withdraw, remove, the
// second-pass undo, re-apply, the manual position override, and the offer flow
// (open picks, offer the next family, record an outcome — accept creates the
// Sale). Pages and Today's nudges call these rather than stitching repo writes
// together. Every decision comes from waitlistRules.js; this module only writes.
//
// W1 sends nothing: no emails, no status page. She messages families herself.
// Nothing here runs on page load: every write follows a tap (Spec §0).
//
// Offers are TURNS (Spec §16.1, decided 2026-10-08): one family at a time across
// the kennel's open litters, each turn covering every open litter they match.
//
// When are turns offered without her picking the family? Only when a turn closes
// (deposit received / passed / no response, or the family left the list while
// holding it) AND she has turned automatic offers on for that moment
// (waitlist_config.auto_offer_on — none by default, decided 2026-10-06; per moment
// since 2026-10-08, waitlistRules.autoOffers) — the turn moves on,
// and every such offer is RETURNED so the page can tell her who to contact. With
// automatic offers off, the same moments return who is next (`waiting`) and offer
// nobody. Actions on one family (fee received, a fee-waived approval, an undo)
// never make offers on any litter (decided 2026-10-06): she offers from "Next: …
// Offer to them".
//
// Accepting is two steps (decided 2026-10-06): the family PICKS a pup (a
// deposit-pending Sale holds it; the offer stays open, the pick can be switched)
// and then sends the deposit within the same respond-by window. Only the deposit
// makes the offer `accepted`, places the family, and moves the turn on. No deposit
// by the deadline = no response: the Sale is cancelled and the pup is free again.
import { db, dataTables } from './db.js';
import { kennelRepo } from './kennelRepo.js';
import { creditsOf, feeCharge, allocateCredits, creditsWithCarried, carriedCredit, carriedCreditsOf, newCredit } from './receivedCredits.js';
import { getSaleStatement, paidBesidesCredits, paidOnSaleByPart, getSaleFeeCredit } from './incomeView.js';
import { contactRepo } from './contactRepo.js';
import { waitlistEntryRepo, syncContactWaitlistStatus } from './waitlistEntryRepo.js';
import { waitlistOfferRepo } from './waitlistOfferRepo.js';
import { waitlistProgramRepo } from './waitlistProgramRepo.js';
import { litterRepo } from './litterRepo.js';
import { pairingRepo } from './pairingRepo.js';
import { dogRepo } from './dogRepo.js';
import { saleRepo } from './saleRepo.js';
import { depositPayChanges } from './discounts.js';
import { familySale, pupBirthDate, withExtraRequest } from './familyExtras.js';
import { withPickupRequest, pickupFrom, pickupWish, pendingPickupRequests } from './familyPickup.js';
import { pickupLocations, timeRange, ruleFor, standardBoarding, slotBookings, familySlots, cleanSlots, placeMiles, busyWindows, openTimes, driveClashes, drivePerMile, parseClock, withDateRule, copyDateRules, placeUse } from './pickupSlots.js';
import { pickupFor, PICKUP_TITLE, DROPOFF_TITLE, BOARDING_TITLE } from './goHome.js';
import { eventRepo } from './eventRepo.js';
import { placeFee } from './transportFee.js';
import { kennelChargeList, kennelChargeGroups, chargeFromPriceList, saleExtraCharges } from './extraCharges.js';
import { expectedPricing } from './saleDefaults.js';
import { todayYMD, kennelToday, kennelNow, addDaysToYMD } from './dateUtils.js';
import { applicationMergeBlocker, applicationMergeChanges } from './applicationDuplicates.js';
import { replaceAndDelete, mergeDuplicate, mergeBlocker } from './recordMerge.js';
import { CLOUD_DATA_CHANGED_EVENT } from './settings.js';
import { RELEASED_SALE_STATUSES, SALE_END_REASON, BOARDING_FREQUENCY_OPTIONS, registrationsForPurposes, descriptor } from './vocab.js';
import {
  waitlistConfig, openDays, businessDays, closedDates, liveClosedDates, feeForEntry, feeDueDate, anchorDate, canUndoRemoval, canUndoWithdrawal, canUndoDecline, canUndoExpire, canUndoFeeReceived, passToForgive,
  respondByDate, respondBy, deadlineKey, isTimeOfDay, countsAsPass, shouldRemoveForPasses, maxPassesFor, passesUsed, isPupAvailable,
  turnSpent, eligiblePupsFor, isAwaitingDeposit, canSwitchAcceptedPick, undoPassBlocker, autoOffers, closingTrigger,
  prefChangeLines, turnIdOf, turnOffers, openTurns, nextTurn, nextTurns, turnLittersFor, joinsOpenTurn, joinsOpenTurns, aheadInTheWay, undoPassHolders,
  splitPrepassed, prepassFor, prepassTargets, passReasonOf, passedBefore, lostSaleFamily, isSideSalePending, sideSaleOf, sideSaleBlocker, sideSaleIssues, answersToFit, sideSaleInOrderAt,
  turnIsEmpty, emptiedTurns, turnRespondBy, turnDeadline, joinRespondBy, onOpenDay, holdsTurn, PREPASSED_NOTE, isPrepassedRow, offerBlocker, nextOfferedTurn, entryName, isFamilyPageOnly, familyPageBlocker, familyPagePlan,
  FAMILY_DETAIL_KEYS, isHeldPick, saleBuyerPath, activityBy
} from './waitlistRules.js';
import { contactFromApplication, saleKennelId } from './waitlistFamilyRules.js';
import { pulledFrom, saleBlocker } from './saleChecks.js';
import { restoreHeldPup } from './pendingSale.js';

// Every action here is one transaction over her data tables (K6-13): a deposit, a pass
// across a turn's litters, a back-out — each makes several writes, and a phone that
// reclaims the tab, a reload or a crash halfway must leave none of them, not some.
// Moving the list on to the next turn is part of the action. An action another one
// calls joins its transaction. Only IndexedDB is awaited inside (no network, no
// timers), which is what keeps a Dexie transaction open. The scope handed to Dexie must
// itself be an `async` function: Dexie keeps its transaction across native `await`s
// only then (a plain arrow returning the action's promise loses it after the first
// write that returns through another async function: PrematureCommitError).
function atomic(fn) {
  return (...args) => db.transaction('rw', dataTables(), async () => await fn(...args));
}

const nowISO = () => new Date().toISOString();
// The kennel's own date (D11): every action that sets or reads a waitlist deadline
// defaults its day to this, never the device's.
const kennelDay = async (kennelId) => kennelToday(kennelId ? await kennelRepo.getById(kennelId) : null);

// When a turn offered on `date` starts (Waitlist Timers plan §4): the kennel's now
// when `date` is its today (or unset), else that day, which the hours model starts
// at her families' waking hours.
const turnStart = (kennel, date) => { const now = kennelNow(kennel); return !date || date === now.date ? now : { date, time: null }; };
// A deadline ({ date, time }) as an offer row's fields.
const dueFields = (due) => ({ respond_by_date: due.date, respond_by_time: due.time || null });
const sameDue = (o, due) => o.respond_by_date === due.date && (o.respond_by_time || null) === (due.time || null);

const appendNote = (notes, line) => [notes, line].filter(Boolean).join('\n');
const money = (v) => `$${Number(v).toFixed(2)}`;

async function load(entryId) {
  const entry = await waitlistEntryRepo.getById(entryId);
  if (!entry) throw new Error('That waitlist entry no longer exists.');
  return entry;
}

function requireStatus(entry, allowed, verb) {
  if (!allowed.includes(entry.status)) throw new Error(`Can't ${verb} a family whose status is "${entry.status}".`);
}

// An undo that would reopen a closed entry is refused once the family has a newer
// live one on the same list (they re-applied), so they're never on it twice. The same
// family: the same contact, or (K6b-7: a declined or withdrawn application usually has
// no contact yet, linked only at approve) the same email, the contact's or the one
// they applied with.
async function assertNotReapplied(entry, what) {
  const emailOf = async (e) => String((e.contact_id && (await contactRepo.getById(e.contact_id))?.email) || e.application?.email || '').trim().toLowerCase();
  const email = await emailOf(entry);
  if (!entry.contact_id && !email) return;
  const live = (await waitlistEntryRepo.getAll()).filter((x) => x.id !== entry.id && x.kennel_id === entry.kennel_id
    && ['applied', 'approved', 'active'].includes(x.status));
  let again = entry.contact_id ? live.find((x) => x.contact_id === entry.contact_id) : null;
  if (!again && email) {
    for (const x of live) if ((await emailOf(x)) === email) { again = x; break; }
  }
  if (again) throw new Error(`This family has applied again since, so the ${what} can't be undone. Their new application is on the list.`);
}

// The context approval needs: the kennel's config and the entry's program.
async function feeContext(entry, programId) {
  const [kennel, program] = await Promise.all([
    kennelRepo.getById(entry.kennel_id),
    programId ? waitlistProgramRepo.getById(programId) : null
  ]);
  return { config: waitlistConfig(kennel), program };
}

// Save the family's page (Edit): the entry's own fields, and once they're linked,
// their details (`details`: name, email, phone, address) on their one contact, so
// a change reaches every email, sign-in code, contract, sale and portal at once.
// Only what changed is written. One transaction: both or neither.
export const saveEntryEdits = atomic(async function saveEntryEdits(entryId, changes, details = null) {
  const entry = await load(entryId);
  if (details && entry.contact_id) {
    const contact = await contactRepo.getById(entry.contact_id);
    if (!contact) throw new Error('Their details are missing. Reload the page and try again.');
    const patch = {};
    for (const k of FAMILY_DETAIL_KEYS) {
      if (!(k in details)) continue;
      const v = String(details[k] ?? '').trim();
      if (v !== String(contact[k] ?? '').trim()) patch[k] = v;
    }
    if ('name' in patch && !patch.name) throw new Error('Please fill in: Name.');
    if (Object.keys(patch).length) await contactRepo.update(contact.id, patch);
  }
  return waitlistEntryRepo.update(entryId, changes);
});

// Approve an application. `contactId` links an existing contact (a match she
// picked); otherwise a new contact is created from the answers. A fee-waived
// program skips straight onto the list, anchored at the approval date (§5.3).
// `privateListing` is her answer to their request, made on the application, to
// show privately on the public list ("A***** K", Spec §15.3): she decides it in
// the Approve dialog. Without a request it's ignored; with one and no answer the
// request stays undecided (she can still set it on the Edit form).
export const approve = atomic(async function approve(entryId, { date, contactId = null, programId, privateListing } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['applied'], 'approve');
  const program_id = programId === undefined ? (entry.waitlist_program_id || null) : (programId || null);
  const { config, program } = await feeContext(entry, program_id);

  let contact_id = contactId || entry.contact_id || null;
  if (!contact_id) contact_id = (await contactRepo.create(contactFromApplication(entry.application))).id;

  const fee = feeForEntry(config, program);
  const changes = {
    contact_id,
    waitlist_program_id: program_id,
    approved_date: date,
    fee_amount: fee,
    fee_credit_policy: config.fee_credit_policy,
    fee_due_date: fee === 0 ? null : feeDueDate(date, config),
    status: 'approved'
  };
  if (hasPendingRequest(entry, 'private_request') && typeof privateListing === 'boolean') {
    Object.assign(changes, { private_listing: privateListing, private_request: decided(entry.private_request, privateListing ? 'approved' : 'declined', date) });
  }
  if (fee === 0) {
    Object.assign(changes, { status: 'active', fee_received_date: date, fee_received_at: nowISO(), fee_payment_method: 'Waived' });
  } else if (entry.fee_paid_online && entry.fee_paid_online.date) {
    // They paid the fee online with their application (Integrations plan §4):
    // approving puts them on the list from the day they paid.
    Object.assign(changes, onlineFeeReceived(entry.fee_paid_online));
  }
  return waitlistEntryRepo.update(entryId, changes);
});

// A fee they paid online while not approved (fee_paid_online, waitlistFeePay's
// `prepaid`), applied: on the list from the day they paid. Never `fee_received_manual`:
// she didn't mark it, so there's no "marked by mistake" undo (K6b-5).
const onlineFeeReceived = (p) => ({
  status: 'active', fee_received_date: p.date, fee_received_at: nowISO(),
  fee_payment_method: p.method || 'Credit/debit card', fee_payment_reference: p.reference || ''
});

// "Add to [program]?" answered Yes (programSuggest.js): while the application is
// open it just takes the program; once approved and waiting for its fee, the fee
// follows the program (feeForEntry), and a program that waives it puts them on the
// list today, as approving into it would. → { entry, feeBefore, feeAfter, onList }.
export const addSuggestedProgram = atomic(async function addSuggestedProgram(entryId, programId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['applied', 'approved'], 'add a program to');
  const { config, program } = await feeContext(entry, programId);
  if (!program || program.is_archived) throw new Error('That program is no longer one of yours.');
  const changes = { waitlist_program_id: program.id };
  const feeBefore = entry.fee_amount ?? null;
  let feeAfter = feeBefore;
  let onList = false;
  if (entry.status === 'approved') {
    feeAfter = feeForEntry(config, program);
    changes.fee_amount = feeAfter;
    if (feeAfter === 0) {
      Object.assign(changes, { status: 'active', fee_due_date: null, fee_received_date: date, fee_received_at: nowISO(), fee_payment_method: 'Waived' });
      onList = true;
    } else if (feeBefore === 0 || entry.fee_due_date == null) {
      changes.fee_due_date = feeDueDate(entry.approved_date || date, config);
    }
  }
  const saved = await waitlistEntryRepo.update(entryId, changes);
  return { entry: saved, feeBefore, feeAfter, onList };
});

// "Add to [program]?" answered No: not asked again on this application.
export const declineSuggestedProgram = atomic(async function declineSuggestedProgram(entryId, programId) {
  const entry = await load(entryId);
  const declined = new Set(entry.program_suggestions_declined || []);
  declined.add(programId);
  return waitlistEntryRepo.update(entryId, { program_suggestions_declined: [...declined] });
});

export const decline = atomic(async function decline(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['applied'], 'decline');
  return waitlistEntryRepo.update(entryId, { status: 'declined', declined_date: date });
});

// The 7-day undo on a decline: the application is open again (applied).
export const undoDecline = atomic(async function undoDecline(entryId, { today } = {}) {
  const entry = await load(entryId);
  today ??= await kennelDay(entry.kennel_id);
  if (!canUndoDecline(entry, today)) throw new Error('This decline can no longer be undone.');
  await assertNotReapplied(entry, 'decline');
  return waitlistEntryRepo.update(entryId, { status: 'applied', declined_date: null });
});

// Fee received — this fixes the family's place in line (fee_received_date is the
// position anchor, §6.1; fee_received_at, the moment she recorded it, orders two
// families who paid on the same day). Also used with a null fee ("Add to the list").
// `creditAmount`: the part of the fee their credit for funds already received paid
// (receivedCredits.feeCharge reads it back, so that share stays used). Left out,
// it's what their credits cover of the fee (the fee is the first thing a credit
// pays); 0 when they paid it all some other way (online).
// `manual`: she marked it (the 7-day "marked by mistake?" undo). A fee recorded from
// her payment service (waitlistFeeLinks.checkFeePayments) passes false: undoing it
// wouldn't stick, since the next check finds the same payment (K6b-5).
export const feeReceived = atomic(async function feeReceived(entryId, { date, amount, method = '', reference = '', creditAmount, manual = true } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['approved'], 'mark the fee received for');
  if (creditAmount === undefined) {
    const fee = amount === undefined ? entry.fee_amount : amount;
    creditAmount = allocateCredits(creditsOf(entry), feeCharge({ ...entry, fee_amount: fee, fee_received_date: null })).byKey.fee || 0;
  }
  const changes = {
    status: 'active',
    fee_received_date: date,
    fee_received_at: nowISO(),
    fee_payment_method: method,
    fee_payment_reference: reference,
    fee_received_manual: manual ? true : null,
    ...(Number(creditAmount) > 0 ? { fee_credit_amount: Number(creditAmount) } : {})
  };
  if (amount !== undefined) changes.fee_amount = amount === '' || amount == null ? null : Number(amount);
  // No offer is made here, even if they're now next on a litter with open picks:
  // the page tells her, and she offers it (see the header note).
  return waitlistEntryRepo.update(entryId, changes);
});

// The 7-day undo on "Fee received": back to approved, the fee not received (their
// fee amount and pay-by date stand). Their place in line goes with it.
export const undoFeeReceived = atomic(async function undoFeeReceived(entryId, { today } = {}) {
  const entry = await load(entryId);
  today ??= await kennelDay(entry.kennel_id);
  const [offers, sales] = await Promise.all([waitlistOfferRepo.getByEntry(entryId), saleRepo.getAll({ includeArchived: true })]);
  if (!canUndoFeeReceived(entry, offers, today, sales)) throw new Error('This fee can no longer be marked not received.');
  return waitlistEntryRepo.update(entryId, {
    status: 'approved', fee_received_date: null, fee_received_at: null, fee_received_manual: null,
    fee_payment_method: '', fee_payment_reference: '', fee_credit_amount: null
  });
});

// A credit for funds she'd already received from them (receivedCredits.js): added,
// or one of theirs replaced by id. `credit` comes from receivedCredits.newCredit.
export const saveCredit = atomic(async function saveCredit(entryId, credit) {
  const entry = await load(entryId);
  const list = creditsWithCarried(entry);
  const next = list.some((c) => c.id === credit.id) ? list.map((c) => (c.id === credit.id ? credit : c)) : [...list, credit];
  return waitlistEntryRepo.update(entryId, { received_credits: next, ...movedCarried(entry) });
});

export const removeCredit = atomic(async function removeCredit(entryId, creditId) {
  const entry = await load(entryId);
  return waitlistEntryRepo.update(entryId, { received_credits: creditsWithCarried(entry).filter((c) => c.id !== creditId), ...movedCarried(entry) });
});

// An older entry's carried_payment, once its credits are written (creditsWithCarried
// moved it into received_credits): cleared, so it isn't read twice.
const movedCarried = (entry) => (entry?.carried_payment ? { carried_payment: null } : {});

// The entry's credits with one more: money carried from a lost pup's sale.
const withCarry = (entry, credit) => ({ received_credits: [...creditsWithCarried(entry), credit], ...movedCarried(entry) });

// A pick or side sale for a family carrying money from a pup they lost: when their
// credits (with the credited fee) leave nothing of the deposit to send, the deposit
// is received now, on the pick's date (never the credit's: plan §3.2a), and they're
// placed. Anything short of that, the rest of the deposit is asked for as usual.
async function carriedCoversDeposit(entry, saleId) {
  if (!carriedCreditsOf(entry).length) return false;
  const deposit = (await getSaleStatement(saleId))?.statement?.deposit;
  return !!deposit && deposit.amount > 0 && deposit.owed <= 0;
}

export const markFeeExpired = atomic(async function markFeeExpired(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['approved'], 'expire');
  return waitlistEntryRepo.update(entryId, { status: 'expired', expired_date: date });
});

// The 7-day undo on "The fee wasn't received in time": approved again, with the
// same pay-by date (past, so Today asks about it again unless she marks it received).
// A fee they paid online after it closed (kept as fee_paid_online) is applied as
// approving applies it: they're on the list from the day they paid (K6b-8).
export const undoExpire = atomic(async function undoExpire(entryId, { today } = {}) {
  const entry = await load(entryId);
  today ??= await kennelDay(entry.kennel_id);
  if (!canUndoExpire(entry, today)) throw new Error('Closing this application can no longer be undone.');
  await assertNotReapplied(entry, 'closing');
  const paid = entry.fee_paid_online?.date && !entry.fee_received_date ? onlineFeeReceived(entry.fee_paid_online) : {};
  return waitlistEntryRepo.update(entryId, { status: 'approved', expired_date: null, ...paid });
});

// The family left the list themselves. Any open offer they held is voided and
// that litter's turn moves on. `byBreeder`: she entered it ("They withdrew" on
// their page), so it keeps the status they left in `withdrawn_from` and gets the
// 7-day undo; a withdrawal from their own status page doesn't.
// Returns { entry, voided, offered }.
export const withdraw = atomic(async function withdraw(entryId, { date, moveOn = true, byBreeder = false } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['applied', 'approved', 'active'], 'withdraw');
  const saved = await waitlistEntryRepo.update(entryId, { status: 'withdrawn', withdrawn_date: date, withdrawn_from: byBreeder ? entry.status : null });
  return { entry: saved, ...(await releaseOpenOffers(entryId, { date, why: 'the family withdrew from the list', moveOn })) };
});

// "Ready now?" (Spec §16.7). Yes: the hold is over. No: a new date and a required
// reason, which becomes a pause request she approves or declines (the reason
// rides it, like a pause note). `by`: 'family' (their status page) or 'breeder'.
// `free` (her Free Changes setting allowed the pause): paused at once, no request.
export const recordReadyAnswer = atomic(async function recordReadyAnswer(entryId, { answer, until = null, reason = '', date, by = 'breeder', free = false } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['active'], 'answer the ready check for');
  if (answer === 'yes') return waitlistEntryRepo.update(entryId, { ready_check: { answer: 'yes', answered_date: date, by } });
  if (answer !== 'no') throw new Error('Ready now? is answered yes or no.');
  const why = String(reason || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(until || '')) || until <= date) throw new Error('Not ready yet needs a date after today.');
  if (!why) throw new Error('Not ready yet needs a reason.');
  if (free) {
    return waitlistEntryRepo.update(entryId, {
      ready_check: { answer: 'no', answered_date: date, until, reason: why, by }, paused_until: until, pause_reason: why
    });
  }
  return waitlistEntryRepo.update(entryId, {
    ready_check: { answer: 'no', answered_date: date, until, reason: why, by },
    pause_request: { requested_date: date, until, note: why, from_ready_check: true }
  });
});

// Her device's move under remove_after (§16.7): no answer in her window. Removed
// with the 7-day undo, like a second-pass removal. They're held, so no offer is open.
export const removeForNoReadyAnswer = atomic(async function removeForNoReadyAnswer(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['active'], 'remove');
  const saved = await waitlistEntryRepo.update(entryId, { status: 'removed', removed_date: date, removed_reason: 'no_ready_answer' });
  return { entry: saved, ...(await releaseOpenOffers(entryId, { date, why: 'they didn\'t answer the ready check' })) };
});

// She removes a family from the list (7-day undo, then coming back means re-applying). Any
// open offer they held is voided and moves on. Returns { entry, voided, offered }.
export const removeByBreeder = atomic(async function removeByBreeder(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['active'], 'remove');
  const saved = await waitlistEntryRepo.update(entryId, { status: 'removed', removed_date: date, removed_reason: 'by_breeder' });
  return { entry: saved, ...(await releaseOpenOffers(entryId, { date, why: 'you removed the family from the list' })) };
});

// Archive an entry (it drops off the list). An open offer it held is voided and
// moves on, the same as the family leaving. Unarchive goes straight to the repo:
// it makes no offers. Returns { entry, voided, offered }.
export const archiveEntry = atomic(async function archiveEntry(entryId, { date = todayYMD() } = {}) {
  await load(entryId);
  const saved = await waitlistEntryRepo.archive(entryId);
  return { entry: saved, ...(await releaseOpenOffers(entryId, { date, why: 'the entry was archived' })) };
});

// The 7-day undo on a removal (§6.4). A second pass: forgives the triggering pass so
// the family isn't removed again at once; their anchor is untouched, so they're
// back at their old place. Makes no offers (the page says where they're next).
export const undoRemoval = atomic(async function undoRemoval(entryId, { today } = {}) {
  const entry = await load(entryId);
  today ??= await kennelDay(entry.kennel_id);
  if (!canUndoRemoval(entry, today)) throw new Error('This removal can no longer be undone.');
  await assertNotReapplied(entry, 'removal');
  // Hers ("Remove them from the list"): no pass to forgive, just back.
  if (entry.removed_reason === 'by_breeder') {
    return waitlistEntryRepo.update(entryId, { status: 'active', removed_date: null, removed_reason: null });
  }
  // No answer to "Ready now?" (§16.7): back on the list, and the question asked
  // again from today, so the next sweep doesn't remove them again at once.
  if (entry.removed_reason === 'no_ready_answer') {
    return waitlistEntryRepo.update(entryId, {
      status: 'active', removed_date: null, removed_reason: null, ready_check: { ask_from: today }
    });
  }
  const offers = await waitlistOfferRepo.getByEntry(entryId);
  const forgive = passToForgive(entry, offers);
  if (forgive) {
    const note = `Pass forgiven by you on ${today} (removal undone).`;
    await waitlistOfferRepo.update(forgive.id, {
      counts_as_pass: false,
      notes: forgive.notes ? `${forgive.notes}\n${note}` : note
    });
  }
  return waitlistEntryRepo.update(entryId, { status: 'active', removed_date: null, removed_reason: null });
});

// The 7-day undo on a withdrawal she entered. Back to the status they left, with
// their anchor untouched, so an active family is back at their old place. Makes
// no offers (an offer voided by the withdrawal has moved on). Refused once the
// family has re-applied, so they're never on the list twice.
export const undoWithdrawal = atomic(async function undoWithdrawal(entryId, { today } = {}) {
  const entry = await load(entryId);
  today ??= await kennelDay(entry.kennel_id);
  if (!canUndoWithdrawal(entry, today)) throw new Error('This withdrawal can no longer be undone.');
  await assertNotReapplied(entry, 'withdrawal');
  return waitlistEntryRepo.update(entryId, { status: entry.withdrawn_from, withdrawn_date: null, withdrawn_from: null });
});

// A closed run (placed, removed, withdrawn, declined, expired) → a NEW application
// for the same family on the same kennel's list. New fee, new place (§6.4).
export const reapply = atomic(async function reapply(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  if (['applied', 'approved', 'active'].includes(entry.status)) {
    throw new Error('This family is still on the list.');
  }
  return waitlistEntryRepo.create({
    kennel_id: entry.kennel_id,
    contact_id: entry.contact_id || null,
    status: 'applied',
    applied_date: date,
    waitlist_program_id: entry.waitlist_program_id || null,
    application: { ...(entry.application || {}) },
    pref_sex: entry.pref_sex || 'any',
    pref_breed: entry.pref_breed || '',
    pref_purposes: [...(entry.pref_purposes || [])],
    pref_colors: [...(entry.pref_colors || [])]
  });
});

// Manual position override (§6.1): a date that replaces the fee date for ordering
// only. Pass `null` to clear it. `afterEntryId` takes another family's anchor
// instead ("right after the Smiths") — date-only, so the family lands among that
// family's same-day peers (Spec §14 known limit).
export const setPositionAnchor = atomic(async function setPositionAnchor(entryId, { date = null, afterEntryId = null } = {}) {
  let anchor = date || null;
  if (afterEntryId) {
    const other = await load(afterEntryId);
    anchor = anchorDate(other) || null;
    // Without a date of theirs, "with them" would clear her override instead.
    if (!anchor) throw new Error('That family has no date in line yet, so there\'s nothing to place them with. Pick a date instead.');
  }
  return waitlistEntryRepo.update(entryId, { position_anchor_date: anchor });
});

// "It's almost your turn" was sent (Spec §15.5): stamp each family with the date
// and the litters the notice was about. A record only — it never skips a family
// next time (she may need them again, e.g. for a "sorry, next time" note if a
// litter falls short). `litterIdsByEntry` maps entryId → litter ids.
export const markSoonNotified = atomic(async function markSoonNotified(litterIdsByEntry, { date = todayYMD() } = {}) {
  for (const [entryId, litterIds] of litterIdsByEntry) {
    await waitlistEntryRepo.update(entryId, { soon_notified_date: date, soon_notified_litter_ids: [...litterIds] });
  }
});

// --- Duplicate applications (docs/KennelOS_Duplicate_Applications_Plan.md) ---------
//
// One family on one list twice. She confirms; nothing here runs by itself. The
// kept entry keeps its own place, status, fee, link and requests; it takes the
// other's answers where she chose them (blanks fill in), both histories, and a
// fee the other paid as a credit (applicationDuplicates.applicationMergeChanges).
// Then everything that named the other entry (its offers) names the kept one and
// the other is deleted (recordMerge.replaceAndDelete). `mergeContacts` (when each
// had its own contact) merges the other's contact into the kept one's in the same
// step, `contactChoices` as recordMerge's. → { entry, moved, contactsMerged }.
export const mergeApplications = atomic(async function mergeApplications(keepId, dropId, { choices = {}, mergeContacts = false, contactChoices = {}, date = todayYMD(), dropName = '' } = {}) {
  const [keep, drop] = await Promise.all([waitlistEntryRepo.getById(keepId), waitlistEntryRepo.getById(dropId)]);
  if (!keep || !drop) throw new Error('One of those applications no longer exists.');
  const offers = [...await waitlistOfferRepo.getByEntry(keepId), ...await waitlistOfferRepo.getByEntry(dropId)];
  const blocker = applicationMergeBlocker(keep, drop, offers);
  if (blocker) throw new Error(blocker);
  const twoContacts = Boolean(keep.contact_id && drop.contact_id && keep.contact_id !== drop.contact_id);
  if (mergeContacts && twoContacts) {
    // Checked before anything is written: their other places, the deleted one left out.
    const [kc, dc, all] = await Promise.all([contactRepo.getById(keep.contact_id), contactRepo.getById(drop.contact_id), waitlistEntryRepo.getAll()]);
    if (!kc || !dc) throw new Error('One of their contacts no longer exists.');
    const why = mergeBlocker('contact', kc, dc, { waitlistEntries: all.filter((e) => e.id !== drop.id) });
    if (why) throw new Error(why);
  }
  const changes = applicationMergeChanges(keep, drop, choices, { today: date, dropName });
  await waitlistEntryRepo.update(keepId, changes);
  const { moved } = await replaceAndDelete('waitlist_entries', keepId, drop);
  if (drop.contact_id && drop.contact_id !== (changes.contact_id || keep.contact_id)) await syncContactWaitlistStatus(drop.contact_id);
  let contactsMerged = false;
  if (mergeContacts && twoContacts) {
    await mergeDuplicate('contacts', keep.contact_id, drop.contact_id, contactChoices);
    contactsMerged = true;
  }
  return { entry: await waitlistEntryRepo.getById(keepId), moved, contactsMerged };
});

// --- Offers: turns (Spec §6.4–§6.5, §16.1) ------------------------------------------
//
// One family holds a TURN at a time across the kennel's open litters (decided
// 2026-10-08). A turn is one waitlist_offers row per litter it covers, sharing
// `turn_id` and `respond_by_date`; the family picks one pup from any of them, or
// passes on all of them. Only a turn passed in full counts as a pass, once.
// Picks, deposits and pup switches still act on one row (one litter); outcomes
// (passed, no response, void) close the whole turn.

// Everything the rules need to decide a litter's pick or switch.
async function litterContext(litterId) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter no longer exists.');
  const [kennel, entries, offers, pups, programsById, sales] = await Promise.all([
    kennelRepo.getById(litter.kennel_id),
    waitlistEntryRepo.getByKennel(litter.kennel_id),
    waitlistOfferRepo.getByLitter(litterId),
    dogRepo.getByLitter(litterId),
    waitlistProgramRepo.getMapForKennel(litter.kennel_id),
    saleRepo.getAll({ includeArchived: true })
  ]);
  const pupIds = new Set(pups.map((d) => d.id));
  return {
    litter, kennel, entries, offers, pups, programsById,
    sales: sales.filter((x) => pupIds.has(x.dog_id)),
    config: waitlistConfig(kennel)
  };
}

// Everything the rules need to decide a kennel's next turn: every litter, pup and
// offer of the kennel.
async function kennelContext(kennelId) {
  const [kennel, entries, offers, allLitters, dogs, programsById, sales] = await Promise.all([
    kennelRepo.getById(kennelId),
    waitlistEntryRepo.getByKennel(kennelId),
    waitlistOfferRepo.getByKennel(kennelId),
    litterRepo.getAll({ includeArchived: true }),
    dogRepo.getAll({ includeArchived: true }),
    waitlistProgramRepo.getMapForKennel(kennelId),
    saleRepo.getAll({ includeArchived: true })
  ]);
  const litters = allLitters.filter((l) => l.kennel_id === kennelId);
  const litterIds = new Set(litters.map((l) => l.id));
  const pups = dogs.filter((d) => litterIds.has(d.litter_id));
  const pupIds = new Set(pups.map((d) => d.id));
  const dogsById = new Map(dogs.map((d) => [d.id, d]));
  return {
    kennel, entries, offers, litters, pups, programsById,
    sales: sales.filter((x) => pupIds.has(x.dog_id)),
    config: waitlistConfig(kennel),
    litterLabel: (l) => l.nickname || `${dogsById.get(l.dam_id)?.call_name || 'Unknown'} × ${dogsById.get(l.sire_id)?.call_name || 'Unknown'}`
  };
}

const ruleOpts = (c, today) => ({ today, config: c.config, programsById: c.programsById, kennelId: c.kennel?.id });

// A turn as the pages and Today report it.
function turnView(rows) {
  return {
    id: turnIdOf(rows[0]), entry_id: rows[0].entry_id, offers: rows,
    litter_ids: rows.map((o) => o.litter_id),
    respond_by_date: turnDeadline(rows).date,
    respond_by_time: turnDeadline(rows).time
  };
}

// "Not this litter" used up: those litters are recorded as PASSED rows of this
// turn (never counted on their own: only a turn passed in full counts, §16.1 rule
// 6) with the family's reason, and the prepasses leave the entry.
async function recordPrepassed(entry, prepassed, { turnId, today, respondBy, counts = false }) {
  const rows = [];
  for (const [i, { litter, eligibleDogs, prepass }] of prepassed.entries()) {
    rows.push(await waitlistOfferRepo.create({
      entry_id: entry.id, litter_id: litter.id, kennel_id: litter.kennel_id, turn_id: turnId,
      offered_date: today, ...dueFields(respondBy), eligible_dog_ids: eligibleDogs.map((d) => d.id),
      outcome: 'passed', outcome_date: today, counts_as_pass: counts && i === 0,
      pass_reason: prepass.reason || null,
      notes: `${PREPASSED_NOTE}${prepass.date || 'their status page'} ("Not this litter"${prepass.by === 'breeder' ? ', recorded by you for them' : ''}); recorded when their turn came.`
    }));
  }
  const used = new Set(prepassed.map((x) => x.prepass));
  const fresh = await load(entry.id);
  await waitlistEntryRepo.update(entry.id, { prepasses: (fresh.prepasses || []).filter((p) => ![...used].some((u) => u.litter_id === p.litter_id && u.pairing_id === p.pairing_id)) });
  return rows;
}

// A turn whose every litter the family passed on ahead of time (§16.2): recorded
// as passed at once, counting once, with no wait, and a line for her on their
// entry. At the pass limit they're removed (second_pass, with the usual undo).
async function autoPassTurn(c, entry, prepassed, today) {
  const program = c.programsById.get(entry.waitlist_program_id) || null;
  const counts = countsAsPass('passed', { config: c.config, program });
  await recordPrepassed(entry, prepassed, { turnId: crypto.randomUUID(), today, respondBy: { date: today, time: null }, counts });
  const offers = await waitlistOfferRepo.getByEntry(entry.id);
  const removed = shouldRemoveForPasses(entry, offers, c.config, program);
  if (removed) await waitlistEntryRepo.update(entry.id, { status: 'removed', removed_date: today, removed_reason: 'second_pass' });
  const names = prepassed.map((x) => c.litterLabel(x.litter)).join(', ');
  await addFamilyActivity(entry.id, [{
    id: `prepass-turn-${entry.id}-${today}-${prepassed.map((x) => x.litter.id).join('-')}`, kind: 'action',
    body: `Their turn came up on ${names}, which they'd said "Not this litter" to, so it was recorded as a pass${counts ? ` (pass ${passesUsed(entry, offers)} of ${maxPassesFor(c.config, program)})` : ''} and the list moved on.${removed ? ' That was their last pass, so they were removed from the list; you can undo it from their page for 7 days.' : ''}`
  }]);
  return {
    entry_id: entry.id, litter_ids: prepassed.map((x) => x.litter.id), removed,
    counted: Boolean(counts), used: passesUsed(entry, offers), max: maxPassesFor(c.config, program)
  };
}

// Write a turn: one open row per litter in `ls` ([{ litter, eligibleDogs }]), and
// a passed row for each litter in `prepassed` (passed ahead of time, §16.2).
async function makeTurn(c, entry, ls, { today, note = '', prepassed = [] }) {
  const program = c.programsById.get(entry.waitlist_program_id) || null;
  const turnId = crypto.randomUUID();
  const due = respondBy(turnStart(c.kennel, today), c.config, program);
  const rows = [];
  if (prepassed.length) await recordPrepassed(entry, prepassed, { turnId, today, respondBy: due });
  for (const { litter, eligibleDogs } of ls) {
    rows.push(await waitlistOfferRepo.create({
      entry_id: entry.id,
      litter_id: litter.id,
      kennel_id: litter.kennel_id,
      turn_id: turnId,
      offered_date: today,
      ...dueFields(due),
      eligible_dog_ids: eligibleDogs.map((d) => d.id),
      outcome: 'open',
      notes: note || ''
    }));
  }
  return turnView(rows);
}

// Offer the next turn in this kennel, if nobody holds one (§16.1 rule 3). A family
// whose whole turn they'd passed on ahead of time is passed at once and the list
// goes on (§16.2). Returns the new turn (with `auto_passed`: the families passed on
// the way), `{ none: true, auto_passed }` when families were passed but nobody is
// left to offer, or null (a turn is open, or nobody is eligible for any open
// litter). Callers must show auto_passed: a pass she didn't see is a surprise.
export const offerNextTurn = atomic(async function offerNextTurn(kennelId, { today } = {}) {
  today ??= await kennelDay(kennelId);
  const autoPassed = [];
  for (;;) {
    const c = await kennelContext(kennelId);
    const next = nextTurn(c.entries, c.offers, c.litters, c.pups, c.sales, ruleOpts(c, today));
    if (!next) return autoPassed.length ? { none: true, auto_passed: autoPassed } : null;
    const { offer, prepassed } = splitPrepassed(next.entry, next.litters);
    if (offer.length) return { ...(await makeTurn(c, next.entry, offer, { today, prepassed })), auto_passed: autoPassed };
    autoPassed.push(await autoPassTurn(c, next.entry, prepassed, today));
  }
});

// Every turn that can start now (turns at the same time: offerNextTurn until nobody
// else can). → { turns: [turn], auto_passed }. One at a time, it's offerNextTurn's one.
export const offerStartableTurns = atomic(async function offerStartableTurns(kennelId, { today } = {}) {
  today ??= await kennelDay(kennelId);
  const turns = [];
  const autoPassed = [];
  const once = !waitlistConfig(await kennelRepo.getById(kennelId)).turns_at_once;
  for (let i = 0; i < 100; i++) {
    const r = await offerNextTurn(kennelId, { today });
    if (!r) break;
    autoPassed.push(...(r.auto_passed || []));
    if (r.none) break;
    turns.push(r);
    if (once) break;
  }
  return { turns, auto_passed: autoPassed };
});

// Who'd get the next turn in this kennel, without offering it (Kels's Review my
// waitlist: "Next in line is…"): nextTurn on the kennel's records. → { entry,
// litters: [{ litter, eligibleDogs }] } or null (a turn is open, or nobody fits).
export async function previewNextTurn(kennelId, { today } = {}) {
  const c = await kennelContext(kennelId);
  today ??= kennelToday(c.kennel);
  return nextTurn(c.entries, c.offers, c.litters, c.pups, c.sales, ruleOpts(c, today));
}

// More time for an open turn (Kels's Review my waitlist, "Give them more time"):
// every open offer of the turn gets the new respond-by date, noted on each. The
// date must be after today; a day she's closed moves to her next open day, as
// every other deadline does (K6-8). → the turn (turnView), with `moved_from` set
// when the date was moved.
// `untilTime` ('HH:MM', kennel time) sets the time on that day; unset keeps the
// turn's own time, and a turn with none keeps the end of the day.
export const extendTurn = atomic(async function extendTurn(turnId, { until, untilTime, date } = {}) {
  const offers = (await waitlistOfferRepo.getAll()).filter((o) => !o.is_archived && o.outcome === 'open' && turnIdOf(o) === turnId);
  if (!offers.length) throw new Error('That turn isn\'t open any more.');
  const kennel = offers[0].kennel_id ? await kennelRepo.getById(offers[0].kennel_id) : null;
  date ??= kennelToday(kennel);
  // With a time, later today is fine (once it's still ahead); a whole day is after today.
  const later = untilTime && isTimeOfDay(untilTime)
    ? until > date || (until === date && deadlineKey(until, untilTime) > `${date}T${date === kennelNow(kennel).date ? kennelNow(kennel).time : '00:00'}`)
    : until > date;
  if (!until || !later) throw new Error(untilTime ? 'Pick a new deadline that\'s still ahead.' : 'Pick a new deadline after today.');
  const asked = until;
  until = onOpenDay(until, waitlistConfig(kennel));
  if (untilTime != null && untilTime !== '' && !isTimeOfDay(untilTime)) throw new Error('Pick a time for the new deadline.');
  const time = untilTime || turnDeadline(offers).time || null;
  const at = (d, t) => `${d}${t ? ` ${t}` : ''}`;
  const rows = [];
  for (const o of offers) {
    rows.push(await waitlistOfferRepo.update(o.id, { respond_by_date: until, respond_by_time: time, notes: appendNote(o.notes, `Given more time on ${date}: until ${at(until, time)} (was ${o.respond_by_date ? at(o.respond_by_date, o.respond_by_time) : 'no date'}).`) }));
  }
  return { ...turnView(rows), moved_from: until !== asked ? asked : null };
});

// The next turn in this litter's kennel (the Litter page's "Offer to them").
export const offerNext = atomic(async function offerNext(litterId, { today } = {}) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter no longer exists.');
  assertOnWaitlist(litter);
  return offerNextTurn(litter.kennel_id, { today });
});

// A litter kept off the waitlist (E3) is never offered: no picks, no turn.
function assertOnWaitlist(litter) {
  if (litter.waitlist_off) throw new Error(`${litter.nickname || 'This litter'} is kept off the waitlist (Non-Waitlist Sales). Put it back on the waitlist from its page first.`);
}

// Offer one family a turn from their own page (Spec §15.2): the waitlist as the
// main workflow. Opens picks on `litterId` if they aren't open yet; the turn covers
// that litter and every other open litter they're eligible for. Nobody else may
// hold a turn (one at a time, §16.1). Refuses with offerBlocker's reason, the same
// one the dialog shows (K6-7). Offering out of order is allowed only when the
// caller says so (`outOfOrder: true`, after asking her): otherwise it refuses with
// an error whose `nextEntry` is the family the turn belongs to (K6-6). An
// out-of-order turn always carries a note saying who was next: `note`, else one
// written here. Returns the turn.
export const offerTo = atomic(async function offerTo(litterId, entryId, { today, note = '', outOfOrder = false } = {}) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter no longer exists.');
  let c = await kennelContext(litter.kennel_id);
  today ??= kennelToday(c.kennel);
  const entry = c.entries.find((e) => e.id === entryId);
  if (!entry) throw new Error('Only families on the list can be offered a turn.');
  const holderNames = new Map();
  for (const t of openTurns(c.offers, c.kennel.id)) {
    const h = c.entries.find((e) => e.id === t.entry_id);
    if (h) holderNames.set(h.id, entryName(h, h.contact_id ? await contactRepo.getById(h.contact_id) : null));
  }
  const blocker = offerBlocker(entry, litter, {
    offers: c.offers, pups: c.pups, sales: c.sales, litters: c.litters, today, config: c.config,
    nameOf: (id) => holderNames.get(id) || 'Another family',
    litterName: (id) => { const l = c.litters.find((x) => x.id === id); return l ? c.litterLabel(l) : 'this litter'; }
  });
  if (blocker) throw new Error(blocker);
  // With turns at the same time, out of turn means a family ahead of them would reach
  // the same pups (aheadInTheWay); otherwise, anyone but the one next in line.
  const inTheWay = c.config.turns_at_once ? aheadInTheWay(entryId, c.entries, c.offers, c.litters, c.pups, c.sales, { ...ruleOpts(c, today), opening: litter }) : null;
  const next = c.config.turns_at_once
    ? (inTheWay ? { entry: inTheWay } : null)
    : nextOfferedTurn(c.entries, c.offers, c.litters, c.pups, c.sales, { ...ruleOpts(c, today), opening: litter });
  if (next && next.entry.id !== entryId) {
    const nextName = entryName(next.entry, next.entry.contact_id ? await contactRepo.getById(next.entry.contact_id) : null);
    if (!outOfOrder) {
      const err = new Error(`${nextName} is next in line, not this family. Offer it out of turn only after checking with her.`);
      err.code = 'out_of_turn';
      err.nextEntry = next.entry;
      throw err;
    }
    if (!note) note = `Offered out of turn; ${nextName} was next in line.`;
  }
  if (!litter.picks_opened_date) {
    await litterRepo.update(litterId, { picks_opened_date: today });
    c = await kennelContext(litter.kennel_id);
  }
  // Families ahead of them whose whole turn is "Not this litter" (§16.2): their turn
  // has come, so it's recorded as passed first, as "Offer to them" does. Not when
  // she offers out of turn: the family next in line still waits, and so do they
  // (passedBefore finds none then).
  const autoPassed = [];
  for (const ahead of passedBefore(entryId, c.entries, c.offers, c.litters, c.pups, c.sales, ruleOpts(c, today))) {
    autoPassed.push(await autoPassTurn(c, ahead.entry, ahead.prepassed, today));
  }
  if (autoPassed.length) c = await kennelContext(litter.kennel_id);
  const ls = turnLittersFor(entry, c.offers, c.litters, c.pups, c.sales, { today, config: c.config });
  const { offer, prepassed } = splitPrepassed(entry, ls);
  return { ...(await makeTurn(c, entry, offer, { today, note, prepassed })), auto_passed: autoPassed };
});

// **Open picks** (Spec §6.5): stamp the litter. With no turn open, the next turn is
// offered. With one open, the litter joins it when its holder is the
// highest-ranked family eligible for it (§16.1 rule 5; the respond-by date
// restarts for the whole turn, never earlier than the date it has: joinRespondBy),
// and otherwise waits for the next turn. Opening picks again keeps the first
// opened date (K6-11); only closePicks clears it.
// Returns the turn offered or joined (`joined: true`), or null.
export const openPicks = atomic(async function openPicks(litterId, { date } = {}) {
  const before = await litterRepo.getById(litterId);
  if (!before) throw new Error('That litter no longer exists.');
  date ??= await kennelDay(before.kennel_id);
  assertOnWaitlist(before);
  if (!before.picks_opened_date) await litterRepo.update(litterId, { picks_opened_date: date });
  const litter = await litterRepo.getById(litterId);
  const c = await kennelContext(litter.kennel_id);
  if (c.config.turns_at_once) return openPicksAtOnce(c, litter, date);
  const [open] = openTurns(c.offers, c.kennel.id);
  if (!open) return offerNextTurn(litter.kennel_id, { today: date });
  const eligible = joinsOpenTurn(open, litter, c.entries, c.offers, c.pups, c.sales, ruleOpts(c, date));
  if (!eligible.length) return null;
  const entry = c.entries.find((e) => e.id === open.entry_id);
  // They passed on it ahead of time: it doesn't join; their next turn records it.
  if (entry && prepassFor(entry, litter)) return null;
  return joinTurn(c, open, litter, eligible, date);
});

// The litter's pups `eligible` join an open turn (§16.1 rule 5): its deadline restarts
// for the whole turn, never earlier than it was (joinRespondBy). → the turn, `joined`.
async function joinTurn(c, open, litter, eligible, date) {
  const entry = c.entries.find((e) => e.id === open.entry_id);
  const program = entry ? c.programsById.get(entry.waitlist_program_id) || null : null;
  const due = joinRespondBy(open, turnStart(c.kennel, date), c.config, program);
  const rows = [];
  for (const o of open.offers) {
    rows.push(sameDue(o, due) ? o : await waitlistOfferRepo.update(o.id, {
      ...dueFields(due), notes: appendNote(o.notes, `Respond-by date ${deadlineKey(due.date, due.time) > deadlineKey(o.respond_by_date, o.respond_by_time) ? 'restarted' : 'kept'} on ${date}: another litter joined this turn.`)
    }));
  }
  rows.push(await waitlistOfferRepo.create({
    entry_id: open.entry_id, litter_id: litter.id, kennel_id: litter.kennel_id, turn_id: open.id,
    offered_date: date, ...dueFields(due), eligible_dog_ids: eligible.map((d) => d.id), outcome: 'open'
  }));
  return { ...turnView(rows), joined: true };
}

// Open picks with turns at the same time: each of the litter's groups joins the open
// turn whose holder is first in line for it (joinsOpenTurns), then every family who
// can now start is offered their turn. → the first turn joined or offered, with the
// rest in `more` ([turn]); `{ none: true, auto_passed }` or null as offerNextTurn.
async function openPicksAtOnce(c, litter, date) {
  const done = [];
  for (const { turn, dogs } of joinsOpenTurns(openTurns(c.offers, c.kennel.id), litter, c.entries, c.offers, c.pups, c.sales, ruleOpts(c, date))) {
    done.push(await joinTurn(c, turn, litter, dogs, date));
  }
  const r = await offerStartableTurns(litter.kennel_id, { today: date });
  done.push(...r.turns);
  if (!done.length) return r.auto_passed.length ? { none: true, auto_passed: r.auto_passed } : null;
  return { ...done[0], more: done.slice(1), auto_passed: [...(done[0].auto_passed || []), ...r.auto_passed] };
}

// Stop making new offers on this litter. An open turn stays open until she records
// how it ended.
export const closePicks = atomic(async function closePicks(litterId) {
  return litterRepo.update(litterId, { picks_opened_date: null });
});

// The turn moved on (a turn closed, or its family left the list). `trigger` is how
// it closed: accepted / passed / no_response / no_deposit / left. With automatic
// offers on for that moment, the next turn is offered now; otherwise (the default)
// nobody is offered and who's next is returned so the page can tell her.
// Returns { next, more, waiting, auto_passed }: `next` the turn offered (with turns at
// the same time, `more` the others offered with it), `waiting` who could be offered
// when the moment isn't automatic ([] or one family; with turns at the same time,
// everyone who can start). Each `waiting` row's `prepassed_litter_ids` names the
// litters that family said "Not this litter" to, so the page can say offering them
// records a pass.
async function moveTurnOn(kennelId, { today, trigger } = {}) {
  const c = await kennelContext(kennelId);
  today ??= kennelToday(c.kennel);
  if (autoOffers(c.config, trigger)) {
    // With turns at the same time, every family who can start now is offered.
    const r = await offerStartableTurns(kennelId, { today });
    return { next: r.turns[0] || null, more: r.turns.slice(1), waiting: [], auto_passed: r.auto_passed };
  }
  const ns = nextTurns(c.entries, c.offers, c.litters, c.pups, c.sales, ruleOpts(c, today));
  return {
    next: null, more: [], auto_passed: [],
    waiting: ns.map((n) => {
      const { prepassed } = splitPrepassed(n.entry, n.litters);
      return {
        entry_id: n.entry.id, litter_ids: n.litters.map((x) => x.litter.id),
        ...(prepassed.length ? { prepassed_litter_ids: prepassed.map((x) => x.litter.id) } : {})
      };
    })
  };
}

// Fold moveTurnOn's answer into an action's result.
async function finishTurn(result, kennelId, today, trigger) {
  const moved = await moveTurnOn(kennelId, { today, trigger });
  result.next = moved.next;
  if (moved.more.length) result.offered = [...(result.offered || []), ...moved.more];
  if (moved.waiting.length) result.waiting = [...(result.waiting || []), ...moved.waiting];
  if (moved.auto_passed.length) result.auto_passed = [...(result.auto_passed || []), ...moved.auto_passed];
  return result;
}

// A family leaving the list (withdrew, removed, archived, accepted) can't keep
// holding a turn: void each of their open rows (never a pass) and, unless
// `moveOn` is false (the caller moves on itself), move the kennel on to its next
// turn. A pick they were holding is let go too (its deposit-pending Sale is
// cancelled), and so is a side sale still waiting on its deposit (cancelSideSale:
// a pup it held goes back to what it was). Returns { voided, offered, waiting,
// auto_passed, side_released: [{ entry_id, sale_id, restored }] }.
async function releaseOpenOffers(entryId, { date = todayYMD(), why, exceptOfferId = null, moveOn = true } = {}) {
  const open = (await waitlistOfferRepo.getByEntry(entryId))
    .filter((o) => o.id !== exceptOfferId && o.outcome === 'open' && !o.is_archived);
  const voided = [];
  const offered = [];
  const waiting = [];
  const autoPassed = [];
  const sideReleased = [];
  for (const s of (await saleRepo.getAll()).filter((x) => isSideSalePending(x) && x.side_entry_id === entryId)) {
    const r = await cancelSideSale(s.id, { date, why, leaving: true });
    sideReleased.push({ entry_id: entryId, sale_id: s.id, restored: r.restored });
  }
  for (const o of open) {
    await releasePick(o, { date, why, strict: false });
    voided.push(await waitlistOfferRepo.update(o.id, {
      outcome: 'voided', outcome_date: date, counts_as_pass: false,
      notes: appendNote(o.notes, `Voided automatically: ${why}.`)
    }));
  }
  if (voided.length && moveOn) {
    const moved = await moveTurnOn(voided[0].kennel_id, { today: date, trigger: 'left' });
    if (moved.next) offered.push(moved.next);
    offered.push(...moved.more);
    waiting.push(...moved.waiting);
    autoPassed.push(...moved.auto_passed);
  }
  return { voided, offered, waiting, auto_passed: autoPassed, side_released: sideReleased };
}

// The deposit-pending Sale holding an open offer's pick, or null.
async function heldSale(offer) {
  return offer.sale_id ? saleRepo.getById(offer.sale_id) : null;
}

// Let go of an open offer's pick before it closes without a deposit: cancel the
// deposit-pending Sale so the pup is free again. `strict` refuses when the Sale
// already shows the deposit (she recorded it on the Sale page) — the offer should be
// settled with "Deposit received" instead. Leaving the list is never refused.
async function releasePick(offer, { date, why, strict = true }) {
  if (!isAwaitingDeposit(offer)) return;
  const sale = await heldSale(offer);
  if (!sale || sale.is_archived) return;
  if (sale.status !== 'deposit_pending') {
    if (strict && !RELEASED_SALE_STATUSES.includes(sale.status)) {
      throw new Error('Their sale already shows the deposit as received. Record it with "Deposit received" instead.');
    }
    return;
  }
  const cancelled = await saleRepo.update(sale.id, {
    status: 'cancelled',
    notes: appendNote(sale.notes, `Cancelled ${date}: the waitlist pick lapsed (${why}).`)
  });
  if (isHeldPick(offer)) await unreserveHeldPup(sale.dog_id, sale.id);
  // A pup the Sale page pulled from Undecided / Keeping / Health hold for this pick
  // goes back to what it was (recordSale, Unified Sale plan §2.2).
  await restoreHeldPup(cancelled);
}

// A held pick's pup is shown reserved (Placed) while it's held. When the pick lapses,
// it's Available again, if still Placed and no other live sale holds it.
async function unreserveHeldPup(dogId, saleId) {
  const dog = dogId ? await dogRepo.getById(dogId) : null;
  if (!dog || dog.is_archived || dog.disposition !== 'placed') return;
  const others = (await saleRepo.getByDog(dog.id)).filter((x) => x.id !== saleId && !x.is_archived && !RELEASED_SALE_STATUSES.includes(x.status));
  if (!others.length) await dogRepo.update(dog.id, { disposition: 'available' });
}

async function loadOffer(offerId) {
  const offer = await waitlistOfferRepo.getById(offerId);
  if (!offer) throw new Error('That offer no longer exists.');
  return offer;
}

async function loadOpenOffer(offerId) {
  const offer = await loadOffer(offerId);
  if (offer.outcome !== 'open') throw new Error('This offer has already been closed.');
  return offer;
}

// The open rows of the turn `offer` belongs to.
async function openTurnRows(offer) {
  return turnOffers(await waitlistOfferRepo.getByEntry(offer.entry_id), turnIdOf(offer)).filter((o) => o.outcome === 'open');
}

// The family picked a pup (Spec §6.5): create the Sale (deposit pending, buyer =
// the family, price/deposit prefilled) to hold it while they send the deposit. The
// turn stays OPEN — nothing moves on, the family stays on the list — and the
// respond-by date is still their deadline, now for the deposit. One pick per turn:
// a pick from another litter of the same turn is let go first (they switched
// litters). Returns { offer, sale, depositDone: false }.
// A family carrying money from a pup they lost (a credit for funds received with
// from_sale_id, §16.11, Payment Schedule plan §3.2a): the Sale keeps its normal
// price and deposit, and the credit pays toward them like any credit. When it leaves
// nothing of the deposit to send, the pick goes straight on to confirmDeposit (the
// deposit received on the pick's date, the pup and family placed, the turn moves
// on): confirmDeposit's result plus depositDone: true.
export const recordPick = atomic(async function recordPick(offerId, { chosenDogId, date } = {}) {
  const offer = await loadOpenOffer(offerId);
  date ??= await kennelDay(offer.kennel_id);
  if (offer.chosen_dog_id) throw new Error('They\'ve already picked a pup. Use "Change pup" to switch.');
  const entry = await load(offer.entry_id);
  if (!entry.contact_id) throw new Error('This family has no contact record.');
  const c = await litterContext(offer.litter_id);
  const dog = c.pups.find((d) => d.id === chosenDogId);
  if (!dog) throw new Error('Pick one of this litter\'s pups.');
  if (!isPupAvailable(dog, c.sales)) throw new Error(`${dog.call_name} is no longer available.`);
  for (const other of (await openTurnRows(offer)).filter((o) => o.id !== offer.id && isAwaitingDeposit(o))) {
    await releasePick(other, { date, why: 'they picked from another litter in the same turn' });
    await waitlistOfferRepo.update(other.id, {
      chosen_dog_id: null, picked_date: null, sale_id: null,
      notes: appendNote(other.notes, `Pick let go on ${date}: they picked from another litter in the same turn.`)
    });
  }
  // The pup's intended registration, else the first one the family's purposes
  // fit (vocab order: Limited before Full), else Limited.
  const registration = dog.intended_registration || (registrationsForPurposes(entry.pref_purposes) || [])[0] || 'limited';
  const sale = await saleRepo.create({
    dog_id: dog.id,
    buyer_contact_id: entry.contact_id,
    registration_type: registration,
    status: 'deposit_pending',
    kennel_id: dog.kennel_id || c.litter.kennel_id,
    sale_date: date,
    lead_source: 'Waitlist',
    ...expectedPricing(dog, c.litter, registration)
  });
  const saved = await waitlistOfferRepo.update(offerId, { chosen_dog_id: dog.id, picked_date: date, sale_id: sale.id });
  if (await carriedCoversDeposit(entry, sale.id)) {
    const placed = await confirmDeposit(offerId, { date });
    return { ...placed, depositDone: true };
  }
  return { offer: saved, sale, depositDone: false };
});

// Switch the pup a family picked (Spec §6.5 — they clicked the wrong one), within
// the same litter. Allowed while the deposit is pending, and after it too as long
// as nobody else has been offered a turn since. The same Sale moves to the new pup;
// its price and deposit follow the new pup's expected amounts only where she hasn't
// changed them (and a paid deposit is never touched). Returns { offer, sale }.
export const changePick = atomic(async function changePick(offerId, { chosenDogId, date } = {}) {
  const offer = await loadOffer(offerId);
  date ??= await kennelDay(offer.kennel_id);
  const c = await litterContext(offer.litter_id);
  const accepted = offer.outcome === 'accepted';
  if (accepted && !canSwitchAcceptedPick(offer, await waitlistOfferRepo.getByKennel(offer.kennel_id), { pups: c.pups, config: c.config })) {
    throw new Error('Another family has been offered a turn since, so the pup can\'t be switched here. Change it on the sale.');
  }
  if (!accepted && !isAwaitingDeposit(offer)) throw new Error('They haven\'t picked a pup yet.');
  if (chosenDogId === offer.chosen_dog_id) return { offer, sale: null };
  const dog = c.pups.find((d) => d.id === chosenDogId);
  if (!dog) throw new Error('Pick one of this litter\'s pups.');
  if (!isPupAvailable(dog, c.sales)) throw new Error(`${dog.call_name} is no longer available.`);
  let saleId = offer.sale_id;
  if (!saleId && accepted) saleId = (await load(offer.entry_id)).placed_sale_id || null;
  const sale = saleId ? await saleRepo.getById(saleId) : null;
  if (!sale) throw new Error('There\'s no sale for this pick to move. Change it on the Sales page.');
  const oldDog = c.pups.find((d) => d.id === offer.chosen_dog_id) || null;
  const registration = dog.intended_registration || sale.registration_type;
  const was = expectedPricing(oldDog, c.litter, sale.registration_type);
  const now = expectedPricing(dog, c.litter, registration);
  const changes = { dog_id: dog.id, registration_type: registration };
  if ((sale.price ?? null) === was.price) changes.price = now.price;
  if (sale.status === 'deposit_pending' && (sale.deposit_amount ?? null) === was.deposit_amount) changes.deposit_amount = now.deposit_amount;
  const savedSale = await saleRepo.update(sale.id, changes);
  if (accepted || isHeldPick(offer)) {
    await dogRepo.update(dog.id, { disposition: 'placed' });
    if (oldDog) await dogRepo.update(oldDog.id, { disposition: 'available' });
  }
  const saved = await waitlistOfferRepo.update(offerId, {
    chosen_dog_id: dog.id,
    notes: appendNote(offer.notes, `Pick switched from ${oldDog ? oldDog.call_name : 'another pup'} to ${dog.call_name} on ${date}.`)
  });
  return { offer: saved, sale: savedSale };
});

// Hold their pick until a date and time (owner, 2026-11-22): the family picked and
// part of the deposit (or none) is in. Their turn ends so the next family gets a
// normal turn now, while this pick stays open for its deposit until `until` /
// `untilTime` (its respond-by, so the deposit request, reminders, the deadline and
// the sale's deposit due all read it). The pup is shown reserved (Placed) and the
// family "Pup selected" on the public list; on her side the sale stays Deposit
// Pending. Deposit received places them as usual; No deposit (by her, or at the
// deadline) lets the pick go and counts as a pass by her rules; Void ends it with no
// pass. The other litters of their turn close (voided, never a pass). Returns
// recordOutcome's shape: `next` / `waiting` is the next family's turn.
// `received` (optional): money they've sent toward it now, saved as a credit for funds
// received (toward the deposit, then the rest of the price and extras) on `receivedDate`.
export const holdPick = atomic(async function holdPick(offerId, { date, until, untilTime = null, received = null, receivedDate = null } = {}) {
  const offer = await loadOpenOffer(offerId);
  date ??= await kennelDay(offer.kennel_id);
  if (!isAwaitingDeposit(offer) || !offer.sale_id) throw new Error('Record which pup they picked first.');
  if (isHeldPick(offer)) throw new Error('Their pick is already held. Change the date on it instead.');
  if (!until || !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('Enter the date the deposit is due by.');
  if (untilTime && !isTimeOfDay(untilTime)) throw new Error('Enter a time like 18:00.');
  if (until < date) throw new Error('The date the deposit is due by can\'t be in the past.');
  const sale = await heldSale(offer);
  if (!sale || sale.is_archived || sale.status !== 'deposit_pending') throw new Error('Their pick has no sale waiting on its deposit. Open the sale and fix it first.');
  const result = { offer: null, sale, removed: false, passes: null, next: null, voided: [], offered: [], waiting: [] };
  if (received !== null && received !== undefined && String(received).trim() !== '' && Number(received) !== 0) {
    const entry = await load(offer.entry_id);
    const credit = newCredit({ amount: received, date: receivedDate || date, note: 'Part of the deposit, with the pup held', applies_to: ['deposit', 'price', 'extras'] });
    await waitlistEntryRepo.update(entry.id, withCarry(entry, credit));
    result.credit = credit;
  }
  for (const o of await openTurnRows(offer)) {
    if (o.id === offer.id) continue;
    await waitlistOfferRepo.update(o.id, { outcome: 'voided', outcome_date: date, counts_as_pass: false,
      notes: appendNote(o.notes, `Closed ${date}: they picked a pup in another litter, held for their deposit. Not a pass.`) });
  }
  const when = `${until}${untilTime ? ` ${untilTime}` : ''}`;
  result.offer = await waitlistOfferRepo.update(offer.id, {
    held_date: date, ...dueFields({ date: until, time: untilTime }),
    notes: appendNote(offer.notes, `Pick held on ${date} until ${when} for the deposit; their turn ended so the next family could be offered.`)
  });
  await dogRepo.update(offer.chosen_dog_id, { disposition: 'placed' });
  return finishTurn(result, offer.kennel_id, date, 'accepted');
});

// Change a held pick's deadline (more time, or less). → the offer.
export const changeHoldDate = atomic(async function changeHoldDate(offerId, { until, untilTime = null } = {}) {
  const offer = await loadOpenOffer(offerId);
  if (!isHeldPick(offer)) throw new Error('This pick isn\'t held.');
  if (!until || !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('Enter the date the deposit is due by.');
  if (untilTime && !isTimeOfDay(untilTime)) throw new Error('Enter a time like 18:00.');
  return waitlistOfferRepo.update(offer.id, { ...dueFields({ date: until, time: untilTime }),
    notes: appendNote(offer.notes, `Hold moved to ${until}${untilTime ? ` ${untilTime}` : ''}.`) });
});

// Don't count this pass (owner, 2026-11-22): a situational free pass. The pass stops
// counting toward their limit; nothing else changes (the turn stays closed, nobody's
// turn or place moves). A family already removed for their passes is brought back
// with Undo removal instead (that forgives their last pass). → the offer.
export const forgivePass = atomic(async function forgivePass(offerId, { today } = {}) {
  const offer = await loadOffer(offerId);
  if (offer.counts_as_pass !== true) throw new Error('That isn\'t counted as a pass.');
  const entry = await load(offer.entry_id);
  if (entry.status === 'removed' && entry.removed_reason === 'second_pass') {
    throw new Error('They were removed for their passes. Use Undo removal on their page: it brings them back and doesn\'t count their last pass.');
  }
  today ??= await kennelDay(offer.kennel_id);
  return waitlistOfferRepo.update(offer.id, { counts_as_pass: false,
    notes: appendNote(offer.notes, `Pass not counted: you gave them this one on ${today}.`) });
});

// The deposit arrived for a picked pup: the Sale moves to deposit paid, the pup is
// placed, the offer is accepted, the family is placed and leaves the list (the
// other litters of their turn, and any other open offer, are voided — never a
// pass), and the next turn comes up. Returns the same shape as recordOutcome.
// `paidDate` (default `date`): when the money came in, for the sale's deposit_date
// (she enters it; never a credit's date, plan §3.2a).
// `paidVia` / `discount` (Payment Methods plan D31): the account the deposit came
// through and the discount given with it (discounts.depositPayChanges).
export const confirmDeposit = atomic(async function confirmDeposit(offerId, { date, amount, paidDate = null, paidVia = null, discount = null } = {}) {
  const offer = await loadOpenOffer(offerId);
  date ??= await kennelDay(offer.kennel_id);
  if (!isAwaitingDeposit(offer) || !offer.sale_id) throw new Error('Record which pup they picked first.');
  const entry = await load(offer.entry_id);
  const sale = await heldSale(offer);
  if (!sale || sale.is_archived || RELEASED_SALE_STATUSES.includes(sale.status)) {
    throw new Error('The sale holding their pick was cancelled or archived. Void this offer, or open the sale and fix it first.');
  }
  const saleChanges = { deposit_date: paidDate || date, ...depositPayChanges(sale, { paidVia, discount }) };
  if (sale.status === 'deposit_pending') saleChanges.status = 'deposit_paid';
  if (amount !== undefined && amount !== null && amount !== '') saleChanges.deposit_amount = Number(amount);
  const result = { offer: null, sale: null, removed: false, passes: null, next: null, voided: [], offered: [], waiting: [] };
  result.sale = await saleRepo.update(sale.id, saleChanges);
  await dogRepo.update(offer.chosen_dog_id, { disposition: 'placed' });
  result.offer = await waitlistOfferRepo.update(offerId, { outcome: 'accepted', outcome_date: date, counts_as_pass: false });
  // Another family's side sale on the same pup ends: they keep their place (Side Sale Spec §5).
  result.resolved = await resolveOtherClaims(offer.chosen_dog_id, { keepSaleId: sale.id, date, who: 'another family\'s deposit arrived first' });
  await waitlistEntryRepo.update(entry.id, { status: 'placed', placed_sale_id: sale.id, ...(entry.carried_payment ? { received_credits: creditsWithCarried(entry), carried_payment: null } : {}) });
  const released = await releaseOpenOffers(entry.id, { date, why: 'the family accepted a pup', exceptOfferId: offerId, moveOn: false });
  // The other litters of this same turn closing is just the turn ending: not news.
  result.voided = released.voided.filter((o) => turnIdOf(o) !== turnIdOf(offer));
  // Another open turn this pup was the last one in ends too (never a pass).
  result.ended = (await endEmptiedTurns({ kennelId: offer.kennel_id, date, why: 'another family\'s deposit arrived first', moveOn: false })).ended;
  return finishTurn(result, offer.kennel_id, date, 'accepted');
});

// --- Side sales (Side Sale Spec) ---------------------------------------------------
// She sells a pup to a family on her list outside the turn order. A deposit-pending
// Sale with `side_entry_id`: never a turn, never a pass, and no turn moves on for it.
// To the family it looks exactly like a turn pick (waitlistProjection).

// Record a side sale. `dogId`: the pup (any but placed, gone or archived);
// `registration`: what she's selling at (required); `depositDue`: YYYY-MM-DD, default
// her days to pick and pay; `updateAnswers`: write their answers to fit the pup;
// `updateRegistration`: set the pup's intended registration to `registration`.
// A pup that wasn't Available becomes Available and is held for this family until
// the deposit or a cancel (then it goes back). Returns { sale, issues, depositDone }
// (a carried-over deposit from a pup they lost places them at once).
export const recordSideSale = atomic(async function recordSideSale(entryId, { dogId, registration, depositDue = null, updateAnswers = false, updateRegistration = false, date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  if (entry.status !== 'active') throw new Error('Only families on the list can have a side sale.');
  if (!entry.contact_id) throw new Error('This family has no contact record.');
  if (!registration) throw new Error('Pick the registration you\'re selling at.');
  const dog = await dogRepo.getById(dogId);
  const blocked = sideSaleBlocker(dog);
  if (blocked) throw new Error(blocked);
  if (!dog.litter_id) throw new Error(`${dog.call_name} isn't in a litter.`);
  const c = await kennelContext(entry.kennel_id);
  if (holdsTurn(c.offers, entry.id)) {
    throw new Error('They hold the turn now. Use "Picked a pup…" on their turn instead.');
  }
  const pending = sideSaleOf(entry, c.sales);
  if (pending) throw new Error('They already have a side sale waiting on its deposit. Cancel it or record that deposit first.');
  const litter = c.litters.find((l) => l.id === dog.litter_id) || await litterRepo.getById(dog.litter_id);
  const issues = sideSaleIssues(entry, dog, litter, { sales: c.sales, offers: c.offers, today: date, config: c.config });
  const program = c.programsById.get(entry.waitlist_program_id) || null;
  const due = depositDue || respondByDate(date, c.config, program);
  if (due < date) throw new Error('The deposit due date can\'t be before today.');
  const prior = dog.disposition || 'undecided';
  const holds = prior !== 'available';

  if (updateAnswers && issues.fields.length) {
    const fit = answersToFit(entry, dog, registration, issues.fields);
    if (Object.keys(fit).length) await waitlistEntryRepo.update(entry.id, fit);
  }
  const dogChanges = {};
  if (holds) dogChanges.disposition = 'available';
  if (updateRegistration && dog.intended_registration !== registration) dogChanges.intended_registration = registration;
  if (Object.keys(dogChanges).length) await dogRepo.update(dog.id, dogChanges);

  const sale = await saleRepo.create({
    dog_id: dog.id,
    buyer_contact_id: entry.contact_id,
    registration_type: registration,
    status: 'deposit_pending',
    kennel_id: dog.kennel_id || litter?.kennel_id || entry.kennel_id,
    sale_date: date,
    lead_source: 'Waitlist',
    ...expectedPricing({ ...dog, ...dogChanges }, litter, registration),
    side_entry_id: entry.id,
    // Every sale's deposit due date (Unified Sale plan §4); side_deposit_due is kept
    // for older builds and backups.
    deposit_due_date: due,
    side_deposit_due: due,
    side_holds_pup: holds,
    side_prior_disposition: prior,
    // In order when nobody waiting is ahead of them: shown as a turn sale (Pup selected).
    side_in_order: sideSaleInOrderAt(entry, c.entries, { kennelId: entry.kennel_id, programsById: c.programsById, today: date, config: c.config })
  });
  await addFamilyActivity(entry.id, [{
    id: `side-sale-${sale.id}`, kind: 'action',
    body: `You recorded ${dog.call_name}'s sale to them.${holds ? ` ${dog.call_name} was ${prior.replace('_', ' ')}: now Available and held for them until the deposit.` : ''}`
  }]);
  // Money carried from a pup they lost that covers the deposit: received on the side
  // sale's date (plan §3.2a), as recordPick does.
  if (await carriedCoversDeposit(entry, sale.id)) {
    const placed = await confirmSideDeposit(sale.id, { date });
    return { ...placed, issues, depositDone: true };
  }
  return { sale, issues, depositDone: false };
});

// The deposit for a side sale arrived: the sale is deposit paid, the pup placed, the
// family placed. Any other claim on the pup is resolved (§5): a side sale is
// cancelled, a turn pick is let go (their turn stays open on what's left; with
// nothing left, it's voided, never a pass), and an open turn this pup was the last
// one in ends (never a pass). Refused for a family no longer on the list.
// No turn moves on, unless a turn ended here: their own (a turn the server gave
// them while her phone was off, moved on as `accepted`) or one left with no pup
// (moved on as `left`). → { sale, entry, resolved, ended, next, waiting, auto_passed }
export const confirmSideDeposit = atomic(async function confirmSideDeposit(saleId, { date, amount, paidDate = null, paidVia = null, discount = null } = {}) {
  const sale = await saleRepo.getById(saleId);
  if (!sale || !sale.side_entry_id) throw new Error('That isn\'t a side sale.');
  date ??= await kennelDay((await waitlistEntryRepo.getById(sale.side_entry_id))?.kennel_id);
  if (sale.is_archived || RELEASED_SALE_STATUSES.includes(sale.status)) throw new Error('That side sale was cancelled or archived.');
  const entry = await load(sale.side_entry_id);
  if (entry.is_archived || entry.status !== 'active') {
    throw new Error('This family is no longer on the list, so the side sale can\'t go ahead. Cancel it, or open the sale to end it.');
  }
  const changes = { deposit_date: paidDate || date, ...depositPayChanges(sale, { paidVia, discount }) };
  if (sale.status === 'deposit_pending') changes.status = 'deposit_paid';
  if (amount !== undefined && amount !== null && amount !== '') changes.deposit_amount = Number(amount);
  const saved = await saleRepo.update(sale.id, changes);
  await dogRepo.update(sale.dog_id, { disposition: 'placed' });
  const placed = await waitlistEntryRepo.update(entry.id, { status: 'placed', placed_sale_id: sale.id, ...(entry.carried_payment ? { received_credits: creditsWithCarried(entry), carried_payment: null } : {}) });
  const released = await releaseOpenOffers(entry.id, { date, why: 'the family bought a pup', moveOn: false });
  const resolved = await resolveOtherClaims(sale.dog_id, { keepSaleId: sale.id, date, who: 'another family\'s deposit arrived first' });
  const { ended } = await endEmptiedTurns({ kennelId: entry.kennel_id, date, why: 'another family\'s deposit arrived first', moveOn: false });
  const result = { sale: saved, entry: placed, resolved, ended, next: null, waiting: [], auto_passed: [] };
  if (!released.voided.length && !ended.length && !resolved.some((r) => r.voided)) return result;
  return finishTurn(result, entry.kennel_id, date, released.voided.length ? 'accepted' : 'left');
});

// Families whose deposit is in but who were never placed: it was recorded on the sale
// itself (its status in Edit, Mark paid in full, delivered) instead of with Deposit
// received. Left alone they keep their place in line and are offered another pup. Each is
// placed exactly as Deposit received does it: a side sale's family (confirmSideDeposit), or
// one with a pick waiting in their turn (confirmDeposit). An active family with a live sale
// past its deposit is always this case: every way back onto the list ends the sale first.
// `saleId`: only that sale. → [{ entry_id, dog_id, sale_id, result }], placed now.
export async function placePaidFamilies({ saleId = null } = {}) {
  const placed = [];
  const isIn = (s) => Boolean(s) && !s.is_archived && s.status !== 'deposit_pending' && !RELEASED_SALE_STATUSES.includes(s.status);
  const sales = (saleId ? [await saleRepo.getById(saleId)] : await saleRepo.getAll()).filter(isIn);
  if (!sales.length) return placed;
  const picks = (await waitlistOfferRepo.getAll()).filter((o) => !o.is_archived && isAwaitingDeposit(o) && o.sale_id);
  for (const sale of sales) {
    const pick = picks.find((o) => o.sale_id === sale.id && o.chosen_dog_id === sale.dog_id);
    const entry = pick || sale.side_entry_id ? await waitlistEntryRepo.getById(pick ? pick.entry_id : sale.side_entry_id) : null;
    if (!entry || entry.is_archived || entry.off_list || entry.status !== 'active') continue;
    const paid = {
      paidDate: sale.deposit_date || sale.balance_paid_date || null,
      discount: (sale.discounts || []).find((d) => d?.payment_id === 'deposit') || null
    };
    try {
      const result = pick ? await confirmDeposit(pick.id, paid) : await confirmSideDeposit(sale.id, paid);
      placed.push({ entry_id: entry.id, dog_id: sale.dog_id, sale_id: sale.id, result });
    } catch (e) { console.warn('KennelOS: placing a family whose deposit is in', e); }
  }
  return placed;
}

// Mark a side sale in order or not (owner, 2026-11-22): in order, the public list
// shows the family as a turn sale ("Pup selected"); not, a plain row with their
// answers, so nobody can tell a pup was sold out of order. Any side sale not ended.
export const setSideSaleInOrder = atomic(async function setSideSaleInOrder(saleId, on) {
  const sale = await saleRepo.getById(saleId);
  if (!sale || !sale.side_entry_id) throw new Error('That isn\'t a side sale.');
  if (sale.is_archived || RELEASED_SALE_STATUSES.includes(sale.status)) throw new Error('That side sale was cancelled or archived.');
  return saleRepo.update(sale.id, { side_in_order: Boolean(on) });
});

// Turn payment methods off for one family (Payment Methods plan §2.4, D3): `ids`,
// the accounts off for every payment still ahead of them. Ids only, never a reason.
// Works on list families and family-page-only records alike.
export const setPayMethodsOff = atomic(async function setPayMethodsOff(entryId, ids = []) {
  const entry = await waitlistEntryRepo.getById(entryId);
  if (!entry) throw new Error('This family no longer exists.');
  const list = [...new Set((ids || []).filter((id) => typeof id === 'string' && id))];
  return waitlistEntryRepo.update(entry.id, { pay_methods_off: list.length ? list : null });
});

// Cancel a side sale (hers, or its deposit never came): the sale is cancelled and the
// family keeps their place (never a pass). A pup it held goes back to what it was.
// → { sale, restored: the disposition restored, or null }
// `leaving`: the family is leaving the list (releaseOpenOffers), so no place is kept.
// `auto`: it ended because of something else, so it's news to her (activityBy).
export const cancelSideSale = atomic(async function cancelSideSale(saleId, { date, why = 'you cancelled it', leaving = false, auto = leaving } = {}) {
  const sale = await saleRepo.getById(saleId);
  if (!sale || !sale.side_entry_id) throw new Error('That isn\'t a side sale.');
  date ??= await kennelDay((await waitlistEntryRepo.getById(sale.side_entry_id))?.kennel_id);
  if (!isSideSalePending(sale)) throw new Error('Only a side sale still waiting on its deposit can be cancelled here. Open the sale to end it.');
  const saved = await saleRepo.update(sale.id, { status: 'cancelled', notes: appendNote(sale.notes, `Cancelled ${date}: ${why}.`) });
  let restored = null;
  if (sale.side_holds_pup && sale.side_prior_disposition && sale.side_prior_disposition !== 'available') {
    const dog = await dogRepo.getById(sale.dog_id);
    if (dog && (dog.disposition || 'undecided') === 'available') {
      await dogRepo.update(dog.id, { disposition: sale.side_prior_disposition });
      restored = sale.side_prior_disposition;
    }
  }
  const entry = await waitlistEntryRepo.getById(sale.side_entry_id);
  if (entry) {
    await addFamilyActivity(entry.id, [{ id: `${auto ? 'side-sale-cancel' : 'sale-cancelled'}-${sale.id}`, kind: 'action', body: `The sale was cancelled (${why}).${leaving ? '' : ' They keep their place on the list.'}` }]);
  }
  return { sale: saved, restored };
});

// --- One sale, whoever's buying (Unified Sale plan Phase 2, §2.3) -----------------
// The Sale page saves a new sale to a family on her list through here; how it goes
// follows from where they stand (waitlistRules.saleBuyerPath), never from a button:
//   'turn'    they hold the current turn: the sale is their turn pick, whatever pup
//             she chose (U2). A pup from a litter not in their turn joins the turn.
//   'list'    on the list without the turn: linked to their place (side_entry_id),
//             shown to them as a pick, their place and passes unchanged.
//   'applied' applied or owes the fee: the sale places them (U1); a fee paid later is
//             still theirs to credit.
// `draft` is the Sale page's sale (dog_id, registration_type, status, price, deposit,
// dates and the rest); what she typed there is kept on the sale. A draft past Deposit
// Pending records the deposit too (the family placed, other claims on the pup ended).
// `updateAnswers` writes their answers to fit the pup; `updateRegistration` sets the
// pup's intended registration to the sale's.
// → { path, sale, entry, issues, depositDone, result } (`result`: what recording the
// deposit did: turns ended or moved on, other claims ended).
const DRAFT_KEPT_BY_PATH = new Set(['id', 'dog_id', 'buyer_contact_id', 'status', 'kennel_id', 'deposit_date', 'deposit_due_date',
  'side_entry_id', 'side_deposit_due', 'side_holds_pup', 'side_prior_disposition', 'side_in_order', 'entry_id', 'set_dog_registration',
  'created_at', 'updated_at', 'is_archived']);
const draftFields = (draft) => Object.fromEntries(Object.entries(draft || {})
  .filter(([k, v]) => !DRAFT_KEPT_BY_PATH.has(k) && v !== '' && v !== null && v !== undefined));

export const recordSale = atomic(async function recordSale(draft, { entryId, updateAnswers = false, updateRegistration = false, date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const dog = await dogRepo.getById(draft?.dog_id);
  if (!dog) throw new Error('Pick the pup this sale is for.');
  if (!dog.litter_id) throw new Error(`${dog.call_name} isn't in one of your litters, so this can't be a sale to a family on your list. Choose them as a contact instead.`);
  if (!draft.registration_type) throw new Error('Pick the registration you\'re selling at.');
  if (RELEASED_SALE_STATUSES.includes(draft.status)) throw new Error('A new sale to a family on your list starts open. Record it, then end it if you need to.');
  const c = await kennelContext(entry.kennel_id);
  const path = saleBuyerPath(entry, c.offers);
  if (!path) throw new Error('This family isn\'t on your list or applying now. Choose them as a contact instead.');
  const depositIn = draft.status && draft.status !== 'deposit_pending';
  const deposit = { date: draft.deposit_date || date, paidDate: draft.deposit_date || date, amount: draft.deposit_amount, paidVia: draft.deposit_paid_via_account_id || null };
  const litter = c.litters.find((l) => l.id === dog.litter_id) || await litterRepo.getById(dog.litter_id);
  const issues = sideSaleIssues(entry, dog, litter, { sales: c.sales, offers: c.offers, today: date, config: c.config });
  const keep = draftFields(draft);
  let sale; let result = null; let depositDone = false;

  if (path === 'list') {
    const res = await recordSideSale(entry.id, {
      dogId: dog.id, registration: draft.registration_type, depositDue: draft.deposit_due_date || null,
      updateAnswers, updateRegistration, date
    });
    sale = await saleRepo.update(res.sale.id, keep);
    depositDone = res.depositDone;
    if (depositDone) result = res;
    else if (depositIn) { result = await confirmSideDeposit(sale.id, deposit); depositDone = true; }
  } else if (path === 'turn') {
    const rows = openTurns(c.offers, null, { includeHeld: true }).find((t) => t.entry_id === entry.id).offers;
    const picked = rows.find((o) => o.chosen_dog_id);
    if (picked) {
      const name = c.pups.find((p) => p.id === picked.chosen_dog_id)?.call_name || 'a pup';
      throw new Error(`They already picked ${name} in their turn. Change their pick on their page, or record that deposit there.`);
    }
    if (sideSaleBlocker(dog)) throw new Error(sideSaleBlocker(dog));
    if (updateAnswers && issues.fields.length) {
      const fit = answersToFit(entry, dog, draft.registration_type, issues.fields);
      if (Object.keys(fit).length) await waitlistEntryRepo.update(entry.id, fit);
    }
    // A pup pulled from Undecided / Keeping / Health hold is Available and held for
    // them; it goes back if the pick lapses (releasePick) or the sale is cancelled.
    const prior = pulledFrom(dog);
    if (!isPupAvailable({ ...dog, disposition: prior ? 'available' : dog.disposition }, c.sales)) {
      throw new Error(`${dog.call_name} already has a sale on it, so it can't be their turn pick. End that sale first, or record this one once it's free.`);
    }
    const dogChanges = {};
    if (prior) dogChanges.disposition = 'available';
    if (updateRegistration && dog.intended_registration !== draft.registration_type) dogChanges.intended_registration = draft.registration_type;
    if (Object.keys(dogChanges).length) await dogRepo.update(dog.id, dogChanges);
    // Their turn row for the pup's litter; a litter not in their turn joins it, on
    // the turn's own deadline.
    let row = rows.find((o) => o.litter_id === dog.litter_id);
    if (!row) {
      const due = turnDeadline(rows);
      row = await waitlistOfferRepo.create({
        entry_id: entry.id, litter_id: dog.litter_id, kennel_id: litter?.kennel_id || entry.kennel_id,
        turn_id: turnIdOf(rows[0]), offered_date: date, ...dueFields(due),
        eligible_dog_ids: [dog.id], outcome: 'open',
        notes: `Added ${date}: you recorded a sale of ${dog.call_name} to them in their turn.`
      });
    }
    const res = await recordPick(row.id, { chosenDogId: dog.id, date });
    const holdFields = prior ? { side_holds_pup: true, side_prior_disposition: prior } : {};
    sale = await saleRepo.update(res.sale.id, { ...keep, ...holdFields });
    depositDone = res.depositDone;
    if (depositDone) result = res;
    else if (depositIn) { result = await confirmDeposit(row.id, deposit); depositDone = true; }
  } else {
    // Applied or owes the fee (U1): an ordinary sale, and the sale places them.
    if (saleBlocker(dog)) throw new Error(saleBlocker(dog));
    let contactId = entry.contact_id || null;
    if (!contactId) contactId = (await contactRepo.create(contactFromApplication(entry.application))).id;
    const prior = !depositIn ? pulledFrom(dog) : null;
    if (updateAnswers && issues.fields.length) {
      const fit = answersToFit(entry, dog, draft.registration_type, issues.fields);
      if (Object.keys(fit).length) await waitlistEntryRepo.update(entry.id, fit);
    }
    if (updateRegistration && dog.intended_registration !== draft.registration_type) await dogRepo.update(dog.id, { intended_registration: draft.registration_type });
    sale = await saleRepo.create({
      ...expectedPricing(dog, litter, draft.registration_type),
      lead_source: 'Waitlist',
      ...keep,
      dog_id: dog.id, buyer_contact_id: contactId, status: draft.status || 'deposit_pending',
      kennel_id: dog.kennel_id || litter?.kennel_id || entry.kennel_id, sale_date: draft.sale_date || date,
      ...(depositIn ? { deposit_date: deposit.paidDate } : { deposit_due_date: draft.deposit_due_date || null }),
      ...(prior ? { side_holds_pup: true, side_prior_disposition: prior } : {})
    });
    await waitlistEntryRepo.update(entry.id, { status: 'placed', placed_sale_id: sale.id, contact_id: contactId });
    await addFamilyActivity(entry.id, [{ id: `sale-${sale.id}`, kind: 'action', body: `You recorded a sale of ${dog.call_name} to them while their application was open. Their application is closed as placed with this sale.` }]);
    if (depositIn) {
      await dogRepo.update(dog.id, { disposition: 'placed' });
      result = { resolved: await resolveOtherClaims(dog.id, { keepSaleId: sale.id, date, who: 'another buyer\'s deposit arrived first' }) };
      depositDone = true;
    }
  }
  // A deposit recorded past Deposit Paid (paid in full, delivered): the sale takes
  // the status she chose.
  if (depositDone && draft.status && !['deposit_pending', 'deposit_paid'].includes(draft.status)) {
    sale = await saleRepo.update(sale.id, { status: draft.status });
  } else {
    sale = await saleRepo.getById(sale.id);
  }
  return { path, sale, entry: await waitlistEntryRepo.getById(entry.id), issues, depositDone, result };
});

// Link an old sale to its family (Unified Sale plan Phase 3, U7; Today's "bought X and
// is still on the list"): the family is placed with that sale, as if it had been
// recorded for them. Any turn or pick they hold ends (never a pass) and the turn moves
// on; a sale off their turn still waiting on its deposit is cancelled. Refused when
// the sale isn't theirs or no longer live, or they're no longer on the list or applying.
// → { entry, sale, released } (`released`: releaseOpenOffers' result).
export const linkSaleToFamily = atomic(async function linkSaleToFamily(entryId, saleId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const sale = await saleRepo.getById(saleId);
  if (!sale || sale.is_archived || RELEASED_SALE_STATUSES.includes(sale.status)) throw new Error('That sale was ended or archived.');
  if (!entry.contact_id || sale.buyer_contact_id !== entry.contact_id) throw new Error('That sale isn\'t to this family.');
  if (entry.is_archived || !['active', 'applied', 'approved'].includes(entry.status)) throw new Error('This family is no longer on the list or applying.');
  const released = await releaseOpenOffers(entry.id, { date, why: 'the family bought a pup' });
  const placed = await waitlistEntryRepo.update(entry.id, { status: 'placed', placed_sale_id: sale.id, ...(entry.carried_payment ? { received_credits: creditsWithCarried(entry), carried_payment: null } : {}) });
  const dog = sale.dog_id ? await dogRepo.getById(sale.dog_id) : null;
  await addFamilyActivity(entry.id, [{ id: `sale-linked-${sale.id}`, kind: 'action', body: `You linked their sale${dog ? ` of ${dog.call_name}` : ''} to their place: they're placed with it.` }]);
  return { entry: placed, sale, released };
});

// Two claims on one pup, one deposit in (§5; Unified Sale plan §2, for every sale):
// end the rest. `keepSaleId` is the sale that won. A side sale is cancelled (they keep
// their place), a turn pick let go, and any other sale still waiting on its deposit
// cancelled. → [{ kind: 'side_cancelled', entry_id, sale_id, restored } |
//              { kind: 'sale_cancelled', sale_id, buyer, restored } |
//              { kind: 'pick_released', entry_id, offer_id, voided }]
async function resolveOtherClaims(dogId, { keepSaleId, date, who }) {
  const out = [];
  const offers = await waitlistOfferRepo.getAll();
  const isPickSale = (s) => offers.some((o) => !o.is_archived && o.outcome === 'open' && o.sale_id === s.id);
  for (const s of await saleRepo.getByDog(dogId)) {
    if (s.id === keepSaleId) continue;
    if (isSideSalePending(s)) {
      const r = await cancelSideSale(s.id, { date, why: who, auto: true });
      out.push({ kind: 'side_cancelled', entry_id: s.side_entry_id, sale_id: s.id, restored: r.restored });
    } else if (!s.is_archived && s.status === 'deposit_pending' && !isPickSale(s)) {
      await saleRepo.update(s.id, { status: 'cancelled', notes: appendNote(s.notes, `Cancelled ${date}: ${who}.`) });
      const buyer = s.buyer_contact_id ? (await contactRepo.getById(s.buyer_contact_id))?.name || null : null;
      out.push({ kind: 'sale_cancelled', sale_id: s.id, buyer, restored: null });
    }
  }
  const picks = offers.filter((o) => !o.is_archived && o.outcome === 'open' && o.chosen_dog_id === dogId && o.sale_id !== keepSaleId);
  for (const o of picks) {
    await releasePick(o, { date, why: who, strict: false });
    await waitlistOfferRepo.update(o.id, {
      chosen_dog_id: null, picked_date: null, sale_id: null,
      notes: appendNote(o.notes, `Pick let go on ${date}: ${who}.`)
    });
    // Their turn stays open on what's left; with nothing left anywhere, it ends (never a pass).
    const c = await kennelContext(o.kennel_id);
    const entry = c.entries.find((e) => e.id === o.entry_id);
    const rows = turnOffers(c.offers, turnIdOf(o)).filter((x) => x.outcome === 'open');
    const left = entry ? !turnIsEmpty(rows, c.pups, c.sales) : false;
    if (!left) {
      for (const x of rows) await waitlistOfferRepo.update(x.id, { outcome: 'voided', outcome_date: date, counts_as_pass: false, notes: appendNote(x.notes, `Voided automatically: no pup left for them after ${who}. Not a pass.`) });
    }
    if (entry) await addFamilyActivity(entry.id, [{ id: `pick-released-${o.id}-${date}`, kind: 'action', body: `Their pick was let go: ${who}.${left ? ' Their turn stays open on the pups left.' : ' No pup was left for them, so their turn ended (not a pass).'}` }]);
    out.push({ kind: 'pick_released', entry_id: o.entry_id, offer_id: o.id, voided: !left });
  }
  return out;
}

// A deposit recorded on the Sale page (any sale, any buyer): every other claim on the
// pup ends, as when a side sale's or a turn pick's deposit arrives. → resolveOtherClaims.
export const settleOtherClaims = atomic(async function settleOtherClaims(saleId, { date } = {}) {
  const sale = await saleRepo.getById(saleId);
  if (!sale) throw new Error('That sale no longer exists.');
  date ??= todayYMD();
  return resolveOtherClaims(sale.dog_id, { keepSaleId: sale.id, date, who: 'another buyer\'s deposit arrived first' });
});

// Open turns left with no pup in them (waitlistRules.turnIsEmpty: she kept the pup,
// put it on Health hold, recorded its death or archived it, sold it, or another
// family's deposit took it) end here, never as a pass (Spec §6.4). Each row is
// voided with a note and the family's activity says so. With `moveOn` the turn
// then moves on as when a family leaves while holding it: her automatic-offer
// setting for `left` offers the next family a turn, else who's next is returned.
// `kennelId`: one kennel, or every kennel with an open turn. `why`: what took the
// pup, when the caller knows. → { ended: [{ entry_id, turn_id, litter_ids }],
// offered: [turn], waiting: [...], auto_passed: [...] }
export const endEmptiedTurns = atomic(async function endEmptiedTurns({ kennelId = null, date: asked = null, why = null, moveOn = true } = {}) {
  const result = { ended: [], offered: [], waiting: [], auto_passed: [] };
  const open = (await waitlistOfferRepo.getAll()).filter((o) => o.outcome === 'open' && (!kennelId || o.kennel_id === kennelId));
  for (const kid of [...new Set(open.map((o) => o.kennel_id).filter(Boolean))]) {
    const c = await kennelContext(kid);
    const turns = emptiedTurns(c.offers, c.pups, c.sales, kid);
    if (!turns.length) continue;
    const date = asked || kennelToday(c.kennel);
    const because = why ? ` (${why})` : '';
    for (const t of turns) {
      for (const o of t.offers) {
        await waitlistOfferRepo.update(o.id, {
          outcome: 'voided', outcome_date: date, counts_as_pass: false,
          notes: appendNote(o.notes, `Voided automatically: no pup was left in their turn${because}. Not a pass.`)
        });
      }
      if (c.entries.some((e) => e.id === t.entry_id)) {
        await addFamilyActivity(t.entry_id, [{ id: `turn-emptied-${t.id}`, kind: 'action', body: `Their turn ended: no pup was left in it${because}. Not a pass; they keep their place.` }]);
      }
      result.ended.push({ entry_id: t.entry_id, turn_id: t.id, litter_ids: t.offers.map((o) => o.litter_id) });
    }
    if (moveOn) {
      const moved = await moveTurnOn(kid, { today: date, trigger: 'left' });
      if (moved.next) result.offered.push(moved.next);
      result.offered.push(...moved.more);
      result.waiting.push(...moved.waiting);
      result.auto_passed.push(...moved.auto_passed);
    }
  }
  return result;
});

// Started once per page (app.js) where the waitlist is on: places families whose deposit
// is in (placePaidFamilies, told through `onPlaced`), then ends emptied turns
// (endEmptiedTurns) shortly after any change to her data, wherever it was made (the
// Dog, Sale and Litter pages, Tidy up, the check-ins, Kels), and once on load for a
// change made on another device. `busy()`: true while a dialog is open; the check
// waits for it to close, so it never lands on top of one. `onEnded(result)`: called
// when a turn ended, so the page can tell her (who's next, who to contact).
// Returns a stop function.
export function watchEmptiedTurns({ win = globalThis, onEnded = () => {}, onPlaced = () => {}, busy = () => false, delay = 1500 } = {}) {
  let timer = null;
  let running = false;
  const schedule = (wait = delay) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, wait);
  };
  async function run() {
    timer = null;
    if (running || busy()) { schedule(); return; }
    running = true;
    try {
      const placed = await placePaidFamilies();
      if (placed.length) await onPlaced(placed);
      const r = await endEmptiedTurns();
      if (r.ended.length) await onEnded(r);
    } catch { /* tried again after the next change */ } finally { running = false; }
  }
  const onChange = () => schedule();
  win.addEventListener?.(CLOUD_DATA_CHANGED_EVENT, onChange);
  schedule(500);
  return () => {
    if (timer) clearTimeout(timer);
    win.removeEventListener?.(CLOUD_DATA_CHANGED_EVENT, onChange);
  };
}

// Undo a pass or no response (Spec §6.4): the family's turn is back. Every litter
// of that turn they're still eligible for reopens with a fresh respond-by date, and
// the pass no longer counts; if that pass had removed them (second pass), they're
// back on the list. A family holding the kennel's turn meanwhile has it voided —
// never a pass, and they're next again once this family's turn settles — unless
// they've already picked a pup (then she settles that first). Makes no other
// offer. Returns { offer, offers, voided, restored }.
export const undoPass = atomic(async function undoPass(offerId, { today } = {}) {
  const offer = await loadOffer(offerId);
  today ??= await kennelDay(offer.kennel_id);
  const entry = await load(offer.entry_id);
  const blocker = undoPassBlocker(offer, entry, today);
  if (blocker) throw new Error(blocker);
  const c = await kennelContext(offer.kennel_id);
  // Only the rows this pass closed: a litter they'd said "Not this litter" to was
  // closed by their own instruction, recorded as the turn came, and stays closed (K6-4).
  const rows = turnOffers(c.offers, turnIdOf(offer))
    .filter((o) => o.outcome === offer.outcome && o.outcome_date === offer.outcome_date && !isPrepassedRow(o));
  if (!rows.length) {
    throw new Error('They said "Not this litter" to every litter of that turn on their status page, so there\'s no turn to give back. If they\'ve changed their mind, use "Changed their mind…" on that litter.');
  }
  // With turns at the same time, only a turn holding a group theirs would is in the way.
  const holders = undoPassHolders(offer, entry, { offers: c.offers, litters: c.litters, pups: c.pups, config: c.config });
  if (holders.some((t) => t.offers.some(isAwaitingDeposit))) {
    throw new Error('The family holding the turn now has already picked a pup. Record their deposit or void their offer first.');
  }
  const active = { ...entry, status: 'active' };
  const reopen = rows.map((o) => ({ o, litter: c.litters.find((l) => l.id === o.litter_id) }))
    .filter(({ litter }) => litter && !litter.is_archived)
    .map(({ o, litter }) => ({ o, eligible: eligiblePupsFor(active, litter, c.pups, c.sales, { today, config: c.config }) }))
    .filter((x) => x.eligible.length);
  if (!reopen.length) {
    throw new Error('They can\'t be offered those litters right now (no matching pup left, paused, or listening for other litters), so there\'s no turn to give back.');
  }
  const program = c.programsById.get(entry.waitlist_program_id) || null;
  const result = { offer: null, offers: [], voided: [], restored: false };
  for (const t of holders) {
    for (const h of t.offers) {
      result.voided.push(await waitlistOfferRepo.update(h.id, {
        outcome: 'voided', outcome_date: today, counts_as_pass: false,
        notes: appendNote(h.notes, 'Voided automatically: you undid an earlier pass, so that family got their turn back. Not a pass; this family is next again after them.')
      }));
    }
  }
  if (entry.status === 'removed') {
    await waitlistEntryRepo.update(entry.id, { status: 'active', removed_date: null, removed_reason: null });
    result.restored = true;
  }
  const label = offer.outcome === 'passed' ? 'Pass' : 'No response';
  const due = respondBy(turnStart(c.kennel, today), c.config, program);
  for (const o of rows) {
    const re = reopen.find((x) => x.o.id === o.id);
    const saved = await waitlistOfferRepo.update(o.id, re
      ? { outcome: 'open', outcome_date: null, counts_as_pass: false, ...dueFields(due), eligible_dog_ids: re.eligible.map((d) => d.id),
          notes: appendNote(o.notes, `${label} undone by you on ${today}; their turn is back with a new respond-by date.`) }
      : { counts_as_pass: false, notes: appendNote(o.notes, `${label} undone by you on ${today}; no matching pup left in this litter, so it stays closed.`) });
    if (re) result.offers.push(saved);
  }
  result.offer = result.offers.find((o) => o.id === offerId) || result.offers[0];
  return result;
});

// Record how a turn ended, from any of its rows. `outcome` is accepted / passed /
// no_response / voided. Returns { offer, sale, removed, passes, next, voided,
// offered, waiting } for the page's message: `next` is the new turn (automatic
// offers on), `waiting` who's next when they're off; `voided` / `offered` are the
// family's OTHER open offers that closed because they left the list.
//  - accepted: the pick AND the deposit at once, on THIS row — needs `chosenDogId`
//    (an available pup from this litter) unless they've already picked here;
//    `depositDate` / `depositAmount` are optional. Same as recordPick + confirmDeposit.
//  - passed / no_response: closes EVERY litter of the turn; a pick they were
//    holding lapses (its Sale is cancelled). counts_as_pass is decided now and
//    frozen (§6.4) on ONE row: a turn passed in full counts once (§16.1 rule 6). At
//    the pass limit the entry is removed (second_pass, with a 7-day undo).
//  - voided: the whole turn, never a pass; a held pick lapses. The turn is NOT
//    moved on (she voided it for a reason; the same family would just be offered
//    again) — she offers the next turn from the litter page.
// `passReason` ({ id, label, text }) is the family's own reason, on a pass they
// made on their status page (§16.5); none when she records one.
// The family changed their mind about a "Not this litter" their turn already used
// up (K6-4 follow-up): the litter is theirs to be offered again, never a pass. The
// row is voided (a voided row doesn't spend their turn on it), and a pass it
// counted is forgiven. While they hold a turn in the kennel and still match a pup in
// it, the litter joins that turn at its deadline; otherwise it waits for their next
// turn by the usual rule (or she offers it from their page). → { voided, joined }
export const undoPrepass = atomic(async function undoPrepass(offerId, { today } = {}) {
  const offer = await loadOffer(offerId);
  if (!isPrepassedRow(offer)) throw new Error('That isn\'t a "Not this litter" they said ahead of time.');
  const entry = await load(offer.entry_id);
  if (entry.status !== 'active' || entry.is_archived) throw new Error('They\'re no longer on the list.');
  today ??= await kennelDay(offer.kennel_id);
  const voided = await waitlistOfferRepo.update(offer.id, {
    outcome: 'voided', counts_as_pass: false,
    notes: appendNote(offer.notes, `They changed their mind on ${today}: this litter is open to them again. Not a pass.`)
  });
  const c = await kennelContext(offer.kennel_id);
  const [mine] = openTurns(c.offers, c.kennel.id).filter((t) => t.entry_id === entry.id);
  const litter = c.litters.find((l) => l.id === offer.litter_id);
  const eligible = mine && litter && !litter.is_archived && litter.picks_opened_date
    ? eligiblePupsFor(entry, litter, c.pups, c.sales, { today, config: c.config }) : [];
  let joined = null;
  if (eligible.length) {
    const row = await waitlistOfferRepo.create({
      entry_id: entry.id, litter_id: litter.id, kennel_id: litter.kennel_id, turn_id: mine.id,
      offered_date: today, respond_by_date: mine.respond_by_date, respond_by_time: mine.respond_by_time || null, eligible_dog_ids: eligible.map((d) => d.id), outcome: 'open',
      notes: `Added to their turn on ${today}: they changed their mind about "Not this litter".`
    });
    joined = turnView([...mine.offers, row]);
  }
  return { voided, joined };
});

export const recordOutcome = atomic(async function recordOutcome(offerId, outcome, { date, chosenDogId = null, depositDate = null, depositAmount, passReason = null, moveOn = true } = {}) {
  const offer = await loadOpenOffer(offerId);
  date ??= await kennelDay(offer.kennel_id);
  const entry = await load(offer.entry_id);

  if (outcome === 'accepted') {
    if (!offer.chosen_dog_id) {
      const picked = await recordPick(offerId, { chosenDogId, date });
      if (picked.depositDone) return picked; // a carried-over deposit placed them already
    } else if (chosenDogId && chosenDogId !== offer.chosen_dog_id) await changePick(offerId, { chosenDogId, date });
    return confirmDeposit(offerId, { date: depositDate || date, amount: depositAmount });
  }

  const rows = await openTurnRows(offer);
  const picked = rows.find(isAwaitingDeposit) || null;
  const result = { offer: null, sale: null, removed: false, passes: null, next: null, voided: [], offered: [], waiting: [] };
  if (outcome === 'passed' || outcome === 'no_response') {
    // A turn with no pup left in it is never a pass (Spec §6.4), however it closes:
    // asked before a held pick is let go (letting it go frees the pup).
    const kc = await kennelContext(offer.kennel_id);
    const empty = turnIsEmpty(rows, kc.pups, kc.sales);
    for (const o of rows) await releasePick(o, { date, why: outcome === 'passed' ? 'they passed' : 'no deposit by the deadline' });
    const [kennel, program] = await Promise.all([
      kennelRepo.getById(entry.kennel_id),
      entry.waitlist_program_id ? waitlistProgramRepo.getById(entry.waitlist_program_id) : null
    ]);
    const config = waitlistConfig(kennel);
    const counts = !empty && countsAsPass(outcome, { config, program });
    for (const o of rows) {
      const saved = await waitlistOfferRepo.update(o.id, {
        outcome, outcome_date: date, counts_as_pass: counts && o.id === offer.id,
        ...(outcome === 'passed' && passReason ? { pass_reason: passReason } : {}),
        ...(empty ? { notes: appendNote(o.notes, 'Not counted as a pass: no pup was left in their turn.') } : {})
      });
      if (o.id === offer.id) result.offer = saved;
    }
    const offers = await waitlistOfferRepo.getByEntry(entry.id);
    result.passes = { used: passesUsed(entry, offers), max: maxPassesFor(config, program), counted: counts, ...(empty ? { empty: true } : {}) };
    if (shouldRemoveForPasses(entry, offers, config, program)) {
      await waitlistEntryRepo.update(entry.id, { status: 'removed', removed_date: date, removed_reason: 'second_pass' });
      result.removed = true;
      const released = await releaseOpenOffers(entry.id, { date, why: 'the family was removed after their last pass', moveOn: false });
      result.voided = released.voided;
    }
  } else if (outcome === 'voided') {
    for (const o of rows) {
      await releasePick(o, { date, why: 'you voided the offer' });
      const saved = await waitlistOfferRepo.update(o.id, { outcome: 'voided', outcome_date: date, counts_as_pass: false });
      if (o.id === offer.id) result.offer = saved;
    }
    return result;
  } else {
    throw new Error(`Unknown outcome "${outcome}".`);
  }

  // `moveOn: false`: the server already moved the turn on (W2 step 7).
  if (!moveOn) return result;
  return finishTurn(result, offer.kennel_id, date, closingTrigger(picked || offer, outcome));
});

// A turn KennelOS offered while her phone was off (W2 step 7;
// waitlistEvents.planServerEvent checked it against her records): the same rows,
// with the server's ids, so the family's pick on it maps to them.
// `turn`: { turn_id, offered_date, respond_by_date, respond_by_time?, rows: [{ offer_id, litter_id, dog_ids }] }.
export const applyServerOffer = atomic(async function applyServerOffer(entryId, turn) {
  const entry = await load(entryId);
  const rows = [];
  for (const r of turn.rows) {
    const had = await waitlistOfferRepo.getById(r.offer_id);
    if (had) { rows.push(had); continue; }
    rows.push(await waitlistOfferRepo.create({
      id: r.offer_id, entry_id: entry.id, litter_id: r.litter_id, kennel_id: entry.kennel_id, turn_id: turn.turn_id,
      offered_date: turn.offered_date, respond_by_date: turn.respond_by_date, respond_by_time: isTimeOfDay(turn.respond_by_time) ? turn.respond_by_time : null, eligible_dog_ids: [...r.dog_ids], outcome: 'open',
      notes: 'Offered by KennelOS while your phone was off (your automatic offers).'
    }));
  }
  return turnView(rows);
});

// --- A lost pup (Spec §16.11) ------------------------------------------------------
//
// A family's pup is lost through no fault of theirs: its sale is voided (the pup
// died, or failed a health check before going home) or returned for a health
// problem within the guarantee. She's asked, as she marks the sale, whether to put
// them back in line; nothing here runs by itself.

// The waitlist family a lost sale belongs to, or null: { kind, entry, offer, sale }
// (waitlistRules.lostSaleFamily).
export async function lostSaleFamilyFor(saleId) {
  const sale = await saleRepo.getById(saleId);
  if (!sale || !sale.buyer_contact_id) return null;
  const entries = await waitlistEntryRepo.getByContact(sale.buyer_contact_id);
  const offers = (await Promise.all(entries.map((e) => waitlistOfferRepo.getByEntry(e.id)))).flat();
  const found = lostSaleFamily(sale, entries, offers);
  return found ? { ...found, sale } : null;
}

// Put the family back in line. Never a pass, never a new place:
//  - placed: their accepted offer is voided (not a pass), so that litter is theirs
//    to be offered again, and the entry is active again with its own fee date —
//    their ORIGINAL place — and their passes as they were.
//  - picked (their turn was still open): the pick is cleared and the turn gets a
//    fresh respond-by date to pick another pup; a litter of it with no pup left for
//    them closes (voided, never a pass), and if none is left the turn ends.
// `carry` ({ amount, date? }) keeps what they'd paid for their next pup, as a credit
// for funds received on their entry (Payment Schedule plan §3.2a, D20: dated when it
// was paid, the lost sale's deposit date, else today; `from_sale_id` the lost sale);
// their next sale keeps its normal price and deposit, and the credit pays toward
// them. None = she's refunding it: no credit. Then the turn moves on like any other moment, `restored`:
// automatic offers on for it and nobody holding a turn → the next turn is offered
// now (to them, when they're next); otherwise who's next is returned.
// Returns { kind, entry, offers, voided, next, waiting }.
export const restoreAfterLostSale = atomic(async function restoreAfterLostSale(saleId, { date, carry = null } = {}) {
  const found = await lostSaleFamilyFor(saleId);
  if (!found) throw new Error('This sale isn\'t a waitlist family\'s lost pup (it must be voided, or returned for a health problem).');
  const { kind, entry, offer, sale } = found;
  date ??= await kennelDay(entry.kennel_id);
  const pupName = (await dogRepo.getById(sale.dog_id))?.call_name || 'their pup';
  const why = `${pupName}'s sale was ${sale.status}${sale.end_reason ? ` (${descriptor(SALE_END_REASON, sale.end_reason).label.toLowerCase()})` : ''}`;
  const carried = carry && Number(carry.amount) > 0
    ? carriedCredit({ amount: carry.amount, date: carry.date || sale.deposit_date || date, fromSaleId: sale.id, pupName: pupName === 'their pup' ? '' : pupName }) : null;
  const entryNote = (what) => appendNote(entry.notes, `${what} on ${date}: ${why}.${carried ? ` ${money(carried.amount)} they'd paid is carried to their next pup.` : ''}`);
  const result = { kind, entry: null, offers: [], voided: [], next: null, waiting: [] };

  // What they'd had, kept on the offer for its history (the pick itself is cleared:
  // a voided or re-opened offer holds no pup).
  const lost = (o) => ({ restored_date: date, lost_dog_id: o.chosen_dog_id || sale.dog_id || null, lost_picked_date: o.picked_date || null,
    lost_accepted_date: o.outcome === 'accepted' ? (o.outcome_date || null) : null });
  if (kind === 'placed') {
    if (offer) {
      await waitlistOfferRepo.update(offer.id, {
        ...lost(offer), outcome: 'voided', outcome_date: date, counts_as_pass: false,
        notes: appendNote(offer.notes, `Voided on ${date}: ${why}. The family is back in line, so this litter can be offered to them again. Not a pass.`)
      });
    }
    result.entry = await waitlistEntryRepo.update(entry.id, {
      status: 'active', placed_sale_id: null, ...(carried ? withCarry(entry, carried) : {}),
      notes: entryNote('Back on the list in their original place')
    });
    return finishTurn(result, entry.kennel_id, date, 'restored');
  }

  const c = await kennelContext(offer.kennel_id);
  const program = c.programsById.get(entry.waitlist_program_id) || null;
  const due = respondBy(turnStart(c.kennel, date), c.config, program);
  for (const o of turnOffers(c.offers, turnIdOf(offer)).filter((x) => x.outcome === 'open')) {
    const litter = c.litters.find((l) => l.id === o.litter_id);
    // Never the lost pup itself, even if she hasn't recorded its death or hold yet.
    const eligible = litter && !litter.is_archived
      ? eligiblePupsFor(entry, litter, c.pups, c.sales, { today: date, config: c.config }).filter((d) => d.id !== sale.dog_id) : [];
    const cleared = o.id === offer.id ? { ...lost(o), chosen_dog_id: null, picked_date: null, sale_id: null } : {};
    if (eligible.length) {
      result.offers.push(await waitlistOfferRepo.update(o.id, {
        ...cleared, ...dueFields(due), eligible_dog_ids: eligible.map((d) => d.id),
        notes: appendNote(o.notes, `${o.id === offer.id ? `Pick cleared on ${date}: ${why}. ` : ''}Respond-by date restarted on ${date} so they can pick another pup.`)
      }));
    } else {
      result.voided.push(await waitlistOfferRepo.update(o.id, {
        ...cleared, outcome: 'voided', outcome_date: date, counts_as_pass: false,
        notes: appendNote(o.notes, `Voided on ${date}: ${why}, and no other pup here matches them. Not a pass.`)
      }));
    }
  }
  result.entry = await waitlistEntryRepo.update(entry.id, {
    ...(carried ? withCarry(entry, carried) : {}),
    notes: entryNote(result.offers.length ? 'Their turn was given back' : 'Their turn ended with no other pup for them')
  });
  return result.offers.length ? result : finishTurn(result, entry.kennel_id, date, 'restored');
});

// --- The status page (W2 step 5): family actions, requests, messages -------------
//
// A family's actions arrive as events (data/waitlistEvents.js plans each one); a
// request (a pause, a narrower listen-only change, a change to a matching answer)
// waits on the entry until she taps Approve or Decline here, and is then kept,
// marked with her decision, so their page can show it (waitlistProjection).
// `messages` on the entry is the family's activity and their messages to her,
// newest last: { id, at, from: 'family', kind: 'message' | 'action', body, read }.
// Unread ones are a Today nudge.

export const MESSAGES_KEPT = 500;
export const MESSAGE_MAX = 10000;

// Add lines to a family's activity (by id, so the same line is never added twice). Her
// own actions are kept as read (waitlistRules.activityBy).
// → the entry, or null when there was nothing new.
export const addFamilyActivity = atomic(async function addFamilyActivity(entryId, items) {
  const entry = await load(entryId);
  const have = new Set((entry.messages || []).map((m) => m.id));
  const fresh = items.filter((m) => m && m.id && !have.has(m.id)).map((m) => ({
    id: String(m.id), at: m.at || nowISO(), from: m.from === 'server' ? 'server' : 'family', kind: m.kind === 'message' ? 'message' : 'action',
    body: String(m.body ?? '').slice(0, MESSAGE_MAX), read: activityBy(m) === 'you'
  }));
  if (!fresh.length) return null;
  const messages = [...(entry.messages || []), ...fresh]
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .slice(-MESSAGES_KEPT);
  return waitlistEntryRepo.update(entryId, { messages });
});

export const markMessagesRead = atomic(async function markMessagesRead(entryId) {
  const entry = await load(entryId);
  if (!(entry.messages || []).some((m) => !m.read)) return entry;
  return waitlistEntryRepo.update(entryId, { messages: entry.messages.map((m) => ({ ...m, read: true })) });
});

const decided = (req, decision, date) => ({ ...req, decided: decision, decided_date: date });
const pending = (req) => Boolean(req && req.requested_date && !req.decided);
export const hasPendingRequest = (entry, field) => pending(entry && entry[field]);

function loadPending(entry, field, what) {
  if (!pending(entry[field])) throw new Error(`There's no ${what} request waiting for this family.`);
  return entry[field];
}

// Carry out one plan from waitlistEvents.planFamilyEvent. A pick or pass that
// her records refuse after all (the pup was sold a moment ago…) becomes an
// activity line instead, never an error that stops the other events.
// → { done: op, result?, activity: entry | null }
export const applyFamilyPlan = atomic(async function applyFamilyPlan(entryId, plan) {
  const { date } = plan;
  let result = null;
  let activity = plan.activity;
  try {
    switch (plan.op) {
      case 'pick': result = await recordPick(plan.offerId, { chosenDogId: plan.dogId, date }); break;
      case 'pass': result = await recordOutcome(plan.offerId, 'passed', { date, passReason: plan.reason || null, moveOn: plan.moveOn !== false }); break;
      case 'server_close': result = await recordOutcome(plan.offerId, 'no_response', { date, moveOn: plan.moveOn !== false }); break;
      case 'server_offer': result = await applyServerOffer(entryId, plan.turn); break;
      case 'prepass': await addPrepass(entryId, plan.prepass); break;
      case 'unprepass': await removePrepass(entryId, plan.target); break;
      case 'withdraw': result = await withdraw(entryId, { date, moveOn: plan.moveOn !== false }); break;
      case 'pause_request': await waitlistEntryRepo.update(entryId, { pause_request: plan.request }); break;
      case 'ready': await recordReadyAnswer(entryId, { answer: plan.answer, until: plan.until, reason: plan.reason, date, by: 'family', free: plan.free === true }); break;
      case 'listen_request': await waitlistEntryRepo.update(entryId, { listen_change_request: plan.request }); break;
      case 'pref_request': await waitlistEntryRepo.update(entryId, { pref_change_request: plan.request }); break;
      // Free changes (Free Changes plan §4): her settings let these apply without her OK.
      case 'pause_apply': await applyFreePause(entryId, { until: plan.until, note: plan.note }); break;
      case 'unpause_request': await waitlistEntryRepo.update(entryId, { unpause_request: plan.request }); break;
      case 'unpause_apply': await endPauseEarly(entryId, { date }); break;
      case 'listen_apply': await waitlistEntryRepo.update(entryId, plan.changes); break;
      case 'pref_apply': await applyFreePrefChange(entryId, { changes: plan.changes, request: plan.request, date }); break;
      case 'companion_request': await waitlistEntryRepo.update(entryId, { companion_request: plan.request }); break;
      case 'extra_request': await addExtraRequest(entryId, plan.request); break;
      case 'pickup_request': await addPickupRequest(entryId, plan.request); break;
      // Unmeasured (the map service was down): left for her device to measure (K8-5).
      case 'home_location': await setHomeLocation(entryId, { place: plan.place, miles: plan.miles, date: Number.isFinite(plan.miles) ? date : null }); break;
      case 'back_out_request': await waitlistEntryRepo.update(entryId, { back_out_request: plan.request }); break;
      case 'name_request': await waitlistEntryRepo.update(entryId, { name_request: plan.request }); break;
      case 'note': case 'skip': break;
      default: throw new Error(`Unknown plan "${plan.op}".`);
    }
  } catch (err) {
    if (!activity) throw err;
    activity = { ...activity, body: `${activity.body.replace(/\. Their pick is held.*$/, '.')} It couldn't be recorded: ${err.message}` };
    result = null;
  }
  return { done: plan.op, result, activity: activity ? await addFamilyActivity(entryId, [activity]) : null };
});

// A pause they asked for (Spec §6.3, Q7): approving sets paused_until to their
// date (their note, if any, becomes the pause reason); declining changes nothing.
export const approvePauseRequest = atomic(async function approvePauseRequest(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPending(entry, 'pause_request', 'pause');
  return waitlistEntryRepo.update(entryId, {
    paused_until: req.until, pause_reason: req.note || entry.pause_reason || '', pause_request: decided(req, 'approved', date)
  });
});

export const declinePauseRequest = atomic(async function declinePauseRequest(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { pause_request: decided(loadPending(entry, 'pause_request', 'pause'), 'declined', date) });
});

// Free changes (Free Changes plan §4, §5): what a family changed on their status
// page that her settings let apply without her OK.
async function applyFreePause(entryId, { until, note = '' }) {
  const entry = await load(entryId);
  requireStatus(entry, ['active'], 'pause');
  return waitlistEntryRepo.update(entryId, { paused_until: until, pause_reason: note || entry.pause_reason || '' });
}

// Their own pause ends: paused until yesterday, so today they're back in line.
async function endPauseEarly(entryId, { date }) {
  const entry = await load(entryId);
  requireStatus(entry, ['active'], 'end the pause of');
  if (!entry.paused_until || entry.paused_until < date) return entry;
  return waitlistEntryRepo.update(entryId, { paused_until: addDaysToYMD(date, -1) });
}

// Their answers that apply now, logged as theirs (`by: 'family'`); the rest, if
// any, become their one waiting request (it replaces an older one, as a new
// request from their page always does).
async function applyFreePrefChange(entryId, { changes, request = null, date }) {
  const entry = await load(entryId);
  const lines = prefChangeLines(entry, changes, { date, by: 'family' });
  return waitlistEntryRepo.update(entryId, {
    ...changes,
    pref_change_log: [...(entry.pref_change_log || []), ...lines],
    ...(request ? { pref_change_request: request } : {})
  });
}

// Ending a pause early, asked for (Free Changes plan §5): approving ends it today.
export const approveUnpauseRequest = atomic(async function approveUnpauseRequest(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPending(entry, 'unpause_request', 'end-pause');
  const still = entry.paused_until && entry.paused_until >= date;
  return waitlistEntryRepo.update(entryId, { ...(still ? { paused_until: addDaysToYMD(date, -1) } : {}), unpause_request: decided(req, 'approved', date) });
});

export const declineUnpauseRequest = atomic(async function declineUnpauseRequest(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { unpause_request: decided(loadPending(entry, 'unpause_request', 'end-pause'), 'declined', date) });
});

// A change to their matching answers (Spec §15.9). Approving applies it and logs
// it `by: 'request'`; declining logs what they asked for with `declined: true`.
// Neither closes an open offer.
export const approvePrefChange = atomic(async function approvePrefChange(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPending(entry, 'pref_change_request', 'answer-change');
  const lines = prefChangeLines(entry, req.changes || {}, { date, by: 'request' });
  return waitlistEntryRepo.update(entryId, {
    ...(req.changes || {}),
    pref_change_log: [...(entry.pref_change_log || []), ...lines],
    pref_change_request: decided(req, 'approved', date)
  });
});

export const declinePrefChange = atomic(async function declinePrefChange(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPending(entry, 'pref_change_request', 'answer-change');
  const lines = prefChangeLines(entry, req.changes || {}, { date, by: 'request' }).map((l) => ({ ...l, declined: true }));
  return waitlistEntryRepo.update(entryId, {
    pref_change_log: [...(entry.pref_change_log || []), ...lines],
    pref_change_request: decided(req, 'declined', date)
  });
});

// A listen-only change they asked for, wider or narrower (Spec §15.7 item 6).
// Back to All keeps their earlier picks on the entry.
export const approveListenChange = atomic(async function approveListenChange(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPending(entry, 'listen_change_request', 'listen-only');
  return waitlistEntryRepo.update(entryId, {
    listen_mode: req.listen_mode || 'all',
    ...((req.listen_mode || 'all') !== 'all' ? { listen_sire_ids: [...(req.listen_sire_ids || [])], listen_dam_ids: [...(req.listen_dam_ids || [])] } : {}),
    listen_change_request: decided(req, 'approved', date)
  });
});

export const declineListenChange = atomic(async function declineListenChange(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { listen_change_request: decided(loadPending(entry, 'listen_change_request', 'listen-only'), 'declined', date) });
});

// A new name for their pup (End-State guide §29). Her name box starts with what they
// asked for, and with her setting "Keep the original name in parentheses" on, the
// pup's name now after it: "Luna (Opal)".
export function nameRequestValue(request, currentName, config) {
  const asked = String(request?.name ?? '').trim();
  const from = String(currentName ?? request?.from_name ?? '').trim();
  if (!asked) return from;
  return config?.name_keep_original && from && from.toLowerCase() !== asked.toLowerCase() ? `${asked} (${from})` : asked;
}

// Approving renames the pup to `name` (what she typed, else what they asked for) and
// keeps that on the request as `approved_name`; declining changes nothing.
export const approveNameRequest = atomic(async function approveNameRequest(entryId, { name, date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPending(entry, 'name_request', 'new-name');
  const dog = req.dog_id ? await dogRepo.getById(req.dog_id) : null;
  if (!dog) throw new Error('Their pup is no longer in your records, so there\'s nothing to rename. Decline the request instead.');
  const finalName = String(name ?? req.name ?? '').replace(/\s+/g, ' ').trim();
  if (!finalName) throw new Error('Type the pup\'s new name.');
  if (finalName !== dog.call_name) await dogRepo.update(dog.id, { call_name: finalName });
  return waitlistEntryRepo.update(entryId, { name_request: { ...decided(req, 'approved', date), approved_name: finalName, from_name: dog.call_name || req.from_name || '' } });
});

export const declineNameRequest = atomic(async function declineNameRequest(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { name_request: decided(loadPending(entry, 'name_request', 'new-name'), 'declined', date) });
});

// Their Companion link request (Spec §8.3). She sends the link herself from the
// Companion page (her device builds it; it never goes through the server), then
// marks the request sent, or declines it. Either way their page shows it.
export const markCompanionLinkSent = atomic(async function markCompanionLinkSent(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { companion_request: decided(loadPending(entry, 'companion_request', 'Companion link'), 'sent', date) });
});

export const declineCompanionRequest = atomic(async function declineCompanionRequest(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { companion_request: decided(loadPending(entry, 'companion_request', 'Companion link'), 'declined', date) });
});

// --- Extras they ask for or cancel (Family Requests plan §3) ------------------------
// A request waits on the entry (familyExtras.js) until she approves or declines it.

export const addExtraRequest = atomic(async function addExtraRequest(entryId, request) {
  const entry = await load(entryId);
  const next = withExtraRequest(entry, request);
  return next ? waitlistEntryRepo.update(entryId, { extra_requests: next }) : entry;
});

function loadExtraRequest(entry, requestId) {
  const req = (entry.extra_requests || []).find((r) => r.id === requestId);
  if (!req || req.decided) throw new Error('That extras request isn\'t waiting any more.');
  return req;
}

const decideExtra = (entry, requestId, decision, date) =>
  (entry.extra_requests || []).map((r) => (r.id === requestId ? { ...r, decided: decision, decided_date: date } : r));

// This record's own pup's sale (familyExtras.familySale), with the family's other
// records and the kennel's offers, so a second run never acts on the first's pup.
async function ownSale(entry, sales) {
  const [entries, offers] = await Promise.all([waitlistEntryRepo.getByKennel(entry.kennel_id), waitlistOfferRepo.getByKennel(entry.kennel_id)]);
  return familySale(entry, sales, offers, entries);
}

// Add charges (owner, 2026-11-15): from the family's page, with or without a request,
// an extra, the transport fee or boarding goes on their open sale, as the Sale page puts
// it there. `add`: { kind: 'extra', listId } (from her price list: its price, group and
// payment plan as dated steps, its stay days) | { kind: 'extra', label, amount } (typed)
// | { kind: 'transport', fee } (replaces the sale's; 0 takes it off) | { kind:
// 'boarding', rate, per, count } (replaces the sale's; hers now, not a pickup date's).
// No email: their status page shows it. → { before, sale, charge } (charge: an extra added).
export const addSaleCharge = atomic(async function addSaleCharge(entryId, add, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const sales = entry.contact_id ? await saleRepo.getByBuyer(entry.contact_id) : [];
  const before = await ownSale(entry, sales);
  if (!before) throw new Error('They have no open sale to add a charge to.');
  const money = (v) => Math.round(Number(v) * 100) / 100;
  let charge = null;
  let changes;
  if (add?.kind === 'extra') {
    if (add.listId) {
      const kennel = await kennelRepo.getById(before.kennel_id);
      const item = kennelChargeList(kennel).find((x) => x.id === add.listId);
      if (!item) throw new Error('That extra is no longer on your price list.');
      if (saleExtraCharges(before).some((c) => c.list_id === item.id)) throw new Error(`${item.label} is already on their sale.`);
      const dog = before.dog_id ? await dogRepo.getById(before.dog_id) : null;
      const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
      charge = chargeFromPriceList(item, { groups: kennelChargeGroups(kennel), approvalDate: date, birthDate: pupBirthDate(dog, litter), openDays: businessDays(waitlistConfig(kennel)) });
    } else {
      const label = String(add.label || '').trim();
      if (!label) throw new Error('Give the extra a name.');
      if (!(Number(add.amount) > 0)) throw new Error(`Give "${label}" an amount above $0.`);
      charge = { id: crypto.randomUUID(), label, amount: money(add.amount) };
    }
    changes = { extra_charges: [...(before.extra_charges || []), charge] };
  } else if (add?.kind === 'transport') {
    if (add.fee === '' || add.fee == null || !(Number(add.fee) >= 0)) throw new Error('Enter the transport fee ($0 takes it off).');
    changes = { transport_fee: Number(add.fee) > 0 ? money(add.fee) : null };
  } else if (add?.kind === 'boarding') {
    const count = Math.round(Number(add.count));
    if (!(Number(add.rate) > 0)) throw new Error('Enter the boarding rate.');
    if (!BOARDING_FREQUENCY_OPTIONS.includes(add.per)) throw new Error('Pick a day, week or month.');
    if (!(count > 0)) throw new Error('Enter how many.');
    changes = { deferred_boarding_amount: money(add.rate), deferred_boarding_frequency: add.per, deferred_boarding_duration_days: String(count), boarding_from_pickup: false };
  } else {
    throw new Error('Pick an extra, transport or boarding.');
  }
  const sale = await saleRepo.update(before.id, changes);
  return { before, sale, charge };
});

// Approve: an extra asked for goes on their open sale, its name and price copied
// from her price list and its payment plan copied as dated steps; a cancellation
// takes it off (not when part of it is paid: she edits the sale for a refund).
// → { entry, sale, charge, kind, boardingDays } (charge: the row added or removed).
export const approveExtraRequest = atomic(async function approveExtraRequest(entryId, requestId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadExtraRequest(entry, requestId);
  const sales = entry.contact_id ? await saleRepo.getByBuyer(entry.contact_id) : [];
  const sale = await ownSale(entry, sales);
  if (!sale) throw new Error(`${req.name || 'This extra'}: they have no open sale to put it on.`);
  const charges = saleExtraCharges(sale);
  let charge = null;
  let boardingDays = 0;
  if (req.kind === 'cancel') {
    charge = charges.find((c) => c.id === req.charge_id) || null;
    if (charge && (charge.payments || []).some((st) => st.paid_date)) {
      throw new Error(`Part of ${charge.label} is already paid. Edit the sale if you're taking it off and refunding them.`);
    }
    if (charge) await saleRepo.update(sale.id, { extra_charges: (sale.extra_charges || []).filter((c) => c.id !== charge.id) });
  } else {
    const kennel = await kennelRepo.getById(sale.kennel_id);
    const item = kennelChargeList(kennel).find((x) => x.id === req.list_id);
    if (!item) throw new Error(`${req.name || 'That extra'} is no longer on your price list, so there's no price to copy. Add it to the sale by hand, or decline.`);
    charge = charges.find((c) => c.list_id === item.id) || null;
    if (!charge) {
      const dog = sale.dog_id ? await dogRepo.getById(sale.dog_id) : null;
      const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
      charge = chargeFromPriceList(item, { groups: kennelChargeGroups(kennel), approvalDate: date, birthDate: pupBirthDate(dog, litter), openDays: businessDays(waitlistConfig(kennel)) });
      await saleRepo.update(sale.id, { extra_charges: [...(sale.extra_charges || []), charge] });
      boardingDays = item.boarding_days || 0;
    }
  }
  const updated = await waitlistEntryRepo.update(entryId, { extra_requests: decideExtra(entry, requestId, 'approved', date) });
  return { entry: updated, sale: await saleRepo.getById(sale.id), charge, kind: req.kind, boardingDays };
});

export const declineExtraRequest = atomic(async function declineExtraRequest(entryId, requestId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  loadExtraRequest(entry, requestId);
  return waitlistEntryRepo.update(entryId, { extra_requests: decideExtra(entry, requestId, 'declined', date) });
});

// --- Pickup (Family Requests plan §4) ---------------------------------------------

export const addPickupRequest = atomic(async function addPickupRequest(entryId, request) {
  const entry = await load(entryId);
  const next = withPickupRequest(entry, request);
  return next ? waitlistEntryRepo.update(entryId, { pickup_requests: next }) : entry;
});

// Where they live, measured once (her device from their application, or the server
// from their answer on the status page). `miles` null = not measured; `date` null =
// not tried yet, so her device's next sync measures it (measureHomes).
export const setHomeLocation = atomic(async function setHomeLocation(entryId, { place, miles = null, date = todayYMD() }) {
  return waitlistEntryRepo.update(entryId, { home_place: place || null, home_miles: Number.isFinite(miles) ? miles : null, home_measured_date: date });
});

// Her choice for this family: true (they may suggest a place), false (listed places
// only), or null (follow her distance rule).
export const setOwnPlaceOverride = atomic(async function setOwnPlaceOverride(entryId, value) {
  return waitlistEntryRepo.update(entryId, { own_place_override: typeof value === 'boolean' ? value : null });
});

function loadPickupRequest(entry, requestId) {
  const req = (entry.pickup_requests || []).find((r) => r.id === requestId);
  if (!req || req.decided) throw new Error('That pickup request isn\'t waiting any more.');
  return req;
}

// Standard boarding from a pickup date (Family Requests plan §4): the stay it logged
// (`details.pickup_boarding`) and the charge it set (`Sale.boarding_from_pickup`) come
// off when the family moves to another date or cancels. A charge she typed herself
// is never touched.
async function clearPickupBoarding(sale) {
  for (const e of await eventRepo.getForSubject('dog', sale.dog_id)) {
    if (e.event_type === 'boarding' && e.details?.pickup_boarding && e.details?.sale_id === sale.id) await eventRepo.archive(e.id);
  }
  if (sale.boarding_from_pickup) {
    await saleRepo.update(sale.id, { deferred_boarding_amount: null, deferred_boarding_frequency: null, deferred_boarding_duration_days: null, boarding_from_pickup: false });
  }
}

// Her standard boarding for a pickup on a boarding date: the sale's deferred
// boarding (her rate, per Day, that many days) marked as set from the pickup, and
// the stay logged. `b` is pickupSlots.standardBoarding's result.
export const applyPickupBoarding = atomic(async function applyPickupBoarding(saleId, b, rate) {
  const sale = await saleRepo.getById(saleId);
  await saleRepo.update(sale.id, { deferred_boarding_amount: rate, deferred_boarding_frequency: 'Day', deferred_boarding_duration_days: b.days, boarding_from_pickup: true });
  await eventRepo.create({
    subject_type: 'dog', subject_id: sale.dog_id, event_type: 'boarding', event_date: b.start, event_end_date: b.end, title: BOARDING_TITLE,
    details: { stay_at: 'with_us', boarding_reason: 'Deferred pickup', sale_id: sale.id, pickup_boarding: 'yes' }
  });
});

// Take the transport fee off a sale (she said so, after the family moved off their
// own address).
export const clearTransportFee = atomic(async function clearTransportFee(saleId) {
  return saleRepo.update(saleId, { transport_fee: null });
});

// Put a transport fee on a sale (her choice after a pickup: a place's fee instead of
// the one on the sale). 0 or blank takes it off.
export const setTransportFee = atomic(async function setTransportFee(saleId, fee) {
  return saleRepo.update(saleId, { transport_fee: Number(fee) > 0 ? Math.round(Number(fee) * 100) / 100 : null });
});

// A pickup at one of her places brings its transport fee (pickupSlots.placeFee: a set
// fee, else her fee per mile on its miles), put on the sale when nothing of hers is
// there: no fee, or the fee an earlier place brought (`before`). A fee of her own is
// kept and offered. → { set, text } | { offer: { fee, text, current } } | null (no figure)
async function applyPlaceFee(saleId, place, config, before = null) {
  const pf = placeFee(place, config);
  if (!pf) return null;
  const want = pf.fee > 0 ? pf.fee : null;
  const sale = await saleRepo.getById(saleId);
  const current = Number(sale.transport_fee) > 0 ? Number(sale.transport_fee) : null;
  if (current === want) return { set: want, text: pf.text };
  if (current == null || (before != null && current === before)) {
    await saleRepo.update(saleId, { transport_fee: want });
    return { set: want, text: pf.text };
  }
  return { offer: { fee: pf.fee, text: pf.text, current } };
}

// The fee the place of a pickup event at one of her times brings, or null.
function slotPlaceFee(event, litter, places, config) {
  const slot = event?.details?.pickup_slot_id ? (litter?.pickup_slots || []).find((x) => x.id === event.details.pickup_slot_id) : null;
  const f = slot ? placeFee(places.find((l) => l.id === slot.location_id), config) : null;
  return f && f.fee > 0 ? f.fee : null;
}

// A deferred boarding charge she put on the sale herself (not one a pickup set).
const ownBoarding = (sale) => Number(sale.deferred_boarding_amount) > 0 && !sale.boarding_from_pickup;

const decidePickup = (entry, requestId, decision, date) =>
  (entry.pickup_requests || []).map((r) => (r.id === requestId ? { ...r, decided: decision, decided_date: date } : r));

// One of her pickup times becomes the pup's pickup (a family's request approved, or
// her booking for them): checks the time is still on the litter and has room among the
// bookings already confirmed (`upcoming`, this family's own, aside: K8-14), replaces
// their pickups still to come, applies the date's standard boarding (her own boarding
// charge kept → boardingKept), logs the pickup event with `details.pickup_slot_id`
// and brings the place's transport fee (applyPlaceFee → fee).
// → { event, boarding, boardingKept, fee }
async function bookSlot(sale, slotId, upcoming, goneText, fullText) {
  const kennel = await kennelRepo.getById(sale.kennel_id);
  const dog = await dogRepo.getById(sale.dog_id);
  const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
  const slot = (litter?.pickup_slots || []).find((s) => s.id === slotId);
  if (!slot) throw new Error(goneText);
  const mine = new Set(upcoming.map((e) => e.id));
  const taken = (await eventRepo.getByType('placement')).filter((e) => !e.is_archived
    && e.details?.pickup_slot_id === slot.id && !mine.has(e.id)).length;
  const places = Math.max(1, Number(slot.capacity) || 1);
  if (taken >= places) throw new Error(fullText(taken, places));
  const herPlaces = pickupLocations(kennel);
  const config = waitlistConfig(kennel);
  const place = herPlaces.find((l) => l.id === slot.location_id);
  const before = upcoming.map((e) => slotPlaceFee(e, litter, herPlaces, config)).find((f) => f != null) ?? null;
  for (const e of upcoming) await eventRepo.archive(e.id);
  await clearPickupBoarding(sale);
  let boarding = null;
  let boardingKept = null;
  // A date where her standard boarding applies: the charge on the sale, the stay logged.
  if (ruleFor(litter, slot.date)?.boarding) {
    const rate = Number(waitlistConfig(kennel).boarding_rate);
    const from = pickupFrom(sale, litter, await eventRepo.getForSubject('dog', sale.dog_id));
    const b = standardBoarding(from, slot.date, rate);
    if (b && ownBoarding(await saleRepo.getById(sale.id))) boardingKept = { ...b, rate };
    else if (b) {
      await applyPickupBoarding(sale.id, b, rate);
      boarding = b;
    }
  }
  const event = await eventRepo.create({
    subject_type: 'dog', subject_id: sale.dog_id, event_type: 'placement', event_date: slot.date, title: PICKUP_TITLE,
    ...(sale.buyer_contact_id ? { related_contact_id: sale.buyer_contact_id } : {}),
    details: { dropoff_method: 'Local pickup', placement_time: timeRange(slot), ...(place ? { location: `${place.label}, ${place.address}` } : {}), pickup_slot_id: slot.id }
  });
  const fee = await applyPlaceFee(sale.id, place, config, before);
  return { event, boarding, boardingKept, fee };
}

// The family's open sale, its pup and their pickups still to come (on or after `date`).
async function pickupContext(entry, date) {
  const sales = entry.contact_id ? await saleRepo.getByBuyer(entry.contact_id) : [];
  const sale = await ownSale(entry, sales);
  if (!sale?.dog_id) throw new Error('They have no open sale with a pup, so there\'s no pickup to plan.');
  const upcoming = (await eventRepo.getForSubject('dog', sale.dog_id)).filter((e) => pickupFor(sale)(e) && e.event_date >= date);
  return { sale, upcoming };
}

// What she needs to set a family's pickup herself (the family's page): every time on
// their pup's litter from today on, at any of her places (not only those shown to
// families), with how many places are left (confirmed bookings and requests still
// waiting, as on the status page) and `clash` when it's too close to another of her
// pickups for the drive (pickupSlots.driveClash); the time they hold now; their
// pickup set some other way (`custom`); her places with their miles and fee; her
// other pickups (`busy`, for checking a time she types) and drive minutes per mile;
// the transport fee on their sale. → { slots: [{ id, date, start_time, end_time,
// left, location, clash }], current: slot id | null, custom: event | null, from,
// places, busy, perMile, saleFee }
export async function pickupTimeChoices(entryId, { today } = {}) {
  const entry = await load(entryId);
  today ??= await kennelDay(entry.kennel_id);
  const { sale, upcoming } = await pickupContext(entry, today);
  return choicesFor(sale, entry, upcoming, today);
}

// The same for any open sale of hers (the litter's pickup calendar), its waitlist
// record when it has one.
export async function pickupChoicesForSale(saleId, { today } = {}) {
  const sale = await saleRepo.getById(saleId);
  if (!saleRepo.isOpenSale(sale) || !sale.dog_id) throw new Error('That sale isn\'t open, so there\'s no pickup to plan.');
  today ??= await kennelDay(sale.kennel_id);
  const entry = await entryOfSale(sale);
  const upcoming = (await eventRepo.getForSubject('dog', sale.dog_id)).filter((e) => pickupFor(sale)(e) && e.event_date >= today);
  return choicesFor(sale, entry, upcoming, today);
}

// A sale's waitlist record, or null (a buyer from outside the waitlist).
async function entryOfSale(sale) {
  const [entries, offers] = await Promise.all([waitlistEntryRepo.getByKennel(sale.kennel_id), waitlistOfferRepo.getByKennel(sale.kennel_id)]);
  const sales = await saleRepo.getAll();
  return entries.find((e) => !e.is_archived && familySale(e, sales, offers, entries)?.id === sale.id) || null;
}

async function choicesFor(sale, entry, upcoming, today) {
  const kennelId = sale.kennel_id;
  const [kennel, dog] = await Promise.all([kennelRepo.getById(kennelId), dogRepo.getById(sale.dog_id)]);
  const config = waitlistConfig(kennel);
  const locations = pickupLocations(kennel);
  const places = locations.map((l) => ({ ...l, miles_known: placeMiles(l), fee: placeFee(l, config) }));
  const litters = (await litterRepo.getAll()).filter((l) => l.kennel_id === kennelId);
  const litter = dog?.litter_id ? litters.find((l) => l.id === dog.litter_id) || await litterRepo.getById(dog.litter_id) : null;
  const [events, entries, allSales, offers] = await Promise.all([eventRepo.getByType('placement'), waitlistEntryRepo.getByKennel(kennelId), saleRepo.getAll(), waitlistOfferRepo.getByKennel(kennelId)]);
  const live = (en) => Boolean(familySale(en, allSales, offers, entries));
  const busy = busyWindows({ events, entries, litters, locations, today, live }).filter((b) => b.dog_id !== sale.dog_id && (!entry || b.entry_id !== entry.id));
  const perMile = drivePerMile(config);
  const current = upcoming.find((e) => e.details?.pickup_slot_id)?.details.pickup_slot_id || null;
  const custom = current ? null : upcoming.sort((a, b) => a.event_date.localeCompare(b.event_date))[0] || null;
  const from = pickupFrom(sale, litter, await eventRepo.getForSubject('dog', sale.dog_id));
  const saleFee = Number(sale.transport_fee) > 0 ? Number(sale.transport_fee) : null;
  const waiting = entry ? pendingPickupRequests(entry).length : 0;
  if (!litter) return { slots: [], current: null, custom, from: null, places, busy, perMile, saleFee, openTimes: [], config, waiting };
  const litterPups = new Set((await dogRepo.getAll()).filter((d) => d.litter_id === litter.id).map((d) => d.id));
  const bookings = slotBookings(events.filter((e) => litterPups.has(e.subject_id)), entries, { live });
  const slots = familySlots({ slots: litter.pickup_slots, locations, bookings, today: addDaysToYMD(today, -1), mine: current, allPlaces: true, busy, perMile, markClash: true });
  const named = await namedBusy(busy, entries);
  const open = openTimes({ litters, locations, bookings: slotBookings(events, entries, { live }), today });
  return { slots, current, custom, from, places, busy: named, perMile, saleFee, openTimes: open, config, waiting };
}

// Her other pickups, each with whose it is (the pup's name, or the family waiting).
async function namedBusy(busy, entries) {
  const names = new Map((await dogRepo.getAll()).map((d) => [d.id, d.call_name]));
  const contactsById = new Map((await contactRepo.getAll()).map((c) => [c.id, c.name]));
  return busy.map((b) => ({ ...b, who: b.dog_id ? names.get(b.dog_id) || '' : contactsById.get(entries.find((en) => en.id === b.entry_id)?.contact_id) || 'a family (waiting)' }));
}

// Book one of her pickup times for a family herself (when they told her instead of
// choosing on their status page): as approving their request for it, and any pickup
// request of theirs still waiting is closed (`closed_by: 'breeder_booked'`), since
// this booking answers it. `fee` (when given): the transport fee she set with it,
// put on the sale in place of the place's. → { entry, sale, event, boarding,
// boardingKept, transportFeeLeft, fee }
export const bookPickupTime = atomic(async function bookPickupTime(entryId, slotId, { date, fee } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const { sale } = await pickupContext(entry, date);
  return withTypedFee(await bookSale(sale, slotId, date, entry), sale.id, fee);
});

// Her own pickup or drop-off for a family, not at one of her times (the family's
// page, Set their pickup): the day, start and end time, one of her places
// (`location_id`) or an `address`, how (Local pickup, Ground transport…), the miles
// one way (an address; her places have their own) and the transport fee (blank leaves
// the sale's as it is, 0 takes it off). Any pickup still to come is replaced (with
// its pickup-set boarding), and a pickup request still waiting is closed.
// → { entry, sale, event }
export const setOwnPickup = atomic(async function setOwnPickup(entryId, details = {}, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const { sale, upcoming } = await pickupContext(entry, date);
  return ownPickup(sale, entry, upcoming, details, date);
});

// The same for any open sale of hers (the litter's pickup calendar), closing its
// waitlist record's waiting requests when it has one.
export const setOwnPickupForSale = atomic(async function setOwnPickupForSale(saleId, details = {}, { date } = {}) {
  const sale = await saleRepo.getById(saleId);
  if (!saleRepo.isOpenSale(sale) || !sale.dog_id) throw new Error('That sale isn\'t open, so there\'s no pickup to plan.');
  date ??= await kennelDay(sale.kennel_id);
  const upcoming = (await eventRepo.getForSubject('dog', sale.dog_id)).filter((e) => pickupFor(sale)(e) && e.event_date >= date);
  return ownPickup(sale, await entryOfSale(sale), upcoming, details, date);
});

async function ownPickup(sale, entry, upcoming, { day, start_time = '', end_time = '', location_id = null, address = '', method = 'Local pickup', miles = null, fee = '' } = {}, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) throw new Error('Choose the day.');
  const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (start_time && !hm.test(start_time)) throw new Error('Set the time.');
  if (end_time && (!start_time || !hm.test(end_time) || end_time <= start_time)) throw new Error('The end time has to be after the start time.');
  const kennel = await kennelRepo.getById(sale.kennel_id);
  const place = location_id ? pickupLocations(kennel).find((l) => l.id === location_id) : null;
  if (location_id && !place) throw new Error('That pickup place isn\'t on your list any more.');
  const where = place ? `${place.label}, ${place.address}` : String(address || '').trim();
  if (!where) throw new Error('Choose one of your places or type the address.');
  const m = place ? placeMiles(place) : (miles === '' || miles == null || !(Number(miles) >= 0) ? null : Math.round(Number(miles) * 10) / 10);
  for (const e of upcoming) await eventRepo.archive(e.id);
  await clearPickupBoarding(sale);
  const event = await eventRepo.create({
    subject_type: 'dog', subject_id: sale.dog_id, event_type: 'placement', event_date: day, title: method === 'Local pickup' ? PICKUP_TITLE : DROPOFF_TITLE,
    ...(sale.buyer_contact_id ? { related_contact_id: sale.buyer_contact_id } : {}),
    details: {
      dropoff_method: method, ...(start_time ? { placement_time: timeRange({ start_time, end_time: end_time || start_time }), start_time } : {}),
      ...(end_time ? { end_time } : {}), location: where, ...(place ? { location_id: place.id } : {}), ...(m != null ? { miles: m } : {})
    }
  });
  if (fee !== null && fee !== undefined && String(fee).trim() !== '') await setTransportFee(sale.id, fee);
  const updated = await closeWaitingPickups(entry, date);
  return { entry: updated, sale: await saleRepo.getById(sale.id), event };
}

// Remove her open times (Set their pickup: ones she can't drive to around a pickup).
// A time someone has booked or asked for since is kept. → how many were removed
export const removeOpenPickupTimes = atomic(async function removeOpenPickupTimes(slotIds) {
  const ids = new Set(slotIds || []);
  if (!ids.size) return 0;
  const held = new Set((await eventRepo.getByType('placement')).filter((e) => !e.is_archived && e.details?.pickup_slot_id).map((e) => e.details.pickup_slot_id));
  for (const en of await waitlistEntryRepo.getAll()) for (const r of en.pickup_requests || []) if (r && !r.decided && r.kind === 'slot') held.add(r.slot_id);
  let removed = 0;
  for (const litter of await litterRepo.getAll()) {
    const slots = cleanSlots(litter.pickup_slots);
    const keep = slots.filter((s) => !ids.has(s.id) || held.has(s.id));
    if (keep.length === slots.length) continue;
    removed += slots.length - keep.length;
    await litterRepo.update(litter.id, { pickup_slots: keep });
  }
  return removed;
});

// Add new pickup times to a litter (pickupSlots.makeSlots made them; the Litter page's
// Pickup times and Kels's Set up pickup). → the litter
export const addPickupTimes = atomic(async function addPickupTimes(litterId, made) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter isn\'t here any more.');
  return litterRepo.update(litter.id, { pickup_slots: cleanSlots([...(litter.pickup_slots || []), ...(made || [])]) });
});

// One date's rule on a litter (a package it needs, standard boarding, or null for none).
export const setPickupDateRule = atomic(async function setPickupDateRule(litterId, date, rule) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter isn\'t here any more.');
  return litterRepo.update(litter.id, { pickup_date_rules: withDateRule(litter, date, rule) });
});

// Copy a litter's times from `today` on to another litter, as new open times; each
// date's rule goes with its times unless that date already has one there.
// → { count, copied, kept }
export const copyPickupTimes = atomic(async function copyPickupTimes(fromId, toId, { today } = {}) {
  const [from, to] = await Promise.all([litterRepo.getById(fromId), litterRepo.getById(toId)]);
  if (!from || !to) throw new Error('That litter isn\'t here any more.');
  today ??= await kennelDay(from.kennel_id);
  const fresh = cleanSlots(from.pickup_slots).filter((s) => s.date >= today).map((s) => ({ ...s, id: crypto.randomUUID() }));
  const { rules, copied, kept } = copyDateRules(from, to, fresh.map((s) => s.date));
  await litterRepo.update(to.id, { pickup_slots: cleanSlots([...(to.pickup_slots || []), ...fresh]), pickup_date_rules: rules });
  return { count: fresh.length, copied, kept };
});

// What one of her places is in use for from today on (pickupSlots.placeUse), across
// the kennel's litters. → { open: [slot id], held: n }
export async function pickupPlaceUse(kennelId, placeId, { today } = {}) {
  today ??= await kennelDay(kennelId);
  const litters = (await litterRepo.getAll()).filter((l) => l.kennel_id === kennelId);
  const [events, entries, sales, offers] = await Promise.all([eventRepo.getByType('placement'), waitlistEntryRepo.getByKennel(kennelId), saleRepo.getAll(), waitlistOfferRepo.getByKennel(kennelId)]);
  const bookings = slotBookings(events, entries, { live: (en) => Boolean(familySale(en, sales, offers, entries)) });
  return placeUse({ placeId, litters, events, bookings, today });
}

// Remove one of her places, with its open times on her litters. Refused while a
// family's booking or request, or a pickup she set there, still holds it: hide it
// from families instead. → { kennel, removedTimes }
export const removePickupPlace = atomic(async function removePickupPlace(kennelId, placeId) {
  const kennel = await kennelRepo.getById(kennelId);
  const places = pickupLocations(kennel);
  const place = places.find((l) => l.id === placeId);
  if (!place) throw new Error('That pickup place isn\'t on your list any more.');
  const use = await pickupPlaceUse(kennelId, placeId);
  if (use.held) throw new Error(placeHeldText(place.label, use.held));
  const removedTimes = await removeOpenPickupTimes(use.open);
  const rest = places.filter((l) => l.id !== placeId);
  const saved = await kennelRepo.update(kennelId, { pickup_locations: pickupLocations({ pickup_locations: rest }) });
  return { kennel: saved, removedTimes };
});

// Why a place in use can't go (the Kennel page and Kels say the same).
export const placeHeldText = (label, n, next = 'Untick Show to families to stop new bookings there.') => `${label} has ${n} pickup${n === 1 ? '' : 's'} booked or asked for from today on, so it stays.${next ? ` ${next}` : ''}`;

// A family's pickup requests still waiting, closed because she set their pickup.
async function closeWaitingPickups(entry, date) {
  if (!entry || !pendingPickupRequests(entry).length) return entry;
  const requests = (entry.pickup_requests || []).map((r) => (r && !r.decided ? { ...r, decided: 'closed', decided_date: date, closed_by: 'breeder_booked' } : r));
  return waitlistEntryRepo.update(entry.id, { pickup_requests: requests });
}

// The same from the litter's pickup calendar, for any open sale of one of its pups
// (a buyer from the waitlist or not). Their waitlist record, when they have one, gets
// its waiting pickup requests closed as above (entry: null when none).
export const bookPickupTimeForSale = atomic(async function bookPickupTimeForSale(saleId, slotId, { date, fee } = {}) {
  const sale = await saleRepo.getById(saleId);
  if (!saleRepo.isOpenSale(sale) || !sale.dog_id) throw new Error('That sale isn\'t open, so there\'s no pickup to plan.');
  date ??= await kennelDay(sale.kennel_id);
  const res = await bookSale(sale, slotId, date, await entryOfSale(sale));
  return withTypedFee(res, sale.id, fee);
});

// The transport fee she typed with a booking, in place of the place's (blank: none typed).
async function withTypedFee(res, saleId, fee) {
  if (fee === undefined || fee === null || String(fee).trim() === '') return res;
  const after = await setTransportFee(saleId, fee);
  return { ...res, sale: after, transportFeeLeft: null, fee: { set: Number(after.transport_fee) || null, text: 'the fee you set' } };
}

async function bookSale(sale, slotId, date, entry) {
  const upcoming = (await eventRepo.getForSubject('dog', sale.dog_id)).filter((e) => pickupFor(sale)(e) && e.event_date >= date);
  const { event, boarding, boardingKept, fee } = await bookSlot(sale, slotId, upcoming, 'That pickup time isn\'t on the litter any more.',
    (taken, places) => `That time is full: ${taken} of its ${places} place${places === 1 ? ' is' : 's are'} already booked. Choose another, or give the time more places.`);
  const updated = await closeWaitingPickups(entry, date);
  const after = await saleRepo.getById(sale.id);
  return { entry: updated, sale: after, event, boarding, boardingKept, fee, transportFeeLeft: !fee && Number(after.transport_fee) > 0 ? Number(after.transport_fee) : null };
}

// Change one of her pickup times (the litter's pickup calendar): its day, start and end,
// place and how many families. Everything on it follows: each confirmed pickup at that
// time moves with it (the pup's pickup event: date, time, place), its standard boarding
// is worked out again for the new day when the pickup set it (a boarding charge of her
// own is kept → boardingKept), and families' requests still waiting for it carry the
// new day, time and place, so their status pages show the change at the next sync.
// Refused when fewer places than families already holding it. → { litter, slot,
// A new place brings its transport fee to each sale holding the time (applyPlaceFee).
// moved: [{ event, sale, boarding, boardingKept, fee }], requests: n }
export const editPickupTime = atomic(async function editPickupTime(litterId, slotId, changes = {}) {
  const litter = await litterRepo.getById(litterId);
  const slots = cleanSlots(litter?.pickup_slots);
  const old = slots.find((x) => x.id === slotId);
  if (!old) throw new Error('That pickup time isn\'t on the litter any more.');
  const next = { ...old, ...Object.fromEntries(Object.entries(changes).filter(([k, v]) => ['date', 'start_time', 'end_time', 'location_id', 'capacity'].includes(k) && v !== undefined && v !== '')) };
  next.capacity = Math.max(1, Math.round(Number(next.capacity) || 1));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(next.date)) throw new Error('Pick a date.');
  if (!/^\d\d:\d\d$/.test(next.start_time) || !/^\d\d:\d\d$/.test(next.end_time)) throw new Error('Set the start and end time.');
  if (next.end_time <= next.start_time) throw new Error('The end time has to be after the start time.');
  const kennel = await kennelRepo.getById(litter.kennel_id);
  const place = pickupLocations(kennel).find((l) => l.id === next.location_id);
  if (!place) throw new Error('Choose one of your pickup places.');
  const holding = (await eventRepo.getByType('placement')).filter((e) => !e.is_archived && e.details?.pickup_slot_id === slotId);
  const entries = await waitlistEntryRepo.getByKennel(litter.kennel_id);
  const waiting = entries.filter((en) => !en.is_archived && (en.pickup_requests || []).some((r) => r && !r.decided && r.kind === 'slot' && r.slot_id === slotId));
  if (next.capacity < holding.length + waiting.length) {
    throw new Error(`${holding.length + waiting.length} famil${holding.length + waiting.length === 1 ? 'y holds' : 'ies hold'} this time, so it needs at least that many places.`);
  }
  const saved = await litterRepo.update(litter.id, { pickup_slots: cleanSlots(slots.map((x) => (x.id === slotId ? next : x))) });
  const location = `${place.label}, ${place.address}`;
  const moved = [];
  const sales = await saleRepo.getAll();
  for (const e of holding) {
    const event = await eventRepo.update(e.id, { event_date: next.date, details: { ...(e.details || {}), placement_time: timeRange(next), location } });
    const sale = sales.find((x) => saleRepo.isOpenSale(x) && x.dog_id === e.subject_id) || null;
    let boarding = null;
    let boardingKept = null;
    if (sale && next.date !== old.date) {
      await clearPickupBoarding(sale);
      if (ruleFor(saved, next.date)?.boarding) {
        const rate = Number(waitlistConfig(kennel).boarding_rate);
        const b = standardBoarding(pickupFrom(sale, saved, await eventRepo.getForSubject('dog', sale.dog_id)), next.date, rate);
        if (b && ownBoarding(await saleRepo.getById(sale.id))) boardingKept = { ...b, rate };
        else if (b) { await applyPickupBoarding(sale.id, b, rate); boarding = b; }
      }
    }
    // A new place brings its fee (a fee of her own is kept and offered).
    let fee = null;
    if (sale && next.location_id !== old.location_id) {
      const before = placeFee(pickupLocations(kennel).find((l) => l.id === old.location_id), waitlistConfig(kennel));
      fee = await applyPlaceFee(sale.id, place, waitlistConfig(kennel), before && before.fee > 0 ? before.fee : null);
    }
    moved.push({ event, sale: sale ? await saleRepo.getById(sale.id) : null, boarding, boardingKept, fee });
  }
  for (const en of waiting) {
    await waitlistEntryRepo.update(en.id, { pickup_requests: en.pickup_requests.map((r) => (r && !r.decided && r.kind === 'slot' && r.slot_id === slotId
      ? { ...r, date: next.date, start_time: next.start_time, end_time: next.end_time, place: place.label } : r)) });
  }
  return { litter: saved, slot: next, moved, requests: waiting.length };
});

// Approve: a time becomes the pup's pickup event (Local pickup, the time and place,
// `details.pickup_slot_id`); their own address becomes a drop-off with the date,
// time, method and transport fee she gives (`opts`); a cancel archives the pickup.
// Any other pickup still to come for this family is archived first, so a change
// leaves one booking. Nothing she typed on the sale is replaced without her say:
// a boarding charge of her own stays (→ `boardingKept`, the standard boarding she
// could apply instead with applyPickupBoarding), and a transport fee left on the
// sale after a time or a cancel is reported (→ `transportFeeLeft`) for her to keep
// or clear. → { entry, sale, event, boarding, boardingKept, transportFeeLeft }
// `time`: the drop-off time for their own place (free text); left out (null), the
// time they asked for, if any. '' means none.
export const approvePickupRequest = atomic(async function approvePickupRequest(entryId, requestId, { date, when = null, time = null, method = 'Ground transport', fee = null, miles = undefined } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = loadPickupRequest(entry, requestId);
  const sales = entry.contact_id ? await saleRepo.getByBuyer(entry.contact_id) : [];
  const sale = await ownSale(entry, sales);
  if (!sale?.dog_id) throw new Error('They have no open sale with a pup, so there\'s no pickup to plan.');
  const upcoming = (await eventRepo.getForSubject('dog', sale.dog_id)).filter((e) => pickupFor(sale)(e) && e.event_date >= date);
  let event = null;
  let boarding = null;
  let boardingKept = null;
  let placeFeeRes = null;
  if (req.kind === 'slot') {
    ({ event, boarding, boardingKept, fee: placeFeeRes } = await bookSlot(sale, req.slot_id, upcoming, 'That pickup time isn\'t on the litter any more. Decline it, and they can choose another.',
      (taken, places) => `That time is full: ${taken} of its ${places} place${places === 1 ? ' is' : 's are'} already booked. Decline this request so they can choose another time, or give the time more places on the litter's Pickup times first.`));
  } else if (req.kind === 'address') {
    const day = when || req.date;
    const at = time ?? (req.start_time ? timeRange({ start_time: req.start_time }) : '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) throw new Error('Choose the day for the drop-off.');
    const dropMiles = miles === undefined ? req.miles : miles === '' || miles == null ? null : Number(miles);
    for (const e of upcoming) await eventRepo.archive(e.id);
    await clearPickupBoarding(sale);
    event = await eventRepo.create({
      subject_type: 'dog', subject_id: sale.dog_id, event_type: 'placement', event_date: day, title: method === 'Local pickup' ? PICKUP_TITLE : DROPOFF_TITLE,
      ...(sale.buyer_contact_id ? { related_contact_id: sale.buyer_contact_id } : {}),
      details: { dropoff_method: method, ...(at ? { placement_time: at } : {}), ...(parseClock(at) ? { start_time: parseClock(at) } : {}), location: req.address, ...(Number.isFinite(dropMiles) ? { miles: dropMiles } : {}) }
    });
    if (fee != null && fee !== '' && Number.isFinite(Number(fee))) await saleRepo.update(sale.id, { transport_fee: Math.round(Number(fee) * 100) / 100 });
  } else {
    for (const e of upcoming) await eventRepo.archive(e.id);
    await clearPickupBoarding(sale);
  }
  const updated = await waitlistEntryRepo.update(entryId, { pickup_requests: decidePickup(entry, requestId, 'approved', date) });
  const after = await saleRepo.getById(sale.id);
  const transportFeeLeft = req.kind !== 'address' && !placeFeeRes && Number(after.transport_fee) > 0 ? Number(after.transport_fee) : null;
  return { entry: updated, sale: after, event, boarding, boardingKept, transportFeeLeft, fee: placeFeeRes };
});

// Each sale's pickupWish: what its family asked for and she hasn't decided, for a
// pickup she logs another way. `sales`: the sales to look up. → Map sale id → wish
// (sales without one are left out).
export async function pickupWishesFor(sales) {
  const out = new Map();
  const kennelIds = [...new Set((sales || []).map((s) => s?.kennel_id).filter(Boolean))];
  if (!kennelIds.length) return out;
  const allSales = await saleRepo.getAll({ includeArchived: true });
  for (const kennelId of kennelIds) {
    const entries = (await waitlistEntryRepo.getByKennel(kennelId)).filter((e) => !e.is_archived);
    const asking = entries.filter((e) => pendingPickupRequests(e).some((r) => r.kind === 'slot' || r.kind === 'address'));
    if (!asking.length) continue;
    const [kennel, offers] = await Promise.all([kennelRepo.getById(kennelId), waitlistOfferRepo.getByKennel(kennelId)]);
    for (const sale of sales.filter((s) => s?.kennel_id === kennelId)) {
      const entry = asking.find((e) => familySale(e, allSales, offers, entries)?.id === sale.id);
      if (!entry) continue;
      const dog = sale.dog_id ? await dogRepo.getById(sale.dog_id) : null;
      const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
      const wish = pickupWish(entry, { kennel, litter });
      if (wish) out.set(sale.id, wish);
    }
  }
  return out;
}

export const declinePickupRequest = atomic(async function declinePickupRequest(entryId, requestId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  loadPickupRequest(entry, requestId);
  return waitlistEntryRepo.update(entryId, { pickup_requests: decidePickup(entry, requestId, 'declined', date) });
});

// --- Backing out (Family Requests plan §7) ------------------------------------------
//
// Approve with her outcome:
//  - keep:   the sale is cancelled (a paid deposit stays earned); they leave the list
//            (withdrawn), and can reapply later as a new application.
//  - move:   the sale is cancelled; what they'd paid as a deposit is carried to their
//            next pick (a credit for funds received, `from_sale_id` this sale: plan
//            §3.2a), and their entry is reopened at the END of
//            the line (`position_anchor_date` = today), application, fee and history
//            kept (plan §7.1).
//  - refund: the sale is voided ("Buyer backed out, refunded"), so the deposit isn't
//            income; they leave the list.
// `remove` names what she ticked (backOut.backOutItems): extras taken off the sale
// (the rest stay, marked `kept_after_cancel`: still owed), stays and pickups
// archived. The offer that gave them the pup is marked `backed_out_date` (never a
// pass; that litter isn't offered to them again); a turn still open is closed and the
// kennel moves on. → { entry, sale, outcome, next, waiting }
// `told` ({ reason?: { id, label, text? } }): she heard some other way (a call, a
// message) and no request is waiting: the same path, recorded as hers (Kels Roadmap
// §3.16, decided 2026-11-01: a back-out is handled the same however she heard).
// Approving a back-out (Family Requests plan §7; D9): nothing is refunded, since her
// contracts make every payment non-refundable on a back-out. `keep`: the sale is
// cancelled and what they paid is kept; they leave the list. `move`: the sale is
// cancelled and they go back on the list at the end of the line, with `credit` of what
// they paid (her choice, 0 up to what they paid beyond their credits) as a credit for
// funds received toward their next pup. Without `credit`, all they paid.
// A decided `refund` from before D9 still reads; a new one is refused.
export const approveBackOut = atomic(async function approveBackOut(entryId, { outcome, credit = null, remove = [], pup = null, date, told = null } = {}) {
  if (outcome === 'refund') throw new Error('Nothing is refunded when a family backs out: keep what they paid, or put them back in line with a credit for some of it.');
  if (!['keep', 'move'].includes(outcome)) throw new Error('Choose what happens to what they paid.');
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  const req = pending(entry.back_out_request) ? entry.back_out_request
    : told ? { requested_date: date, by: 'breeder', reason: told.reason || { id: 'told', label: 'They told you' } } : null;
  if (!pending(req)) throw new Error('There\'s no back-out request waiting for this family.');
  // A family page only (E3, D8): Keep or Refund, never back in line.
  if (outcome === 'move' && isFamilyPageOnly(entry)) throw new Error('This family has a status page only, not a place on the list, so what they paid is kept. To join the list they apply.');
  const sales = entry.contact_id ? await saleRepo.getByBuyer(entry.contact_id) : [];
  const sale = await ownSale(entry, sales);
  if (!sale) throw new Error('They have no open sale to back out of any more.');
  const why = `${req.reason?.label || 'backed out'}${req.reason?.text ? `: ${req.reason.text}` : ''}`;
  const removeSet = new Set(remove);
  const { paid, suggested } = await backOutMoney(entry, sale);
  const carry = outcome !== 'move' ? 0
    : credit == null || credit === '' ? suggested
      : Math.round(Number(credit) * 100) / 100;
  if (!Number.isFinite(carry) || carry < 0) throw new Error('Enter the credit as an amount (0 for none).');
  if (carry > paid) throw new Error(`The credit can't be more than they paid on this sale (${money(paid)}).`);

  // What she ticked: extras off the sale (the rest kept, still owed); stays and pickups archived.
  const charges = (sale.extra_charges || []).filter((c) => !removeSet.has(c.id)).map((c) => (c.fee_for ? c : { ...c, kept_after_cancel: true }));
  for (const id of removeSet) {
    const ev = await eventRepo.getById(id);
    if (ev && !ev.is_archived && ev.subject_id === sale.dog_id) await eventRepo.archive(ev.id);
  }
  const note = `Backed out on ${date} (${why}).`;
  // The pup back to Available (or Health hold), as the Sale page asks when a sale ends,
  // so it can be offered to the next family.
  if (pup === 'available' || pup === 'health_hold') {
    const dog = await dogRepo.getById(sale.dog_id);
    if (dog && dog.status !== 'deceased') await dogRepo.update(dog.id, { disposition: pup });
  }
  await saleRepo.update(sale.id, { extra_charges: charges, status: 'cancelled' });

  // The offer that gave them the pup.
  const offers = await waitlistOfferRepo.getByEntry(entry.id);
  const result = { entry: null, sale: null, outcome, next: null, waiting: [] };
  let openTurn = false;
  for (const o of offers.filter((x) => !x.is_archived && (x.sale_id === sale.id || (x.outcome === 'open' && x.chosen_dog_id === sale.dog_id)))) {
    if (o.outcome === 'open') {
      openTurn = true;
      for (const row of offers.filter((x) => !x.is_archived && x.outcome === 'open' && turnIdOf(x) === turnIdOf(o))) {
        await waitlistOfferRepo.update(row.id, { outcome: 'voided', outcome_date: date, counts_as_pass: false, backed_out_date: date, notes: appendNote(row.notes, `${note} Not a pass.`) });
      }
    } else {
      await waitlistOfferRepo.update(o.id, { backed_out_date: date, notes: appendNote(o.notes, `${note} Not a pass.`) });
    }
  }

  const decided = { ...req, decided: 'approved', decided_date: date, outcome, ...(outcome === 'move' ? { credit: carry } : {}) };
  // Their pickup and extras requests still waiting close with the sale (K8-8): never
  // a "we weren't able to approve" to a family who's gone, and a time they asked for
  // is free again.
  const closed = closeRequests(entry, date);
  if (outcome === 'move') {
    result.entry = await waitlistEntryRepo.update(entry.id, {
      ...closed,
      status: 'active', placed_sale_id: null, position_anchor_date: date, back_out_request: decided,
      ...(carry > 0 ? withCarry(entry, carriedCredit({ amount: carry, date: sale.deposit_date || date, fromSaleId: sale.id, pupName: (await dogRepo.getById(sale.dog_id))?.call_name || '' })) : {}),
      notes: appendNote(entry.notes, `${note} ${carry > 0 ? `${money(carry)} of what they paid is a credit toward their next pup` : 'Nothing they paid carries to their next pup'}; back on the list at the end of the line.`)
    });
  } else {
    result.entry = await waitlistEntryRepo.update(entry.id, {
      ...closed,
      status: 'withdrawn', withdrawn_date: date, withdrawn_from: null, placed_sale_id: entry.placed_sale_id || null, back_out_request: decided,
      notes: appendNote(entry.notes, `${note} What they paid is kept.`)
    });
  }
  result.sale = await saleRepo.getById(sale.id);
  return openTurn ? finishTurn(result, entry.kennel_id, date, 'left') : result;
});

// The waitlist family an open sale belongs to (familySale: placed with it, or their
// pick's), for a back-out she records herself (End the sale…, the Sale page's
// Cancelled), or null: not a waitlist family's, or they've left the list.
export async function backOutEntryFor(saleId) {
  const sale = await saleRepo.getById(saleId);
  if (!sale || !sale.buyer_contact_id || !saleRepo.isOpenSale(sale)) return null;
  const sales = await saleRepo.getByBuyer(sale.buyer_contact_id);
  const gone = ['withdrawn', 'removed', 'declined', 'expired'];
  for (const e of (await waitlistEntryRepo.getAll()).filter((x) => x.contact_id === sale.buyer_contact_id && !gone.includes(x.status))) {
    if ((await ownSale(e, sales))?.id === saleId) return e;
  }
  return null;
}

// The money on a sale a family is backing out of (K8-2, D9): `parts` what they paid,
// line by line (incomeView.paidOnSaleByPart); `paid` what they paid beyond their credit
// for funds already received (that part stays on their entry as credit), the most she
// can credit toward their next pup; `suggested` the credit a "put them back in line"
// is prefilled with: all of it (she can lower it, or answer no credit).
export async function backOutMoney(entry, sale) {
  const feeCredit = await getSaleFeeCredit(sale.id);
  const parts = paidOnSaleByPart(sale, { feeCredit });
  const paid = paidBesidesCredits(sale, entry, { feeCredit });
  return { parts, paid, suggested: paid };
}

// The family's waiting pickup and extras requests, closed by a back-out (K8-8):
// `decided: 'closed'`, so nothing counts them, nothing offers them to her, and no
// email is offered for them. → the changed fields (none when nothing waits).
export function closeRequests(entry, date) {
  const close = (rs) => (rs || []).map((r) => (r && !r.decided ? { ...r, decided: 'closed', decided_date: date, closed_by: 'back_out' } : r));
  const out = {};
  if ((entry.pickup_requests || []).some((r) => r && !r.decided)) out.pickup_requests = close(entry.pickup_requests);
  if ((entry.extra_requests || []).some((r) => r && !r.decided)) out.extra_requests = close(entry.extra_requests);
  return out;
}

export const declineBackOut = atomic(async function declineBackOut(entryId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  return waitlistEntryRepo.update(entryId, { back_out_request: decided(loadPending(entry, 'back_out_request', 'back-out'), 'declined', date) });
});

// "Not this litter" (Spec §16.2): a pending pass on a litter (or an upcoming
// pairing), with the family's reason. Nothing counts until their turn comes; one
// per litter, and saying it again replaces it. `prepass` is { litter_id | pairing_id,
// reason: { id, label, text }, date }.
export const addPrepass = atomic(async function addPrepass(entryId, prepass) {
  const entry = await load(entryId);
  const same = (p) => (prepass.litter_id ? p.litter_id === prepass.litter_id : p.pairing_id === prepass.pairing_id);
  return waitlistEntryRepo.update(entryId, { prepasses: [...(entry.prepasses || []).filter((p) => !same(p)), prepass] });
});

// "Not this litter" recorded by her for a family who told her (Spec §16.2, on their
// behalf): the same pending pass as theirs, marked `by: 'breeder'`, on a litter or
// pairing prepassTargets offers, with a reason from her pass reasons ("Other" needs
// its words). Nothing counts until their turn comes.
export const recordNotThisLitter = atomic(async function recordNotThisLitter(entryId, { litterId = null, pairingId = null, reason = null, date } = {}) {
  const entry = await load(entryId);
  requireStatus(entry, ['active'], 'record "Not this litter" for');
  const kennel = await kennelRepo.getById(entry.kennel_id);
  const offers = await waitlistOfferRepo.getByEntry(entryId);
  const targets = prepassTargets(entry, { litters: await litterRepo.getAll({ includeArchived: true }), pairings: await pairingRepo.getAll({ includeArchived: true }), offers });
  if (litterId ? !targets.litters.some((l) => l.id === litterId) : !targets.pairings.some((p) => p.id === pairingId)) {
    throw new Error('That litter can\'t take "Not this litter" for them now: it\'s in their turn, they\'ve had their turn on it, or it\'s no longer on your waitlist.');
  }
  const r = passReasonOf(waitlistConfig(kennel), reason);
  if (!r) throw new Error(reason?.id === 'other' ? 'Type their reason.' : 'Choose their reason.');
  date ??= kennelToday(kennel);
  return addPrepass(entryId, { ...(litterId ? { litter_id: litterId } : { pairing_id: pairingId }), reason: r, date, by: 'breeder' });
});

// Take a "Not this litter" back. `target` is { litter_id } or { pairing_id }.
export const removePrepass = atomic(async function removePrepass(entryId, target) {
  const entry = await load(entryId);
  const same = (p) => (target.litter_id ? p.litter_id === target.litter_id : p.pairing_id === target.pairing_id);
  return waitlistEntryRepo.update(entryId, { prepasses: (entry.prepasses || []).filter((p) => !same(p)) });
});

// Her closed dates more than CLOSED_DATES_KEPT_DAYS (7) past drop off by themselves:
// run when the app loads (app.js), for each of her kennels with a list. → how many
// kennels changed.
export const tidyClosedDates = atomic(async function tidyClosedDates(today = todayYMD()) {
  let changed = 0;
  for (const kennel of await kennelRepo.getAll()) {
    if (!kennel.is_own_kennel || kennel.is_archived) continue;
    const dates = closedDates(kennel.waitlist_config || {});
    const live = liveClosedDates(dates, today);
    if (live.length === dates.length && (kennel.waitlist_config?.closed_dates || []).length === dates.length) continue;
    await kennelRepo.update(kennel.id, { waitlist_config: { ...(kennel.waitlist_config || {}), closed_dates: live } });
    changed++;
  }
  return changed;
});

// --- Family pages without the list (E3, Waitlist Fixes Plan §3.3) -------------------
//
// A family who bought before she used the waitlist (or outside it) gets a status page
// (pickup times, the puppy portal link, extras, her messages) without ever being on
// the list: a record `placed`, `off_list`, linked to their sale, with no application,
// fee or place. It shows on no list and holds no number (waitlistRules.holdsPlace).
// A litter sold that way is kept off the waitlist (`Litter.waitlist_off`): no picks,
// no turns, no Available Puppies card, nothing on Coming up.

// One sale's family page. Refuses an ended sale, a sale with no buyer, and a sale
// another record already claims (familyPageBlocker). Its status link is minted when
// she publishes, as for any record. → the new entry.
export const addFamilyPage = atomic(async function addFamilyPage(saleId, { date = todayYMD() } = {}) {
  const sale = await saleRepo.getById(saleId);
  const dog = sale ? await dogRepo.getById(sale.dog_id) : null;
  const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
  const kennelId = litter?.kennel_id || sale?.kennel_id || dog?.kennel_id || null;
  if (!kennelId) throw new Error('This sale\'s pup isn\'t in one of your kennels\' litters.');
  const [entries, offers] = await Promise.all([waitlistEntryRepo.getByKennel(kennelId), waitlistOfferRepo.getByKennel(kennelId)]);
  const blocker = familyPageBlocker(sale, entries, offers);
  if (blocker) throw new Error(blocker);
  return waitlistEntryRepo.create({
    kennel_id: kennelId, contact_id: sale.buyer_contact_id, status: 'placed', placed_sale_id: sale.id, off_list: true,
    notes: `Family page only from ${date}: ${dog?.call_name || 'their pup'}'s sale, not a place on the list.`
  });
});

// "Already bought" answered Make a family page (waitlistRules.openSaleFamilies): a
// family on the list (one she imported, say) who bought before the list becomes a
// family page for that sale: `placed`, off the list, linked to it. They give up their
// place; their application, fee record and status link stay. Refuses a sale that
// isn't theirs, isn't this kennel's, or that something on the waitlist already
// claims (familyPageBlocker). → the entry.
export const familyPageFromListEntry = atomic(async function familyPageFromListEntry(entryId, saleId, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  requireStatus(entry, ['active'], 'make a family page for');
  if (entry.off_list) throw new Error('They already have a family page only.');
  const sale = await saleRepo.getById(saleId);
  if (!sale || sale.buyer_contact_id !== entry.contact_id) throw new Error('That sale isn\'t to this family.');
  const dog = await dogRepo.getById(sale.dog_id);
  const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
  if (saleKennelId(sale, dog ? [dog] : [], litter ? [litter] : []) !== entry.kennel_id) throw new Error('That sale isn\'t one of this kennel\'s.');
  const [entries, offers] = await Promise.all([waitlistEntryRepo.getByKennel(entry.kennel_id), waitlistOfferRepo.getByKennel(entry.kennel_id)]);
  const blocker = familyPageBlocker(sale, entries, offers);
  if (blocker) throw new Error(blocker);
  return waitlistEntryRepo.update(entryId, {
    status: 'placed', placed_sale_id: sale.id, off_list: true,
    notes: appendNote(entry.notes, `Family page only from ${date}: ${dog?.call_name || 'their pup'}'s sale, bought before the list (no longer a place on it).`)
  });
});

// "Keep off the list (family page only)": a placed family she put through a side sale
// (or any placed record) stops holding a place and shows on no list; `on: false` puts
// them back as an ordinary placed family. Only while their sale is still open.
export const setFamilyPageOnly = atomic(async function setFamilyPageOnly(entryId, on = true, { date } = {}) {
  const entry = await load(entryId);
  date ??= await kennelDay(entry.kennel_id);
  if (Boolean(entry.off_list) === Boolean(on)) return entry;
  if (entry.status !== 'placed' || !entry.placed_sale_id) throw new Error('Only a placed family, once their deposit is recorded, can be kept off the list.');
  const sale = await saleRepo.getById(entry.placed_sale_id);
  if (!sale || RELEASED_SALE_STATUSES.includes(sale.status)) throw new Error('Their sale has ended, so there\'s no place to keep or give back.');
  return waitlistEntryRepo.update(entryId, {
    off_list: Boolean(on),
    notes: appendNote(entry.notes, on ? `Kept off the list on ${date}: a family page only.` : `Back on the list on ${date}, at the place they held.`)
  });
});

// What "Non-Waitlist Sales…" would do on this litter (waitlistRules.familyPagePlan),
// with each buyer's contact: { litter, rows: [{ dog, sale, contact, blocker }], unsold }.
export async function soldBeforeWaitlistPlan(litterId) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter no longer exists.');
  const [pups, entries, offers] = await Promise.all([
    dogRepo.getByLitter(litterId), waitlistEntryRepo.getByKennel(litter.kennel_id), waitlistOfferRepo.getByKennel(litter.kennel_id)
  ]);
  const sales = (await Promise.all(pups.map((d) => saleRepo.getByDog(d.id)))).flat();
  const plan = familyPagePlan(litter, { pups, sales, entries, offers });
  const rows = await Promise.all(plan.rows.map(async (r) => ({ ...r, contact: await contactRepo.getById(r.sale.buyer_contact_id) })));
  return { litter, rows, unsold: plan.unsold };
}

// "Non-Waitlist Sales…" (her case): the litter is kept off the waitlist and each
// live sale of its pups with a buyer gets a family page. Refused while picks are open
// or a family holds a turn or a side sale on it: close those first.
// → { litter, created: [entry], skipped: [{ dog, sale, blocker }] }
export const soldBeforeWaitlist = atomic(async function soldBeforeWaitlist(litterId, { date = todayYMD() } = {}) {
  const litter = await litterRepo.getById(litterId);
  if (!litter) throw new Error('That litter no longer exists.');
  if (litter.picks_opened_date) throw new Error('Picks are open on this litter. Close picks first.');
  const pups = await dogRepo.getByLitter(litterId);
  const pupIds = new Set(pups.map((d) => d.id));
  const offers = await waitlistOfferRepo.getByLitter(litterId);
  if (offers.some((o) => !o.is_archived && o.outcome === 'open')) throw new Error('A family holds a turn on this litter. Record how it ended first.');
  const sales = (await Promise.all(pups.map((d) => saleRepo.getByDog(d.id)))).flat();
  if (sales.some((x) => pupIds.has(x.dog_id) && isSideSalePending(x))) throw new Error('A side sale on this litter is waiting on its deposit. Record or cancel it first.');
  const plan = await soldBeforeWaitlistPlan(litterId);
  const saved = await litterRepo.update(litterId, { waitlist_off: true });
  const created = [];
  const skipped = [];
  for (const r of plan.rows) {
    if (r.blocker) { skipped.push(r); continue; }
    created.push(await addFamilyPage(r.sale.id, { date }));
  }
  return { litter: saved, created, skipped };
});

// Put a litter kept off the waitlist back on it. Its family pages stay as they are.
export const putLitterOnWaitlist = atomic(async function putLitterOnWaitlist(litterId) {
  return litterRepo.update(litterId, { waitlist_off: false });
});
