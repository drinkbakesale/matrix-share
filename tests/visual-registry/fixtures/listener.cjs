'use strict';
// Test fixture: a loopback HTTP listener that reports "<port> <pid>" through a file.
// argv: <portFile> [fixedPort] [hosts]. `hosts` is a comma list of loopback addresses
// (default 127.0.0.1); every host listens on the same port. SIGUSR2 closes the FIRST host's socket
// while the others keep listening (same process, same birth). HITS_FILE (env) records requests.
const http = require('http');
const fs = require('fs');
const [portFile, fixedPort, hostList] = process.argv.slice(2);
const hosts = (hostList || '127.0.0.1').split(',').filter(Boolean);
// Survives its pane closing (SIGHUP), so tests can observe an orphaned listener.
process.on('SIGHUP', () => {});
const handler = (req, res) => {
  if (process.env.HITS_FILE) fs.appendFileSync(process.env.HITS_FILE, 'x');
  res.end('ok');
};
const servers = [];
function listenNext(i, port) {
  if (i === hosts.length) {
    fs.writeFileSync(`${portFile}.tmp`, `${port} ${process.pid}`);
    fs.renameSync(`${portFile}.tmp`, portFile);
    return;
  }
  const server = http.createServer(handler);
  servers.push(server);
  server.listen({ port, host: hosts[i], ipv6Only: hosts[i].includes(':') }, () => listenNext(i + 1, server.address().port));
}
process.on('SIGUSR2', () => { if (servers[0]) servers[0].close(); });
listenNext(0, Number(fixedPort) || 0);
