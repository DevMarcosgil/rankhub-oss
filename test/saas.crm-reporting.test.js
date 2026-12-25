// GHL lane batch B8: Dashboard and Attribution from our own rows; UTM capture on forms; first vs latest touch;
// both pages work as Reports widgets (template crm-monthly) and spend nothing.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${p.insertId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId: p.insertId, b, read, must };
}
const kpi = (vm, label) => vm.kpis.find(k => k.label === label).value;

test('forms capture UTM source/medium/campaign and the referring host; attribution splits first vs latest touch', async () => {
  const a = await tenant('owner-a@example.com');
  const stages = (await a.read('pipelines')).extra.stages;
  const form = await a.must('lead-forms', { action: 'create', title: 'Quote', stage_id: stages[0].id });
  const v = createBrowser(app);
  const post = (body) => v.post(`/f/${form.token}`, { request_key: randomUUID(), ...body }, { accept: 'application/json' });
  assert.equal((await post({ name: 'Ann', email: 'ann@rankhub-fixtures.com', utm_source: 'Google', utm_medium: 'CPC', utm_campaign: 'Fall Roofs', referrer: 'https://www.google.com/search?q=roof' })).statusCode, 200);
  assert.equal((await post({ name: 'Ann', email: 'ann@rankhub-fixtures.com', utm_source: 'facebook', utm_medium: 'social' })).statusCode, 200, 'second visit from another channel');
  assert.equal((await post({ name: 'Bo', email: 'bo@rankhub-fixtures.com', referrer: 'https://nextdoor.com/post/1' })).statusCode, 200);
  assert.equal((await post({ name: 'Cy', email: 'cy@rankhub-fixtures.com', utm_source: '<script>' })).statusCode, 200);
  const row = await one("SELECT * FROM crm_submissions WHERE utm_source='google'");
  assert.equal(row.utm_medium, 'cpc'); assert.equal(row.utm_campaign, 'fall roofs'); assert.equal(row.referrer_host, 'google.com');
  assert.equal((await one("SELECT utm_source FROM crm_submissions s JOIN crm_contacts c ON c.id=s.contact_id WHERE c.email='cy@rankhub-fixtures.com'")).utm_source, 'script', 'values are cleaned');
  await a.must('contacts', { action: 'create', name: 'Walk In' });
  // Ann's deal is won.
  const annDeal = await one("SELECT o.id FROM crm_opportunities o JOIN crm_contacts c ON c.id=o.contact_id WHERE c.email='ann@rankhub-fixtures.com' ORDER BY o.id LIMIT 1");
  await q("UPDATE crm_opportunities SET amount_cents=1500000 WHERE id=?", [annDeal.id]);
  await a.must('pipelines', { action: 'set-status', opportunity_id: annDeal.id, status: 'won' });
  const first = await a.read('attribution', '&range=1m');
  const ch = Object.fromEntries(first.tables[0].rows.map(r => [r.channel, r]));
  assert.equal(ch['google / cpc'].leads, 1); assert.equal(ch['google / cpc'].won, 1); assert.equal(ch['google / cpc'].value, '$15,000.00');
  assert.equal(ch['referral: nextdoor.com'].leads, 1);
  assert.equal(ch['manual (no form)'].leads, 1);
  const latest = await a.read('attribution', '&range=1m&tab=latest');
  assert.ok(latest.tables[0].rows.some(r => r.channel === 'facebook / social' && r.leads === 1), 'latest touch credits the second visit');
  assert.equal(kpi(first, 'Leads'), 4);
  assert.equal(first.tables[1].rows[0].submissions, 4);
  // Unexpected JSON keys are still refused.
  assert.equal((await post({ name: 'X', email: 'x@rankhub-fixtures.com', tracking: 'evil' })).statusCode, 400);
});

test('dashboard: counts and sums of own rows; win rate and show rate; works as a report widget via the crm-monthly template', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Dee' });
  const stages = (await a.read('pipelines')).extra.stages;
  const d1 = await a.must('pipelines', { action: 'create-deal', title: 'A', contact_id: c.id, stage_id: stages[0].id, amount_cents: 100000 });
  const d2 = await a.must('pipelines', { action: 'create-deal', title: 'B', contact_id: c.id, stage_id: stages[0].id, amount_cents: 300000 });
  await a.must('pipelines', { action: 'create-deal', title: 'C', contact_id: c.id, stage_id: stages[1].id, amount_cents: 50000 });
  await a.must('pipelines', { action: 'set-status', opportunity_id: d1.id, status: 'won' });
  const reason = await a.must('custom-fields', { action: 'create-lost-reason', name: 'Price' });
  await a.must('pipelines', { action: 'set-status', opportunity_id: d2.id, status: 'lost', lost_reason_id: reason.id });
  await a.must('reputation', { action: 'add-review', author: 'Dee Lane', rating: '4' });
  const vm = await a.read('dashboard', '&range=1m');
  assert.equal(kpi(vm, 'New contacts'), 1);
  assert.equal(kpi(vm, 'Open pipeline'), '$500.00');
  assert.equal(kpi(vm, 'Won'), '$1,000.00');
  assert.equal(kpi(vm, 'Win rate'), '50%');
  assert.equal(kpi(vm, 'Show rate'), '—');
  assert.equal(vm.source.cost, 0);
  assert.ok(vm.tables[0].rows.some(r => r.stage === stages[1].name && r.deals === 1));
  const page = await a.b.get(`/crm/dashboard?project=${a.projectId}&range=1m`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Win rate/);
  // Reports: the crm-monthly template exists and renders both widgets from stored rows (as a public share would).
  const { renderReport, TEMPLATES } = await import('../src/tools/reports.js');
  assert.ok(TEMPLATES.some(t => t.key === 'crm-monthly'));
  // A share link renders CRM money as the report's creator (PR #142 review blocker 1): here the owner, who has money.view.
  const data = await renderReport({ id: 0, workspace_id: a.workspaceId, project_id: a.projectId, widgets: JSON.stringify(['crm/dashboard', 'crm/attribution']), compare_to: 'none', created_by: a.userId });
  assert.deepEqual(data.widgets.map(w => w.key), ['crm/dashboard', 'crm/attribution']);
  assert.equal(data.widgets[0].vm.state, 'ok');
  assert.equal(data.widgets[0].vm.kpis.find(k => k.label === 'Won').value, '$1,000.00');
});

test('live fix 2026-10-12: the dashboard Reviews tile counts Google reviews fetched on Local, averaged by weight', async () => {
  const a = await tenant('owner-r@example.com');
  const b = await tenant('owner-s@example.com');
  const recent = new Date(Date.now() - 5 * 86400000);
  const old = new Date(Date.now() - 90 * 86400000);
  await q('INSERT INTO reviews (project_id, review_id, author, rating, review_time) VALUES (?,?,?,?,?), (?,?,?,?,?), (?,?,?,?,?)',
    [a.projectId, 'g-1', 'Gus', 5, recent, a.projectId, 'g-2', 'Hal', 5, recent, a.projectId, 'g-old', 'Old', 1, old]);
  await q('INSERT INTO reviews (project_id, review_id, author, rating, review_time) VALUES (?,?,?,?,?)', [b.projectId, 'g-9', 'Other', 1, recent]);
  let vm = await a.read('dashboard', '&range=1m');
  assert.equal(kpi(vm, 'Reviews'), 2, 'Google reviews inside the window count');
  assert.equal(vm.kpis.find(k => k.label === 'Reviews').sub, 'avg 5');
  await a.must('reputation', { action: 'add-review', author: 'Jo', rating: '2' });
  vm = await a.read('dashboard', '&range=1m');
  assert.equal(kpi(vm, 'Reviews'), 3);
  assert.equal(vm.kpis.find(k => k.label === 'Reviews').sub, 'avg 4', '(5+5+2)/3, not the average of two averages');
  assert.equal(kpi(await b.read('dashboard', '&range=1m'), 'Reviews'), 1, 'projects stay separate');
});

test('live fix 2026-10-12: Contacts "Open deals" counts open deals only, the same number as the dashboard', async () => {
  const a = await tenant('owner-o@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Oli' });
  const stages = (await a.read('pipelines')).extra.stages;
  const deal = (title) => a.must('pipelines', { action: 'create-deal', title, contact_id: c.id, stage_id: stages[0].id, amount_cents: 1000 });
  const w = await deal('Won one'); const l = await deal('Lost one'); await deal('Open one');
  await a.must('pipelines', { action: 'set-status', opportunity_id: w.id, status: 'won' });
  const reason = await a.must('custom-fields', { action: 'create-lost-reason', name: 'Price' });
  await a.must('pipelines', { action: 'set-status', opportunity_id: l.id, status: 'lost', lost_reason_id: reason.id });
  const contacts = await a.read('contacts');
  assert.equal(contacts.kpis.find(k => k.label === 'Open deals').value, 1, 'won and lost deals are not open');
  assert.equal(kpi(await a.read('dashboard'), 'Open pipeline'), '$10.00');
  assert.equal((await a.read('dashboard')).kpis.find(k => k.label === 'Open pipeline').sub, '1 opportunities');
});

test('live fix 2026-10-12: attribution leaves out archived contacts, so Leads matches the dashboard New contacts', async () => {
  const a = await tenant('owner-t@example.com');
  await a.must('contacts', { action: 'create', name: 'Kept' });
  const gone = await a.must('contacts', { action: 'create', name: 'Archived' });
  await q('UPDATE crm_contacts SET archived_at=NOW() WHERE id=?', [gone.id]);
  const att = await a.read('attribution');
  assert.equal(kpi(att, 'Leads'), 1);
  assert.equal(kpi(await a.read('dashboard'), 'New contacts'), 1);
  const rpt = await import('../src/crm/reporting.js');
  const d = await rpt.dashboard({ workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId });
  assert.equal(d.newContacts, 1, 'the shared module agrees with the page');
  assert.equal(d.sources.reduce((t, r) => t + r.contacts, 0), 1);
});
