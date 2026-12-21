'use strict';
// Controls of the REAL angles-to-ads-live "live window" (scripts/live/page.html), driven with real input on a surface.
// Not exercised, on purpose: Send (spawns Claude on the user's subscription), Save to Drive, Run / phone-look actions
// (paid renders, Drive writes). They are listed in the inventory as excluded, never clicked. The server runs with no
// credentials and a scratch HOME/cwd, so even a stray click could not reach a backend or the user's files.
const { step } = require('./scenarios.cjs');

async function controlInventory(root) {
  return root.locator('button, input, textarea, select, summary, a[href]').evaluateAll(els => els.map(e => ({
    tag: e.tagName.toLowerCase(), id: e.id || null, cls: e.className || null, type: e.getAttribute('type'), disabled: !!e.disabled,
    text: (e.textContent || '').trim().slice(0, 40),
  })));
}

const EXCLUDED = ['#send (submit: spawns Claude on the subscription)', '#save-drive (Google Drive write)', 'run / phone-look buttons (paid renders)'];

async function exercise(s) {
  const { page, root, ctx } = s;
  const R = {};
  const L = sel => root.locator(sel);
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  const poll = async (fn, want, ms = 8000) => { let v; for (let t = 0; t < ms; t += 200) { v = await fn().catch(e => `ERR ${String(e.message).split('\n')[0].slice(0, 60)}`); if (v === want) return v; await page.waitForTimeout(200); } return v; };

  await step(R, 'page.live_status', 'Live', () => poll(async () => (await L('#status').textContent()).trim(), 'Live'));
  await step(R, 'strip.renders_listed', 2, () => poll(() => L('#history .thumb').count(), 2));
  await step(R, 'nav.open_render_from_strip', '1700000000110_alpha.png', async () => {
    await L('button.open[data-key$="1700000000110_alpha"]').click({ timeout: 8000 });
    return poll(async () => L('#stage-img').getAttribute('alt'), '1700000000110_alpha.png');
  });
  await step(R, 'button.image_switch_pressed', 1, async () => L('#switch button[aria-pressed="true"]').count());
  await step(R, 'menu.stage_details_open', { open: true, blocks: 2 }, async () => {
    await L('details[data-id="prompt0"] > summary').click({ timeout: 8000 });
    return { open: await L('details[data-id="prompt0"]').evaluate(d => d.open), blocks: await L('details[data-id="prompt0"] details').count() };
  });
  await step(R, 'button.copy_full_prompt', { label: 'Copied', clipboard: 'HEADLINE: alpha headline\nSCENE: a table with alpha\n' }, async () => {
    const b = L('details[data-id="prompt0"] .row button.btn');
    await s.topPage.evaluate(() => navigator.clipboard.writeText('sentinel-before')).catch(() => {});
    await b.click({ timeout: 8000 });
    const label = await poll(async () => (await b.textContent({ timeout: 1000 })).trim(), 'Copied', 1400);
    const clip = await s.topPage.evaluate(() => navigator.clipboard.readText()).catch(e => `unreadable: ${String(e.message).slice(0, 80)}`);
    return { label, clipboard: clip };
  });
  await step(R, 'button.hide_render_and_history_toggle', { afterHide: 1, toggle: 'Show hidden (1)', hiddenView: 1, toggleInHidden: 'Back to recent renders', afterUnhide: 2, toggleAfter: '' }, async () => {
    const out = {};
    await L('button.hide[data-key$="1700000000110_alpha"]').click({ timeout: 8000 });
    out.afterHide = await poll(() => L('#history .thumb').count(), 1);
    out.toggle = (await L('#toggle-hidden').textContent()).trim();
    await L('#toggle-hidden').click({ timeout: 8000 });
    out.hiddenView = await poll(() => L('#history .thumb').count(), 1);
    out.toggleInHidden = (await L('#toggle-hidden').textContent()).trim();
    await L('button.hide').first().click({ timeout: 8000 });
    out.afterUnhide = await poll(() => L('#history .thumb').count(), 2);
    out.toggleAfter = (await L('#toggle-hidden').textContent()).trim();
    return out;
  });
  await step(R, 'input.textarea_typing_and_focus_order', { value: 'Make it warmer', focusAfterTab: 'send' }, async () => {
    await L('#q').click({ timeout: 8000 });
    await L('#q').pressSequentially('Make it warmer', { delay: 10 });
    const value = await L('#q').inputValue();
    await page.keyboard.press('Tab');
    return { value, focusAfterTab: await L('#send').evaluate(el => (document.activeElement === el ? 'send' : (document.activeElement && document.activeElement.id) || 'other')) };
  });
  const inventory = await controlInventory(root);
  return { R, inventory, excluded: EXCLUDED };
}

module.exports = { exercise, controlInventory, EXCLUDED };
