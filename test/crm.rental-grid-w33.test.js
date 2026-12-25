// test/crm.rental-grid-w33.test.js: GHL parity W3.3 D-A2-097, the rental grid (read only, CRM_RENTAL_GRID). Needs MariaDB (CI). Fixture data only (example.com).
// Flag off: no tab, no grid markup, the setup tab falls back to Services. Flag on: a night is booked, blocked or free; guest names never appear; another
// workspace and another project of the same workspace see none of it. The drag-to-book part is not built (see the PR and MASTER-LIST).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const rentals = await import('../src/crm/rentals.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.rentalGrid = false; config.crm.rentalUnits = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.rentalGrid = false; config.crm.rentalUnits = false; await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const page = async (tool, extra = '') => { const r = await b.get(`/crm/${tool}?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.body; };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, page, act, must, scope: { workspaceId, projectId, userId } };
}
const contactOf = (t, name) => t.must('contacts', { action: 'create', name, email: `${name.split(' ')[0].toLowerCase()}${Math.random().toString(36).slice(2, 6)}@example.com` });
const today = () => new Date().toISOString().slice(0, 10);
const day = (n) => addDays(today(), n);

test('grid off: no grid tab, no grid markup, the grid tab name falls back to Services', async () => {
  const a = await tenant('w33g-off@example.com');
  await a.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '100' });
  const json = await a.read('calendar-setup', '&tab=rentals');
  assert.equal(json.extra.tabs.some(([k]) => k === 'rental-grid'), false);
  const html = await a.page('calendar-setup', '&tab=rental-grid');
  assert.equal(html.includes('rg-table'), false);
  assert.equal(html.includes('Rental grid'), false);
  assert.equal((await a.read('calendar-setup', '&tab=rental-grid')).extra.tab, 'services');
});

test('grid on: a night is booked, blocked or free; units show as taken of total; guest names never appear', async () => {
  const a = await tenant('w33g-on@example.com');
  config.crm.rentalGrid = true;
  config.crm.rentalUnits = true;
  const cabin = await a.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '100', units: '2' });
  const shed = await a.must('calendar-setup', { action: 'save-listing', name: 'Storage shed', nightly: '20' });
  const guest = await contactOf(a, 'Gil Guest');
  await a.must('calendar-setup', { action: 'book-stay', listing_id: cabin.id, contact_id: guest.id, start: day(2), end: day(4), request_key: randomUUID() });
  await a.must('calendar-setup', { action: 'book-stay', listing_id: cabin.id, contact_id: guest.id, start: day(3), end: day(5), request_key: randomUUID() });
  await a.must('calendar-setup', { action: 'add-rental-block', listing_id: shed.id, start_date: day(6), end_date: day(6), reason: 'Repair' });
  const grid = (await a.read('calendar-setup', `&tab=rental-grid&from=${day(0)}&days=7`)).extra.grid;
  assert.equal(grid.days, 7);
  const cab = grid.rows.find((r) => r.name === 'Cabin');
  const at = (r, n) => r.cells[n];
  assert.equal(at(cab, 0).taken, 0, 'night 0 is free');
  assert.equal(at(cab, 2).taken, 1, 'night 2 has one stay');
  assert.equal(at(cab, 3).taken, 2, 'night 3 has both units taken');
  assert.equal(at(cab, 4).taken, 1, 'checkout night is free of the first stay');
  assert.equal(cab.units, 2);
  const sh = grid.rows.find((r) => r.name === 'Storage shed');
  assert.equal(at(sh, 6).blocked, true, 'a blocked night is closed');
  const body = await a.page('calendar-setup', `&tab=rental-grid&from=${day(0)}&days=7`);
  assert.match(body, /rg-table/);
  assert.equal(body.includes('Gil Guest'), false, 'no guest name on the grid');
  assert.equal(JSON.stringify(grid).includes('Gil Guest'), false, 'no guest name in the grid data');
});

test('grid on: another workspace and another project of the same workspace see none of the listing', async () => {
  const a = await tenant('w33g-iso@example.com');
  config.crm.rentalGrid = true;
  await a.must('calendar-setup', { action: 'save-listing', name: 'Private cabin', nightly: '100' });
  const other = await tenant('w33g-iso-b@example.com');
  const g = await other.read('calendar-setup', '&tab=rental-grid');
  assert.equal(g.extra.grid.rows.length, 0, 'another workspace has no rows');
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second-grid.example']);
  const sameWs = member({ workspaceId: a.workspaceId, userId: a.userId, projectId: p2.insertId });
  assert.equal((await sameWs.read('calendar-setup', '&tab=rental-grid')).extra.grid.rows.length, 0, 'another project of the same workspace has no rows');
  assert.equal((await rentals.rentalGrid(a.scope)).rows.length, 1, 'the owning project still sees it');
});

test('grid on: a viewer can read the grid; a bad date is refused', async () => {
  const a = await tenant('w33g-view@example.com');
  config.crm.rentalGrid = true;
  await a.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '100' });
  const v = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [a.workspaceId, 'w33g-viewer@example.com', hashPassword('longenough123'), 'viewer']);
  const viewer = member({ workspaceId: a.workspaceId, userId: v.insertId, projectId: a.projectId });
  const r = await viewer.b.get(`/crm/calendar-setup?format=json&project=${a.projectId}&tab=rental-grid`);
  assert.equal(r.statusCode, 200);
  const bad = await a.b.get(`/crm/calendar-setup?format=json&project=${a.projectId}&tab=rental-grid&from=not-a-date`);
  assert.match(bad.body, /From must be a valid date/, 'the bad date is named in the reply');
  assert.equal(bad.json().extra, undefined, 'and no page is built from it');
});
