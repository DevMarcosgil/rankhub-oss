// SEO lane S4 (migration 252): server PDF / Excel, expiring hashed share links for reports and tool views, report email
// attachment, and the Looker Studio connector endpoints. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { browserRequest, dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.SMTP_HOST;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const reportJob = await import('../src/jobs/report_email.js');
const { tick, enqueue } = await import('../src/jobs.js');
const { hashViewToken } = await import('../src/engines/view-share.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function account(email = 's4@example.com') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'S', workspace: `S4 ${email}` } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  const project = await one('SELECT * FROM projects WHERE workspace_id = (SELECT id FROM workspaces WHERE name = ?)', [`S4 ${email}`]);
  const ws = await one('SELECT id FROM workspaces WHERE name = ?', [`S4 ${email}`]);
  return { cookie, project, ws };
}
const mkReport = async (a, name = 'Monthly for CRR') => {
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, share_token_hash, schedule) VALUES (?, ?, ?, ?, ?, SHA2(?, 256), "none")', [a.ws.id, a.project.id, name, JSON.stringify(['seo/dashboard', 'ai/visibility']), 'legacytoken'.padEnd(48, 'x'), 'legacytoken'.padEnd(48, 'x')]);
  return one('SELECT * FROM reports WHERE name = ? AND workspace_id = ?', [name, a.ws.id]);
};
const linkFrom = (body) => { const m = /value="https?:\/\/[^"]*?(\/share\/view\/[A-Za-z0-9_-]{43})"/.exec(body); assert.ok(m, 'the page shows the link once'); return m[1]; };

test('report: PDF and Excel come from the server, signed in and through the legacy share token', async () => {
  const a = await account(); const r = await mkReport(a);
  let res = await app.inject({ method: 'GET', url: `/reports/export/${r.id}?format=pdf`, headers: { cookie: a.cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /application\/pdf/);
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  res = await app.inject({ method: 'GET', url: `/reports/export/${r.id}?format=xlsx`, headers: { cookie: a.cookie } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.rawPayload.subarray(0, 2).toString(), 'PK');
  res = await app.inject({ method: 'GET', url: `/reports/share/${r.share_token}/pdf` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await app.inject({ method: 'GET', url: '/reports/share/nope/pdf' })).statusCode, 404);
  // Another workspace cannot export it.
  const b = await account('other@example.com');
  assert.equal((await app.inject({ method: 'GET', url: `/reports/export/${r.id}?format=pdf`, headers: { cookie: b.cookie } })).statusCode, 404);
});

test('report share link: shown once, only a hash stored, public page + PDF + CSV + XLSX work, revoke and expiry both give 404', async () => {
  const a = await account(); const r = await mkReport(a);
  const res = await browserRequest(app, { method: 'POST', url: `/x/shares/report/${r.id}`, headers: { cookie: a.cookie }, payload: { days: '7' } });
  assert.equal(res.statusCode, 200);
  const path = linkFrom(res.body);
  const token = path.split('/').pop();
  const row = await one('SELECT * FROM view_share_links');
  assert.equal(row.token_hash, hashViewToken(token));
  assert.equal(row.token_hint, token.slice(-6));
  assert.ok(!JSON.stringify(row).includes(token), 'the plain token is not stored');
  assert.equal(row.workspace_id, a.ws.id);
  const days = (new Date(row.expires_at) - Date.now()) / 86400000;
  assert.ok(days > 6 && days < 8, `expires in ~7 days, got ${days}`);

  const page = await app.inject({ method: 'GET', url: path });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Monthly for CRR/);
  assert.match(page.body, /Nothing on this page runs a tool or spends anything/);
  assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');
  for (const [ext, magic] of [['pdf', '%PDF-'], ['xlsx', 'PK'], ['csv', 'Monthly']]) {
    const f = await app.inject({ method: 'GET', url: `${path}/${ext}` });
    assert.equal(f.statusCode, 200, ext);
    assert.ok(f.rawPayload.subarray(0, magic.length).toString().startsWith(magic) || f.body.includes(magic), ext);
  }
  assert.equal(Number((await one('SELECT views FROM view_share_links')).views), 1, 'downloads do not count as views');

  // The My Reports page lists it by fingerprint, never by token, with a revoke button.
  const mine = await app.inject({ method: 'GET', url: '/reports/my-reports', headers: { cookie: a.cookie } });
  assert.match(mine.body, new RegExp(`…${token.slice(-6)}`));
  assert.ok(!mine.body.includes(token));

  // expiry
  await q('UPDATE view_share_links SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE)');
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404);
  await q('UPDATE view_share_links SET expires_at = DATE_ADD(NOW(), INTERVAL 1 DAY)');
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 200);
  // revoke
  const id = (await one('SELECT id FROM view_share_links')).id;
  const rv = await browserRequest(app, { method: 'POST', url: `/x/shares/${id}/revoke`, headers: { cookie: a.cookie }, payload: {} });
  assert.equal(rv.statusCode, 302);
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `${path}/pdf` })).statusCode, 404);
  // malformed / unknown tokens answer the same 404
  assert.equal((await app.inject({ method: 'GET', url: '/share/view/short' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/share/view/${'a'.repeat(43)}` })).statusCode, 404);
});

test('a share link of another workspace cannot be created or revoked from this one', async () => {
  const a = await account(); const b = await account('other@example.com');
  const r = await mkReport(a);
  const res = await browserRequest(app, { method: 'POST', url: `/x/shares/report/${r.id}`, headers: { cookie: b.cookie }, payload: {} });
  assert.equal(res.statusCode, 404);
  const mine = await browserRequest(app, { method: 'POST', url: `/x/shares/report/${r.id}`, headers: { cookie: a.cookie }, payload: {} });
  assert.equal(mine.statusCode, 200);
  const id = (await one('SELECT id FROM view_share_links')).id;
  await browserRequest(app, { method: 'POST', url: `/x/shares/${id}/revoke`, headers: { cookie: b.cookie }, payload: {} });
  assert.equal((await one('SELECT revoked_at FROM view_share_links')).revoked_at, null, 'b cannot revoke a');
});

test('tool page: ?format=pdf and ?format=xlsx are server files; Share stores a snapshot and the public copy makes no tool call', async () => {
  const a = await account();
  let res = await app.inject({ method: 'GET', url: `/seo/dashboard?project=${a.project.id}&format=pdf`, headers: { cookie: a.cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /application\/pdf/);
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  res = await app.inject({ method: 'GET', url: `/seo/dashboard?project=${a.project.id}`, headers: { cookie: a.cookie } });
  assert.match(res.body, /Export to PDF/);
  assert.match(res.body, /name="share_view" value="1"/);

  res = await browserRequest(app, { method: 'POST', url: '/seo/dashboard', headers: { cookie: a.cookie }, payload: { project: String(a.project.id), share_view: '1', days: '30' } });
  assert.equal(res.statusCode, 200);
  const path = linkFrom(res.body);
  const row = await one('SELECT kind, ref, snapshot FROM view_share_links');
  assert.equal(row.kind, 'tool'); assert.equal(row.ref, 'seo/dashboard');
  const jobsBefore = Number((await one('SELECT COUNT(*) AS n FROM jobs')).n);
  const spendBefore = await one('SELECT COUNT(*) AS n FROM api_cache');
  const page = await app.inject({ method: 'GET', url: path });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Dashboard/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), jobsBefore, 'opening a link enqueues nothing');
  assert.equal((await one('SELECT COUNT(*) AS n FROM api_cache')).n, spendBefore.n, 'and caches/fetches nothing');
  const snap = JSON.parse(row.snapshot);
  assert.equal(snap.sections.length, 1);
  assert.ok(snap.sections.every((x) => x.source == null || x.source.cost == null), 'no spend figure travels in a snapshot');
});

test('business-app pages and non-admin logins cannot create a tool share link', async () => {
  const a = await account();
  // CRM pages hold customer and money data: no link, an honest message instead.
  const crm = await browserRequest(app, { method: 'POST', url: '/crm/leads', headers: { cookie: a.cookie }, payload: { project: String(a.project.id), share_view: '1' } });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM view_share_links')).n), 0);
  assert.ok([200, 302, 403, 404].includes(crm.statusCode));
  // a member (non-admin) is refused
  await q('UPDATE users SET role = "member" WHERE email = "s4@example.com"');
  const res = await browserRequest(app, { method: 'POST', url: '/seo/dashboard', headers: { cookie: a.cookie }, payload: { project: String(a.project.id), share_view: '1' } });
  assert.ok(!/share\/view\//.test(res.body));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM view_share_links')).n), 0);
});

test('report_email attaches a real PDF and still sends only when a recipient and SMTP exist (off by default)', async () => {
  const a = await account();
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient) VALUES (?, ?, "Weekly", ?, "tok", "weekly", "c@example.com")', [a.ws.id, a.project.id, JSON.stringify(['seo/dashboard'])]);
  const report = await one('SELECT * FROM reports');
  await enqueue('report_email', { key: `report:${report.id}`, reportId: report.id }, { workspaceId: a.ws.id });
  let s = await tick();
  assert.equal(s.requeued, 1);
  const pl = (await one('SELECT payload FROM jobs')).payload;
  assert.match((typeof pl === 'string' ? JSON.parse(pl) : pl).last.reason, /SMTP_HOST/, 'no SMTP: nothing is sent');
  const sent = [];
  reportJob.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  await q('UPDATE jobs SET run_after = NOW()');
  s = await tick();
  reportJob.deps.mail = undefined;
  assert.equal(sent.length, 1);
  assert.match(sent[0].html, /Weekly/);
  assert.equal(sent[0].attachments.length, 1);
  assert.match(sent[0].attachments[0].filename, /\.pdf$/);
  assert.equal(sent[0].attachments[0].contentType, 'application/pdf');
  assert.equal(Buffer.from(sent[0].attachments[0].content).subarray(0, 5).toString(), '%PDF-');
});

test('Looker Studio endpoints: key auth, tenant scope, date range, field subset, paging, read-only', async () => {
  const a = await account(); const b = await account('other@example.com');
  const { createKey } = await import('../src/api/keys.js');
  const user = await one('SELECT id FROM users WHERE email = "s4@example.com"');
  const ro = await createKey({ workspaceId: a.ws.id, userId: user.id, name: 'looker', scopes: ['read'], expiresDays: 30 });
  const H = { authorization: `Bearer ${ro.raw}` };
  const kw = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair richmond ky", 2840, "desktop", 320)', [a.project.id]);
  for (let i = 0; i < 5; i++) await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url) VALUES (?, DATE_SUB(CURDATE(), INTERVAL ? DAY), ?, "roof repair richmond ky", 2840, "desktop", ?, "https://acmeroofing.example/")', [a.project.id, i, kw.insertId, i + 3]);
  const otherKw = await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "secret")', [b.project.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position) VALUES (?, CURDATE(), ?, "secret", 1)', [b.project.id, otherKw.insertId]);

  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/looker/datasets' })).statusCode, 401);
  const ds = (await app.inject({ method: 'GET', url: '/api/v1/looker/datasets', headers: H })).json();
  assert.deepEqual(ds.datasets.map((d) => d.id), ['rankings', 'site_audit', 'ai_visibility', 'backlink_domains']);
  assert.ok(ds.datasets.every((d) => d.cost_usd === 0));
  const sc = (await app.inject({ method: 'GET', url: '/api/v1/looker/schema?dataset=rankings', headers: H })).json();
  assert.equal(sc.schema[0].name, 'date'); assert.equal(sc.schema[0].semantics.semanticType, 'YEAR_MONTH_DAY');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/looker/schema?dataset=nope', headers: H })).statusCode, 404);

  let d = (await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${a.project.id}&fields=date,keyword,position`, headers: H })).json();
  assert.equal(d.rows.length, 5);
  assert.deepEqual(d.schema.map((f) => f.name), ['date', 'keyword', 'position']);
  assert.match(d.rows[0][0], /^\d{8}$/);
  assert.equal(d.next_offset, null);
  assert.ok(d.rows.every((r) => r[1] === 'roof repair richmond ky'), 'no row from the other workspace');
  // paging
  d = (await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${a.project.id}&limit=2`, headers: H })).json();
  assert.equal(d.rows.length, 2); assert.equal(d.next_offset, 2);
  d = (await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${a.project.id}&limit=2&offset=4`, headers: H })).json();
  assert.equal(d.rows.length, 1); assert.equal(d.next_offset, null);
  // date range
  const day = new Date().toISOString().slice(0, 10);
  d = (await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${a.project.id}&start=${day}&end=${day}`, headers: H })).json();
  assert.equal(d.rows.length, 1);
  // the other workspace's project, an unknown field and a bad range are refused
  const foreign = await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${b.project.id}`, headers: H });
  assert.equal(foreign.statusCode, 404, foreign.body); // the app-wide project guard refuses a project of another workspace
  assert.ok(!foreign.body.includes('secret'));
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${a.project.id}&fields=nope`, headers: H })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=rankings&project=${a.project.id}&start=2026-10-10&end=2026-10-01`, headers: H })).statusCode, 400);
  // read-only: no write verb exists
  assert.ok([403, 404].includes((await app.inject({ method: 'POST', url: '/api/v1/looker/data', headers: H, payload: {} })).statusCode), 'a read key cannot write, and there is no write route');
  // other datasets answer from stored rows
  await q('INSERT INTO crawls (project_id, workspace_id, state, finished_at, pages_crawled, health_score, summary) VALUES (?, ?, "done", NOW(), 40, 82.5, ?)', [a.project.id, a.ws.id, JSON.stringify({ counts: { error: 2, warning: 5, notice: 9 } })]);
  d = (await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=site_audit&project=${a.project.id}`, headers: H })).json();
  assert.equal(d.rows.length, 1);
  const names = d.schema.map((f) => f.name);
  assert.equal(d.rows[0][names.indexOf('errors')], 2); assert.equal(d.rows[0][names.indexOf('health_score')], 82.5);
  for (const id of ['ai_visibility', 'backlink_domains']) assert.equal((await app.inject({ method: 'GET', url: `/api/v1/looker/data?dataset=${id}&project=${a.project.id}`, headers: H })).statusCode, 200);
  // report PDF over the API
  const r = await mkReport(a);
  const pdf = await app.inject({ method: 'GET', url: `/api/v1/reports/${r.id}/export.pdf`, headers: H });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
});
