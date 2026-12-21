// Wires the text apps (Messages and Web for the RM2) into the e-ink API.
//
// Nothing here is on by default: without <home>/textapps/config.json every route
// answers 503 with the reason. scripts/textapps-setup writes that file after its
// checks. Tests pass providers in directly and replace only the outside world.
const path = require('path');
const { createService, createWebOnly, AppError } = require('./service');
const { createAppsRouter } = require('./router');
const { createMacMessages } = require('./messages-mac');
const { createMacContacts } = require('./contacts-mac');
const { createWeb } = require('./web');

const CONFIG = 'config.json';

function readConfig({ home, fs = require('fs') }) {
  const file = path.join(home, 'textapps', CONFIG);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return { file, config: null, reason: `the text apps are not set up on this Mac (run scripts/textapps-setup; ${file} does not exist)` };
    return { file, config: null, reason: `the text apps configuration cannot be read (${file}: ${err.message})` };
  }
  let config;
  try { config = JSON.parse(text); } catch (err) {
    return { file, config: null, reason: `the text apps configuration is not valid JSON (${file}: ${err.message})` };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { file, config: null, reason: `the text apps configuration is not an object (${file})` };
  return { file, config };
}

// Providers from configuration. An app that is not enabled stays null and answers "not set up".
function providersFrom(config) {
  const m = config.messages && config.messages.enabled === true ? config.messages : null;
  const w = config.web && config.web.enabled === true ? config.web : null;
  return {
    // Contact names come from the Mac's Contacts unless the configuration says "contacts": false.
    messages: m ? createMacMessages({ ...(typeof m.db_path === 'string' && m.db_path ? { dbPath: m.db_path } : {}), contacts: m.contacts === false ? null : createMacContacts() }) : null,
    web: w ? createWeb() : null,
  };
}

// build() returns { service, router } for the given providers, or for the Mac's configuration.
function build({ home, auth, providers, fs = require('fs') }) {
  let reason = null;
  const configFile = path.join(home, 'textapps', CONFIG);
  if (!providers) {
    const c = readConfig({ home, fs });
    if (!c.config) reason = c.reason;
    else providers = providersFrom(c.config);
  }
  let service;
  if (reason) {
    const refuse = async () => { throw new AppError(503, 'not_configured', reason); };
    service = { conversations: refuse, thread: refuse, send: refuse, sendStatus: refuse, search: refuse, open: refuse, close: async () => {}, unconfigured: reason };
  } else {
    try {
      service = createService({ dir: path.join(home, 'textapps', 'state'), messages: providers.messages, web: providers.web, fs });
    } catch (err) {
      // The send ledger is unusable (corrupt, or owned by another process): Messages stays closed, Web still works.
      console.error(`[textapps] Messages NOT STARTED: ${err.message}`);
      service = createWebOnly({ web: providers.web, error: err });
    }
  }
  const p = providers || { messages: null, web: null };
  // What this very process (the one launchd runs, with its own privacy permissions) can and cannot do.
  const health = async () => ({
    configured: !reason,
    reason: reason || null,
    config_file: configFile,
    program: fs.realpathSync(process.execPath),
    node: process.version,
    pid: process.pid,
    send_ledger: service.degraded ? { ok: false, error: service.degraded.message } : { ok: !reason },
    web: { enabled: !!p.web },
    messages: p.messages ? { enabled: true, ...(typeof p.messages.health === 'function' ? await p.messages.health() : {}) } : { enabled: false },
  });
  return { service, router: createAppsRouter({ service, auth, health }), providers: p, health };
}

module.exports = { build, readConfig, providersFrom, CONFIG };
