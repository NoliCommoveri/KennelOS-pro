// sale.js — Sale Detail. Edit-in-place profile and a derived Contracts panel
// (contracts.related_sale_id = this sale — canonical on Contract, never a
// Sale.contract_id, Stage4 Revision v2 §5). Buyer is a Contact (no Buyer table).
import { finalMethodsText, offFor } from '../data/payMethods.js';
import { showDeleteBlockers } from '../assets/deleteBlockers.js';
import { saleRepo, ReferenceBlockedError } from '../data/saleRepo.js';
import { expectedPricing, priceForRegistrationChange, depositForRegistrationChange } from '../data/saleDefaults.js';
import { contractRepo } from '../data/contractRepo.js';
import { dogRepo } from '../data/dogRepo.js';
import { contactRepo } from '../data/contactRepo.js';
import { litterRepo } from '../data/litterRepo.js';
import { accountRepo } from '../data/accountRepo.js';
import { kennelRepo } from '../data/kennelRepo.js';
import { saleExtraCharges, readExtraCharges, kennelChargeList, kennelChargeGroups, groupedChargeList, newExtraCharge, chargeFromPriceList, depositFeeChargeBack, cleanSteps, stepWithPaidDate } from '../data/extraCharges.js';
import { depositPaid, getSaleStatement, getSaleNet } from '../data/incomeView.js';
import { hasSchedule, savedSchedules, finalDueDate } from '../data/paymentSchedule.js';
import { paymentsCardHtml, wirePaymentsCard, askAboutNewFees } from '../assets/paymentScheduleUI.js';
import { feeRate, isUsableRate, processingFee, priceToNet, netOf, rateLabel, saleFeeEstimate } from '../data/processingFees.js';
import { isOpenSale, REGISTRATION_TYPE, SALE_STATUS, RELEASED_SALE_STATUSES, TERMINAL_SALE_STATUSES, SALE_END_REASON, saleEndReasonsFor, canRecordRefund, CONTRACT_TYPE, CONTRACT_STATUS, BOARDING_FREQUENCY_OPTIONS, descriptor } from '../data/vocab.js';
import { restoresFamily, businessDays, waitlistConfig } from '../data/waitlistRules.js';
import { litterCloseDue, litterLabel } from '../data/litterCheckin.js';
import { promptDisposition, promptReleasedPup, askRegistrationPrice } from '../assets/salePrompts.js';
import { esc, badge, fmtDate, fmtMoney, todayYMD, param, confirmModal, alertModal, dogRefHtml, dogOptgroups } from '../assets/ui.js';
import { openEventForm } from '../assets/eventForm.js';
import { attachNewContactButton } from '../assets/contactPicker.js';
import { editionFlags } from '../data/editionConfig.js';
import { saleCover, coverRules, handCoverStart, SALE_KINDS } from '../data/costCover.js';
import { earlyPortalState } from '../data/portalFeed.js';
import { startPortalEarly } from '../assets/portalEarlyUI.js';
import { doNotSellRepo } from '../data/doNotSellRepo.js';
import { doNotSellMatches, doNotSellWarning, entryDoNotSellMatches } from '../data/doNotSell.js';
import { resolveKennelIdForWrite, dogInScope, isScoped } from '../data/kennelScope.js';
import { renderScopeNotice } from '../assets/kennelScopeUI.js';
import { deliveredOwnershipChanges, addedStays } from '../data/goHome.js';
import { offerStayAndPickup } from '../assets/stayPickupUI.js';
import { saleBlocker, saleWarning, pulledFrom, otherClaims, claimLine, depositDueOf, isDepositOverdue } from '../data/saleChecks.js';
import { DISPOSITION } from '../data/vocab.js';

// Statuses that warrant the "log a scheduled pickup" prompt (Stage4.5 Addendum §D4).
const PLACEMENT_PROMPT_STATUSES = ['paid_in_full', 'delivered'];

const els = {
  title: document.getElementById('sale-title'),
  subtitle: document.getElementById('sale-subtitle'),
  headerActions: document.getElementById('header-actions'),
  profileActions: document.getElementById('profile-actions'),
  body: document.getElementById('profile-body'),
  error: document.getElementById('page-error'),
  contracts: document.getElementById('contracts-section'),
  payments: document.getElementById('payments-section')
};

const blankSale = () => ({
  dog_id: '', buyer_contact_id: '', sale_date: '', price: '', deposit_amount: '',
  deposit_date: '', balance_due_date: '', balance_paid_date: '', registration_type: '',
  lead_source: '', referred_by_contact_id: '', status: '', notes: '',
  transport_fee: '', deferred_boarding_amount: '', deferred_boarding_frequency: '',
  deferred_boarding_duration_days: '', end_reason: '', end_note: '',
  sales_channel_account_id: '', processing_fee_amount: '', fee_passed_to_buyer: false,
  deposit_paid_via_account_id: '', balance_paid_via_account_id: '', extra_charges: [],
  refund_amount: '', refund_date: '', deposit_due_date: ''
});

const ctx = {
  mode: 'view', original: null, draft: null, pickerArchived: false,
  // §9's "show all kennels" escape — see dogOptions().
  pickerAllKennels: false,
  allDogs: [], allContacts: [], leadSources: [],
  dogsById: new Map(), contactsById: new Map(), littersById: new Map(),
  // Sales channels (Pro: Accounts) and the processing fee last filled in for her
  // (Integrations plan §5) — a fee still at that value follows the price; a fee
  // she typed stays put.
  accounts: [], accountsById: new Map(), suggestedFee: null,
  // Own kennels, for the extra charges price list (Pro, §21.2).
  kennels: [],
  // Her do-not-sell list (Pro, with the waitlist): the chosen buyer is checked (K7-9).
  doNotSell: [],
  // The sale's payment statement as last shown (Payments card), for the edit form's
  // final payment date.
  statement: null,
  // What the form's checks read (Unified Sale plan §2.2), loaded when the form opens:
  // every sale, and the open turns and families with the waitlist.
  claimRefs: null,
  // The buyer list with the waitlist (Unified Sale plan Phase 2, assets/saleBuyers.js),
  // loaded for a new sale: { mod, refs }. Null in Lite and while loading.
  buyers: null,
  // The deposit due date the form filled in for a family (their answer window), so a
  // change of buyer can replace it while she hasn't typed her own.
  autoDue: null
};

// Loaded once per form: the live sales, and (waitlist) the offers and families.
async function loadClaimRefs() {
  // The waitlist's repos load only when the form opens, off the page's first load.
  const wl = editionFlags.waitlist
    ? await Promise.all([import('../data/waitlistOfferRepo.js'), import('../data/waitlistEntryRepo.js')])
    : null;
  const [sales, offers, entries] = await Promise.all([
    saleRepo.getAll({ includeArchived: false }),
    wl ? wl[0].waitlistOfferRepo.getAll() : [],
    wl ? wl[1].waitlistEntryRepo.getAll({ includeArchived: true }) : []
  ]);
  ctx.claimRefs = { sales, offers, entriesById: new Map(entries.map((e) => [e.id, e])) };
}

// The family on her list the new sale's buyer stands for ({ entry, path }), or null:
// a sale to them saves through waitlistActions.recordSale.
const draftFamily = (draft = ctx.draft) => (ctx.mode === 'new' && ctx.buyers && draft.entry_id
  ? ctx.buyers.refs.entries.find((x) => x.entry.id === draft.entry_id) || null : null);

// A turn pick's sale (an open turn holds it): its deposit is due by the turn's
// deadline, so the form gives it no Deposit due of its own. False until the claims load.
const isTurnPickSale = (s) => Boolean(s?.id && ctx.claimRefs?.offers.some((o) => !o.is_archived && o.outcome === 'open' && o.sale_id === s.id));

// The sale's checks, each said plainly (Unified Sale plan §2.2): a pup no sale can be
// made on (refused at Save), the pup itself (placed, gone home, or one the sale would
// pull from Undecided / Keeping / Health hold), and the other live claims on it now.
// None but the first blocks. → { blocker, claims: the claim lines, lines: all lines }
function saleCheckLines(draft = ctx.draft) {
  const dog = ctx.dogsById.get(draft.dog_id);
  if (!dog) return { blocker: '', claims: [], lines: [] };
  const dogChanged = ctx.mode === 'new' || dog.id !== ctx.original?.dog_id;
  const blocker = dogChanged ? saleBlocker(dog) : '';
  if (blocker) return { blocker, claims: [], lines: [] };
  const notes = [];
  const warn = dogChanged ? saleWarning(dog) : '';
  if (warn) notes.push(warn);
  const pulled = dogChanged ? pulledFrom(dog) : null;
  if (pulled) {
    const is = { undecided: 'still undecided', keeping: 'marked Keeping', health_hold: 'on a health hold' }[pulled];
    const was = descriptor(DISPOSITION, pulled)?.label || pulled;
    notes.push(`${dog.call_name} is ${is}. This sale holds the pup for the buyer; if it's cancelled before the deposit, ${dog.call_name} goes back to ${was}.`);
  }
  const claims = [];
  const refs = ctx.claimRefs;
  if (refs) {
    const nameOfEntry = (id) => { const e = refs.entriesById.get(id); return e ? (ctx.contactsById.get(e.contact_id)?.name || e.application?.name || '') : ''; };
    const nameOfSale = (x) => ctx.contactsById.get(x.buyer_contact_id)?.name || '';
    for (const c of otherClaims(dog.id, { sales: refs.sales, offers: refs.offers, exceptSaleId: ctx.original?.id || null })) {
      claims.push(claimLine(c, { sales: refs.sales, nameOfEntry, nameOfSale, fmtDate }));
    }
  }
  return { blocker, claims, lines: [...notes, ...claims] };
}
function saleChecksHtml(draft = ctx.draft) {
  const { blocker, lines } = saleCheckLines(draft);
  if (blocker) return `<div class="inline-warn field-wide" role="alert">${esc(blocker)} Choose another pup.</div>`;
  if (!lines.length) return '';
  return `<div class="inline-warn field-wide" role="status">${lines.map((l) => esc(l)).join('<br>')}<br><span class="faint">You can still record the sale.</span></div>`;
}

async function loadRefs() {
  const [dogs, contacts, leadSources, litters, accounts, kennels, doNotSell] = await Promise.all([
    dogRepo.getAll({ includeArchived: true }),
    contactRepo.getAll({ includeArchived: true }),
    saleRepo.getLeadSources(),
    litterRepo.getAll({ includeArchived: true }),
    // Accounts are a Pro page; Lite records the fee on the sale alone.
    editionFlags.accounts ? accountRepo.getAll({ includeArchived: true }) : [],
    editionFlags.extraCharges ? kennelRepo.getAll() : [],
    editionFlags.waitlist ? doNotSellRepo.getAll() : []
  ]);
  ctx.doNotSell = doNotSell;
  ctx.kennels = kennels.filter((k) => k.is_own_kennel);
  ctx.accounts = accounts;
  ctx.accountsById = new Map(accounts.map((a) => [a.id, a]));
  ctx.allDogs = dogs;
  ctx.allContacts = contacts;
  ctx.leadSources = leadSources;
  ctx.dogsById = new Map(dogs.map((d) => [d.id, d]));
  ctx.contactsById = new Map(contacts.map((c) => [c.id, c]));
  ctx.littersById = new Map(litters.map((l) => [l.id, l]));
}

// Prefills registration_type from the dog's intended_registration, then
// price/deposit_amount from the dog's litter (data/saleDefaults.js: by the dog's
// sex, plus the Full-registration surcharge when the registration is Full) — only
// into fields still empty, so it never clobbers a value already entered (same
// pattern as the buyer's first_contact_source -> lead_source prefill below).
function applyExpectedPricing() {
  const dog = ctx.dogsById.get(ctx.draft.dog_id);
  if (dog && !ctx.draft.registration_type && dog.intended_registration) ctx.draft.registration_type = dog.intended_registration;
  const litter = dog && dog.litter_id ? ctx.littersById.get(dog.litter_id) : null;
  if (!litter) return;
  const expected = expectedPricing(dog, litter, ctx.draft.registration_type);
  if (!ctx.draft.price && expected.price != null) ctx.draft.price = expected.price;
  if (!ctx.draft.deposit_amount && expected.deposit_amount != null) ctx.draft.deposit_amount = expected.deposit_amount;
}

// --- Processing fee (Integrations plan §5) -----------------------------------
// The sale's channel (an Account: Good Dog, Stripe…) carries a fee rate; the fee
// this sale paid is stored on the sale itself, so a later rate change never
// rewrites it. The rate only SUGGESTS the fee.
function channelRate(draft = ctx.draft) {
  return feeRate(ctx.accountsById.get(draft.sales_channel_account_id));
}

// The fee the sale's accounts suggest: each payment at the rate of the account
// it's paid via, else Sold through's (processingFees.saleFeeEstimate). Null = none.
function estimatedFee(draft = ctx.draft) {
  return saleFeeEstimate(draft, ctx.accountsById)?.total ?? null;
}

// Fill the fee from the estimate when it's empty or still the amount we filled in
// last time (so it follows a price change); never over a fee she typed.
function applySuggestedFee() {
  const d = ctx.draft;
  const current = d.processing_fee_amount === '' || d.processing_fee_amount == null ? null : Number(d.processing_fee_amount);
  if (current != null && current !== ctx.suggestedFee) return;
  const next = estimatedFee(d);
  if (next == null) {
    if (current != null && current === ctx.suggestedFee) d.processing_fee_amount = '';
    ctx.suggestedFee = null;
    return;
  }
  d.processing_fee_amount = next;
  ctx.suggestedFee = next;
}

function dogName(id) {
  const d = ctx.dogsById.get(id);
  return d ? (d.call_name + (d.registered_name ? ` (${d.registered_name})` : '')) : '';
}
function contactName(id) {
  return ctx.contactsById.get(id)?.name || '';
}

// --- Option builders -----------------------------------------------------
function vocabOptions(vocab, current, placeholder) {
  const head = placeholder != null ? `<option value="">${esc(placeholder)}</option>` : '';
  return head + vocab.map((v) =>
    `<option value="${esc(v.value)}"${v.value === current ? ' selected' : ''}>${esc(v.label)}</option>`
  ).join('');
}

// The dog being placed. Active-kennel scope (Multi-Kennel Scope Spec §9):
// scoped by default with the "show all my kennels" escape, since a sale's own
// kennel is INHERITED from this dog — picking one from another kennel files the
// sale there, which should be a deliberate act. The current selection is always
// listed so an existing sale never becomes uneditable.
function dogOptions(current) {
  const dogs = ctx.allDogs
    .filter((d) => ctx.pickerAllKennels || d.id === current || dogInScope(d))
    .filter((d) => ctx.pickerArchived || !d.is_archived || d.id === current);
  const opt = (d) => `<option value="${esc(d.id)}"${d.id === current ? ' selected' : ''}>${esc(d.call_name)}${d.registered_name ? ' — ' + esc(d.registered_name) : ''}${d.is_archived ? ' (archived)' : ''}</option>`;
  return `<option value="">— select —</option>` + dogOptgroups(dogs, opt, (d) => d.call_name || d.registered_name);
}

// NOT scoped, deliberately (§7): buyers are program-wide — one person who may
// have bought from more than one of your kennels.
// The Buyer list: for a new sale with the waitlist, everyone she has with the
// families on her list first (saleBuyers.buyerOptionsHtml); otherwise her contacts.
function buyerOptions(s) {
  if (ctx.mode !== 'new' || !ctx.buyers) return contactOptions(s.buyer_contact_id);
  const current = s.buyer_contact_id || (s.entry_id ? `entry:${s.entry_id}` : '');
  return ctx.buyers.mod.buyerOptionsHtml(ctx.buyers.refs, ctx.allContacts, { current, includeArchived: ctx.pickerArchived, esc });
}

// A buyer with a place on her list (Unified Sale plan §2.3): what saving does for
// them, what doesn't fit their answers (with Update their answers to match), and her
// do-not-sell list for an applicant with no contact yet.
function familyHtml(s) {
  const x = draftFamily(s);
  if (!x) return '';
  const { mod, refs } = ctx.buyers;
  const dog = ctx.dogsById.get(s.dog_id);
  const litter = dog?.litter_id ? ctx.littersById.get(dog.litter_id) : null;
  const fit = dog ? mod.familyFitLines(x, dog, litter, refs, todayYMD()) : { lines: [], fields: [] };
  const dns = !s.buyer_contact_id && ctx.doNotSell.length ? doNotSellWarning(entryDoNotSellMatches(x.entry, ctx.doNotSell)) : '';
  const noLitter = dog && !dog.litter_id ? `${dog.call_name} isn't in one of your litters: choose a pup from a litter to sell to a family on your list.` : '';
  const warn = [dns, noLitter, ...fit.lines].filter(Boolean);
  return `<div class="field-wide" style="margin:-4px 0 4px;">
    <p class="field-hint" style="margin:0 0 4px;">${esc(mod.pathLine(x, refs))}</p>
    ${warn.length ? `<div class="inline-warn" role="status">${warn.map((l) => esc(l)).join('<br>')}<br><span class="faint">You can still record the sale.</span></div>` : ''}
    ${fit.fields.length ? `<label class="check-inline" style="display:block;margin-top:6px;"><input id="f-update-answers" type="checkbox"${s.update_answers ? ' checked' : ''}> Update their answers to match</label>` : ''}
  </div>`;
}

function contactOptions(current) {
  const opts = ctx.allContacts
    .filter((c) => ctx.pickerArchived || !c.is_archived || c.id === current)
    .map((c) => `<option value="${esc(c.id)}"${c.id === current ? ' selected' : ''}>${esc(c.name)}${c.is_archived ? ' (archived)' : ''}</option>`)
    .join('');
  return `<option value="">— select —</option>` + opts;
}

function frequencyOptions(current) {
  const opts = BOARDING_FREQUENCY_OPTIONS
    .map((o) => `<option value="${esc(o)}"${o === current ? ' selected' : ''}>${esc(o)}</option>`)
    .join('');
  return `<option value="">— select —</option>` + opts;
}

// Sales channels: her Puppy marketplace accounts (archived ones, and an account of
// another type set before, only when already chosen), by name. Blank = sold
// directly. Only a marketplace's price has its fee in it (Payment Methods plan D8).
const isMarketplace = (a) => a?.account_type === 'marketplace';
function channelOptions(current) {
  const opts = ctx.accounts
    .filter((a) => (isMarketplace(a) && !a.is_archived) || a.id === current)
    .map((a) => {
      const rate = feeRate(a);
      return `<option value="${esc(a.id)}"${a.id === current ? ' selected' : ''}>${esc(a.name)}${rate ? ` (${esc(rateLabel(rate))})` : ''}${a.is_archived ? ' (archived)' : ''}</option>`;
    }).join('');
  return `<option value="">— sold directly —</option>` + opts;
}

// Payment service accounts for a "paid via" picker (archived ones only when chosen).
function paidViaOptions(current) {
  const opts = ctx.accounts
    .filter((a) => a.account_type === 'payment_service' && (!a.is_archived || a.id === current))
    .map((a) => {
      const rate = feeRate(a);
      return `<option value="${esc(a.id)}"${a.id === current ? ' selected' : ''}>${esc(a.name)}${rate ? ` (${esc(rateLabel(rate))})` : ''}${a.is_archived ? ' (archived)' : ''}</option>`;
    }).join('');
  return `<option value="">— not set —</option>` + opts;
}

// The fee fields of the edit form: channel and how each payment is taken (Pro),
// fee, passed-on flag, what she nets, and the price-to-net helper.
function feeFields(s) {
  const rate = channelRate(s);
  const estimated = estimatedFee(s);
  // The fee in the price, and the price that nets a set amount: only for a sale
  // through a marketplace (D8). A sale already marked keeps its box, shown as is.
  const viaMarketplace = isMarketplace(ctx.accountsById.get(s.sales_channel_account_id));
  const channel = editionFlags.accounts
    ? `${field('Sold through', `<select id="f-sales_channel_account_id">${channelOptions(s.sales_channel_account_id)}</select>`, { hint: 'A marketplace that handles the whole sale and keeps a fee (Good Dog…). Set its fee on the Accounts page.' })}
      ${field('Deposit paid via', `<select id="f-deposit_paid_via_account_id">${paidViaOptions(s.deposit_paid_via_account_id)}</select>`, { hint: 'The Payment service the deposit is paid through (Stripe, Zelle…).' })}
      ${field('Balance paid via', `<select id="f-balance_paid_via_account_id">${paidViaOptions(s.balance_paid_via_account_id)}</select>`, { hint: 'The rest of the price, transport, boarding and extra charges. Blank: the deposit\'s.' })}`
    : '';
  return `${channel}
      ${field('Processing fee', `<input id="f-processing_fee_amount" type="number" min="0" step="0.01" value="${esc(s.processing_fee_amount)}">`, { hint: estimated != null ? `Estimated ${fmtMoney(estimated)} from each payment's account rate. Change it to what was actually charged.` : 'What the marketplace or payment service kept of this sale.' })}
      <div class="field field-wide">
        ${viaMarketplace || s.fee_passed_to_buyer ? `<label class="check-inline"><input id="f-fee_passed_to_buyer" type="checkbox"${s.fee_passed_to_buyer ? ' checked' : ''}> My price there includes its fee</label>` : ''}
        <span class="field-hint" id="fee-net-line"></span>
      </div>
      ${viaMarketplace ? `<details class="field field-wide" id="net-helper">
        <summary>Work out a price that nets you a set amount</summary>
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:8px;">
          <span class="faint">Net</span>
          <input id="nh-net" type="number" min="0" step="0.01" placeholder="e.g. 3000" style="flex:1; min-width:90px;">
          <span class="faint">after</span>
          <input id="nh-percent" type="number" min="0" max="99.99" step="0.01" value="${esc(rate ? rate.percent : '')}" placeholder="%" style="flex:1; min-width:70px;">
          <span class="faint">% +  $</span>
          <input id="nh-fixed" type="number" min="0" step="0.01" value="${esc(rate ? rate.fixed : '')}" placeholder="fixed" style="flex:1; min-width:70px;">
          <button type="button" class="btn btn-sm" id="nh-apply" disabled>Set price</button>
        </div>
        <span class="field-hint" id="nh-preview">The fee is taken from the higher price, so adding the percentage on top isn't enough: at 6.25%, netting $3,000 takes a $3,200 price, not $3,187.50.</span>
      </details>` : ''}`;
}

// "Price after the fee" under the fee, live as the price or fee changes. Not "You
// net": what she nets also counts extras, a fee charged back and a credited
// application fee (the view's You net, from the ledger; review K10-10).
function updateNetLine() {
  const el = document.getElementById('fee-net-line');
  if (!el) return;
  const price = document.getElementById('f-price')?.value ?? '';
  const fee = document.getElementById('f-processing_fee_amount')?.value ?? '';
  el.textContent = price !== '' && fee !== '' && Number(fee) > 0
    ? `Price after the fee: ${fmtMoney(netOf(price, fee))} of the ${fmtMoney(price)} price.`
    : '';
}

function helperRate() {
  const v = (id) => document.getElementById(id)?.value ?? '';
  const rate = { percent: Number(v('nh-percent') || 0), fixed: Number(v('nh-fixed') || 0) };
  return isUsableRate(rate) ? rate : null;
}

function wireFeeFields() {
  const priceEl = document.getElementById('f-price');
  const feeEl = document.getElementById('f-processing_fee_amount');
  // A price or deposit change carries a still-suggested fee along with it.
  const follow = () => {
    if (feeEl && (feeEl.value === '' || Number(feeEl.value) === ctx.suggestedFee)) {
      const next = estimatedFee(readForm());
      feeEl.value = next ?? '';
      ctx.suggestedFee = next;
    }
    updateNetLine();
  };
  priceEl?.addEventListener('input', follow);
  document.getElementById('f-deposit_amount')?.addEventListener('input', follow);
  for (const id of ['f-deposit_paid_via_account_id', 'f-balance_paid_via_account_id']) {
    document.getElementById(id)?.addEventListener('change', () => {
      ctx.draft = readForm();
      applySuggestedFee();
      renderEdit();
    });
  }
  feeEl?.addEventListener('input', updateNetLine);
  document.getElementById('f-sales_channel_account_id')?.addEventListener('change', (e) => {
    ctx.draft = readForm();
    const account = ctx.accountsById.get(e.target.value);
    if (account) ctx.draft.fee_passed_to_buyer = isMarketplace(account) && !!account.fee_passed_to_buyer_default;
    applySuggestedFee();
    renderEdit();
  });
  const preview = document.getElementById('nh-preview');
  const apply = document.getElementById('nh-apply');
  const onHelper = () => {
    const rate = helperRate();
    const price = rate ? priceToNet(document.getElementById('nh-net').value, rate) : null;
    apply.disabled = price == null;
    if (price != null) {
      const fee = processingFee(price, rate);
      preview.textContent = `Price ${fmtMoney(price)} · fee ${fmtMoney(fee)} · you net ${fmtMoney(netOf(price, fee))}.`;
    }
  };
  ['nh-net', 'nh-percent', 'nh-fixed'].forEach((id) => document.getElementById(id)?.addEventListener('input', onHelper));
  apply?.addEventListener('click', () => {
    const rate = helperRate();
    const price = rate ? priceToNet(document.getElementById('nh-net').value, rate) : null;
    if (price == null) return;
    ctx.draft = readForm();
    ctx.draft.price = price;
    ctx.draft.processing_fee_amount = processingFee(price, rate);
    ctx.draft.fee_passed_to_buyer = true;
    ctx.suggestedFee = ctx.draft.processing_fee_amount;
    renderEdit();
  });
  updateNetLine();
}

// --- Extra charges (Pro, §21.2) ------------------------------------------------
// Photo packages, a payment fee charged back…: one invoice line each, paid with
// the balance. The price list is the sale's kennel's (the dog's, for a new sale);
// with neither known, every own kennel's.
function priceKennel(draft = ctx.draft) {
  const own = (id) => ctx.kennels.find((k) => k.id === id);
  return own(draft.kennel_id) || own(ctx.dogsById.get(draft.dog_id)?.kennel_id) || null;
}

function priceList(draft = ctx.draft) {
  const kennel = priceKennel(draft);
  if (kennel) return kennelChargeList(kennel);
  const seen = new Set();
  return ctx.kennels.flatMap(kennelChargeList).filter((x) => {
    const k = `${x.label}|${x.amount}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

function extraChargesField(s) {
  if (!editionFlags.extraCharges) return '';
  const rows = (Array.isArray(s.extra_charges) ? s.extra_charges : []).map((x) => `
    <div class="xc-row" data-xc-id="${esc(x.id)}" style="display:flex; gap:8px; align-items:center; margin-bottom:6px;">
      <input class="xc-label" type="text" value="${esc(x.label)}" placeholder="e.g. Gold photo package" style="flex:2; min-width:120px;">
      <input class="xc-amount" type="number" min="0" step="0.01" value="${esc(x.amount)}" placeholder="$" style="flex:1; min-width:80px;">
      <label class="check-inline" style="gap:4px; white-space:nowrap;" title="The work is finished (a backed-out family still owes it)"><input type="checkbox" class="xc-done"${x.completed_date ? ' checked' : ''}> Done</label>
      <button type="button" class="btn btn-sm" data-xc-remove aria-label="Remove">✕</button>
    </div>${stepsHtml(x)}`).join('');
  const presets = priceList(s);
  return `<div class="field field-wide">
      <label>Extra charges</label>
      <div id="xc-rows">${rows}</div>
      <select id="xc-add" style="max-width:320px;">
        <option value="">+ Add an extra charge…</option>
        ${groupedChargeList(presets).map(({ group, items }) => {
          const opts = items.map((p) => `<option value="${esc(p.id)}">${esc(p.label)} (${esc(fmtMoney(p.amount))})</option>`).join('');
          return group ? `<optgroup label="${esc(group)}">${opts}</optgroup>` : opts;
        }).join('')}
        <option value="custom">Something else…</option>
      </select>
      <span class="field-hint">Each prints as its own line on the invoice, paid with the balance unless it has a payment plan (set on the Kennel page's Extra charges price list, where you keep your usual ones). Changing an amount changes its payments still to come; a payment already made keeps its amount.</span>
    </div>`;
}

// An extra's payment plan steps (Family Requests plan §3.1): each with its share,
// when it's due and the day it was paid. A step's date she leaves blank reads live
// (before pickup, with the balance).
function stepsHtml(x) {
  if (!Array.isArray(x.payments) || !x.payments.length) return '';
  const steps = cleanSteps(x.payments, Number(x.amount) || 0) || [];
  const when = (st) => st.due_date ? `due ${fmtDate(st.due_date)}` : st.due === 'before_pickup' ? `due ${st.n || 0} day${st.n === 1 ? '' : 's'} before pickup` : 'due with the balance';
  return `<div class="xc-steps" data-xc-for="${esc(x.id)}" style="margin:-2px 0 8px 12px; font-size:0.92em;">
    ${steps.map((st) => `<div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:4px;">
      <span>${esc(`${st.percent}% · ${fmtMoney(st.amount)} · ${when(st)}`)}</span>
      <label class="check-inline" style="gap:4px; white-space:nowrap;">Paid on <input type="date" class="xc-paid" data-step="${esc(st.id)}" value="${esc(st.paid_date || '')}"></label>
    </div>`).join('')}
  </div>`;
}

function readExtraChargeRows() {
  const prior = new Map((Array.isArray(ctx.draft.extra_charges) ? ctx.draft.extra_charges : []).map((x) => [x.id, x]));
  return [...document.querySelectorAll('#xc-rows .xc-row')].map((el) => {
    const row = { ...prior.get(el.dataset.xcId), id: el.dataset.xcId, label: el.querySelector('.xc-label').value, amount: el.querySelector('.xc-amount').value };
    // Done (Family Requests plan §7.2): the day she ticked it, kept while it stays ticked.
    const done = el.querySelector('.xc-done')?.checked;
    if (done) row.completed_date = row.completed_date || todayYMD();
    else delete row.completed_date;
    const box = document.querySelector(`#xc-rows .xc-steps[data-xc-for="${CSS.escape(el.dataset.xcId)}"]`);
    if (box && Array.isArray(row.payments)) {
      row.payments = row.payments.map((st) => {
        const input = box.querySelector(`.xc-paid[data-step="${CSS.escape(st.id)}"]`);
        return input ? stepWithPaidDate(st, input.value) : st;
      });
    }
    return row;
  });
}

function wireExtraCharges() {
  document.getElementById('xc-add')?.addEventListener('change', (e) => {
    const choice = e.target.value;
    if (!choice) return;
    ctx.draft = readForm();
    const preset = priceList().find((p) => p.id === choice) || null;
    // From the price list: where it came from, and its payment plan as dated steps.
    const kennel = priceKennel();
    const charge = preset
      ? chargeFromPriceList(preset, { groups: kennelChargeGroups(kennel), approvalDate: todayYMD(), birthDate: ctx.dogsById.get(ctx.draft.dog_id)?.date_of_birth || null, openDays: businessDays(waitlistConfig(kennel)) })
      : newExtraCharge();
    ctx.draft.extra_charges = [...ctx.draft.extra_charges, charge];
    renderEdit();
    const labels = document.querySelectorAll('#xc-rows .xc-label');
    if (!preset) labels[labels.length - 1]?.focus();
  });
  document.getElementById('xc-rows')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-xc-remove]')?.closest('.xc-row');
    if (!row) return;
    ctx.draft = readForm();
    ctx.draft.extra_charges = ctx.draft.extra_charges.filter((x) => x.id !== row.dataset.xcId);
    renderEdit();
  });
}

// After a save: the deposit was paid through an account set to charge its fee back
// (Account.fee_charge_back), so offer to add that fee to the balance as an extra
// charge. Asked once, when it first applies: a sale that already qualified before
// this save (she said no then) isn't asked again.
async function offerDepositFeeChargeBack(saved, before) {
  if (!editionFlags.extraCharges) return saved;
  const offerFor = (s) => s && depositFeeChargeBack(s, ctx.accountsById.get(s.deposit_paid_via_account_id), depositPaid(s));
  const offer = offerFor(saved);
  if (!offer || offerFor(before)) return saved;
  const ok = await confirmModal({
    title: `Add the ${offer.label.replace(/ fee$/, '')} fee to the balance?`,
    message: `The deposit was paid through ${ctx.accountsById.get(saved.deposit_paid_via_account_id)?.name || 'an account'}, which took about ${fmtMoney(offer.amount)}. Add "${offer.label}" (${fmtMoney(offer.amount)}) as an extra charge? Fees charged back are collected with the final payment. You can change or remove it on the sale.`,
    confirmLabel: 'Add it', cancelLabel: 'Skip'
  });
  if (!ok) return saved;
  const extra_charges = [...saleExtraCharges(saved), { id: crypto.randomUUID(), ...offer }];
  return saleRepo.update(saved.id, { extra_charges });
}

// --- Read-only view --------------------------------------------------------
function row(label, valueHtml) {
  return `<dt>${esc(label)}</dt><dd>${valueHtml || '<span class="faint">—</span>'}</dd>`;
}

function money(v) {
  return v != null && v !== '' ? `$${Number(v).toFixed(2)}` : '';
}

// You net (review K10-10): shown with a processing fee or a refund, from the ledger
// (incomeView.getSaleNet), so it's what Financials counts for this sale.
function showsNet(s) {
  return (s.processing_fee_amount != null && s.processing_fee_amount !== '') || (canRecordRefund(s) && Number(s.refund_amount) > 0);
}
let netDraw = 0;
async function fillNet(s) {
  const draw = ++netDraw;
  const net = await getSaleNet(s.id).catch(() => null);
  const el = document.getElementById('sale-net');
  if (draw !== netDraw || !el) return;
  el.className = '';
  el.innerHTML = net == null ? '<span class="faint">—</span>'
    : `${esc(fmtMoney(net))} <span class="faint">after fees and refunds, with extras and any application fee credited to it</span>`;
}

function renderView() {
  const s = ctx.original;
  els.body.innerHTML = `
    <dl class="dl-meta" style="margin-top:14px;">
      ${row('Dog', dogRefHtml(s.dog_id, dogName(s.dog_id) || '—', ctx.dogsById.get(s.dog_id)?.is_archived))}
      ${row('Buyer', editionFlags.contactsSection
        ? `<a href="contact.html?id=${encodeURIComponent(s.buyer_contact_id)}">${esc(contactName(s.buyer_contact_id) || '—')}</a>`
        : esc(contactName(s.buyer_contact_id) || '—'))}
      ${row('Registration', badge(REGISTRATION_TYPE, s.registration_type))}
      ${row('Status', badge(SALE_STATUS, s.status))}
      ${s.end_reason ? row('Why it ended', esc(descriptor(SALE_END_REASON, s.end_reason).label)) : ''}
      ${s.end_note ? row('About it', esc(s.end_note).replace(/\n/g, '<br>')) : ''}
      ${canRecordRefund(s) && Number(s.refund_amount) > 0 ? row('Refunded', `${esc(money(s.refund_amount))}${s.refund_date ? ` <span class="muted">on ${esc(fmtDate(s.refund_date))}</span>` : ''}`) : ''}
      ${row('Price', `${esc(money(s.price))}${coverPriceNote(s)}`)}
      ${coverRow(s)}
      ${editionFlags.accounts && s.sales_channel_account_id ? row('Sold through', esc(ctx.accountsById.get(s.sales_channel_account_id)?.name || '—')) : ''}
      ${editionFlags.accounts && s.deposit_paid_via_account_id ? row('Deposit paid via', esc(ctx.accountsById.get(s.deposit_paid_via_account_id)?.name || '—')) : ''}
      ${editionFlags.accounts && s.balance_paid_via_account_id ? row('Balance paid via', esc(ctx.accountsById.get(s.balance_paid_via_account_id)?.name || '—')) : ''}
      ${editionFlags.accounts && s.payment_link_url ? row('Payment link', `<a href="${esc(s.payment_link_url)}" target="_blank" rel="noopener noreferrer">One-time Stripe link</a>
        <span class="muted">· ${esc(s.payment_link_component === 'deposit' ? 'deposit' : 'balance')}${s.payment_link_amount != null ? ` ${esc(fmtMoney(s.payment_link_amount))}` : ''}${s.payment_link_date ? ` · made ${esc(fmtDate(s.payment_link_date))}` : ''} · not paid yet</span>
        <button type="button" class="btn btn-sm" data-pl-copy>Copy</button> <button type="button" class="btn btn-sm" data-pl-check>Check now</button>`) : ''}
      ${s.processing_fee_amount != null && s.processing_fee_amount !== '' ? row('Processing fee', `${esc(money(s.processing_fee_amount))}${s.fee_passed_to_buyer ? ' <span class="muted">(passed to the buyer in the price)</span>' : ''}`) : ''}
      ${showsNet(s) ? row('You net', '<span id="sale-net" class="faint">…</span>') : ''}
      ${row('Deposit amount', esc(money(s.deposit_amount)))}
      ${row('Transport fee', esc(money(s.transport_fee)))}
      ${row('Deferred pickup boarding', s.deferred_boarding_amount != null && s.deferred_boarding_amount !== '' ? `${esc(money(s.deferred_boarding_amount))}${s.deferred_boarding_frequency ? ` per ${esc(s.deferred_boarding_frequency)}` : ''}${s.deferred_boarding_duration_days ? ` × ${esc(s.deferred_boarding_duration_days)}` : ''}` : '')}
      ${saleExtraCharges(s).length ? row('Extra charges', saleExtraCharges(s).map((x) => `${esc(x.label)} <span class="muted">${esc(money(x.amount))}</span>${(x.payments || []).map((st) => `<br><span class="faint" style="margin-left:12px;">${esc(`${st.percent}% · ${money(st.amount)}`)} · ${st.paid_date ? `paid ${esc(fmtDate(st.paid_date))}` : st.due_date ? `due ${esc(fmtDate(st.due_date))}` : st.due === 'before_pickup' ? `due ${st.n || 0} days before pickup` : 'due with the balance'}</span>`).join('')}`).join('<br>')) : ''}
      ${row('Sale date', s.sale_date ? esc(fmtDate(s.sale_date)) : '')}
      ${s.status === 'deposit_pending' && depositDueOf(s) ? row('Deposit due', `${esc(fmtDate(depositDueOf(s)))}${isDepositOverdue(s, todayYMD()) ? ' <span class="badge badge-red">Deposit overdue</span>' : ''}`) : ''}
      ${row('Deposit date', s.deposit_date ? esc(fmtDate(s.deposit_date)) : '')}
      ${hasSchedule(s)
        ? row('Final payment due', (finalDueDate(ctx.statement) || s.balance_due_date) ? `${esc(fmtDate(finalDueDate(ctx.statement) || s.balance_due_date))} <span class="faint">(payment schedule)</span>` : '<span class="faint">Not known yet (payment schedule)</span>')
        : row('Balance due date', s.balance_due_date ? esc(fmtDate(s.balance_due_date)) : '')}
      ${row('Balance paid date', s.balance_paid_date ? esc(fmtDate(s.balance_paid_date)) : '')}
      ${row('Lead source', esc(s.lead_source))}
      ${editionFlags.contactsSection ? row('Referred by', s.referred_by_contact_id
        ? `<a href="contact.html?id=${encodeURIComponent(s.referred_by_contact_id)}">${esc(contactName(s.referred_by_contact_id) || '—')}</a>`
        : '') : ''}
      ${row('Notes', s.notes ? esc(s.notes).replace(/\n/g, '<br>') : '')}
    </dl>`;
  if (showsNet(s)) fillNet(s);
}

// --- Edit form ---------------------------------------------------------

// Why a voided or returned sale ended (vocab SALE_END_REASON): required for those
// two statuses, and hidden for every other. Voided = it fell through on your side
// (the pup died or can't be sold); Cancelled = the buyer backed out; Returned = the
// pup came back after going home.
function endReasonFields(s) {
  const reasons = saleEndReasonsFor(s.status);
  if (!reasons.length) return '';
  const hint = s.status === 'voided'
    ? 'Voided: the sale fell through on your side, not the buyer\'s. Nothing on it counts as income. (A buyer backing out is Cancelled.)'
    : 'Returned: the pup came back after going home.';
  return `${field('Why it ended', `<select id="f-end_reason">${vocabOptions(reasons, s.end_reason, 'Select…')}</select>`, { required: true, hint })}
      ${field('About it', `<input id="f-end_note" type="text" value="${esc(s.end_note)}" placeholder="e.g. what the vet found">`)}`;
}

// A refund on a sale that ended and kept money (review K10-11; vocab.canRecordRefund):
// Returned for the buyer's choice or another reason, or Cancelled. It comes off the
// sale's income on its date. A voided sale or a health return counts nothing, so
// there's nothing to refund from.
function refundFields(s) {
  if (!canRecordRefund(s)) return '';
  return `${field('Refunded', `<input id="f-refund_amount" type="number" min="0" step="0.01" value="${esc(s.refund_amount ?? '')}">`, { hint: 'What you gave back of what they paid. It comes off this sale\'s income on the refund date.' })}
      ${field('Refund date', `<input id="f-refund_date" type="date" value="${esc(s.refund_date ?? '')}">`)}`;
}
// The chosen buyer against her do-not-sell list (K7-9): only a warning, as everywhere.
function buyerDoNotSellText(contactId) {
  const c = contactId ? ctx.contactsById.get(contactId) : null;
  if (!c || !ctx.doNotSell.length) return '';
  return doNotSellWarning(doNotSellMatches({ name: c.name, email: c.email, phone: c.phone }, ctx.doNotSell, { contactId: c.id }));
}
function buyerDoNotSellHtml(contactId) {
  const warn = buyerDoNotSellText(contactId);
  return warn ? `<div class="inline-warn field-wide" role="status">${esc(/[.!?]$/.test(warn) ? warn : `${warn}.`)} You can still record the sale.</div>` : '';
}

// "Also set the pup's registration" when the sale's differs from the pup's intended
// one (Unified Sale plan §2.2), on a new sale or a changed pup.
function setRegistrationHtml(s) {
  const dog = ctx.dogsById.get(s.dog_id);
  if (!dog || !s.registration_type || s.registration_type === (dog.intended_registration || '')) return '';
  if (ctx.mode !== 'new' && dog.id === ctx.original?.dog_id) return '';
  const label = descriptor(REGISTRATION_TYPE, s.registration_type)?.label || s.registration_type;
  return `<label class="check-inline" style="display:block;margin-top:6px;"><input id="f-set-dog-registration" type="checkbox"${s.set_dog_registration ? ' checked' : ''}> Also set ${esc(dog.call_name)}'s intended registration to ${esc(label)}</label>`;
}

function field(label, inner, { required = false, hint = '', wide = false } = {}) {
  return `<div class="field${wide ? ' field-wide' : ''}">
    <label>${esc(label)}${required ? ' <span class="req">*</span>' : ''}</label>
    ${inner}
    ${hint ? `<span class="field-hint">${esc(hint)}</span>` : ''}
  </div>`;
}

function renderEdit() {
  const s = ctx.draft;
  const sourceList = ctx.leadSources.map((v) => `<option value="${esc(v)}"></option>`).join('');
  els.body.innerHTML = `
    <div class="form-grid" id="sale-form" style="margin-top:14px;">
      ${field('Dog', `<select id="f-dog_id">${dogOptions(s.dog_id)}</select>`, { required: true })}
      ${field('Buyer', `<select id="f-buyer_contact_id">${buyerOptions(s)}</select>`, { required: true })}
      ${buyerDoNotSellHtml(s.buyer_contact_id)}
      ${familyHtml(s)}
      <div id="sale-checks" class="field-wide" style="display:contents;">${saleChecksHtml(s)}</div>
      ${field('Registration', `<select id="f-registration_type">${vocabOptions(REGISTRATION_TYPE, s.registration_type, 'Select…')}</select>${setRegistrationHtml(s)}`, { required: true, hint: 'Full adds the litter\'s Full-registration surcharge to a prefilled price.' })}
      ${field('Status', `<select id="f-status">${vocabOptions(SALE_STATUS, s.status, 'Select…')}</select>`, { required: true })}
      ${endReasonFields(s)}
      ${refundFields(s)}
      ${field('Price', `<input id="f-price" type="number" min="0" step="0.01" value="${esc(s.price)}">`)}
      ${feeFields(s)}
      ${field('Deposit amount', `<input id="f-deposit_amount" type="number" min="0" step="0.01" value="${esc(s.deposit_amount)}">`)}
      ${field('Transport fee', `<input id="f-transport_fee" type="number" min="0" step="0.01" value="${esc(s.transport_fee)}">`)}
      ${field('Deferred pickup boarding', `<div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <input id="f-deferred_boarding_amount" type="number" min="0" step="0.01" value="${esc(s.deferred_boarding_amount)}" style="flex:1; min-width:90px;">
          <span class="faint">per</span>
          <select id="f-deferred_boarding_frequency" style="flex:1; min-width:90px;">${frequencyOptions(s.deferred_boarding_frequency)}</select>
          <span class="faint">×</span>
          <input id="f-deferred_boarding_duration_days" type="text" placeholder="count" value="${esc(s.deferred_boarding_duration_days)}" style="flex:1; min-width:70px;">
        </div>`, { hint: 'A boarding rate for a buyer who delayed pickup — the count is the number of frequency units (e.g. 2 = 2 weeks). A plain rate, not a Financials cost.' })}
      ${extraChargesField(s)}
      ${field('Sale date', `<input id="f-sale_date" type="date" value="${esc(s.sale_date)}">`)}
      ${s.status === 'deposit_pending' && !isTurnPickSale(ctx.original) && draftFamily(s)?.path !== 'turn' ? `<div id="deposit-due-field" style="display:contents;">${field('Deposit due', `<input id="f-deposit_due_date" type="date" value="${esc(depositDueOf(s) || '')}">`, { hint: 'When the deposit is due, if it isn\'t in yet. Today tells you if it\'s late.' })}</div>` : ''}
      ${field('Deposit date', `<input id="f-deposit_date" type="date" value="${esc(s.deposit_date)}">`)}
      ${hasSchedule(s)
        ? field('Final payment due', `<div style="padding:8px 0;">${(finalDueDate(ctx.statement) || s.balance_due_date) ? esc(fmtDate(finalDueDate(ctx.statement) || s.balance_due_date)) : 'Not known yet'}</div>`, { hint: 'This sale has a payment schedule: change its dates with Edit the schedule, under Payments.' })
        : field('Balance due date', `<input id="f-balance_due_date" type="date" value="${esc(s.balance_due_date)}">`)}
      ${field('Balance paid date', `<input id="f-balance_paid_date" type="date" value="${esc(s.balance_paid_date)}">`)}
      ${field('Lead source', `<input id="f-lead_source" type="text" list="lead-source-list" value="${esc(s.lead_source)}"><datalist id="lead-source-list">${sourceList}</datalist>`, { hint: 'How this specific sale came in. Prefills from the buyer, but may differ.' })}
      ${editionFlags.contactsSection ? field('Referred by', `<select id="f-referred_by_contact_id">${contactOptions(s.referred_by_contact_id)}</select>`, { hint: 'The contact who referred this buyer. Tags them as a Buyer referrer automatically.' }) : ''}
      ${editionFlags.includeArchivedToggles ? `<div class="field field-wide">
        <label class="check-inline"><input id="picker-archived" type="checkbox"${ctx.pickerArchived ? ' checked' : ''}> Include archived dogs/contacts in the pickers above</label>
      </div>` : ''}
      ${isScoped() ? `<div class="field field-wide">
        <label class="check-inline"><input id="picker-all-kennels" type="checkbox"${ctx.pickerAllKennels ? ' checked' : ''}> Show dogs from all my kennels</label>
        <span class="field-hint">Off by default while a kennel is active. The sale is filed under the kennel of the dog you pick.</span>
      </div>` : ''}
      ${field('Notes', `<textarea id="f-notes">${esc(s.notes)}</textarea>`, { wide: true })}
    </div>`;

  wireFeeFields();
  wireExtraCharges();
  document.getElementById('picker-archived')?.addEventListener('change', (e) => {
    ctx.draft = readForm();
    ctx.pickerArchived = e.target.checked;
    renderEdit();
  });
  document.getElementById('picker-all-kennels')?.addEventListener('change', (e) => {
    ctx.draft = readForm();
    ctx.pickerAllKennels = e.target.checked;
    renderEdit();
  });
  // Voided/Returned need a reason; the reason and refund fields come and go with the
  // status (and the refund with the reason: a health return has none).
  document.getElementById('f-status').addEventListener('change', () => {
    ctx.draft = readForm();
    renderEdit();
  });
  document.getElementById('f-end_reason')?.addEventListener('change', () => {
    ctx.draft = readForm();
    renderEdit();
  });
  // Prefilling price/deposit_amount from the selected dog's litter (only when
  // those fields are still empty, so it never clobbers a deliberate entry).
  document.getElementById('f-dog_id').addEventListener('change', () => {
    ctx.draft = readForm();
    applyExpectedPricing();
    applySuggestedFee();
    renderEdit();
  });
  // A registration change asks whether the price follows (decided 2026-10-11):
  // the Full surcharge comes or goes on top of the price as it stands, so a
  // discount she gave stays (saleDefaults.priceForRegistrationChange).
  document.getElementById('f-registration_type').addEventListener('change', async () => {
    const was = ctx.draft.registration_type;
    ctx.draft = readForm();
    const dog = ctx.dogsById.get(ctx.draft.dog_id);
    const litter = dog && dog.litter_id ? ctx.littersById.get(dog.litter_id) : null;
    if (litter) {
      const change = priceForRegistrationChange(dog, litter, ctx.draft.price, was, ctx.draft.registration_type);
      const price = await askRegistrationPrice(change, was, ctx.draft.registration_type);
      if (price != null) ctx.draft.price = price;
      // The deposit follows the Full deposit surcharge while it's still the expected one.
      const deposit = depositForRegistrationChange(dog, litter, { ...ctx.draft, status: ctx.draft.status }, was, ctx.draft.registration_type);
      if (deposit != null) ctx.draft.deposit_amount = deposit;
    }
    applySuggestedFee();
    renderEdit();
  });
  // Prefilling lead_source from the buyer's first_contact_source (only when
  // lead_source is still empty, so it never clobbers a deliberate choice) —
  // Stage4 Revision v2 §3.
  document.getElementById('f-buyer_contact_id').addEventListener('change', (e) => {
    ctx.draft = readForm();
    // A family on her list starts with their answer window as the deposit due date,
    // replacing one the form filled in, never one she typed.
    if (ctx.buyers && (!ctx.draft.deposit_due_date || ctx.draft.deposit_due_date === ctx.autoDue)) {
      ctx.autoDue = ctx.buyers.mod.familyDepositDue(draftFamily(), ctx.buyers.refs, todayYMD());
      ctx.draft.deposit_due_date = ctx.autoDue;
    }
    const c = ctx.contactsById.get(e.target.value);
    if (c && c.first_contact_source && !ctx.draft.lead_source) {
      ctx.draft.lead_source = c.first_contact_source;
    }
    renderEdit();
  });
  const onNewContact = (contact) => {
    ctx.allContacts.push(contact);
    ctx.contactsById.set(contact.id, contact);
  };
  attachNewContactButton(document.getElementById('f-buyer_contact_id'), { onCreated: onNewContact });
  const referredByEl = document.getElementById('f-referred_by_contact_id');
  if (referredByEl) attachNewContactButton(referredByEl, { onCreated: onNewContact });
}

// The Buyer value: a contact, or `entry:<id>` (an applicant with no contact yet). A
// new sale's buyer who is a family on her list carries entry_id (never saved).
function readBuyer(v) {
  if (ctx.mode !== 'new' || !ctx.buyers) return { buyer_contact_id: v || '' };
  if (v && v.startsWith('entry:')) return { buyer_contact_id: '', entry_id: v.slice(6) };
  return { buyer_contact_id: v || '', entry_id: ctx.buyers.mod.familyFor(ctx.buyers.refs, v)?.entry.id || null };
}

function readForm() {
  const val = (id) => document.getElementById(id)?.value ?? '';
  return {
    ...ctx.draft,
    dog_id: val('f-dog_id') || '',
    ...readBuyer(val('f-buyer_contact_id')),
    update_answers: !!document.getElementById('f-update-answers')?.checked,
    registration_type: val('f-registration_type'),
    status: val('f-status'),
    sale_date: val('f-sale_date'),
    price: val('f-price'),
    deposit_amount: val('f-deposit_amount'),
    deposit_date: val('f-deposit_date'),
    // Shown while the deposit is pending; otherwise kept as it was.
    deposit_due_date: document.getElementById('f-deposit_due_date') ? val('f-deposit_due_date') || null : (ctx.draft.deposit_due_date || null),
    set_dog_registration: !!document.getElementById('f-set-dog-registration')?.checked,
    // With a payment schedule the box isn't shown (its dates are the schedule's): keep it.
    balance_due_date: document.getElementById('f-balance_due_date') ? val('f-balance_due_date') : (ctx.draft.balance_due_date || ''),
    balance_paid_date: val('f-balance_paid_date'),
    transport_fee: val('f-transport_fee'),
    deferred_boarding_amount: val('f-deferred_boarding_amount'),
    deferred_boarding_frequency: val('f-deferred_boarding_frequency'),
    deferred_boarding_duration_days: val('f-deferred_boarding_duration_days').trim(),
    lead_source: val('f-lead_source').trim(),
    referred_by_contact_id: val('f-referred_by_contact_id') || null,
    end_reason: val('f-end_reason') || null,
    end_note: val('f-end_note').trim() || null,
    // Hidden when the sale can't carry one: kept as it was (the repo clears it off a
    // sale that isn't returned or cancelled).
    refund_amount: document.getElementById('f-refund_amount') ? val('f-refund_amount') : (ctx.draft.refund_amount ?? ''),
    refund_date: document.getElementById('f-refund_date') ? val('f-refund_date') || null : (ctx.draft.refund_date || null),
    // Lite has no channel picker: a channel set elsewhere is kept as it was.
    sales_channel_account_id: document.getElementById('f-sales_channel_account_id')
      ? val('f-sales_channel_account_id') || null
      : ctx.draft.sales_channel_account_id || null,
    // How each payment is taken (Pro); Lite keeps whatever was set elsewhere.
    deposit_paid_via_account_id: document.getElementById('f-deposit_paid_via_account_id')
      ? val('f-deposit_paid_via_account_id') || null
      : ctx.draft.deposit_paid_via_account_id || null,
    balance_paid_via_account_id: document.getElementById('f-balance_paid_via_account_id')
      ? val('f-balance_paid_via_account_id') || null
      : ctx.draft.balance_paid_via_account_id || null,
    processing_fee_amount: val('f-processing_fee_amount'),
    fee_passed_to_buyer: !!document.getElementById('f-fee_passed_to_buyer')?.checked,
    // Extra charges (Pro); Lite keeps whatever was set elsewhere.
    extra_charges: document.getElementById('xc-rows')
      ? readExtraChargeRows()
      : (Array.isArray(ctx.draft.extra_charges) ? ctx.draft.extra_charges : []),
    notes: val('f-notes')
  };
}

// Empty numeric strings become null.
function normalizeMoney(candidate) {
  for (const k of ['price', 'deposit_amount', 'transport_fee', 'deferred_boarding_amount', 'processing_fee_amount', 'refund_amount']) {
    candidate[k] = candidate[k] === '' || candidate[k] == null ? null : Number(candidate[k]);
  }
  // Duration is a free-text field (e.g. "10-14"), not a number — only the
  // empty-string-to-null normalization applies.
  candidate.deferred_boarding_duration_days = candidate.deferred_boarding_duration_days || null;
  return candidate;
}

// --- Actions -------------------------------------------------------------
function renderProfileActions() {
  if (ctx.mode === 'view') {
    els.profileActions.innerHTML = `<button class="btn btn-sm" id="btn-edit">Edit</button>`;
    document.getElementById('btn-edit').onclick = enterEdit;
  } else {
    els.profileActions.innerHTML = `
      <button class="btn btn-primary btn-sm" id="btn-save">Save</button>
      <button class="btn btn-sm" id="btn-cancel">Cancel</button>`;
    document.getElementById('btn-save').onclick = save;
    document.getElementById('btn-cancel').onclick = cancel;
  }
}

async function renderHeaderActions() {
  els.headerActions.innerHTML = '';
  showDeleteBlockers(els.headerActions, []);
  if (ctx.mode === 'new' || !ctx.original) return;
  const s = ctx.original;
  const archiveLabel = s.is_archived ? 'Unarchive' : 'Archive';
  const blockers = await saleRepo.getDeleteBlockers(s.id);
  showDeleteBlockers(els.headerActions, blockers, {
    linked: { table: 'sales', id: s.id, onDone: () => { location.href = 'sales.html'; } },
    what: 'this sale'
  });
  const delTitle = blockers.length
    ? 'Still in use: see the note below'
    : 'Permanently delete this record.';
  const puppyRecordBtn = editionFlags.puppyRecord
    ? `<a class="btn btn-sm" id="btn-puppy-record" href="puppy-record.html?sale=${encodeURIComponent(s.id)}">Puppy Record (PDF)</a>`
    : '';
  // Invoice / Receipt for THIS sale without a trip to Financials (Pro-only, like
  // the Financials generator it opens; Lite never loads the module).
  const invoiceBtn = editionFlags.invoicing
    ? '<button class="btn btn-sm" id="btn-invoice">Invoice / Receipt</button>'
    : '';
  // Her own payment link (Integrations plan §4, Pro: it lives on an Account),
  // while the sale is still open.
  const payBtn = editionFlags.accounts && isOpenSale(s)
    ? '<button class="btn btn-sm" id="btn-pay-link">Send payment link</button>'
    : '';
  // A family page without the list (E3, Pro with the waitlist): her link to this sale's
  // family page, or the way to give them one.
  const famPage = editionFlags.waitlist ? await familyPageFor(s) : null;
  const famBtn = famPage?.entry
    ? `<a class="btn btn-sm" href="waitlist-entry.html?id=${encodeURIComponent(famPage.entry.id)}">${famPage.entry.off_list ? 'Family page' : 'Waitlist family'}</a>`
    : famPage?.can ? '<button class="btn btn-sm" id="btn-family-page" title="Their own status page (pickup times, extras, the puppy portal link, your messages) without being on the waitlist">Give this family a status page</button>' : '';
  // Her puppy portal before the contract is signed (Pro with a KennelPort website
  // whose portal is on): Start it now, or say it was started.
  const early = editionFlags.websiteLink
    ? earlyPortalState({ kennel: await kennelRepo.getById(s.kennel_id), sale: s, contracts: await contractRepo.getBySale(s.id) })
    : null;
  const earlyBtn = early === 'offer'
    ? '<button class="btn btn-sm" id="btn-portal-early" title="Their puppy portal before the contract is signed; its signed date fills in once it is">Start puppy portal now</button>'
    : early === 'started' ? `<span class="badge badge-blue" title="Started ${esc(fmtDate(s.portal_early_on))}. The contract's signed date fills in once it's signed.">Puppy portal started early</span>` : '';
  els.headerActions.innerHTML = `
    ${earlyBtn}
    ${famBtn}
    ${payBtn}
    ${invoiceBtn}
    ${puppyRecordBtn}
    <button class="btn btn-sm" id="btn-archive">${archiveLabel}</button>
    <button class="btn btn-danger btn-sm" id="btn-delete"${blockers.length ? ' disabled' : ''} title="${esc(delTitle)}">Delete</button>`;
  document.getElementById('btn-archive').onclick = toggleArchive;
  const inv = document.getElementById('btn-invoice');
  if (inv) {
    inv.onclick = async () => {
      try {
        const { openInvoiceGenerator } = await import('../assets/invoiceGenerator.js');
        await openInvoiceGenerator({ preselect: { source: 'sale', id: s.id } });
      } catch (err) { showError(err.message || String(err)); }
    };
  }
  const pay = document.getElementById('btn-pay-link');
  if (pay) {
    pay.onclick = async () => {
      clearError();
      try {
        const { openPaymentRequest } = await import('../assets/paymentRequestUI.js');
        // Paying through an account fills an empty Sold / paid through: show it.
        if (await openPaymentRequest({ saleId: s.id }) && ctx.mode === 'view') {
          ctx.original = await saleRepo.getById(s.id);
          renderAll();
        }
      } catch (err) { showError(err.message || String(err)); }
    };
  }
  const earlyEl = document.getElementById('btn-portal-early');
  if (earlyEl) {
    earlyEl.onclick = async () => {
      clearError();
      try {
        if (await startPortalEarly(s, { buyer: contactName(s.buyer_contact_id), pup: ctx.dogsById.get(s.dog_id)?.call_name })) {
          ctx.original = await saleRepo.getById(s.id);
          renderAll();
        }
      } catch (err) { showError(err.message || String(err)); }
    };
  }
  const fam = document.getElementById('btn-family-page');
  if (fam) {
    fam.onclick = async () => {
      clearError();
      try {
        const { addFamilyPage } = await import('../data/waitlistActions.js');
        const buyer = contactName(s.buyer_contact_id) || 'This family';
        const warn = ctx.doNotSell.length ? buyerDoNotSellText(s.buyer_contact_id) : '';
        if (!(await confirmModal({ title: 'Give this family a status page?', message: `This gives ${buyer} their own status page, with their pickup times, extras, the puppy portal link and your messages. They aren't put on the waitlist and show on no list.${warn ? `\n\n${warn}` : ''}\n\nPublish your list (Waitlist, Publish list) to make their link.`, confirmLabel: 'Make their page' }))) return;
        const entry = await addFamilyPage(s.id);
        location.href = `waitlist-entry.html?id=${encodeURIComponent(entry.id)}`;
      } catch (err) { showError(err.message || String(err)); }
    };
  }
  const del = document.getElementById('btn-delete');
  if (!blockers.length) del.onclick = doDelete;
}

// This sale's waitlist record (one claiming it), or whether it can be given a family
// page: { entry } | { can: true } | null.
async function familyPageFor(s) {
  const dog = ctx.dogsById.get(s.dog_id);
  const litter = dog?.litter_id ? ctx.littersById.get(dog.litter_id) : null;
  const kennelId = litter?.kennel_id || s.kennel_id || null;
  if (!kennelId) return null;
  const [{ waitlistEntryRepo }, { waitlistOfferRepo }, { familyPageBlocker }] = await Promise.all([
    import('../data/waitlistEntryRepo.js'), import('../data/waitlistOfferRepo.js'), import('../data/waitlistRules.js')
  ]);
  const [entries, offers] = await Promise.all([waitlistEntryRepo.getByKennel(kennelId), waitlistOfferRepo.getByKennel(kennelId)]);
  // Placed with this sale, buying it off their turn (side_entry_id), or picking it in
  // their turn: their page is a tap away.
  const pickEntry = offers.find((o) => !o.is_archived && o.outcome === 'open' && o.sale_id === s.id)?.entry_id;
  const entry = entries.find((e) => !e.is_archived && (e.placed_sale_id === s.id || e.id === s.side_entry_id || e.id === pickEntry));
  if (entry) return { entry };
  return familyPageBlocker(s, entries, offers) ? null : { can: true };
}

function showError(msg) {
  els.error.innerHTML = `<div class="inline-error">${esc(msg)}</div>`;
  els.error.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function clearError() { els.error.innerHTML = ''; }
// A friendly line in the same spot (not an error).
function showNotice(msg) {
  els.error.innerHTML = `<div class="inline-notice">${esc(msg)}</div>`;
}

function enterEdit() {
  clearError();
  ctx.mode = 'edit';
  ctx.draft = { ...ctx.original };
  ctx.suggestedFee = null; // a stored fee is hers: it never follows the price
  renderEdit();
  loadClaimRefs().then(() => { if (ctx.mode === 'edit') refreshSaleChecks(); }).catch(() => {});
  renderProfileActions();
  renderContractsSection();
  renderPaymentsSection();
}

// The checks block alone, so a reload of the claims never redraws the form.
function refreshSaleChecks() {
  if (isTurnPickSale(ctx.original)) document.getElementById('deposit-due-field')?.remove();
  const el = document.getElementById('sale-checks');
  if (el) el.innerHTML = saleChecksHtml(readForm());
}

function cancel() {
  clearError();
  if (ctx.mode === 'new') { location.href = 'sales.html'; return; }
  ctx.mode = 'view';
  renderView();
  renderProfileActions();
  renderContractsSection();
  renderPaymentsSection();
}

// Soft prompt on the Delivered transition (Enhancements Batch #7): offer to
// update the sold dog's ownership to reflect it has left the program.
// "External"/"Co-owned" are OWNERSHIP_TYPE values, not DOG_STATUS values — this
// edits dog.ownership_type (and, for External, may also set status to
// external_reference). Optional/warn-don't-block: the sale is already saved by
// the time this shows, and a skipped/failed update never blocks anything.
// Resolves once the modal is dismissed, so callers can sequence it.
function promptOwnershipUpdate(sale) {
  return new Promise((resolve) => {
    const dogLabel = dogName(sale.dog_id) || 'this dog';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h2 style="margin-top:0;">Sale delivered — update ${esc(dogLabel)}'s ownership?</h2>
      <div class="field">
        <label>Ownership</label>
        <select id="own-choice">
          <option value="">— leave unchanged —</option>
          <option value="external">External</option>
          <option value="co_owned">Co-owned</option>
        </select>
      </div>
      <div class="field" id="own-owner-field" hidden>
        <label>Owner</label>
        <select id="own-owner">${contactOptions(sale.buyer_contact_id)}</select>
      </div>
      <div class="field" id="own-stage-field">
        <label>What is ${esc(dogLabel)} now?</label>
        <select id="own-stage">
          <option value="">Leave as Puppy</option>
          <option value="pet_home">Pet home</option>
          <option value="active_breeding">Active breeding (breeding rights kept)</option>
        </select>
        <span class="field-hint">Still on your records, so ${esc(dogLabel)} moves to that list. A Puppy is asked again six months after going home.</span>
      </div>
      <div id="own-error"></div>
      <div class="form-actions">
        <button class="btn btn-primary" id="own-confirm">Confirm</button>
        <button class="btn" id="own-skip">Skip</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const close = () => { overlay.remove(); resolve(); };
    overlay.querySelector('#own-skip').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    const choiceSelect = overlay.querySelector('#own-choice');
    const ownerField = overlay.querySelector('#own-owner-field');
    // Owner is the single owner_contact_id field, which only applies to
    // External — Co-owned adds the buyer to co_owner_contact_ids instead
    // (handled below without needing a picker; owner_contact_id there stays
    // whoever it already was, typically the breeder).
    // The life stage (review K9-7): asked whenever the pup stays on her records
    // (Co-owned, or left as it is); External sets its own status.
    const stageField = overlay.querySelector('#own-stage-field');
    choiceSelect.addEventListener('change', () => {
      ownerField.hidden = choiceSelect.value !== 'external';
      stageField.hidden = choiceSelect.value === 'external';
    });
    overlay.querySelector('#own-confirm').addEventListener('click', async () => {
      const choice = choiceSelect.value || null;
      const stage = choice === 'external' ? null : overlay.querySelector('#own-stage').value || null;
      if (!choice && !stage) { close(); return; }
      try {
        // Re-fetch: the co-own convenience above may have just updated this dog.
        const dog = await dogRepo.getById(sale.dog_id);
        const updates = deliveredOwnershipChanges(dog, choice, {
          ownerId: choice === 'external' ? overlay.querySelector('#own-owner').value || null : null,
          buyerId: sale.buyer_contact_id, today: todayYMD(), stage
        });
        if (updates) await dogRepo.update(sale.dog_id, updates);
        close();
      } catch (e) {
        overlay.querySelector('#own-error').innerHTML = `<div class="inline-error">${esc(e.message || String(e))}</div>`;
      }
    });
  });
}

// Lite's delivery-departure (cap spec §5): on the transition into Delivered,
// offer to remove the sold dog (or sold puppy) from the roster. This is the Lite
// exit that replaces the Pro ownership→External prompt — archiving is the only
// way a dog leaves the roster in Lite, always gated by the blocking "permanent"
// confirm. Declining keeps the dog. The Sale record and pedigree survive either
// way (archive is a soft delete). A pup never counted toward the cap, so this is
// roster tidiness for pups and a genuine slot-free for a sold adult.
async function promptDepartOnDelivery(sale) {
  const dog = await dogRepo.getById(sale.dog_id);
  if (!dog || dog.is_archived) return;
  const dogLabel = dog.call_name || 'this dog';
  const ok = await confirmModal({
    title: `Remove “${dogLabel}” from your program?`,
    message: `This sale is delivered. This can't be undone here — ${dogLabel} leaves your roster and you won't be able to edit it or bring it back. It stays in your dogs' pedigrees and this Sale record for history.`,
    confirmLabel: 'Remove permanently',
    cancelLabel: 'Keep on roster',
    danger: true,
  });
  if (ok) await dogRepo.archive(sale.dog_id);
}

// --- Sale-specific prompt helpers ----------------------------------------
// Opens the shared event modal and resolves once it's saved or dismissed, so the
// post-save sequence can await it before navigating/re-rendering.
function openEventFormAwait(opts) {
  return new Promise((resolve) => {
    openEventForm({ ...opts, onSaved: () => resolve(true), onCancel: () => resolve(false) });
  });
}

// Guards against a rapid double-tap/double-click firing save() twice before
// the first call's await chain has a chance to disable anything itself —
// each call would otherwise run to completion independently, e.g. creating
// two sales from one "Save" tap.
async function save() {
  const btn = document.getElementById('btn-save');
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try {
    await doSave();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function doSave() {
  clearError();
  const candidate = normalizeMoney(readForm());
  const isNew = ctx.mode === 'new';
  const prevStatus = isNew ? null : ctx.original.status;
  if (saleEndReasonsFor(candidate.status).length && !candidate.end_reason) {
    showError(`Choose why the sale was ${descriptor(SALE_STATUS, candidate.status).label.toLowerCase()}.`);
    return;
  }
  if (canRecordRefund(candidate) && candidate.refund_amount > 0 && !candidate.refund_date) {
    showError('Add the date you gave the refund, so it comes off the right month.');
    return;
  }
  if (document.getElementById('xc-rows')) {
    const { list, error } = readExtraCharges(candidate.extra_charges);
    if (error) { showError(error); return; }
    candidate.extra_charges = list;
  }
  // The sale's checks (Unified Sale plan §2.2): a pup no sale can be made on is refused.
  const checks = saleCheckLines(candidate);
  if (checks.blocker) { showError(`${checks.blocker} Choose another pup.`); return; }
  // A side sale's due date is also its side_deposit_due, which the family's page, the
  // waitlist's reminders and older builds read: kept in step.
  if (candidate.side_entry_id && candidate.deposit_due_date) candidate.side_deposit_due = candidate.deposit_due_date;
  const setDogRegistration = candidate.set_dog_registration;
  delete candidate.set_dog_registration;
  // A new sale to a family on her list saves through waitlistActions.recordSale
  // (Unified Sale plan Phase 2): their turn pick, linked to their place, or placing an
  // applicant. It holds a pulled pup and ends other claims itself.
  const family = isNew ? draftFamily(candidate) : null;
  const updateAnswers = Boolean(candidate.update_answers);
  delete candidate.update_answers;
  delete candidate.entry_id;
  if (!family && !candidate.buyer_contact_id) { showError('Choose the buyer.'); return; }
  // A pup pulled from Undecided / Keeping / Health hold by a new sale still waiting on
  // its deposit: remembered, so a cancel puts it back.
  if (isNew && !family && candidate.status === 'deposit_pending') {
    const prior = pulledFrom(ctx.dogsById.get(candidate.dog_id));
    if (prior) { candidate.side_holds_pup = true; candidate.side_prior_disposition = prior; }
  }
  // The deposit is in (a new sale past Deposit Pending, or one moving off it): every
  // other claim on the pup ends (another sale waiting on its deposit is cancelled, a
  // turn pick let go, a side sale cancelled; the family keeps their place). Asked
  // first; No saves nothing.
  const depositIn = !RELEASED_SALE_STATUSES.includes(candidate.status) && candidate.status !== 'deposit_pending'
    && (isNew || prevStatus === 'deposit_pending' || candidate.dog_id !== ctx.original?.dog_id);
  let settle = false;
  if (depositIn && ctx.claimRefs) {
    const others = otherClaims(candidate.dog_id, { sales: ctx.claimRefs.sales, offers: ctx.claimRefs.offers, exceptSaleId: ctx.original?.id || null });
    if (others.length) {
      const pup = ctx.dogsById.get(candidate.dog_id)?.call_name || 'this pup';
      const ok = await confirmModal({
        title: `End the other ${others.length === 1 ? 'claim' : 'claims'} on ${pup}?`,
        message: `${checks.claims.map((l) => l.replace(' The first deposit received takes the pup.', '')).join(' ')} With this deposit in, ${pup} is this buyer's: ${others.length === 1 ? 'the other is' : 'the others are'} ended (a sale waiting on its deposit is cancelled${editionFlags.waitlist ? '; a family keeps their place on the list' : ''}). Let them know.`,
        confirmLabel: 'Save and end it', cancelLabel: 'Go back'
      });
      if (!ok) return;
      settle = true;
    }
  }
  // Cancelled on a waitlist family's open sale is their back-out: the rest of the form
  // saves now, and the back-out confirm (after the save) cancels the sale and decides
  // their place, so they're never left Placed on a cancelled sale.
  let backOut = null;
  if (!isNew && editionFlags.waitlist && candidate.status === 'cancelled' && prevStatus !== 'cancelled' && saleRepo.isOpenSale(ctx.original)) {
    const { backOutEntryFor } = await import('../data/waitlistActions.js');
    backOut = await backOutEntryFor(ctx.original.id);
    if (backOut) candidate.status = prevStatus;
  }
  try {
    if (isNew) {
      // Kennel scope (Multi-Kennel Scope Spec §6): the sale files under the kennel
      // of the dog being placed, so a kennel-B dog sold while scoped to kennel A
      // still belongs to B.
      candidate.kennel_id = await resolveKennelIdForWrite({
        inheritFrom: ctx.dogsById.get(candidate.dog_id)
      });
    }
    let listed = null;
    if (family) {
      const { recordSale } = await import('../data/waitlistActions.js');
      listed = await recordSale(candidate, { entryId: family.entry.id, updateAnswers, updateRegistration: setDogRegistration, date: todayYMD() });
    }
    let saved = listed ? listed.sale
      : isNew ? await saleRepo.create(candidate)
      : await saleRepo.update(ctx.original.id, candidate);

    if (settle && !listed) {
      const { settleOtherClaims } = await import('../data/waitlistActions.js');
      await settleOtherClaims(saved.id, { date: todayYMD() });
    }
    if (!listed && setDogRegistration && saved.registration_type) {
      await dogRepo.update(saved.dog_id, { intended_registration: saved.registration_type });
    }

    // --- Post-save prompt sequence: each awaits the previous, all optional
    // (a Skip never blocks the save that already happened above). ---

    saved = await offerDepositFeeChargeBack(saved, isNew ? null : ctx.original);

    // A transport fee, boarding or an extra just added (Payment Schedule plan D17):
    // show the schedule and ask whether to adjust it. Never changes it by itself.
    await askAboutNewFees({ before: isNew ? null : ctx.original, after: saved, savedList: savedSchedules(await saleKennel(saved)) });

    // A stay extra (a training package) or boarding just added: offer the stay and the
    // pickup the day after it (goHome.stayPickupPlan). Only on a sale still under way.
    const stays = isOpenSale(saved) ? addedStays(isNew ? null : ctx.original, saved) : null;
    if (stays) await offerStayAndPickup({ sale: saved, ...stays });

    // Co-own placement convenience (Data Model v3 §5.6): pairs naturally with
    // adding the buyer to the dog's co_owner_contact_ids — never automatic.
    if (saved.registration_type === 'co_own') {
      const dog = await dogRepo.getById(saved.dog_id);
      if (dog && !(dog.co_owner_contact_ids || []).includes(saved.buyer_contact_id)) {
        const ok = await confirmModal({
          title: 'Add buyer as a co-owner?',
          message: 'This is a co-own placement. Also add the buyer as a co-owner of this dog?',
          cancelLabel: 'Skip'
        });
        if (ok) await dogRepo.update(dog.id, { co_owner_contact_ids: [...(dog.co_owner_contact_ids || []), saved.buyer_contact_id] });
      }
    }

    // Fires only on the transition INTO delivered. In Pro this offers to mark the
    // sold dog's ownership External/Co-owned (External also flips status to
    // external_reference). Lite has no external ownership, and its dogs leave the
    // program by DEPARTURE (archive) instead (cap spec §5) — so Lite runs the
    // "remove from program" prompt here, which also archives sold puppies.
    if (saved.status === 'delivered' && prevStatus !== 'delivered') {
      if (editionFlags.externalOwnership) await promptOwnershipUpdate(saved);
      else await promptDepartOnDelivery(saved);
    }

    // A family on her list: say what it did for them, and offer Review sale & send.
    if (listed) await afterListedSale(listed);

    // The deposit recorded here, not with Deposit received on their page: a waitlist
    // family is placed the same way.
    if (!isNew && depositIn && editionFlags.waitlist) {
      const { placePaidFamilies } = await import('../data/waitlistActions.js');
      const placed = await placePaidFamilies({ saleId: saved.id });
      if (placed.length) {
        saved = await saleRepo.getById(saved.id);
        const { reportPlacedFamilies } = await import('../assets/waitlistUI.js');
        await reportPlacedFamilies(placed);
      }
    }

    // Any other new sale → offer to update the dog's disposition, defaulting to Placed.
    if (isNew && !listed) {
      await promptDisposition(saved, {
        title: 'Update this dog’s disposition?',
        message: 'A sale was just recorded for this dog.',
        defaultValue: 'placed'
      });
    }

    // Editing a sale into Returned/Cancelled/Voided → settle the pup first (record
    // its death, or set its disposition back — Available, or Health hold for a
    // health reason), then, for a waitlist family's lost pup, offer to put them back
    // in line (Waitlist Spec §16.11). The pup goes first so a dead or held pup is
    // never offered to anyone.
    if (backOut) {
      const { backOutDialog } = await import('../assets/waitlistUI.js');
      const done = await backOutDialog({ entryId: backOut.id });
      saved = await saleRepo.getById(saved.id);
      if (!done) await alertModal({ title: 'Not cancelled', message: 'The sale wasn\'t cancelled: they\'re a waitlist family, so a back-out is recorded through that confirm. Your other changes are saved.' });
    } else if (!isNew && saved.status === 'cancelled' && prevStatus === 'deposit_pending' && saved.side_holds_pup && saved.side_prior_disposition && saved.side_prior_disposition !== 'available') {
      // The pup this sale held goes back to what it was (Unified Sale plan §2.2).
      const { restoreHeldPup } = await import('../data/pendingSale.js');
      const restored = await restoreHeldPup(saved);
      if (restored) await alertModal({ title: 'Pup put back', message: `${ctx.dogsById.get(saved.dog_id)?.call_name || 'The pup'} is back to ${descriptor(DISPOSITION, restored)?.label || restored}, as before this sale.` });
      else await promptReleasedPup(saved, { onError: showError });
    } else if (!isNew && RELEASED_SALE_STATUSES.includes(saved.status) && prevStatus !== saved.status) {
      await promptReleasedPup(saved, { onError: showError });
      if (editionFlags.waitlist && restoresFamily(saved)) {
        const { restoreLostPupDialog } = await import('../assets/waitlistUI.js');
        await restoreLostPupDialog({ saleId: saved.id, asStatus: prevStatus });
      }
    }

    // All three deferred-pickup fields set → offer to schedule a boarding event.
    const hasDeferred = saved.deferred_boarding_amount != null && saved.deferred_boarding_amount !== ''
      && !!saved.deferred_boarding_frequency && !!saved.deferred_boarding_duration_days;
    if (hasDeferred) {
      const ok = await confirmModal({
        title: 'Schedule a boarding event?',
        message: 'This sale has a deferred pickup boarding rate. Schedule a boarding event for it?',
        cancelLabel: 'Skip'
      });
      if (ok) {
        await openEventFormAwait({
          subjectType: 'dog', subjectId: saved.dog_id,
          prefill: { event_type: 'boarding', title: 'Deferred pickup boarding' }
        });
      }
    }

    // Soft-suggestion prompt (Stage4.5 Addendum §D4) — only on the transition
    // INTO a prompt-worthy status, so re-saving an already-delivered sale
    // doesn't re-nag.
    if (PLACEMENT_PROMPT_STATUSES.includes(saved.status) && prevStatus !== saved.status) {
      const ok = await confirmModal({
        title: 'Log a scheduled pickup for this placement?',
        confirmLabel: 'Log', cancelLabel: 'Skip'
      });
      if (ok) {
        await openEventFormAwait({
          subjectType: 'dog', subjectId: saved.dog_id,
          prefill: { event_type: 'placement', related_contact_id: saved.buyer_contact_id, title: 'Puppy pickup' }
        });
      }
    }

    // The sale that finished the litter: delivered (or released) with no pup left
    // Available or Undecided and no other sale open → offer to close the litter
    // right here, where she's looking (data/litterCheckin.js litterCloseDue, the
    // same rule as Today's nudge and Kels's check-in). Only on the transition.
    if (TERMINAL_SALE_STATUSES.includes(saved.status) && prevStatus !== saved.status) {
      await promptCloseLitter(saved);
    }

    // Finish: navigate (new) or re-render in place (edit).
    if (isNew) { location.href = `sale.html?id=${encodeURIComponent(saved.id)}`; return; }
    ctx.original = saved;
    ctx.mode = 'view';
    await loadRefs();
    ctx.original = await saleRepo.getById(saved.id);
    renderAll();
  } catch (e) {
    showError(e.message || String(e));
  }
}

// After a new sale to a family on her list (recordSale's result): what it did, and
// for one still waiting on the deposit, Review sale & send (contracts and invoices,
// Pro) with the invoice and contract, as from their page.
async function afterListedSale(res) {
  const name = contactName(res.sale.buyer_contact_id) || res.entry?.application?.name || 'They';
  const pup = ctx.dogsById.get(res.sale.dog_id)?.call_name || 'The pup';
  const others = (res.result?.resolved || []).length;
  const ended = others ? ` The other ${others === 1 ? 'claim' : 'claims'} on ${pup} ended; let them know.` : '';
  if (res.path === 'applied') {
    await alertModal({ title: `${name} is placed`, message: `${pup} is theirs. Their application is closed as placed with this sale.${ended}` });
    return;
  }
  if (res.depositDone) {
    await alertModal({ title: `${name} is placed`, message: `Deposit recorded for ${pup}.${ended}` });
    return;
  }
  const { waitlistOfferRepo } = await import('../data/waitlistOfferRepo.js');
  const turnRow = res.path === 'turn' ? (await waitlistOfferRepo.getByEntry(res.entry.id)).find((o) => o.outcome === 'open' && o.sale_id === res.sale.id) : null;
  const due = turnRow ? turnRow.respond_by_date : depositDueOf(res.sale);
  const held = `${pup} is held for ${name}${due ? ` until ${fmtDate(due)}` : ''}, off every other family's turn. Their status page shows it.`;
  if (!(editionFlags.contracts && editionFlags.invoicing)) {
    await alertModal({ title: 'Sale recorded', message: `${held} Send them the deposit details, and record the deposit when it arrives.` });
    return;
  }
  if (!(await confirmModal({ title: 'Sale recorded', message: `${held}\n\nReview the sale and send them the deposit request (with the invoice and contract) now?`, confirmLabel: 'Review sale & send', cancelLabel: 'Later' }))) return;
  const offer = turnRow || { side: true, id: res.sale.id, sale_id: res.sale.id, respond_by_date: due, deposit_request_sent_date: null };
  const [{ openPickToSend }, kennel] = await Promise.all([import('../assets/pickToSend.js'), kennelRepo.getById(res.entry.kennel_id)]);
  const dog = ctx.dogsById.get(res.sale.dog_id);
  const litter = dog?.litter_id ? ctx.littersById.get(dog.litter_id) : null;
  await openPickToSend({
    offer, entry: res.entry, contact: ctx.contactsById.get(res.sale.buyer_contact_id) || await contactRepo.getById(res.sale.buyer_contact_id),
    litterLabel: litter ? litterLabel(litter, ctx.dogsById) : '',
    paymentText: waitlistConfig(kennel).payment_instructions || '', kennelName: kennel?.kennel_name || ''
  });
}

async function promptCloseLitter(sale) {
  const dog = await dogRepo.getById(sale.dog_id);
  const litter = dog?.litter_id ? await litterRepo.getById(dog.litter_id) : null;
  if (!litter) return;
  const all = await dogRepo.getByLitter(litter.id);
  const pups = all.filter((d) => !d.is_archived && d.status !== 'deceased');
  const sales = (await Promise.all(all.map((d) => saleRepo.getByDog(d.id)))).flat();
  if (!litterCloseDue(litter, pups, sales)) return;
  const [dam, sire] = await Promise.all([dogRepo.getById(litter.dam_id), dogRepo.getById(litter.sire_id)]);
  const name = litterLabel(litter, new Map([dam, sire].filter(Boolean).map((d) => [d.id, d])));
  const ok = await confirmModal({
    title: `Close ${name}?`,
    message: `${sale.status === 'delivered' ? 'That was the last puppy to go home. ' : ''}No puppy is available or undecided, and every sale on the litter is finished. Closing marks the litter done; you can reopen it any time.`,
    confirmLabel: 'Close the litter',
    cancelLabel: 'Not now'
  });
  if (ok) await litterRepo.update(litter.id, { status: 'closed' });
}

async function toggleArchive() {
  const s = ctx.original;
  const verb = s.is_archived ? 'Unarchive' : 'Archive';
  const ok = await confirmModal({ title: `${verb} this sale?`, confirmLabel: verb, cancelLabel: 'Cancel' });
  if (!ok) return;
  ctx.original = s.is_archived ? await saleRepo.unarchive(s.id) : await saleRepo.archive(s.id);
  renderAll();
}

async function doDelete() {
  const s = ctx.original;
  const ok = await confirmModal({
    title: 'Delete this sale?',
    message: 'Permanently delete this sale? This cannot be undone.',
    confirmLabel: 'Delete', cancelLabel: 'Cancel', danger: true
  });
  if (!ok) return;
  try {
    await saleRepo.hardDelete(s.id);
    location.href = 'sales.html';
  } catch (e) {
    if (e instanceof ReferenceBlockedError) { showError(e.message); await renderHeaderActions(); }
    else showError(e.message || String(e));
  }
}

// --- Contracts panel (derived) --------------------------------------------
async function renderContractsSection() {
  if (!els.contracts) return;
  if (!editionFlags.contracts) { els.contracts.innerHTML = ''; return; } // Pro-only in Lite
  if (ctx.mode !== 'view' || !ctx.original) { els.contracts.innerHTML = ''; return; }
  const contracts = await contractRepo.getBySale(ctx.original.id);
  contracts.sort((a, b) => (b.signed_date || b.created_at || '').localeCompare(a.signed_date || a.created_at || ''));

  // Derived governing-contract line (Stage4.5 Addendum §A2) — proves invariant
  // #8 (the "live contract" is derived, never a stored flag) by exercising
  // contractRepo.governingContract() somewhere real, not just leaving it unused.
  const governing = contractRepo.governingContract(contracts);
  const governingHtml = governing
    ? `Governing contract: <a href="contract.html?id=${encodeURIComponent(governing.id)}">signed ${esc(fmtDate(governing.signed_date || governing.created_at))}</a>`
    : 'Governing contract: none signed yet';

  const inner = contracts.length
    ? `<ul class="linked-list" style="margin:14px 0 0; padding:0; list-style:none;">` + contracts.map((c) => `
        <li class="row-between" style="padding:8px 0; border-top:1px solid var(--border);">
          <span>${badge(CONTRACT_TYPE, c.contract_type)} <strong>${esc(c.title || 'Contract')}</strong> ${badge(CONTRACT_STATUS, c.status)}${c.signed_date ? ` <span class="faint">signed ${esc(fmtDate(c.signed_date))}</span>` : ''}</span>
          <a class="btn btn-sm" href="contract.html?id=${encodeURIComponent(c.id)}">Open →</a>
        </li>`).join('') + `</ul>`
    : `<p class="muted" style="margin:14px 0 0;">No contracts attached to this sale yet.</p>`;

  els.contracts.innerHTML = `
    <section class="card" style="margin-top:16px;">
      <div class="row-between">
        <div>
          <h2 style="margin:0;">Contracts</h2>
          <p class="muted" style="margin:4px 0 0; font-size:13px;">${governingHtml}</p>
        </div>
        <a class="btn btn-sm" href="contract.html?new=1&sale=${encodeURIComponent(ctx.original.id)}">+ Create Contract</a>
      </div>
      ${inner}
    </section>`;
}

// --- Top-level render ------------------------------------------------------
function renderTitle() {
  if (ctx.mode === 'new') {
    els.title.textContent = 'New Sale';
    els.subtitle.textContent = 'Choose a dog and buyer, then save.';
    return;
  }
  const s = ctx.original;
  els.title.innerHTML = `${esc(dogName(s.dog_id) || '—')} → ${esc(contactName(s.buyer_contact_id) || '—')}` + (s.is_archived ? ' <span class="badge badge-gray">Archived</span>' : '');
  els.subtitle.innerHTML = s.sale_date ? `Sale date ${esc(fmtDate(s.sale_date))}` : '';
}

function renderAll() {
  renderTitle();
  renderProfileActions();
  renderHeaderActions();
  if (ctx.mode === 'view') renderView();
  else renderEdit();
  renderContractsSection();
  renderPaymentsSection();
}

// --- Payments (Payment Schedule plan §5) ----------------------------------------
// The deposit, each due date, extras on their own dates and the money received, with
// Record a payment and the schedule editor (assets/paymentScheduleUI.js). Shown while
// viewing a saved sale; hidden in the form.
const saleKennel = (s) => (s?.kennel_id ? kennelRepo.getById(s.kennel_id) : null);
let paymentsDraw = 0;
async function renderPaymentsSection() {
  const sec = els.payments;
  if (!sec) return;
  const mine = ++paymentsDraw;
  if (ctx.mode !== 'view' || !ctx.original) { sec.hidden = true; sec.innerHTML = ''; return; }
  try {
    // The family's turned-off methods (Payment Methods plan §2.4), when they have a page.
    // Her sales (Pro, discounts): whether this buyer bought from her before.
    const [loaded, kennel, entry, sales] = await Promise.all([getSaleStatement(ctx.original), saleKennel(ctx.original),
      editionFlags.payMethods ? import('../data/familyMoney.js').then((m) => m.saleFamilyEntry(ctx.original)) : null,
      editionFlags.costCover ? saleRepo.getAll({ includeArchived: false }) : []]);
    if (mine !== paymentsDraw || ctx.mode !== 'view' || !loaded) return;
    const firstDraw = !ctx.statement;
    ctx.statement = loaded.statement;
    sec.innerHTML = paymentsCardHtml(loaded, { accountsById: ctx.accountsById, finalMethods: finalMethodsText(kennel, ctx.accounts, { off: offFor(entry) }), editable: !ctx.original.is_archived, kennel, sales });
    sec.hidden = false;
    wirePaymentsCard(sec, {
      loaded, savedList: savedSchedules(kennel),
      accounts: ctx.accounts.filter((a) => a.account_type === 'payment_service'),
      offIds: offFor(entry), kennel,
      onChanged: async () => { ctx.original = await saleRepo.getById(ctx.original.id); renderAll(); }
    });
    // The view's final payment date reads the statement: draw it again once it's known.
    if (firstDraw && hasSchedule(ctx.original)) renderView();
  } catch (e) {
    sec.hidden = false;
    sec.innerHTML = `<div class="inline-error">${esc(e.message || String(e))}</div>`;
  }
}

// The buyer list (assets/saleBuyers.js), loaded after the form's first paint; the
// form redraws with it. `entryId`: a family to choose.
async function loadBuyers(entryId) {
  try {
    const [mod, sales] = await Promise.all([import('../assets/saleBuyers.js'), saleRepo.getAll({ includeArchived: false })]);
    const refs = await mod.loadSaleBuyers({ contacts: ctx.allContacts, sales, dogs: ctx.allDogs });
    if (ctx.mode !== 'new') return;
    ctx.draft = readForm();
    ctx.buyers = { mod, refs };
    const x = entryId ? refs.entries.find((e) => e.entry.id === entryId) : null;
    if (x) {
      ctx.draft.buyer_contact_id = x.entry.contact_id || '';
      ctx.draft.entry_id = x.entry.id;
      const c = x.entry.contact_id ? ctx.contactsById.get(x.entry.contact_id) : null;
      if (c?.first_contact_source && !ctx.draft.lead_source) ctx.draft.lead_source = c.first_contact_source;
    } else if (ctx.draft.buyer_contact_id) {
      ctx.draft.entry_id = mod.familyFor(refs, ctx.draft.buyer_contact_id)?.entry.id || null;
    }
    if (!ctx.draft.deposit_due_date) {
      ctx.autoDue = mod.familyDepositDue(draftFamily(), refs, todayYMD());
      ctx.draft.deposit_due_date = ctx.autoDue;
    }
    renderEdit();
  } catch (err) {
    showError(err.message || String(err));
  }
}

async function main() {
  await loadRefs();
  const id = param('id');
  const isNew = param('new');

  if (isNew) {
    ctx.mode = 'new';
    ctx.draft = blankSale();
    loadClaimRefs().then(() => { if (ctx.mode === 'new') refreshSaleChecks(); }).catch(() => {});
    const dogId = param('dog');
    if (dogId && ctx.dogsById.has(dogId)) {
      ctx.draft.dog_id = dogId;
      applyExpectedPricing();
    }
    renderTitle();
    renderEdit();
    renderProfileActions();
    renderHeaderActions();
    // With the waitlist, the buyer list puts the families on her list first, and a
    // family's page opens it with them chosen (`&entry=`).
    if (editionFlags.waitlist) await loadBuyers(param('entry'));
    return;
  }

  if (!id) { showError('No sale id provided.'); return; }
  const s = await saleRepo.getById(id);
  if (!s) { showError('Sale not found. It may have been deleted.'); return; }
  ctx.original = s;
  ctx.mode = 'view';
  // A sale waiting on its deposit: the claims load now, off the first paint, so Edit
  // knows a turn pick at once (isTurnPickSale).
  if (editionFlags.waitlist && s.status === 'deposit_pending') loadClaimRefs().catch(() => {});
  // Out-of-scope banner (Multi-Kennel Scope Spec §7). A detail page reached by id
  // is deliberately NEVER scope-filtered — a direct link, a bookmark, or a click
  // through from a pedigree must always resolve — so an sale belonging to another
  // kennel renders in full, with this above it saying whose it is and offering a
  // one-click switch. Renders nothing in the ordinary in-scope case.
  renderScopeNotice(document.getElementById('scope-notice'), s, { kind: 'sale' });
  renderAll();
  // `&deliver=1` (the "Did Cedar go home?" nudge and Kels, data/goHome.js): open
  // the form with Delivered chosen, so her Save runs delivery's usual prompts
  // (ownership or departure, the pickup, closing the litter). Nothing is written
  // until she saves.
  if (param('deliver') && isOpenSale(s)) {
    enterEdit();
    ctx.draft.status = 'delivered';
    renderEdit();
    document.getElementById('f-status')?.dispatchEvent(new Event('change'));
    showNotice('Marked Delivered below. Check the details, then tap Save.');
  }
}

// Covering payment costs (Payment Methods plan §5.2), Pro: with payment-fee prices, what
// the family pays beside her price (for her only); and the amounts per kind, changed
// with Payment costs… (assets/costCoverUI.js).
function coverPriceNote(s) {
  const c = editionFlags.costCover ? saleCover(s) : null;
  return c?.show === 'in_price' && c.puppy > 0 ? ` <span class="muted">· families pay ${esc(money(Number(s.price) + c.puppy))}, includes ${esc(money(c.puppy))} to cover payment fees</span>` : '';
}
function coverRow(s) {
  if (!editionFlags.costCover) return '';
  const c = saleCover(s);
  if (!c && !coverRules(priceKennel(s)).show) return '';
  const parts = c ? SALE_KINDS.filter((k) => c[k] > 0).map((k) => `${COVER_WORDS[k]} ${money(c[k])}${c.following[k] ? ` (${c.following[k]}%)` : ''}`) : [];
  const what = parts.length ? `${c.show === 'in_price' ? 'In the price' : 'Service fees'}: ${parts.join(' · ')}` : 'None';
  return row('Payment costs', `${esc(what)} <button type="button" class="btn btn-sm" data-cc-edit>Change</button>`);
}
const COVER_WORDS = { puppy: 'Puppy', extras: 'Extras', transport: 'Transport', boarding: 'Boarding' };
els.body.addEventListener('click', async (e) => {
  if (!e.target.closest('[data-cc-edit]') || !ctx.original) return;
  clearError();
  try {
    const { openCoverDialog } = await import('../assets/costCoverUI.js');
    const s = ctx.original;
    const kennel = priceKennel(s);
    const next = await openCoverDialog({ record: s, kinds: SALE_KINDS, cover: saleCover(s), start: handCoverStart(kennel) });
    if (!next) return;
    ctx.original = await saleRepo.update(s.id, { cost_cover_amounts: next });
    renderAll();
  } catch (err) { showError(err.message || String(err)); }
});

// The open one-time Stripe link on the view (Integrations plan §4): Copy, and
// Check now (asks Stripe about this sale, whatever the 15-minute wait).
els.body.addEventListener('click', async (e) => {
  const copyBtn = e.target.closest('[data-pl-copy]');
  const checkBtn = e.target.closest('[data-pl-check]');
  if ((!copyBtn && !checkBtn) || !ctx.original) return;
  clearError();
  if (copyBtn) {
    try { await navigator.clipboard.writeText(ctx.original.payment_link_url); copyBtn.textContent = 'Copied ✓'; } catch { showError('Couldn\'t copy: open the link and copy its address.'); }
    return;
  }
  checkBtn.disabled = true;
  try {
    const { checkStripePayments } = await import('../data/stripeLinks.js');
    const res = await checkStripePayments({ force: true, saleIds: [ctx.original.id] });
    if (!res || !res.checked) showError('This device can\'t check: connect Stripe on the account this payment is paid via (Accounts page).');
    ctx.original = await saleRepo.getById(ctx.original.id);
    if (ctx.mode === 'view') renderAll();
    if (res && res.checked && !(res.applied || res.review)) showError('Not paid yet.');
  } catch (err) { showError(err.message || String(err)); } finally { checkBtn.disabled = false; }
});

main();
