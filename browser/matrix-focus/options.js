// Saves or clears the bridge pairing. The credential is kept in chrome.storage.local, which web pages cannot reach.
const $ = id => document.getElementById(id);
const say = t => { $('msg').textContent = t; };

$('save').addEventListener('click', async () => {
  let c;
  try { c = JSON.parse($('cfg').value); } catch { say('That is not valid JSON.'); return; }
  if (!c || typeof c.endpoint !== 'string' || typeof c.token !== 'string' || !/^[0-9a-f]{12}$/.test(String(c.browserId))) { say('That does not look like a pairing config.'); return; }
  const ok = MatrixFocusBridge.endpointOk(c);
  if (!ok.ok) { say(`Refused: ${ok.reason}.`); return; }
  const u = new URL(c.endpoint);
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (!loopback) {
    // Ask Chrome for access to exactly this Matrix origin; the user sees and confirms it.
    const granted = await chrome.permissions.request({ origins: [`${u.protocol}//${u.hostname}/*`] });
    if (!granted) { say('Permission to reach that Matrix address was not granted.'); return; }
  }
  await chrome.storage.local.set({ config: { endpoint: c.endpoint, token: c.token, browserId: c.browserId, allowLoopback: !!c.allowLoopback } });
  $('cfg').value = '';
  say('Paired. The token is stored in this extension only.');
});

$('unpair').addEventListener('click', async () => {
  await chrome.storage.local.remove('config');
  say('Unpaired on this browser. Also run matrix-browser unpair on the Matrix host to revoke the credential.');
});
