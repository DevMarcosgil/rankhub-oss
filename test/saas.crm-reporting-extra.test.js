// GHL parity wave 2, lane 18 (database): Call report and its CSV, Ad reports (settings, sync with a fake provider, cost per
// lead, dashboard widgets, money hidden) and Bulk SMS batches (consent, scheduling, batches, cancel). Isolation and roles
// throughout. Needs the test database (CI).
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const W71_OPTIONAL = ['lost_reasons', 'email_activity', 'sms_activity', 'conversation_sla', 'call_activity', 'site_visitors', 'appointments_by_service', 'rentals_activity', 'utm_attribution'];
const ads = await import('../src/crm/ads.js');
const bulk = await import('../src/crm/bulk-sms.js');
const { setAdsFactory, AdsError } = await import('../src/integrations/ads-insights.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);
afterEach(() => setAdsFactory(null));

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
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member']);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}

test('call report: totals by direction and outcome, top callers, filters, columns, CSV that is formula-safe, scoped to the project', async () => {
  const a = await tenant('calls@example.com'); const b = await tenant('other@example.com');
  const out = await a.must('custom-fields', { action: 'create-disposition', label: 'Booked estimate' });
  const dee = await a.must('contacts', { action: 'create', name: 'Dee Caller', phone: '859-555-0101' });
  const eve = await a.must('contacts', { action: 'create', name: '=SUM(1+1)', phone: '859-555-0102' });
  await a.must('contacts', { action: 'log-call', contact_id: dee.id, direction: 'inbound', duration_minutes: '6', disposition_id: out.id, note: 'Wants a quote' });
  await a.must('contacts', { action: 'log-call', contact_id: dee.id, direction: 'outbound', duration_minutes: '2' });
  await a.must('contacts', { action: 'log-call', contact_id: eve.id, direction: 'outbound', duration_minutes: '4', disposition_id: out.id });
  await a.must('contacts', { action: 'log-call', contact_id: eve.id, direction: 'outbound', duration_minutes: '1', called_at: new Date(Date.now() - 200 * 86400000).toISOString() });
  const bc = await b.must('contacts', { action: 'create', name: 'Foreign' });
  await b.must('contacts', { action: 'log-call', contact_id: bc.id, direction: 'inbound', duration_minutes: '9' });
  const rep = (await a.read('call-report')).extra.rep;
  assert.deepEqual(rep.totals, { calls: 3, inbound: 1, outbound: 2, minutes: 12, avg_minutes: 4 });
  assert.deepEqual(rep.byOutcome.map((o) => [o.outcome, o.calls]), [['Booked estimate', 2], ['No outcome', 1]]);
  assert.equal(rep.topCallers[0].contact, 'Dee Caller'); assert.equal(rep.topCallers[0].calls, 2);
  assert.match(rep.recordings, /No recordings/);
  assert.equal((await a.read('call-report', '&range=1y')).extra.rep.totals.calls, 4, 'the long window finds the old call');
  assert.equal((await a.read('call-report', '&direction=inbound')).extra.rep.totals.calls, 1);
  assert.equal((await a.read('call-report', `&outcome=${out.id}`)).extra.rep.totals.calls, 2);
  assert.equal((await a.read('call-report', '&outcome=none')).extra.rep.totals.calls, 1);
  assert.equal((await a.b.get(`/crm/call-report?format=json&project=${a.projectId}&outcome=abc`)).statusCode >= 400, true, 'a bad outcome is refused');
  assert.deepEqual((await a.read('call-report', '&columns=contact,minutes')).extra.columns, ['contact', 'minutes']);
  const csv = await a.b.get(`/crm/export/calls.csv?project=${a.projectId}&columns=contact,direction,minutes`);
  assert.equal(csv.statusCode, 200); assert.match(csv.headers['content-type'], /text\/csv/);
  const lines = csv.body.split('\r\n');
  assert.equal(lines[0], '"Contact","Direction","Minutes"'); assert.equal(lines.length, 4);
  assert.ok(csv.body.includes("\"'=SUM(1+1)\""), 'a spreadsheet formula in a name is defused');
  assert.ok(!csv.body.includes('Foreign'), 'another workspace never appears');
  assert.equal((await a.b.get(`/crm/export/calls.csv?project=${b.projectId}`)).statusCode, 404, 'a project of another workspace');
  assert.equal((await createBrowser(app).get(`/crm/export/calls.csv?project=${a.projectId}`)).statusCode === 200, false, 'signed in only');
  const html = await a.b.get(`/crm/call-report?project=${a.projectId}`);
  assert.equal(html.statusCode, 200); assert.ok(html.body.includes('Dee Caller') && html.body.includes('Booked estimate'));
});

const fakeAds = (rows, state = {}) => (provider) => ({ days: async (args) => { state.args = { provider, ...args }; if (state.fail) throw state.fail; return rows[provider] || []; } });
const today = () => new Date().toISOString().slice(0, 10);

test('ad reports: settings are validated and scoped, sync needs an account and a key, numbers are cached, cost per lead uses real leads, money is hidden for roles without it', async () => {
  const a = await tenant('ads@example.com'); const b = await tenant('other@example.com'); const m = await addUser(a, 'member@example.com');
  assert.equal((await m.act('ads-report', { action: 'save-settings', meta_account_id: '5550001' })).statusCode, 403);
  assert.equal((await a.act('ads-report', { action: 'save-settings', google_customer_id: '12' })).statusCode, 400);
  assert.equal((await a.act('ads-report', { action: 'save-settings', utm_template: 'utm_source=x' })).statusCode, 400);
  await a.must('ads-report', { action: 'save-settings', meta_account_id: 'act_5550001', google_customer_id: '123-456-7890', utm_template: 'utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.name}}' });
  const tr = await a.must('ads-report', { action: 'tracked-url', url: 'https://example.com/roof-repair' });
  assert.equal(tr.url, 'https://example.com/roof-repair?utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.name}}');
  assert.equal((await b.read('ads-report', '&tab=settings')).extra.settings.meta_account_id, '', 'another workspace has its own settings');
  // No key: the sync says so and writes nothing; the page is an honest empty state.
  const off = await a.act('ads-report', { action: 'sync', provider: 'meta' });
  assert.equal(off.statusCode, 409); assert.match(off.body, /META_ADS_TOKEN/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_ad_stats')).n), 0);
  assert.equal((await a.read('ads-report', '&tab=meta')).extra.rep.total, 0);
  assert.equal((await b.act('ads-report', { action: 'sync', provider: 'meta' })).statusCode, 409, 'no account id saved there');
  assert.equal((await a.act('ads-report', { action: 'sync', provider: 'tiktok' })).statusCode, 400);
  // With a (fake) provider the days are cached; syncing twice does not double them.
  const state = {};
  const d1 = today();
  setAdsFactory(fakeAds({ meta: [
    { campaign_id: '1', campaign: 'Roof Repair', day: d1, spend_cents: 10000, impressions: 1000, clicks: 50, conversions: 4 },
    { campaign_id: '2', campaign: 'Brand', day: d1, spend_cents: 2500, impressions: 0, clicks: 0, conversions: 0 },
  ] }, state));
  assert.deepEqual(await ads.syncAds(a.scope, { provider: 'meta', days: '7' }), { provider: 'meta', rows: 2 });
  await ads.syncAds(a.scope, { provider: 'meta' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_ad_stats WHERE workspace_id=?', [a.workspaceId])).n), 2);
  assert.equal(state.args.account, '5550001'); assert.equal(state.args.provider, 'meta');
  // Leads that arrived with the campaign's own utm_campaign: 2 for Roof Repair (one contact twice counts once), none for Brand.
  const c1 = await a.must('contacts', { action: 'create', name: 'Lead One', email: 'l1@example.com' }); const c2 = await a.must('contacts', { action: 'create', name: 'Lead Two', email: 'l2@example.com' });
  for (const [cid, camp] of [[c1.id, 'roof repair'], [c1.id, 'Roof Repair'], [c2.id, 'ROOF REPAIR'], [c2.id, 'other']]) {
    await q('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, utm_campaign) VALUES (1,?,?,?,?,?,NULL,?)', [a.workspaceId, a.projectId, randomUUID(), 'h'.repeat(64), cid, camp]);
  }
  const rep = (await a.read('ads-report', '&tab=meta&range=7d')).extra;
  assert.deepEqual(Object.keys(rep.rep).sort(), ['page', 'pages', 'total'], 'only paging facts reach the page; money goes out masked in rows');
  assert.equal(rep.rows.find((r) => r.campaign === 'Roof Repair').spend, '$100.00');
  const raw = await ads.adReport(a.scope, { provider: 'meta', range: '7d' });
  const row = raw.rows.find((r) => r.campaign === 'Roof Repair');
  assert.equal(row.spend_cents, 10000); assert.equal(row.ctr, 5); assert.equal(row.cpc_cents, 200);
  assert.equal(row.leads, 2); assert.equal(row.cpl_cents, 5000);
  assert.equal(raw.rows.find((r) => r.campaign === 'Brand').cpl_cents, null, 'no leads means no cost per lead, not zero');
  assert.equal(raw.totals.spend_cents, 12500);
  assert.equal((await b.read('ads-report', '&tab=meta')).extra.rep.total, 0, 'another workspace sees none of it');
  // A provider refusal is reported and recorded, and changes no numbers.
  state.fail = new AdsError('Meta 401: Invalid OAuth', { kind: 'revoked' });
  const refused = await a.act('ads-report', { action: 'sync', provider: 'meta' });
  assert.equal(refused.statusCode, 502); assert.match(refused.body, /Invalid OAuth/);
  assert.equal((await ads.adSettings(a.scope)).last_error, 'Meta 401: Invalid OAuth');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_ad_stats WHERE workspace_id=?', [a.workspaceId])).n), 2);
  // Dashboard widgets: optional, addable, read the cache, and never show money to a role without money.view.
  const std = await a.read('dashboard', '&range=1m');
  assert.equal(std.extra.sections.length, 12, 'the standard dashboard is unchanged');
  assert.deepEqual(std.extra.available.map((w) => w.key), ['ads_google', 'ads_meta', ...W71_OPTIONAL]);
  await a.must('dashboard', { action: 'add-widget', widget: 'ads_meta' });
  await a.must('dashboard', { action: 'add-widget', widget: 'ads_google' });
  const dash = await a.read('dashboard', '&range=1m');
  const meta = dash.extra.sections.find((s) => s.key === 'ads_meta'); const google = dash.extra.sections.find((s) => s.key === 'ads_google');
  assert.equal(meta.kpis.find((k) => k.label === 'Ad spend').value, '$125.00'); assert.equal(meta.tables[0].rows[0].campaign, 'Roof Repair');
  assert.match(google.note, /no synced numbers/);
  const team = await import('../src/field/team.js');
  const crew = await addUser(a, 'crew@example.com');
  await team.seedDefaultRoles(a.scope);
  const role = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [a.workspaceId]);
  await team.setUserRole(a.scope, { user_id: crew.userId, role_id: role.id });
  await crew.must('dashboard', { action: 'add-widget', widget: 'ads_meta' });
  const hidden = JSON.stringify((await crew.read('dashboard', '&range=1m')).extra.sections.find((s) => s.key === 'ads_meta'));
  assert.ok(!/\$\d/.test(hidden) && hidden.includes('Hidden'), 'no dollar amount for a role without money.view');
  const crewReport = JSON.stringify(await crew.read('ads-report', '&tab=meta'));
  assert.ok(!/\$\d/.test(crewReport), 'nor on the report');
  assert.ok(!/spend_cents|cpc_cents|cpl_cents/.test(crewReport), 'nor as raw cents in the JSON');
});

test('bulk SMS: batches are released on schedule, every text goes through consent and stays a draft, a cancel stops the rest, other workspaces are untouched', async () => {
  const a = await tenant('sms@example.com'); const b = await tenant('other@example.com'); const m = await addUser(a, 'member@example.com');
  const cs = [];
  for (const n of ['Ann', 'Bo', 'Cy', 'Di', 'Ed']) cs.push(await a.must('contacts', { action: 'create', name: n, phone: `859-555-01${cs.length}0`, email: `${n.toLowerCase()}@example.com` }));
  assert.equal((await m.act('bulk-sms', { action: 'create-run', name: 'x', body: 'y', contact_ids: [cs[0].id] })).statusCode, 403);
  assert.equal((await a.act('bulk-sms', { action: 'create-run', name: 'x', body: 'y' })).statusCode, 400, 'no recipients');
  assert.equal((await a.act('bulk-sms', { action: 'create-run', name: 'x', body: '', contact_ids: [cs[0].id] })).statusCode, 400);
  const bc = await b.must('contacts', { action: 'create', name: 'Foreign', phone: '859-555-0199' });
  assert.equal((await a.act('bulk-sms', { action: 'create-run', name: 'x', body: 'y', contact_ids: [bc.id] })).statusCode, 404, 'a contact of another workspace');
  assert.equal((await a.act('bulk-sms', { action: 'create-run', name: 'x', body: 'y', contact_ids: [cs[0].id], start_at: '2026-12-01T10:00:00' })).statusCode, 400, 'a start time needs its zone');
  const run = await a.must('bulk-sms', { action: 'create-run', name: 'Storm follow-up', body: 'Hi {{contact.first_name}}, checking in.', contact_ids: cs.map((c) => c.id), batch_size: '2', interval_minutes: '10' });
  assert.equal(run.total, 5);
  const items = await q('SELECT contact_id, due_at FROM crm_bulk_sms_items WHERE run_id=? ORDER BY contact_id', [run.id]);
  const due = items.map((i) => new Date(i.due_at).getTime());
  assert.equal(due[1] - due[0], 0, 'two in the first batch'); assert.equal(due[2] - due[0], 600000, 'the next batch ten minutes later'); assert.equal(due[4] - due[0], 1200000);
  // Release only what is due: the first batch now.
  const t0 = due[0];
  const r1 = await bulk.processDue(a.workspaceId, { now: t0 });
  assert.equal(r1.drafted, 2); assert.equal(r1.sent, 0, 'SMS sending is off: nothing is sent');
  assert.equal((await one("SELECT COUNT(*) n FROM crm_bulk_sms_items WHERE run_id=? AND status='pending'", [run.id])).n, 3);
  const msgs = await q("SELECT body, status, blocked_reason FROM crm_messages WHERE channel='sms' ORDER BY id");
  assert.equal(msgs.length, 2); assert.equal(msgs[0].body, 'Hi Ann, checking in.'); assert.ok(msgs.every((x) => x.status === 'blocked' && x.blocked_reason), 'kept as drafts with the reason');
  assert.equal((await bulk.processDue(a.workspaceId, { now: t0 })).drafted, 0, 'nothing more is due yet');
  assert.equal((await bulk.processDue(b.workspaceId, { now: t0 + 99999999 })).drafted, 0, 'another workspace has none');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=?', [b.workspaceId])).n), 0);
  // Cancel the rest; a cancelled batch releases nothing, and the first batch keeps its drafts.
  assert.equal((await b.act('bulk-sms', { action: 'cancel-run', run_id: run.id })).statusCode, 404);
  assert.equal((await a.must('bulk-sms', { action: 'cancel-run', run_id: run.id })).cancelled, 3);
  assert.equal((await bulk.processDue(a.workspaceId, { now: t0 + 99999999 })).drafted, 0);
  const view = await a.read('bulk-sms', `&batch=${run.id}`);
  assert.equal(view.extra.runs[0].status, 'cancelled'); assert.equal(Number(view.extra.runs[0].blocked), 2);
  assert.deepEqual(view.extra.items.map((i) => i.status).sort(), ['blocked', 'blocked', 'skipped', 'skipped', 'skipped']);
  assert.equal((await b.read('bulk-sms')).extra.runs.length, 0);
  // A later run finishes when its last item is processed.
  const small = await a.must('bulk-sms', { action: 'create-run', name: 'One', body: 'Hello', contact_ids: [cs[4].id] });
  await bulk.processDue(a.workspaceId, { now: Date.now() + 60000 });
  assert.equal((await one('SELECT status FROM crm_bulk_sms_runs WHERE id=?', [small.id])).status, 'done');
  assert.equal(await bulk.ensureBulkSmsJobs({ now: Date.now() + 86400000 }), 0, 'nothing left to release');
});
