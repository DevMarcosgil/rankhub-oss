// W7 Stage 2 — Company Templates (flag AGENT_TEMPLATES, migration 890) — DB suite
// against the full app: export a real workspace setup (package + flow + SOP)
// into a saved template, the External User isolation pattern (a second workspace
// sees the built-ins but gets a 404 for the first workspace's saved template,
// never its document), install into the second workspace by document (packages
// owned by the importer, flows as drafts, SOP in the binder, the source
// workspace untouched), a member-role 403 on writes, and both shell pages
// rendering the templates section.
//   TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, getPool, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createFlowStore } = await import('../src/flows/flow-store.js');
const { publishSop } = await import('../src/harness/sops.js');
const { getSop } = await import('../src/harness/sops.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
const PLANTED = 'sk-live-FAKE00001111222233334444';
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  config.agentLibrary = true;
  config.agentTemplates = true;
  app = await buildApp({ logger: false });
});
after(async () => { config.agentTemplates = false; config.agentLibrary = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const mk = async (name) => (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${name.toLowerCase()}-${email.split('@')[0]}.example`])).insertId;
  const projectId = await mk('Alpha');
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b };
}

const json = (res) => JSON.parse(res.body);

function pkgPayload(over = {}) {
  return {
    name: 'Lead Intake Agent', role: 'Answers new leads',
    brief: { job: 'Answer every new lead within 5 minutes.', facts_rule: 'Facts only from the job record.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: ['Stop if the lead says STOP'],
    flow_bindings: [],
    ...over,
  };
}

async function seedSource(a) {
  // A flow whose settings carry a planted secret and whose pin data carries a
  // record payload — neither may cross into the exported template.
  const flowStore = createFlowStore({ pool: getPool() });
  const scope = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };
  const flow = await flowStore.createWorkflow(scope, {
    name: 'New Lead Nurture', slug: 'new-lead-nurture', description: 'Drafts follow-ups.', status: 'draft',
    trigger_kind: 'rankhub_event', trigger_event_key: 'lead.created',
    graph: { nodes: [{ id: 't1', name: 'New Lead', type: 'trigger.rankhub_event', parameters: { event_key: 'lead.created' } }], connections: {} },
    settings: { greeting: 'Hi there', api_key: PLANTED },
    pin_data: { t1: { customer_phone: '555-0199' } },
  });
  const created = await a.b.post(`/api/agents/packages?project=${a.projectId}`, pkgPayload({
    flow_bindings: [{ flow_id: flow.workflow.id, project_id: a.projectId, label: 'Nurture' }],
    sop_bindings: [{ ref: 'lead-intake', reason: 'The intake script' }],
  }));
  assert.equal(created.statusCode, 201, created.body);
  await publishSop(a.workspaceId, a.projectId, {
    slug: 'lead-intake', title: 'Lead Intake', description: 'How intake works.',
    body_md: 'Answer fast. Never invent a price.', references: [],
  }, { updatedBy: a.userId });
  return { flowId: flow.workflow.id };
}

test('export: a real workspace setup becomes a saved template; secrets and pin data never cross', async () => {
  const a = await tenant('tpl-export@example.com');
  await seedSource(a);
  const res = await a.b.post(`/api/agents/templates/export?project=${a.projectId}`, { name: 'Acme Home Services', description: 'Our setup', project_id: a.projectId });
  assert.equal(res.statusCode, 201, res.body);
  const out = json(res);
  assert.equal(out.template.slug, 'acme-home-services');
  assert.equal(out.template.origin, 'saved');
  const serialized = JSON.stringify(out.document);
  assert.ok(!serialized.includes(PLANTED), 'the planted flow key must not cross');
  assert.ok(!serialized.includes('555-0199'), 'pin data (a record payload) must not cross');
  assert.equal(out.document.packages.length, 1);
  assert.equal(out.document.flows.length, 1);
  assert.equal(out.document.flows[0].slug, 'new-lead-nurture');
  assert.equal(out.document.packages[0].flow_bindings[0].flow_slug, 'new-lead-nurture');
  assert.equal(out.document.sops.length, 1);
  assert.equal(out.document.sops[0].slug, 'lead-intake');
  assert.ok(out.report.stripped.length >= 1, 'the export report admits the settings key was stripped');
  // And it is listed for its own workspace.
  const list = json(await a.b.get(`/api/agents/templates?project=${a.projectId}`)).templates;
  assert.ok(list.some((t) => t.slug === 'acme-home-services' && t.origin === 'saved'));
  assert.ok(list.some((t) => t.slug === 'home-services-company-v1' && t.origin === 'builtin'));
});

test('isolation: another workspace gets the built-ins but a 404 for this workspace\'s saved template', async () => {
  const a = await tenant('tpl-iso-a@example.com');
  const b = await tenant('tpl-iso-b@example.com');
  await seedSource(a);
  await a.b.post(`/api/agents/templates/export?project=${a.projectId}`, { name: 'Acme Home Services', project_id: a.projectId });
  const bList = json(await b.b.get(`/api/agents/templates?project=${b.projectId}`)).templates;
  assert.ok(bList.every((t) => t.origin === 'builtin'), 'workspace B must not see A\'s saved template in the catalog');
  const bGet = await b.b.get(`/api/agents/templates/acme-home-services?project=${b.projectId}`);
  assert.equal(bGet.statusCode, 404);
  const bDel = await b.b.request({ method: 'DELETE', url: `/api/agents/templates/acme-home-services?project=${b.projectId}` });
  assert.equal(bDel.statusCode, 404);
  const bImport = await b.b.post(`/api/agents/templates/import?project=${b.projectId}`, { slug: 'acme-home-services', project_id: b.projectId });
  assert.equal(bImport.statusCode, 404);
  // A's template is still there, untouched.
  const aGet = await a.b.get(`/api/agents/templates/acme-home-services?project=${a.projectId}`);
  assert.equal(aGet.statusCode, 200);
});

test('install by document: the importer owns the copies, flows land as drafts, the source is untouched', async () => {
  const a = await tenant('tpl-src@example.com');
  const b = await tenant('tpl-dst@example.com');
  await seedSource(a);
  const exported = json(await a.b.post(`/api/agents/templates/export?project=${a.projectId}`, { name: 'Acme Home Services', project_id: a.projectId }));
  const res = await b.b.post(`/api/agents/templates/import?project=${b.projectId}`, { template: exported.document, project_id: b.projectId });
  assert.equal(res.statusCode, 201, res.body);
  const report = json(res).report;
  assert.deepEqual(report.errors, []);
  assert.equal(report.packages.created.length, 1);
  assert.equal(report.flows.created.length, 1);
  assert.equal(report.sops.created.length, 1);
  // B's package: owned by B, bound to B's own draft flow.
  const bPkgs = json(await b.b.get(`/api/agents/packages?project=${b.projectId}`)).packages;
  assert.equal(bPkgs.length, 1);
  assert.equal(bPkgs[0].author_workspace_id, b.workspaceId);
  const flowStore = createFlowStore({ pool: getPool() });
  const bFlows = await flowStore.listWorkflows({ workspaceId: b.workspaceId, projectId: b.projectId });
  assert.equal(bFlows.length, 1);
  assert.equal(bFlows[0].status, 'draft');
  assert.equal(bPkgs[0].flow_bindings[0].flow_id, Number(bFlows[0].id));
  // The SOP is in B's binder with its text.
  const sop = await getSop(b.workspaceId, b.projectId, 'lead-intake');
  assert.ok(sop && sop.sop.body_md.includes('Never invent a price'));
  // A still has exactly its own package and flow — the install wrote nothing there.
  const aPkgs = json(await a.b.get(`/api/agents/packages?project=${a.projectId}`)).packages;
  assert.equal(aPkgs.length, 1);
  const aFlows = await flowStore.listWorkflows({ workspaceId: a.workspaceId, projectId: a.projectId });
  assert.equal(aFlows.length, 1);
});

test('install a built-in by slug: Home Services Company v1 lands as drafts in both shells\' data', async () => {
  const b = await tenant('tpl-builtin@example.com');
  const res = await b.b.post(`/api/agents/templates/import?project=${b.projectId}`, { slug: 'home-services-company-v1', project_id: b.projectId });
  assert.equal(res.statusCode, 201, res.body);
  const report = json(res).report;
  assert.deepEqual(report.errors, []);
  assert.equal(report.packages.created.length, 5);
  assert.equal(report.flows.created.length, 3);
  assert.equal(report.sops.created.length, 4);
  const bPkgs = json(await b.b.get(`/api/agents/packages?project=${b.projectId}`)).packages;
  const team = bPkgs.find((p) => p.kind === 'team');
  assert.ok(team, 'the team package installed');
  const ids = new Set(bPkgs.map((p) => p.id));
  assert.ok(team.team.members.every((m) => ids.has(m.package_id)), 'team manifest points at the importer\'s own packages');
});

test('roles: a workspace member cannot export or import (owner/admin only)', async () => {
  const a = await tenant('tpl-roles@example.com');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)',
    [a.workspaceId, 'tpl-member@example.com', 'x', 'Member', 'member']);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [u.insertId, a.workspaceId, 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const exp = await mb.post(`/api/agents/templates/export?project=${a.projectId}`, { name: 'Nope', project_id: a.projectId });
  assert.equal(exp.statusCode, 403);
  const imp = await mb.post(`/api/agents/templates/import?project=${a.projectId}`, { slug: 'home-services-company-v1', project_id: a.projectId });
  assert.equal(imp.statusCode, 403);
});

test('pages: both shells render the Company templates section', async () => {
  const a = await tenant('tpl-pages@example.com');
  const classic = await a.b.get(`/agents?project=${a.projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.ok(classic.body.includes('Company templates'), 'Classic page carries the templates section');
  assert.ok(classic.body.includes('Home Services Company v1'), 'Classic page lists the built-in template');
  const ros = await a.b.get(`/ros/agents?project=${a.projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.ok(ros.body.includes('Company templates'), 'ROS page carries the templates section');
  assert.ok(ros.body.includes('Beattyville Facility Pack'), 'ROS page lists the built-in facility pack');
});
