// test/journey.reports-money.test.js: review blocker 1 on PR #142. CRM money (deal sums = job prices since the journey)
// never reaches a login without money.view through Reports: logged-in export and view render as the viewer; a share
// link, the share CSV and the emailed copy render as the report's creator, and a creator without money.view (or an
// unknown one) gets the masked view. A role without money.view sees no share link or export for a CRM report.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, reportLink } from './helpers.js';

delete process.env.SMTP_HOST;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const MONEY = /12,345|1234500|54,321|5432100/;
const WIDGETS = ['crm/dashboard', 'crm/attribution'];

async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Roof Co' } });
  const ownerCookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie: ownerCookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects'); const owner = await one('SELECT * FROM users');
  const s = { workspaceId: project.workspace_id, projectId: project.id, userId: owner.id };
  const field = await import('../src/field/store.js');
  const team = await import('../src/field/team.js');
  const { hashPassword, signSession } = await import('../src/auth.js');
  await field.createJobTx(s, { customer_name: 'Open Money', price: '12345' });
  await field.createJobTx(s, { customer_name: 'Won Money', price: '54321', status: 'Sold' });
  await q("UPDATE crm_opportunities SET status='won' WHERE title LIKE '%Won Money'");
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Crew', 'member'])).insertId;
  await team.seedDefaultRoles(s);
  const crew = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [s.workspaceId]);
  await team.setUserRole(s, { user_id: crewId, role_id: crew.id });
  const crewCookie = `rh_session=${signSession({ uid: crewId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const newReport = async (cookie, name) => {
    const r = await browserRequest(app, { method: 'POST', url: '/x/reports/new', headers: { cookie }, payload: { project: String(project.id), name, widgets: WIDGETS } });
    assert.equal(r.statusCode, 302, r.body);
    // Migration 253: a report starts with no live link; the owner makes one and gets the address once.
    const id = (await one('SELECT id FROM reports WHERE name=?', [name])).id;
    const share_token = await reportLink(app, ownerCookie, id);
    return { ...(await one('SELECT * FROM reports WHERE name=?', [name])), share_token };
  };
  return { project, owner, crewId, ownerCookie, crewCookie, newReport };
}
const get = (url, cookie) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });

test('a report the owner made: the owner sees totals everywhere; a Crew login gets no $ on CSV or PDF export, or on the share page while logged in', async () => {
  const t = await setup();
  const rep = await t.newReport(t.ownerCookie, 'Owner CRM');
  assert.equal(Number(rep.created_by), Number(t.owner.id), 'the creator is recorded');
  // The fixture bites: the owner (money.view) sees the totals on export and on the anonymous share link.
  for (const url of [`/reports/export/${rep.id}`, `/reports/share/${rep.share_token}`, `/reports/share/${rep.share_token}/csv`]) {
    const r = await get(url, url.includes('/share/') ? null : t.ownerCookie);
    assert.equal(r.statusCode, 200, url); assert.match(r.body, MONEY, `owner totals on ${url}`);
  }
  const csv = await get(`/reports/export/${rep.id}`, t.crewCookie);
  assert.equal(csv.statusCode, 200); assert.doesNotMatch(csv.body, MONEY, 'crew CSV export is masked');
  assert.match(csv.body, /Open pipeline/, 'the widget still renders (counts)');
  const pdf = await get(`/reports/export/${rep.id}?format=pdf`, t.crewCookie);
  assert.equal(pdf.statusCode, 200, 'crew PDF renders in place, no redirect to the share token');
  assert.doesNotMatch(pdf.body, MONEY); assert.ok(!pdf.body.includes(rep.share_token), 'the token never reaches the crew');
  const shared = await get(`/reports/share/${rep.share_token}`, t.crewCookie);
  assert.equal(shared.statusCode, 200); assert.doesNotMatch(shared.body, MONEY, 'a logged-in crew viewer of the share page sees it as themself');
  const sharedCsv = await get(`/reports/share/${rep.share_token}/csv`, t.crewCookie);
  assert.doesNotMatch(sharedCsv.body, MONEY);
  // My Reports: no share link, token or export for the crew on a CRM report; the owner keeps them.
  const mine = await get('/reports/my-reports', t.ownerCookie);
  assert.ok(mine.body.includes(rep.share_token.slice(-6))); assert.match(mine.body, new RegExp(`/reports/export/${rep.id}`));
  const theirs = await get('/reports/my-reports', t.crewCookie);
  assert.equal(theirs.statusCode, 200);
  assert.ok(!theirs.body.includes(rep.share_token), 'no token on My Reports for the crew');
  assert.doesNotMatch(theirs.body, new RegExp(`/reports/export/${rep.id}`), 'no export links for the crew');
  assert.match(theirs.body, /money\.view/, 'an honest note says why');
  // The crew cannot mint a link, re-route the email or send it.
  for (const [url, payload] of [[`/x/reports/${rep.id}/rotate-token`, {}], [`/x/reports/${rep.id}/send`, {}], [`/x/reports/${rep.id}/cadence`, { schedule: 'weekly', recipient: 'crew@example.com' }]]) {
    const r = await browserRequest(app, { method: 'POST', url, headers: { cookie: t.crewCookie }, payload });
    assert.equal(r.statusCode, 403, url);
  }
  const after = await one('SELECT share_token_hash, recipient FROM reports WHERE id=?', [rep.id]);
  assert.equal(after.share_token_hash, (await one('SELECT SHA2(?, 256) AS h', [rep.share_token])).h); assert.equal(after.recipient, null);
});

test('a share link of a report made by a role without money.view shows no $ (page, CSV, email); a report with no recorded creator is masked too', async () => {
  const t = await setup();
  const rep = await t.newReport(t.crewCookie, 'Crew CRM');
  assert.equal(Number(rep.created_by), Number(t.crewId));
  for (const url of [`/reports/share/${rep.share_token}`, `/reports/share/${rep.share_token}/csv`]) {
    const r = await get(url, null);
    assert.equal(r.statusCode, 200, url); assert.doesNotMatch(r.body, MONEY, `no $ on ${url}`);
  }
  const { reportHtml } = await import('../src/jobs/report_email.js');
  assert.doesNotMatch(await reportHtml(rep), MONEY, 'the emailed copy renders as the creator');
  // The owner logged in still sees the totals of the same report (viewer wins over creator).
  assert.match((await get(`/reports/export/${rep.id}`, t.ownerCookie)).body, MONEY);
  // A report from before the creator column (created_by NULL) renders masked on a share link.
  await q('UPDATE reports SET created_by=NULL WHERE id=?', [rep.id]);
  assert.doesNotMatch((await get(`/reports/share/${rep.share_token}`, null)).body, MONEY);
  const { renderReport } = await import('../src/tools/reports.js');
  const data = await renderReport({ ...rep, created_by: null });
  assert.equal(data.widgets[0].vm.kpis.find(k => k.label === 'Open pipeline').value, 'Hidden', 'a no-user render masks CRM money');
});
