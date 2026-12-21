// Matrix focus bridge - service worker. Wires the injected core to the real Chrome APIs.
importScripts('placement-core.js', 'sweep-core.js', 'snap-core.js', 'open-core.js', 'session-core.js', 'bridge-core.js');

// Session windows (session-core.js, docs/spec-session-windows.md): each Matrix session owns ONE Chrome window. This
// worker focuses it when the session is selected in Matrix, moves a restarted Claude's new tab group into it (and hands
// over the earlier conversation's tabs), and opens pages Matrix asks for in it. The older companion placement and
// window sweep (placement-core.js, sweep-core.js, snap-core.js) are loaded for compatibility but switched off.

// Self-update: this is an unpacked extension, so its files on disk can change under it. When the
// manifest version on disk differs from the running one, reload so the new code takes over without
// anyone visiting chrome://extensions.
async function checkForUpdate() {
  try {
    const disk = await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json();
    if (disk && disk.version && disk.version !== chrome.runtime.getManifest().version) chrome.runtime.reload();
  } catch { /* unreadable mid-write: try again on the next alarm */ }
}

const storage = {
  get: k => chrome.storage.local.get(k),
  set: o => chrome.storage.local.set(o),
  getSession: k => chrome.storage.session.get(k),
  setSession: o => chrome.storage.session.set(o),
};
// The Chrome run this worker belongs to. It survives an extension reload (storage.local) but not a browser restart
// (onStartup mints a new one), because Chrome reuses tab-group ids after a restart and Matrix must not let ids it was
// told about in an earlier run own windows in this one. storage.session is cleared by both, so it marks "worker is
// new": then onStartup decides (briefly waiting for it) whether the run is new.
let startupSeen = false; let startupWake = null;
chrome.runtime.onStartup.addListener(() => { startupSeen = true; if (startupWake) startupWake(); });
const newSessionId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
let sessionOnce = null;
const browserSession = () => (sessionOnce = sessionOnce || computeSession());     // one answer per worker, however many callers ask at once
async function computeSession() {
  const stored = (await chrome.storage.local.get('browserSession')).browserSession;
  const marked = (await chrome.storage.session.get('sessionMarker')).sessionMarker;
  if (stored && marked) return stored;                       // an ordinary worker restart inside the same Chrome run
  if (stored && !startupSeen) await new Promise(res => { startupWake = res; setTimeout(res, 1500); });
  const id = !stored || startupSeen ? newSessionId() : stored;
  await chrome.storage.local.set({ browserSession: id });
  await chrome.storage.session.set({ sessionMarker: 1 });
  return id;
}
// Session windows (session/1) replace the companion placement/sweep: each session keeps its own window, and selecting a
// session in Matrix brings that window forward. Placement and snap stay in the code for old servers but are off here.
const bridge = MatrixFocusBridge.createBridge({ chrome, fetch: (u, i) => fetch(u, i), storage, browserSession, inventory: true, session: true, placement: false, snap: false });
let runPromise = null;

// Terminal provisioning: an unpaired install adopts pairing.local.json from its own folder (0600, never committed;
// delete it once the bridge is connected). The options page does the same by hand.
async function importPairing() {
  const have = (await chrome.storage.local.get('config')).config;
  let c;
  try { c = await (await fetch(chrome.runtime.getURL('pairing.local.json'), { cache: 'no-store' })).json(); } catch { return; }
  if (!c || typeof c.token !== 'string' || !/^[0-9a-f]{12}$/.test(String(c.browserId)) || !MatrixFocusBridge.endpointOk(c).ok) return;
  // The folder's pairing is adopted once per credential: re-running browser-setup mints a new one and it replaces the
  // stored pairing, but a pairing entered by hand in the options page is never overwritten by an already-adopted file.
  const seen = (await chrome.storage.local.get('importedBrowserId')).importedBrowserId;
  if (seen === c.browserId || (have && have.browserId === c.browserId)) return;
  await chrome.storage.local.set({ importedBrowserId: c.browserId });
  await chrome.storage.local.set({ config: { endpoint: c.endpoint, token: c.token, browserId: c.browserId, allowLoopback: !!c.allowLoopback } });
}

function start() {
  if (!runPromise) runPromise = importPairing().then(() => bridge.run()).finally(() => { runPromise = null; });
  return runPromise;
}

// An MV3 worker is stopped when idle. The alarm and every browser start wake it and resume polling.
chrome.alarms.create('matrix-focus-poll', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'matrix-focus-poll') { start(); checkForUpdate(); } });
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
// Pairing or unpairing in the options page restarts the loop with the new (or no) credential.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.config) return;
  bridge.stop();
  (runPromise || Promise.resolve()).then(() => bridge.loadConfig()).then(start);
});
start();

