// The fake Chrome executable exposes a real loopback HTTP / WebSocket peer. Each mode
// stops responding at a different protocol stage so these tests also exercise teardown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchPhone } from '../scripts/lib/cdp-phone.mjs';

const fakeChrome = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const arg = (key) => process.argv.find((v) => v.startsWith(key + '=')).slice(key.length + 1);
const mode = arg('--test-mode');
const port = Number(arg('--remote-debugging-port'));
const profile = arg('--user-data-dir');
process.on('SIGTERM', () => {}); // Requires escalation after the grace period on POSIX.
const server = http.createServer((req, res) => {
  if (mode === 'discovery') return;
  res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/page' }]));
});
server.on('upgrade', (req, socket) => {
  if (mode === 'handshake') return;
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  if (mode === 'disconnect') socket.once('data', () => socket.destroy());
});
server.listen(port, '127.0.0.1', () => {
  fs.writeFileSync(arg('--test-record'), JSON.stringify({ pid: process.pid, profile }));
});
`;

for (const [mode, error] of [
  ['discovery', /debugger discovery timed out/i],
  ['handshake', /WebSocket open timed out/i],
  ['command', /CDP Page.enable timed out/i],
  ['disconnect', /WebSocket (closed|error)/i],
]) {
  test('launchPhone cleans up after ' + mode + ' failure', {
    skip: process.platform === 'win32' && 'fake executable uses a POSIX shebang',
    timeout: 10000,
  }, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-cdp-test-'));
    const chrome = path.join(dir, 'chrome');
    const record = path.join(dir, 'child.json');
    await fs.writeFile(chrome, fakeChrome, { mode: 0o700 });
    t.after(async () => {
      try {
        const child = await fs.readFile(record, 'utf8').catch((err) => { if (err.code !== 'ENOENT') throw err; });
        if (!child) return;
        const { pid, profile } = JSON.parse(child);
        try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
        await fs.rm(profile, { recursive: true, force: true });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
    await assert.rejects(launchPhone({
      chrome,
      args: ['--test-mode=' + mode, '--test-record=' + record],
      timeoutMs: 1100,
    }), error);
    const { profile, pid } = JSON.parse(await fs.readFile(record, 'utf8'));
    await assert.rejects(fs.stat(profile), { code: 'ENOENT' });
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}

test('missing Chrome keeps the optional browser contract', async () => {
  assert.equal(await launchPhone({ chrome: '' }), null);
});
