// waitlistUI.js — page-side helpers shared by the three Pro-only waitlist pages
// (waitlist / waitlist-entry / waitlist-programs; Waitlist Spec §11, End-State
// guide §29). Which kennel's list a page shows, the kennel picker, and the
// one-line preference summary, and the offer dialogs (pick a pup, deposit received,
// change pup, undo a pass) shared by the family page and the litter's picks panel,
// and "put them back in line" for a lost pup (shared with the Sale page, which
// imports this module only when editionFlags.waitlist is on).
// Pro-only like the pages (proPages.js).
import { ownKennels, getActiveKennelId } from '../data/kennelScope.js';
import { getMyKennelId } from '../data/settings.js';
import { waitlistEntryRepo } from '../data/waitlistEntryRepo.js';
import { WAITLIST_OPEN_STATUSES } from '../data/vocab.js';
import { esc, fmtDate, fmtMoney, todayYMD, kennelToday, confirmModal, alertModal, promptModal } from './ui.js';
import { PLACEMENT_PURPOSE, cleanPurposes, descriptor } from '../data/vocab.js';
import { readyCheck, isManuallyPaused, isReadyHeld, isListenOnly, readyFromDate, soonNoticeText, entryName, waitlistConfig, autoOffers, overallPositions, describeOfferChanges, restoresFamily, pupClaims, deadlineLabel } from '../data/waitlistRules.js';
import { waitlistOfferRepo } from '../data/waitlistOfferRepo.js';
import { isWaitlistOnlineOffered, statusPageLink } from '../data/cloud/cloudConfig.js';
import { editionFlags } from '../data/editionConfig.js';
import { boardingChargeText } from '../data/goHome.js';
import { markSoonNotified, recordPick, recordOutcome, confirmDeposit, holdPick, changeHoldDate, changePick, undoPass, lostSaleFamilyFor, restoreAfterLostSale,
  approveBackOut, backOutMoney, backOutEntryFor, hasPendingRequest, applyPickupBoarding, clearTransportFee } from '../data/waitlistActions.js';
import { backOutItems, backOutSummary, backOutPaidText } from '../data/backOut.js';
import { eventRepo } from '../data/eventRepo.js';
import { familySale } from '../data/familyExtras.js';
import { isFamilyPageOnly } from '../data/waitlistRules.js';
import { kennelRepo } from '../data/kennelRepo.js';
import { saleRepo } from '../data/saleRepo.js';
import { SALE_STATUS, saleEndReasonsFor } from '../data/vocab.js';
import { promptReleasedPup } from './salePrompts.js';
import { contactRepo } from '../data/contactRepo.js';
import { dogRepo } from '../data/dogRepo.js';
import { litterRepo } from '../data/litterRepo.js';
import { waitlistProgramRepo } from '../data/waitlistProgramRepo.js';
import { paidBesidesCredits, getSaleFeeCredit, getSaleCredits, getEntryCredit, feeCreditAmount, feeCreditSplit, getSaleStatement } from '../data/incomeView.js';
import { accountRepo } from '../data/accountRepo.js';
import { duePieces } from '../data/paymentSchedule.js';
import { methodSavings, discountForPayment, methodDiscount } from '../data/discounts.js';
import { newCredit, CREDIT_USE_VALUES, carriedCreditsOf } from '../data/receivedCredits.js';
import { CREDIT_USES, PAYMENT_METHODS } from '../data/vocab.js';
import { saveCredit, confirmSideDeposit, cancelSideSale } from '../data/waitlistActions.js';
import { DISPOSITION } from '../data/vocab.js';
import { DemoModeError } from '../data/demoMode.js';
import { kennelEmailsOn, queueEmail, salePupPhotos } from '../data/waitlistOutbox.js';
import { pupPhotosLine } from '../data/waitlistEmails.js';

// A family's status-page link (W2 Plan §8), or null while the list isn't online
// (or the waitlist online isn't offered here). Only builds the link: no network.
export function statusLinkFor(entry, kennel) {
  if (!editionFlags.waitlist || !isWaitlistOnlineOffered() || !entry?.status_token) return null;
  if (!kennel || !waitlistConfig(kennel).online) return null;
  return statusPageLink(entry.status_token);
}

// "View their page" (the family's Interact tab): their live status page in a new
// tab, as they see it signed in (cloudWaitlist.statusPagePreview publishes first).
// The tab is opened at the tap, while the browser still counts it as hers, and
// pointed at the page once it's ready; it holds no link back to the app.
export async function openStatusPage(entry, kennel) {
  let win = null;
  try { win = window.open('', '_blank'); } catch { /* blocked */ }
  if (win) {
    try { win.opener = null; win.document.title = 'Opening their page…'; win.document.body.textContent = 'Opening their page…'; } catch { /* not ours to write */ }
  }
  const [{ statusPagePreview }, { onlineProblemText }] = await Promise.all([
    import('../data/cloud/cloudWaitlist.js'), import('./waitlistOnlineUI.js')
  ]);
  let res;
  try { res = await statusPagePreview(kennel, entry.id); } catch (err) { win?.close(); throw err; }
  const notes = [];
  if (res.publish?.status === 'error' || (res.publish?.status === 'skipped' && !['nothing-online', 'background', 'unavailable'].includes(res.publish.reason))) {
    notes.push(`Your latest changes may not be on it yet. ${onlineProblemText(res.publish.reason)}`);
  }
  if (!res.url) {
    win?.close();
    await alertModal({ title: 'Their page isn\'t online yet', message: [`This family doesn't have a status page online yet. It appears once your list is published.`, ...notes].join('\n\n') });
    return;
  }
  if (res.plain) {
    notes.push(res.why === 'offline'
      ? 'You seem to be offline, so the page may not open.'
      : 'This shows their page as anyone with the link sees it. When they\'re signed in, they also see buttons to choose a pup, pass and send requests.');
  }
  if (win && !win.closed) win.location.replace(res.url);
  else if (await confirmModal({ title: 'Open their page?', message: 'Your browser held back the new tab.', confirmLabel: 'Open their page' })) window.open(res.url, '_blank', 'noopener,noreferrer');
  if (notes.length) await alertModal({ title: res.plain ? 'Their page, without the preview' : 'Their page is open', message: notes.join('\n\n') });
}

// Copy a link for her to paste into Messenger or a text. Where the clipboard
// isn't allowed (plain http on a test server), the link is shown to copy by hand.
export async function copyLink(link, btn = null, { title = 'Copy this link' } = {}) {
  try {
    await navigator.clipboard.writeText(link);
    if (btn) {
      const label = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(() => { btn.textContent = label; }, 2000);
    }
  } catch {
    await promptModal({ title, message: 'Select the link and copy it.', defaultValue: link, confirmLabel: 'Done', cancelLabel: 'Close' });
  }
}

// The kennel whose list to show, in priority order: an explicit ?kennel= id (one
// of your own), the active kennel scope, the own kennel with the most open
// waitlist entries (so "All kennels" lands on the list you actually use), your
// own kennel from setup, then the first alphabetically. One list per kennel
// (Spec §0), so a page always shows exactly one. Returns { kennel, own } —
// kennel null only when you have no own kennel at all.
export async function resolveWaitlistKennel(requestedId) {
  const own = (await ownKennels()).sort((a, b) => (a.kennel_name || '').localeCompare(b.kennel_name || ''));
  const pick = (id) => own.find((k) => k.id === id) || null;
  const explicit = pick(requestedId) || pick(getActiveKennelId());
  if (explicit) return { kennel: explicit, own };
  const counts = new Map();
  for (const e of await waitlistEntryRepo.getAll()) {
    if (WAITLIST_OPEN_STATUSES.includes(e.status)) counts.set(e.kennel_id, (counts.get(e.kennel_id) || 0) + 1);
  }
  const busiest = [...own].sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0))[0];
  const kennel = (busiest && counts.get(busiest.id) ? busiest : null) || pick(getMyKennelId()) || own[0] || null;
  return { kennel, own };
}

// A kennel <select> when you have more than one own kennel (silent otherwise —
// the same "invisible until a second kennel exists" posture as the scope UI).
// Changing it reloads the page with ?kennel=.
export function mountKennelPicker(host, { kennel, own }) {
  if (!host) return;
  if (own.length < 2) { host.innerHTML = ''; return; }
  host.innerHTML = `
    <div class="field" style="max-width:320px;margin-bottom:12px;">
      <label for="wl-kennel">Kennel's list</label>
      <select id="wl-kennel">${own.map((k) => `<option value="${esc(k.id)}"${k.id === kennel.id ? ' selected' : ''}>${esc(k.kennel_name)}</option>`).join('')}</select>
    </div>`;
  host.querySelector('#wl-kennel').addEventListener('change', (e) => {
    const url = new URL(location.href);
    url.searchParams.set('kennel', e.target.value);
    location.href = url.toString();
  });
}

const SEX_LABEL = { male: 'Male', female: 'Female' };

// "Female · Boston Terrier · Show, Breeding · brindle" — or "Any pup" when nothing is set.
// Returns escaped HTML.
export function prefsSummary(entry) {
  const parts = [];
  if (SEX_LABEL[entry.pref_sex]) parts.push(SEX_LABEL[entry.pref_sex]);
  if (entry.pref_breed) parts.push(entry.pref_breed);
  const purposes = cleanPurposes(entry.pref_purposes);
  if (purposes.length) parts.push(purposes.map((p) => descriptor(PLACEMENT_PURPOSE, p).label).join(', '));
  const colors = Array.isArray(entry.pref_colors) ? entry.pref_colors : [];
  if (colors.length) parts.push(colors.join(', '));
  return parts.length ? esc(parts.join(' · ')) : '<span class="faint">Any pup</span>';
}

// Small flags for the list row: paused / not ready yet / listen-only. Escaped HTML.
export function entryFlags(entry, today, config = null) {
  const out = [];
  if (isManuallyPaused(entry, today)) out.push(`<span class="badge badge-amber" title="${esc(entry.pause_reason || '')}">Paused to ${esc(fmtDate(entry.paused_until))}</span>`);
  if (isReadyHeld(entry, today, config)) {
    out.push(today < readyFromDate(entry)
      ? `<span class="badge badge-amber" title="They said they won't be ready to buy yet, so they aren't offered pups until then.">Not ready until ${esc(fmtDate(readyFromDate(entry)))}</span>`
      : `<span class="badge badge-amber" title="${esc(readyHoldText(entry, today, config))}">Ready now? ${entry.ready_check?.answer === 'no' ? 'Not yet' : 'No answer'}</span>`);
  }
  if (isListenOnly(entry)) out.push(`<span class="badge badge-blue">${entry.listen_mode === 'except' ? 'Skips some litters' : 'Listen-only'}</span>`);
  return out.join(' ');
}

// Why a family is held by their readiness answer (Spec §15.8, §16.7). Plain text.
export function readyHoldText(entry, today, config = null) {
  const from = readyFromDate(entry);
  if (!from) return '';
  if (today < from) return `They said they won't be ready to buy until about ${fmtDate(from)}.`;
  const rc = readyCheck(entry, today, config);
  if (!rc) return '';
  if (rc.answer === 'no') return `Asked "Ready now?", they said not until ${fmtDate(entry.ready_check.until)}: their pause request is waiting for you.`;
  if (rc.answer === 'yes') return '';
  return `Their readiness hold ended ${fmtDate(rc.asked)}; they haven't answered "Ready now?" yet${rc.answer_by ? `, and will be removed after ${fmtDate(rc.answer_by)}` : ''}.`;
}

// A form dialog in the app's modal chrome (same markup as ui.js's dialogs).
// `onConfirm(overlay)` reads the fields and does the work; throwing shows the
// message inside the dialog and keeps it open. Resolves true once confirmed,
// false on cancel/backdrop. `onOpen(overlay)` (optional) wires live controls.
export function formModal({ title, bodyHtml, confirmLabel = 'Save', cancelLabel = 'Cancel', danger = false, onConfirm }, onOpen = null) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
        <h2 style="margin-top:0;">${esc(title)}</h2>
        <div data-fm-error></div>
        ${bodyHtml}
        <div class="form-actions">
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-fm-confirm>${esc(confirmLabel)}</button>
          <button class="btn" data-fm-cancel>${esc(cancelLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    if (onOpen) onOpen(overlay);
    const done = (val) => { overlay.remove(); resolve(val); };
    const confirmBtn = overlay.querySelector('[data-fm-confirm]');
    confirmBtn.addEventListener('click', async () => {
      if (confirmBtn.disabled) return;
      confirmBtn.disabled = true;
      try {
        await onConfirm(overlay);
        done(true);
      } catch (e) {
        overlay.querySelector('[data-fm-error]').innerHTML = `<div class="inline-error">${esc(e.message || String(e))}</div>`;
        confirmBtn.disabled = false;
      }
    });
    overlay.querySelector('[data-fm-cancel]')?.addEventListener('click', () => done(false)); // a dialog may drop Cancel
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
  });
}

// --- "It's almost your turn" (Spec §15.5) ------------------------------------------

// Where a notice goes. W1 has no server, so the only delivery is her own email app
// (a mailto: with every family BCC'd, so nobody sees anyone else's address) or the
// copied addresses. W2 adds the family's status page and a sent-for-her email,
// taking the same { subject, body, text, recipients } this dialog builds.
export function soonNoticeMailto({ subject, body, recipients }) {
  const bcc = recipients.map((r) => r.email).filter(Boolean).map(encodeURIComponent).join(',');
  return `mailto:?bcc=${bcc}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

// Above this some phones and mail apps drop or truncate a mailto: link.
const MAILTO_SAFE_LENGTH = 1800;

// The "almost your turn" dialog. `rows` come from soonFamiliesForLitter /
// soonFamiliesForKennel ({ entry, inFlight, litters? }); `litterLabelOf(row)`
// describes which litter(s) a row is within reach of, `litterIdsOf(row)` their ids.
// In-flight families (an open offer anywhere) are listed for her information but
// can't be selected. Opening the email or copying the addresses stamps the ticked
// families as told (markSoonNotified); families told before are shown, not skipped.
// Where her list is online (W2 step 6) she can also send it from KennelOS, one
// email per family, and `whelp` (whelpNotes rows for litters born before picks
// open: { entry, kind: 'match' | 'review', litterIds }) offers "review your
// preferences" and "a litter you match was born" emails.
export function openSoonNotice({ kennel, config, rows, contactsById, litterLabelOf, litterIdsOf, whelp = [] }) {
  const nameOf = (e) => entryName(e, contactsById.get(e.contact_id));
  const emailOf = (e) => String(contactsById.get(e.contact_id)?.email || e.application?.email || '').trim();
  const send = rows.filter((r) => !r.inFlight);
  const held = rows.filter((r) => r.inFlight);
  const { text } = soonNoticeText(config, kennel.kennel_name);
  const emailsOn = kennelEmailsOn(kennel);
  // A family told it's almost their turn, or mid-turn already (held), gets no
  // "a litter you match was born" note on top.
  const sendWhelp = emailsOn ? whelp.filter((w) => w.kind === 'review' || !rows.some((r) => r.entry.id === w.entry.id)) : [];
  const nReview = sendWhelp.filter((w) => w.kind === 'review').length;
  const nMatch = sendWhelp.length - nReview;
  const whelpHtml = sendWhelp.length ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);">
      <p class="field-hint" style="margin-top:0;">A litter was born before picks open: ${[nReview ? `${nReview} ${nReview === 1 ? 'family is' : 'families are'} kept out of it only by their preferences` : '', nMatch ? `${nMatch} more ${nMatch === 1 ? 'family matches' : 'families match'} it` : ''].filter(Boolean).join(', and ')}.</p>
      <button class="btn" id="sn-whelp" type="button">Email them about the new litter…</button></div>` : '';

  const sendRows = send.map((r, i) => {
    const email = emailOf(r.entry);
    return `<label class="check-inline" style="display:block;margin:6px 0;">
        <input type="checkbox" data-sn="${i}"${email ? ' checked' : ' disabled'}>
        <strong>${esc(nameOf(r.entry))}</strong> <span class="faint">${email ? esc(email) : 'no email on file: tell them yourself'}</span>
        <div class="faint" style="margin-left:22px;">${esc(litterLabelOf(r))}${r.entry.soon_notified_date ? ` · <span class="badge badge-neutral">Told ${esc(fmtDate(r.entry.soon_notified_date))}</span>` : ''}</div></label>`;
  }).join('');
  const heldHtml = held.length
    ? `<p class="field-hint">Not included, because they already have an offer to answer (they still count toward the pups): ${esc(held.map((r) => nameOf(r.entry)).join(', '))}.</p>`
    : '';

  const done = formModal({
    title: "It's almost your turn",
    confirmLabel: 'Done',
    bodyHtml: send.length ? `
      <p class="field-hint" style="margin-top:0;">These families' turn should come up for the pups available now: one family per pup, in line order, skipping anyone paused, listening only for other sires or dams, or with no matching pup.</p>
      ${sendRows}${heldHtml}
      <div class="field" style="margin-top:10px;"><label for="sn-text">Message</label>
        <textarea id="sn-text" style="width:100%;min-height:170px;font-family:inherit;">${esc(text)}</textarea>
        <span class="field-hint">The first line is the email subject. Change the standing wording in Waitlist settings.</span></div>
      <div class="pill-row" style="margin-top:8px;">
        ${emailsOn ? '<button class="btn btn-primary" id="sn-send" type="button">Send from KennelOS</button>' : ''}
        <a class="btn${emailsOn ? '' : ' btn-primary'}" id="sn-mail" href="#">Open in my email</a>
        <button class="btn" id="sn-copy" type="button">Copy email addresses</button>
      </div>
      <p class="field-hint" id="sn-hint">${emailsOn
        ? 'Send from KennelOS emails each ticked family on their own, from your kennel\'s name, with a link to their status page. Or open it in your own email (families BCC\'d) or copy the addresses. Any of these records today\'s date on each ticked family.'
        : 'Families are BCC\'d, so nobody sees anyone else\'s address. Opening the email or copying the addresses records today\'s date on each ticked family.'}</p>
      ${whelpHtml}`
      : `<p class="muted">Nobody to tell right now.</p>${heldHtml}${whelpHtml}`,
    onConfirm: async () => {}
  });
  // formModal renders synchronously, so the dialog is in the DOM now.
  const overlays = document.querySelectorAll('.modal-overlay');
  const overlay = overlays[overlays.length - 1];
  if (overlay && overlay.querySelector('#sn-mail')) wireSoonNotice(overlay, { kennel, send, emailOf, litterIdsOf });
  overlay?.querySelector('#sn-whelp')?.addEventListener('click', async (ev) => {
    const { offerEmails } = await import('./waitlistEmailUI.js');
    const n = await offerEmails(sendWhelp.map((w) => ({ entryId: w.entry.id, kind: w.kind === 'review' ? 'review_prefs' : 'litter_born', extra: { litterIds: w.litterIds } })),
      { title: 'About the new litter', intro: 'Families kept out only by their preferences get "review your preferences"; families who match get a short note. Untick anyone you\'d rather not email.' });
    if (n) { ev.target.disabled = true; ev.target.textContent = `Sent to ${n} ${n === 1 ? 'family' : 'families'} ✓`; }
  });
  return done;
}

// The dialog's live controls: the mailto link follows the ticked families and the
// edited message; Copy puts the ticked addresses on the clipboard.
function wireSoonNotice(overlay, { kennel, send, emailOf, litterIdsOf }) {
  const picked = () => [...overlay.querySelectorAll('[data-sn]')].filter((c) => c.checked)
    .map((c) => send[Number(c.dataset.sn)])
    .map((r) => ({ entry: r.entry, email: emailOf(r.entry), litterIds: litterIdsOf(r) }));
  // Record who was told. Not awaited before the mail app opens: the tap on the real
  // mailto: anchor must stay the activating gesture (iOS), so the write runs alongside.
  const record = (recipients) => markSoonNotified(new Map(recipients.map((r) => [r.entry.id, r.litterIds])))
    .catch((err) => {
      // Demo blocks every save; its own message says so plainly.
      hint.textContent = err instanceof DemoModeError ? err.message : `Couldn't record who was told: ${err.message || err}`;
    });
  const notice = () => {
    const { subject, body } = soonNoticeText({ soon_notice_text: overlay.querySelector('#sn-text').value }, kennel.kennel_name);
    return { subject, body, recipients: picked() };
  };
  const mail = overlay.querySelector('#sn-mail');
  const hint = overlay.querySelector('#sn-hint');
  const baseHint = hint.textContent;
  const refresh = () => {
    const n = notice();
    const href = soonNoticeMailto(n);
    mail.href = href;
    mail.classList.toggle('disabled', !n.recipients.length);
    hint.textContent = href.length > MAILTO_SAFE_LENGTH
      ? 'That many addresses may be too long for one email link on some phones. If your email app opens without them, use Copy email addresses and paste them into BCC.'
      : baseHint;
  };
  overlay.querySelectorAll('[data-sn], #sn-text').forEach((el) => el.addEventListener('input', refresh));
  overlay.querySelectorAll('[data-sn]').forEach((el) => el.addEventListener('change', refresh));
  mail.addEventListener('click', (e) => {
    const n = notice();
    if (!n.recipients.length) { e.preventDefault(); return; }
    record(n.recipients);
  });
  // Sent from KennelOS (W2 step 6): one email per family, queued on their entry.
  overlay.querySelector('#sn-send')?.addEventListener('click', async (ev) => {
    const n = notice();
    const to = n.recipients.filter((r) => r.email);
    if (!to.length) return;
    const btn = ev.currentTarget;
    btn.disabled = true;
    const body = `${n.body}\n\nYour status page shows your place in line, and you can review your preferences there.`;
    try {
      for (const r of to) {
        // Their pup's photos line, like every email to a family with a sale.
        const photos = pupPhotosLine(await salePupPhotos(r.entry));
        await queueEmail(r.entry.id, { kind: 'almost_turn', subject: n.subject, body: photos ? `${body}\n\n${photos}` : body });
      }
      await record(to);
      import('./waitlistEmailUI.js').then((m) => m.syncSoon()).catch(() => {});
      btn.textContent = `Sent to ${to.length} ${to.length === 1 ? 'family' : 'families'} ✓`;
    } catch (err) {
      hint.textContent = err instanceof DemoModeError ? err.message : `Couldn't send: ${err.message || err}`;
      btn.disabled = false;
    }
  });
  overlay.querySelector('#sn-copy').addEventListener('click', async () => {
    const { recipients } = notice();
    const list = recipients.map((r) => r.email).join(', ');
    try { await navigator.clipboard.writeText(list); overlay.querySelector('#sn-copy').textContent = 'Copied ✓'; }
    catch { hint.textContent = `Copying isn't allowed here. The addresses: ${list}`; }
    if (recipients.length) record(recipients);
  });
  refresh();
}

// --- Offer dialogs (Spec §6.4–§6.5) ---------------------------------------------------
// Each runs its dialog and the write, and resolves to the action's result, or null
// when she cancels. `pupLabel(dog)` names a pup in a dropdown.

const pupOptions = (pups, pupLabel) => pups.map((p) => `<option value="${esc(p.id)}">${esc(pupLabel(p))}</option>`).join('');

// The family picked a pup. Usually that's all she records now: a deposit-pending
// Sale holds the pup and the offer stays open until the deposit arrives (their
// respond-by date is the deadline). Ticking "deposit received" does both at once.
// Resolves { res, depositDone } or null.
// Money they carried from a pup they lost (a credit with from_sale_id, Spec §16.11,
// Payment Schedule plan §3.2a) pays toward this pup like any credit: when it covers
// the deposit, recording the pick marks the deposit received today and places them
// (recordPick); otherwise the rest of the deposit is asked for.
// Before a turn pick (or a switch, or a side sale) onto a pup that already has a
// claim (Side Sale Spec §5): "Record a second sale anyway?". Resolves true to go ahead.
// Family names by entry id, for a warning that names who else claims a pup.
async function familyNamer() {
  const [entries, contacts] = await Promise.all([waitlistEntryRepo.getAll({ includeArchived: true }), contactRepo.getAll({ includeArchived: true })]);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const cById = new Map(contacts.map((c) => [c.id, c]));
  return (id) => { const e = byId.get(id); return e ? entryName(e, cById.get(e.contact_id)) : 'Another family'; };
}

export async function confirmSecondClaim(dogId, { exceptSaleId = null, pupName = 'This pup', nameOf = () => 'Another family' } = {}) {
  const [sales, offers] = await Promise.all([saleRepo.getByDog(dogId), waitlistOfferRepo.getAll()]);
  const others = pupClaims(dogId, { sales, offers }).filter((c) => c.sale_id !== exceptSaleId);
  if (!others.length) return true;
  const lines = others.map((c) => (c.kind === 'side'
    ? `${nameOf(c.entry_id)} has a side sale on ${pupName}${sales.find((s) => s.id === c.sale_id)?.side_deposit_due ? `, deposit due ${fmtDate(sales.find((s) => s.id === c.sale_id).side_deposit_due)}` : ''}.`
    : c.kind === 'pick' ? `${nameOf(c.entry_id)} picked ${pupName} in their turn (deposit pending).` : `${pupName} already has a sale.`));
  return confirmModal({
    title: `Two sales on ${pupName}?`,
    message: `${lines.join('\n')}\n\nRecord a second sale anyway? Whichever deposit you record first wins; the other is ended then.`,
    confirmLabel: 'Record it anyway'
  });
}

export async function pickDialog({ offer, name, pups, pupLabel }) {
  let out = null;
  // The waitlist's dates are the kennel's (D11): the next turn's deadline counts from it.
  const day = kennelToday(offer.kennel_id ? await kennelRepo.getById(offer.kennel_id) : null);
  const carried = carriedCreditsOf(await waitlistEntryRepo.getById(offer.entry_id));
  const carriedAmount = carried.reduce((t, c) => t + c.amount, 0);
  const credit = (await getEntryCredit(offer.entry_id)).credit;
  const carriedHint = carried.length ? `<p class="field-hint">${esc(fmtMoney(carriedAmount))} they paid on an earlier sale is a credit for funds received${credit?.remaining > carriedAmount ? ` (${esc(fmtMoney(credit.remaining))} credit in all)` : ''}. It comes off what they're asked to pay for this pup, starting with the deposit. If it covers the whole deposit, recording the pick marks the deposit received today, places ${esc(name)} and moves the turn on; if not, they're asked for the rest.</p>` : '';
  const creditHint = !carried.length && credit?.remaining > 0 ? `<p class="field-hint">They have ${esc(fmtMoney(credit.remaining))} credit for funds already received. It comes off what they're asked to pay for this pup, starting with the deposit.</p>` : '';
  const ok = await formModal({
    title: `${name} picked a pup`,
    confirmLabel: 'Record their pick',
    bodyHtml: `<div class="field"><label>Which pup?</label><select id="pk-dog">${pupOptions(pups, pupLabel)}</select></div>
      <div class="field"><label>Date</label><input id="pk-date" type="date" value="${esc(day)}"></div>
      ${carried.length ? '' : `<label class="check-inline" style="display:block;margin:8px 0;"><input id="pk-paid" type="checkbox"> Their deposit is already in</label>
      <div id="pk-paid-fields" class="form-grid" hidden>
        <div class="field"><label>Deposit received</label><input id="pk-dep-date" type="date" value="${esc(day)}"></div>
        <div class="field"><label>Amount</label><input id="pk-dep-amount" type="number" min="0" step="0.01" placeholder="The litter's expected deposit"></div>
      </div>`}
      ${carriedHint}${creditHint}
      ${carried.length
        ? '<p class="field-hint">Creates the Sale (price and deposit from the litter\'s expected amounts). You can still switch the pup until the next family is offered a turn.</p>'
        : `<p class="field-hint">Creates a Sale (deposit pending, price and deposit from the litter's expected amounts) to hold the pup. It isn't theirs until the deposit arrives${offer.respond_by_date ? `, by <strong>${esc(deadlineLabel(offer.respond_by_date, offer.respond_by_time, fmtDate))}</strong>` : ''}. Until then you can switch the pup, and nobody else is offered this pup. No deposit by then counts as no response.</p>`}`,
    onConfirm: async (o) => {
      const chosenDogId = o.querySelector('#pk-dog').value;
      const date = o.querySelector('#pk-date').value || day;
      const pupName = pups.find((p) => p.id === chosenDogId)?.call_name || 'This pup';
      if (!(await confirmSecondClaim(chosenDogId, { pupName, nameOf: await familyNamer() }))) throw new Error('Not recorded. Pick another pup, or cancel.');
      if (o.querySelector('#pk-paid')?.checked) {
        out = { depositDone: true, res: await recordOutcome(offer.id, 'accepted', {
          chosenDogId, date,
          depositDate: o.querySelector('#pk-dep-date').value || date,
          depositAmount: o.querySelector('#pk-dep-amount').value
        }) };
      } else {
        // Carried money that covers the deposit makes the pick place them (recordPick).
        const res = await recordPick(offer.id, { chosenDogId, date });
        out = { depositDone: !!res.depositDone, res };
      }
    }
  }, (o) => {
    const box = o.querySelector('#pk-paid');
    box?.addEventListener('change', () => { o.querySelector('#pk-paid-fields').hidden = !box.checked; });
  });
  return ok ? out : null;
}

// --- Deposit received: Paid via, and the discount with it (Payment Methods plan D31) ---
// What the deposit dialogs need: her Payment service accounts, her kennel and the
// sale's statement (the deposit with its service fee, what it covers).
export async function depositViaContext(sale, kennelId) {
  if (!sale || !editionFlags.accounts) return null;
  const [accounts, kennel, loaded] = await Promise.all([
    accountRepo.getAll(), kennelId ? kennelRepo.getById(kennelId) : null, getSaleStatement(sale)
  ]);
  const live = accounts.filter((a) => a.account_type === 'payment_service' && !a.is_archived);
  return live.length ? { accounts: live, kennel, st: loaded?.statement || null, sale } : null;
}
// The deposit's whole amount and the line under the fields ("$515.00, includes a $15.00
// service fee"), from the statement.
export function depositExpectedText(ctx) {
  const dep = ctx?.st?.deposit;
  if (!dep) return '';
  const fee = (ctx.st.charges || []).filter((c) => c.part === 'deposit' && c.component === 'service_fee').reduce((t, c) => t + c.amount, 0);
  return ` Expected deposit: ${esc(fmtMoney(dep.amount))}${fee > 0 ? `, includes a ${esc(fmtMoney(fee))} service fee (enter the deposit without it)` : ''}.`;
}
export function depositViaHtml(ctx) {
  if (!ctx) return '';
  const had = ctx.sale.deposit_paid_via_account_id || '';
  const disc = discountForPayment(ctx.sale, 'deposit');
  return `<div class="field"><label for="dv-account">Paid via</label><select id="dv-account"><option value="">—</option>${ctx.accounts.map((a) => `<option value="${esc(a.id)}"${a.id === had ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
    <div class="field field-wide" id="dv-disc"${disc ? '' : ' hidden'}><label class="check-inline"><input type="checkbox" id="dv-disc-on"${disc ? ' checked' : ''}> <span id="dv-disc-text">${disc ? esc(`${disc.label}: ${fmtMoney(disc.amount)} off`) : ''}</span></label></div>`;
}
// Wire it; → read() gives { paidVia, discount } for confirmDeposit / confirmSideDeposit.
export function wireDepositVia(o, ctx) {
  if (!ctx) return () => ({});
  let discount = null;
  const had = discountForPayment(ctx.sale, 'deposit');
  const sel = o.querySelector('#dv-account');
  const refresh = () => {
    const account = ctx.accounts.find((a) => a.id === sel.value) || null;
    const pieces = ctx.st ? duePieces(ctx.st, 'deposit') : [];
    const owed = Math.round(pieces.reduce((t, x) => t + x.owed, 0) * 100) / 100;
    discount = editionFlags.costCover && methodDiscount(ctx.kennel)
      ? methodSavings({ kennel: ctx.kennel, account, sale: ctx.sale, st: ctx.st, pieces, amount: owed }) : null;
    const before = !o.querySelector('#dv-disc').hidden;
    if (!discount && had && account?.id === ctx.sale.deposit_paid_via_account_id) discount = had;
    o.querySelector('#dv-disc').hidden = !discount;
    // A discount that just applied starts ticked.
    if (discount && !before) o.querySelector('#dv-disc-on').checked = true;
    if (discount) o.querySelector('#dv-disc-text').textContent = `${discount.label}: ${fmtMoney(discount.amount)} off${owed > 0 ? `. They send ${fmtMoney(Math.round((owed - discount.amount) * 100) / 100)}.` : ''}`;
  };
  sel.addEventListener('change', refresh);
  refresh();
  return () => ({ paidVia: sel.value || null, discount: discount && o.querySelector('#dv-disc-on').checked ? discount : null });
}

// The deposit for their pick arrived: they're placed and the turn moves on.
// `sale` (the held Sale, may be null) prefills the amount. "Date received" is the
// sale's deposit date, else today: never a credit's date (Payment Schedule plan
// §3.2a). Credits, money carried from a lost pup included, only lower what they send.
export async function depositDialog({ offer, name, pupName, sale }) {
  let res = null;
  const day = kennelToday(offer.kennel_id ? await kennelRepo.getById(offer.kennel_id) : null);
  // Their credit for funds already received pays part (or all) of the deposit.
  const sc = sale ? await getSaleCredits(sale.id) : null;
  const credited = sc?.credit?.byKey.deposit || 0;
  // Her setting can put a credited application fee toward the deposit too.
  const feePart = sale ? feeCreditSplit(sale, sc.feeCredit).deposit : 0;
  const parts = [feePart > 0 ? `${fmtMoney(feePart)} is their application fee` : '', credited > 0 ? `${fmtMoney(credited)} is covered by their credit for funds already received` : ''].filter(Boolean);
  const creditHint = parts.length
    ? (() => {
        const left = sale?.deposit_amount != null ? Math.max(0, Number(sale.deposit_amount) - feePart - credited) : null;
        const send = left == null ? '' : left > 0 ? `, so ${esc(fmtMoney(left))} is what they send` : ', so there\'s nothing more for them to send';
        return ` Of it, ${esc(parts.join(' and '))}${send}. Enter the whole deposit.`;
      })() : '';
  // A second claim on the pup (Side Sale Spec §5) ends when this deposit is recorded.
  const otherClaims = offer.chosen_dog_id
    ? pupClaims(offer.chosen_dog_id, { sales: await saleRepo.getByDog(offer.chosen_dog_id), offers: await waitlistOfferRepo.getAll() }).filter((c) => c.sale_id !== offer.sale_id && c.offer_id !== offer.id).length
    : 0;
  const via = await depositViaContext(sale, offer.kennel_id);
  let readVia = () => ({});
  const ok = await formModal({
    title: `${name}'s deposit received`,
    confirmLabel: 'Deposit received',
    bodyHtml: `<p style="margin-top:0;">For <strong>${esc(pupName)}</strong>.</p>${otherClaims ? `<div class="inline-warn">Another family also has a claim on ${esc(pupName)}. Recording this deposit ends it: a side sale is cancelled (they keep their place), another pick is let go.</div>` : ''}
      <div class="form-grid">
        <div class="field"><label>Date received</label><input id="dp-date" type="date" value="${esc((sale && sale.deposit_date) || day)}"></div>
        <div class="field"><label>Amount</label><input id="dp-amount" type="number" min="0" step="0.01" value="${esc(sale?.deposit_amount ?? '')}"></div>
        ${depositViaHtml(via)}
      </div>
      <p class="field-hint">Marks the sale deposit paid and the pup placed, and moves ${esc(name)} off the list as placed. Any other open offers they have are voided.${via ? depositExpectedText(via) : sale && sale.deposit_amount != null ? ` Expected deposit: ${esc(fmtMoney(sale.deposit_amount))}.` : ''}${creditHint}</p>`,
    onConfirm: async (o) => {
      const when = o.querySelector('#dp-date').value || day;
      res = await confirmDeposit(offer.id, { date: when, amount: o.querySelector('#dp-amount').value, ...readVia() });
    }
  }, (o) => { readVia = wireDepositVia(o, via); });
  return ok ? res : null;
}

// Hold their pick past their turn (waitlistActions.holdPick): part of the deposit, or
// none, is in. The deposit's date and time are asked; their turn ends and the next
// family is up. → holdPick's result, or null.
export async function holdPickDialog({ offer, name, pupName }) {
  let res = null;
  const day = kennelToday(offer.kennel_id ? await kennelRepo.getById(offer.kennel_id) : null);
  const ok = await formModal({
    title: `Hold ${pupName} for ${name}?`,
    confirmLabel: 'Hold the pup',
    bodyHtml: `<p style="margin-top:0;">Their turn ends now, so the next family can be offered a turn, and ${esc(pupName)} stays theirs while they send the rest of the deposit.</p>
      <div class="form-grid">
        <div class="field"><label>Deposit due by</label><input id="hp-date" type="date" min="${esc(day)}" value="${esc(offer.respond_by_date && offer.respond_by_date >= day ? offer.respond_by_date : day)}"></div>
        <div class="field"><label>Time</label><input id="hp-time" type="time" value="${esc(offer.respond_by_time || '')}"></div>
        <div class="field"><label>Received so far</label><input id="hp-amount" type="number" min="0" step="0.01" placeholder="Leave blank if nothing yet"></div>
        <div class="field"><label>Received on</label><input id="hp-amount-date" type="date" value="${esc(day)}"></div>
      </div>
      <p class="field-hint">On the public list they show "Pup selected" and ${esc(pupName)} shows reserved. Everything else stays as it is now: the sale waits on its deposit, their page shows what they still owe, and you record <strong>Deposit received</strong> when it's in. If it isn't in by then, it closes as no deposit (a pass, by your rules) and ${esc(pupName)} is available again; you can also record <strong>No deposit</strong> or <strong>Void</strong> before then. What they've sent so far is saved as a credit for funds received toward the deposit, so their page, the invoice and the deposit request ask only for the rest. Don't enter money you've already recorded as a credit.</p>`,
    onConfirm: async (o) => {
      res = await holdPick(offer.id, { date: day, until: o.querySelector('#hp-date').value, untilTime: o.querySelector('#hp-time').value || null,
        received: o.querySelector('#hp-amount').value, receivedDate: o.querySelector('#hp-amount-date').value || day });
    }
  });
  return ok ? res : null;
}

// A held pick's deadline moved (more time, or less). → the offer, or null.
export async function changeHoldDialog({ offer, name }) {
  let res = null;
  const ok = await formModal({
    title: `When is ${name}'s deposit due?`,
    confirmLabel: 'Save',
    bodyHtml: `<div class="form-grid">
        <div class="field"><label>Deposit due by</label><input id="hd-date" type="date" value="${esc(offer.respond_by_date || '')}"></div>
        <div class="field"><label>Time</label><input id="hd-time" type="time" value="${esc(offer.respond_by_time || '')}"></div>
      </div>`,
    onConfirm: async (o) => { res = await changeHoldDate(offer.id, { until: o.querySelector('#hd-date').value, untilTime: o.querySelector('#hd-time').value || null }); }
  });
  return ok ? res : null;
}

// Switch the pup they picked (they clicked the wrong one). `pups` are the pups
// they could switch to (waitlistRules.switchablePups).
export async function changePickDialog({ offer, name, currentName, pups, pupLabel }) {
  if (!pups.length) {
    await alertModal({ title: 'No other pup to switch to', message: `No other available pup in this litter matches what ${name} wants.` });
    return null;
  }
  let res = null;
  const ok = await formModal({
    title: `Change ${name}'s pup`,
    confirmLabel: 'Switch pup',
    bodyHtml: `<p style="margin-top:0;">They picked <strong>${esc(currentName)}</strong>.</p>
      <div class="field"><label>Switch to</label><select id="cp-dog">${pupOptions(pups, pupLabel)}</select></div>
      <p class="field-hint">The same sale moves to the new pup, and ${esc(currentName)} is available again. The price and deposit follow the new pup's expected amounts unless you changed them on the sale.</p>`,
    onConfirm: async (o) => {
      const chosenDogId = o.querySelector('#cp-dog').value;
      const pupName = pups.find((p) => p.id === chosenDogId)?.call_name || 'This pup';
      if (!(await confirmSecondClaim(chosenDogId, { exceptSaleId: offer.sale_id, pupName, nameOf: await familyNamer() }))) throw new Error('Not changed. Pick another pup, or cancel.');
      res = await changePick(offer.id, { chosenDogId });
    }
  });
  return ok ? res : null;
}

// Undo a pass / no response: the family's turn is back (every litter of it they
// still match, Spec §16.1). `holderName` names the family holding the kennel's turn
// now (their turn is voided), or null.
export async function undoPassDialog({ offer, name, holderName = null, removed = false }) {
  const what = offer.outcome === 'passed' ? 'pass' : 'no response';
  const lines = [
    `${name}'s ${what} is erased and doesn't count. Their turn reopens with a new respond-by date, on every litter of it they still match.`,
    removed ? 'That pass had removed them from the list, so they go back on it in their old place.' : '',
    holderName ? `${holderName} holds the turn now. Their turn will be voided (not a pass), and they're next again after ${name}. Let them know.` : ''
  ].filter(Boolean);
  if (!(await confirmModal({ title: `Undo ${name}'s ${what}?`, message: lines.join('\n\n'), confirmLabel: 'Undo it' }))) return null;
  return undoPass(offer.id);
}

// --- A lost pup (Spec §16.11) ------------------------------------------------------

// Ask whether to put a waitlist family back in line after their pup was lost (its
// sale voided, or returned for a health problem), and do it. Asked as she marks the
// sale (the Sale page) and offered on the family's page until she does. `asStatus`
// is the status the sale had before (the Sale page knows it), so what they'd paid
// is read as of then. Resolves the action's result, or null (not a waitlist
// family's lost pup, or she said not now).
export async function restoreLostPupDialog({ saleId, asStatus = null }) {
  const found = await lostSaleFamilyFor(saleId);
  if (!found) return null;
  const { kind, entry, sale } = found;
  const [kennel, contact, pup, programsById, kennelEntries, feeCredit, allSales, allDogs] = await Promise.all([
    kennelRepo.getById(entry.kennel_id),
    entry.contact_id ? contactRepo.getById(entry.contact_id) : null,
    dogRepo.getById(sale.dog_id),
    waitlistProgramRepo.getMapForKennel(entry.kennel_id),
    waitlistEntryRepo.getByKennel(entry.kennel_id),
    getSaleFeeCredit(sale.id),
    saleRepo.getAll({ includeArchived: true }),
    dogRepo.getAll({ includeArchived: true })
  ]);
  const config = waitlistConfig(kennel);
  const name = entryName(entry, contact);
  const pupName = pup?.call_name || 'their pup';
  // Their credit for funds already received stays theirs (on their entry), so only
  // what they paid beyond it is carried.
  const paid = paidBesidesCredits(sale, entry, { feeCredit, asStatus });
  const asActive = kennelEntries.map((e) => (e.id === entry.id ? { ...e, status: 'active' } : e));
  const places = overallPositions(asActive, entry.kennel_id, programsById, { sales: allSales, dogs: allDogs });
  const pos = places.get(entry.id);
  const total = places.size;
  const intro = kind === 'placed'
    ? `${esc(name)} goes back on the list in their original place, <strong>#${esc(pos)} of ${esc(total)}</strong> by the date their fee came in, with their passes as they were. They can be offered ${esc(pupName)}'s litter again.`
    : `${esc(name)} picked ${esc(pupName)} and still holds the turn. Their pick is cleared and the turn gets a new respond-by date so they can pick another pup.`;
  const next = kind === 'placed'
    ? (autoOffers(config, 'restored')
      ? 'Automatic offers are on for this, so if nobody holds a turn the next one is offered now (to them, if they\'re next).'
      : 'Nobody is offered automatically; you\'ll be told who\'s next.')
    : '';
  const credit = feeCreditAmount(feeCredit) > 0 && kind === 'placed'
    ? `<p class="field-hint">Their ${esc(fmtMoney(feeCreditAmount(feeCredit)))} application fee stays credited toward their next pup.</p>` : '';
  const money = paid > 0 ? `
      <p style="margin-bottom:4px;">They've paid <strong>${esc(fmtMoney(paid))}</strong> on ${esc(pupName)}'s sale.</p>
      <label class="check-inline" style="display:block;"><input type="radio" name="lp-money" value="carry" checked> Carry it to their next pup</label>
      <div class="field" id="lp-amount-field" style="margin:4px 0 8px 24px;"><label>Amount to carry</label><input id="lp-amount" type="number" min="0" step="0.01" value="${esc(paid.toFixed(2))}"></div>
      <label class="check-inline" style="display:block;"><input type="radio" name="lp-money" value="refund"> I'm refunding it</label>
      <p class="field-hint">Carried, it becomes a credit for funds received on their entry: it comes off what they owe for the pup they pick next, starting with that pup's own deposit. Refunded, nothing more is recorded; note the refund on the sale if you like. Either way it isn't counted as income on this sale.</p>` : '';
  let res = null;
  const ok = await formModal({
    title: kind === 'placed' ? `Put ${name} back in line?` : `Give ${name} their turn back?`,
    confirmLabel: kind === 'placed' ? 'Put them back in line' : 'Give their turn back',
    cancelLabel: 'Not now',
    bodyHtml: `<p style="margin-top:0;">${intro}</p>${next ? `<p class="field-hint">${esc(next)}</p>` : ''}${credit}${money}`,
    onConfirm: async (o) => {
      const choice = o.querySelector('input[name="lp-money"]:checked')?.value;
      const amount = choice === 'carry' ? Number(o.querySelector('#lp-amount').value) : 0;
      if (choice === 'carry' && !(amount > 0)) throw new Error('Enter the amount to carry, or choose "I\'m refunding it".');
      res = await restoreAfterLostSale(sale.id, { carry: amount > 0 ? { amount } : null });
    }
  }, (o) => {
    for (const r of o.querySelectorAll('input[name="lp-money"]')) {
      r.addEventListener('change', () => { o.querySelector('#lp-amount-field').hidden = r.value !== 'carry' || !r.checked; });
    }
  });
  if (!ok) return null;
  const [entries, litters, dogs] = await Promise.all([
    waitlistEntryRepo.getByKennel(entry.kennel_id),
    litterRepo.getAll({ includeArchived: true }),
    dogRepo.getAll({ includeArchived: true })
  ]);
  const familyNames = new Map(await Promise.all(entries.map(async (e) => [e.id, entryName(e, e.contact_id ? await contactRepo.getById(e.contact_id) : null)])));
  const dogName = (id) => dogs.find((d) => d.id === id)?.call_name || '—';
  const litterOf = (id) => { const l = litters.find((x) => x.id === id); return l ? (l.nickname || `${dogName(l.dam_id)} × ${dogName(l.sire_id)}`) : 'A litter'; };
  const lines = kind === 'placed'
    ? [`${name} is back on the list at #${pos}.`]
    : res.offers.length
      ? [`${name}'s turn is open again on ${res.offers.map((x) => litterOf(x.litter_id)).join(', ')}: respond by ${fmtDate(res.offers[0].respond_by_date)}. Let them know.`]
      : [`No other pup matches ${name} in that turn, so it ended (not a pass). They keep their place.`];
  lines.push(...describeOfferChanges(kind === 'placed' ? res : { ...res, voided: [] }, { nameOf: (id) => familyNames.get(id) || 'the next family', litterOf, fmtDate }));
  await alertModal({ title: kind === 'placed' ? `${name} is back in line` : `${name}'s turn is back`, message: lines.join('\n\n') });
  return res;
}

// A family backing out (Family Requests plan §7; D9: nothing is refunded), the one
// confirm for every way it's recorded: their request on their page (`outcome` from
// the button she tapped), End the sale… → They backed out, and Cancelled on the Sale
// page (no `outcome`: she chooses here, **They leave the list** first, the common case).
// It says what they paid, line by line; putting them back in line asks whether to
// credit it toward their next pup (all of it prefilled, hers to change); then what comes
// off with the sale, the pup back to Available (Health hold for a health reason), and a
// summary line. Approve → approveBackOut (their request, else `told`), then the
// outcome's email where the list is online. → { outcome, res } or null when she cancels.
const TOLD = Object.freeze({ id: 'told', label: 'They told you' });
export async function backOutDialog({ entryId, outcome = null, note = '' }) {
  const entry = await waitlistEntryRepo.getById(entryId);
  if (!entry) throw new Error('That family wasn\'t found.');
  const [sales, offers, entries] = await Promise.all([saleRepo.getAll(), waitlistOfferRepo.getByKennel(entry.kennel_id), waitlistEntryRepo.getByKennel(entry.kennel_id)]);
  const sale = familySale(entry, sales, offers, entries);
  if (!sale) throw new Error('They have no open sale to back out of any more.');
  const contact = entry.contact_id ? await contactRepo.getById(entry.contact_id) : null;
  const name = entryName(entry, contact);
  const pupName = (await dogRepo.getById(sale.dog_id))?.call_name || 'the pup';
  const request = hasPendingRequest(entry, 'back_out_request') ? entry.back_out_request : null;
  const items = backOutItems({ sale, events: sale.dog_id ? await eventRepo.getForSubject('dog', sale.dog_id) : [], today: todayYMD() });
  const { parts, paid, suggested } = await backOutMoney(entry, sale);
  const canMove = !isFamilyPageOnly(entry);
  const choose = !outcome;
  const health = request?.reason?.id === 'pup';
  const titles = { keep: 'Cancel the sale, keep what they paid', move: 'Cancel the sale, put them back in line' };
  const current = (o) => (choose ? o.querySelector('input[name="bo-outcome"]:checked')?.value || 'keep' : outcome);
  const readCredit = (o) => (current(o) === 'move' && paid > 0 && o.querySelector('input[name="bo-credit-yn"]:checked')?.value === 'yes'
    ? Number(o.querySelector('#bo-credit').value || 0) : 0);
  const moveHtml = `<div id="bo-move"${choose ? ' hidden' : ''}><p>They go back on your list at the end of the line, with their application, fee and history.</p>
      ${paid > 0 ? `<p style="margin-bottom:4px;"><strong>Credit what they paid toward their next pup?</strong></p>
        <label class="check-inline" style="display:block;"><input type="radio" name="bo-credit-yn" value="yes" checked> Yes</label>
        <div class="field" id="bo-credit-field" style="margin:4px 0 8px 24px;"><label for="bo-credit">Amount to credit</label><input id="bo-credit" type="number" min="0" max="${esc(paid.toFixed(2))}" step="0.01" value="${esc(suggested.toFixed(2))}">
          <p class="field-hint">Up to ${esc(fmtMoney(paid))}. It comes off what they owe for the pup they pick next, starting with that pup's deposit. Whatever you don't credit is kept.</p></div>
        <label class="check-inline" style="display:block;"><input type="radio" name="bo-credit-yn" value="no"> No, keep what they paid</label>` : ''}</div>`;
  let result = null;
  const ok = await formModal({
    title: choose ? `${name} backed out of ${pupName}` : titles[outcome], confirmLabel: 'Approve',
    bodyHtml: `<p style="margin-top:0;">${esc(backOutPaidText(parts, fmtMoney))} Nothing is refunded when a family backs out.</p>
      ${choose ? `<p style="margin-bottom:4px;"><strong>What happens to ${esc(name)}?</strong></p>
        <label class="check-inline" style="display:block;"><input type="radio" name="bo-outcome" value="keep" checked> The sale is cancelled and they leave the list (keep what they paid)</label>
        ${canMove ? '<label class="check-inline" style="display:block;"><input type="radio" name="bo-outcome" value="move"> Put them back in line</label>' : ''}` : ''}
      ${!choose && outcome === 'keep' ? '' : canMove ? moveHtml : ''}
      ${items.length ? `<p class="field-hint" style="margin:8px 0 4px;">Tick what comes off with the sale. Extras you leave unticked stay on it, still owed.</p>
        ${items.map((it, i) => `<label class="check-inline" style="display:block; margin:4px 0;"><input type="checkbox" class="bo-item" data-i="${i}"${it.remove ? ' checked' : ''}> <strong>${esc(it.label)}</strong> <span class="faint">${esc(it.kind === 'charge' ? `extra, ${it.detail}` : it.detail)}</span></label>`).join('')}` : ''}
      <label class="check-inline" style="display:block; margin:8px 0 4px;"><input type="checkbox" id="bo-pup" checked> Put ${esc(pupName)} back to
        <select id="bo-pup-to" style="width:auto;"><option value="available"${health ? '' : ' selected'}>Available</option><option value="health_hold"${health ? ' selected' : ''}>Health hold</option></select></label>
      <p class="field-hint" id="bo-summary" style="margin-top:8px;"></p>`,
    onConfirm: async (o) => {
      const chosen = current(o);
      const credit = readCredit(o);
      if (!Number.isFinite(credit) || credit < 0 || credit > paid) throw new Error(`Enter a credit from 0 to ${fmtMoney(paid)}.`);
      const remove = [...o.querySelectorAll('.bo-item:checked')].map((c) => items[Number(c.dataset.i)].id);
      const pup = o.querySelector('#bo-pup').checked ? o.querySelector('#bo-pup-to').value : null;
      const res = await approveBackOut(entry.id, { outcome: chosen, credit, remove, pup,
        ...(request ? {} : { told: { reason: note ? { ...TOLD, text: note } : TOLD } }) });
      result = { outcome: chosen, res };
    }
  }, (o) => {
    const summary = () => {
      const picked = items.map((it, i) => ({ ...it, remove: o.querySelector(`.bo-item[data-i="${i}"]`).checked }));
      const credit = readCredit(o);
      o.querySelector('#bo-summary').textContent = `${backOutSummary(current(o), { paid, credit: Number.isFinite(credit) ? credit : 0, items: picked, money: fmtMoney })}.`;
    };
    const toggle = () => {
      const move = o.querySelector('#bo-move');
      if (move) move.hidden = current(o) !== 'move';
      const field = o.querySelector('#bo-credit-field');
      if (field) field.hidden = o.querySelector('input[name="bo-credit-yn"]:checked')?.value !== 'yes';
      summary();
    };
    o.querySelectorAll('.bo-item').forEach((c) => c.addEventListener('change', summary));
    o.querySelector('#bo-credit')?.addEventListener('input', summary);
    o.querySelectorAll('input[name="bo-outcome"], input[name="bo-credit-yn"]').forEach((r) => r.addEventListener('change', toggle));
    toggle();
  });
  if (!ok || !result) return null;
  // Its own wording per outcome (where the list is online and they have an address).
  const { offerEmails } = await import('./waitlistEmailUI.js');
  await offerEmails([{ entryId: entry.id, kind: `backed_out_${result.outcome}`, extra: { request: { field: 'back_out_request', request: result.res.entry?.back_out_request || request } } }]);
  return result;
}

// End a family's sale from their page (decided 2026-10-11): the shortcut for
// editing the sale's status on the Sale page, and it does what that does next.
// The sale becomes Voided (the pup died, failed a health check, or another reason
// on your side) or, for a placed family, Cancelled (they backed out); a delivered
// sale becomes Returned instead. Then the pup is settled (salePrompts: record its
// death, Health hold, …) and, for a lost pup, she's asked whether to put the family
// back in line (restoreLostPupDialog). `onError(message)` shows a dog update that
// failed. Resolves true once the sale is ended, false when she cancels.
export async function endSaleDialog({ saleId, name, pupName, placed, onError = () => {} }) {
  const sale = await saleRepo.getById(saleId);
  if (!sale) throw new Error('That sale wasn\'t found.');
  const status = sale.status === 'delivered' ? 'returned' : 'voided';
  const options = saleEndReasonsFor(status).map((r) => ({ value: `${status}:${r.value}`, label: r.label }));
  if (status === 'voided' && placed) options.push({ value: 'cancelled:', label: 'They backed out (Cancelled)' });
  const hint = status === 'returned'
    ? `${pupName} has gone home, so the sale is marked Returned.`
    : `A pup that died or can't be sold voids the sale: nothing on it counts as income, and ${name} can be put back in line. ${placed ? 'If they backed out, it\'s Cancelled, and next you choose whether they leave the list (keeping what they paid) or go back in line.' : 'If they no longer want this pup, record a pass on their offer instead.'}`;
  let saved = null;
  let backedOut = null;
  const ok = await formModal({
    title: `End ${pupName}'s sale?`,
    confirmLabel: 'End the sale',
    danger: true,
    bodyHtml: `<p style="margin-top:0;">${esc(name)}'s sale for <strong>${esc(pupName)}</strong> (now ${esc(descriptor(SALE_STATUS, sale.status).label)}).</p>
      <div class="field"><label>What happened?</label><select id="es-why">${options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select></div>
      <div class="field"><label>About it</label><input id="es-note" type="text" placeholder="e.g. what the vet found"></div>
      <p class="field-hint">${esc(hint)} Next you'll be asked about ${esc(pupName)} and ${esc(name)}'s place, as on the Sale page.</p>`,
    onConfirm: async (o) => {
      const [newStatus, reason] = o.querySelector('#es-why').value.split(':');
      const note = o.querySelector('#es-note').value.trim();
      // They backed out: the back-out confirm records it (the family leaves the list or
      // goes back in line), never a bare Cancelled that leaves them Placed.
      if (newStatus === 'cancelled') {
        const entry = await backOutEntryFor(sale.id);
        if (entry) { backedOut = { entry, note }; return; }
      }
      saved = await saleRepo.update(sale.id, { status: newStatus, end_reason: reason || null, end_note: reason ? (note || null) : null,
        ...(!reason && note ? { notes: sale.notes ? `${sale.notes}\n${note}` : note } : {}) });
    }
  });
  if (!ok) return false;
  if (backedOut) return Boolean(await backOutDialog({ entryId: backedOut.entry.id, note: backedOut.note }));
  await promptReleasedPup(saved, { onError });
  if (restoresFamily(saved)) await restoreLostPupDialog({ saleId: saved.id, asStatus: sale.status });
  return true;
}

// --- Messaging a family yourself (decided 2026-10-08; trimmed 2026-10-10) ----------
// The app never sends a text. "Message via…" (the Communicate dialog on the
// family's page, waitlistEmailUI.communicateDialog) puts the message in front of
// her to send from whichever app she likes: Share… opens the phone's share sheet
// (Google Voice, Messenger, any app), Copy message copies it, Copy number copies
// their phone. The message carries their status page link when the list is online.

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export const canShareText = () => typeof navigator !== 'undefined' && typeof navigator.share === 'function';

// The "Message via…" panel's markup and wiring (data-mv-* attributes).
export function messageViaHtml({ phone = '', message = '' }) {
  return `<p style="margin-top:0;">${phone
      ? `To <strong>${esc(phone)}</strong> <button class="btn btn-sm" type="button" data-mv="copy-number">Copy number</button>`
      : '<span class="faint">No phone number on file for them.</span>'}</p>
    <div class="field"><label for="mv-body">Message</label><textarea id="mv-body" style="min-height:150px;">${esc(message)}</textarea></div>
    <div class="pill-row" style="margin:8px 0;">
      ${canShareText() ? '<button class="btn btn-primary btn-sm" type="button" data-mv="share">Share…</button>' : ''}
      <button class="btn btn-sm${canShareText() ? '' : ' btn-primary'}" type="button" data-mv="copy">Copy message</button>
    </div>
    <p class="field-hint" data-mv="note" role="status"></p>
    <p class="field-hint">Nothing is sent by KennelOS. ${canShareText() ? '<strong>Share…</strong> lets you pick Google Voice, Messenger or any app; or ' : ''}<strong>Copy message</strong> and paste it where you talk with them.</p>`;
}

export function wireMessageVia(o, phone) {
  const box = o.querySelector('#mv-body');
  if (!box) return;
  const note = (t) => { o.querySelector('[data-mv="note"]').textContent = t; };
  // Show the whole message, never a scrolling box: the status page link is its
  // last line, and below the fold it looks like it isn't there.
  const fit = () => { box.style.height = 'auto'; box.style.height = `${box.scrollHeight + 2}px`; };
  box.addEventListener('input', fit);
  requestAnimationFrame(fit);
  o.querySelector('[data-mv="copy-number"]')?.addEventListener('click', async () => note(await copyText(phone) ? 'Number copied.' : 'Copying isn\'t allowed here; select the number and copy it.'));
  o.querySelector('[data-mv="copy"]').addEventListener('click', async () => note(await copyText(box.value) ? 'Message copied.' : 'Copying isn\'t allowed here; select the message and copy it.'));
  o.querySelector('[data-mv="share"]')?.addEventListener('click', async () => {
    try { await navigator.share({ text: box.value }); } catch (e) { if (e?.name !== 'AbortError') note('Sharing didn\'t work here. Use Copy message instead.'); }
  });
}

// --- Credits for funds already received (receivedCredits.js) -----------------------

// Add or edit one of a family's credits: the amount and date she received it, how
// it was paid, a note, and what it can pay toward (every use ticked on a new one).
// Resolves the saved entry, or null.
export async function creditDialog({ entry, name, credit = null }) {
  let saved = null;
  const uses = credit?.applies_to || CREDIT_USE_VALUES;
  const methodOpts = `<option value="">—</option>` + PAYMENT_METHODS.map((m) => `<option${m === credit?.method ? ' selected' : ''}>${esc(m)}</option>`).join('');
  const ok = await formModal({
    title: credit ? `Edit ${name}'s credit` : `Credit for funds already received from ${name}`,
    confirmLabel: credit ? 'Save credit' : 'Add credit',
    bodyHtml: `<div class="form-grid">
        <div class="field"><label>Amount received</label><input id="cr-amount" type="number" min="0" step="0.01" value="${esc(credit?.amount ?? '')}"></div>
        <div class="field"><label>Date received</label><input id="cr-date" type="date" value="${esc(credit?.date || todayYMD())}"></div>
        <div class="field"><label>Method</label><select id="cr-method">${methodOpts}</select></div>
        <div class="field"><label>Note</label><input id="cr-note" type="text" value="${esc(credit?.note || '')}" placeholder="e.g. Early deposit, spring litter"></div>
      </div>
      <p style="margin:10px 0 4px;"><strong>It can pay toward</strong></p>
      ${CREDIT_USES.map((u) => `<label class="check-inline" style="display:block;"><input type="checkbox" data-use="${esc(u.value)}"${uses.includes(u.value) ? ' checked' : ''}> ${esc(u.label)}</label>`).join('')}
      <p class="field-hint">Money you've already received from them. It comes off what they're asked to pay, in this order, wherever you show them an amount: their status page, invoices and payment requests. Whatever isn't used yet stays as their credit.</p>`,
    onConfirm: async (o) => {
      const made = newCredit({
        amount: o.querySelector('#cr-amount').value,
        date: o.querySelector('#cr-date').value,
        method: o.querySelector('#cr-method').value,
        note: o.querySelector('#cr-note').value.trim(),
        applies_to: [...o.querySelectorAll('[data-use]:checked')].map((x) => x.dataset.use)
      });
      saved = await saveCredit(entry.id, credit ? { ...made, id: credit.id } : made);
    }
  });
  return ok ? saved : null;
}


// A turn ended because no pup was left in it (waitlistActions.watchEmptiedTurns,
// started by app.js after any change to her data): whose turn, and who holds the
// turn now or is next, so she knows who to contact. Never silent.
export async function reportEmptiedTurns(result) {
  const { words } = await changeWords();
  const lines = describeOfferChanges(result, words);
  if (!lines.length) return;
  await alertModal({ title: result.ended.length === 1 ? 'A turn ended: no pup left in it' : 'Turns ended: no pup left in them', message: lines.join('\n\n') });
}

// Families placed because their deposit is in on the sale (waitlistActions.placePaidFamilies):
// who, with which pup, and what it changed for anyone else.
export async function reportPlacedFamilies(placed) {
  const { words, pupOf } = await changeWords();
  const lines = placed.flatMap((p) => [`${words.nameOf(p.entry_id)}'s deposit is in, so ${pupOf(p.dog_id)} is theirs.`, ...describeOfferChanges(p.result || {}, words)]);
  await alertModal({ title: placed.length === 1 ? `${words.nameOf(placed[0].entry_id)} is placed` : `${placed.length} families are placed`, message: lines.join('\n\n') });
}

// The names describeOfferChanges needs, read fresh.
async function changeWords() {
  const [{ litterLabel }, entries, contacts, litters, dogs] = await Promise.all([
    import('../data/litterCheckin.js'),
    waitlistEntryRepo.getAll({ includeArchived: true }),
    contactRepo.getAll({ includeArchived: true }),
    litterRepo.getAll({ includeArchived: true }),
    dogRepo.getAll({ includeArchived: true })
  ]);
  const entriesById = new Map(entries.map((e) => [e.id, e]));
  const contactsById = new Map(contacts.map((c) => [c.id, c]));
  const littersById = new Map(litters.map((l) => [l.id, l]));
  const dogsById = new Map(dogs.map((d) => [d.id, d]));
  const words = {
    nameOf: (id) => { const e = entriesById.get(id); return e ? entryName(e, contactsById.get(e.contact_id)) : 'A family'; },
    litterOf: (id) => (littersById.get(id) ? litterLabel(littersById.get(id), dogsById) : 'A litter'),
    fmtDate
  };
  return { words, pupOf: (id) => dogsById.get(id)?.call_name || 'the pup' };
}

// After a pickup time is booked (her approval of their request, or her own booking),
// or a cancel: nothing she typed on the sale changes without
// her say. Her own boarding charge was kept: replace it with standard boarding?
// A transport fee is still on the sale: remove it?
// Her drive around a pickup (Set their pickup, the litter calendar's Book): her pickups
// already booked too close, a warning she may save past (someone else may cover one),
// and her open times it leaves no drive to, ticked unless she's unticked them (`keep`,
// a Set of ids). → html; tick boxes carry data-drive-open.
export function driveWarningHtml({ booked = [], open = [], perMile = 0, miles = 0, keep = new Set(), verb = 'Save' }) {
  const mins = (b) => Math.round(perMile * ((Number(miles) || 0) + (Number(b.miles) || 0)));
  return `${booked.length ? `<div class="inline-warn" style="margin:8px 0;"><strong>Already booked:</strong> ${booked.map((b) => `${esc(b.time)} at ${esc(b.label)}${b.who ? ` (${esc(b.who)})` : ''}, ${mins(b)} min drive between`).join('; ')}. ${esc(verb)} anyway if someone else is covering one of them.</div>` : ''}
    ${open.length ? `<div class="inline-warn" style="margin:8px 0;"><strong>Remove these open times?</strong> You can't get to them around this pickup.
      ${open.map((x) => `<label class="check-inline" style="display:flex; margin-top:4px;"><input type="checkbox" data-drive-open="${esc(x.id)}"${keep.has(x.id) ? '' : ' checked'}> ${esc(fmtDate(x.date))}, ${esc(x.time)} at ${esc(x.label)}</label>`).join('')}</div>` : ''}`;
}

export async function afterPickupApproval(res) {
  const b = res.boardingKept;
  if (b && await confirmModal({
    title: 'Replace your boarding charge?',
    message: `This pickup date has standard boarding: ${b.days} day${b.days === 1 ? '' : 's'} at ${fmtMoney(b.rate)} = ${fmtMoney(b.amount)}. The sale already has your own boarding charge (${boardingChargeText(res.sale, fmtMoney)}), so it was kept.`,
    confirmLabel: 'Use standard boarding', cancelLabel: 'Keep mine'
  })) await applyPickupBoarding(res.sale.id, b, b.rate);
  // A place's fee, when the sale had a fee of her own (waitlistActions.applyPlaceFee).
  const offer = res.fee?.offer;
  if (offer && await confirmModal({
    title: offer.fee > 0 ? `Use the ${fmtMoney(offer.fee)} transport fee?` : 'Take off the transport fee?',
    message: `Their sale has a ${fmtMoney(offer.current)} transport fee. This pickup is ${offer.fee > 0 ? fmtMoney(offer.fee) : 'no charge'} (${offer.text}).`,
    confirmLabel: offer.fee > 0 ? `Use ${fmtMoney(offer.fee)}` : 'Take it off', cancelLabel: `Keep ${fmtMoney(offer.current)}`
  })) await setTransportFee(res.sale.id, offer.fee);
  if (res.transportFeeLeft && await confirmModal({
    title: 'Remove the transport fee?',
    message: `Their sale still has a ${fmtMoney(res.transportFeeLeft)} transport fee from an earlier drop-off plan.`,
    confirmLabel: 'Remove it', cancelLabel: 'Keep it'
  })) await clearTransportFee(res.sale.id);
}

// --- A sale off their turn, waiting on its deposit (Side Sale Spec; recorded on the
// Sale page, Unified Sale plan Phase 2) -----------------------------------------------

// Its deposit arrived. Warns first when another claim on the pup will be ended.
// Resolves confirmSideDeposit's result, or null.
export async function sideDepositDialog({ sale, name, pupName }) {
  const [sales, offers] = await Promise.all([saleRepo.getByDog(sale.dog_id), waitlistOfferRepo.getAll()]);
  const others = pupClaims(sale.dog_id, { sales, offers }).filter((c) => c.sale_id !== sale.id);
  let res = null;
  // How it was paid, and the discount with it (Payment Methods plan D31).
  const entry = sale.side_entry_id ? await waitlistEntryRepo.getById(sale.side_entry_id) : null;
  const via = await depositViaContext(sale, sale.kennel_id || entry?.kennel_id);
  let readVia = () => ({});
  const ok = await formModal({
    title: `Deposit from ${name}`,
    confirmLabel: 'Record the deposit',
    bodyHtml: `<div class="form-grid">
        <div class="field"><label>Deposit received</label><input id="sd-date" type="date" value="${esc(todayYMD())}"></div>
        <div class="field"><label>Amount</label><input id="sd-amount" type="number" min="0" step="0.01" value="${sale.deposit_amount != null ? esc(sale.deposit_amount) : ''}"></div>
        ${depositViaHtml(via)}
      </div>
      ${others.length ? `<div class="inline-warn">${others.length === 1 ? 'Another family also has a claim' : 'Other families also have claims'} on ${esc(pupName)}. Recording this deposit ends ${others.length === 1 ? 'it' : 'them'}: a sale waiting on its deposit is cancelled (they keep their place), a turn pick is let go (their turn stays open on the pups left).</div>` : ''}
      <p class="field-hint">${esc(pupName)} becomes theirs and ${esc(name)} is placed. No turn moves on.${depositExpectedText(via)}</p>`,
    onConfirm: async (o) => {
      const date = o.querySelector('#sd-date').value || todayYMD();
      res = await confirmSideDeposit(sale.id, { date, paidDate: date, amount: o.querySelector('#sd-amount').value, ...readVia() });
    }
  }, (o) => { readVia = wireDepositVia(o, via); });
  return ok ? res : null;
}

// Cancel it. Resolves cancelSideSale's result, or null.
export async function cancelSideSaleDialog({ sale, name, pupName }) {
  const restore = sale.side_holds_pup && sale.side_prior_disposition && sale.side_prior_disposition !== 'available';
  const ok = await confirmModal({
    title: 'Cancel the sale?',
    message: `${pupName}'s sale to ${name} is cancelled. ${name} keeps their place on the list, and it never counts as a pass.${restore ? ` ${pupName} goes back to ${descriptor(DISPOSITION, sale.side_prior_disposition)?.label || sale.side_prior_disposition}.` : ''}`,
    confirmLabel: 'Cancel the sale', cancelLabel: 'Keep it', danger: true
  });
  return ok ? cancelSideSale(sale.id, { date: todayYMD() }) : null;
}
