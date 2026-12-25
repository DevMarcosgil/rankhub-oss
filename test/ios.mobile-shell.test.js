// test/ios.mobile-shell.test.js — the bundled shell: generated from repo files only, no outside origin, offline it shows
// the last server-rendered snapshot byte-for-byte with "Last updated", fits 390 px with 24 px controls; online it goes
// straight to the web app. A test shim stands in for Capacitor.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const { buildShell } = await import('../scripts/mobile-shell.mjs');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { TARGETS } = await import('./mobile.r10-targets.js');
const root = path.resolve(import.meta.dirname, '..');
const haveChrome = !!DEFAULT_CHROME && fs.existsSync(DEFAULT_CHROME);
const SNAP = '<main class="field-board"><h1>Today</h1><article class="card"><h2>26-90-A</h2><p>90 Fake St</p><style>body{display:none}</style><form><input name="csrf" value="secret"></form><a href="data:text/plain,go">job</a><img src="x" onerror="window.__pwned=1"><script>window.__pwned=2</script></article></main>';
const servers = [];
after(() => { for (const s of servers) s.close(); });

function serve(dir) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const p = path.join(dir, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
      if (!p.startsWith(dir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end('no'); }
      res.writeHead(200, { 'content-type': p.endsWith('.js') ? 'text/javascript' : p.endsWith('.css') ? 'text/css' : p.endsWith('.svg') ? 'image/svg+xml' : 'text/html' });
      res.end(fs.readFileSync(p));
    }).listen(0, '127.0.0.1', () => resolve(s));
    servers.push(s);
  });
}

test('generated files only; no outside origin in the bundle; user-agent suffix follows the package version', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-shell-'));
  const r = await buildShell({ outDir: out });
  for (const f of ['index.html', 'boot.js', 'shell.css', 'native-core.js', 'photo-queue.js', 'app.css', 'skin-field.css', 'favicon.svg']) assert.ok(r.files.includes(f), f);
  for (const f of r.files) {
    const s = fs.readFileSync(path.join(out, f), 'utf8');
    const outside = (s.match(/https?:\/\/[a-z0-9.-]+/gi) || []).filter((u) => !/^https:\/\/verticalagent\.app$/i.test(u) && !/www\.w3\.org/.test(u));
    assert.deepEqual(outside, [], `${f} references ${outside}`);
    assert.ok(!/__(ORIGIN|START|VERSION)__/.test(s), `${f} still has a placeholder`);
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'mobile/capacitor.config.json'), 'utf8'));
  assert.equal(cfg.ios.appendUserAgent, `RankHubApp/${JSON.parse(fs.readFileSync(path.join(root, 'mobile/package.json'), 'utf8')).version}`);
});

test('offline: the snapshot verbatim (minus scripts/handlers), last-updated line, 390 px, 24 px controls', { skip: !haveChrome && 'no Chrome' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-shell-off-'));
  await buildShell({ outDir: out, origin: 'http://127.0.0.1:9', testShim: { connected: false, hasToken: true, files: { 'snap-field-jobs.html': JSON.stringify({ path: '/field/jobs', scope: 'different-scope', html: '<main>Other account</main>', savedAt: Date.UTC(2027, 0, 1) }), 'snap-field-board.html': JSON.stringify({ path: '/field/board', scope: 'fixture-scope', html: SNAP, savedAt: Date.UTC(2026, 9, 6, 12, 12) }) } } });
  const s = await serve(out);
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    const m = await phone.open(`http://127.0.0.1:${s.address().port}/index.html`, 800);
    const info = await phone.evaluate(`(() => ({ text: document.body.innerText, snap: document.querySelector('[data-snapshot]')?.innerHTML || '', pwned: window.__pwned || 0 }))()`);
    assert.match(info.text, /No signal/);
    assert.match(info.text, /Last updated 8:12 AM/);
    assert.match(info.text, /26-90-A/);
    assert.equal(info.pwned, 0);
    assert.doesNotMatch(info.snap, /<style|src=|href=|secret/i);
    assert.ok(info.snap.includes('<h2>26-90-A</h2><p>90 Fake St</p>'));
    assert.equal(m.overflow, false);
    const tg = await phone.evaluate(TARGETS(24));
    assert.deepEqual(tg.small, []);
    assert.ok(tg.heading);
  } finally { await phone.close(); }
});

test('online: straight to the web app start page', { skip: !haveChrome && 'no Chrome' }, async () => {
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-target-'));
  fs.mkdirSync(path.join(targetDir, 'field'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'field', 'board'), '<!doctype html><title>web app</title><h1>Field</h1>');
  const target = await serve(targetDir);
  const origin = `http://127.0.0.1:${target.address().port}`;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-shell-on-'));
  await buildShell({ outDir: out, origin, startPath: '/field/board', testShim: { connected: true, files: {} } });
  const s = await serve(out);
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.open(`http://127.0.0.1:${s.address().port}/index.html`, 800);
    assert.equal(await phone.evaluate('location.href'), `${origin}/field/board`);
  } finally { await phone.close(); }
});

for (const [scenario, shim] of [
  ['no device credential', { hasToken: false }],
  ['cancelled Face ID', { hasToken: true, locked: true }],
]) {
  test('offline keeps cached jobs and camera private with ' + scenario, { skip: !haveChrome && 'no Chrome' }, async (t) => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-offline-lock-'));
    t.after(() => fs.rmSync(out, { recursive: true, force: true }));
    const files = { 'snap-field-board.html': JSON.stringify({ path: '/field/board', scope: 'fixture-scope', html: SNAP, savedAt: Date.now() }) };
    await buildShell({ outDir: out, origin: 'http://127.0.0.1:9', testShim: { ...shim, connected: false, files } });
    const s = await serve(out);
    const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
    try {
      await phone.open('http://127.0.0.1:' + s.address().port + '/index.html', 600);
      const info = await phone.evaluate('({ text: document.body.innerText, snap: document.querySelector("[data-snapshot]").innerHTML })');
      assert.equal(info.snap, '');
      assert.doesNotMatch(info.text, /Take photo|26-90-A/);
      assert.match(info.text, shim.locked ? /Unlock/ : /Sign in/);
    } finally { await phone.close(); }
  });
}
