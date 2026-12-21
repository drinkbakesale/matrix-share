'use strict';
// /api/setup/*: the onboarding checklist and the real test alert. Remote (paired) devices get the plan
// without the Mac's command lines; only this Mac sees the copyable commands.

const crypto = require('crypto');
const { collect, redactForRemote, readSetupState, writeSetupState } = require('./setup-checks');
const { isThisMac } = require('./device-auth');

function mount(app, { notify, home, port }) {
  const getAlert = () => readSetupState(home).testAlert || { state: 'not_sent', id: null, sentAt: null, result: null };
  const setAlert = t => writeSetupState(home, { testAlert: t });

  app.get('/setup', (req, res) => res.redirect('/setup.html'));

  app.get('/api/setup/status', async (req, res) => {
    try {
      const status = await collect({ home, port, subscriptionCount: notify.subscriptionCount(), serverUp: true });
      res.json({ ...(isThisMac(req) ? status : redactForRemote(status)), local: isThisMac(req), testAlert: (({ state, sentAt, result }) => ({ state, sentAt, result }))(getAlert()) });
    } catch (err) {
      res.status(500).json({ error: `Could not run the checks: ${err.message}` });
    }
  });

  app.post('/api/setup/test-alert', async (req, res) => {
    if (!notify.hasVapid()) return res.status(503).json({ ok: false, message: 'Alert keys are missing on the Mac. Run the installer again.' });
    if (notify.subscriptionCount() === 0) return res.status(409).json({ ok: false, message: 'No phone is subscribed yet. On the phone, open Setup and tap Enable notifications first.' });
    const id = crypto.randomBytes(4).toString('hex');
    const result = await notify.sendTestPush(id);
    setAlert({ state: result.ok ? 'sent' : 'failed', id, sentAt: new Date().toISOString(), result: { sent: result.sent, failed: result.failed } });
    if (!result.ok) return res.status(502).json({ ok: false, message: 'The push service refused the test. Turn notifications off and on again on the phone, then retry.', result });
    res.json({ ok: true, message: 'Sent. Lock your phone and look for "Matrix setup test".', result });
  });

  app.post('/api/setup/test-alert/confirm', (req, res) => {
    if (getAlert().state !== 'sent') return res.status(409).json({ ok: false, message: 'Send a test alert first.' });
    setAlert({ ...getAlert(), state: 'confirmed', confirmedAt: new Date().toISOString() });
    res.json({ ok: true });
  });
}

module.exports = { mount };
