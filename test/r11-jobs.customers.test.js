// test/r11-jobs.customers.test.js — r11 track A (jobs), BUG-016 (Customers KPI is the real count, ?sort= works) and
// BUG-027 (customer import matches email first, then phone + name; new people are created). Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, read, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS customers' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'cust.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
const kpi = (body, label) => body.kpis.find(k => k.label === label)?.value;

test('BUG-016: Customers KPI counts every contact (501+), not the 500-row list; ?sort= orders by payments, name and last job', async () => {
  const t = await tenant();
  const values = [];
  for (let i = 0; i < 503; i++) values.push(`(${t.workspaceId},${t.projectId},'Bulk ${String(i).padStart(3, '0')}','field')`);
  await q(`INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES ${values.join(',')}`);
  const a = await t.must('board', { action: 'create', customer_name: 'Aster Able', address: '1 Fake St', date_received: '2026-01-05' });
  const z = await t.must('board', { action: 'create', customer_name: 'Zeta Zane', address: '2 Fake St', date_received: '2026-09-05' });
  await t.must('job', { action: 'add-ar', job_id: a.id, amount: '900', paid: '900' });
  await t.must('job', { action: 'add-ar', job_id: z.id, amount: '100', paid: '50' });
  const body = await t.read('customers');
  assert.equal(kpi(body, 'Customers'), 505, 'the true count');
  assert.equal(kpi(body, 'With jobs'), 2);
  assert.equal(body.extra.customers.length, 500, 'the list still stops at 500');
  assert.equal(body.extra.customers[0].name, 'Zeta Zane', 'default: newest last job first');
  const paid = await t.read('customers', '&sort=paid');
  assert.equal(paid.extra.sort, 'paid');
  assert.deepEqual(paid.extra.customers.slice(0, 2).map(c => c.name), ['Aster Able', 'Zeta Zane'], 'highest lifetime payments first');
  const byName = await t.read('customers', '&sort=name');
  assert.equal(byName.extra.customers[0].name, 'Aster Able');
  assert.equal(byName.extra.customers[1].name, 'Bulk 000');
  const desc = await t.read('customers', '&sort=name&dir=desc');
  assert.equal(desc.extra.customers[0].name, 'Zeta Zane');
  const searched = await t.read('customers', '&search=Bulk 00');
  assert.equal(kpi(searched, 'Customers'), 10, 'the KPI follows the search');
  // HTML renders the sort control.
  const html = await t.b.get(`/field/customers?project=${t.projectId}&sort=paid`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="sort"/);
  assert.match(html.body, /Showing 500 of 505 customers/);
});

test('BUG-016: a Crew login counts only its own customers and cannot sort by payments without money.view', async () => {
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: crewRole.id });
  const crew = client(r.insertId, t.workspaceId, t.projectId);
  const a = await t.must('board', { action: 'create', customer_name: 'Aster Able', address: '1 Fake St' });
  await t.must('board', { action: 'create', customer_name: 'Yarrow Yates', address: '2 Fake St' });
  await t.must('job', { action: 'assign', job_id: a.id, user_id: r.insertId, role_label: 'crew' });
  const body = await crew.read('customers', '&sort=paid');
  assert.equal(kpi(body, 'Customers'), 1);
  assert.deepEqual(body.extra.customers.map(c => c.name), ['Aster Able']);
  assert.ok(!JSON.stringify(body).includes('Yarrow'));
  if (!(await team.can(crew.scope, 'money.view'))) assert.equal(body.extra.sort, 'last_job', 'no payment sort without money.view');
});

test('BUG-027: customer import matches on email first, then phone + name; a new person with a known phone is created', async () => {
  const t = await tenant();
  // Existing contacts: one with an email, one sharing a phone number with a new person.
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source) VALUES (?,?,?,?,?, 'field'), (?,?,?,?,?, 'field')",
    [t.workspaceId, t.projectId, 'Mara Moss', 'mara@example.com', '(859) 555-0101', t.workspaceId, t.projectId, 'Hale Household', null, '(859) 555-0199']);
  const csv = [
    'Customer Name,Phone,Email,Address',
    'Mara M. Moss,(859) 555-0000,mara@example.com,1 Fake St', // same email, other name + phone: matched by email
    'Hale Household,859-555-0199,,2 Fake St', // same phone and name: matched
    'Iris Hale,859.555.0199,iris@example.com,3 Fake St', // shares the phone, new name + email: created
    'Neil New,(859) 555-0123,,4 Fake St', // nobody: created
  ].join('\n');
  const preview = await t.must('import', { action: 'preview', tab: 'customers', csv });
  assert.ok(preview);
  const report = await t.must('import', { action: 'apply', tab: 'customers', csv });
  assert.ok(report);
  const contacts = await q('SELECT name, email, phone FROM crm_contacts WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  const names = contacts.map(c => c.name);
  assert.ok(names.includes('Iris Hale'), `Iris Hale is created (got ${names.join(', ')})`);
  assert.ok(names.includes('Neil New'));
  assert.equal(contacts.filter(c => c.email === 'mara@example.com').length, 1, 'the email match is not split into two records');
  assert.equal(contacts.filter(c => c.name === 'Hale Household').length, 1, 'phone + name matched the existing contact');
  assert.equal(contacts.length, 4);
  assert.ok(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND name=?', [t.workspaceId, 'Mara M. Moss'])).n) === 0, 'Mara is matched, not duplicated');
});
