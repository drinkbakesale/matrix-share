'use strict';
// The phone page (index.html) sends laptop/desktop browsers to desktop.html.
// The Chrome-installed Mac app is "standalone" too, but must still get desktop;
// only iPhone/iPad home-screen apps stay on the phone page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'index.html'), 'utf8');
const m = html.match(/<script>([\s\S]*?desktop\.html[\s\S]*?)<\/script>/);
if (!m) throw new Error('redirect script not found in index.html');
const REDIRECT = m[1];

// Returns the URL the page redirects to, or null if it stays.
function run({ search = '', iosStandalone, displayStandalone, fine, wide }) {
  let target = null;
  const ctx = {
    URLSearchParams,
    location: { search, hash: '', replace: (u) => { target = u; } },
    navigator: iosStandalone === undefined ? {} : { standalone: iosStandalone },
    matchMedia: (q) => ({
      matches: q.includes('display-mode: standalone') ? !!displayStandalone
        : q.includes('pointer: fine') ? !!(fine && wide) : false,
    }),
  };
  vm.runInNewContext(REDIRECT, ctx);
  return target;
}

test('Mac browser tab goes to desktop', () => {
  assert.equal(run({ fine: true, wide: true }), '/desktop.html');
});

test('Chrome-installed Mac app goes to desktop', () => {
  assert.equal(run({ displayStandalone: true, fine: true, wide: true }), '/desktop.html');
});

test('?phone keeps the phone page on a Mac', () => {
  assert.equal(run({ search: '?phone', displayStandalone: true, fine: true, wide: true }), null);
});

test('iPhone home-screen app stays on the phone page', () => {
  assert.equal(run({ iosStandalone: true, displayStandalone: true, fine: false, wide: false }), null);
});

test('iPad home-screen app with a trackpad stays on the phone page', () => {
  assert.equal(run({ iosStandalone: true, displayStandalone: true, fine: true, wide: true }), null);
});

test('Android installed app stays on the phone page', () => {
  assert.equal(run({ displayStandalone: true, fine: false, wide: false }), null);
});
