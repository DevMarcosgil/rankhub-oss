// CEO-operability B5 (2026-12-20, Claude) — DB half + schema sweep. Run one file at
// a time with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_ceo5 node --test test/harness.ceo-project-scope.test.js
// Audit F13/N1/N1b: an unscoped field_jobs call silently answered for Project 1
// (Acme Property Group) instead of refusing — for a CEO agent a silently-wrong-
// business answer is worse than any error. Business tools (crm, field, books,
// concierge, pm, harness) now refuse every unscoped call with one structured
// project_required, foreign/unknown projects answer the same structured
// unknown_project everywhere, and the MCP + REST schemas mark project required
// on project-scoped tools. Non-business reads keep their documented default.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ceo5';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool, inputSchemaFor } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { findTool } = await import('../src/ia.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'agency', email: `ceo5-${seq}@example.com`, password: 'longenough123', workspaceName: `CEO B5 ${seq}` });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'First', `ceo5-a-${seq}.example`])).insertId);
  const project2Id = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Second', `ceo5-b-${seq}.example`])).insertId);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await createKey({ workspaceId, userId, name: 'ceo5 test', scopes: ['read', 'run', 'write'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: keyRow };
  return { workspaceId, userId, projectId, project2Id, workspace, user, auth };
}
const call = (t, toolkit, slug, args) => runTool({ auth: t.auth, toolkit, slug, args, log: { error() {} } });

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('B5: an unscoped business read refuses project_required — it never silently answers for the first project', async () => {
  const t = await tenant();
  for (const [toolkit, slug] of [['field', 'board'], ['crm', 'tasks'], ['books', 'reports'], ['harness', 'brief']]) {
    const r = await call(t, toolkit, slug, {});
    assert.equal(r.status, 400, `${toolkit}/${slug} unscoped must be 400, got ${r.status}`);
    assert.equal(r.body.error, 'project_required', `${toolkit}/${slug} must answer project_required, got ${JSON.stringify(r.body).slice(0, 160)}`);
  }
});

test('B5: a scoped business read still works, and project_domain scopes too', async () => {
  const t = await tenant();
  const byId = await call(t, 'field', 'board', { project: t.project2Id });
  assert.notEqual(byId.body.error, 'project_required');
  assert.equal(byId.body.project?.id, t.project2Id, 'the answer is the named project, not the first');
  const byDomain = await call(t, 'field', 'board', { project_domain: `ceo5-b-${seq}.example` });
  assert.equal(byDomain.body.project?.id, t.project2Id);
});

test('B5: unknown and foreign projects answer the same structured unknown_project shape', async () => {
  const t = await tenant();
  const other = await tenant();
  for (const proj of [999999, other.projectId]) {
    const r = await call(t, 'harness', 'brief', { project: proj });
    assert.equal(r.status, 404, `project ${proj} must be 404, got ${r.status}`);
    assert.equal(r.body.error, 'unknown_project', `project ${proj} must answer the structured shape, got ${JSON.stringify(r.body).slice(0, 160)}`);
    assert.ok(!('statusCode' in r.body && 'error' in r.body && r.body.error === 'Not Found'), 'never the raw Fastify 404 body');
  }
});

test('B5: over real HTTP the unknown-project answer is the structured shape, never the raw Fastify 404 (the pre-resolution leak)', async () => {
  // The app-level route wrapper pre-resolves a well-formed project id via
  // ownedProject, which throws before dispatch; uncaught, Fastify's default
  // error handler renders {statusCode, error: 'Not Found', message: 'Project
  // not found'} — the exact body the audit captured. API surfaces must get
  // the structured unknown_project instead. (Found in live verification,
  // Dec 20: runTool returned the right shape; the HTTP layer did not.)
  const t = await tenant();
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  try {
    const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ceo5 http', scopes: ['read', 'run', 'write'] });
    const res = await app.inject({ method: 'POST', url: '/api/v1/tools/harness/brief', headers: { authorization: `Bearer ${k.raw}` }, payload: { project: 999999 } });
    assert.equal(res.statusCode, 404, `expected 404, got ${res.statusCode}: ${res.body.slice(0, 160)}`);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.error, 'unknown_project', `expected the structured shape, got: ${res.body.slice(0, 160)}`);
    const good = await app.inject({ method: 'POST', url: '/api/v1/tools/harness/brief', headers: { authorization: `Bearer ${k.raw}` }, payload: { project: t.projectId } });
    assert.notEqual(JSON.parse(good.body).error, 'unknown_project', 'a real project still dispatches');
  } finally { await app.close(); }
});

test('B5: non-business reads keep the documented first-project default', async () => {
  const t = await tenant();
  const found = findTool('seo', 'domain-overview');
  assert.ok(found, 'seo/domain-overview exists in the catalog');
  const r = await call(t, 'seo', 'domain-overview', {});
  assert.notEqual(r.body.error, 'project_required', 'SEO reads are not business tools — the default stays');
});

test('B5: the REST input schema marks project required for business tools only', () => {
  const field = findTool('field', 'board');
  const seo = findTool('seo', 'domain-overview');
  assert.ok((inputSchemaFor({ ...field.tool, toolkit: 'field' }).required || []).includes('project'), 'field/board schema requires project');
  assert.ok(!(inputSchemaFor({ ...seo.tool, toolkit: 'seo' }).required || []).includes('project'), 'seo schema does not require project');
});

test('B5: MCP schema sweep — every project-scoped business tool requires project', async () => {
  const mt = await import('../src/api/mcp-tools.js');
  const tools = mt.visibleTools(() => true);
  // Genuinely not project-scoped business names: they name their scope another
  // way (a job id, a page id) or are workspace-level. Named, with reasons — any
  // OTHER business tool missing required project fails this sweep.
  const EXEMPT = {
    field_plan_upload_link: 'scoped by job_id, not by project',
    field_plan_sheet: 'scoped by page_id, not by project',
    harness_activity: 'workspace-level packaging transparency read; no project argument exists',
  };
  const offenders = [];
  for (const tool of tools) {
    if (!/^(crm_|field_|books_|pm_|concierge_|harness_)/.test(tool.name)) continue;
    if (EXEMPT[tool.name]) continue;
    if (!tool.inputSchema?.properties?.project) { offenders.push(`${tool.name} (no project property)`); continue; }
    if (!(tool.inputSchema.required || []).includes('project')) offenders.push(tool.name);
  }
  assert.deepEqual(offenders, [], `project-scoped MCP tools not requiring project: ${offenders.join(', ')}`);
});
