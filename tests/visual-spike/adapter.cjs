'use strict';
// Test-only fixture adapter for the frozen transport oracle. It starts the real delivered preview
// gateway with the given registrations and issues legitimate launch tickets through the gateway's
// own issuing interface. It contains no proxy or authorization logic. Never a production endpoint.

const path = require('path');
const { createPreviewGateway } = require(path.join(__dirname, '..', '..', 'server', 'lib', 'visual', 'gateway.js'));

async function startFixture({ registrations, gatewayOptions = {} }) {
  const gateway = createPreviewGateway({ log: () => {}, ...gatewayOptions });
  await gateway.listen();
  const outputs = {};
  for (const r of registrations) {
    const reg = gateway.register(r);
    const t = gateway.issueTicket(r.id);
    if (!t.ok) throw new Error(`ticket issue failed: ${t.reason}`);
    outputs[r.id] = { origin: reg.origin, launchUrl: t.launchUrl };
  }
  return { outputs, gateway, close: () => gateway.close() };
}

module.exports = { startFixture };
