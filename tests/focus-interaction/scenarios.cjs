'use strict';
// The interaction scenarios. One function drives a "surface" (a plain tab, or the focus window's preview frame) with
// REAL input (Playwright dispatches trusted mouse/keyboard events through CDP: user activation, hit testing and focus
// all apply) and returns what happened, named, next to what a normal browser is expected to do. Nothing here invokes
// an app handler from script. Expected values are literals written from the HTML5/Fetch behaviour a plain tab has;
// the normal-tab run is the control that proves them achievable in this very browser.
const fs = require('fs');
const path = require('path');
const http = require('http');

const EXPECT_DL_HEX = '00010203fafbfcfdfeff0a0d414243';
const UPLOAD_TEXT = 'file-content-9 é中';

const j = v => JSON.stringify(v);
function getJson(port, p) { return new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, r => { let b = ''; r.on('data', d => { b += d; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej)); }

async function step(R, name, expected, fn) {
  let actual;
  try { actual = await fn(); } catch (e) { actual = `ERROR: ${String(e && e.message).split('\n')[0].slice(0, 200)}`; }
  R[name] = { expected, actual, pass: j(actual) === j(expected) };
}

// `s` = { kind, page, root, ctx, appPort, tmp }.  `page` receives dialog/download/filechooser events; `root` is a
// Page (normal tab) or a FrameLocator (focus preview frame): both answer .locator().
async function capabilities(s, { navigateAway = true } = {}) {
  const { page, root, ctx, appPort, tmp } = s;
  const R = {};
  const L = sel => root.locator(sel);
  const text = async sel => (await L(sel).textContent({ timeout: 6000 })).trim();
  const dialogs = [];
  const policy = { accept: true, value: undefined };
  page.on('dialog', d => { dialogs.push({ type: d.type(), message: d.message() }); if (policy.accept) d.accept(policy.value); else d.dismiss(); });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  const recAt = async () => getJson(appPort, '/__rec');
  const recBefore = await recAt();

  // buttons / inputs / menus
  await step(R, 'button.increments_once', '1', async () => { await L('#count-btn').click({ timeout: 8000 }); return text('#count'); });
  await step(R, 'input.typed_text_retained', { value: 'héllo 42', echo: 'echo:héllo 42' }, async () => {
    await L('#text').click({ timeout: 8000 }); await L('#text').pressSequentially('héllo 42', { delay: 15 });
    return { value: await L('#text').inputValue(), echo: await text('#echo') };
  });
  await step(R, 'menu.opens_and_selects', { openedExpanded: 'true', menuVisible: true, selected: 'menu:beta', closedAfter: true }, async () => {
    await L('#menu-btn').click({ timeout: 8000 });
    const out = { openedExpanded: await L('#menu-btn').getAttribute('aria-expanded'), menuVisible: await L('#menu').isVisible() };
    await L('#menu [data-v="beta"]').click({ timeout: 8000 });
    return { ...out, selected: await text('#menu-val'), closedAfter: !(await L('#menu').isVisible()) };
  });
  await step(R, 'spa.history_back_forward', ['route:/spa/a', 'route:/spa/b', 'route:/spa/a', 'route:/spa/b'], async () => {
    const seen = [];
    await L('#spa-a').click({ timeout: 8000 }); seen.push(await text('#route'));
    await L('#spa-b').click(); seen.push(await text('#route'));
    await L('#hist-back').click(); await page.waitForTimeout(150); seen.push(await text('#route'));
    await L('#hist-fwd').click(); await page.waitForTimeout(150); seen.push(await text('#route'));
    return seen;
  });

  // dialogs (the browser's own, observed through the dialog event AND the page's resulting state)
  const dlg = async (btn, mode, value) => { policy.accept = mode === 'accept'; policy.value = value; const n = dialogs.length; await L(btn).click({ timeout: 8000 }); await page.waitForTimeout(200); return { shown: dialogs.slice(n), out: await text('#dlg-out') }; };
  await step(R, 'dialog.alert_observed', { shown: [{ type: 'alert', message: 'hello-alert' }], out: 'alert:returned' }, () => dlg('#alert-btn', 'accept'));
  await step(R, 'dialog.confirm_accept', { shown: [{ type: 'confirm', message: 'proceed?' }], out: 'confirm:true' }, () => dlg('#confirm-btn', 'accept'));
  await step(R, 'dialog.confirm_cancel', { shown: [{ type: 'confirm', message: 'proceed?' }], out: 'confirm:false' }, () => dlg('#confirm-btn', 'dismiss'));
  await step(R, 'dialog.prompt_value', { shown: [{ type: 'prompt', message: 'your name?' }], out: 'prompt:zed' }, () => dlg('#prompt-btn', 'accept', 'zed'));
  await step(R, 'dialog.prompt_cancel', { shown: [{ type: 'prompt', message: 'your name?' }], out: 'prompt:null' }, () => dlg('#prompt-btn', 'dismiss'));

  // popups: window.open from a click, target=_blank, and a popup that itself raises a dialog
  const popup = async (btn) => {
    const pp = ctx.waitForEvent('page', { timeout: 5000 });
    await L(btn).click({ timeout: 8000 });
    const pg = await pp;
    await pg.waitForLoadState('domcontentloaded');
    return pg;
  };
  await step(R, 'popup.window_open_usable', { page: '/popup?via=open', title: 'Popup page', pconfirm: 'pconfirm:true' }, async () => {
    const pg = await popup('#open-btn');
    try {
      pg.on('dialog', d => d.accept());
      const out = { page: new URL(pg.url()).pathname + new URL(pg.url()).search, title: (await pg.locator('#p-title').textContent({ timeout: 6000 })).trim() };
      await pg.locator('#p-confirm').click({ timeout: 6000 }); await pg.waitForTimeout(200);
      return { ...out, pconfirm: (await pg.locator('#p-out').textContent()).trim() };
    } finally { await pg.close().catch(() => {}); }
  });
  await step(R, 'popup.target_blank_usable', { page: '/popup?via=blank', title: 'Popup page' }, async () => {
    const pg = await popup('#blank-link');
    try { return { page: new URL(pg.url()).pathname + new URL(pg.url()).search, title: (await pg.locator('#p-title').textContent({ timeout: 6000 })).trim() }; } finally { await pg.close().catch(() => {}); }
  });

  // file picker, download, clipboard
  const up = path.join(tmp, 'upload.txt'); fs.writeFileSync(up, UPLOAD_TEXT);
  await step(R, 'file.chooser_and_change', `file:upload.txt|${UPLOAD_TEXT}`, async () => {
    const fc = page.waitForEvent('filechooser', { timeout: 5000 });
    await L('#file').click({ timeout: 8000 });
    await (await fc).setFiles(up);
    await page.waitForTimeout(250);
    return text('#file-out');
  });
  await step(R, 'download.exact_bytes', { name: 'payload.bin', hex: EXPECT_DL_HEX }, async () => {
    const dp = page.waitForEvent('download', { timeout: 6000 });
    await L('#dl-link').click({ timeout: 8000 });
    const d = await dp; const f = await d.failure();
    if (f) return `download failed: ${f}`;
    return { name: d.suggestedFilename(), hex: fs.readFileSync(await d.path()).toString('hex') };
  });
  await step(R, 'clipboard.write_and_read', { out: 'copy:ok', clipboard: 'copied-text-42' }, async () => {
    await s.topPage.evaluate(() => navigator.clipboard.writeText('sentinel-before')).catch(() => {});
    await L('#copy-btn').click({ timeout: 8000 }); await page.waitForTimeout(300);
    const out = await text('#copy-out');
    const clip = await s.topPage.evaluate(() => navigator.clipboard.readText()).catch(e => `unreadable: ${String(e.message).slice(0, 80)}`);
    return { out, clipboard: clip };
  });

  // transport (everything relative to the app's own origin, through whatever path the surface uses)
  await step(R, 'transport.fetch_get', 'get:200:got:?x=1', async () => { await L('#fetch-get').click({ timeout: 8000 }); await page.waitForTimeout(400); return text('#fetch-out'); });
  await step(R, 'transport.fetch_post', 'post:200:posted:{"a":1,"b":"two"}', async () => { await L('#fetch-post').click({ timeout: 8000 }); await page.waitForTimeout(400); return text('#fetch-out'); });
  await step(R, 'transport.cookie_roundtrip', 'cookie:cookie-value-7', async () => {
    await L('#cookie-set').click({ timeout: 8000 }); await page.waitForTimeout(300);
    await L('#cookie-get').click({ timeout: 8000 }); await page.waitForTimeout(400); return text('#cookie-out');
  });
  await step(R, 'transport.sse_event', 'sse:hello-sse', async () => { for (let i = 0; i < 20; i += 1) { const t = await text('#sse-out').catch(() => ''); if (t) return t; await page.waitForTimeout(200); } return ''; });
  await step(R, 'transport.websocket_echo', 'ws:echo:ping-1', async () => { await L('#ws-btn').click({ timeout: 8000 }); for (let i = 0; i < 20; i += 1) { const t = await text('#ws-out').catch(() => ''); if (t) return t; await page.waitForTimeout(200); } return ''; });

  // in-app navigation: each leg ends with a click back to the app, so the sequence is the same in both surfaces
  const nav = async (link, sel, want) => { await L(link).click({ timeout: 8000 }); const t = await L(sel).first().textContent({ timeout: 8000 }); await L('#back-home').click({ timeout: 8000 }); await L('#title').waitFor({ timeout: 8000 }); return t.trim() === want ? t.trim() : `got ${t.trim()}`; };
  await step(R, 'nav.relative_link', 'Page two', () => nav('#link-rel', '#p2', 'Page two'));
  await step(R, 'transport.same_origin_redirect', 'Redirect reached', () => nav('#redir-link', '#redirected', 'Redirect reached'));
  await step(R, 'transport.absolute_local_app_link', 'Page two', () => nav('#abs-link', '#p2', 'Page two'));
  // A link hard-coded to the app's own REAL address (http://127.0.0.1:PORT/page2): a plain tab follows it; the focus frame must
  // reach the same page (the shell translates a navigation to the framed runtime's own address onto the preview origin).
  await step(R, 'transport.real_address_link', 'Page two', () => nav('#real-origin-link', '#p2', 'Page two'));
  // Upstream security policy must survive the relay, observed through enforcement, not through header presence:
  // an upstream Content-Security-Policy that forbids scripts still stops an inline script in BOTH surfaces:
  await step(R, 'policy.upstream_csp_enforced', 'script-blocked', async () => { await L('#policy-link').click({ timeout: 8000 }); const t = (await L('#pol').textContent({ timeout: 8000 })).trim(); await L('#back-home').click({ timeout: 8000 }); await L('#title').waitFor({ timeout: 8000 }); return t; });
  await step(R, 'form.submits_body_once', { body: 'name=Ada+Lovelace', result: 'form:name=Ada+Lovelace', serverReceived: ['name=Ada+Lovelace'] }, async () => {
    await L('#form-name').click({ timeout: 8000 }); await L('#form-name').pressSequentially('Ada Lovelace', { delay: 10 });
    await L('#form-submit').click({ timeout: 8000 });
    const result = (await L('#form-result').textContent({ timeout: 8000 })).trim();
    const rec = await recAt();
    const mine = rec.forms.slice(recBefore.forms.length);
    await L('#back-home').click({ timeout: 8000 }); await L('#title').waitFor({ timeout: 8000 });
    return { body: mine[0] || null, result, serverReceived: mine };
  });
  const rec = await recAt();
  R['upstream.fetch_post_received_once'] = { expected: ['{"a":1,"b":"two"}'], actual: rec.posts.slice(recBefore.posts.length), pass: j(rec.posts.slice(recBefore.posts.length)) === j(['{"a":1,"b":"two"}']) };
  R['upstream.no_matrix_credentials'] = { expected: [], actual: rec.creds, pass: rec.creds.length === 0 };
  R['upstream.app_cookie_received'] = { expected: true, actual: rec.cookies.some(c => /(^|; )fxc=cookie-value-7($|;)/.test(c)), pass: rec.cookies.some(c => /(^|; )fxc=cookie-value-7($|;)/.test(c)) };
  R['upstream.ws_origin_is_apps_own'] = { expected: `http://127.0.0.1:${appPort}`, actual: (rec.ws[0] || {}).origin, pass: (rec.ws[0] || {}).origin === `http://127.0.0.1:${appPort}` };

  // top navigation LAST: it replaces the document that hosts the controls (a tab, or the focus window itself)
  if (navigateAway) {
    await step(R, 'nav.user_activated_top_navigation', { path: '/landing', heading: 'Landing reached' }, async () => {
      await L('#top-link').click({ timeout: 8000 });
      await s.topPage.waitForSelector('#landing', { timeout: 8000 });
      return { path: new URL(s.topPage.url()).pathname, heading: (await s.topPage.locator('#landing').textContent()).trim() };
    });
  }
  return R;
}

// Where a control is, and what the browser really delivers a click to there.
async function hitTesting(s, ids) {
  const out = {};
  for (const id of ids) {
    const box = await s.root.locator(id).boundingBox();
    if (!box) { out[id] = { error: 'no box' }; continue; }
    const x = box.x + box.width / 2; const y = box.y + box.height / 2;
    const top = await s.topPage.evaluate(([px, py]) => { const e = document.elementFromPoint(px, py); return e ? (e.id || e.tagName.toLowerCase()) : null; }, [x, y]);
    out[id] = { topElement: top };
  }
  return out;
}

module.exports = { capabilities, hitTesting, step, getJson, EXPECT_DL_HEX, UPLOAD_TEXT, j };
