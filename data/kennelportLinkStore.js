// kennelportLinkStore.js — her KennelPort website link, per own kennel, on THIS
// device only (KennelPort plan 5.5, decision 11: each device links once). Rows
// `kennelport:<kennel id>` in the device-only `device_secrets` table (db.js),
// beside the vault key and her Stripe keys; this module is the only
// reader/writer of the `kennelport:` rows.
//
// A row: { token, site: { name, website, extras_info_url, waitlist_page,
// kennelos_prices }, device_label, linked_at, last_sent_at, last_summary, sent }.
// `sent`: the last bundle this device sent (less its id and time), so Kels can
// say what an update would change (siteExport.bundleChanges).
// `portal_sent`, `portal_known`, `portal_sent_at`, `portal_checked_at`: the puppy portal's family feed
// as this device last sent it (portalFeedSync.js), so an unchanged feed isn't sent
// again and what has gone since goes as `removed`.
// `site` is what KennelPort said last (each answer refreshes it). `kept_website`:
// the site address she said Keep mine to, for the kennel record's website.
// A device choice, like the rest of the row. `site_checked_at`: when the website strip last
// asked the site for its facts (kennelportLink.refreshWebsiteFacts).
//
// Never in exportAll, a backup, a snapshot, a sync or a restore (db.dataTables()
// leaves device_secrets out), so a restored or synced device connects on its own.
// Reset App clears it with every other table. Not kennel data, so writing it
// doesn't mark the cloud backup dirty (tests/cloudDirty.test.js).
import { db } from './db.js';
import { setWebsiteStripCache } from './settings.js';

// A link, an Update website or the site's own answer changes what the website
// strip compares against, so its kept answer is dropped and the next page
// compares again (assets/websiteBanner.js, Load Performance plan D7).
const forgetStrip = () => setWebsiteStripCache(null);

const rowId = (kennelId) => `kennelport:${kennelId}`;

export async function getWebsiteLink(kennelId) {
  if (!kennelId) return null;
  const row = await db.device_secrets.get(rowId(kennelId));
  return row && row.token ? row : null;
}

export async function setWebsiteLink(kennelId, { token, site, device_label = '' }) {
  await db.device_secrets.put({ id: rowId(kennelId), kennel_id: kennelId, token, site: site || null, device_label, linked_at: new Date().toISOString(), last_sent_at: null, last_summary: null });
  forgetStrip();
}

// After an answer from KennelPort: the site's facts, and after an Update website
// its summary and when.
export async function noteWebsiteAnswer(kennelId, { site, summary, kept_website, sent } = {}) {
  const row = await getWebsiteLink(kennelId);
  if (!row) return;
  await db.device_secrets.put({
    ...row,
    ...(site ? { site } : {}),
    ...(kept_website ? { kept_website } : {}),
    ...(sent ? { sent } : {}),
    ...(summary ? { last_summary: summary, last_sent_at: new Date().toISOString() } : {})
  });
  forgetStrip();
}

// The site's facts, asked for on their own (kennelportLink.refreshWebsiteFacts). The
// strip's kept compare goes only when they changed. → whether they did.
export async function noteWebsiteFacts(kennelId, site) {
  const row = await getWebsiteLink(kennelId);
  if (!row) return false;
  const changed = Boolean(site) && JSON.stringify(site) !== JSON.stringify(row.site);
  await db.device_secrets.put({ ...row, ...(changed ? { site } : {}), site_checked_at: new Date().toISOString() });
  if (changed) forgetStrip();
  return changed;
}

// After the portal's family feed was sent (portalFeedSync.js): what went, and
// what it stands for. `site` refreshes the facts (portal_feed off, say).
// `checked`: the site was just asked for its facts (portal_checked_at).
export async function notePortalSent(kennelId, { sent, known, site, checked = false } = {}) {
  const row = await getWebsiteLink(kennelId);
  if (!row) return;
  await db.device_secrets.put({
    ...row,
    ...(site ? { site } : {}),
    ...(checked ? { portal_checked_at: new Date().toISOString() } : {}),
    ...(sent ? { portal_sent: sent, portal_known: known || [], portal_sent_at: new Date().toISOString() } : {})
  });
  // What the site takes may have changed with its facts: compare again.
  if (site && JSON.stringify(site) !== JSON.stringify(row.site)) forgetStrip();
}

// How the puppy portal's last send went (portalFeedSync.js), for Settings' Your
// website card: { at, status: 'sent' | 'error' | 'skipped', reason, message,
// families (how many went), summary (KennelPort's counts), failed (what it couldn't
// take in, by KennelOS id) }.
export async function notePortalResult(kennelId, result) {
  const row = await getWebsiteLink(kennelId);
  if (!row) return;
  await db.device_secrets.put({ ...row, portal_last: { at: new Date().toISOString(), ...result } });
}

// Every website link on this device (one per kennel): the tokens an erase stops first.
export async function allWebsiteLinks() {
  return (await db.device_secrets.toArray()).filter((r) => String(r.id).startsWith('kennelport:') && r.token);
}

export async function clearWebsiteLink(kennelId) {
  if (kennelId) await db.device_secrets.delete(rowId(kennelId));
  forgetStrip();
}

// Is a website linked for any kennel on this device? (Kels asks about the
// website only then.)
export async function anyWebsiteLink() {
  return (await db.device_secrets.toArray()).some((r) => String(r.id).startsWith('kennelport:') && r.token);
}
