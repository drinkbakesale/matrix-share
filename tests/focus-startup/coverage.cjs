'use strict';
// The sub-scenarios each frozen case (oracle/cases.json) is made of. A case passes only if every listed scenario ran to the end,
// made assertions, and made each assertion it exists for (a label pattern): a positive assertion count alone is not coverage.
const AUTH = ['forged mac', 'tampered group list', 'tampered group representative', 'tampered surface url', 'tampered lease', 'wrong browser', 'wrong generation',
  'extended expiry', 'extra unsigned key', 'unknown snapshot version (validly signed)', 'expired snapshot (validly signed)', 'an old server that sends no snapshot',
  ...['"garbage"', '42', 'null', '{"v":3}', '[]'].map(j => `unknown snapshot value ${j}`),
  'missing focus window', 'ambiguous focus (two tabs show it)', 'expired focus lease', 'revoked pairing (401)'];
const R = (name, ...labels) => ({ name, labels });
const REQUIRED = {
  'Sweep::lifecycle': ['no selection', 'selected B'].map(t => R(`lifecycle: ${t}`, /initial registration pulls every pre-existing/, /new marker, unchanged instance/, /lease expiry then a new registration/, /while the lease is expired nothing moves/, /hello generation reconnect/, /extension reload/, /do not drag a manually moved window back/, /next real recovery does pull it/)),
  'Sweep::history': [
    R('history: liveness loss, sidecar restart and bridge reconnect', /precondition: the conversation has no inventory/, /sidecar restart/, /both extant previously reported groups sweep/, /bridge reconnect/),
    R('history: closed representative, second member remains', /another member remains/),
    R('history: 45 simultaneous groups', /45 reported groups are all in the signed snapshot/, /every one of 45 reported windows/),
    R('history: more than 10 historical reports from one conversation', /keeps only 10 of the 14/, /all 14 reported groups remain owned/, /all 14 historically reported windows sweep/),
    R('history: lookalike and another pairing\'s report', /lookalike and another browser/, /name only this browser/),
    R('history: stale ids after a genuinely new Chrome session', /same Chrome session/, /reload \/ reconnect/, /genuinely new Chrome session/, /stale-id window is not relocated/),
    R('history: older sidecar seeding and pruning', /seeded groups/, /pruned the persisted ledger/, /group history alone/)],
  'Sweep::shared_existing': [
    R('shared_existing: two shared sources, recency inconsistent with window ids', /most recently focused eligible window \(4\)/, /before any source geometry/, /destination order/, /pinned flags conserved/, /active tab \(32\)/, /Claude tab ids, groups, windows and urls unchanged/, /second eligible window is unchanged/, /no window or tab was created/),
    R('shared_existing: a woken worker loads the persisted focus recency before choosing the active user tab', /although this worker saw no focus event/, /persisted recency also picked the same destination/),
    R('shared_existing: a destination that gained a reported group is not eligible', /gained a reported group is not a destination/, /pulled in after its own user tabs moved out/)],
  'Sweep::shared_fallback': [
    R('shared_fallback: two shared sources, one fallback window, duplicates, displacement and reload', /exactly one window was created/, /no blank tab/, /pinned flags and urls conserved/, /active tab is active/, /exactly one extra window exists/, /fallback is reused/, /new user tab joined it/),
    R('shared_fallback: transient tabs.move failure keeps one fallback window', /transient tabs.move failure does not mark the sweep done/, /exactly one fallback window and no lost tabs/),
    R('shared_fallback: pure Claude windows and no user tabs create zero windows', /zero windows/)],
  'Sweep::selection_order': [
    R('selection_order: recovery and a concurrently delivered placement command', /all end normal at the exact focus bounds/, /raised last and is the focused window/, /nothing was minimized/, /documents view/),
    R('selection_order: a newer selection supersedes older work at an awaited barrier', /the older one \(B\) had no effect/, /A is the last raised/),
    R('selection_order: no selection still sweeps everything', /no selection: all three windows sweep/),
    R('selection_order: the selected group survives the closure of its representative tab', /representative tab closed/),
    R('selection_order: a shared selected window cannot move before evacuation', /moved out before the selected shared window/, /window_shared/)],
  'Sweep::safety_races': [
    R('safety_races: a source closes during the membership read', /closed mid-read/),
    R('safety_races: a duplicate focus URL appears at the focus read', /ambiguous focus/),
    R('safety_races: a tab joins a reported group while the transfer awaits its read', /became Claude-owned meanwhile/),
    R('safety_races: the destination closes mid-transfer', /destination closed mid-transfer/),
    R('safety_races: the destination changes at the destination read', /barrier is reached at the destination read/, /most recent destination closed before it was chosen/),
    R('safety_races: the planned destination is revalidated at the second source', /planned destination closed before the next source/),
    R('safety_races: the snapshot expires during the sweep', /snapshot expires during the sweep: no effect/),
    R('safety_races: the connection generation changes during the sweep', /connection generation changes during the sweep: no effect/),
    R('safety_races: the focus registration is replaced during the sweep', /registration is replaced during the sweep: no effect/, /new registration then sweeps the rest/),
    R('safety_races: the pairing is replaced during the sweep', /pairing is replaced during the sweep: no effect/, /never inherits the old authority/),
    R('safety_races: a newer selection replaces the old one during a sweep', /replaced selection \(B\) is never raised/),
    R('safety_races: a one-time windows.update failure converges', /unfinished, not successful/, /bounded retry converges/),
    R('safety_races: a one-time tabs.move failure converges', /retry converges with no duplicate or missing tab/),
    R('safety_races: a persistent failure is bounded, reported as failure and retried by a later epoch', /terminates bounded work, reports failure/, /not retried forever/, /later recovery epoch retries it/)],
  'Sweep::authority_compat': [...AUTH.map(a => R(`authority_compat: ${a}`, /zero mutations, no crash/)),
    R('authority_compat: lookalike never counts, redirected reported group still eligible', /lookalike never counts/),
    R('authority_compat: legacy focus and placement authentication and ordering', /forged legacy focus command is refused/, /tampered legacy focus command is refused/, /valid legacy focus command still focuses/, /older placement revision is refused/, /forged placement command is refused/),
    R('authority_compat: shipped extension facts (permissions, key, version, call sites)', /permissions unchanged/, /pinned extension key/, /manifest version differs from 1.5.0/, /tabs.move and windows.create exist only in sweep-core/)],
  'Sweep::new_window': [
    R('new_window: window, then group, then report', /window alone: no effect/, /grouped but not yet reported/, /report makes it snap/, /duplicate creation\/group\/report events and renewals/),
    R('new_window: report, then window with its group', /report for a group that has no window yet/, /snapped once/),
    R('new_window: window with group, report later', /not reported yet is left alone/, /late report: snapped exactly once/),
    R('new_window: a shared new window evacuates user tabs before placement', /user tab moved to the existing window first/),
    R('new_window: the production gate: first window once, immediate navigation, lifetime limit, no recovery window', /first bootstrap is allowed and creates exactly one window/, /right after the create is permitted without another inventory/, /targeted the created tab/, /second bootstrap while the group lives is refused/, /no replacement window is allowed/, /--recover cannot buy a replacement window/, /created in an existing group is navigated immediately/),
    R('new_window: redirected and vanished reserved operations resolve (L-008)', /recovery never arranges a replacement window/, /redirected navigation resolves/, /vanished group resolves a reserved create/, /vanished tab resolves a reserved navigation/)],
  'Chromium::existing_destination': [R('chromium: B selected, then displaced, then a real reload', /B is the last raised window/, /only tabs the extension moved are the user's tabs/), R('chromium: no selection', /no selection the sweep still ran/)],
  'Chromium::reload': [R('chromium: reload observation', /a real chrome.runtime.reload happened/, /recorder continuity/, /after reload: A is normal at the exact focus bounds/, /evacuated to the existing destination/, /every window and tab is accounted for/)],
  'Chromium::fallback': [R('chromium: fallback, two shared sources, then a real reload', /exactly one application-created window/, /two shared sources/, /after displacement and a real reload the fallback window is reused/), R('chromium: pure-Claude control', /pure-Claude control/)],
  'Chromium::base_red': [R('chromium: the exact base under the same scenario', /EXPECTED BASE FAILURE 1/, /EXPECTED BASE FAILURE 2/, /EXPECTED BASE FAILURE 3/)],
};

// -> list of problems (empty = the case's scenarios all ran with their assertions)
function check(id, scenarios, subs) {
  const need = REQUIRED[id]; if (!need) return [`no coverage declared for ${id}`];
  const out = [];
  for (const r of need) {
    const sc = scenarios.find(x => x.name === r.name);
    if (!sc) { out.push(`required scenario never ran: ${r.name}`); continue; }
    if (sc.error) out.push(`scenario did not finish: ${r.name}`);
    if (!sc.assertions) out.push(`scenario made no assertions: ${r.name}`);
    const mine = subs.filter(x => x.scenario === r.name);
    for (const re of r.labels) if (!mine.some(x => re.test(x.label))) out.push(`${r.name}: no assertion matching ${re}`);
  }
  const names = new Set(need.map(r => r.name));
  for (const sc of scenarios) if (!names.has(sc.name)) out.push(`unlisted scenario ran (add it to coverage.cjs): ${sc.name}`);
  return out;
}
module.exports = { REQUIRED, check };
