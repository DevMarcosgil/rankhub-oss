// API v1 + MCP (2026-10-02): auth, workspace scoping, registry coverage (every tool via REST and MCP),
// spend and publish gates, per-key rate limit, the stdio proxy. No network: fetch is stubbed and counted.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, browserRequest } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { allTools } = await import('../src/ia.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { q, one } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { PUBLISH, SPEND } = await import('../src/api/actions.js');
const { MCP_TOOLS, toRestCall, visibleTools } = await import('../src/api/mcp-tools.js');

// Any outbound HTTP during these tests is a bug (a paid call that got through). Count and refuse it.
let outbound = [];
const realFetch = globalThis.fetch;

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error(`outbound fetch in test: ${url}`); };
});
after(async () => { globalThis.fetch = realFetch; await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); outbound = []; });

async function account(email, domain = 'acmeroofing.example') {
  // Browser-style requests (CSRF handshake). The key gets every scope the owner holds (SaaS key scopes).
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain, name: domain, location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const cookie = browser.cookie();
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  return { cookie, key, H: { authorization: `Bearer ${key}` }, user, project };
}

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, method, params = {}, id = 1) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id, method, params } });
  return { status: res.statusCode, body: res.body ? res.json() : null, headers: res.headers };
}

test('auth: 401 without a key, with a bad key and with a revoked key; session and key both work', async () => {
  const a = await account('auth@example.com');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: 'Bearer rh_notarealkeynotarealkey' } })).statusCode, 401);
  const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: a.H });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.email, 'auth@example.com');
  assert.equal(me.json().via, 'api_key');
  const row = await one('SELECT key_hash, created_by, prefix FROM api_keys WHERE workspace_id = ?', [a.user.workspace_id]);
  assert.equal(row.created_by, a.user.id, 'key belongs to its creator');
  assert.ok(!row.key_hash.includes(a.key.slice(3)) && row.key_hash.length === 64, 'only the hash is stored');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: a.cookie } })).json().via, 'session');

  // Settings page lists it; revoke turns it off for REST and MCP.
  const page = await app.inject({ method: 'GET', url: '/settings/api-keys', headers: { cookie: a.cookie } });
  assert.match(page.body, new RegExp(row.prefix));
  assert.doesNotMatch(page.body, new RegExp(a.key), 'the full key is never shown again');
  const k = await one('SELECT id FROM api_keys WHERE workspace_id = ?', [a.user.workspace_id]);
  await browserRequest(app, { method: 'POST', url: `/settings/api-keys/${k.id}/revoke`, headers: { cookie: a.cookie } });
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: a.H })).statusCode, 401);
  assert.equal((await mcp(a.H, 'tools/list')).status, 401);
  assert.match((await app.inject({ method: 'GET', url: '/settings/api-keys', headers: { cookie: a.cookie } })).body, /revoked/);
});

test('a key never reaches the HTML form handlers: writes, spends and publishes go through /api/v1 only', async () => {
  const a = await account('forms@example.com');
  // SaaS auth: a Bearer request is answered as JSON, so the refusal is a 401 (not a login redirect).
  const res = await app.inject({ method: 'POST', url: '/x/ai/run', headers: a.H, payload: { project: String(a.project.id) } });
  assert.equal(res.statusCode, 401);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0);
  // Keys cannot mint keys.
  assert.equal((await app.inject({ method: 'POST', url: '/settings/api-keys', headers: a.H, payload: { name: 'x' } })).statusCode, 401);
  // The older read-only ?format=json GET still works with a key (the playbook is an internal-workspace page).
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [a.user.workspace_id]);
  const legacy = await app.inject({ method: 'GET', url: '/apps/playbook?format=json', headers: a.H });
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.json().state, 'ok');
});

test('scoping: a key sees only its own workspace (projects, tools, jobs, reports, actions)', async () => {
  const a = await account('alpha@example.com', 'alpha.com');
  const b = await account('beta@example.com', 'beta.com');
  const list = (await app.inject({ method: 'GET', url: '/api/v1/projects', headers: a.H })).json();
  assert.deepEqual(list.projects.map((p) => p.domain), ['alpha.com']);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/projects/${b.project.id}`, headers: a.H })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/projects/${b.project.id}/keywords`, headers: a.H })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/site-audit', headers: a.H, payload: { project: b.project.id } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/site-audit', headers: a.H, payload: { project_domain: 'beta.com' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/jobs', headers: a.H, payload: { type: 'site_audit', project: b.project.id } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/tasks?project=${b.project.id}`, headers: a.H })).statusCode, 404);

  // B's job and report are invisible to A.
  const started = await app.inject({ method: 'POST', url: '/api/v1/jobs', headers: b.H, payload: { type: 'site_audit', project: b.project.id } });
  assert.equal(started.statusCode, 202);
  const jobId = started.json().queued[0].id;
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/jobs/${jobId}`, headers: a.H })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/jobs', headers: a.H })).json().count, 0);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/jobs/${jobId}`, headers: b.H })).json().job.type, 'site_audit');
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token) VALUES (?, ?, "B report", "[]", ?)', [b.user.workspace_id, b.project.id, 'x'.repeat(48)]);
  const rep = await one('SELECT id FROM reports');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/reports/${rep.id}`, headers: a.H })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/reports', headers: a.H })).json().count, 0);
  const own = (await app.inject({ method: 'GET', url: `/api/v1/reports/${rep.id}`, headers: b.H })).json();
  assert.equal(own.report.name, 'B report');
  assert.equal(own.report.share_token, undefined, 'the share token is not exposed');

  // An action aimed at B's report from A's key changes nothing.
  const send = await app.inject({ method: 'POST', url: `/api/v1/actions/x/reports/${rep.id}/send`, headers: a.H, payload: { confirm: true } });
  assert.equal(send.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email"')).n), 0);
});

test('tool schemas reflect the visible catalog and resolve legacy tool URLs', async () => {
  const a = await account('schemas@example.com');
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [a.user.workspace_id]);
  const get = (url) => app.inject({ method: 'GET', url, headers: a.H });
  const schema = (key) => get(`/api/v1/tools/${key}/schema`);
  assert.equal((await schema('pm/properties')).statusCode, 404, 'a locked app is absent');

  await setWorkspaceApps(a.user.workspace_id, ['seo', 'crm', 'field', 'concierge', 'books', 'pm'], { status: 'active', source: 'owner' });
  const listed = (await get('/api/v1/tools')).json().tools;
  assert.equal(listed.length, allTools().length);
  for (const tool of listed) {
    const res = await schema(tool.key);
    assert.equal(res.statusCode, 200, tool.key);
    assert.deepEqual(res.json(), tool);
    assert.equal(tool.input_schema.properties.project.type, 'integer', tool.key);
    for (const input of tool.inputs) assert.ok(tool.input_schema.properties[input], `${tool.key} declares ${input}`);
  }
  assert.deepEqual((await schema('seo/keyword-explorer')).json(), (await schema('seo/keyword-magic-tool')).json());
  assert.deepEqual((await schema('field/properties')).json(), (await schema('pm/properties')).json());
  assert.equal((await schema('seo/nonexistent-tool')).statusCode, 404);
  const spec = (await get('/api/v1/openapi.json')).json();
  assert.equal(spec.paths['/api/v1/tools/{toolkit}/{tool}/schema']?.get.operationId, 'getToolSchema');
});

test('registry coverage: every ia.js tool is listed, documented and reachable through REST and MCP', async () => {
  const a = await account('cover@example.com');
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [a.user.workspace_id]); // 2 x 103 calls in one minute
  await setWorkspaceApps(a.user.workspace_id, ['seo', 'crm', 'field', 'concierge', 'books', 'pm'], { status: 'active', source: 'owner' }); // the loop runs every built tool, so this account carries the full app catalog (owner-granted; signup alone grants plan apps only since the plan-bundle fix)
  const tools = allTools();
  assert.ok(tools.length >= 103, `expected 103+ tools, got ${tools.length}`);
  const listed = (await app.inject({ method: 'GET', url: '/api/v1/tools', headers: a.H })).json();
  assert.equal(listed.count, tools.length);
  assert.deepEqual(listed.tools.map((t) => t.key).sort(), tools.map((t) => `${t.toolkit}/${t.slug}`).sort());
  assert.ok(listed.tools.every((t) => t.input_schema?.type === 'object' && t.input_schema.properties.run));

  const spec = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json();
  assert.equal(spec.openapi, '3.1.0');
  for (const t of tools) assert.ok(spec.paths[`/api/v1/tools/${t.toolkit}/${t.slug}`]?.post, `openapi misses ${t.toolkit}/${t.slug}`);
  const toolPaths = Object.keys(spec.paths).filter((p) => /^\/api\/v1\/tools\/[^/]+\/[^/]+$/.test(p));
  assert.equal(toolPaths.length, tools.length, 'the spec lists no tool the API does not serve');
  const docs = await app.inject({ method: 'GET', url: '/api/v1/docs' });
  assert.equal(docs.statusCode, 200);
  assert.match(docs.body, /claude mcp add --transport http rankhub/);

  let rest = 0;
  let hidden = 0;
  for (const t of tools) {
    const res = await app.inject({ method: 'POST', url: `/api/v1/tools/${t.toolkit}/${t.slug}`, headers: a.H, payload: {} });
    if (res.statusCode === 404) {
      // Closeout 3c #56: a tool this key's role may not see at all (e.g. admin-gated crm/audit-log — an API
      // key never holds admin) answers exactly like an unknown tool. Registration is proven by the listing,
      // docs and spec checks above; reachability for THIS key is the 404.
      const j = res.json();
      assert.equal(j.error, 'unknown_tool', `${t.toolkit}/${t.slug} 404 shape`);
      assert.equal(j.message, `No tool ${t.toolkit}/${t.slug}. GET /api/v1/tools lists them.`);
      hidden++;
      continue;
    }
    assert.equal(res.statusCode, 200, `${t.toolkit}/${t.slug} -> ${res.statusCode} ${res.body.slice(0, 200)}`);
    const j = res.json();
    assert.equal(j.tool, `${t.toolkit}/${t.slug}`);
    assert.ok(j.state && j.source && 'fetched_at' in j && j.spend.run === false, `${t.toolkit}/${t.slug} shape`);
    rest++;
  }
  assert.equal(rest + hidden, tools.length);
  assert.ok(hidden >= 1, 'at least the admin-gated tools hide from an API key');

  const listedMcp = await mcp(a.H, 'tools/list');
  assert.equal(listedMcp.status, 200);
  const names = listedMcp.body.result.tools.map((t) => t.name);
  for (const n of ['list_tools', 'run_tool', 'domain_overview', 'keyword_research', 'site_audit', 'position_tracking', 'backlinks', 'gbp_audit', 'map_rank', 'ai_visibility', 'run_report', 'job_status']) assert.ok(names.includes(n), `MCP misses ${n}`);
  const viaList = JSON.parse((await mcp(a.H, 'tools/call', { name: 'list_tools', arguments: {} })).body.result.content[0].text);
  assert.equal(viaList.count, tools.length);
  let viaMcp = 0;
  let viaMcpHidden = 0;
  for (const t of tools) {
    const r = await mcp(a.H, 'tools/call', { name: 'run_tool', arguments: { tool: `${t.toolkit}/${t.slug}` } }, viaMcp + viaMcpHidden + 10);
    assert.equal(r.status, 200);
    if (r.body.result.isError) {
      // The MCP mirror of the #56 rule: a hidden tool errors with the same unknown_tool body as REST.
      assert.match(r.body.result.content[0].text, /unknown_tool/, `${t.toolkit}/${t.slug} via MCP hides as unknown_tool`);
      viaMcpHidden++;
      continue;
    }
    assert.equal(JSON.parse(r.body.result.content[0].text).tool, `${t.toolkit}/${t.slug}`);
    viaMcp++;
  }
  assert.equal(viaMcp + viaMcpHidden, tools.length);
  assert.equal(viaMcpHidden, hidden, 'MCP hides exactly the tools REST hides');
  assert.equal(outbound.length, 0, `no outbound calls: ${outbound.join(', ')}`);
});

test('spend gate: no paid call without run; run honors the plan cap; nothing leaves the box', async () => {
  const a = await account('spend@example.com');
  // Without run: refused before any HTTP, listed in spend.blocked, nothing in the ledger.
  const res = await app.inject({ method: 'POST', url: '/api/v1/tools/seo/domain-overview', headers: a.H, payload: { domain: 'example.com' } });
  const j = res.json();
  assert.equal(j.state, 'spend_gate');
  assert.ok(j.spend.blocked.length >= 1 && /domain_rank_overview|ranked_keywords/.test(j.spend.blocked[0].endpoint));
  assert.match(j.spend.note, /run/);
  const get = (await app.inject({ method: 'GET', url: '/api/v1/tools/seo/backlinks?domain=example.com&run=1', headers: a.H })).json();
  assert.equal(get.spend.run, false, 'GET ignores run');
  assert.ok(get.spend.blocked.length >= 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cost_usd > 0')).n), 0);
  assert.equal(outbound.length, 0);

  // A cached answer is served without run.
  const { cacheKey } = await import('../src/data/dataforseo.js');
  const task = { target: 'cached.com', location_code: 2840, language_code: 'en' };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey('backlinks/summary/live', task), 'backlinks/summary/live', JSON.stringify(task), JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, result: [{ backlinks: 5 }] }] })]);
  const { makeClient } = await import('../src/data/dataforseo.js');
  const hit = await makeClient({ workspaceId: a.user.workspace_id, cacheOnly: true }).call('backlinks/summary/live', task);
  assert.equal(hit.cached, true);

  // With run on a free workspace at its $1 cap: the same cap error the page shows, still no HTTP.
  // (The write names its project in the body — stress #22: a write without one is 400 project_required.)
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, "x", 1.0, 0)', [a.user.workspace_id]);
  const capped = (await app.inject({ method: 'POST', url: '/api/v1/tools/seo/domain-overview', headers: a.H, payload: { domain: 'example.com', run: true, project: a.project.id } })).json();
  assert.equal(capped.spend.run, true);
  assert.match(JSON.stringify(capped), /Monthly data cap reached/);
  assert.equal(outbound.length, 0);

  // Paid job starters and report renders need run (+ confirm).
  const rank = await app.inject({ method: 'POST', url: '/api/v1/jobs', headers: a.H, payload: { type: 'rank_check', project: a.project.id } });
  assert.equal(rank.statusCode, 409);
  assert.equal(rank.json().error, 'confirm_required');
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token) VALUES (?, ?, "R", "[]", ?)', [a.user.workspace_id, a.project.id, 'y'.repeat(48)]);
  const rep = await one('SELECT id FROM reports');
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/reports/${rep.id}/run`, headers: a.H, payload: {} })).statusCode, 409);
  // Spend actions need run + confirm at the API, before the handler.
  const ai = await app.inject({ method: 'POST', url: '/api/v1/actions/x/ai/run', headers: a.H, payload: { project: a.project.id, confirm: true } });
  assert.equal(ai.statusCode, 409);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "ai_run"')).n), 0);
  const aiOk = await app.inject({ method: 'POST', url: '/api/v1/actions/x/ai/run', headers: a.H, payload: { project: a.project.id, run: true, confirm: true } });
  assert.equal(aiOk.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "ai_run"')).n), 1);
  // A free starter runs without confirm.
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/jobs', headers: a.H, payload: { type: 'site_audit', project: a.project.id } })).statusCode, 202);
});

test('publish gate: publishing and sending need confirm, and the Social publish gate still runs', async () => {
  const a = await account('pub@example.com');
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token) VALUES (?, ?, "R", "[]", ?)', [a.user.workspace_id, a.project.id, 'z'.repeat(48)]);
  const rep = await one('SELECT id FROM reports');
  const noConfirm = await app.inject({ method: 'POST', url: `/api/v1/actions/x/reports/${rep.id}/send`, headers: a.H, payload: {} });
  assert.equal(noConfirm.statusCode, 409);
  assert.equal(noConfirm.json().class, 'publish');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email"')).n), 0);
  const sent = await app.inject({ method: 'POST', url: `/api/v1/actions/x/reports/${rep.id}/send`, headers: a.H, payload: { confirm: true } });
  assert.equal(sent.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email"')).n), 1);

  // Social: no confirm -> refused; with confirm, a draft that fails prePublishQA is stored as a draft, never queued.
  const body = { project: a.project.id, channel: 'facebook', body: 'Call 859-555-0199 today, visit cheap-roofs-now.biz for a damn good deal' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/actions/x/social/posts', headers: a.H, payload: body })).statusCode, 409);
  const gated = await app.inject({ method: 'POST', url: '/api/v1/actions/x/social/posts', headers: a.H, payload: { ...body, confirm: true } });
  const g = gated.json();
  assert.equal(g.ok, false, JSON.stringify(g));
  assert.equal(g.blocked_by, 'publish_gate');
  assert.ok(g.failing.length >= 1);
  const post = await one('SELECT status, error FROM social_posts');
  assert.equal(post.status, 'draft');
  assert.match(post.error, /blocked by publish gate/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "social_publish"')).n), 0);

  // The gate lists are real routes, and every POST action is classified.
  const actions = (await app.inject({ method: 'GET', url: '/api/v1/actions', headers: a.H })).json().actions;
  const paths = new Set(actions.map((x) => x.path));
  for (const p of [...PUBLISH, ...SPEND]) assert.ok(paths.has(p), `gate list names a route that does not exist: ${p}`);
  assert.ok(actions.every((x) => ['write', 'spend', 'publish'].includes(x.class)));
  assert.ok(!paths.has('/api/v1/actions/*') && !paths.has('/login'));
});

test('rate limit: per key per minute, 429 with Retry-After on REST and MCP; other keys unaffected', async () => {
  const a = await account('rate@example.com');
  const b = await account('rate2@example.com', 'other.com');
  await q('UPDATE api_keys SET rate_per_min = 3 WHERE workspace_id = ?', [a.user.workspace_id]);
  for (let i = 0; i < 3; i++) {
    const r = await app.inject({ method: 'GET', url: '/api/v1/me', headers: a.H });
    assert.equal(r.statusCode, 200);
    assert.equal(Number(r.headers['x-ratelimit-limit']), 3);
  }
  const over = await app.inject({ method: 'GET', url: '/api/v1/me', headers: a.H });
  assert.equal(over.statusCode, 429);
  assert.ok(Number(over.headers['retry-after']) >= 1);
  assert.equal(over.json().error, 'rate_limited');
  assert.equal((await mcp(a.H, 'tools/list')).status, 429);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: b.H })).statusCode, 200);
  // A session (the app itself) is not rate limited.
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie: a.cookie } })).statusCode, 200);
});

test('REST surface: projects, keywords, jobs, tasks, connectors, usage, playbook, CSV export', async () => {
  const a = await account('surface@example.com');
  const created = await app.inject({ method: 'POST', url: '/api/v1/projects', headers: a.H, payload: { domain: 'second.com' } });
  assert.equal(created.statusCode, 400, 'free plan allows one project');
  await q('UPDATE workspaces SET plan = "pro" WHERE id = ?', [a.user.workspace_id]);
  const c2 = await app.inject({ method: 'POST', url: '/api/v1/projects', headers: a.H, payload: { domain: 'https://www.Second.com/x' } });
  assert.equal(c2.statusCode, 201);
  assert.equal(c2.json().project.domain, 'second.com');
  const kw = await app.inject({ method: 'POST', url: `/api/v1/projects/${a.project.id}/keywords`, headers: a.H, payload: { keywords: ['roof repair richmond ky', 'flat roof repair'] } });
  assert.equal(kw.json().added, 2);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/projects/${a.project.id}/keywords`, headers: a.H })).json().count, 2);

  const t = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: a.H, payload: { project: a.project.id, change: 'Rewrite the title of /roof-repair', keyword: 'roof repair richmond ky' } });
  assert.equal(t.statusCode, 201);
  const tasks = (await app.inject({ method: 'GET', url: `/api/v1/tasks?project=${a.project.id}`, headers: a.H })).json();
  assert.equal(tasks.tasks.length, 1);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/v1/tasks/${t.json().id}`, headers: a.H, payload: { status: 'done' } })).statusCode, 200);

  const conn = (await app.inject({ method: 'GET', url: '/api/v1/connectors', headers: a.H })).json();
  assert.equal(conn.env.dataforseo, true);
  assert.doesNotMatch(JSON.stringify(conn), /test-password/);
  const usage = (await app.inject({ method: 'GET', url: '/api/v1/usage', headers: a.H })).json();
  assert.equal(usage.plan, 'pro');
  assert.equal(usage.caps.data_usd_per_month, 15);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/playbook', headers: a.H })).json().loop.length, 7);
  const jobs = (await app.inject({ method: 'GET', url: '/api/v1/jobs', headers: a.H })).json();
  assert.ok(jobs.starters.site_audit && jobs.types.length > 0);

  const csv = await app.inject({ method: 'GET', url: '/api/v1/tools/apps/playbook/export.csv', headers: a.H });
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.ok(csv.body.split('\n').length > 5);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/nope', headers: a.H, payload: {} })).statusCode, 404);
});

test('MCP: initialize, tools/list and named tools over /mcp; job_status; 401 without a key', async () => {
  const a = await account('mcp@example.com');
  assert.equal((await mcp({}, 'tools/list')).status, 401);
  const init = await mcp(a.H, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'rankhub');
  const projects = JSON.parse((await mcp(a.H, 'tools/call', { name: 'list_projects', arguments: {} })).body.result.content[0].text);
  assert.equal(projects.projects[0].domain, 'acmeroofing.example');
  const dov = JSON.parse((await mcp(a.H, 'tools/call', { name: 'domain_overview', arguments: { domain: 'example.com' } })).body.result.content[0].text);
  assert.equal(dov.tool, 'seo/domain-overview');
  assert.equal(dov.state, 'spend_gate');
  const kwo = JSON.parse((await mcp(a.H, 'tools/call', { name: 'keyword_research', arguments: { keyword: 'roof repair', mode: 'overview' } })).body.result.content[0].text);
  assert.equal(kwo.tool, 'seo/keyword-overview');
  const start = JSON.parse((await mcp(a.H, 'tools/call', { name: 'start_job', arguments: { type: 'site_audit', project: a.project.id } })).body.result.content[0].text);
  const js = JSON.parse((await mcp(a.H, 'tools/call', { name: 'job_status', arguments: { job_id: start.queued[0].id } })).body.result.content[0].text);
  assert.equal(js.job.state, 'queued');
  const paid = await mcp(a.H, 'tools/call', { name: 'start_job', arguments: { type: 'rank_check', project: a.project.id } });
  assert.equal(paid.body.result.isError, true);
  const unknown = await mcp(a.H, 'tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknown.body.result.isError, true);
  assert.equal(outbound.length, 0);
});

test('stdio proxy: same tool set, maps calls onto the REST API with the key', async () => {
  const { buildStdioServer, restCall } = await import('../bin/rankhub-mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const seen = [];
  const server = buildStdioServer(async (c) => { seen.push(c); return { status: 200, body: { ok: true, path: c.path } }; });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(ct);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((t) => t.name), visibleTools(() => false).map((t) => t.name)); // W9.2 read tools are listed only with their flags
  const r = await client.callTool({ name: 'backlinks', arguments: { domain: 'example.com' } });
  assert.equal(JSON.parse(r.content[0].text).path, '/api/v1/tools/seo/backlinks');
  assert.deepEqual(seen[0], { method: 'POST', path: '/api/v1/tools/seo/backlinks', body: { domain: 'example.com' } });
  await client.close();

  // restCall sends the bearer key and parses JSON; without a key it answers 401 without a request.
  const calls = [];
  const fake = async (url, init) => { calls.push({ url, init }); return { status: 200, text: async () => '{"count":1}' }; };
  const out = await restCall({ method: 'GET', path: '/api/v1/tools' }, { fetchImpl: fake, base: 'https://example.test', key: 'rh_testkeytestkeytestkey' });
  assert.equal(out.body.count, 1);
  assert.equal(calls[0].url, 'https://example.test/api/v1/tools');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer rh_testkeytestkeytestkey');
  assert.equal((await restCall({ method: 'GET', path: '/api/v1/me' }, { fetchImpl: fake, key: '' })).status, 401);
  assert.equal(calls.length, 1);
  const fixPackTools = new Set(['seo_run_fix_pack', 'seo_get_deploy_manifest', 'seo_mark_action_deployed']);
  const fixPlanPaths = {
    seo_generate_fix_plan: '/api/seo/fix-plans/generate',
    seo_execute_fix_plan: '/api/seo/fix-plans/1/execute',
    seo_verify_fix_plan: '/api/seo/fix-plans/1/verify',
    seo_job_seo_bundle: '/api/seo/fix-plans/job-bundle',
  };
  for (const t of MCP_TOOLS) {
    const r = toRestCall(t.name, { tool: 'seo/backlinks', report_id: 1, job_id: 1, path: '/x/ai/run', type: 'site_audit', project: 1, project_id: 1, fix_plan_id: 1 });
    if (r.local) continue; // r14-ops: a write without confirm answers locally
    if (fixPlanPaths[t.name]) assert.equal(r.path, fixPlanPaths[t.name], t.name);
    else if (fixPackTools.has(t.name)) assert.match(r.path, /^\/api\/seo\/fix-pack\//, t.name);
    else assert.match(r.path, /^\/api\/v1\//, t.name);
  }
});

test('migration 046 and the SaaS branch 040 add the same api_keys columns; either order applies cleanly', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { migrate } = await import('../src/db.js');
  // The SaaS branch's statement, verbatim, run after 046 is already applied (the order production will see).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-mig-'));
  await q('DELETE FROM schema_migration_runs WHERE name = ?', ['999_saas_api_keys_probe.sql']);
  await q('DELETE FROM schema_migrations WHERE name = ?', ['999_saas_api_keys_probe.sql']);
  fs.writeFileSync(path.join(dir, '999_saas_api_keys_probe.sql'), 'ALTER TABLE api_keys ADD COLUMN scopes JSON NULL, ADD COLUMN created_by INT NULL, ADD COLUMN expires_at DATETIME NULL, ADD COLUMN revoked_at DATETIME NULL;\nCREATE INDEX idx_apikeys_hash ON api_keys (key_hash);\n');
  const r = await migrate(dir);
  assert.deepEqual(r.applied, ['999_saas_api_keys_probe.sql']);
  await q('DELETE FROM schema_migrations WHERE name = ?', ['999_saas_api_keys_probe.sql']);
  await q('DELETE FROM schema_migration_runs WHERE name = ?', ['999_saas_api_keys_probe.sql']); // checksum record (SaaS runner)
  const cols = (await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'api_keys'")).map((x) => x.c || x.COLUMN_NAME);
  for (const c of ['scopes', 'created_by', 'expires_at', 'revoked_at', 'rate_per_min', 'last_used_via']) assert.ok(cols.includes(c), c);
  // Any other SQL error still fails the migration.
  fs.writeFileSync(path.join(dir, '999_saas_api_keys_probe.sql'), 'ALTER TABLE no_such_table ADD COLUMN x INT;\n');
  await assert.rejects(migrate(dir));
  await q('DELETE FROM schema_migration_runs WHERE name = ?', ['999_saas_api_keys_probe.sql']);
  // An expired key is refused like a revoked one.
  const a = await account('expiry@example.com');
  await q('UPDATE api_keys SET expires_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE workspace_id = ?', [a.user.workspace_id]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: a.H })).statusCode, 401);
});

test('one key system: scopes hold through REST, MCP re-entry and API actions; a read key cannot spend or write', async () => {
  const a = await account('scopes@example.com');
  const { createKey } = await import('../src/api/keys.js');
  const ro = await createKey({ workspaceId: a.user.workspace_id, userId: a.user.id, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const R = { authorization: `Bearer ${ro.raw}` };
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/projects', headers: R })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/backlinks', headers: R, payload: { run: true } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/seo/backlinks', headers: R, payload: {} })).statusCode, 200, 'a cached read is allowed');
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: R, payload: { project: a.project.id, change: 'x' } })).statusCode, 403);
  // An API action is re-entered with the same key: the form route's own classification applies (write).
  const act = await app.inject({ method: 'POST', url: '/api/v1/actions/x/traffic/sitemaps', headers: R, payload: { project: a.project.id } });
  assert.equal(act.statusCode, 403);
  // MCP: the tool call re-enters /api/v1 as the key, so the refusal is the same.
  const viaMcp = await mcp(R, 'tools/call', { name: 'run_tool', arguments: { tool: 'seo/backlinks', run: true } });
  assert.equal(viaMcp.status, 200);
  assert.equal(viaMcp.body.result.isError, true);
  assert.match(viaMcp.body.result.content[0].text, /permission_denied/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0);
  assert.equal(outbound.length, 0);
  // The full-scope key from the settings page still reaches the same action.
  assert.notEqual((await app.inject({ method: 'POST', url: '/api/v1/actions/x/traffic/sitemaps', headers: a.H, payload: { project: a.project.id } })).statusCode, 403);
});

test('field board create without run returns an explicit error and leaves jobs alone', async () => {
  const a = await account('board-create@example.com');
  await setWorkspaceApps(a.user.workspace_id, ['field'], { status: 'active', source: 'owner' }); // field is a plan app (pro/agency); the free signup bundle is seo-only since the plan-bundle fix
  const payload = { project: a.project.id, action: 'create', params: { customer_name: 'Test customer' } };
  const url = '/api/v1/tools/field/board';
  const refused = await app.inject({ method: 'POST', url, headers: a.H, payload });
  assert.equal(refused.statusCode, 400, refused.body);
  assert.equal(refused.json().error, 'run_required');
  const misplaced = await app.inject({ method: 'POST', url: url + '?action=create', headers: a.H, payload: { project: a.project.id } });
  assert.equal(misplaced.statusCode, 400);
  assert.equal(misplaced.json().error, 'action_in_body_required');
  const row = await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=? AND project_id=?', [a.user.workspace_id, a.project.id]);
  assert.equal(Number(row.n), 0);
  const created = await app.inject({ method: 'POST', url, headers: a.H, payload: { ...payload, run: true } });
  assert.equal(created.statusCode, 200, created.body);
  const jobs = await q('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=?', [a.user.workspace_id, a.project.id]);
  assert.equal(jobs.length, 1);
});
