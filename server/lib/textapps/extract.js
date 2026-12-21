// Turns an HTML document into structured plain text for the RM2 Web app.
//
// This is selection and formatting only: every word in the result is a word of
// the page, in page order. Nothing is summarised, ranked or cut off; what is
// left out is named in `notices`. Images become text markers and are never
// fetched. Links keep their identity (document-local id, text, absolute URL).
const parse5 = require('parse5');

const SKIP = new Set(['script', 'style', 'template', 'head', 'svg', 'canvas', 'iframe', 'object', 'embed', 'audio', 'video', 'map', 'select', 'datalist', 'dialog', 'math']);
const CHROME = new Set(['nav', 'footer', 'aside']);
const CHROME_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search']);
const BLOCK = new Set(['address', 'article', 'body', 'caption', 'center', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'form', 'header', 'hgroup', 'html', 'legend', 'li', 'main', 'menu', 'ol', 'p', 'section', 'summary', 'ul', 'tbody', 'thead', 'tfoot', 'table', 'tr', 'noscript', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'nav', 'footer', 'aside']);
const HEADING = /^h([1-6])$/;

const attr = (node, name) => {
  const a = node.attrs && node.attrs.find((x) => x.name === name);
  return a ? a.value : null;
};
const has = (node, name) => !!(node.attrs && node.attrs.some((x) => x.name === name));
const kids = (node) => (node.tagName === 'template' ? [] : node.childNodes || []);
const points = (s) => Array.from(s).length; // offsets are counted in Unicode code points

function hidden(node) {
  if (has(node, 'hidden')) return true;
  if ((attr(node, 'aria-hidden') || '').trim().toLowerCase() === 'true') return true;
  const style = (attr(node, 'style') || '').toLowerCase().replace(/\s+/g, '');
  if (/(^|;)display:none/.test(style) || /(^|;)visibility:hidden/.test(style)) return true;
  if (node.tagName === 'input' && (attr(node, 'type') || '').toLowerCase() === 'hidden') return true;
  return false;
}

function find(node, pred, out = []) {
  for (const c of kids(node)) {
    if (!c.tagName) continue;
    if (SKIP.has(c.tagName) && c.tagName !== 'head') continue;
    if (hidden(c)) continue;
    if (pred(c)) out.push(c);
    find(c, pred, out);
  }
  return out;
}

function rawText(node) {
  let s = '';
  for (const c of kids(node)) {
    if (c.nodeName === '#text') s += c.value;
    else if (c.tagName && !SKIP.has(c.tagName) && !hidden(c)) s += rawText(c);
  }
  return s;
}

const squeeze = (s) => s.replace(/[\t\n\f\r  ]+/g, ' ');

function resolve(href, base) {
  if (href === null) return null;
  const h = href.trim();
  if (!h || h.startsWith('#')) return null;
  let u;
  try { u = new URL(h, base); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  return u.href;
}

function extractHTML(html, url) {
  if (typeof html !== 'string') throw new TypeError('extractHTML needs the document as text');
  let base;
  try { base = new URL(url); } catch { throw new TypeError('extractHTML needs the absolute URL of the document'); }
  // Scripts never run here, so <noscript> content is what this reader should show.
  const doc = parse5.parse(html, { scriptingEnabled: false });
  const htmlEl = (doc.childNodes || []).find((n) => n.tagName === 'html') || doc;
  const head = kids(htmlEl).find((n) => n.tagName === 'head');
  const body = kids(htmlEl).find((n) => n.tagName === 'body') || htmlEl;

  let baseHref = base.href;
  if (head) {
    const b = kids(head).find((n) => n.tagName === 'base' && attr(n, 'href'));
    const r = b && resolve(attr(b, 'href'), base.href);
    if (r) baseHref = r;
  }
  let title = '';
  if (head) {
    const t = kids(head).find((n) => n.tagName === 'title');
    if (t) title = squeeze(rawText(t)).trim();
  }

  // The reading area: the page's own <main>/<article> when it names exactly one, otherwise the whole body.
  const mains = find(body, (n) => n.tagName === 'main' || attr(n, 'role') === 'main');
  const articles = mains.length ? [] : find(body, (n) => n.tagName === 'article');
  const root = mains.length === 1 ? mains[0] : (articles.length === 1 ? articles[0] : body);

  const blocks = [];
  const links = [];
  const notices = [];
  const seen = { form: false, login: false, chrome: false };
  const addLink = (text, href, area) => {
    const link = { id: String(links.length + 1), text, url: href, area };
    links.push(link);
    return link;
  };

  // Inline accumulator for the block being built.
  let buf = '';
  let spans = [];
  let pendingSpace = false;
  let ctx = { type: 'paragraph' };
  const put = (text) => {
    for (const ch of squeeze(text)) {
      if (ch === ' ') { pendingSpace = buf.length > 0; continue; }
      if (pendingSpace) { buf += ' '; pendingSpace = false; }
      buf += ch;
    }
  };
  const flush = () => {
    const text = buf;
    const s = spans;
    buf = ''; spans = []; pendingSpace = false;
    if (!text) return;
    const block = { type: ctx.type, text };
    if (ctx.type === 'heading') block.level = ctx.level;
    if (ctx.type === 'list_item') { block.marker = ctx.marker; block.depth = ctx.depth; }
    if (ctx.quote && ctx.type !== 'quote') block.quote = true;
    if (s.length) block.links = s;
    blocks.push(block);
  };
  const within = (next, fn) => {
    flush();
    const prev = ctx;
    ctx = { ...prev, ...next };
    fn();
    flush();
    ctx = prev;
  };

  function imageMarker(node) {
    const alt = squeeze(attr(node, 'alt') || attr(node, 'title') || '').trim();
    return alt ? `[image: ${alt}]` : '[image]';
  }

  function walk(node, state) {
    for (const c of kids(node)) {
      if (c.nodeName === '#text') { put(c.value); continue; }
      if (!c.tagName) continue;
      const tag = c.tagName;
      if (SKIP.has(tag)) continue;
      if (hidden(c)) continue;
      const role = (attr(c, 'role') || '').toLowerCase();
      if (state.skipChrome && (CHROME.has(tag) || CHROME_ROLES.has(role) || (tag === 'header' && node === body))) {
        seen.chrome = true;
        flush();
        continue;
      }
      if (tag === 'br') { if (ctx.type === 'code') buf += '\n'; else pendingSpace = buf.length > 0; continue; }
      if (tag === 'img' || tag === 'picture') {
        const img = tag === 'img' ? c : find(c, (n) => n.tagName === 'img')[0];
        if (img || tag === 'picture') put(` ${img ? imageMarker(img) : '[image]'} `);
        continue;
      }
      if (tag === 'input' || tag === 'textarea' || tag === 'button') {
        seen.form = true;
        if ((attr(c, 'type') || '').toLowerCase() === 'password') seen.login = true;
        continue;
      }
      if (tag === 'form') seen.form = true;
      if (tag === 'a') {
        const href = resolve(attr(c, 'href'), baseHref);
        const before = buf.length + (pendingSpace ? 1 : 0);
        const startPoints = points(buf) + (pendingSpace ? 1 : 0);
        walk(c, state);
        const text = buf.slice(before);
        if (href && text.trim()) {
          const link = addLink(text.trim(), href, state.area);
          const lead = text.length - text.trimStart().length;
          spans.push({ id: link.id, start: startPoints + points(text.slice(0, lead)), end: startPoints + points(text.trimEnd()) });
        } else if (href) {
          // A link around an image or nothing readable still has a destination.
          const img = find(c, (n) => n.tagName === 'img')[0];
          addLink(img ? imageMarker(img) : href, href, state.area);
        }
        continue;
      }
      const h = HEADING.exec(tag);
      if (h) { within({ type: 'heading', level: Number(h[1]) }, () => walk(c, state)); continue; }
      if (tag === 'p') { within({ type: ctx.quote ? 'quote' : (ctx.type === 'list_item' ? 'list_item' : 'paragraph') }, () => walk(c, state)); continue; }
      if (tag === 'blockquote') { within({ type: 'quote', quote: true }, () => walk(c, state)); continue; }
      if (tag === 'pre') {
        flush();
        const text = rawText(c).replace(/\r\n?/g, '\n').replace(/^\n/, '').replace(/\s+$/, '');
        if (text) blocks.push({ type: 'code', text });
        continue;
      }
      if (tag === 'ul' || tag === 'ol' || tag === 'menu') {
        flush();
        let n = parseInt(attr(c, 'start'), 10);
        if (!Number.isFinite(n)) n = 1;
        const depth = (ctx.depth || 0) + 1;
        for (const li of kids(c)) {
          if (li.nodeName === '#text') { if (li.value.trim()) within({ type: 'paragraph' }, () => put(li.value)); continue; }
          if (!li.tagName || SKIP.has(li.tagName) || hidden(li)) continue;
          if (li.tagName !== 'li') { walk({ childNodes: [li] }, state); continue; }
          const marker = tag === 'ol' ? `${n++}.` : '-';
          within({ type: 'list_item', marker, depth, quote: ctx.quote }, () => walk(li, state));
        }
        continue;
      }
      if (tag === 'table') {
        flush();
        const cap = find(c, (n) => n.tagName === 'caption')[0];
        if (cap) within({ type: 'paragraph' }, () => walk(cap, state));
        for (const tr of find(c, (n) => n.tagName === 'tr')) {
          if (find(tr, (n) => n.tagName === 'table').length) { within({ type: 'paragraph' }, () => walk(tr, state)); continue; } // layout table
          const cells = kids(tr).filter((n) => n.tagName === 'td' || n.tagName === 'th');
          const header = cells.length > 0 && cells.every((n) => n.tagName === 'th');
          flush();
          const prev = ctx;
          ctx = { ...prev, type: 'table_row' };
          cells.forEach((cell, i) => {
            if (i) { buf += ' | '; pendingSpace = false; }
            const mark = buf.length;
            walkInline(cell, state);
            if (buf.length === mark) buf += '-';
          });
          const text = buf; const s = spans;
          buf = ''; spans = []; pendingSpace = false;
          ctx = prev;
          if (cells.length) { const b = { type: 'table_row', text }; if (header) b.header = true; if (s.length) b.links = s; blocks.push(b); }
        }
        continue;
      }
      if (tag === 'hr') { flush(); continue; }
      if (tag === 'del' || tag === 's' || tag === 'strike') { put(' [struck out: '); walk(c, state); put('] '); continue; }
      if (tag === 'dt') { within({ type: 'heading', level: 6 }, () => walk(c, state)); continue; }
      if (BLOCK.has(tag)) {
        flush();
        walk(c, state);
        flush();
        continue;
      }
      walk(c, state); // inline element: its text continues the current block
    }
  }

  // Table cells: block structure inside a cell is flattened into the row.
  function walkInline(node, state) {
    for (const c of kids(node)) {
      if (c.nodeName === '#text') { put(c.value); continue; }
      if (!c.tagName || SKIP.has(c.tagName) || hidden(c)) continue;
      if (c.tagName === 'br' || BLOCK.has(c.tagName)) { pendingSpace = buf.length > 0 && !buf.endsWith(' | '); }
      if (c.tagName === 'img') { put(` ${imageMarker(c)} `); continue; }
      if (c.tagName === 'a') {
        const href = resolve(attr(c, 'href'), baseHref);
        const before = buf.length + (pendingSpace ? 1 : 0);
        const startPoints = points(buf) + (pendingSpace ? 1 : 0);
        walkInline(c, state);
        const text = buf.slice(before);
        if (href && text.trim()) {
          const link = addLink(text.trim(), href, state.area);
          const lead = text.length - text.trimStart().length;
          spans.push({ id: link.id, start: startPoints + points(text.slice(0, lead)), end: startPoints + points(text.trimEnd()) });
        }
        continue;
      }
      walkInline(c, state);
    }
  }

  walk(root, { area: 'content', skipChrome: root === body });
  flush();

  // Links outside the reading area (site navigation, header, footer) stay reachable as their own list.
  const inRoot = new Set();
  (function mark(n) { inRoot.add(n); for (const c of kids(n)) mark(c); })(root);
  for (const a of find(body, (n) => n.tagName === 'a')) {
    if (inRoot.has(a) && !insideChrome(a)) continue;
    const href = resolve(attr(a, 'href'), baseHref);
    if (!href) continue;
    const text = squeeze(rawText(a)).trim();
    const img = find(a, (n) => n.tagName === 'img')[0];
    addLink(text || (img ? imageMarker(img) : href), href, 'navigation');
  }
  function insideChrome(a) {
    if (root !== body) return false;
    for (let p = a.parentNode; p && p !== body; p = p.parentNode) {
      const role = (attr(p, 'role') || '').toLowerCase();
      if (CHROME.has(p.tagName) || CHROME_ROLES.has(role) || (p.tagName === 'header' && p.parentNode === body)) return true;
    }
    return false;
  }

  if (!title) {
    const h1 = blocks.find((b) => b.type === 'heading');
    title = h1 ? h1.text : base.host;
  }
  if (base.protocol === 'http:') notices.push('This page was loaded without encryption (http).');
  if (root !== body) notices.push('Showing the page\'s main content. Site navigation is listed under Links.');
  else if (seen.chrome) notices.push('Site navigation and footer text are not shown in the page text; their links are listed under Links.');
  if (seen.login) notices.push('This page asks for a password. Signing in is not supported here.');
  else if (seen.form) notices.push('This page has a form. Forms cannot be filled in here.');

  return { url: base.href, title, blocks, links, notices };
}

module.exports = { extractHTML };
