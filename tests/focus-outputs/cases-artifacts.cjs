'use strict';
// FocusOutputs::artifact_capture, ::artifact_negatives, ::artifact_open, ::setup_compatibility (see acceptance.cjs).
// The INSTALLED hook command (read back out of the settings file the real setup script wrote) is executed as a
// child process with a Claude-shaped envelope, from an isolated configured socket; Matrix is the real stack.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const A1 = 'https://claude.ai/public/artifacts/demo-123';
const A2 = 'https://claude.ai/artifacts/demo-456';

async function settle(w, n = 3) { for (let i = 0; i < n; i += 1) { await w.env.tick(); await new Promise(r => setTimeout(r, 30)); } }

// A world with the real setup script installed into temp settings + a temp dispatch mapping.
async function installed(L, w, { extraSettings } = {}) {
  const dir = path.join(w.base, 'cfg'); fs.mkdirSync(dir, { recursive: true });
  const settings = path.join(dir, 'settings.json'); const mapping = path.join(dir, 'dispatch.json');
  fs.writeFileSync(settings, JSON.stringify({ model: 'x', permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo unrelated-pre' }] }], PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo unrelated-post' }] }] }, ...(extraSettings || {}) }, null, 2));
  const env = { HOME: w.fakeHome, MATRIX_HOME: w.env.home };
  const run = args => L.runNode(L.SETUP, args, { env });
  const install = () => run(['install', '--home', w.env.home, '--port', String(w.env.port), '--tmux-socket', w.env.sock, '--settings', settings, '--dispatch-config', mapping]);
  const first = await install();
  if (first.code !== 0) throw new Error(`setup install failed: ${first.stderr}`);
  const pane = name => {
    const paneId = w.env.tmux('list-panes', '-t', `=${name}`, '-F', '#{pane_id}').trim().split('\n')[0];
    const pid = w.env.tmux('display-message', '-p', '#{pid}').trim();
    return { TMUX: `${w.env.sock},${pid},0`, TMUX_PANE: paneId };
  };
  // Runs every installed visual hook matching the tool name (matcher regex, `sh -c`, stdin envelope), like Claude would.
  const runHooks = async (paneEnv, envelope, { force = false, extraEnv = {}, group } = {}) => {
    const doc = JSON.parse(fs.readFileSync(settings, 'utf8'));
    const out = [];
    for (const g of (doc.hooks && doc.hooks[group || envelope.hook_event_name]) || []) {
      if (!force && g.matcher && envelope.tool_name !== undefined && !new RegExp(`^(?:${g.matcher})$`).test(envelope.tool_name)) continue;
      for (const h of g.hooks || []) {
        if (!/matrix-visual-dispatch/.test(h.command)) continue;
        out.push(await new Promise(resolve => {
          const child = spawn('/bin/sh', ['-c', h.command], { env: { ...process.env, ...env, ...paneEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
          let so = ''; let se = '';
          child.stdout.on('data', d => { so += d; }); child.stderr.on('data', d => { se += d; });
          child.on('close', code => resolve({ code, stdout: so, stderr: se }));
          child.stdin.on('error', () => {});
          child.stdin.end(JSON.stringify(envelope));
        }));
      }
    }
    return out;
  };
  // The dispatcher script itself with an explicit mapping file (the installed command pins its own mapping).
  const runDispatcher = (paneEnv, envelope, mappingFile) => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'hooks', 'matrix-visual-dispatch.js')], { env: { ...process.env, ...env, ...paneEnv, MATRIX_VISUAL_DISPATCH_CONFIG: mappingFile }, stdio: ['pipe', 'pipe', 'pipe'] });
    let so = ''; child.stdout.on('data', d => { so += d; }); child.stderr.resume();
    child.on('close', code => resolve([{ code, stdout: so }]));
    child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify(envelope));
  });
  return { settings, mapping, env, run, install, pane, runHooks, runDispatcher, netHits: () => L.netHits() };
}

let tuCounter = 0;
const envelope = (over = {}) => { tuCounter += 1; return { hook_event_name: 'PostToolUse', session_id: 'conv-1', tool_use_id: `tu_${tuCounter}`, tool_name: 'Artifact', cwd: '/', tool_input: { title: 'Input title' }, tool_response: { url: A1, title: 'Demo One' }, ...over }; };
const stripUndef = o => JSON.parse(JSON.stringify(o));

async function waitFor(L, fn, what, timeoutMs = 15000) { return L.H.waitFor(fn, { timeoutMs, everyMs: 100, what }); }
const deployed = (cmp, host = 'claude.ai') => ((cmp.inventory || {}).outputs || []).filter(o => o.variant === 'deployed' && o.externalHost === host);

async function artifact_capture(ctx, L) {
  const r = L.recorder('artifact_capture');
  const w = await L.makeWorld({ tag: 'cap' });
  w.session('aA'); w.session('aB');
  const hk = await installed(L, w);
  const tok = await w.token();
  const incA = await w.incarnation('aA'); const incB = await w.incarnation('aB');
  await w.companion(tok, incB);
  const paneA = hk.pane('aA');
  const run = async env => { const res = await hk.runHooks(paneA, env); return res; };
  const okRun = res => res.length === 1 && res[0].code === 0 && res[0].stdout === '';

  // shape 1: top-level {url,title}
  const e1 = envelope({ tool_response: { url: A1, title: 'Demo One' } });
  r.ok('shape {url,title}: hook ran once, exit 0, silent', okRun(await run(e1)), '');
  let cmpA = await (async () => { await waitFor(L, async () => deployed(await w.companion(tok, incA)).length === 1, 'first artifact'); return w.companion(tok, incA); })();
  let d = deployed(cmpA);
  r.ok('the publishing session gets one titled external tab', d.length === 1 && d[0].title === 'Demo One' && cmpA.tabs.some(t => t.id === d[0].id && t.title === 'Demo One'), JSON.stringify(d));
  r.ok('it is session-private, strong export evidence (pane evidence, session visibility)', d[0].visibility === 'session' && d[0].owner === 'this_session' && d[0].provenance.source === 'export' && d[0].provenance.strength === 'strong' && d[0].artifact === true, JSON.stringify(d[0]));
  const stored = Object.values(w.env.state().outputs).find(o => o.locator.type === 'url');
  r.ok('stored as a deployed URL output owned by A with a link back to A', stored.locator.url === A1 && stored.ownerIncarnation === incA && Object.values(w.env.state().links || {}).some(l => l.incarnation === incA && l.outputId === stored.id), JSON.stringify(stored.locator));
  r.ok('the event is recorded under the producer with a deterministic artifact id', Object.keys(w.env.state().sourceEvents).some(k => /:claude-artifact-[0-9a-f]{40}$/.test(k)), JSON.stringify(Object.keys(w.env.state().sourceEvents)));
  const cmpB = await w.companion(tok, incB);
  r.ok('the other session of the same project gets no private entry (no tab, no inventory item)', cmpB.tabs.length === 0 && deployed(cmpB).length === 0 && !JSON.stringify(cmpB).includes('demo-123'), JSON.stringify({ tabs: cmpB.tabs.length, inv: deployed(cmpB).length }));

  // shape 2: {artifact:{url,title}} with the /artifacts/ path
  r.ok('shape {artifact:{url,title}}: ran, exit 0, silent', okRun(await run(envelope({ tool_response: { artifact: { url: A2, title: 'Demo Two' } } }))), '');
  await waitFor(L, async () => deployed(await w.companion(tok, incA)).length === 2, 'second artifact');
  // shape 3: JSON text inside a standard text content block; same URL as shape 1 with a new title
  r.ok('shape content:[{type:"text",text:JSON}]: ran, exit 0, silent', okRun(await run(envelope({ tool_response: { content: [{ type: 'text', text: JSON.stringify({ url: A1, title: 'Demo One Retitled' }) }] } }))), '');
  await waitFor(L, async () => deployed(await w.companion(tok, incA)).some(o => o.title === 'Demo One Retitled'), 'retitle');
  cmpA = await w.companion(tok, incA); d = deployed(cmpA);
  r.eq('a later publish of the same URL updates the title without a duplicate tab', d.map(o => o.title).sort(), ['Demo One Retitled', 'Demo Two']);
  r.eq('exactly two external tabs exist', cmpA.tabs.filter(t => t.variant === 'deployed').length, 2);
  // path, query and fragment preserved through to the launch target
  const e4 = envelope({ tool_response: { url: 'https://claude.ai/public/artifacts/demo-789/view?v=2&x=a%20b#top', title: 'Demo Four' } });
  await run(e4);
  await waitFor(L, async () => deployed(await w.companion(tok, incA)).some(o => o.title === 'Demo Four'), 'fourth artifact');
  cmpA = await w.companion(tok, incA);
  const four = deployed(cmpA).find(o => o.title === 'Demo Four');
  const launch = await w.api('POST', `/render/launch?incarnation=${incA}`, tok, { outputId: four.id, contentRevision: four.contentRevision });
  r.ok('launch target is the exact validated URL (path, query, fragment kept); external mode, no ticket', launch.status === 200 && launch.json.mode === 'external' && launch.json.ticket === null && launch.json.entry.url === 'https://claude.ai/public/artifacts/demo-789/view?v=2&x=a%20b#top', JSON.stringify(launch.json));
  // replay of the first event: deduplicated, and it must not undo the later title
  const before = Object.keys(w.env.state().outputs).length;
  await run(e1);
  await L.sleep(800);
  cmpA = await w.companion(tok, incA);
  r.ok('replaying an event creates no duplicate and does not revert the newer title', Object.keys(w.env.state().outputs).length === before && deployed(cmpA).some(o => o.title === 'Demo One Retitled') && !deployed(cmpA).some(o => o.title === 'Demo One'), JSON.stringify(deployed(cmpA).map(o => o.title)));
  // Forget: a new event for the same URL must not resurrect the forgotten same revision
  const two = deployed(cmpA).find(o => o.title === 'Demo Two');
  const fr = await w.api('DELETE', `/outputs/${two.id}`, tok, { binding: { incarnation: incA }, expectedRevision: cmpA.revision });
  r.eq('forget accepted', fr.status, 200);
  await run(envelope({ tool_response: { artifact: { url: A2, title: 'Demo Two Again' } } }));
  await L.sleep(1000);
  cmpA = await w.companion(tok, incA);
  r.ok('a forgotten same-revision artifact stays forgotten after a new event', !deployed(cmpA).some(o => o.title.startsWith('Demo Two')) && !cmpA.tabs.some(t => /Demo Two/.test(t.title)), JSON.stringify(deployed(cmpA).map(o => o.title)));
  // nothing left loopback (hook children and this process)
  r.eq('no request left loopback (hook children)', hk.netHits(), []);
  r.eq('no request left loopback (guard log shared by the test process, Matrix, helper and hooks)', L.netHits(), []);
  ctx.evidence.artifact_capture = { tabs: cmpA.tabs.map(t => ({ title: t.title, variant: t.variant })), titlesInventory: deployed(cmpA).map(o => o.title) };
  return r.result();
}

async function artifact_negatives(ctx, L) {
  const r = L.recorder('artifact_negatives');
  const w = await L.makeWorld({ tag: 'neg' });
  w.session('nA'); w.session('nB');
  const hk = await installed(L, w);
  const tok = await w.token();
  const incA = await w.incarnation('nA'); const incB = await w.incarnation('nB');
  await w.companion(tok, incB); await w.companion(tok, incA);
  const paneA = hk.pane('nA');
  const outputs = () => Object.keys(w.env.state().outputs).length;
  const total = () => [outputs(), Object.keys(w.env.state().sourceEvents).length];
  const neg = async (name, env, opts = {}) => {
    const before = total();
    const res = opts.mapping ? await hk.runDispatcher(opts.pane || paneA, env, opts.mapping) : await hk.runHooks(opts.pane || paneA, env, { force: true, group: 'PostToolUse', ...(opts.run || {}) });
    await L.sleep(250);
    const spool = path.join(w.env.home, 'visual', 'spool');
    const spooled = fs.existsSync(spool) ? fs.readdirSync(spool).length : 0;
    r.ok(`${name}: no artifact, hook exit 0 with empty stdout`, JSON.stringify(total()) === JSON.stringify(before) && res.length >= 1 && res.every(x => x.code === 0 && x.stdout === '') && spooled === 0, `${JSON.stringify([before, total()])} ${JSON.stringify(res.map(x => [x.code, x.stdout]))} spool ${spooled}`);
  };
  // positive control first: the table's harness really can capture
  const ctl = await hk.runHooks(paneA, envelope({ tool_response: { url: A1, title: 'Control' } }));
  await waitFor(L, async () => deployed(await w.companion(tok, incA)).length === 1, 'positive control artifact');
  r.ok('positive control: a valid successful Artifact event is captured by the same harness', ctl.length === 1 && ctl[0].code === 0, '');
  const base = total();
  const good = { url: 'https://claude.ai/public/artifacts/neg-1', title: 'Neg' };
  await neg('PreToolUse', envelope({ hook_event_name: 'PreToolUse', tool_response: good }));
  await neg('PostToolUseFailure', envelope({ hook_event_name: 'PostToolUseFailure', tool_response: good, error: 'x' }));
  await neg('explicit error even with a URL', envelope({ tool_response: { ...good, error: 'publish failed' } }));
  await neg('is_error true even with a URL', envelope({ tool_response: { ...good, is_error: true } }));
  await neg('success:false even with a URL', envelope({ tool_response: { ...good, success: false } }));
  await neg('error inside a content JSON block', envelope({ tool_response: { content: [{ type: 'text', text: JSON.stringify({ ...good, error: 'nope' }) }] } }));
  await neg('absent response', envelope({ tool_response: undefined }));
  await neg('URL only in tool_input', envelope({ tool_input: { url: good.url, title: 'in input' }, tool_response: { ok: true } }));
  await neg('draft / id only, no published URL', envelope({ tool_response: { id: 'artifact_draft_1', status: 'draft' } }));
  await neg('artifact id without a URL (a URL is never constructed)', envelope({ tool_response: { artifact: { id: 'abc123', title: 'x' } } }));
  await neg('URL in prose, not a structured value', envelope({ tool_response: { content: [{ type: 'text', text: `Published! See ${good.url} for the page` }] } }));
  await neg('unsupported response shape (array)', envelope({ tool_response: [good] }));
  await neg('unrelated tool name', envelope({ tool_name: 'Bash', tool_response: good }));
  await neg('look-alike tool name', envelope({ tool_name: 'ArtifactDraft', tool_response: good }));
  for (const [label, url] of [
    ['javascript: URL', 'javascript:alert(1)'], ['file: URL', 'file:///etc/passwd'], ['http: (not https) URL', 'http://claude.ai/public/artifacts/neg-2'],
    ['claude.ai.evil host', 'https://claude.ai.evil.example/public/artifacts/neg-3'], ['claude.ai as a path of another host', 'https://evil.example/claude.ai/public/artifacts/neg-4'],
    ['www.claude.ai subdomain', 'https://www.claude.ai/public/artifacts/neg-5'], ['userinfo', 'https://user:pw@claude.ai/public/artifacts/neg-6'],
    ['credential-bearing query', 'https://claude.ai/public/artifacts/neg-7?token=abc'], ['api_key query', 'https://claude.ai/public/artifacts/neg-8?api_key=zzz'],
    ['non-artifact Claude page', 'https://claude.ai/chat/abc'], ['Claude home', 'https://claude.ai/'], ['artifacts path without an id', 'https://claude.ai/public/artifacts/'],
    ['artifacts index', 'https://claude.ai/artifacts'], ['wrong port', 'https://claude.ai:8443/public/artifacts/neg-9'], ['whitespace in URL', 'https://claude.ai/public/artifacts/a b'],
    ['encoded-slash trick to another host', 'https://claude.ai@evil.example/public/artifacts/neg-10'],
  ]) await neg(`${label}`, envelope({ tool_response: { url, title: 'Bad' } }));
  await neg('conflicting structured URLs (url vs artifact.url)', envelope({ tool_response: { url: A1, artifact: { url: A2, title: 'x' } } }));
  await neg('conflicting URLs across two content blocks', envelope({ tool_response: { content: [{ type: 'text', text: JSON.stringify({ url: A1 }) }, { type: 'text', text: JSON.stringify({ url: A2 }) }] } }));
  // stale pane incarnation: the session behind this pane no longer exists (killed pane env), and a forged-stale evidence body
  w.session('nGone'); const goneEnv = hk.pane('nGone'); w.env.killSession('nGone');
  await neg('pane of an ended session', envelope({ tool_response: good }), { pane: goneEnv });
  const evA = await w.paneEvidence('nA');
  const stale = await w.env.req('POST', '/outputs', { token: tok, body: { evidence: { socketPath: evA.socketPath, serverPid: evA.serverPid, serverBirth: evA.serverBirth, sessionId: evA.sessionId, sessionCreated: evA.sessionCreated + 1 }, event: { id: 'claude-artifact-stale', source: 'export' }, locator: { type: 'url', url: good.url }, visibility: 'session' } });
  r.ok('stale pane incarnation evidence is refused by Matrix (409) and records nothing', stale.status === 409 && outputs() === base[0], `${stale.status} ${stale.text}`);
  // unmapped and ambiguous sockets through the DISPATCHER
  const unmapped = path.join(w.base, 'cfg', 'unmapped.json'); fs.writeFileSync(unmapped, JSON.stringify({ instances: [{ home: w.env.home, port: w.env.port, socket: path.join(w.base, 'some-other.sock') }] }));
  await neg('unmapped socket', envelope({ tool_response: good }), { mapping: unmapped });
  const ambiguous = path.join(w.base, 'cfg', 'ambiguous.json');
  fs.writeFileSync(ambiguous, JSON.stringify({ instances: [{ home: w.env.home, port: w.env.port, socket: w.env.sock }, { home: path.join(w.base, 'other-home'), port: 1, socket: w.env.sock }] }));
  await neg('ambiguous socket (two instances claim it)', envelope({ tool_response: good }), { mapping: ambiguous });
  const cmpB = await w.companion(tok, incB);
  r.ok('nothing leaked to the other session during the whole table', cmpB.tabs.length === 0 && deployed(cmpB).length === 0, JSON.stringify(cmpB.tabs));
  r.eq('the whole negative table recorded nothing beyond the control', outputs(), base[0]);
  // existing file capture still works through the very same installed hook
  const page = w.write('written.html', L.htmlDoc('WRITTEN BY CLAUDE'));
  const wr = await hk.runHooks(paneA, envelope({ tool_name: 'Write', tool_input: { file_path: page }, tool_response: { success: true } }));
  await waitFor(L, async () => (await w.companion(tok, incA)).tabs.some(t => t.title === 'written.html'), 'file capture');
  r.ok('a successful Write of an HTML file is still captured as a tab for the writer', wr.length === 1 && wr[0].code === 0 && wr[0].stdout === '', JSON.stringify(wr));
  const wFail = await hk.runHooks(paneA, envelope({ tool_name: 'Write', tool_input: { file_path: w.write('failed.html', L.htmlDoc('FAILED')) }, tool_response: { success: false } }));
  await L.sleep(400);
  r.ok('a failed Write is still ignored', wFail.length === 1 && !(await w.companion(tok, incA)).tabs.some(t => t.title === 'failed.html'), '');
  ctx.evidence.artifact_negatives = { negativesRun: 'see subs', outputs: outputs() };
  return r.result();
}

async function artifact_open(ctx, L) {
  const r = L.recorder('artifact_open');
  const w = await L.makeWorld({ tag: 'open' });
  w.session('oA');
  const hk = await installed(L, w);
  const tok = await w.token(); const inc = await w.incarnation('oA');
  const TITLE = '<img src=x onerror="window.__xss=1"> & "Quoted" <b>bold</b>';
  const res = await hk.runHooks(hk.pane('oA'), envelope({ tool_response: { url: A1, title: TITLE } }));
  r.ok('the artifact was captured by the installed hook', res.length === 1 && res[0].code === 0, JSON.stringify(res));
  await waitFor(L, async () => deployed(await w.companion(tok, inc)).length === 1, 'artifact captured');
  await w.startHelper();
  const ui = await L.openShell(w, 'oA'); const shell = ui.shell;
  const external = []; const externalHeaders = []; const popups = [];
  await ui.ctx.route(/^https?:\/\/(?!127\.0\.0\.1|localhost|[^/]*\.localhost)/, async route => { external.push(route.request().url()); externalHeaders.push(route.request().headers()); await route.fulfill({ status: 200, contentType: 'text/html', body: '<title>stub</title>stub' }); });
  ui.ctx.on('page', async p => { popups.push(p); });
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 20000 });
  await shell.waitForFunction(() => !document.getElementById('external-note').hidden, null, { timeout: 15000 });
  const v = await shell.evaluate(() => ({
    title: document.getElementById('external-title').textContent, titleKids: document.getElementById('external-title').children.length,
    tab: document.querySelector('#tab-strip .tab .tab-label').textContent, tabKids: document.querySelector('#tab-strip .tab .tab-label').children.length,
    btn: document.getElementById('open-external').textContent, btnHidden: document.getElementById('open-external').hidden, explain: document.getElementById('external-explain').textContent,
    previewHidden: document.getElementById('preview').hidden, previewSrc: document.getElementById('preview').src, render: document.getElementById('render-state').textContent,
    imgs: document.querySelectorAll('img').length, xss: window.__xss, frames: [...document.querySelectorAll('iframe')].map(f => f.src),
  }));
  r.ok('the artifact title is shown, as literal text (no markup created anywhere)', v.title === TITLE && v.titleKids === 0 && v.tab === TITLE && v.tabKids === 0 && v.imgs === 0 && v.xss === undefined, JSON.stringify(v));
  r.ok('the action is "Open artifact" and the external / sign-in explanation is shown', v.btn === 'Open artifact' && !v.btnHidden && /claude\.ai/.test(v.explain) && /sign-in/.test(v.explain) && /not shown here/.test(v.explain), JSON.stringify(v));
  r.ok('selecting it navigates no frame and shows no render claim', v.previewHidden && /about:blank/.test(v.previewSrc) && v.render === 'Opens in your browser' && shell.frames().every(f => !/claude\.ai/.test(f.url())), JSON.stringify(v));
  await L.sleep(800);
  r.eq('selecting it made no external network request', external, []);
  // host actions are for project files only
  await shell.click('#project-outputs');
  await shell.waitForSelector('#project-list li');
  const hostBtns = await shell.evaluate(() => ({ actions: document.querySelectorAll('#project-panel [data-action="open"], #project-panel [data-action="reveal"]').length, cards: document.querySelectorAll('#project-gallery .thumb').length, rows: document.querySelectorAll('#project-list li').length }));
  r.ok('no Open / Show in Finder on the host for a URL artifact (and it has no thumbnail card)', hostBtns.actions === 0 && hostBtns.cards === 0 && hostBtns.rows === 1, JSON.stringify(hostBtns));
  r.eq('and no native call was made', w.native.calls.length, 0);
  // the explicit click
  const popupP = ui.ctx.waitForEvent('page', { timeout: 15000 });
  await shell.click('#open-external');
  const pg = await popupP;
  await pg.waitForLoadState('domcontentloaded').catch(() => {});
  await L.H.waitFor(() => external.length >= 1, { timeoutMs: 8000, everyMs: 100, what: 'the explicit external open' });
  r.eq('only the explicit click opened exactly the validated URL', external, [A1]);
  r.eq('the new window has no opener (noopener)', await pg.evaluate(() => window.opener === null), true);
  r.ok('the launch request carries no Referer (noreferrer: the Matrix shell URL is not leaked) and the new document has an empty referrer',
    externalHeaders.length >= 1 && externalHeaders.every(h => h.referer === undefined) && (await pg.evaluate(() => document.referrer)) === '', JSON.stringify({ referer: externalHeaders.map(h => h.referer), docReferrer: await pg.evaluate(() => document.referrer) }));
  await L.H.waitFor(() => { const p = w.env.state().projects; return Object.values(p).some(x => x.lastAck); }, { timeoutMs: 8000, everyMs: 100, what: 'acknowledgement' });
  const ack = Object.values(w.env.state().projects).map(p => p.lastAck).find(Boolean);
  r.ok('the acknowledgement is external_launch (outcome unknown), never rendered', ack.acknowledgement === 'external_launch' && ack.outcome === 'unknown', JSON.stringify(ack));
  const views = ui.requests.filter(q => q.route === 'view').map(q => JSON.parse(q.body).acknowledgement);
  r.ok('the shell sent no "rendered" acknowledgement for it', views.length >= 1 && views.every(a => a === 'external_launch'), JSON.stringify(views));
  r.eq('the preview frame still shows nothing from claude.ai', await shell.evaluate(() => document.getElementById('preview').src), 'about:blank');
  ctx.evidence.artifact_open = { externalRequests: external, externalReferers: externalHeaders.map(h => h.referer === undefined ? null : h.referer), ack, views };
  return r.result();
}

async function setup_compatibility(ctx, L) {
  const r = L.recorder('setup_compatibility');
  const w = await L.makeWorld({ tag: 'setup' });
  w.session('sA'); w.session('sB');
  const realMap = path.join(os.homedir(), '.config', 'matrix-visual', 'dispatch.json');
  const statOf = p => { try { const s = fs.statSync(p); return `${s.size}:${s.mtimeMs}`; } catch { return 'absent'; } };
  const realBefore = statOf(realMap);
  const hk = await installed(L, w);
  // a second instance already mapped, and unrelated settings, must survive repeated installs
  const map0 = JSON.parse(fs.readFileSync(hk.mapping, 'utf8'));
  map0.instances.push({ home: path.join(w.base, 'other-instance'), port: 4242, socket: path.join(w.base, 'other.sock') });
  fs.writeFileSync(hk.mapping, JSON.stringify(map0));
  const again = await hk.install();
  r.eq('the second install succeeds', again.code, 0);
  const third = await hk.install();
  r.eq('and so does a third', third.code, 0);
  const doc = JSON.parse(fs.readFileSync(hk.settings, 'utf8'));
  const visual = (doc.hooks.PostToolUse || []).filter(g => (g.hooks || []).some(h => /matrix-visual-dispatch/.test(h.command)));
  r.eq('exactly one visual PostToolUse dispatcher group after three installs', visual.length, 1);
  const tools = (visual[0] || { matcher: '' }).matcher.split('|').sort();
  r.eq('its matcher covers the file tools and Artifact', tools, ['Artifact', 'Edit', 'MultiEdit', 'NotebookEdit', 'Write']);
  r.ok('the installed command is the dispatcher run through node', /matrix-visual-dispatch\.js/.test(visual[0].hooks[0].command), visual[0].hooks[0].command);
  r.ok('unrelated settings and hooks survived', doc.model === 'x' && JSON.stringify(doc.permissions) === JSON.stringify({ allow: ['Bash(ls)'] }) && doc.hooks.PreToolUse.length === 1 && doc.hooks.PreToolUse[0].hooks[0].command === 'echo unrelated-pre' && doc.hooks.PostToolUse.some(g => g.matcher === 'Bash' && g.hooks[0].command === 'echo unrelated-post'), JSON.stringify(doc));
  const map = JSON.parse(fs.readFileSync(hk.mapping, 'utf8'));
  r.ok('the instance mapping has one entry for this socket and kept the unrelated instance', map.instances.filter(i => i.socket === w.env.sock).length === 1 && map.instances.some(i => i.port === 4242), JSON.stringify(map));
  const st = await hk.run(['status', '--home', w.env.home, '--port', String(w.env.port), '--settings', hk.settings, '--dispatch-config', hk.mapping, '--json']);
  const status = JSON.parse(st.stdout);
  r.ok('status says installed and paired but does not claim healthy capture before evidence', status.configured.installed === true && status.pairing.state === 'producer_token_present' && status.captureHealthy === false && /restart/i.test(status.notes.join(' ')), JSON.stringify(status.notes));
  r.eq('no production dispatch config was read or written', statOf(realMap), realBefore);
  // uninstall removes only the visual hook
  const un = await hk.run(['uninstall', '--settings', hk.settings]);
  const after = JSON.parse(fs.readFileSync(hk.settings, 'utf8'));
  r.ok('uninstall removes only the visual hook', un.code === 0 && !(after.hooks.PostToolUse || []).some(g => (g.hooks || []).some(h => /matrix-visual-dispatch/.test(h.command))) && after.hooks.PostToolUse.some(g => g.hooks[0].command === 'echo unrelated-post') && after.hooks.PreToolUse.length === 1 && after.model === 'x', JSON.stringify(after));
  await hk.install();

  // old catalog records and existing behaviour: render with unavailable dates; preview, pins, closed tabs and association rules
  const tok = await w.token(); const incA = await w.incarnation('sA'); const incB = await w.incarnation('sB');
  await w.companion(tok, incB);
  const page = w.write('legacy.html', L.htmlDoc('LEGACY PAGE'));
  const wr = await hk.runHooks(hk.pane('sA'), envelope({ tool_name: 'Write', tool_input: { file_path: page }, tool_response: { success: true } }));
  r.ok('file capture through the reinstalled hook works', wr.length === 1 && wr[0].code === 0, JSON.stringify(wr));
  await waitFor(L, async () => (await w.companion(tok, incA)).tabs.some(t => t.title === 'legacy.html'), 'legacy file tab');
  await w.env.registry.write(async draft => { for (const o of Object.values(draft.outputs)) if (o.stat) o.stat = { size: o.stat.size, mtimeMs: o.stat.mtimeMs }; return { commit: true }; });
  const cmpA = await w.companion(tok, incA);
  const legacy = cmpA.inventory.outputs.find(o => o.title === 'legacy.html');
  r.ok('an old record (no creation date stored) projects with null creation and a real modification date', legacy.fileCreatedAt === null && Number.isFinite(legacy.fileModifiedAt), JSON.stringify(legacy));
  const cmpB = await w.companion(tok, incB);
  r.ok('association rules hold: the writer has the tab, the other session only has the inventory entry', cmpA.tabs.some(t => t.title === 'legacy.html') && cmpB.tabs.length === 0 && cmpB.inventory.outputs.some(o => o.title === 'legacy.html'), JSON.stringify(cmpB.tabs));
  await w.startHelper();
  const ui = await L.openShell(w, 'sA'); const shell = ui.shell;
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 20000 });
  await shell.waitForFunction(() => document.getElementById('render-state').dataset.state === 'rendered', null, { timeout: 20000 });
  r.ok('the legacy file still previews in the main frame', await shell.evaluate(() => !!document.getElementById('preview').dataset.outputId), '');
  await shell.click('#project-outputs');
  await shell.waitForSelector('#project-list li .date');
  const dateText = await shell.evaluate(() => [...document.querySelectorAll('#project-list li .date')].map(d => d.textContent));
  r.ok('the list labels the missing creation date as unavailable and still shows the modification date', dateText.some(t => /Created: unavailable/.test(t)) && dateText.some(t => /Modified: .*\d{4}/.test(t)), JSON.stringify(dateText));
  await shell.click('#pin-session');
  await shell.waitForFunction(() => document.getElementById('unpin') && !document.getElementById('unpin').hidden, null, { timeout: 10000 });
  await shell.click('#tab-strip .tab-close');
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 0, null, { timeout: 10000 });
  await shell.waitForFunction(() => !document.getElementById('reopen').hidden, null, { timeout: 10000 });
  await shell.click('#reopen');
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 10000 });
  const pinned = await shell.evaluate(() => document.querySelector('#tab-strip .tab').dataset.pinned);
  r.eq('pins and closed/reopened tabs still behave (session pin survives close + reopen)', pinned, 'session');
  // documentation states the real behaviour and its limits
  const doc1 = fs.readFileSync(path.join(ROOT, 'docs', 'visual-companion.md'), 'utf8');
  const doc2 = fs.readFileSync(path.join(ROOT, 'docs', 'visual-registry.md'), 'utf8');
  const docs = `${doc1}\n${doc2}`;
  r.ok('docs name the supported Artifact response shapes and the exact link form', /Artifact/.test(docs) && /claude\.ai\/public\/artifacts\//.test(docs) && /content/.test(docs) && /\{\s*artifact/.test(docs), '');
  r.ok('docs state the one-time reload of running Claude sessions', /restart|reload/i.test(docs) && /cache/i.test(docs), '');
  r.ok('docs say host actions run on the Matrix host and success means the OS accepted the request', /Matrix host/.test(docs) && /accepted/i.test(docs) && /\/usr\/bin\/open/.test(docs), '');
  r.ok('docs record the deferred scratchpad preview and the limits (no history, no proof every client emits the event)', /scratchpad/i.test(docs) && /does not prove|not prove|no claim/i.test(docs), '');
  ctx.evidence.setup_compatibility = { matcher: tools, instances: map.instances.length };
  return r.result();
}

module.exports = { artifact_capture, artifact_negatives, artifact_open, setup_compatibility };
void stripUndef;
