'use strict';
// FocusOutputs::metadata, ::gallery, ::thumbnail_isolation (see acceptance.cjs).
const fs = require('fs');
const path = require('path');

async function settle(w, n = 4) { for (let i = 0; i < n; i += 1) { await w.env.tick(); await new Promise(r => setTimeout(r, 30)); } }
const byTitle = (cmp, title) => ((cmp.inventory && cmp.inventory.outputs) || []).find(o => o.title === title);

async function metadata(ctx, L) {
  const r = L.recorder('metadata');
  const w = await L.makeWorld({ tag: 'meta' });
  w.session('mA');
  const inc = await w.incarnation('mA');
  const tok = await w.token();
  const html = w.write('page.html', L.htmlDoc('META HTML'));
  const png = w.write('pic.png', L.quadPng());
  const pdf = w.write('doc.pdf', L.titlePdf('META PDF'));
  const nobirth = w.write('nobirth.html', L.htmlDoc('NO BIRTH'));
  for (const f of [html, png, pdf]) fs.utimesSync(f, new Date('2020-01-02T03:04:05.250Z'), new Date('2020-01-02T03:04:05.250Z'));
  await L.sleep(20);
  // html through the producer path (register); the rest through the background collector
  const reg = await w.register(tok, 'mA', html);
  r.ok('register accepts the file', reg.status === 201, JSON.stringify(reg.json));
  const realStat = fs.statSync;
  fs.statSync = function patched(p, ...a) { // a filesystem that reports no creation time for ONE file
    const s = realStat.call(this, p, ...a);
    return String(p).endsWith('nobirth.html') ? new Proxy(s, { get: (t, k) => (k === 'birthtimeMs' ? 0 : t[k]) }) : s;
  };
  try { await settle(w); } finally { fs.statSync = realStat; }
  let cmp = await w.companion(tok, inc);
  const expectFor = f => { const st = fs.statSync(f); return { mtime: st.mtimeMs, birth: Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : null, ctime: st.ctimeMs }; };
  for (const [title, f] of [['page.html', html], ['pic.png', png], ['doc.pdf', pdf]]) {
    const o = byTitle(cmp, title); const e = expectFor(f);
    r.ok(`${title}: listed`, !!o, JSON.stringify(((cmp.inventory || {}).outputs || []).map(x => x.title)));
    if (!o) continue;
    r.eq(`${title}: fileModifiedAt equals fs mtime`, o.fileModifiedAt, e.mtime);
    r.eq(`${title}: fileCreatedAt equals fs birthtime (null when unavailable)`, o.fileCreatedAt, e.birth);
    r.ok(`${title}: modified date is neither firstObserved nor ctime`, o.fileModifiedAt !== o.firstObserved && o.fileModifiedAt !== o.revisionObservedAt && o.fileModifiedAt !== e.ctime, `${o.fileModifiedAt} vs ${o.firstObserved}/${e.ctime}`);
    r.ok(`${title}: created date is not an observation time`, o.fileCreatedAt === null || (o.fileCreatedAt !== o.firstObserved && o.fileCreatedAt !== o.revisionObservedAt), `${o.fileCreatedAt} vs ${o.firstObserved}`);
  }
  const nb = byTitle(cmp, 'nobirth.html');
  r.ok('a file whose filesystem reports no creation time shows null (never ctime or an observation time)', !!nb && nb.fileCreatedAt === null && Number.isFinite(nb.fileModifiedAt), JSON.stringify(nb && { c: nb.fileCreatedAt, m: nb.fileModifiedAt }));

  // touch without changing bytes (collector path and register path)
  const pngBefore = byTitle(cmp, 'pic.png'); const htmlBefore = byTitle(cmp, 'page.html');
  const revBefore = cmp.revision;
  fs.utimesSync(png, new Date('2021-02-03T04:05:06.500Z'), new Date('2021-02-03T04:05:06.500Z'));
  fs.utimesSync(html, new Date('2022-03-04T05:06:07.750Z'), new Date('2022-03-04T05:06:07.750Z'));
  await settle(w);
  cmp = await w.companion(tok, inc);
  const pngAfter = byTitle(cmp, 'pic.png');
  r.eq('collector touch: same output id', pngAfter.id, pngBefore.id);
  r.eq('collector touch: same content revision', pngAfter.contentRevision, pngBefore.contentRevision);
  r.eq('collector touch: modification date follows the new mtime', pngAfter.fileModifiedAt, expectFor(png).mtime);
  r.eq('collector touch: creation date unchanged', pngAfter.fileCreatedAt, pngBefore.fileCreatedAt);
  r.ok('collector touch: the catalog revision moved so the next projection carries it', cmp.revision > revBefore, `${revBefore} -> ${cmp.revision}`);
  const reg2 = await w.register(tok, 'mA', html, { id: 'touch-2' });
  cmp = await w.companion(tok, inc);
  const htmlAfter = byTitle(cmp, 'page.html');
  r.ok('register touch: accepted as the same output', (reg2.status === 200 || reg2.status === 201) && htmlAfter.id === htmlBefore.id && htmlAfter.contentRevision === htmlBefore.contentRevision, JSON.stringify(reg2.json));
  r.eq('register touch: modification date follows the new mtime', htmlAfter.fileModifiedAt, expectFor(html).mtime);

  // an old record (before creation dates were stored): no crash, no fake date, then backfilled although size/mtime are unchanged
  await w.env.registry.write(async draft => {
    for (const o of Object.values(draft.outputs)) if (o.stat) { delete o.stat.birthtimeMs; }
    return { commit: true };
  });
  cmp = await w.companion(tok, inc);
  const oldOut = byTitle(cmp, 'pic.png');
  r.ok('old record: renders without a creation date (null, not a crash or a made-up time)', !!oldOut && oldOut.fileCreatedAt === null && Number.isFinite(oldOut.fileModifiedAt), JSON.stringify(oldOut));
  await settle(w);
  cmp = await w.companion(tok, inc);
  r.eq('old record: the next inspection backfills the real creation date (size and mtime unchanged)', byTitle(cmp, 'pic.png').fileCreatedAt, expectFor(png).birth);
  r.eq('old record: output id unchanged by the backfill', byTitle(cmp, 'pic.png').id, pngBefore.id);

  // non-file outputs carry no invented file dates
  const url = await w.api('POST', '/outputs', tok, { evidence: await w.paneEvidence('mA').then(e => ({ socketPath: e.socketPath, serverPid: e.serverPid, serverBirth: e.serverBirth, sessionId: e.sessionId, sessionCreated: e.sessionCreated })), event: { id: 'url-1', source: 'export' }, locator: { type: 'url', url: 'https://example.com/page' }, visibility: 'session' });
  cmp = await w.companion(tok, inc);
  const urlOut = (cmp.inventory.outputs || []).find(o => o.variant === 'deployed');
  r.ok('a deployed URL has null file dates', url.status === 201 && !!urlOut && urlOut.fileCreatedAt === null && urlOut.fileModifiedAt === null, JSON.stringify(urlOut));
  ctx.evidence.metadata = { listed: (cmp.inventory.outputs || []).map(o => ({ title: o.title, created: o.fileCreatedAt, modified: o.fileModifiedAt })) };
  return r.result();
}



const PANEL_OPEN = async shell => { if (await shell.locator('#project-panel').isHidden()) await shell.click('#project-outputs'); await shell.waitForSelector('#project-panel:not([hidden])'); };
const allViewsSettled = shell => shell.waitForFunction(() => { const v = [...document.querySelectorAll('.thumb-view')]; return v.length > 0 && v.every(x => x.dataset.state === 'ready' || x.dataset.state === 'unavailable'); }, null, { timeout: 40000 });

// An element's screenshot decoded to pixels.
async function shotOf(L, locator) { return L.decodePng(await locator.screenshot()); }

async function gallery(ctx, L) {
  const r = L.recorder('gallery');
  const w = await L.makeWorld({ tag: 'gal' });
  w.session('gA');
  const longName = `${'very-long-name-'.repeat(7)}<b onclick=x>unsafe;&amp;"quote.html`;
  const F = {
    img: ['quadrants.png', L.quadPng(), 'image'], pdf: ['titled.pdf', L.titlePdf('GALLERY PDF TITLE'), 'pdf'],
    html: ['titled.html', L.htmlDoc('GALLERY HTML TITLE'), 'html'], long: [longName, L.htmlDoc('LONG NAME DOC'), 'html'],
  };
  const paths = {}; let i = 0;
  for (const [k, [name, data]] of Object.entries(F)) { paths[k] = w.write(name, data); i += 1; fs.utimesSync(paths[k], new Date(Date.UTC(2020, i, 5, 6, 7, 8, 125)), new Date(Date.UTC(2020, i, 5, 6, 7, 8, 125))); }
  await settle(w);
  await w.startHelper();
  const ui = await L.openShell(w, 'gA');
  const shell = ui.shell;
  await PANEL_OPEN(shell);
  await shell.waitForFunction(n => document.querySelectorAll('#project-gallery .thumb').length === n, Object.keys(F).length, { timeout: 20000 });
  const state = () => shell.evaluate(() => ({
    cards: [...document.querySelectorAll('#project-gallery .thumb')].map(c => ({ id: c.dataset.outputId, name: c.querySelector('.thumb-name').textContent, nameTitle: c.querySelector('.thumb-name').title, aria: c.getAttribute('aria-label'),
      dates: [...c.querySelectorAll('.date')].map(d => ({ field: d.dataset.field, label: d.querySelector('.date-label').textContent, iso: d.querySelector('time') && d.querySelector('time').dateTime, text: d.querySelector('time') ? d.querySelector('time').textContent : d.textContent, full: d.querySelector('time') && d.querySelector('time').title, unavailable: !!d.querySelector('.date-unknown') })),
      buttons: [...c.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent), hostNote: /on Matrix host/.test(c.textContent) })),
    rows: [...document.querySelectorAll('#project-list li')].map(l => ({ id: l.dataset.outputId, name: l.querySelector('.row-name').title, text: l.querySelector('.row-name').textContent,
      dates: [...l.querySelectorAll('.date')].map(d => ({ field: d.dataset.field, iso: d.querySelector('time') && d.querySelector('time').dateTime })), buttons: [...l.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent), hostNote: /on Matrix host/.test(l.textContent) })),
  }));
  let st = await state();
  r.eq('every file is in the gallery', st.cards.length, 4);
  r.eq('every file is in the list', st.rows.length, 4);
  r.eq('gallery and list identify the same outputs', st.cards.map(c => c.id).sort(), st.rows.map(c => c.id).sort());
  const tok = await w.token(); const inc = await w.incarnation('gA'); const cmp = await w.companion(tok, inc);
  for (const [k, [name]] of Object.entries(F)) {
    const o = ((cmp.inventory || {}).outputs || []).find(x => x.title === name);
    const card = o && st.cards.find(c => c.id === o.id); const row = o && st.rows.find(c => c.id === o.id);
    r.ok(`${k}: present in gallery and list under the same id`, !!(card && row), name);
    if (!card || !row) continue;
    const e = fs.statSync(paths[k]);
    const birth = Number.isFinite(e.birthtimeMs) && e.birthtimeMs > 0 ? new Date(e.birthtimeMs).toISOString() : null;
    const dm = card.dates.find(d => d.field === 'modified'); const dc = card.dates.find(d => d.field === 'created');
    r.eq(`${k}: gallery Modified date equals fs mtime`, dm.iso, new Date(e.mtimeMs).toISOString());
    r.eq(`${k}: gallery Created date equals fs birthtime`, dc.iso, birth);
    r.ok(`${k}: dates are labelled, carry a timezone and a full accessible date`, dm.label === 'Modified: ' && dc.label === 'Created: ' && /[A-Za-z]{2,}|[+-]\d/.test(dm.text.split(',').pop() || '') && /\d{4}/.test(dm.full || '') && /[A-Za-z]/.test(dm.full || ''), JSON.stringify([dm, dc]));
    r.eq(`${k}: list dates agree with the gallery`, row.dates.map(d => d.iso), card.dates.map(d => d.iso));
    r.ok(`${k}: full name is available (title/aria) and not truncated away`, card.nameTitle === name && card.name === name && row.name === name && card.buttons.every(b => !/Open$|Finder$/.test(b) || b.includes(name)), JSON.stringify([card.nameTitle, card.buttons]));
    r.ok(`${k}: Open, Show in Finder and Open here are offered, with the host named`, card.buttons.some(b => /^Open .* on the Matrix host$/.test(b)) && card.buttons.some(b => /^Show .* in Finder on the Matrix host$/.test(b)) && card.buttons.some(b => /in this session$/.test(b)) && card.hostNote && row.hostNote, JSON.stringify(card.buttons));
  }
  r.ok('unsafe-looking names are text, never markup (no <b> element anywhere in the panel)', (await shell.locator('#project-panel b').count()) === 0);
  await allViewsSettled(shell);
  st = await state();
  const views = await shell.$$eval('#project-gallery .thumb', cs => cs.map(c => ({ id: c.dataset.outputId, state: c.querySelector('.thumb-view').dataset.state })));
  r.ok('every thumbnail loaded real content (none fell back to a placeholder)', views.every(v => v.state === 'ready'), JSON.stringify(views));
  const idOf = name => ((cmp.inventory || {}).outputs || []).find(x => x.title === name).id;
  const view = id => shell.locator(`#project-gallery .thumb[data-output-id="${id}"] .thumb-view`);
  // image: its four coloured quadrants
  const im = await shotOf(L, view(idOf('quadrants.png')));
  const quad = (fx, fy) => im.at(Math.floor(im.width * fx), Math.floor(im.height * fy));
  // the picture is letterboxed and centred: sample around the middle of the displayed square
  const cx = Math.floor(im.width / 2); const cy = Math.floor(im.height / 2); const d = Math.floor(Math.min(im.width, im.height) / 4);
  r.ok('image thumbnail shows the red/green/blue/yellow quadrants', L.near(im.at(cx - d, cy - d), L.QUAD.tl) && L.near(im.at(cx + d, cy - d), L.QUAD.tr) && L.near(im.at(cx - d, cy + d), L.QUAD.bl) && L.near(im.at(cx + d, cy + d), L.QUAD.br), JSON.stringify([im.at(cx - d, cy - d), im.at(cx + d, cy - d), im.at(cx - d, cy + d), im.at(cx + d, cy + d)]));
  void quad;
  // html: the known block colour and the title text
  const hv = await shotOf(L, view(idOf('titled.html')));
  r.ok('HTML thumbnail shows the document (its magenta block is drawn)', L.countPixels(hv, c => L.near(c, [255, 0, 255], 30)) > 100, String(L.countPixels(hv, c => L.near(c, [255, 0, 255], 30))));
  r.ok('HTML thumbnail shows the document title as dark text on white', L.countPixels(hv, c => c[0] < 80 && c[1] < 80 && c[2] < 80) > 20, String(L.countPixels(hv, c => c[0] < 80 && c[1] < 80 && c[2] < 80)));
  const hel = await shell.$(`#project-gallery .thumb[data-output-id="${idOf('titled.html')}"] iframe`);
  const hframe = hel ? await hel.contentFrame() : null;
  let htmlText = ''; try { htmlText = await hframe.evaluate(() => document.body.innerText); } catch (e) { htmlText = `unreadable: ${e.message}`; }
  r.ok('HTML thumbnail document text is the fixture title', /GALLERY HTML TITLE/.test(htmlText) && !/unreadable/.test(htmlText), htmlText);
  // pdf: first page drawn (dark glyph pixels on a white page)
  const pv = await shotOf(L, view(idOf('titled.pdf')));
  // The fixture is a white page with a pure-green rectangle at a known place and a dark title near the top.
  // Locate the drawn page (its white extent), then check colour AND page-relative geometry of each mark:
  // a generic icon on a white canvas has neither the exact green rectangle nor the title's position.
  const bbox = (img, pred) => { let x0 = 1e9; let y0 = 1e9; let x1 = -1; let y1 = -1; let n = 0; for (let y = 0; y < img.height; y += 1) for (let x = 0; x < img.width; x += 1) if (pred(img.at(x, y))) { n += 1; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return { n, x0, y0, x1, y1 }; };
  const page = bbox(pv, c => c[0] > 235 && c[1] > 235 && c[2] > 235);
  const green = bbox(pv, c => L.near(c, [0, 153, 0], 45));
  // The thumbnail shows the top of the page, cropped at the bottom: derive the scale from the page WIDTH (612 pt)
  // and check every mark in page points from the page's top-left.
  const pw = page.x1 - page.x0 + 1; const sc = pw / 612;
  const pt = (x, y) => [(x - page.x0) / sc, (y - page.y0) / sc];
  const [gx0, gy0] = pt(green.x0, green.y0); const [gx1, gy1] = pt(green.x1 + 1, green.y1 + 1);
  const rel = { pagePx: [pw, page.y1 - page.y0 + 1], scale: sc, greenPt: [gx0, gy0, gx1, gy1].map(v => Math.round(v)), greenN: green.n };
  r.ok('PDF thumbnail shows the fixture\'s green rectangle (x 50-250, y 292-392 pt from the top) at its page position and size',
    green.n > 100 && pw > 60 && Math.abs(gx0 - 50) < 14 && Math.abs(gx1 - 250) < 14 && Math.abs(gy0 - 292) < 14 && Math.abs(gy1 - 392) < 14, JSON.stringify(rel));
  // the title: dark glyph pixels between 50 and 105 pt from the top of the page and nowhere else on the page
  let titleDark = 0; let strayDark = 0;
  for (let y = page.y0; y <= page.y1; y += 1) for (let x = page.x0; x <= page.x1; x += 1) {
    const c = pv.at(x, y); if (!(c[0] < 90 && c[1] < 90 && c[2] < 90)) continue;
    const ypt = (y - page.y0) / sc; if (ypt > 50 && ypt < 105) titleDark += 1; else strayDark += 1;
  }
  r.ok('PDF thumbnail shows the fixture title glyphs (dark pixels in the title band of the page, none elsewhere)', titleDark > 30 && strayDark < titleDark / 3, `title=${titleDark} stray=${strayDark}`);
  const pel = await shell.$(`#project-gallery .thumb[data-output-id="${idOf('titled.pdf')}"] iframe`);
  const pdfFrame = pel ? await pel.contentFrame() : null;
  r.ok('PDF thumbnail is a drawn canvas in an isolated frame', !!pdfFrame && (await pdfFrame.evaluate(() => !!document.querySelector('canvas'))), '');

  // keyboard: focus an Open here button and activate it with Enter
  const target = idOf('titled.html');
  const hereSel = `#project-gallery .thumb[data-output-id="${target}"] button[aria-label$="in this session"]`;
  await shell.focus(hereSel);
  r.ok('Open here is keyboard focusable', await shell.evaluate(s => document.activeElement === document.querySelector(s), hereSel), '');
  await shell.keyboard.press('Enter');
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 15000 });
  r.eq('Open here adds only the chosen tab', await shell.$$eval('#tab-strip .tab', t => t.map(x => x.dataset.outputId)), [target]);
  const withTab = await shell.evaluate(id => ({ grid: document.querySelector(`#project-gallery .thumb[data-output-id="${id}"] .hint`) && document.querySelector(`#project-gallery .thumb[data-output-id="${id}"] .hint`).textContent, others: document.querySelectorAll('#project-gallery .thumb').length }), target);
  r.ok('the opened output is marked open and the rest are still offered', withTab.grid === 'open' && withTab.others === 4, JSON.stringify(withTab));
  await shell.waitForFunction(() => document.getElementById('render-state').dataset.state === 'rendered', null, { timeout: 20000 });
  const previewBox = await shell.locator('#content').boundingBox();
  r.ok('the main preview keeps usable space beside the panel (1280x800)', previewBox.height >= 150, JSON.stringify(previewBox));
  // wide screenshot
  await shell.screenshot({ path: path.join(ctx.screenshots, 'gallery-wide.png') });
  // geometry at the wide size
  const geo = async () => shell.evaluate(() => {
    const p = document.getElementById('project-panel'); const out = { overflowX: p.scrollWidth > p.clientWidth + 1, vw: innerWidth, bad: [] };
    for (const b of document.querySelectorAll('#project-panel button')) {
      b.scrollIntoView({ block: 'nearest' });
      const rc = b.getBoundingClientRect();
      if (rc.width === 0 || rc.height === 0 || rc.left < -1 || rc.right > innerWidth + 1) out.bad.push(['offscreen', b.getAttribute('aria-label')]);
      const hit = document.elementFromPoint(rc.left + rc.width / 2, rc.top + rc.height / 2);
      if (!(hit === b || b.contains(hit))) out.bad.push(['covered', b.getAttribute('aria-label')]);
    }
    for (const c of document.querySelectorAll('#project-gallery .thumb, #project-list li')) {
      const bs = [...c.querySelectorAll('button')].map(b => b.getBoundingClientRect());
      for (let i = 0; i < bs.length; i += 1) for (let j = i + 1; j < bs.length; j += 1) { const a = bs[i]; const b = bs[j]; if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.bad.push(['overlap']); }
    }
    return out;
  });
  let g = await geo();
  r.ok('wide: controls are reachable, not covered and not overlapping; the panel does not scroll sideways', !g.overflowX && g.bad.length === 0, JSON.stringify(g));
  // close and reopen from the list
  await shell.click('#tab-strip .tab-close');
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 0, null, { timeout: 15000 });
  await shell.click(`#project-list li[data-output-id="${target}"] button[aria-label$="in this session"]`);
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 15000 });
  r.eq('close then reopen from the list works and adds only that tab', await shell.$$eval('#tab-strip .tab', t => t.map(x => x.dataset.outputId)), [target]);

  // narrow
  await shell.setViewportSize({ width: 600, height: 700 });
  await shell.waitForTimeout(400);
  await PANEL_OPEN(shell);
  await allViewsSettled(shell);
  g = await geo();
  r.ok('narrow: controls wrap, stay reachable and uncovered; no sideways scroll', !g.overflowX && g.bad.length === 0, JSON.stringify(g));
  await shell.evaluate(() => { document.getElementById('project-panel').scrollTop = 0; });
  await shell.evaluate(() => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res))));
  await shell.waitForTimeout(600);
  const nhv = await shotOf(L, view(idOf('titled.html')));
  r.ok('narrow: the HTML thumbnail still shows its document after the resize', L.countPixels(nhv, c => L.near(c, [255, 0, 255], 30)) > 100, String(L.countPixels(nhv, c => L.near(c, [255, 0, 255], 30))));
  const npv = await shotOf(L, view(idOf('titled.pdf')));
  r.ok('narrow: the PDF thumbnail still shows page 1 (title glyphs and the green rectangle) after the resize', L.countPixels(npv, c => c[0] < 90 && c[1] < 90 && c[2] < 90) > 30 && L.countPixels(npv, c => L.near(c, [0, 153, 0], 45)) > 100, `dark=${L.countPixels(npv, c => c[0] < 90 && c[1] < 90 && c[2] < 90)} green=${L.countPixels(npv, c => L.near(c, [0, 153, 0], 45))}`);
  const nb = await shell.locator('#content').boundingBox();
  const pb = await shell.locator('#project-panel').boundingBox();
  r.ok('narrow: the panel scrolls inside its own box and does not swallow the preview', nb.height >= 100 && pb.height <= 700 * 0.5 + 2, JSON.stringify([nb, pb]));
  await shell.screenshot({ path: path.join(ctx.screenshots, 'gallery-narrow.png') });
  const scrollable = await shell.evaluate(() => { const p = document.getElementById('project-panel'); return p.scrollHeight > p.clientHeight; });
  ctx.evidence.gallery = { views, cardCount: st.cards.length, rowCount: st.rows.length, narrowPanelScrolls: scrollable, previewBox, narrowBoxes: { content: nb, panel: pb } };
  return r.result();
}



const http = require('http');
async function beaconServer(L) {
  const hits = [];
  const server = http.createServer((q, res) => { hits.push(`${q.method} ${q.url}`); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('x'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  L.onCleanup(() => new Promise(res => { server.closeAllConnections && server.closeAllConnections(); server.close(res); }));
  return { hits, port: server.address().port };
}

async function thumbnail_isolation(ctx, L) {
  const r = L.recorder('thumbnail_isolation');
  const w = await L.makeWorld({ tag: 'iso', projects: 2 });
  w.session('sA', w.roots[0]); w.session('sB', w.roots[1]);
  const bp = await beaconServer(L);
  const B = `http://127.0.0.1:${bp.port}`;
  const evilHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${B}/refresh"><link rel="stylesheet" href="${B}/css"><style>@import url("${B}/import");body{background:#fff}</style></head><body>
<div>EVIL VISIBLE TEXT</div><img src="${B}/img"><img src="/__vc/api/config"><iframe src="${B}/frame"></iframe><object data="${B}/object"></object>
<form id="f" action="${B}/form" method="post"><input name="a" value="b"></form>
<script>document.write('EXECUTED');document.title='x';try{top.location='${B}/top'}catch(e){};fetch('/__vc/api/file-action',{method:'POST',headers:{'X-VC-Local':'1','Content-Type':'application/json'},body:'{}'});fetch('${B}/fetch');document.getElementById('f').submit();</script></body></html>`;
  const evilSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" onload="fetch('${B}/svg-onload')"><script>fetch('${B}/svg-script');top.location='${B}/svg-top'</script><rect width="200" height="100" fill="#0a0"/><image href="${B}/svg-image" width="10" height="10"/><foreignObject width="50" height="50"><iframe xmlns="http://www.w3.org/1999/xhtml" src="${B}/svg-frame"></iframe></foreignObject></svg>`;
  w.write('evil.html', evilHtml); w.write('evil.svg', evilSvg);
  w.write('corrupt.png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('this is not a real png body at all')]));
  w.write('corrupt.pdf', '%PDF-1.4\nthis is definitely not a pdf structure\n');
  const gone = w.write('gone.png', L.quadPng());
  w.write('stall.png', L.quadPng(32));
  w.write('ok.png', L.quadPng(48));
  w.write('b-only.png', L.quadPng(40), w.roots[1]);
  for (let i = 0; i < 3; i += 1) await w.env.tick();
  const tok = await w.token(); const incA = await w.incarnation('sA'); const incB = await w.incarnation('sB');
  const cmpA = await w.companion(tok, incA);
  const idA = name => cmpA.inventory.outputs.find(o => o.title === name).id;
  const prefBefore = JSON.stringify(cmpA.preferences); const revBefore = cmpA.revision;
  await w.startHelper();
  const ui = await L.openShell(w, 'sA'); const shell = ui.shell;
  const navs = []; shell.on('framenavigated', f => navs.push(f.url()));
  // the stalled preview: its request never answers (browser-level stall, installed before the panel opens)
  let releaseStall; const stallGate = new Promise(res => { releaseStall = res; });
  await shell.route('**/__vc/api/thumbnail', async route => {
    const b = JSON.parse(route.request().postData() || '{}');
    if (b.outputId === idA('stall.png')) { await stallGate; return route.abort().catch(() => {}); }
    return route.continue();
  });
  await shell.waitForFunction(() => document.getElementById('project-outputs') !== null);
  const urlBefore = shell.url();
  await shell.click('#project-outputs');
  await shell.waitForFunction(n => document.querySelectorAll('#project-gallery .thumb').length === n, 7, { timeout: 20000 });
  fs.unlinkSync(gone); // listed, but gone before its preview is fetched (the collector has not run)
  const stateOf = async name => shell.evaluate(id => { const c = document.querySelector(`#project-gallery .thumb[data-output-id="${id}"]`); const v = c && c.querySelector('.thumb-view'); const ph = v && v.querySelector('.thumb-ph'); return v ? { state: v.dataset.state, label: ph ? ph.textContent : null, type: ph && ph.querySelector('.thumb-type') ? ph.querySelector('.thumb-type').textContent : null } : null; }, idA(name));
  await shell.waitForFunction(ids => ids.every(id => { const v = document.querySelector(`#project-gallery .thumb[data-output-id="${id}"] .thumb-view`); return v && (v.dataset.state === 'ready' || v.dataset.state === 'unavailable'); }), ['evil.html', 'evil.svg', 'corrupt.png', 'corrupt.pdf', 'gone.png', 'ok.png'].map(idA), { timeout: 30000 });
  await L.sleep(1500);
  r.eq('hostile HTML renders as an inert miniature (ready) without running', (await stateOf('evil.html')).state, 'ready');
  r.eq('hostile SVG renders inertly as an image (ready)', (await stateOf('evil.svg')).state, 'ready');
  r.eq('beacon server saw ZERO requests (no external image/css/frame/object/form/fetch/top/refresh/svg loads)', bp.hits, []);
  const shellApi = ui.responses.map(q => q.route.split('?')[0]);
  r.ok('no thumbnail activity got an answer from a mutating or navigating local route (a CSP-blocked attempt gets none)', !shellApi.some(x => ['file-action', 'view', 'launch', 'pin', 'unpin', 'forget', 'presentation', 'config'].includes(x)), JSON.stringify([...new Set(shellApi)]));
  r.ok('the hostile document\'s attempt to read the shell API was blocked by policy', ui.failed.some(f => f.route === 'config' && /csp|blocked/i.test(f.error || '')) || !ui.requests.some(q => q.route === 'config'), JSON.stringify(ui.failed));
  r.eq('the native executor was never called', w.native.calls.length, 0);
  r.eq('the shell page did not navigate (no top navigation)', shell.url(), urlBefore);
  r.ok('no frame ever navigated to an external or shell-API URL (a CSP-blocked frame shows the browser error page, never the target)', navs.every(u => /^(about:|chrome-error:\/\/chromewebdata\/|http:\/\/vc-shell-[0-9a-f]+\.localhost:\d+\/(thumb-pdf\.html)?$)/.test(u)), JSON.stringify(navs));
  const hf = await (await shell.$(`#project-gallery .thumb[data-output-id="${idA('evil.html')}"] iframe`)).contentFrame();
  let txt = ''; try { txt = await hf.evaluate(() => document.body.innerText); } catch (e) { txt = 'unreadable'; }
  r.ok('the hostile document never ran its own script (no "EXECUTED" written)', !/EXECUTED/.test(txt), txt);
  const ev = await shotOf(L, shell.locator(`#project-gallery .thumb[data-output-id="${idA('evil.html')}"] .thumb-view`));
  r.ok('the hostile document is still shown as plain miniature content', L.countPixels(ev, c => c[0] < 90 && c[1] < 90 && c[2] < 90) > 10, '');
  // fallbacks
  for (const [name, type] of [['corrupt.png', 'Image'], ['corrupt.pdf', 'PDF'], ['gone.png', 'Image']]) {
    const s2 = await stateOf(name);
    r.ok(`${name}: labelled fallback (type + "Preview unavailable")`, s2.state === 'unavailable' && /Preview unavailable/.test(s2.label || '') && s2.type === type, JSON.stringify(s2));
    const row = await shell.evaluate(id => { const l = document.querySelector(`#project-list li[data-output-id="${id}"]`); return l ? [...l.querySelectorAll('button')].map(b => ({ t: b.textContent, d: b.disabled })) : null; }, idA(name));
    r.ok(`${name}: still listed with its independent actions enabled`, !!row && row.length >= 3 && row.every(b => !b.d), JSON.stringify(row));
  }
  // the stalled one times out into the same fallback while everything else stays usable
  r.eq('stall.png is still loading while others are done (bounded, not blocking)', (await stateOf('stall.png')).state, 'loading');
  await shell.waitForFunction(id => { const v = document.querySelector(`#project-gallery .thumb[data-output-id="${id}"] .thumb-view`); return v && v.dataset.state === 'unavailable'; }, idA('stall.png'), { timeout: 40000 });
  const stalled = await stateOf('stall.png');
  r.ok('a timed-out preview becomes the labelled fallback', /Preview unavailable/.test(stalled.label || '') && stalled.type === 'Image', JSON.stringify(stalled));
  // thumbnail activity itself left everything alone: same catalog revision, no view, no acknowledgement, no tab
  const cmpAfter = await w.companion(tok, incA);
  r.eq('thumbnail loading left the catalog revision untouched', cmpAfter.revision, revBefore);
  r.eq('thumbnail loading changed no preference (lastViewed, pins)', JSON.stringify(cmpAfter.preferences), prefBefore);
  r.eq('thumbnail loading added no tab and selected nothing', [cmpAfter.tabs.length, cmpAfter.selectedOutputId], [0, null]);
  r.eq('thumbnail loading recorded no acknowledgement', w.env.state().projects[cmpAfter.projectId].lastAck, null);
  await shell.click(`#project-gallery .thumb[data-output-id="${idA('ok.png')}"] button[aria-label$="in this session"]`);
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length === 1, null, { timeout: 15000 });
  r.ok('another output stays fully usable (Open here works) while one preview is stalled', true);
  releaseStall();

  // switching sessions while a thumbnail is delayed: the previous session's thumbnail never shows
  let releaseA; const gateA = new Promise(res => { releaseA = res; });
  let heldA = 0;
  await shell.unroute('**/__vc/api/thumbnail');
  await shell.route('**/__vc/api/thumbnail', async route => {
    const b = JSON.parse(route.request().postData() || '{}');
    if (b.incarnation === incA) { heldA += 1; await gateA; }
    return route.continue().catch(() => {});
  });
  await ui.select('sA'); // fresh view of A (new epoch): its thumbnails will be held
  await shell.waitForFunction(() => document.querySelectorAll('#tab-strip .tab').length >= 0 && document.getElementById('project-outputs'));
  await shell.waitForSelector('#project-outputs', { state: 'visible' });
  await shell.waitForTimeout(600);
  await PANEL_OPEN(shell);
  await L.H.waitFor(() => heldA > 0, { timeoutMs: 20000, everyMs: 100, what: 'a held thumbnail of A' });
  await ui.select('sB');
  await shell.waitForFunction(() => /sB/.test(document.getElementById('session-name').textContent), null, { timeout: 15000 });
  await shell.waitForTimeout(400);
  await PANEL_OPEN(shell);
  await shell.waitForFunction(() => document.querySelectorAll('#project-gallery .thumb').length === 1, null, { timeout: 20000 });
  releaseA();
  await L.sleep(1500);
  const bSeen = await shell.evaluate(() => ({ cards: [...document.querySelectorAll('#project-gallery .thumb')].map(c => c.querySelector('.thumb-name').textContent), media: document.querySelectorAll('#project-gallery .thumb-media').length, text: document.getElementById('project-panel').textContent }));
  r.eq('after the switch only session B\'s own file is shown', bSeen.cards, ['b-only.png']);
  r.ok('no thumbnail of session A (delayed, then released) appeared in B\'s panel', bSeen.media <= 1 && !/ok\.png|evil|corrupt|stall/.test(bSeen.text), JSON.stringify(bSeen));
  ctx.evidence.thumbnail_isolation = { beaconHits: bp.hits.length, apiRoutesSeen: [...new Set(shellApi)], navigations: navs.length, nativeCalls: w.native.calls.length };
  await L.cleanupAll();
  await thumbnail_bounds(ctx, L, r);
  return r.result();
}

async function thumbnail_bounds(ctx, L, r) {
  const w = await L.makeWorld({ tag: 'bnd' });
  w.session('sA');
  for (let i = 0; i < 100; i += 1) w.write(`file-${String(i).padStart(3, '0')}.png`, L.quadPng(16 + (i % 7)));
  for (let i = 0; i < 4; i += 1) await w.env.tick();
  await w.startHelper();
  const ui = await L.openShell(w, 'sA'); const shell = ui.shell;
  let inflight = 0; let max = 0; let started = 0;
  shell.on('request', q => { if (q.url().includes('/__vc/api/thumbnail')) { inflight += 1; started += 1; max = Math.max(max, inflight); } });
  const done = q => { if (q.url().includes('/__vc/api/thumbnail')) inflight -= 1; };
  shell.on('requestfinished', done); shell.on('requestfailed', done);
  await shell.route('**/__vc/api/thumbnail', async route => { await L.sleep(250); return route.continue().catch(() => {}); });
  await shell.click('#project-outputs');
  await shell.waitForFunction(() => document.querySelectorAll('#project-gallery .thumb').length === 100, null, { timeout: 30000 });
  await L.sleep(2500);
  const firstWave = started;
  r.ok('offscreen items are not loaded up front (lazy)', firstWave > 0 && firstWave < 60, `started ${firstWave} of 100`);
  r.ok('never more than four thumbnail loads at once', max <= 4 && max >= 1, `max in flight ${max}`);
  await shell.evaluate(() => document.getElementById('project-gallery').lastElementChild.scrollIntoView({ block: 'center' }));
  await L.sleep(3000);
  r.ok('scrolling loads more as items come into view', started > firstWave, `${firstWave} -> ${started}`);
  r.ok('the bound still holds while scrolling', max <= 4, `max in flight ${max}`);
  ctx.evidence.thumbnail_bounds = { firstWave, afterScroll: started, maxConcurrent: max };
}

module.exports = { metadata, gallery, thumbnail_isolation };
