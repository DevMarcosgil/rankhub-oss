// W2(b) rehearsal driver contract (pure, no DB, no network):
// scripts/ops/rehearse-test-mode.sh must check the REAL rendered /signup title
// ("Start hosted — $37/month", src/app.js:794), NOT the stale prep-pack string
// ("Start Hosted ($37/month)", trap T3), and must print the actual observed
// <title> whenever Check 1 fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DRIVER = path.join(ROOT, 'scripts', 'ops', 'rehearse-test-mode.sh');

function startStub({ health = { ok: true, db: true }, signupStatus = 200, signupHtml, webhookStatus = 400, webhookBody = '{"error":"event_not_applied"}' }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(health));
        return;
      }
      if (req.url === '/signup') {
        res.writeHead(signupStatus, { 'content-type': 'text/html; charset=utf-8' });
        res.end(signupHtml);
        return;
      }
      if (req.url === '/api/stripe/webhook' && req.method === 'POST') {
        res.writeHead(webhookStatus, { 'content-type': 'application/json' });
        res.end(webhookBody);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

async function runDriver(url) {
  try {
    const { stdout, stderr } = await execFileAsync('bash', [DRIVER, url], { timeout: 15000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('driver exists, is executable, and checks the real em-dash title (not stale T3 string)', () => {
  assert.ok(fs.existsSync(DRIVER), 'scripts/ops/rehearse-test-mode.sh must exist');
  const src = fs.readFileSync(DRIVER, 'utf8');
  assert.ok(src.includes('Start hosted — $37/month'), 'must check for rendered "Start hosted — $37/month"');
  assert.ok(!src.includes('Start Hosted ($37/month)'), 'must not check for stale "Start Hosted ($37/month)"');
});

test('driver passes all checks against an armed non-prod paid-signup instance', async () => {
  const stub = await startStub({
    signupHtml: '<!doctype html><html><head><title>Start hosted — $37/month · HarnessBiz</title></head><body><h1>Start hosted HarnessBiz — $37/month</h1></body></html>',
    webhookStatus: 400,
  });
  try {
    const res = await runDriver(stub.url);
    assert.equal(res.code, 0, `expected exit 0, got ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /PASS Check 0/i);
    assert.match(res.stdout, /PASS Check 1/i);
    assert.match(res.stdout, /PASS Check 2/i);
  } finally {
    await stub.close();
  }
});

test('driver fails Check 1 and prints actual page title when signup is disarmed', async () => {
  const stub = await startStub({
    signupHtml: '<!doctype html><html><head><title>Apply for hosted — $37/mo · HarnessBiz</title></head><body><h1>Apply for hosted HarnessBiz — $37/mo</h1></body></html>',
    webhookStatus: 400,
  });
  try {
    const res = await runDriver(stub.url);
    assert.notEqual(res.code, 0, 'disarmed signup must fail');
    const out = res.stdout + '\n' + res.stderr;
    assert.match(out, /FAIL Check 1/i);
    assert.ok(out.includes('Apply for hosted — $37/mo · HarnessBiz'), `actual title missing from output:\n${out}`);
  } finally {
    await stub.close();
  }
});

test('driver fails Check 1 on stale $300 or $500 price strings', async () => {
  const stub = await startStub({
    signupHtml: '<!doctype html><html><head><title>Start hosted — $37/month · HarnessBiz</title></head><body><p>Old $500 price</p></body></html>',
    webhookStatus: 400,
  });
  try {
    const res = await runDriver(stub.url);
    assert.notEqual(res.code, 0, 'stale $500 string must fail Check 1');
    assert.match(res.stdout + '\n' + res.stderr, /FAIL Check 1.*(\$300|\$500)/i);
  } finally {
    await stub.close();
  }
});

test('driver fails Check 2 distinctly on 503 (disabled/null settings vs 400 bad signature)', async () => {
  const stub = await startStub({
    signupHtml: '<!doctype html><html><head><title>Start hosted — $37/month · HarnessBiz</title></head><body></body></html>',
    webhookStatus: 503,
    webhookBody: '{"error":"disabled"}',
  });
  try {
    const res = await runDriver(stub.url);
    assert.notEqual(res.code, 0, '503 webhook must fail Check 2');
    assert.match(res.stdout + '\n' + res.stderr, /FAIL Check 2.*503/i);
  } finally {
    await stub.close();
  }
});
