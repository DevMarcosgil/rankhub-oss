// Harness Wave 8d — Packaging hooks (rides HARNESS_CUSTOM_TOOLS, no new flag,
// no migration): export/import of custom-tool definitions + seat profiles in
// the §8.5 envelope. An export is a file a customer can hold: definitions in
// the constitution's file-shaped JSON, secrets as references only (values live
// in the sealed store and are never read by export), provenance recorded. An
// import lands as DRAFT in the importing workspace — provenance rewritten from
// the importing context (author = importing workspace/actor, source_tool_id =
// the origin tool's id), never trusted from the bundle — and activation stays
// the Tier 3 owner act it is for any new tool (Decision 2: author ≠ approver).
// Seat profiles travel in the same envelope, matched to the importing
// workspace's members by email; workspace-local references (project ids) do
// not travel. Tenant isolation is the External User standard throughout.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w8d node --test test/harness.packaging-io.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_TAB = '1';
process.env.VAULT_MASTER_KEY = 'x'.repeat(32);
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_CUSTOM_TOOLS = '1';
process.env.HARNESS_SEATS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8d';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const CT = await import('../src/harness/custom-tools.js');
const SEATS = await import('../src/harness/seats.js');
const RUN = await import('../src/harness/custom-tools-run.js');
const PKG = await import('../src/harness/packaging-io.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w8d-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W8D Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w8d-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function member(t, email, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)',
    [t.workspaceId, email, hashPassword('longenough123'), 'Member', role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [Number(r.insertId), t.workspaceId, role]);
  const user = await one('SELECT * FROM users WHERE id=?', [Number(r.insertId)]);
  return { userId: Number(r.insertId), user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
async function keyAuth(t, scopes) {
  if (scopes.some(s => s.startsWith('tool:') || s.startsWith('toolkit:'))) scopes = [...scopes, 'tool:harness/brief'];
  else scopes = [...scopes, 'toolkit:harness', 'toolkit:custom'];
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w8d test', scopes, maxSpendUsdMonth: 10 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
}
async function call(auth, toolkit, slug, args = {}) {
  if (args.run && auth.kind === 'api-key') {
    const brief = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: args.project } });
    args = { ...args, brief_receipt: brief.body.brief_receipt };
  }
  return runTool({ auth, toolkit, slug, args });
}
async function decide(ws, id, { auth }) {
  const item = await P.getApproval(ws, id);
  return P.executeApproval(ws, id, { auth, projectId: item.project_id, reviewHash: item.review_hash });
}
async function mgmt(auth, t, action, params = {}, extra = {}) {
  if (auth.kind === 'session' && auth.user.role === 'owner' && ['define', 'update'].includes(action)) {
    t.author ??= (await keyAuth(t, ['read', 'run', 'write'])).auth;
    auth = t.author;
  }
  return call(auth, 'harness', 'custom-tools', { project: t.projectId, run: true, action, params, ...extra });
}
const SECRET = 'ct-secret-value-9f8e7d6c';
function defInput(over = {}) {
  return {
    slug: 'lead-pinger',
    title: 'Lead Pinger',
    description: 'Pings the shop webhook when a lead needs a callback.',
    endpoint: { url: 'https://hooks.example.com/ping', cost_usd: 0.02, method: 'POST', auth: { type: 'bearer', secret_ref: 'pinger-key' } },
    input_schema: { type: 'object', properties: { phone: { type: 'string' } }, required: ['phone'] },
    flags: { moves_money: false, external_audience: false, reversible: true },
    declared_class: 'action',
    ...over,
  };
}
const wire = (def) => ({ ...def, endpoint: JSON.stringify(def.endpoint), input_schema: JSON.stringify(def.input_schema), flags: JSON.stringify(def.flags) });

// Build an ACTIVE tool in workspace t (authored by its key, approved by its owner).
async function activeTool(t, over = {}) {
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const defined = await mgmt(ownerAuth(t), t, 'define', wire(defInput(over)));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const toolId = defined.body.tool.id;
  const sec = await mgmt(ownerAuth(t), t, 'set-secret', { name: 'pinger-key', value: SECRET });
  assert.equal(sec.status, 200, JSON.stringify(sec.body));
  const queued = await mgmt(key, t, 'activate', { tool_id: toolId });
  assert.equal(queued.body.state, 'queued', JSON.stringify(queued.body));
  await decide(t.workspaceId, queued.body.approval_id, { auth: ownerAuth(t) });
  const tool = await CT.getTool(t.workspaceId, toolId);
  assert.equal(tool.status, 'active');
  return { tool, key };
}

let transportCalls = [];
before(() => {
  assert.ok(ok, 'test database must be available');
  RUN.__setTransport(async (req) => { transportCalls.push(req); return { status: 200, headers: {}, body: JSON.stringify({ result: { pong: true }, cost_usd: 0.02 }) }; });
});
after(async () => { RUN.__setTransport(null); await closePool(); });
beforeEach(async () => { await resetTables(); transportCalls = []; });

test('export: bundle carries the definition + provenance, secret refs by name only, never a secret value', async () => {
  const a = await tenant();
  const { tool } = await activeTool(a);
  const bundle = await PKG.buildExport(a.workspaceId, {});
  assert.equal(bundle.format, 'rankhub-harness-package');
  assert.equal(bundle.format_version, 1);
  assert.equal(bundle.tools.length, 1);
  const rec = bundle.tools[0];
  assert.equal(rec.slug, 'lead-pinger');
  assert.equal(rec.kind, 'endpoint');
  assert.deepEqual(rec.endpoint, tool.active_version.endpoint);
  assert.deepEqual(rec.input_schema, tool.active_version.input_schema);
  assert.equal(rec.version.content_hash, tool.active_version.content_hash);
  assert.equal(rec.version.status, 'approved');
  assert.deepEqual(rec.secret_refs, ['pinger-key']);
  assert.equal(rec.provenance.author_workspace_id, a.workspaceId);
  assert.equal(rec.provenance.tool_id, tool.id);
  const serialized = JSON.stringify(bundle);
  assert.ok(!serialized.includes(SECRET), 'the sealed secret value appears nowhere in the export');
  assert.equal(CT.containsCredential(bundle), false, 'export passes the credential scan');
});

test('preview: shows exactly what an export contains — slugs, versions, hashes, secret refs by name, no values, no definition bodies', async () => {
  const a = await tenant();
  await activeTool(a);
  const preview = await PKG.previewExport(a.workspaceId, {});
  assert.equal(preview.tools.length, 1);
  assert.equal(preview.tools[0].slug, 'lead-pinger');
  assert.deepEqual(preview.tools[0].secret_refs, ['pinger-key']);
  assert.deepEqual(preview.secret_refs, ['pinger-key']);
  const serialized = JSON.stringify(preview);
  assert.ok(!serialized.includes(SECRET));
  assert.ok(!serialized.includes('hooks.example.com/ping'), 'preview names contents, it does not carry the definition bodies');
});

test('round-trip: export from A → import into B lands as draft with provenance rewritten, same content hash, and identical behavior after B activates it', async () => {
  const a = await tenant();
  const b = await tenant();
  const { tool: aTool } = await activeTool(a);
  const bundle = await PKG.buildExport(a.workspaceId, {});

  const { auth: bKey } = await keyAuth(b, ['read', 'run', 'write']);
  const imported = await PKG.importPackage(b.workspaceId, bundle, { user_id: null, api_key_id: bKey.apiKeyId ?? null, kind: 'api-key' });
  assert.equal(imported.tools.imported.length, 1, JSON.stringify(imported));
  assert.deepEqual(imported.tools.refused, []);
  const bTool = await CT.getTool(b.workspaceId, imported.tools.imported[0].tool_id);
  // Lands as an inert draft: not active, not callable.
  assert.equal(bTool.status, 'draft');
  assert.equal(bTool.active_version, null);
  const early = await call(bKey, 'custom', 'lead-pinger', { project: b.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(early.status, 404, 'an imported draft is invisible to dispatch until B activates it');
  // Provenance rewritten from the importing context, lineage kept.
  assert.equal(bTool.author_workspace_id, b.workspaceId);
  assert.equal(bTool.source_tool_id, aTool.id);
  assert.equal(bTool.versions.length, 1);
  assert.equal(bTool.versions[0].version_num, 1);
  assert.equal(bTool.versions[0].content_hash, aTool.active_version.content_hash, 'same definition bytes → same content hash');
  assert.deepEqual(bTool.versions[0].endpoint, aTool.active_version.endpoint);
  assert.deepEqual(bTool.versions[0].input_schema, aTool.active_version.input_schema);

  // B seals its own secret under the referenced name, activates through the
  // Tier 3 queue (author = the importing key, approver = B's owner), invokes.
  const sec = await mgmt(ownerAuth(b), b, 'set-secret', { name: 'pinger-key', value: SECRET });
  assert.equal(sec.status, 200, JSON.stringify(sec.body));
  const queued = await mgmt(bKey, b, 'activate', { tool_id: bTool.id });
  assert.equal(queued.body.state, 'queued', JSON.stringify(queued.body));
  await decide(b.workspaceId, queued.body.approval_id, { auth: ownerAuth(b) });
  const res = await call(bKey, 'custom', 'lead-pinger', { project: b.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.pong, true);
  assert.equal(transportCalls.length, 1);
  assert.equal(transportCalls[0].url, 'https://hooks.example.com/ping');
});

test('tampered provenance is rewritten, never trusted: author ids, status, version and hash in the bundle are all recomputed', async () => {
  const a = await tenant();
  const b = await tenant();
  const { tool: aTool } = await activeTool(a);
  const bundle = await PKG.buildExport(a.workspaceId, {});
  bundle.tools[0].provenance.author_workspace_id = 999999;
  bundle.tools[0].provenance.author_user_id = 424242;
  bundle.tools[0].provenance.tool_id = aTool.id; // lineage pointer stays the origin id
  bundle.tools[0].version.content_hash = 'deadbeef'.repeat(8);
  bundle.tools[0].version.version_num = 99;
  bundle.tools[0].version.status = 'approved';
  const imported = await PKG.importPackage(b.workspaceId, bundle, { user_id: b.userId, api_key_id: null, kind: 'session' });
  assert.equal(imported.tools.imported.length, 1, JSON.stringify(imported));
  const bTool = await CT.getTool(b.workspaceId, imported.tools.imported[0].tool_id);
  assert.equal(bTool.author_workspace_id, b.workspaceId, 'author workspace is the importing workspace, not the bundle’s claim');
  assert.equal(bTool.author_user_id, b.userId, 'author is the importing actor');
  assert.equal(bTool.source_tool_id, aTool.id);
  assert.equal(bTool.status, 'draft', 'a bundle claiming approved status still lands as draft');
  assert.equal(bTool.versions[0].version_num, 1);
  assert.equal(bTool.versions[0].content_hash, aTool.active_version.content_hash, 'hash recomputed from the definition bytes');
});

test('import refuses a bundle carrying a secret-shaped string, and skips a slug the workspace already has', async () => {
  const a = await tenant();
  const b = await tenant();
  await activeTool(a);
  const bundle = await PKG.buildExport(a.workspaceId, {});
  const poisoned = JSON.parse(JSON.stringify(bundle));
  poisoned.tools[0].description = 'call it with ' + 'sk-' + 'A'.repeat(24) + ' please';
  await assert.rejects(() => PKG.importPackage(b.workspaceId, poisoned, { user_id: b.userId, kind: 'session' }),
    (e) => e.code === 'package_contains_secret');
  assert.equal((await CT.listTools(b.workspaceId)).length, 0, 'nothing was imported from the poisoned bundle');

  const first = await PKG.importPackage(b.workspaceId, bundle, { user_id: b.userId, kind: 'session' });
  assert.equal(first.tools.imported.length, 1);
  const second = await PKG.importPackage(b.workspaceId, bundle, { user_id: b.userId, kind: 'session' });
  assert.equal(second.tools.imported.length, 0);
  assert.equal(second.tools.skipped.length, 1);
  assert.equal(second.tools.skipped[0].reason, 'slug_taken');
  assert.equal((await CT.listTools(b.workspaceId)).length, 1, 'no duplicate was created');
});

test('seat profiles round-trip by email: posture, collections, theme and note preserved; the workspace-local project default does not travel', async () => {
  const a = await tenant();
  const b = await tenant();
  const sharedEmail = 'bench@example.com';
  const mA = await member(a, sharedEmail);
  // users.email is globally unique: the same person is one user row holding a
  // membership in each workspace — that membership is what import matches on.
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [mA.userId, b.workspaceId, 'member']);
  await SEATS.saveSeatProfile(a.workspaceId, mA.userId, {
    default_project_id: a.projectId,
    posture_ceiling: ['toolkit:custom', 'toolkit:harness'],
    posture: ['toolkit:custom'],
    brain_collections: ['ops'], sop_collections: ['field'],
    theme: { accent: '#1f3a5f' }, note: 'bench note', landing: { lead: 'sops' },
  }, { user_id: a.userId, kind: 'session' });

  const bundle = await PKG.buildExport(a.workspaceId, {});
  assert.equal(bundle.seats.length, 1);
  assert.equal(bundle.seats[0].seat_email, sharedEmail);
  assert.ok(!('default_project_id' in bundle.seats[0].profile), 'project ids are workspace-local and stay out of the envelope');

  const imported = await PKG.importPackage(b.workspaceId, bundle, { user_id: b.userId, kind: 'session' });
  assert.equal(imported.seats.imported.length, 1, JSON.stringify(imported));
  const profile = await SEATS.getSeatProfile(b.workspaceId, mA.userId);
  assert.deepEqual(profile.posture, ['toolkit:custom']);
  assert.deepEqual(profile.brain_collections, ['ops']);
  assert.deepEqual(profile.sop_collections, ['field']);
  assert.deepEqual(profile.theme, { accent: '#1f3a5f' });
  assert.equal(profile.note, 'bench note');
  assert.equal(profile.default_project_id, null, 'the importing workspace’s profile carries no foreign project id');

  // A seat with no member in the importing workspace is skipped, not invented.
  const ghost = await PKG.buildExport(a.workspaceId, {});
  ghost.seats.push({ seat_email: 'ghost@example.com', profile: { note: 'boo' } });
  const again = await PKG.importPackage(b.workspaceId, ghost, { user_id: b.userId, kind: 'session' });
  assert.ok(again.seats.skipped.some((s) => s.seat_email === 'ghost@example.com' && s.reason === 'seat_not_in_workspace'));
});

test('tenant isolation: an export from B never contains A’s tools, importing A’s bundle into B writes nothing in A, and foreign tool ids select nothing', async () => {
  const a = await tenant();
  const b = await tenant();
  const { tool: aTool } = await activeTool(a);
  const bBundle = await PKG.buildExport(b.workspaceId, {});
  assert.equal(bBundle.tools.length, 0);
  const foreignPick = await PKG.buildExport(b.workspaceId, { toolIds: [aTool.id] });
  assert.equal(foreignPick.tools.length, 0, 'a tool id from another workspace resolves to nothing here');
  const bundle = await PKG.buildExport(a.workspaceId, {});
  await PKG.importPackage(b.workspaceId, bundle, { user_id: b.userId, kind: 'session' });
  assert.equal((await CT.listTools(a.workspaceId)).length, 1, 'A is untouched by B’s import');
  assert.equal((await CT.getTool(a.workspaceId, aTool.id)).status, 'active');
});

test('provenance is locked after activation: edits, new versions and rollback never move author or lineage fields', async () => {
  const a = await tenant();
  const { tool, key } = await activeTool(a);
  const beforeRow = await one('SELECT author_user_id, author_api_key_id, author_workspace_id, source_tool_id FROM harness_custom_tools WHERE id = ?', [tool.id]);
  const edited = await CT.createVersion(a.workspaceId, tool.id, defInput({ description: 'Pings the shop webhook — v2 wording.' }), { api_key_id: key.apiKeyId });
  assert.equal(edited.unchanged, false);
  const queued = await mgmt(key, a, 'activate', { tool_id: tool.id, version_id: edited.version.id });
  await decide(a.workspaceId, queued.body.approval_id, { auth: ownerAuth(a) });
  await CT.rollbackToVersion(a.workspaceId, tool.id, tool.active_version.id);
  const afterRow = await one('SELECT author_user_id, author_api_key_id, author_workspace_id, source_tool_id FROM harness_custom_tools WHERE id = ?', [tool.id]);
  assert.deepEqual(
    { author_user_id: afterRow.author_user_id, author_api_key_id: afterRow.author_api_key_id, author_workspace_id: Number(afterRow.author_workspace_id), source_tool_id: afterRow.source_tool_id },
    { author_user_id: beforeRow.author_user_id, author_api_key_id: beforeRow.author_api_key_id, author_workspace_id: Number(beforeRow.author_workspace_id), source_tool_id: beforeRow.source_tool_id });
});

test('dispatch surface: export / preview / import actions ride the harness/custom-tools tool', async () => {
  const a = await tenant();
  const b = await tenant();
  await activeTool(a);
  const { auth: aKey } = await keyAuth(a, ['read', 'run', 'write']);
  const exp = await mgmt(aKey, a, 'package-export');
  assert.equal(exp.status, 200, JSON.stringify(exp.body));
  assert.equal(exp.body.bundle.tools.length, 1);
  const prev = await mgmt(aKey, a, 'package-preview');
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.preview.tools[0].slug, 'lead-pinger');

  const { auth: bKey } = await keyAuth(b, ['read', 'run', 'write']);
  const imp = await mgmt(bKey, b, 'package-import', { bundle: JSON.stringify(exp.body.bundle) });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.equal(imp.body.imported.tools.imported.length, 1);
  assert.equal((await CT.listTools(b.workspaceId)).length, 1);
});
