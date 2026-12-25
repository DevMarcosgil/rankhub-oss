// SEO lane S5: Site Audit "send to a webhook". Off until an endpoint exists, owner/admin only, signed body, SSRF guard
// on the URL, one queued delivery per active endpoint, retry and failure rows, tenant scoping, and the page wiring.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { browserRequest, dbAvailable, resetTables, cookieFrom } from './helpers.js';

const ok = await dbAvailable();
await import('../src/jobs/index.js');
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const hooks = await import('../src/engines/audit-webhooks.js');
const { signBody, verifySignature } = await import('../src/crm/webhooks.js');
const { PLANS } = await import('../src/plans.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

let n = 0;
async function workspace(plan = 'internal') { n++; return (await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, ?)', [`W${n}`, `w-s5-${n}-${Date.now()}`, plan])).insertId; }
async function project(ws, domain = 'x.test') { return (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "P", ?, 2840)', [ws, domain])).insertId; }
async function user(ws, role = 'owner') { return (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?, ?, "x", ?, NOW())', [ws, `u${++n}@example.com`, role])).insertId; }
async function crawlWith(ws, pr, issues) {
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled, page_limit, health_score) VALUES (?, ?, "done", NOW(), NOW(), 3, 100, 80)', [pr, ws]);
  for (const [rule, sev, url, detail] of issues) await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES (?, ?, ?, ?, ?)', [c.insertId, rule, sev, url, detail || null]);
  return c.insertId;
}
const ISSUES = [['title_missing', 'error', 'https://x.test/a'], ['title_missing', 'error', 'https://x.test/b'], ['mixed_content', 'error', 'https://x.test/c', '2 resource(s)']];
const jobs = () => q('SELECT id, payload, workspace_id FROM jobs WHERE type = "audit_webhook_deliver" ORDER BY id');
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

test('endpoints: URL guard, one-time secret, hint only afterwards, limit, tenant scope', async () => {
  const ws = await workspace(); const other = await workspace(); const pr = await project(ws); const otherPr = await project(other, 'o.test');
  const scope = { workspaceId: ws, projectId: pr, userId: null };
  for (const url of ['http://127.0.0.1/hook', 'https://localhost/hook', 'https://user:pw@hooks.example.com/x', 'http://169.254.169.254/latest', 'ftp://example.com/x', 'not a url', 'http://[::1]/x']) {
    await assert.rejects(() => hooks.createEndpoint(scope, { url }), (e) => e.status === 400, url);
  }
  assert.equal((await hooks.listEndpoints(scope)).length, 0);
  const made = await hooks.createEndpoint(scope, { name: 'Zapier', url: 'https://hooks.zapier.com/hooks/catch/1/abc/' });
  assert.match(made.secret, /^[0-9a-f]{64}$/);
  const list = await hooks.listEndpoints(scope);
  assert.equal(list.length, 1);
  assert.equal(list[0].hint, made.secret.slice(-6));
  assert.ok(!JSON.stringify(list).includes(made.secret), 'the secret is never listed');
  for (let i = 0; i < hooks.MAX_ENDPOINTS - 1; i++) await hooks.createEndpoint(scope, { url: `https://h${i}.example.com/x` });
  await assert.rejects(() => hooks.createEndpoint(scope, { url: 'https://one-more.example.com/x' }), /up to 5/);
  // another workspace's project can neither see nor change them
  assert.equal((await hooks.listEndpoints({ workspaceId: other, projectId: otherPr })).length, 0);
  await assert.rejects(() => hooks.setActive({ workspaceId: other, projectId: otherPr }, made.id, false), /not found/);
  await assert.rejects(() => hooks.rotateSecret({ workspaceId: other, projectId: otherPr }, made.id), /not found/);
  await assert.rejects(() => hooks.removeEndpoint({ workspaceId: other, projectId: otherPr }, made.id), /not found/);
  await assert.rejects(() => hooks.sendTest({ workspaceId: other, projectId: otherPr }, made.id), /not found/);
  const rot = await hooks.rotateSecret(scope, made.id);
  assert.notEqual(rot.secret, made.secret);
  assert.equal((await one('SELECT secret FROM audit_webhook_endpoints WHERE id = ?', [made.id])).secret, rot.secret);
});

test('default off: nothing to send to means a clear refusal and no job; inactive endpoints get nothing', async () => {
  const ws = await workspace(); const pr = await project(ws);
  await crawlWith(ws, pr, ISSUES);
  const scope = { workspaceId: ws, projectId: pr, userId: null };
  await assert.rejects(() => hooks.sendIssue(scope, { ruleId: 'title_missing' }), /No active webhook/);
  const e = await hooks.createEndpoint(scope, { url: 'https://hooks.example.com/a' });
  await hooks.setActive(scope, e.id, false);
  await assert.rejects(() => hooks.sendIssue(scope, { ruleId: 'title_missing' }), /No active webhook/);
  assert.equal((await jobs()).length, 0);
});

test('sendIssue queues one signed delivery per active endpoint with a card-ready body; a double click is one delivery', async () => {
  const ws = await workspace(); const pr = await project(ws); const other = await workspace(); const otherPr = await project(other, 'o.test');
  const crawlId = await crawlWith(ws, pr, ISSUES);
  const scope = { workspaceId: ws, projectId: pr, userId: null };
  const a = await hooks.createEndpoint(scope, { name: 'Zapier', url: 'https://hooks.example.com/a' });
  const b = await hooks.createEndpoint(scope, { name: 'Trello', url: 'https://hooks.example.com/b' });
  const off = await hooks.createEndpoint(scope, { name: 'Off', url: 'https://hooks.example.com/c' });
  await hooks.setActive(scope, off.id, false);
  const out = await hooks.sendIssue(scope, { ruleId: 'title_missing' });
  assert.equal(out.sent, 2);
  const queued = await jobs();
  assert.equal(queued.length, 2);
  assert.deepEqual(queued.map((j) => parse(j.payload).endpointId).sort(), [a.id, b.id].sort());
  const p = parse(queued[0].payload);
  const body = JSON.parse(p.body);
  assert.deepEqual([body.event, body.version, body.project.id, body.project.domain, body.crawl.id], ['site_audit.issue', 1, pr, 'x.test', crawlId]);
  assert.deepEqual([body.issue.rule_id, body.issue.severity, body.issue.affected_count], ['title_missing', 'error', 2]);
  assert.deepEqual(body.issue.affected.map((x) => x.url), ['https://x.test/a', 'https://x.test/b']);
  assert.match(body.title, /^Fix: Title missing/);
  assert.match(body.description, /https:\/\/x\.test\/a/);
  assert.match(body.link, /\/seo\/site-audit\?project=\d+$/);
  const text = JSON.stringify(body);
  assert.ok(!text.includes(a.secret) && !text.includes(b.secret), 'no secret in a body');
  assert.ok(!/workspace|password|token/i.test(Object.keys(body).join(',')), 'no internal fields');
  // pressing again while the first is still queued is the same delivery
  await hooks.sendIssue(scope, { ruleId: 'title_missing' });
  assert.equal((await jobs()).length, 2);
  // one URL, a different rule, a rule that is not in the crawl, an unknown rule
  assert.equal((await hooks.sendIssue(scope, { ruleId: 'title_missing', url: 'https://x.test/a' })).sent, 2);
  assert.equal((await hooks.sendIssue(scope, { ruleId: 'mixed_content' })).sent, 2);
  assert.equal((await jobs()).length, 6);
  await assert.rejects(() => hooks.sendIssue(scope, { ruleId: 'h1_missing' }), /not in the latest crawl/);
  await assert.rejects(() => hooks.sendIssue(scope, { ruleId: 'nope' }), /Unknown audit rule/);
  // another workspace sees none of this and cannot send anything of ours
  await assert.rejects(() => hooks.sendIssue({ workspaceId: other, projectId: otherPr, userId: null }, { ruleId: 'title_missing' }), /No active webhook/);
  const test1 = await hooks.sendTest(scope, a.id);
  assert.equal(test1, a.id);
  const t = (await jobs()).map((j) => parse(j.payload)).find((x) => x.event === 'site_audit.test');
  assert.equal(JSON.parse(t.body).event, 'site_audit.test');
});

test('delivery job: signed body the receiver can verify, retry with backoff, failure after four attempts, skipped when off', async () => {
  const ws = await workspace(); const pr = await project(ws);
  await crawlWith(ws, pr, ISSUES);
  const scope = { workspaceId: ws, projectId: pr, userId: null };
  const ep = await hooks.createEndpoint(scope, { url: 'https://hooks.example.com/a' });
  await hooks.sendIssue(scope, { ruleId: 'mixed_content' });
  const row = (await jobs())[0];
  const job = { id: row.id, workspace_id: row.workspace_id, payload: parse(row.payload) };
  const seen = [];
  const good = async (req) => { seen.push(req); assert.ok(verifySignature(ep.secret, req.body, signBody(req.secret, req.body)), 'receiver recomputes the same signature'); assert.equal(req.secret, ep.secret); return { ok: true, statusCode: 200, ms: 12 }; };
  const done = await hooks.deliver(job, { post: good });
  assert.deepEqual(done, { done: true, result: { ok: true, attempt: 1, statusCode: 200 } });
  assert.equal(seen[0].url, 'https://hooks.example.com/a');
  assert.equal(seen[0].event, 'site_audit.issue');
  assert.match(seen[0].deliveryKey, /^aw_[0-9a-f]{24}$/);
  let rows = await q('SELECT attempt, status, status_code, rule_id, workspace_id FROM audit_webhook_deliveries');
  assert.deepEqual(rows.map((r) => [r.attempt, r.status, r.status_code, r.rule_id, r.workspace_id]), [[1, 'ok', 200, 'mixed_content', ws]]);
  // failing receiver: retry 1 (60 s), 2, 3, then failed on the 4th
  const bad = async () => ({ ok: false, statusCode: 500, ms: 5, error: 'HTTP 500' });
  let j = { ...job, payload: { ...job.payload, attempt: 1 } };
  const waits = [];
  for (let i = 1; i <= 3; i++) { const r = await hooks.deliver(j, { post: bad }); assert.equal(r.done, false); assert.equal(r.payload.attempt, i + 1); waits.push(r.next); j = { ...j, payload: r.payload }; }
  const last = await hooks.deliver(j, { post: bad });
  assert.deepEqual(last, { done: true, result: { ok: false, attempt: 4, statusCode: 500 } });
  rows = await q('SELECT attempt, status FROM audit_webhook_deliveries WHERE attempt > 1 ORDER BY attempt');
  // attempt 1 reused the key of the successful delivery above, so its row was ignored (unique key); 2 to 4 are logged
  assert.deepEqual(rows.map((r) => [r.attempt, r.status]), [[2, 'retrying'], [3, 'retrying'], [4, 'failed']]);
  // a turned-off or removed endpoint is skipped and never called
  await hooks.setActive(scope, ep.id, false);
  const skipped = await hooks.deliver({ ...job, payload: { ...job.payload, deliveryKey: 'aw_other', attempt: 1 } }, { post: async () => { throw new Error('must not post'); } });
  assert.deepEqual(skipped, { done: true, result: { skipped: true } });
  await hooks.removeEndpoint(scope, ep.id);
  assert.equal((await hooks.deliver({ ...job, payload: { ...job.payload, deliveryKey: 'aw_gone', attempt: 1 } }, { post: async () => { throw new Error('must not post'); } })).result.skipped, true);
  // an endpoint of another workspace cannot be reached by a forged job payload
  const other = await workspace(); const otherPr = await project(other, 'o.test');
  const foreign = await hooks.createEndpoint({ workspaceId: other, projectId: otherPr }, { url: 'https://hooks.example.com/z' });
  const forged = await hooks.deliver({ id: 1, workspace_id: ws, payload: { endpointId: foreign.id, deliveryKey: 'aw_forged', body: '{}', attempt: 1, event: 'site_audit.test' } }, { post: async () => { throw new Error('must not post'); } });
  assert.equal(forged.result.skipped, true);
});

test('Site Audit page: members refused, owner adds (secret shown once), button appears only with an active webhook, GET changes nothing', async () => {
  const ws = await workspace(); const pr = await project(ws); const uid = await user(ws, 'owner');
  await crawlWith(ws, pr, ISSUES);
  const handler = getTool('seo/site-audit').handler;
  const mk = async (query, role = 'owner') => { const project = await one('SELECT * FROM projects WHERE id = ?', [pr]); return { req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: uid, role }, workspace: { id: ws, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], input: { domain: 'x.test', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: '', include: '', run: query.run === '1' }, dfs: { call: async () => { throw new Error('no paid call'); }, items: () => [], isConfigured: () => true }, log: { info() {}, error() {} } }; };
  const refused = await handler(await mk({ run: '1', action: 'webhook_add', url: 'https://hooks.example.com/a' }, 'member'));
  assert.match(refused.flash, /Only owners and admins/);
  assert.equal((await hooks.listEndpoints({ workspaceId: ws, projectId: pr })).length, 0);
  const noHook = await handler(await mk({}));
  assert.equal(noHook.extra.canHook, false, 'no button without a webhook');
  assert.deepEqual(noHook.extra.auditPanel.webhooks.list, []);
  const badUrl = await handler(await mk({ run: '1', action: 'webhook_add', url: 'http://127.0.0.1/x' }));
  assert.match(badUrl.flash, /Private|not allowed|https/i);
  const added = await handler(await mk({ run: '1', action: 'webhook_add', name: 'Zapier', url: 'https://hooks.example.com/a' }));
  const secret = /secret now, it is not shown again: ([0-9a-f]{64})/.exec(added.flash)?.[1];
  assert.ok(secret, added.flash);
  const view = await handler(await mk({}));
  assert.equal(view.extra.canHook, true);
  assert.ok(!JSON.stringify(view.extra.auditPanel).includes(secret), 'the secret is not on the page afterwards');
  const sent = await handler(await mk({ run: '1', action: 'webhook_send', rule: 'title_missing' }));
  assert.match(sent.flash, /Sent "Title missing" to 1 webhook/);
  assert.equal((await jobs()).length, 1);
  const noRule = await handler(await mk({ run: '1', action: 'webhook_send', rule: 'h1_missing' }));
  assert.match(noRule.flash, /not in the latest crawl/);
  const wrong = await handler(await mk({ run: '1', action: 'webhook_toggle', webhook_id: '999999', active: 'off' }));
  assert.match(wrong.flash, /not found/);
  const toggled = await handler(await mk({ run: '1', action: 'webhook_toggle', webhook_id: String((await hooks.listEndpoints({ workspaceId: ws, projectId: pr }))[0].id), active: 'off' }));
  assert.match(toggled.flash, /turned off/);
  assert.equal((await handler(await mk({}))).extra.canHook, false);
});

test('over HTTP: a GET with the fields never adds or sends; the rendered page has the panel and the issue button', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 's5hook@example.com', password: 'longenough123', name: 'B', workspace: 'Hook Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE users SET ui_mode = "advanced" WHERE email = "s5hook@example.com"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'hookco.test', name: 'Hook', location_code: '1017874' } });
  const u = await one('SELECT workspace_id FROM users WHERE email = "s5hook@example.com"');
  const p = await one('SELECT id FROM projects WHERE workspace_id = ?', [u.workspace_id]);
  await crawlWith(u.workspace_id, p.id, ISSUES);
  const get = await browserRequest(app, { method: 'GET', url: `/seo/site-audit?project=${p.id}&action=webhook_add&run=1&url=${encodeURIComponent('https://hooks.example.com/a')}`, headers: { cookie } });
  assert.equal(get.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM audit_webhook_endpoints')).n), 0, 'a GET never changes anything');
  const post = await browserRequest(app, { method: 'POST', url: '/seo/site-audit', headers: { cookie }, payload: { project: String(p.id), action: 'webhook_add', run: '1', name: 'Zap', url: 'https://hooks.example.com/a' } });
  assert.equal(post.statusCode, 200, post.body.slice(0, 300));
  assert.match(post.body, /not shown again/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM audit_webhook_endpoints')).n), 1);
  const page = await browserRequest(app, { method: 'GET', url: `/seo/site-audit?project=${p.id}`, headers: { cookie } });
  assert.match(page.body, /Send issues to a webhook/);
  assert.ok(!/not shown again/.test(page.body), 'the secret flash is one-time');
  const issues = await browserRequest(app, { method: 'GET', url: `/seo/site-audit?project=${p.id}&tab=issues`, headers: { cookie } });
  assert.match(issues.body, /Send to webhook/);
});
