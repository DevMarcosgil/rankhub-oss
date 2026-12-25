// Roofr L5 review fix (2026-11-27): the board card prints each text once, in job and customer title modes.
// Renders GET /field/board. Needs the test database (same harness as test/field.jobs-board.route.test.js). Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

delete process.env.GEOCODE_ENABLED;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const si = await import('../src/field/settings-i.js');
const { clearProfileCache } = await import('../src/field/workspace-profile.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); clearProfileCache(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const board = async () => { const r = await b.get(`/field/board?project=${p.insertId}`); assert.equal(r.statusCode, 200, r.body); return r.body; };
  return { scope, board };
}
async function job(scope, { customer, address, name = null, noCustomer = false }) {
  const j = await field.createJobTx(scope, { customer_name: customer, address });
  await q('UPDATE field_jobs SET job_name=? WHERE id=?', [name, j.id]);
  if (noCustomer) await q('UPDATE field_jobs SET contact_id=NULL WHERE id=?', [j.id]);
  return j;
}
const cardOf = (html, id) => html.match(new RegExp(`<article class="panel field-card"[^>]*data-job="${id}"[\\s\\S]*?</article>`))[0];
// Visible text only: tags and their attributes (title="", value="") are not printed on the card.
const timesShown = (card, text) => card.replace(/<[^>]*>/g, ' ').split(text).length - 1;

test('job mode: a job name and its address each print once; an address-only job prints its address once', async () => {
  const t = await tenant('card-job@example.com');
  const named = await job(t.scope, { customer: 'Pat Doe', address: '1 Main St', name: 'Doe roof' });
  const plain = await job(t.scope, { customer: 'Sam Roe', address: '2 Oak St' });
  const same = await job(t.scope, { customer: 'Kit Moe', address: '4 Pine St', name: ' 4 Pine St ' });
  const html = await t.board();

  const a = cardOf(html, named.id);
  for (const s of [named.job_code, named.structured_job_code, 'Doe roof', 'Pat Doe', '1 Main St']) assert.equal(timesShown(a, s), 1, `${s} once`);
  assert.ok(a.indexOf(named.job_code) < a.indexOf('Doe roof'), 'the Job ID stays first');
  assert.match(a, /class="field-card-name">Doe roof</);

  const b = cardOf(html, plain.id);
  for (const s of [plain.job_code, 'Sam Roe', '2 Oak St']) assert.equal(timesShown(b, s), 1, `${s} once`);
  assert.doesNotMatch(b, /class="field-card-name"/, 'an address title adds nothing: the address line has it');

  const c = cardOf(html, same.id);
  assert.equal(timesShown(c, '4 Pine St'), 1, 'a job name that is the address prints once');
});

test('customer mode: the customer is the title and its line drops; with no customer the job name or address prints once', async () => {
  const t = await tenant('card-customer@example.com');
  await si.savePreferences(t.scope, { job_card_title: 'customer' });
  clearProfileCache();
  const withCustomer = await job(t.scope, { customer: 'Lee Poe', address: '1 Main St', name: 'Poe gutters' });
  const namedOnly = await job(t.scope, { customer: 'Gone Away', address: '3 Elm St', name: 'Vale siding', noCustomer: true });
  const addressOnly = await job(t.scope, { customer: 'Gone Too', address: '5 Ash St', noCustomer: true });
  const html = await t.board();

  const a = cardOf(html, withCustomer.id);
  for (const s of [withCustomer.job_code, withCustomer.structured_job_code, 'Lee Poe', 'Poe gutters', '1 Main St']) assert.equal(timesShown(a, s), 1, `${s} once`);
  assert.match(a, /class="field-card-id">Lee Poe</, 'the customer is the headline (17px customer line)');
  assert.equal((a.match(/class="field-card-id"/g) || []).length, 1, 'no second customer line');
  assert.match(a, /class="field-card-name">Poe gutters</, 'the job name stays as the second line');
  assert.ok(a.indexOf(withCustomer.job_code) < a.indexOf('Lee Poe') && a.indexOf('Lee Poe') < a.indexOf('Poe gutters'), 'Job ID, then customer, then job name');

  const b = cardOf(html, namedOnly.id);
  for (const s of [namedOnly.job_code, 'Vale siding', 'No name', '3 Elm St']) assert.equal(timesShown(b, s), 1, `${s} once`);
  assert.match(b, /class="field-card-name">Vale siding</);

  const c = cardOf(html, addressOnly.id);
  for (const s of [addressOnly.job_code, 'No name', '5 Ash St']) assert.equal(timesShown(c, s), 1, `${s} once`);
  assert.doesNotMatch(c, /class="field-card-name"/);
});

test('job mode with the Address card field off: an address-only job still shows its address once, as the title', async () => {
  const t = await tenant('card-noaddr@example.com');
  const boards = await import('../src/field/boards.js');
  const j = await job(t.scope, { customer: 'Sam Roe', address: '2 Oak St' });
  await boards.saveCardFields(t.scope, { card_fields: ['customer', 'price'] });
  const card = cardOf(await t.board(), j.id);
  assert.equal(timesShown(card, '2 Oak St'), 1, card);
});
