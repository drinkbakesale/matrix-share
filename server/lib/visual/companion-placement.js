'use strict';
// Helper-side relay for focus-window placement (used by scripts/matrix-companion).
//
// The helper is the ONLY party that names the companion surface to Matrix: it pins its own shell
// origin, mints the expiring surface marker, and attaches both (plus its per-process instance) to every
// request. The shell page can only ask for "a new selection" / "this selection" / "documents"; it can
// never submit a marker, an origin, a window id or a target URL. Revisions are assigned HERE, in
// strictly increasing order, so a reloaded shell cannot replay an older one.

const crypto = require('crypto');

const INC = /^si_[0-9a-f]{32}$/;
const REF = /^[rx]_[0-9a-f]{24}$/;
const err = (status, code, message) => ({ status, json: { error: { code, message } } });

function createPlacementRelay({ matrixJson, api, shellOrigin, now = Date.now }) {
  const instance = crypto.randomBytes(8).toString('hex');
  let surface = null;                 // { marker } of the current shell page
  let revision = now();
  const ident = () => ({ shellOrigin: shellOrigin(), marker: surface.marker, instance });
  const mine = b => surface && typeof b.marker === 'string' && b.marker === surface.marker;
  const replaced = () => err(409, 'surface_replaced', 'a newer companion window replaced this one; reload this window');

  // A shell page load asks for a marker (renew:false); the same page renews its lease (renew:true).
  async function surfaceRoute(b) {
    const was = surface && surface.marker;
    if (b.renew === true) {
      if (!mine(b)) return replaced();
      let r = await matrixJson('POST', `${api}/browser/surface`, { surface: ident(), renew: true });
      // The lease expired (a long sleep, a clock jump): that marker is dead. A live page gets a NEW one.
      if (r.status === 409 && r.json && r.json.error && r.json.error.code === 'surface_expired') {
        surface = { marker: crypto.randomBytes(16).toString('hex') };
        r = await matrixJson('POST', `${api}/browser/surface`, { surface: ident() });
      }
      return { status: 200, json: { marker: surface.marker, instance, registered: r.status === 200, rotated: surface.marker !== was, ...(r.status === 200 ? {} : { error: r.json && r.json.error }) } };
    }
    surface = { marker: crypto.randomBytes(16).toString('hex') };
    const r = await matrixJson('POST', `${api}/browser/surface`, { surface: ident() });
    return { status: 200, json: { marker: surface.marker, instance, registered: r.status === 200, ...(r.status === 200 ? {} : { error: r.json && r.json.error }) } };
  }

  async function release(b) {
    if (!mine(b)) return { status: 200, json: { ok: true, released: false } };
    const r = await matrixJson('POST', `${api}/browser/surface/release`, { surface: ident() });
    surface = null;
    return { status: 200, json: { ok: true, released: r.status === 200 } };
  }

  // Newest-wins starts here: the revision is taken synchronously and sent to Matrix BEFORE the (slow)
  // session catalog is resolved, which cancels every older queued or delivered command at once.
  async function accept(b) {
    if (!mine(b)) return replaced();
    revision = Math.max(revision + 1, now());
    const rev = revision;
    const r = await matrixJson('POST', `${api}/browser/placement/accept`, { surface: ident(), revision: rev });
    return { status: 200, json: { revision: rev, accepted: r.status === 200, ...(r.status === 200 ? {} : { error: r.json && r.json.error }) } };
  }

  async function select(b) {
    if (!mine(b)) return replaced();
    if (!INC.test(String(b.incarnation))) return err(422, 'invalid_binding', 'incarnation required');
    if (!Number.isSafeInteger(b.revision)) return err(422, 'invalid_revision', 'revision required');
    if (b.mode !== 'browser' && b.mode !== 'documents') return err(422, 'invalid_mode', 'mode must be browser or documents');
    if (b.referenceId !== undefined && b.referenceId !== null && !REF.test(String(b.referenceId))) return err(422, 'invalid_reference', 'bad reference id');
    if (b.revision < revision) return err(409, 'superseded', 'a newer selection was already accepted');
    return matrixJson('POST', `${api}/browser/placement`, { binding: { incarnation: b.incarnation }, surface: ident(), revision: b.revision, mode: b.mode, ...(b.referenceId ? { referenceId: b.referenceId } : {}) });
  }

  async function status() {
    return matrixJson('POST', `${api}/browser/placement/status`, { surface: { shellOrigin: shellOrigin() } });
  }

  // The helper is stopping: end the lease now instead of leaving it to expire.
  async function shutdown() { if (surface) await release({ marker: surface.marker }); }

  return { surface: surfaceRoute, release, accept, select, status, shutdown, instance: () => instance };
}

module.exports = { createPlacementRelay };
