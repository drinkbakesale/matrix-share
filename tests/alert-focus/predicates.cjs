'use strict';
// Predicates over the extension's recorded Chrome calls (chrome.cjs: each record has api, args, done, ok, error).
// They are pure so the harness can prove them against counterexamples (see selfCheck, run by Alert::target_safety).
const FORBIDDEN = /^(tabs\.(create|move|group|ungroup|remove|reload|duplicate|discard|goBack|goForward)|windows\.(create|remove)|tabGroups\.(update|move)|scripting\..*)$/;
const NAV_KEYS = ['url', 'pendingUrl'];

const propsOf = x => { const a = x.args || []; return a.length && a[0] && typeof a[0] === 'object' ? a[0] : (a[1] || {}); };
// tabs.update carrying a navigation URL (activation - {active:true} - is allowed).
const navigations = calls => calls.filter(x => x.api === 'tabs.update' && NAV_KEYS.some(k => propsOf(x)[k] !== undefined && propsOf(x)[k] !== null));
// Everything an alert path must never do: create/split/move/close windows, groups or tabs, inject, or navigate.
const violations = calls => calls.filter(x => FORBIDDEN.test(x.api)).concat(navigations(calls));
const focusCalls = calls => calls.filter(x => x.api === 'windows.update' && x.args && x.args[1] && x.args[1].focused === true);
// The LAST focus request must have been for `winId` AND have completed successfully (not merely been attempted).
const finalFocusOk = (calls, winId) => { const f = focusCalls(calls); const last = f[f.length - 1]; return !!last && last.args[0] === winId && last.done === true && last.ok === true && !last.error; };
const activations = calls => calls.filter(x => x.api === 'tabs.update' && propsOf(x).active === true);

// Counterexamples: -> list of [label, expectedToHold, actual]
function selfCheck() {
  const ok = { api: 'windows.update', args: [5, { focused: true }], done: true, ok: true, error: null };
  const rejected = { ...ok, ok: false, error: 'No window with id: 5.' };
  const pending = { ...ok, done: false, ok: null };
  const other = { ...ok, args: [6, { focused: true }] };
  const act = { api: 'tabs.update', args: [9, { active: true }], done: true, ok: true, error: null };
  const nav = { api: 'tabs.update', args: [9, { active: true, url: 'http://127.0.0.1:1/else' }], done: true, ok: true, error: null };
  const nav2 = { api: 'tabs.update', args: [{ url: 'http://x.test/' }], done: true, ok: true, error: null };
  return [
    ['a completed focus of the expected window passes', true, finalFocusOk([act, ok], 5)],
    ['a focus request Chrome rejected fails', false, finalFocusOk([act, rejected], 5)],
    ['a focus request that never completed fails', false, finalFocusOk([pending], 5)],
    ['a final focus of the wrong window fails', false, finalFocusOk([ok, other], 5)],
    ['no focus request fails', false, finalFocusOk([act], 5)],
    ['tab activation alone is not a violation', true, violations([act, ok]).length === 0],
    ['tabs.update carrying a navigation URL is a violation', false, violations([nav]).length === 0],
    ['tabs.update(props) carrying a URL is a violation', false, violations([nav2]).length === 0],
    ['a tab created by the application is a violation', false, violations([{ api: 'tabs.create', args: [{}], done: true, ok: true }]).length === 0],
  ];
}

module.exports = { FORBIDDEN, propsOf, navigations, violations, focusCalls, finalFocusOk, activations, selfCheck };
