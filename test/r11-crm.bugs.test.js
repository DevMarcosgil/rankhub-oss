// test/r11-crm.bugs.test.js — r11 CRM track (2026-10-05):
//   BUG-030: contacts export has a status column (active | archived | merged), defaults to active, streams every row.
//   BUG-058: dashboard 'New contacts' leaves out archived contacts.
//   BUG-059: booking inside minimum notice says so (not 'opening hours'); 'no-show' and 'no_show' are accepted.
//   BUG-069: URL redirects 'Check' with no rows says there is nothing to check; nginx and CSV exports have buttons.
// Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const cal = await import('../src/crm/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crm bugs' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-bugs.example']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${p.insertId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  return { b, read, act, projectId: p.insertId, workspaceId, scope: { workspaceId, projectId: p.insertId, userId } };
}
const csvRows = body => body.trim().split(/\r\n/);

test('BUG-030: contacts export has a status column, defaults to active, widens on ?status=, streams past 1,000 rows', async () => {
  const t = await tenant();
  const a = await crm.createContactTx(t.scope, { name: 'Active Ann', email: 'ann@example.com' });
  const arch = await crm.createContactTx(t.scope, { name: 'Archived Art', email: 'art@example.com' });
  const merged = await crm.createContactTx(t.scope, { name: 'Merged Max', email: 'max@example.com' });
  await crm.createContactTx(t.scope, { name: '=SUM(1,2)' });
  await crm.archiveContact(t.scope, { contact_id: arch.id, archived: '1' });
  await q('UPDATE crm_contacts SET merged_into_id=? WHERE id=?', [a.id, merged.id]);

  const def = await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}`);
  assert.equal(def.statusCode, 200);
  assert.match(def.headers['content-type'], /text\/csv/);
  const rows = csvRows(def.body);
  assert.equal(rows[0], 'name,email,phone,company,created_at,status');
  assert.equal(rows.length, 3, 'header + the two active contacts');
  assert.ok(rows.slice(1).every(r => r.endsWith('"active"')));
  assert.ok(!def.body.includes('Archived Art') && !def.body.includes('Merged Max'), 'archived and merged are left out by default');
  assert.match(def.body, /"'=SUM\(1,2\)"/, 'formula guard kept');
  const all = await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}&status=all`);
  assert.match(all.body, /"Archived Art".*"archived"/); assert.match(all.body, /"Merged Max".*"merged"/);
  assert.equal(csvRows(all.body).length, 5);
  assert.equal(csvRows((await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}&status=merged`)).body).length, 2);
  const json = await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}&status=archived`, { accept: 'application/json' });
  assert.equal(json.json().count, 1); assert.equal(json.json().status, 'archived');

  // 1,105 more contacts: the export is not capped at 1,000.
  const values = []; const args = [];
  for (let i = 0; i < 1105; i++) { values.push('(?,?,?,?,?)'); args.push(t.workspaceId, t.projectId, `Bulk ${i}`, `bulk${i}@example.com`, 'import'); }
  await q(`INSERT INTO crm_contacts (workspace_id, project_id, name, email, source) VALUES ${values.join(',')}`, args);
  const big = await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}`);
  assert.equal(csvRows(big.body).length, 1 + 2 + 1105, 'every active contact, no 1,000 cap');
  assert.match(big.body, /"Bulk 1104"/);
  // The contacts page offers both exports.
  const page = await t.b.get(`/crm/contacts?project=${t.projectId}`);
  assert.match(page.body, /\/crm\/export\/contacts\.csv\?project=\d+&amp;status=all|\/crm\/export\/contacts\.csv\?project=\d+&status=all/);
});

test('BUG-058: dashboard New contacts drops when a contact is archived', async () => {
  const t = await tenant();
  await crm.createContactTx(t.scope, { name: 'Keep Kay', email: 'kay@example.com' });
  const gone = await crm.createContactTx(t.scope, { name: 'Gone Gus', email: 'gus@example.com' });
  const kpi = async () => (await t.read('dashboard')).kpis.find(k => k.label === 'New contacts').value;
  assert.equal(await kpi(), 2);
  await crm.archiveContact(t.scope, { contact_id: gone.id, archived: '1' });
  assert.equal(await kpi(), 1, 'archived contact no longer counted');
  const sources = (await t.read('dashboard')).tables.find(x => /how they arrived/.test(x.title)).rows;
  assert.equal(sources.reduce((n, r) => n + r.contacts, 0), 1);
});

test('BUG-059: minimum notice has its own message; no-show and no_show are accepted', async () => {
  const t = await tenant();
  const week = Array.from({ length: 7 }, (_, d) => ({ day: d, start: 0, end: 1440 }));
  const c = await cal.createCalendar(t.scope, { name: 'Inspections', timezone: 'UTC', availability: JSON.stringify(week), lead_minutes: 1440, duration_minutes: 30 });
  const contact = await crm.createContactTx(t.scope, { name: 'Bea Booker', email: 'bea@example.com' });
  const q15 = 15 * 60000;
  const soon = new Date(Math.ceil((Date.now() + 2 * 3600000) / q15) * q15).toISOString();
  await assert.rejects(cal.bookAppointment(t.scope, { calendar_id: c.id, contact_id: contact.id, start_at: soon, request_key: crypto.randomUUID() }),
    (e) => { assert.equal(e.statusCode, 409); assert.match(e.message, /minimum notice \(1 day\)/); assert.doesNotMatch(e.message, /opening hours/); return true; });
  const d = new Date(Date.now() + 3 * 86400000);
  const later = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0)).toISOString();
  const appt = await cal.bookAppointment(t.scope, { calendar_id: c.id, contact_id: contact.id, start_at: later, request_key: crypto.randomUUID() });
  for (const spelling of ['no-show', 'confirmed', 'no_show', 'No Show']) {
    const r = await cal.setAppointmentStatus(t.scope, { appointment_id: appt.id, status: spelling });
    assert.equal(r.status, spelling === 'confirmed' ? 'confirmed' : 'noshow', spelling);
  }
  assert.equal((await one('SELECT status FROM crm_appointments WHERE id=?', [appt.id])).status, 'noshow');
  const viaPage = await t.act('calendars', { action: 'set-status', appointment_id: appt.id, status: 'no-show' });
  assert.equal(viaPage.statusCode, 200, viaPage.body);
  assert.equal(cal.normStatus('NO-SHOW'), 'noshow');
  assert.match(cal.scheduleProblem({ active: 1, lead_minutes: 90, duration_minutes: 30, availability: '[]' }, Date.now() + 30 * 60000), /minimum notice \(90 minutes\)/);
});

test('BUG-069: Check with no redirects says nothing to check; nginx and CSV export buttons exist', async () => {
  const t = await tenant();
  const r = await t.act('url-redirects', { action: 'check' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().flash, 'Nothing to check: add a redirect first.');
  assert.equal(r.json().result.checked, 0);
  const page = await t.b.get(`/crm/url-redirects?project=${t.projectId}&saved=check&checked=0&ok=0`);
  assert.match(page.body, /Nothing to check: add a redirect first\./);
  assert.doesNotMatch(page.body, /class="flash">Saved\./);
  const head = (await t.read('url-redirects')).head.actions.map(a => a.label);
  for (const label of ['Export .htaccess', 'Export nginx', 'Export CSV']) assert.ok(head.includes(label), label);
  const nginx = await t.read('url-redirects', '&export=nginx');
  assert.equal(nginx.extra.exported.format, 'nginx');
});
