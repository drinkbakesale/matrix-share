'use strict';
// Test fixture: a SECOND OS process opening the same $MATRIX_HOME visual store while another
// Matrix process owns it. Composes the production modules like server.js, listens on loopback
// and prints {"port", "status"} once ready, then serves until killed.
// argv: <matrixHome> <tmuxSocket>
const http = require('http');
const path = require('path');
const express = require('express');
const lib = path.join(__dirname, '..', '..', '..', 'server', 'lib', 'visual');
const { createVisual, PREFIX } = require(path.join(lib, 'registry-mount.js'));
const { createSystem } = require(path.join(lib, 'probes.js'));
const { createIngressGuard } = require(path.join(lib, 'ingress-guard.js'));

const [home, sock] = process.argv.slice(2);
const guard = createIngressGuard({ detectTailscale: false, log: () => {} });
const app = express();
app.use(guard.middleware);
const server = http.createServer(app);
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const visual = createVisual({ home, port, originAllowed: guard.originAllowed, system: createSystem({ tmuxArgs: ['-S', sock] }),
    roots: () => [], log: () => {}, startCollector: true });
  app.use(PREFIX, visual.router);
  await visual.ready;
  process.stdout.write(`${JSON.stringify({ port, pid: process.pid, status: visual.status() })}\n`);
});
