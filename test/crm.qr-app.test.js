import { grantTestApps } from './helpers.js';
// test/crm.qr-app.test.js — W5.5 D-A4-086: an app store QR through MCP (crm_qr_app_save). A scan of the counted code sends
// iPhone and iPad to the App Store address, Android to Google Play and every other device to the fallback. Refusals and
// tenant isolation are checked. Needs MariaDB. Names and addresses are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/125.0 Mobile Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0 Safari/537.36';
const IOS = 'https://apps.apple.com/us/app/crr-roofing/id1234567890';
const PLAY = 'https://play.google.com/store/apps/details?id=com.example.crr';
const SITE = 'https://acmeroofing.example/app';

let seq = 0;
async function account() {
  seq += 1;
  const email = `qr-app${seq}@example.com`;
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: `Qa ${seq}`, workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['crm']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const H = { authorization: `Bearer ${key}` };
  const mcp = async (name, args = {}) => {
    const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    const r = res.json().result;
    return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
  };
  return { project: project.id, workspace: user.workspace_id, mcp };
}
const linkFor = (projectId) => one('SELECT * FROM crm_trigger_links WHERE project_id=? ORDER BY id DESC LIMIT 1', [projectId]);
const scan = (code, userAgent) => app.inject({ method: 'GET', url: `/l/${code}`, headers: { 'user-agent': userAgent } });

test('an app code is saved only after confirm, and needs at least one store address', async () => {
  const a = await account();
  const refused = await a.mcp('crm_qr_app_save', { project: a.project, name: 'Our app', ios_url: IOS, android_url: PLAY });
  assert.equal(refused.body.error, 'confirm_required');
  assert.equal(await linkFor(a.project), null, 'nothing saved without confirm');

  const none = await a.mcp('crm_qr_app_save', { project: a.project, name: 'Our app', target_url: SITE, confirm: true });
  assert.equal(none.isError, true, 'a code with no store address is refused');
  assert.equal(await linkFor(a.project), null);
});

test('a scan goes to the App Store, Google Play or the fallback by the phone that scans it, and is counted', async () => {
  const a = await account();
  const made = await a.mcp('crm_qr_app_save', { project: a.project, name: 'Our app', ios_url: IOS, android_url: PLAY, target_url: SITE, confirm: true });
  assert.equal(made.isError, false, JSON.stringify(made.body).slice(0, 300));
  const link = await linkFor(a.project);
  assert.equal(link.ios_url, IOS);
  assert.equal(link.android_url, PLAY);
  assert.equal(link.target_url, SITE);

  const ios = await scan(link.code, IPHONE);
  assert.equal(ios.statusCode, 302);
  assert.equal(ios.headers.location, IOS);
  assert.equal((await scan(link.code, ANDROID)).headers.location, PLAY);
  assert.equal((await scan(link.code, WINDOWS)).headers.location, SITE);
  assert.equal((await linkFor(a.project)).clicks, 3, 'each scan is counted');
});

test('an app code with only an Android address sends iPhones to the fallback page', async () => {
  const a = await account();
  await a.mcp('crm_qr_app_save', { project: a.project, name: 'Droid only', android_url: PLAY, target_url: SITE, confirm: true });
  const link = await linkFor(a.project);
  assert.equal((await scan(link.code, IPHONE)).headers.location, SITE);
  assert.equal((await scan(link.code, ANDROID)).headers.location, PLAY);
});

test('an app code made in one workspace stays in that workspace', async () => {
  const a = await account();
  const b = await account();
  await a.mcp('crm_qr_app_save', { project: a.project, name: 'A app', ios_url: IOS, confirm: true });
  const made = await b.mcp('crm_qr_app_save', { project: b.project, name: 'B app', android_url: PLAY, confirm: true });
  assert.equal(made.isError, false);
  const rows = await q('SELECT workspace_id, project_id, ios_url FROM crm_trigger_links ORDER BY id');
  assert.deepEqual(rows.map((r) => r.workspace_id), [a.workspace, b.workspace]);
  assert.deepEqual(rows.map((r) => r.project_id), [a.project, b.project]);
  assert.equal(rows[1].ios_url, null, 'workspace B did not get workspace A store address');
});
