#!/usr/bin/env node
'use strict';
// Visual-companion slice 1 acceptance runner (materializes the frozen cases.json).
//
//   node tests/visual-spike/acceptance.cjs --group local|public --artifact <path>
//
// Writes json_assertions to <path> and sanitized supporting evidence beside it
// (local-evidence.json / public-evidence.json, plus a public screenshot). Uses real Chromium,
// the real gateway and the real guarded Matrix entry point in an isolated sandbox. A missing
// browser, an unreachable public site or any failed observation is a failure, never a skip.

const path = require('path');
const S = require('./lib/support.cjs');
const { bootMatrix } = require('./lib/matrix-boot.cjs');
const gatewayCases = require('./cases-gateway.cjs');
const grantCases = require('./cases-grants.cjs');
const browserCases = require('./cases-browser.cjs');
const legacyCases = require('./cases-legacy.cjs');

const LOCAL_IDS = ['Browser::interactive', 'Browser::cookie_isolation', 'Browser::legacy_attacks', 'Browser::legitimate_control',
  'Grants::lifecycle', 'Grants::authority', 'Grants::revoke', 'Targets::rejection', 'TransportExtra::headers',
  'TransportExtra::ws_denial', 'Browser::external_fixture', 'Runtime::off_by_default'];
const PUBLIC_IDS = ['Browser::public_external'];

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1];
  if (!['local', 'public'].includes(out.group) || !out.artifact) {
    console.error('usage: acceptance.cjs --group local|public --artifact <path>');
    process.exit(2);
  }
  return out;
}

(async () => {
  const { group, artifact } = args(process.argv.slice(2));
  const ids = group === 'local' ? LOCAL_IDS : PUBLIC_IDS;
  const redactor = S.createRedactor();
  const rec = S.createRecorder(redactor);
  const ctx = { redactor, artifactDir: path.dirname(path.resolve(artifact)) };
  require('fs').mkdirSync(ctx.artifactDir, { recursive: true });
  let browser = null;
  try {
    const pw = S.loadPlaywright();
    browser = await pw.chromium.launch();
    ctx.browser = browser;
    ctx.chromiumVersion = browser.version();
    rec.evidence.environment = { ...S.platformInfo(), chromium: ctx.chromiumVersion, playwright: S.playwrightVersion(), group };
    if (group === 'local') {
      ctx.matrix = await bootMatrix({ tls: true, env: { MATRIX_TRUSTED_HOSTS: 'matrix-test.tailnet-example.ts.net', MATRIX_TRUSTED_ORIGINS: 'https://matrix-test.tailnet-example.ts.net' } });
      ctx.matrixEffectsBaseline = ctx.matrix.effects().length;
      try {
        await gatewayCases.targetsRejection(rec.check);
        await gatewayCases.transportHeaders(rec.check);
        await gatewayCases.wsDenial(rec.check);
        await gatewayCases.grantsRevoke(rec.check);
        await grantCases.grantsLifecycle(rec.check, ctx);
        await grantCases.grantsAuthority(rec.check, ctx);
        await browserCases.interactive(rec.check, ctx);
        await browserCases.cookieIsolation(rec.check, ctx);
        await browserCases.externalFixture(rec.check, ctx);
        await legacyCases.legacyAttacks(rec.check, ctx);
        await legacyCases.legitimateControl(rec.check, ctx);
        rec.evidence.matrixSandbox = { refusalsLogged: ctx.matrix.refusals().length, effectsAfterBoot: ctx.matrix.effects().slice(ctx.matrixEffectsBaseline) };
      } finally { await ctx.matrix.stop(); }
      await grantCases.offByDefault(rec.check);
    } else {
      await browserCases.publicExternal(rec.check, ctx);
    }
  } catch (e) {
    rec.evidence.setupError = redactor.redact(String(e && e.stack || e));
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  for (const id of ids) {
    if (!rec.assertions.some((a) => a.id === id)) rec.assertions.push({ id, status: 'failed', detail: `not executed: ${rec.evidence.setupError || 'runner error'}`.slice(0, 2000) });
  }
  S.writeArtifacts(artifact, rec.assertions, `${group}-evidence.json`, rec.evidence);
  const failed = rec.assertions.filter((a) => a.status !== 'passed');
  for (const a of rec.assertions) console.log(`${a.status === 'passed' ? 'PASS' : 'FAIL'} ${a.id}`);
  process.exitCode = failed.length === 0 && rec.assertions.length === ids.length ? 0 : 1;
})();
