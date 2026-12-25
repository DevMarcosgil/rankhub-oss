import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { load } from 'cheerio';
import { dbAvailable, createBrowser, resetTables } from './helpers.js';
import { buildApp } from '../src/app.js';
import { q, one, closePool } from '../src/db.js';
import { createWorkspaceWithOwner, signSession } from '../src/auth.js';
import { createJobTx } from '../src/field/store.js';
import { createEstimator, saveMaterials } from '../src/field/estimator.js';

let app;
before(async () => {
  assert.ok(await dbAvailable(), 'requires a disposable MariaDB test database');
  app = await buildApp({ logger: false });
});
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function fixture() {
  const { userId, workspaceId } = await createWorkspaceWithOwner({
    plan: 'pro', email: 'owner@estimator.test', password: 'longenough123', workspaceName: 'Estimator test',
  });
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Sample', 'estimator.test']);
  const projectId = Number(project.insertId);
  const link = await createEstimator({ userId, workspaceId, projectId }, { name: 'Roof estimate' });
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { link, projectId, scope: { workspaceId, projectId, userId }, owner: createBrowser(app, { cookie: `rh_session=${session}` }), visitor: createBrowser(app) };
}
const lead = () => ({
  request_key: randomUUID(), name: 'Terry Homeowner', email: 'terry@estimator.test', phone: '',
  address: '18 Fixture Street, Richmond, KY', material: 'tpo', pitch_band: 'low', stories: '1',
});
const formType = { 'content-type': 'application/x-www-form-urlencoded' };

test('a pre-structures receipt replays through the public routes, while a changed roof creates no new lead', async () => {
  const { link, visitor } = await fixture();
  const input = lead();
  const received = { received: true, price: null };
  assert.deepEqual((await visitor.post(link.path, input)).json(), received);
  const { name, email, phone, address, material, pitch_band: bandIn, stories } = input;
  // Freeze the historical field order independent of the implementation under test.
  const oldHash = createHash('sha256').update(JSON.stringify({
    name, email, phone, address, material, bandIn, stories, answers: [], typedAnswers: [], footprint: null, terms: false, sms: 0,
  })).digest('hex');
  const params = [link.id, input.request_key];
  const receipt = await one('SELECT payload_hash FROM field_estimator_submissions WHERE estimator_id=? AND request_key=?', params);
  assert.notEqual(receipt.payload_hash, oldHash);
  await q('UPDATE field_estimator_submissions SET payload_hash=? WHERE estimator_id=? AND request_key=?', [oldHash, ...params]);
  assert.deepEqual((await visitor.post(`${link.path}/embed`, input)).json(), received);
  for (const changes of [{ address: '42 Different Street' }, { structure_name: 'Garage', structure_pitch: 'low' }, { structure_pitch: 'low', structure_footprint: '500' }]) {
    assert.equal((await visitor.post(link.path, { ...input, ...changes })).statusCode, 409);
  }
  for (const table of ['field_estimator_submissions', 'crm_contacts', 'crm_tasks', 'crm_opportunities', 'field_jobs']) {
    assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${table}`)).n), 1, table);
  }
});

test('the owner sets finance and intake fields and the embedded form retains the locked-price copy and proposal key', async () => {
  const { link, projectId, owner, visitor } = await fixture();
  const settings = `/field/estimator?project=${projectId}`;
  const ownerPage = load((await owner.get(settings)).body);
  const fields = ownerPage('#financing-display');
  assert.equal(fields.length, 1);
  assert.equal(fields.find('[name=financing_on]').length, 1);
  assert.equal(fields.find('[name=financing_months]').val(), '');
  assert.equal(fields.find('[name=financing_apr]').val(), '');
  const values = new URLSearchParams({ action: 'save-flow', id: String(link.id), financing_on: '1', financing_months: '120', financing_apr: '6.5', pending_text: 'Our office will review your roof.', qs_property_role: 'required' });
  const saved = await owner.post(`${settings}&format=json`, values.toString(), formType);
  assert.equal(saved.statusCode, 200, saved.body);
  const row = await one('SELECT financing_on, financing_months, financing_apr_bp FROM field_estimators WHERE id=?', [link.id]);
  assert.deepEqual([row.financing_on, row.financing_months, row.financing_apr_bp].map(Number), [1, 120, 650]);
  const embed = `${link.path}/embed`;
  const publicPage = load((await visitor.get(embed)).body);
  assert.equal(publicPage('select[name=qa_property_role]').is('[required]'), true);
  assert.ok(publicPage('[name=structure_name]').length > 1);
  const input = lead();
  assert.equal((await visitor.post(embed, input)).statusCode, 400);
  const data = new URLSearchParams({ ...input, qa_property_role: 'I own it' });
  for (const [name, pitch, area] of [['House', 'low', '900'], ['Garage', 'flat', '400'], ['', '', '']]) {
    data.append('structure_name', name); data.append('structure_pitch', pitch); data.append('structure_footprint', area);
  }
  const result = await visitor.post(embed, data.toString(), formType);
  assert.equal(result.statusCode, 200, result.body);
  const page = load(result.body);
  assert.match(page('.est-pending').text(), /Our office will review your roof/);
  assert.doesNotMatch(page('.panel').text(), /\$\d/);
  assert.equal(page('input[name=request_key]').first().val(), input.request_key);
  const material = page('input[name=material_choice]').first().val();
  assert.ok(material);
  const choice = await visitor.post(embed, { request_key: input.request_key, material_choice: material });
  assert.equal(choice.statusCode, 200, choice.body);
  const note = await one('SELECT body FROM crm_notes WHERE body LIKE ?', ['%Garage%']);
  assert.match(note.body, /House.*900/);
  assert.match(note.body, /Garage.*400/);
  assert.match(note.body, /I own it/);
  assert.doesNotMatch(note.body, /Building 3/);
});

test('a priced card uses the saved loan terms, and turning financing off removes its monthly prices', async () => {
  const { link, projectId, scope, owner, visitor } = await fixture();
  const input = lead();
  const job = await createJobTx(scope, { customer_name: input.name, address: input.address });
  for (let i = 0; i < 4; i++) {
    await q("INSERT INTO field_measures (workspace_id,project_id,job_id,source,status,facets,edges,totals,accuracy) VALUES (?,?,?,'draw','final','[]','[]',?,'verified')",
      [scope.workspaceId, projectId, job.id, JSON.stringify({ area_sqft: 2000, by_pitch: [{ pitch: 3, area_sqft: 2000 }] })]);
  }
  await saveMaterials(scope, { m0_name: 'Sample roof', m0_active: '1', m0_low_low: '600', m0_low_high: '660' });
  const settings = `/field/estimator?project=${projectId}&format=json`;
  const values = { action: 'save-flow', id: link.id, financing_on: '1', financing_months: '120', financing_apr: '6.5' };
  assert.equal((await owner.post(settings, values)).statusCode, 200);
  const first = await visitor.post(link.path, input);
  assert.equal(first.statusCode, 200, first.body);
  const priced = first.json();
  assert.equal(priced.request_key, input.request_key);
  assert.equal(priced.cards[0].low, '$12,000.00');
  assert.equal(priced.cards[0].high, '$13,200.00');
  assert.equal(priced.cards[0].monthly_low, '$136.26');
  assert.equal(priced.cards[0].monthly_high, '$149.88');
  assert.equal((await owner.post(settings, { ...values, financing_apr: '0' })).statusCode, 200);
  const interestFree = (await visitor.post(link.path, { ...input, request_key: randomUUID() })).json();
  assert.equal(interestFree.cards[0].monthly_low, '$100.00');
  assert.equal((await owner.post(settings, { action: 'save-flow', id: link.id })).statusCode, 200);
  const disabled = (await visitor.post(link.path, { ...input, request_key: randomUUID() })).json();
  assert.equal(disabled.cards[0].monthly_low, null);
  assert.equal(disabled.cards[0].monthly_high, null);
});
