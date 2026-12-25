// Lane S1, DB-backed: migration 249, the Site Audit schedule, the end-to-end crawl job (extras, probes, trigger), the
// new-issue alert (in-app default, email opt-in), the share link, PDF and issue -> CRM task, per-page Core Web Vitals and
// the JavaScript-rendered check. Needs the test database (CI provides it); the pure parts live in s1.rules-extra.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { browserRequest, dbAvailable, resetTables, cookieFrom } from './helpers.js';
import { startFixtureSite } from './engines.fixture.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.PSI_API_KEY;
delete process.env.SMTP_HOST;

const ok = await dbAvailable();
await import('../src/jobs/index.js');
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick, enqueue } = await import('../src/jobs.js');
const { enqueueAuditSchedules } = await import('../src/jobs/schedule.js');
const { siteAuditDeps, finishCrawl } = await import('../src/jobs/site_audit.js');
const { alertDeps } = await import('../src/engines/audit-alerts.js');
const share = await import('../src/engines/audit-share.js');
const { auditReport } = await import('../src/engines/audit-report-data.js');
const { auditPdf } = await import('../src/engines/audit-pdf.js');
const { createAuditTask } = await import('../src/engines/audit-tasks.js');
const { extrasDeps } = await import('../src/jobs/site_audit_extras.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const { PLANS } = await import('../src/plans.js');

let site; let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); site = await startFixtureSite(); app = await buildApp({ logger: false }); });
after(async () => { await site.close(); await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

let n = 0;
async function workspace(plan = 'free') {
  n++;
  return (await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, ?)', [`W${n}`, `w-s1-${n}-${Date.now()}`, plan])).insertId;
}
async function project(workspaceId, settings = null, domain = 'x.test') {
  return (await q('INSERT INTO projects (workspace_id, name, domain, location_code, settings) VALUES (?, "P", ?, 2840, ?)', [workspaceId, domain, settings ? JSON.stringify(settings) : null])).insertId;
}
async function user(workspaceId, role = 'owner', email = `u${++n}@example.com`) {
  return (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?, ?, "x", ?, NOW())', [workspaceId, email, role])).insertId;
}
async function crawlWith(wsId, prId, { state = 'done', score = 80, pages = [], issues = [], summary = {}, at = new Date() } = {}) {
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled, page_limit, health_score, summary) VALUES (?, ?, ?, ?, ?, ?, 100, ?, ?)', [prId, wsId, state, at, at, pages.length, score, JSON.stringify({ home: 'https://x.test/', robotsTxt: 'present', sitemap: 'present', okPages: pages.length, counts: { error: 0, warning: 0, notice: 0 }, ...summary })]);
  for (const p of pages) await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, final_url, status, title, meta_description, h1_count, word_count, canonical, viewport, lang, structured_data, depth) VALUES (?, ?, ?, ?, 200, ?, "A meta description that is long enough to be useful and short enough to fit in the result snippet.", 1, 400, ?, 1, "en", 1, 0)', [c.insertId, p.url, p.url, p.url, p.title === undefined ? 'A Perfectly Fine Page Title' : p.title, p.url]);
  for (const [rule, sev, url, detail] of issues) await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES (?, ?, ?, ?, ?)', [c.insertId, rule, sev, url, detail || null]);
  return c.insertId;
}

test('migration 249 created its columns and tables', async () => {
  const cols = async (t) => (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', [t])).map((r) => r.c || r.COLUMN_NAME);
  assert.ok((await cols('crawl_pages')).includes('extra'));
  for (const c of ['trigger_kind', 'new_errors', 'new_warnings']) assert.ok((await cols('crawls')).includes(c), c);
  for (const t of ['crawl_external_checks', 'audit_share_links', 'audit_issue_tasks', 'audit_psi_pages']) assert.ok((await cols(t)).length > 3, t);
  assert.ok((await cols('audit_share_links')).includes('token_hash'));
  assert.ok(!(await cols('audit_share_links')).includes('token'), 'the plain token is never stored');
});

test('schedule: off for customers by default, weekly for internal, daily on request; recent crawls and live jobs are not doubled', async () => {
  const wsInternal = await workspace('internal'); const wsFree = await workspace('free');
  const pInternal = await project(wsInternal);
  const pFree = await project(wsFree);
  const pDaily = await project(wsFree, { audit_schedule: 'daily' }, 'd.test');
  const pWeekly = await project(wsFree, { audit_schedule: 'weekly' }, 'w.test');
  const pRecent = await project(wsFree, { audit_schedule: 'weekly' }, 'r.test');
  await crawlWith(wsFree, pRecent, { at: new Date(Date.now() - 2 * 86400000) });
  const pDailyDone = await project(wsFree, { audit_schedule: 'daily' }, 'dd.test');
  await crawlWith(wsFree, pDailyDone, { at: new Date(Date.now() - 30 * 3600000) });
  const first = await enqueueAuditSchedules();
  const queued = (await q('SELECT payload FROM jobs WHERE type = "site_audit" ORDER BY id')).map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload));
  const ids = queued.map((p) => p.projectId).sort((a, b) => a - b);
  assert.deepEqual(ids, [pInternal, pDaily, pWeekly, pDailyDone].sort((a, b) => a - b));
  assert.ok(queued.every((p) => p.trigger === 'scheduled'));
  assert.equal(first.enqueued, 4);
  assert.ok(!ids.includes(pFree) && !ids.includes(pRecent));
  const again = await enqueueAuditSchedules();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "site_audit"')).n), 4, 'a queued crawl is not queued twice');
  assert.equal(again.due, 4);
});

test('crawl job end to end: extras stored, probes seeded, scheduled trigger recorded, extra rules fire, outside-link probe never touches loopback', async () => {
  const ws = await workspace('internal'); const pr = await project(ws, null, `127.0.0.1:${new URL(site.base).port}`);
  siteAuditDeps.fetchImpl = globalThis.fetch;
  try {
    await enqueue('site_audit', { key: `audit:${pr}`, projectId: pr, pageLimit: 30, startUrl: `${site.base}/`, trigger: 'scheduled' }, { workspaceId: ws, dedupe: true });
    let crawl;
    for (let i = 0; i < 60 && !(crawl?.state === 'done'); i++) {
      await tick({ budgetMs: 20000, limit: 5 });
      crawl = await one('SELECT * FROM crawls WHERE project_id = ?', [pr]);
    }
    assert.equal(crawl.state, 'done');
    assert.equal(crawl.trigger_kind, 'scheduled');
    const about = await one('SELECT extra FROM crawl_pages WHERE crawl_id = ? AND url = ?', [crawl.id, `${site.base}/about`]);
    const extra = typeof about.extra === 'string' ? JSON.parse(about.extra) : about.extra;
    assert.equal(extra.v, 1);
    assert.equal(extra.ogTitle, false);
    const summary = typeof crawl.summary === 'string' ? JSON.parse(crawl.summary) : crawl.summary;
    assert.ok(summary.robotsStar && Array.isArray(summary.robotsStar.disallow));
    const rules = new Set((await q('SELECT DISTINCT rule_id FROM crawl_issues WHERE crawl_id = ?', [crawl.id])).map((r) => r.rule_id));
    for (const id of ['og_missing', 'twitter_card_missing', 'title_missing', 'thin_content']) assert.ok(rules.has(id), `${id} in ${[...rules]}`);
    const probes = await q('SELECT url, state, error FROM crawl_external_checks WHERE crawl_id = ?', [crawl.id]);
    assert.ok(probes.length >= 1, 'outside links and images were queued');
    assert.ok(probes.every((p) => p.state === 'done'));
    assert.ok(probes.filter((p) => p.url.startsWith('http://127.0.0.1')).every((p) => /^blocked/.test(p.error || '')), 'loopback targets are refused, not requested');
    assert.ok(!rules.has('broken_image'), 'a refused probe is not a broken image');
  } finally { siteAuditDeps.fetchImpl = undefined; }
});

test('new-issue alert: in-app to owners and admins by default, no email; email only when the project opted in; nothing when nothing is new', async () => {
  const ws = await workspace('free'); const pr = await project(ws);
  const owner = await user(ws, 'owner', 'owner@s1.test'); const admin = await user(ws, 'admin', 'admin@s1.test'); const member = await user(ws, 'member', 'member@s1.test');
  const sent = [];
  const realMailer = alertDeps.mailer;
  alertDeps.mailer = async (m) => { sent.push(m); return { sent: true }; };
  try {
    await crawlWith(ws, pr, { score: 100, at: new Date(Date.now() - 86400000) }); // previous: clean
    const bad = await crawlWith(ws, pr, { state: 'running', pages: [{ url: 'https://x.test/', title: null }] }); // title missing = new error
    const r1 = await finishCrawl(bad);
    assert.ok(r1.alert.counts.error >= 1);
    const rows = await q('SELECT user_id, kind, title, url FROM crm_notifications WHERE project_id = ?', [pr]);
    assert.deepEqual(rows.map((r) => r.user_id).sort(), [owner, admin].sort());
    assert.ok(rows.every((r) => r.kind === 'report_alert' && /new error/.test(r.title) && r.url.includes('tab=compare')));
    assert.ok(!rows.some((r) => r.user_id === member));
    assert.equal(sent.length, 0, 'email is off by default');
    const saved = await one('SELECT new_errors FROM crawls WHERE id = ?', [bad]);
    assert.ok(Number(saved.new_errors) >= 1);

    await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify({ audit_email: true }), pr]);
    const bad2 = await crawlWith(ws, pr, { state: 'running', pages: [{ url: 'https://x.test/', title: null }, { url: 'https://x.test/b', title: null }] });
    await finishCrawl(bad2);
    // the second crawl has the same title error on the home page (not new) plus one new page error
    assert.equal(sent.length, 2, 'opted-in project emails the owner and the admin only');
    assert.deepEqual(sent.map((m) => m.to).sort(), ['admin@s1.test', 'owner@s1.test']);
    assert.ok(sent.every((m) => /Open the audit/.test(m.text)));

    const same = await crawlWith(ws, pr, { state: 'running', pages: [{ url: 'https://x.test/', title: null }, { url: 'https://x.test/b', title: null }] });
    const before = (await one('SELECT COUNT(*) AS n FROM crm_notifications')).n;
    const r3 = await finishCrawl(same);
    assert.equal(r3.alert.counts.error, 0);
    assert.equal((await one('SELECT COUNT(*) AS n FROM crm_notifications')).n, before, 'no new issues, no alert');
  } finally { alertDeps.mailer = realMailer; }
});

test('share link: token shown once, only its hash stored, revocable, replaced links die, other workspaces cannot revoke', async () => {
  const ws = await workspace(); const other = await workspace(); const pr = await project(ws);
  const a = await share.createAuditShare(ws, pr, null);
  assert.match(a.token, /^[A-Za-z0-9_-]{43}$/);
  const dump = JSON.stringify(await q('SELECT * FROM audit_share_links'));
  assert.ok(!dump.includes(a.token), 'the plain token is not in the table');
  assert.ok(dump.includes(share.hashToken(a.token)));
  const hit = await share.resolveAuditShare(a.token);
  assert.equal(hit.project_id, pr);
  assert.equal(Number((await one('SELECT views FROM audit_share_links WHERE id = ?', [a.id])).views), 1);
  assert.equal(await share.resolveAuditShare('x'.repeat(43)), null);
  assert.equal(await share.resolveAuditShare('short'), null);
  assert.equal(await share.revokeAuditShare(other, pr), 0, 'a different workspace revokes nothing');
  assert.ok(await share.resolveAuditShare(a.token));
  const b = await share.createAuditShare(ws, pr, null);
  assert.equal(await share.resolveAuditShare(a.token), null, 'creating a new link revokes the old one');
  assert.ok(await share.resolveAuditShare(b.token));
  assert.equal(await share.revokeAuditShare(ws, pr), 1);
  assert.equal(await share.resolveAuditShare(b.token), null);
});

test('report data and PDF come from the latest finished crawl and stay inside the workspace', async () => {
  const ws = await workspace(); const other = await workspace(); const pr = await project(ws);
  await crawlWith(ws, pr, { score: 70, at: new Date(Date.now() - 86400000), issues: [['thin_content', 'warning', 'https://x.test/a']] });
  await crawlWith(ws, pr, { score: 88, issues: [['title_missing', 'error', 'https://x.test/'], ['thin_content', 'warning', 'https://x.test/a'], ['thin_content', 'warning', 'https://x.test/b']] });
  const rep = await auditReport(ws, pr);
  assert.equal(rep.crawl.score, 88);
  assert.equal(rep.groups[0].ruleId, 'title_missing', 'errors first');
  assert.equal(rep.groups.find((g) => g.ruleId === 'thin_content').count, 2);
  assert.equal(rep.history.length, 2);
  assert.equal(await auditReport(other, pr), null, 'another workspace gets nothing');
  const pdf = await auditPdf(rep);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('HTTP: owner creates a link on the Site Audit page, the public page and PDF open without a login, revoke kills both', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 's1@example.com', password: 'longenough123', name: 'S', workspace: 'S Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  const pr = await one('SELECT * FROM projects');
  await crawlWith(pr.workspace_id, pr.id, { issues: [['title_missing', 'error', 'https://acmeroofing.example/']], pages: [{ url: 'https://acmeroofing.example/' }] });
  const create = await browserRequest(app, { method: 'POST', url: '/seo/site-audit', headers: { cookie }, payload: { project: String(pr.id), action: 'share_create', run: '1' } });
  assert.equal(create.statusCode, 200);
  const m = /\/share\/site-audit\/([A-Za-z0-9_-]{43})/.exec(create.body);
  assert.ok(m, 'the link is shown once in the page');
  const pub = await app.inject({ method: 'GET', url: `/share/site-audit/${m[1]}` });
  assert.equal(pub.statusCode, 200);
  assert.match(pub.headers['x-robots-tag'], /noindex/);
  assert.match(pub.body, /Site Audit: acmeroofing.example/);
  assert.match(pub.body, /Download PDF/);
  const pdf = await app.inject({ method: 'GET', url: `/share/site-audit/${m[1]}/pdf` });
  assert.equal(pdf.statusCode, 200);
  assert.match(pdf.headers['content-type'], /application\/pdf/);
  assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const mine = await browserRequest(app, { method: 'GET', url: `/x/audit/pdf?project=${pr.id}`, headers: { cookie } });
  assert.equal(mine.statusCode, 200);
  assert.match(mine.headers['content-disposition'], /attachment; filename="site-audit-acmeroofing.example\.pdf"/);
  const anon = await app.inject({ method: 'GET', url: `/x/audit/pdf?project=${pr.id}` });
  assert.notEqual(anon.statusCode, 200, 'the signed-in PDF needs a login');
  const revoke = await browserRequest(app, { method: 'POST', url: '/seo/site-audit', headers: { cookie }, payload: { project: String(pr.id), action: 'share_revoke', run: '1' } });
  assert.equal(revoke.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/share/site-audit/${m[1]}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/share/site-audit/${m[1]}/pdf` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/share/site-audit/not-a-token' })).statusCode, 404);
});

test('issue -> CRM task: one open task per issue, archived internal contact, completed tasks can be re-raised, other workspaces refused', async () => {
  const ws = await workspace('pro'); const other = await workspace('pro'); const pr = await project(ws); const otherPr = await project(other, null, 'o.test');
  const uid = await user(ws, 'owner');
  await crawlWith(ws, pr, { issues: [['title_missing', 'error', 'https://x.test/a'], ['title_missing', 'error', 'https://x.test/b'], ['mixed_content', 'error', 'https://x.test/c', '2 resource(s)']] });
  const scope = { workspaceId: ws, projectId: pr, userId: uid };
  const a = await createAuditTask(scope, { ruleId: 'title_missing' });
  assert.equal(a.existing, false);
  const task = await one('SELECT * FROM crm_tasks WHERE id = ?', [a.taskId]);
  assert.equal(task.workspace_id, ws); assert.equal(task.project_id, pr);
  assert.match(task.title, /^Fix: Title missing/);
  assert.match(task.description, /https:\/\/x\.test\/a/);
  assert.match(task.description, /https:\/\/x\.test\/b/);
  assert.equal(task.priority, 'high');
  const contact = await one('SELECT * FROM crm_contacts WHERE id = ?', [task.contact_id]);
  assert.equal(contact.source, 'seo_audit');
  assert.ok(contact.archived_at, 'the carrier contact is archived, so it never shows as a lead');
  const again = await createAuditTask(scope, { ruleId: 'title_missing' });
  assert.deepEqual([again.existing, again.taskId], [true, a.taskId]);
  const onePage = await createAuditTask(scope, { ruleId: 'title_missing', url: 'https://x.test/a' });
  assert.equal(onePage.existing, false, 'a per-URL task is separate from the whole-rule task');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id = ?', [pr])).n), 1, 'one carrier contact per project');
  await q('UPDATE crm_tasks SET completed_at = NOW() WHERE id = ?', [a.taskId]);
  const reraised = await createAuditTask(scope, { ruleId: 'title_missing' });
  assert.equal(reraised.existing, false);
  assert.notEqual(reraised.taskId, a.taskId);
  await assert.rejects(() => createAuditTask(scope, { ruleId: 'nope' }), /Unknown audit rule/);
  await assert.rejects(() => createAuditTask(scope, { ruleId: 'h1_missing' }), /not in the latest crawl/);
  await assert.rejects(() => createAuditTask({ workspaceId: other, projectId: otherPr, userId: null }, { ruleId: 'title_missing' }), /No finished crawl/);
});

test('Site Audit page: settings save for owners only, task button state, panel on the overview', async () => {
  const ws = await workspace('internal'); const pr = await project(ws); const uid = await user(ws, 'owner');
  await crawlWith(ws, pr, { issues: [['title_missing', 'error', 'https://x.test/a']], pages: [{ url: 'https://x.test/' }] });
  const handler = getTool('seo/site-audit').handler;
  const mk = (query, role = 'owner') => ({ req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: uid, role }, workspace: { id: ws, plan: 'internal' }, plan: PLANS.internal, project: null, projects: [], input: { domain: 'x.test', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: '', include: '', run: query.run === '1', ...(query.tab ? { tab: query.tab } : {}) }, dfs: { calls: [], call: async () => { throw new Error('no paid call expected'); }, items: () => [], isConfigured: () => true }, log: { info() {}, error() {} } });
  const withProject = async (query, role) => { const c = mk(query, role); c.project = await one('SELECT * FROM projects WHERE id = ?', [pr]); c.projects = [c.project]; return handler(c); };
  const refused = await withProject({ run: '1', action: 'audit_settings', schedule: 'daily', email: 'on' }, 'member');
  assert.match(refused.flash, /Only owners and admins/);
  const sj = async () => { const v = (await one('SELECT settings FROM projects WHERE id = ?', [pr])).settings; return typeof v === 'string' ? JSON.parse(v) : (v || {}); };
  assert.equal((await sj()).audit_schedule, undefined);
  const saved = await withProject({ run: '1', action: 'audit_settings', schedule: 'daily', email: 'on', js_render: 'on' });
  assert.match(saved.flash, /re-crawl daily, email alerts on, JavaScript-rendered check available/);
  const s = await sj();
  assert.deepEqual([s.audit_schedule, s.audit_email, s.audit_js_render], ['daily', true, true]);
  const bad = await withProject({ run: '1', action: 'audit_settings', schedule: 'hourly' });
  assert.match(bad.flash, /Choose off, daily or weekly/);
  const off = await withProject({ run: '1', action: 'audit_settings', schedule: 'off' });
  const s2 = await sj();
  assert.deepEqual([s2.audit_schedule, s2.audit_email, s2.audit_js_render], ['off', false, false], 'unchecked boxes turn the options off');
  assert.ok(off.extra.auditPanel);
  assert.equal(off.extra.auditPanel.schedule, 'off');
  const task = await withProject({ run: '1', action: 'audit_task', rule: 'title_missing' });
  assert.match(task.flash, /Task #\d+ created in CRM > Tasks/);
  const view = await withProject({});
  assert.equal(view.extra.canTask, true);
  const g = view.extra.groups.error.find((x) => x.id === 'title_missing');
  assert.ok(g.taskId, 'the Issues group carries the open task id');
});

test('per-page Core Web Vitals: nothing runs on load, Run queues a job, the job stores two calls per page', async () => {
  const ws = await workspace('internal'); const pr = await project(ws); const uid = await user(ws, 'owner');
  const urls = ['https://x.test/', 'https://x.test/a'];
  await crawlWith(ws, pr, { pages: urls.map((url) => ({ url })) });
  const handler = getTool('seo/site-audit').handler;
  const mk = async (query) => { const project = await one('SELECT * FROM projects WHERE id = ?', [pr]); return { req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: uid, role: 'owner' }, workspace: { id: ws, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], input: { domain: 'x.test', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: 'vitals', include: '', run: query.run === '1' }, dfs: { call: async () => { throw new Error('no paid call'); }, items: () => [], isConfigured: () => true }, log: { info() {}, error() {} } }; };
  process.env.PSI_API_KEY = 'test-key';
  let hits = 0;
  extrasDeps.psiFetch = async (url) => { hits++; return { ok: true, status: 200, json: async () => ({ id: new URL(url).searchParams.get('url'), loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2100, category: 'FAST' } } }, lighthouseResult: { categories: { performance: { score: 0.91 } }, audits: {} } }) }; };
  try {
    const idle = await handler(await mk({ tab: 'vitals' }));
    assert.equal(hits, 0);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "site_audit_psi"')).n), 0, 'page load queues nothing');
    assert.ok(idle.actions.some((a) => /per-page Core Web Vitals \(4 calls, free\)/.test(a.label)));
    const ran = await handler(await mk({ tab: 'vitals', action: 'psi_pages', run: '1', sample: '2' }));
    assert.match(ran.flash, /Queued PageSpeed Insights for 2 page\(s\), 4 calls/);
    for (let i = 0; i < 5; i++) await tick({ budgetMs: 20000, limit: 5 });
    assert.equal(hits, 4);
    const rows = await q('SELECT url, strategy, error FROM audit_psi_pages ORDER BY id');
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => !r.error));
    const after = await handler(await mk({ tab: 'vitals' }));
    const t = after.tables.find((x) => /Core Web Vitals by page/.test(x.title));
    assert.equal(t.rows.length, 2);
    assert.match(t.rows[0].mobileLcp, /2100 ms \(good\)/);
  } finally { delete process.env.PSI_API_KEY; extrasDeps.psiFetch = undefined; }
});

test('JavaScript-rendered check: only offered when the setting is on, queued as a job, findings added to Issues and the score recomputed', async () => {
  const ws = await workspace('internal'); const pr = await project(ws, { audit_js_render: true }); const uid = await user(ws, 'owner');
  const urls = ['https://x.test/', 'https://x.test/a', 'https://x.test/b'];
  const crawlId = await crawlWith(ws, pr, { score: 100, pages: urls.map((url) => ({ url })), summary: { okPages: 3 } });
  const calls = [];
  const realClient = extrasDeps.dfsClient;
  extrasDeps.dfsClient = () => ({ call: async (endpoint, task) => { calls.push({ endpoint, js: task.enable_javascript }); return { result: [{ items: [{ meta: { content: { plain_text_word_count: task.enable_javascript ? 500 : 30 }, internal_links_count: task.enable_javascript ? 40 : 3, htags: { h1: ['a'] } } }] }], cost: 0.004, cached: false }; }, items: () => [], isConfigured: () => true });
  try {
    const handler = getTool('seo/site-audit').handler;
    const project = await one('SELECT * FROM projects WHERE id = ?', [pr]);
    const c = (query) => ({ req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: uid, role: 'owner' }, workspace: { id: ws, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], input: { domain: 'x.test', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: 'js', include: '', run: query.run === '1' }, dfs: { call: async () => { throw new Error('page handler must not call DataForSEO directly when the setting is on'); }, items: () => [], isConfigured: () => true }, log: { info() {}, error() {} } });
    const idle = await handler(c({ tab: 'js' }));
    assert.match(idle.kpis[0].sub, /up to 25 pages/);
    assert.equal(calls.length, 0, 'no paid call on load');
    const ran = await handler(c({ tab: 'js', action: 'js', run: '1', sample: '3' }));
    assert.match(ran.flash, /Queued a JavaScript-rendered check of 3 page\(s\)/);
    assert.equal(calls.length, 0, 'queued, not run inline');
    for (let i = 0; i < 3; i++) await tick({ budgetMs: 20000, limit: 5 });
    assert.equal(calls.length, 6, 'two renders per page');
    const issues = await q('SELECT rule_id FROM crawl_issues WHERE crawl_id = ?', [crawlId]);
    assert.ok(issues.some((i) => i.rule_id === 'js_content_hidden'));
    assert.ok(issues.some((i) => i.rule_id === 'js_links_hidden'));
    const score = Number((await one('SELECT health_score FROM crawls WHERE id = ?', [crawlId])).health_score);
    assert.ok(score < 100, `score recomputed from stored issues: ${score}`);
    const probe = await one('SELECT cost_usd FROM audit_probes WHERE crawl_id = ? AND kind = "js_impact"', [crawlId]);
    assert.ok(Number(probe.cost_usd) > 0);
  } finally { extrasDeps.dfsClient = realClient; }
});
