// test/field.money-json.test.js — the field toolkit's JSON/CSV money net (PR #101, src/field/money-scrub.js).
// The field toolkit is exempt from scrubPrices, so before this net ?format=json on a field page could hand out money
// the HTML hid (Map pin prices, the geocoder's per-lookup price, view cost). Roles under test (fixture names are fake):
//   Crew            = the default Crew role: jobs.view + time.edit + documents.view (no money.*)
//   Admin, no money = admin + jobs.view + jobs.edit, but no money.* (#83: admin alone never unlocks money)
//   Office (Simple) = every permission but admin, Simple mode, not the owner: job money yes, API cost no
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { runTool } = await import('../src/api/tools.js');
const team = await import('../src/field/team.js');
const { scrubFieldMoney } = await import('../src/field/money-scrub.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const get = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); return { status: r.statusCode, json: r.json(), body: r.body }; };
  const html = async (tool, extra = '') => (await b.get(`/field/${tool}?project=${projectId}${extra}`)).body;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, get, html, must };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS money' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'money.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions, { mode = 'simple' } = {}) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  try { await q('UPDATE users SET ui_mode=? WHERE id=?', [mode, r.insertId]); } catch { /* no ui_mode column: Simple is the default */ }
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, ...client(r.insertId, t.workspaceId, t.projectId) };
}
const CREW = team.DEFAULT_ROLES.find(r => r.name === 'Crew').permissions;
const ADMIN_NO_MONEY = ['admin', 'jobs.view', 'jobs.edit'];
const OFFICE = team.PERMISSIONS.filter(p => p !== 'admin');

// Money keys the net owns; any of them with a non-null value, or a "$<digit>" anywhere, is a leak.
const MONEY_KEY = /_cents$|^(?:cost|price|amount|view_cost|cost_per_lookup|cost_usd|estimate_usd|hourly_rate|margin_pct)$/;
function leaks(v, path = '', out = []) {
  if (!v || typeof v !== 'object') return out;
  for (const [k, x] of Object.entries(v)) {
    const p = `${path}.${k}`;
    if (MONEY_KEY.test(k) && x !== null && x !== undefined) out.push(`${p}=${JSON.stringify(x)}`);
    else leaks(x, p, out);
  }
  return out;
}
const assertNoMoney = (vm, label) => {
  assert.deepEqual(leaks(vm), [], `${label}: money fields`);
  assert.doesNotMatch(JSON.stringify(vm), /\$\s?\d/, `${label}: dollar text`);
};

// One priced job on the map (lat/lng set, so no geocoding call is made) with a bid, a cost and an A/R line.
async function fixture(t) {
  const job = await t.must('board', { action: 'create', customer_name: 'Zinnia Zelda', price: '1,500', address: '1 Fake St, Richmond KY 40475' });
  await t.must('job', { action: 'add-bid', job_id: job.id, label: 'Option A', amount: '1,400' });
  await t.must('job', { action: 'add-cost', job_id: job.id, materials: '300' });
  await t.must('job', { action: 'add-ar', job_id: job.id, amount: '1,500', paid: '500' });
  await q('UPDATE field_jobs SET lat=?, lng=?, geocoded_at=NOW() WHERE id=?', [37.75, -84.29, job.id]);
  return job;
}
// Google is the geocoder whenever a key is set: the Map then carries cost_per_lookup / view_cost.
async function withGoogle(fn) {
  const saved = { key: process.env.GOOGLE_MAPS_API_KEY, on: process.env.GEOCODE_ENABLED };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no network in tests'); };
  process.env.GOOGLE_MAPS_API_KEY = 'test-key'; delete process.env.GEOCODE_ENABLED;
  try { return await fn(); } finally {
    globalThis.fetch = realFetch;
    if (saved.key === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = saved.key;
    if (saved.on === undefined) delete process.env.GEOCODE_ENABLED; else process.env.GEOCODE_ENABLED = saved.on;
  }
}

test('Crew and admin-without-money: ?format=json on field/map, field/profit, field/job and field/board carries no money', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const adm = await member(t, 'admin-nomoney@example.com', ADMIN_NO_MONEY, { mode: 'advanced' });
  const job = await fixture(t);
  await t.must('job', { action: 'assign', job_id: job.id, user_id: crew.userId, role_label: 'crew' }); // BUG-002: the default Crew role sees assigned jobs only
  await withGoogle(async () => {
    // The owner still sees everything (the net only takes away).
    const own = await t.get('map');
    assert.equal(own.status, 200);
    assert.equal(own.json.extra.pins[0].price_cents, 150000);
    assert.equal(own.json.extra.cost_per_lookup, 0.005);
    for (const [who, c] of [['crew', crew], ['admin without money', adm]]) {
      for (const [tool, extra] of [['map', ''], ['profit', ''], ['job', `&job=${job.id}`], ['board', '']]) {
        const r = await c.get(tool, extra);
        assert.ok([200, 403].includes(r.status), `${who} ${tool}: ${r.status}`);
        assertNoMoney(r.json, `${who} ${tool}`);
      }
      const map = (await c.get('map')).json;
      assert.equal(map.extra.pins.length, 1, `${who}: the pin itself still shows`);
      assert.equal(map.extra.pins[0].price_cents, null);
      assert.equal(map.extra.cost_per_lookup, null);
      assert.equal(map.source.cost, null);
      // The Map HTML embeds the pins and the geocoder line: no price there either.
      const h = await c.html('map');
      assert.doesNotMatch(h, /"price_cents":\d/, `${who}: no pin price in the map page`);
      assert.doesNotMatch(h, /\$0\.005/, `${who}: no per-lookup price in the map page`);
      // REST/MCP (runTool) and CSV go through the same net.
      const ws = await one('SELECT * FROM workspaces WHERE id=?', [t.workspaceId]);
      const auth = { user: await one('SELECT * FROM users WHERE id=?', [c === crew ? crew.userId : adm.userId]), workspace: ws };
      for (const slug of ['map', 'job', 'board', 'profit']) {
        const r = await runTool({ auth, toolkit: 'field', slug, args: { project: t.projectId, job: job.id } });
        assertNoMoney({ ...r.body, source: { cost: r.body.source?.cost_usd ?? null } }, `${who} API ${slug}`);
      }
    }
  });
});

test('Simple mode, not the owner, with money.view: job money stays, our API cost fields go', async () => {
  const t = await tenant();
  const office = await member(t, 'office@example.com', OFFICE, { mode: 'simple' });
  await fixture(t);
  await withGoogle(async () => {
    const map = (await office.get('map')).json;
    assert.equal(map.extra.pins[0].price_cents, 150000, 'money.view: the job price stays');
    assert.equal(map.extra.cost_per_lookup, null, 'Simple mode: no per-lookup API price');
    assert.equal(map.extra.view_cost, null);
    assert.equal(map.source.cost, null);
  });
});

test('scrubFieldMoney (pure): nested *_cents, totals, usd columns, $ KPIs and messages', () => {
  const vm = {
    state: 'ok', message: 'Saved for $1,500.', source: { name: 'x', cost: 0.01 },
    kpis: [{ label: 'Jobs', value: 2 }, { label: 'Open value', value: '$9.00' }, { label: 'Other', value: '$5' }],
    tables: [{ columns: [{ key: 'name' }, { key: 'amount_cents' }, { key: 'paid', label: 'Paid ($)' }, { key: 'x', kind: 'usd' }], rows: [{ name: 'a', amount_cents: 5, paid: 1, x: 2 }] }],
    extra: { totals: { jobs: 2, price_cents: 100, nested: [{ cost_cents: 3, price: '$3' }] }, notices: [{ text: 'Due $40' }] },
  };
  const out = scrubFieldMoney(structuredClone(vm), { moneyView: false, prices: true });
  assertNoMoney(out, 'pure');
  assert.equal(out.extra.totals.jobs, 2, 'counts stay');
  assert.deepEqual(out.kpis.map(k => k.label), ['Jobs']);
  assert.deepEqual(out.tables[0].columns.map(c => c.key), ['name']);
  assert.equal(out.extra.money_hidden, true);
  const keep = scrubFieldMoney(structuredClone(vm), { moneyView: true, prices: true });
  assert.deepEqual(keep, vm, 'money.view + prices: untouched');
  const simple = scrubFieldMoney(structuredClone({ ...vm, extra: { ...vm.extra, cost_per_lookup: 0.005, view_cost: 0.01 } }), { moneyView: true, prices: false });
  assert.equal(simple.extra.totals.price_cents, 100, 'job money stays');
  assert.equal(simple.extra.cost_per_lookup, null); assert.equal(simple.extra.view_cost, null); assert.equal(simple.source.cost, null);
});
