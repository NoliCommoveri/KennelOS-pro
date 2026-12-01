// cloudDevices.js — a lost device: erase it from another one, and free its Pro
// license (Cloud Phase 1 plan §2.5).
//
// The server can't reach a device; it can only answer one. So:
//   - every signed-in device checks in (checkIn), whether or not it has
//     anything to back up: on the first page of a browsing session, when the
//     app comes back to the foreground or back online (at most once a minute),
//     and on any other page load at most every 15 minutes (this is a
//     multi-page app: every navigation is a load). app.js starts it BEFORE the Pro license gate, so a device
//     whose license was already released (and walls) still hears the erase.
//   - any request that meets 401 device_erased, the check-in or any other,
//     erases this device (cloudApi's setErasedHandler → eraseThisDevice).
// Freeing a license is the owner's browser calling Lemon Squeezy with the key
// and the lost device's activation id, which the check-in reported. The key
// never goes to our server.
import * as api from './cloudApi.js';
import { isCloudAvailable } from './cloudConfig.js';
import { sessionToken, currentAccount, markSessionExpired, recordEmailChangeState } from './cloudAuth.js';
import {
  getCloudBackupState, updateCloudBackupState, getProLicense,
  getPendingEraseAck, setPendingEraseAck, clearPendingEraseAck,
  getPendingAssistEnd, setPendingAssistEnd, clearPendingAssistEnd
} from '../settings.js';
import { isLicenseGated, deactivate } from '../license.js';
import { eraseThisDevice as wipeThisDevice } from '../appReset.js';
import { forgetAllPasskeys } from './vaultPasskey.js';
import { forgetAlertsHere } from './cloudNotify.js';
import { getVaultKey } from './vaultKeyStore.js';
import { accountCheck } from './vaultCrypto.js';

export const CHECK_IN_EVERY_MS = 15 * 60 * 1000;
export const CHECK_IN_MIN_GAP_MS = 60 * 1000;
const SESSION_MARK = 'kennelOS.deviceCheckStarted';
export const NOTICE_CACHE = 'kennelOS.cloudNotices';
export const DEVICE_ERASED_EVENT = 'kennelos:deviceerased';

export function cacheNotices(notices) {
  try { globalThis.sessionStorage?.setItem(NOTICE_CACHE, JSON.stringify(notices)); } catch { /* fine */ }
}

const currentProgramId = () => currentAccount()?.programId || null;

// The Pro activation this device holds, for the device list. Lite has none.
function thisLicenseInstanceId() {
  return isLicenseGated() ? getProLicense()?.instanceId || null : null;
}

// --- The check-in ---------------------------------------------------------------
// Resolves { notices } after a check-in, { erased: true } when this device was
// erased, or null (no sign-in, throttled, offline, expired). Never throws.
let inFlight = null;

// `minGapMs`: skip if the last check-in was more recent than this.
export function checkIn({ force = false, minGapMs = CHECK_IN_EVERY_MS } = {}) {
  if (!isCloudAvailable()) return Promise.resolve(null);
  const token = sessionToken();
  if (!token) return Promise.resolve(null);
  if (inFlight) return inFlight;
  if (!force && sinceLastCheckIn() < minGapMs) return Promise.resolve(null);
  inFlight = (async () => {
    try {
      const res = await api.checkIn(token, { licenseInstanceId: thisLicenseInstanceId() });
      const notices = Array.isArray(res.notices) ? res.notices : [];
      updateCloudBackupState({ lastCheckInAt: new Date().toISOString() });
      cacheNotices(notices);
      recordEmailChangeState(res.emailChange); // Phase 1 plan §2.6
      if (res.recoveryCheckNeeded) await saveRecoveryCheck(token); // §2.7
      return { notices };
    } catch (err) {
      if (err instanceof api.CloudErasedError) {
        await eraseThisDevice(token);
        return { erased: true };
      }
      if (err instanceof api.CloudAccountDeletedError) {
        await accountDeleted(token, err.erase);
        return { erased: err.erase, accountDeleted: true };
      }
      if (err instanceof api.CloudAuthError) markSessionExpired();
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

// The account-recovery check (Phase 1 plan §2.7): when the server has none for
// this vault and this device holds its key, save it. Best effort: another
// device, or the next check-in, does it otherwise. → true when sent.
export async function saveRecoveryCheck(token = sessionToken(), programId = currentProgramId()) {
  if (!isCloudAvailable() || !token || !programId) return false;
  try {
    const vault = await getVaultKey(programId);
    if (!vault) return false;
    await api.saveRecoveryCheck(token, { keyId: vault.keyId, check: await accountCheck(vault.key, vault.keyId) });
    return true;
  } catch {
    return false;
  }
}

const sinceLastCheckIn = () => Date.now() - (Date.parse(getCloudBackupState().lastCheckInAt || '') || 0);

// app.js, every page, before the license gate: finish an interrupted erase's
// acknowledgment, check in, and check in again whenever the app returns to the
// foreground or the connection returns.
let booted = false;
export function bootDeviceCheck({ win = globalThis } = {}) {
  if (!isCloudAvailable()) return;
  let coldStart = false;
  try {
    coldStart = !win.sessionStorage?.getItem(SESSION_MARK);
    win.sessionStorage?.setItem(SESSION_MARK, '1');
  } catch { /* no sessionStorage: treat as a later page */ }
  finishEraseAck();
  finishAssistEnd();
  checkIn({ minGapMs: coldStart ? CHECK_IN_MIN_GAP_MS : CHECK_IN_EVERY_MS });
  if (booted) return;
  booted = true;
  const again = () => { finishEraseAck(); finishAssistEnd(); checkIn({ minGapMs: CHECK_IN_MIN_GAP_MS }); };
  win.addEventListener?.('online', again);
  win.document?.addEventListener?.('visibilitychange', () => { if (win.document.visibilityState === 'visible') again(); });
}

// --- Erased: this device wipes itself -------------------------------------------
// Everything goes (appReset.eraseThisDevice). Then, best effort, its Pro
// activation is released from here too, in case the owner didn't free it from
// their other device, and the server is told the erase happened. The page
// reloads onto first run.
let erasing = null;

// `endHelpToken`: support's helper device handing back without reaching the server
// (review K05-8). The wipe doesn't wait for it; the token is kept past the wipe and
// End help is sent when the device is next online (finishAssistEnd).
export function eraseThisDevice(token = sessionToken(), { endHelpToken = null } = {}) {
  if (!erasing) erasing = doErase(token, endHelpToken).finally(() => { erasing = null; });
  return erasing;
}

async function doErase(token, endHelpToken = null) {
  const license = getProLicense();
  // No alerts for the account once its records are gone (review K12-8): an erase
  // and support's hand-back both come through here.
  await forgetAlertsHere(token);
  await stopWebsiteLinksHere();
  await wipeThisDevice();
  if (token) setPendingEraseAck(token);
  if (endHelpToken) setPendingAssistEnd(endHelpToken);
  try { globalThis.dispatchEvent?.(new CustomEvent(DEVICE_ERASED_EVENT)); } catch { /* no window */ }
  const licenseReleased = license ? await deactivate(license) : false;
  await finishEraseAck({ licenseReleased });
  await finishAssistEnd();
  try { globalThis.location?.reload?.(); } catch { /* not a browser */ }
}

// Support's helper devices whose help has ended (signed out, nothing waiting on them):
// her device list shows them as one line, since support often helps from a private tab
// that is a new device every time (the owner, 2026-11-27). A helper still signed in, or
// one with an erase or a Pro activation to act on, keeps its own row.
// → { devices (the rest, in order), support: { count, lastSeenAt } | null }.
export function collapseEndedHelpers(devices = []) {
  const ended = (d) => d.helper && d.status !== 'signed-in' && !d.erase && !d.licenseInstanceId && !d.thisDevice;
  const gone = devices.filter(ended);
  const lastSeenAt = gone.map((d) => d.lastSeenAt).filter(Boolean).sort().pop() || null;
  return { devices: devices.filter((d) => !ended(d)), support: gone.length ? { count: gone.length, lastSeenAt } : null };
}

// Before a wipe, each KennelPort website link on this device is stopped there, so her
// Site Manager's Link KennelOS list doesn't keep a device that no longer exists (support's
// Hand back above all, often from a private tab). Best effort, a few seconds at most:
// offline, KennelPort stops a support link by itself after a day unused, and she can
// Stop this device there. The kennel's own records are left alone (they're being wiped).
export const STOP_LINKS_WAIT_MS = 4000;
async function stopWebsiteLinksHere() {
  try {
    const [{ allWebsiteLinks }, { stopLink }] = await Promise.all([import('../kennelportLinkStore.js'), import('../kennelportApi.js')]);
    const links = await allWebsiteLinks();
    if (!links.length) return;
    await Promise.race([
      Promise.allSettled(links.map((l) => stopLink(l.token))),
      new Promise((resolve) => setTimeout(resolve, STOP_LINKS_WAIT_MS))
    ]);
  } catch { /* the wipe goes ahead regardless */ }
}

// An End help a helper device couldn't send when it handed back: sent now. Kept
// through offline failures; any answer at all (ended, or the session already gone)
// clears it.
export async function finishAssistEnd() {
  const token = getPendingAssistEnd();
  if (!token || !isCloudAvailable()) return false;
  try {
    await api.endAssistHelp(token);
  } catch (err) {
    if (err instanceof api.CloudOfflineError) return false;
  }
  clearPendingAssistEnd();
  return true;
}

api.setErasedHandler((token) => eraseThisDevice(token));

// The account was deleted on purpose (401 account_deleted): first tell the
// password manager to drop its passkeys (they can never unlock anything again),
// then, when support asked for a fresh start, erase this device as above;
// otherwise keep its records and drop the dead session.
let deletingAccount = null;
export function accountDeleted(token = sessionToken(), erase = false) {
  if (!deletingAccount) deletingAccount = onAccountDeleted(token, erase).finally(() => { deletingAccount = null; });
  return deletingAccount;
}

async function onAccountDeleted(token, erase) {
  forgetAllPasskeys(currentAccount()?.programId);
  if (erase) return eraseThisDevice(token);
  markSessionExpired();
}

api.setAccountDeletedHandler((token, erase) => accountDeleted(token, erase));

// Tell the server this device is erased. Kept until it lands: an offline
// failure keeps the token for the next try; any answer at all clears it.
export async function finishEraseAck({ licenseReleased = false } = {}) {
  const token = getPendingEraseAck();
  if (!token || !isCloudAvailable()) return false;
  try {
    await api.ackErase(token, { licenseReleased });
  } catch (err) {
    if (err instanceof api.CloudOfflineError) return false;
  }
  clearPendingEraseAck();
  return true;
}

// --- The owner's side: the device list ---------------------------------------------
function requireToken() {
  if (!isCloudAvailable()) throw new api.CloudUnavailableError();
  const token = sessionToken();
  if (!token) throw new api.CloudAuthError({ status: 401, code: 'unauthorized' });
  return token;
}

// → [{ id, label, lastSeenAt, status, licenseInstanceId, erase, thisDevice, backing }]
//   status: 'signed-in' | 'signed-out' (an erase still reaches it) |
//           'signed-out-here' (it signed itself out: an erase can't reach it)
//   erase:  null | { requestedAt, confirmedAt }
export async function listDevices() {
  return (await api.listDevices(requireToken())).devices || [];
}

// Throws CloudRequestError 'reauth_required' when this sign-in is more than 15
// minutes old: send a code (cloudAuth.startSignIn) and pass { email, code }.
export async function requestErase(deviceId, reauth = {}) {
  await api.eraseDevice(requireToken(), deviceId, reauth);
}

export async function cancelErase(deviceId) {
  await api.cancelErase(requireToken(), deviceId);
}

// Releases the lost device's Lemon Squeezy activation with this license key.
// True when the slot came back; false when Lemon Squeezy refused (a different
// key, already released, offline). The server only hears that it's done.
export async function releaseDeviceLicense(device, key) {
  const token = requireToken();
  if (!device?.licenseInstanceId) return false;
  const released = await deactivate({ key: String(key ?? '').trim(), instanceId: device.licenseInstanceId });
  if (!released) return false;
  try { await api.markLicenseReleased(token, device.id); } catch { /* the slot is free either way */ }
  return true;
}
