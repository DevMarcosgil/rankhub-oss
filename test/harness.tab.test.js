// Harness Tab (HARNESS_TAB, default off): the unified Harness home in both shells —
// one page whose sections read the EXISTING harness surfaces (status/chain, approvals,
// brief, work log, policy + budgets, AI API keys, SOPs, Brain, agent org) with no
// re-implemented math, correct project scoping (the stress battery's type-201 trap:
// a wrong scoping param silently serving Project 1), keys shown once and never in
// lists, approvals decided only through the owner's existing policy path, and
// tenant isolation throughout.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_tab
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_TAB = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_ORG = '1';
process.env.AGENT_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-tab';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const TAB = await import('../src/harness/tab.js');
const BRIEF = await import('../src/harness/brief.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const KEYS = await import('../src/api/keys.js');
const SOPS = await import('../src/harness/sops.js');
const SEARCH = await import('../src/harness/brain/search.js');
const SOURCES = await import('../src/harness/brain/sources.js');
const CONN = await import('../src/harness/brain/connectors.js');
const INGEST = await import('../src/harness/brain/ingest.js');
const ORG = await import('../src/agents/org.js');
const { appById } = await import('../src/ui/app-registry.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (t) => createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });
async function tenant() {
  seq += 1;
  const email = `tab-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Tab Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `tab-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const ownerOf = (t) => ({ user_id: t.userId, kind: 'session' });
const SOP_DRAFT = { slug: 'tab-tpo', title: 'Tab TPO procedure', description: 'How we weld TPO', body_md: '# Tab TPO\n\nWeld every seam.', references: [] };

before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

test('tab flag is on in this suite and the harness app is registered', () => {
  assert.equal(TAB.tabEnabled(), true);
  const entry = appById('harness');
  assert.ok(entry, 'the app registry carries the Harness destination while HARNESS_TAB is on');
  assert.equal(entry.route, '/harness');
});

test('assembler: every section matches its source surface exactly', async () => {
  const t = await tenant();
  await W.writeEntry({
    workspaceId: t.workspaceId, projectId: t.projectId, tool: 'seo/audit', actor: {}, request: {}, response: {},
    approver: { kind: 'auto' }, resultState: { state: 'written' }, state: 'written',
    summary: 'tab seed entry', costUsd: 0.5, verified: { verified: ['seed'], not_checked: [] },
  });
  await W.createCheckpoint(t.workspaceId);
  const key = await KEYS.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'Assembler key', scopes: ['read'] });
  await SOPS.publishSop(t.workspaceId, t.projectId, SOP_DRAFT, { updatedBy: t.userId });
  await SOPS.proposeSop(t.workspaceId, t.projectId, { ...SOP_DRAFT, slug: 'tab-tpo-2', title: 'Tab TPO two' }, { requester: ownerOf(t) });

  const tab = await TAB.assembleTab({ workspaceId: t.workspaceId, projectId: t.projectId });
  assert.equal(tab.project.name, 'Acme Roofing');
  // Brief: the tab carries the brief the harness/brief surface assembles — same header.
  const brief = await BRIEF.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: {} });
  assert.equal(tab.brief.available, true);
  assert.equal(tab.brief.brief.header, brief.header);
  // Policy: same version + record as getPolicy.
  const policy = await P.getPolicy(t.workspaceId);
  assert.equal(tab.policy.available, true);
  assert.equal(tab.policy.policy.version, policy.version);
  assert.deepEqual(tab.policy.policy.record, policy.record);
  // Approvals: the pending proposal is there, identical ids to listApprovals.
  const pending = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId, limit: 50 });
  assert.equal(pending.length, 1);
  assert.deepEqual(tab.approvals.pending.map((a) => a.id), pending.map((a) => a.id));
  // Keys: identical id set to listKeys, and no secret-shaped string anywhere in the section.
  const keys = await KEYS.listKeys(t.workspaceId);
  assert.deepEqual(tab.keys.keys.map((k) => k.id), keys.map((k) => k.id));
  assert.ok(!JSON.stringify(tab.keys).includes(key.raw), 'the tab key section never carries the secret');
  // SOPs: the published procedure is listed.
  assert.ok(tab.sops.sops.some((s) => s.slug === 'tab-tpo'));
  // Work log: chain state matches verifyChain; the panel carries the seed entry.
  const chain = await W.verifyChain(t.workspaceId);
  assert.equal(tab.status.chain.ok, chain.ok);
  assert.equal(tab.worklog.panel.entries.some((e) => e.summary === 'tab seed entry'), true);
  // Status: today's checkpoint is present and its signature verifies.
  assert.ok(tab.status.checkpoint, 'a checkpoint exists after createCheckpoint');
  assert.equal(tab.status.checkpoint.valid, true);
  assert.equal(tab.status.checkpoint.is_today, true);
  assert.ok(tab.status.queue && typeof tab.status.queue.queued === 'number', 'queue health is real jobStats data');
  // Brain: status matches brainStatus (honest empty state — nothing connected).
  const brain = await SEARCH.brainStatus(t.workspaceId, { projectId: t.projectId });
  assert.equal(tab.brain.status.status, brain.status);
  assert.deepEqual(tab.brain.sources, []);
  // Org: rollup roles match getRoleRollup.
  const rollup = await ORG.getRoleRollup(t.workspaceId);
  assert.equal(tab.org.rollup.roles.length, rollup.roles.length);
});

test('assembler: a project outside the workspace is not_found (type-201 discipline)', async () => {
  const a = await tenant();
  const b = await tenant();
  await assert.rejects(() => TAB.assembleTab({ workspaceId: a.workspaceId, projectId: b.projectId }), /not found/);
});

const SECTION_MARKERS = ['Harness status', 'AI approval queue', 'AI activity', 'AI permissions', 'AI API keys', 'SOP binder', 'The Brain', 'Agent org'];

test('Classic tab renders every section for the selected project, named in the header', async () => {
  const t = await tenant();
  const res = await browser(t).get(`/harness?project=${t.projectId}`);
  assert.equal(res.statusCode, 200);
  for (const m of SECTION_MARKERS) assert.ok(res.body.includes(m), `Classic tab is missing section: ${m}`);
  assert.ok(res.body.includes('Acme Roofing'), 'the page names the project it is showing');
  assert.ok(res.body.includes('You bring the brain') || res.body.includes('constitution') || res.body.includes('open jobs'), 'the brief renders in-app');
});

test('ROS tab renders the same sections (parity)', async () => {
  const t = await tenant();
  const res = await browser(t).get(`/ros/harness?project=${t.projectId}`);
  assert.equal(res.statusCode, 200);
  for (const m of SECTION_MARKERS) assert.ok(res.body.includes(m), `ROS tab is missing section: ${m}`);
  assert.ok(res.body.includes('Acme Roofing'), 'the ROS page names the project it is showing');
});

test('project scoping: the switcher target shows its own name; a foreign project 404s in both shells', async () => {
  const t = await tenant();
  const other = await tenant();
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Beta Realty', 'beta.example']);
  const b = browser(t);
  const res2 = await b.get(`/harness?project=${Number(p2.insertId)}`);
  assert.equal(res2.statusCode, 200);
  assert.ok(res2.body.includes('Beta Realty'), 'the second project renders under its own name');
  assert.ok(res2.body.includes('Acme Roofing'), 'the switcher lists the workspace\u2019s other project');
  assert.equal((await b.get(`/harness?project=${other.projectId}`)).statusCode, 404, 'Classic: another workspace\u2019s project is a 404');
  assert.equal((await b.get(`/ros/harness?project=${other.projectId}`)).statusCode, 404, 'ROS: another workspace\u2019s project is a 404');
});

test('keys: create shows the secret once, the list never does, revoke kills the key', async () => {
  const t = await tenant();
  const b = browser(t);
  const created = await b.post(`/harness/keys?project=${t.projectId}`, { name: 'Tab Agent Key', scopes: ['read'], toolkits: ['seo'], agent_label: 'Tab Agent', expires_days: 90 });
  assert.equal(created.statusCode, 200);
  const m = created.body.match(/rh_[A-Za-z0-9_-]{20,}/);
  assert.ok(m, 'the creation response shows the new secret exactly here');
  const raw = m[0];
  const row = (await KEYS.listKeys(t.workspaceId)).find((k) => k.name === 'Tab Agent Key');
  assert.ok(row, 'the key exists in the shared key store');
  assert.deepEqual(row.harness.toolkits, ['seo'], 'the toolkit allowlist landed via composeKeyScopes');
  assert.equal(row.harness.label, 'Tab Agent');
  const list = await b.get(`/harness?project=${t.projectId}`);
  assert.ok(!list.body.includes(raw), 'the tab list never shows the secret again');
  const revoked = await b.post(`/harness/keys/${row.id}/revoke?project=${t.projectId}`, {});
  assert.equal(revoked.statusCode, 303);
  assert.equal(await KEYS.lookupKey(`Bearer ${raw}`), null, 'a revoked key no longer authenticates');
  const after = await b.get(`/harness?project=${t.projectId}`);
  assert.ok(after.body.includes('revoked'), 'the list shows the key as revoked');
});

test('keys: a toolkit outside the catalog is refused, and no key is created', async () => {
  const t = await tenant();
  const res = await browser(t).post(`/harness/keys?project=${t.projectId}`, { name: 'Bad Key', scopes: ['read'], toolkits: ['no-such-toolkit'] });
  assert.ok([200, 303].includes(res.statusCode));
  assert.equal((await KEYS.listKeys(t.workspaceId)).filter((k) => k.name === 'Bad Key').length, 0);
});

test('approvals: the owner decides through the tab and the SOP publishes; an API key cannot decide', async () => {
  const t = await tenant();
  await SOPS.proposeSop(t.workspaceId, t.projectId, SOP_DRAFT, { requester: ownerOf(t) });
  const [pending] = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  assert.ok(pending, 'the proposal queued a Tier 3 approval');
  const b = browser(t);
  const decided = await b.post(`/harness/decide?project=${t.projectId}`, { approval_id: pending.id, review_hash: pending.review_hash, decision: 'approve' });
  assert.equal(decided.statusCode, 200);
  const after = await P.listApprovals(t.workspaceId, { projectId: t.projectId });
  assert.notEqual(after.find((a) => a.id === pending.id).status, 'pending', 'the decision executed');
  assert.ok((await SOPS.listSops(t.workspaceId, t.projectId)).some((s) => s.slug === 'tab-tpo'), 'approving published the SOP — the policy path ran end to end');

  // A second proposal: an API key must not be able to decide it (relayed approval never counts).
  await SOPS.proposeSop(t.workspaceId, t.projectId, { ...SOP_DRAFT, slug: 'tab-tpo-3', title: 'Tab TPO three' }, { requester: ownerOf(t) });
  const [pending2] = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  const key = await KEYS.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'decider?', scopes: ['read', 'run', 'write', 'publish'] });
  const relay = await app.inject({ method: 'POST', url: `/harness/decide?project=${t.projectId}`, headers: { authorization: `Bearer ${key.raw}` }, payload: { approval_id: pending2.id, decision: 'approve' } });
  assert.notEqual(relay.statusCode, 200, 'a bearer-key decide attempt is not honoured');
  const still = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  assert.ok(still.some((a) => a.id === pending2.id), 'the approval is still pending — the relay decided nothing');
});

test('brain: the tab search box returns the ingested document', async () => {
  const t = await tenant();
  const adapter = CONN.createFixtureAdapter([
    { external_id: 'guide-1', title: 'Membrane guide', collection: 'knowledge', modified_at: '2026-01-15T00:00:00Z', text: '# Membrane guide\n\nWeld every seam at 1000 degrees and probe each one.\n' },
  ]);
  CONN.registerAdapter(`fixture-${t.workspaceId}`, adapter);
  const src = await SOURCES.connectSource(t.workspaceId, {
    projectId: t.projectId, type: `fixture-${t.workspaceId}`, name: 'Fixture Drive',
    scope: { folders: ['/'] }, mode: 'snapshot', consentBy: ownerOf(t),
  });
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, job.id);
  const tab = await TAB.assembleTab({ workspaceId: t.workspaceId, projectId: t.projectId, brainQuery: 'Membrane' });
  assert.ok(tab.brain.search && tab.brain.search.results.length >= 1, 'the assembler search finds the document');
  assert.ok(JSON.stringify(tab.brain.search.results).includes('Weld every seam'));
  const res = await browser(t).get(`/harness?project=${t.projectId}&brain_q=Membrane`);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('Membrane guide'), 'the rendered tab shows the search hit');
});

test('tenant isolation: workspace B\u2019s tab carries none of workspace A\u2019s keys or approvals', async () => {
  const a = await tenant();
  const b = await tenant();
  await KEYS.createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 'A-only key', scopes: ['read'] });
  await SOPS.proposeSop(a.workspaceId, a.projectId, SOP_DRAFT, { requester: ownerOf(a) });
  const tabB = await TAB.assembleTab({ workspaceId: b.workspaceId, projectId: b.projectId });
  assert.equal(tabB.keys.keys.length, 0);
  assert.equal(tabB.approvals.pending.length, 0);
  const res = await browser(b).get(`/harness?project=${b.projectId}`);
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes('A-only key'));
});

const { load } = await import('cheerio');
const llm = await import('../src/ai/llm.js');
const assistant = async (b, url) => {
  const res = await b.get(url);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['cache-control'] || '', /no-store/);
  const $ = load(res.body);
  assert.equal($('#models').length, 1);
  return $;
};

test('Classic and ROS expose project-specific model setup, and running a plan requires consent, the enabled workspace and one use', async (tc) => {
  const t = await tenant(), other = await tenant();
  const b = browser(t);
  const calls = [];
  tc.mock.method(llm.aiDeps, 'providerConfigured', p => p === 'openai');
  tc.mock.method(llm.aiDeps, 'chat', async ({ provider, user, workspaceId }) => {
    calls.push({ provider, user, workspaceId });
    return { model: 'gpt-4.1-mini', text: 'Plan <script>test</script>', usage: { input: 33, output: 4 } };
  });
  for (const shell of ['/harness', '/ros/harness']) {
    const page = shell + '?project=' + t.projectId;
    const post = shell + '/plan?project=' + t.projectId;
    await llm.saveAiSettings(t, { enabled: 0, provider: 'anthropic' });
    const off = await assistant(b, page);
    assert.equal(off('#models form').length, 0);
    assert.match(off('#models').text(), /AI Employee is off/);
    assert.equal(off('#models [data-plan-settings]').attr('href'), '/crm/ai-employee?project=' + t.projectId + '&tab=plan');
    assert.equal(off('#models [data-pair]').attr('href'), (shell.startsWith('/ros') ? '/ros/settings/api-mcp' : '/settings/api-keys') + '?project=' + t.projectId);
    assert.equal(calls.length, shell === '/harness' ? 0 : 1);
    await llm.saveAiSettings(t, { enabled: 1 });
    const $ = await assistant(b, page);
    const form = $('#models form');
    assert.equal(form.attr('action'), post + '#models');
    assert.equal(form.find('option[value="openai"]').prop('disabled'), false);
    assert.equal(form.find('select[name="provider"] option[selected]').val(), '', 'a disconnected default must not choose another vendor automatically');
    assert.equal(form.find('option[value="anthropic"]').prop('disabled'), true);
    assert.ok(form.find('[name="ticket"]').val());
    const payload = { ticket: form.find('[name="ticket"]').val(), approve: 'yes', topic: 'sales', provider: 'openai', question: 'How do I prioritize calls tomorrow?' };
    assert.equal((await b.post(post, { ...payload, approve: '' })).statusCode, 400);
    assert.equal((await b.post(post, { ...payload, provider: 'unknown' })).statusCode, 400);
    assert.equal((await b.post(post, { ...payload, project: other.projectId })).statusCode, shell === '/ros/harness' ? 404 : 400);
    assert.equal((await b.post(post, { ...payload, provider: 'anthropic' })).statusCode, 409);
    assert.equal((await b.post(post, { ...payload, question: 'please use sk-' + 'X'.repeat(25) })).statusCode, 400);
    const result = await b.post(post, payload);
    assert.equal(result.statusCode, 200);
    assert.match(result.headers['cache-control'] || '', /no-store/);
    assert.ok(result.body.includes('Plan &lt;script&gt;test&lt;/script&gt;'));
    assert.equal((await b.post(post, payload)).statusCode, 409);
    assert.equal(calls.at(-1).provider, 'openai');
    assert.equal(calls.at(-1).user, payload.question);
    assert.equal(calls.at(-1).workspaceId, t.workspaceId);
    assert.equal((await llm.aiSettings(t.workspaceId)).provider, 'anthropic', 'one prompt never changes the workspace default');
  }
  assert.equal(calls.length, 2);
  assert.equal((await llm.monthUsage(t.workspaceId)).calls, 2);
  assert.equal((await llm.monthUsage(other.workspaceId)).calls, 0);
});

test('assistant honors project, role, usage and app limits and redacts upstream errors', async (tc) => {
  const t = await tenant(), other = await tenant();
  const b = browser(t);
  tc.mock.method(llm.aiDeps, 'providerConfigured', p => p === 'openai');
  let asked = 0;
  tc.mock.method(llm.aiDeps, 'chat', async ({ user }) => {
    assert.match(user, /open_conversations/);
    assert.doesNotMatch(user, /Acme Roofing|example|phone|email/);
    asked++;
    throw new Error('private-provider-trace');
  });
  const next = (await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'North','north.example')", [t.workspaceId])).insertId;
  await llm.saveAiSettings(t, { enabled: 1, provider: 'openai', plan: 'capped', monthly_cap_dollars: '1.00' });
  const form = (await assistant(b, '/harness?project=' + t.projectId))('#models form');
  const payload = { ticket: form.find('[name="ticket"]').val(), approve: 'yes', topic: 'sales', provider: 'openai', question: 'Plan my meetings', totals: 'yes' };
  const post = '/harness/plan?project=' + t.projectId;
  assert.equal((await b.post('/harness/plan?project=' + other.projectId, payload)).statusCode, 404);
  assert.equal((await b.post('/harness/plan?project=' + next, payload)).statusCode, 409);
  assert.equal(asked, 0);
  const res = await b.post(post, payload);
  assert.equal(res.statusCode, 502);
  assert.ok(!res.body.includes('private-provider-trace'));
  assert.equal(asked, 1);
  const current = await assistant(b, '/harness?project=' + t.projectId);
  payload.ticket = current('#models form [name="ticket"]').val();
  await llm.recordUsage(t, { feature: 'ask', costMicro: 1000000 });
  assert.equal((await b.post(post, payload)).statusCode, 402);
  await setWorkspaceApps(t.workspaceId, ['crm'], { status: 'canceled' });
  const locked = await assistant(b, '/harness?project=' + t.projectId);
  assert.equal(locked('#models form, #models [data-plan-settings]').length, 0);
  assert.equal((await b.post(post, payload)).statusCode, 403);
  assert.equal(asked, 1);
});

test('business queue and approval decisions cannot cross projects', async () => {
  const t = await tenant(), other = await tenant();
  const next = (await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Next','next.example')", [t.workspaceId])).insertId;
  const { enqueue } = await import('../src/jobs.js');
  for (const [workspaceId,projectId] of [[t.workspaceId,t.projectId],[t.workspaceId,next],[other.workspaceId,other.projectId]])
    await enqueue('demo-harness-job', { projectId }, { workspaceId });
  const tab = await TAB.assembleTab(t);
  assert.equal(tab.status.queue.queued, 1);
  await SOPS.proposeSop(t.workspaceId, next, SOP_DRAFT, { requester: ownerOf(t) });
  const [approval] = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: next });
  for (const shell of ['/harness','/ros/harness']) {
    const res = await browser(t).post(shell + '/decide?project=' + t.projectId, { approval_id: approval.id, decision: 'reject' });
    assert.equal(res.statusCode, 404);
    assert.equal((await P.getApproval(t.workspaceId, approval.id)).status, 'pending');
  }
});

test('an SEO-only owner gets setup and MCP pairing with no Field data or paid planner in either shell', async () => {
  const t = await tenant();
  await setWorkspaceApps(t.workspaceId, ['field', 'crm'], { status: 'canceled' });
  const b = browser(t);
  for (const shell of ['/harness', '/ros/harness']) {
    const $ = await assistant(b, shell + '?project=' + t.projectId);
    assert.equal($('#models [data-pair]').attr('href'), '/settings/api-keys?project=' + t.projectId);
    assert.equal($('#models [data-plan-settings], #models form, .harness-tab form').length, 0);
    assert.equal($('.harness-tab a[href="/download"]').length, 1);
    assert.doesNotMatch($('.harness-tab').text(), /Open jobs|Project queue|The Brain|Create a key|Open A\/R/);
    assert.equal((await b.post(shell + '/plan?project=' + t.projectId, {})).statusCode, 403);
    assert.equal((await b.post(shell + '/keys?project=' + t.projectId, { name: 'Hidden create', scopes: ['read'] })).statusCode, 403);
  }
  assert.equal((await KEYS.listKeys(t.workspaceId)).length, 0);
});
