// Harness Stage 9 — Realty Vertical Pack application + Custody Export (DB).
// (1) The pack applies ONLY through the governed path: an owner session
// applying it to the caller's own workspace, or to a Stage 4 rehearsal
// tenant the caller created. The proof tenant here is a PROJECT-22-style
// rehearsal tenant (a real fresh tenant marked settings.rehearsal) — never
// a live workspace. Read-back comes from the tenant's real state:
// constitution (owner-sourced, realty services, NO price anchors — the
// blanks stay blanks), 3 draft role packages, 4 draft SOP documents,
// Brain categories recorded as structure only.
// (2) Custody export: one owner-session-only action (ownerPageScope —
// API keys refused at the route) exporting the caller's whole workspace:
// jobs, books summary, Brain documents WITH provenance, and the 8d
// harness package. Tenant isolation: a second workspace's export contains
// none of the first workspace's data, in either direction.
// Run with its own database: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SEATS = '1';
process.env.HARNESS_CUSTOM_TOOLS = '1';
process.env.HARNESS_VERTICAL_PACKS = '1';
process.env.HARNESS_CUSTODY_EXPORT = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage9';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const RH = await import('../src/harness/rehearsal.js');
const VP = await import('../src/agents/vertical-packs.js');
const CE = await import('../src/harness/custody-export.js');
const BRAIN = await import('../src/harness/brain/documents.js');
const { getConstitution } = await import('../src/harness/constitution.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { parseScopes } = await import('../src/security.js');

let seq = 0;
let app;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `s9-${seq}@example.com`, password: 'longenough123', workspaceName: `S9 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Home Co', `s9-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const ownerActor = (t) => ({ user_id: t.userId, workspace_id: t.workspaceId, role: 'owner', kind: 'session' });
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- (1) the realty pack on a rehearsal tenant ----------------

test('pack applies to a PROJECT-22 rehearsal tenant and reads back from its real state', async () => {
  const home = await tenant();
  const created = await RH.createRehearsalWorkspace({ actor: ownerActor(home), name: 'Stage 9 Realty Rehearsal' });
  const report = await VP.applyVerticalPack('realty-vertical-v1', {
    actor: ownerActor(home), workspaceId: created.workspace_id, projectId: created.project_id,
  });
  assert.equal(report.pack_slug, 'realty-vertical-v1');
  assert.equal(report.constitution, 'applied');
  assert.deepEqual(report.roles_created.map((r) => r.slug), ['realty-agent', 'transaction-coordinator', 'showing-assistant']);
  assert.deepEqual(report.sops_created, ['listing-intake', 'showing-follow-up', 'offer-packet-assembly', 'closing-checklist']);
  assert.ok(report.owner_blanks.length >= 3, 'the money anchors are reported as owner blanks to fill');
  assert.ok(report.brain_categories.length >= 5);

  // Read-back: constitution is owner-sourced now, carries the realty
  // services, and — critically — ZERO price anchors: blanks stay blanks.
  const constitution = await getConstitution(created.workspace_id, created.project_id);
  assert.equal(constitution.source, 'owner');
  assert.ok(constitution.record.services.some((s) => /listing/i.test(s)), 'realty services landed');
  assert.deepEqual(constitution.record.price_anchors, [], 'no price anchor was invented or filled');

  // Roles landed as DRAFT packages in the rehearsal tenant only.
  const pkgs = await q('SELECT slug, status FROM va_agent_packages WHERE workspace_id = ? ORDER BY slug', [created.workspace_id]);
  assert.deepEqual(pkgs.map((p) => [p.slug, p.status]), [
    ['realty-agent', 'draft'], ['showing-assistant', 'draft'], ['transaction-coordinator', 'draft'],
  ]);
  const homePkgs = await q('SELECT COUNT(*) AS c FROM va_agent_packages WHERE workspace_id = ?', [home.workspaceId]);
  assert.equal(Number(homePkgs[0].c), 0, 'nothing leaked into the home workspace');

  // SOPs landed as DRAFT Brain documents (never published live by an apply).
  const sops = await q("SELECT slug, status FROM brain_documents WHERE workspace_id = ? AND collection = 'procedures' ORDER BY slug", [created.workspace_id]);
  assert.deepEqual(sops.map((s) => [s.slug, s.status]), [
    ['closing-checklist', 'draft'], ['listing-intake', 'draft'], ['offer-packet-assembly', 'draft'], ['showing-follow-up', 'draft'],
  ]);

  // The rehearsal checklist now sees the packages — the pack is real state.
  const status = await RH.rehearsalStatus(created.workspace_id, { actor: ownerActor(home) });
  assert.equal(status.checklist.agent_packages, 3);
  assert.equal(status.checklist.constitution.ratified, true);

  // Second apply is a no-op report, not a duplicate write.
  const again = await VP.applyVerticalPack('realty-vertical-v1', {
    actor: ownerActor(home), workspaceId: created.workspace_id, projectId: created.project_id,
  });
  assert.equal(again.already_applied, true);
  const pkgs2 = await q('SELECT COUNT(*) AS c FROM va_agent_packages WHERE workspace_id = ?', [created.workspace_id]);
  assert.equal(Number(pkgs2[0].c), 3, 're-apply created nothing new');
});

test('pack authority: a stranger workspace is invisible, an API key is refused at the tool', async () => {
  const home = await tenant();
  const stranger = await tenant();
  await assert.rejects(
    () => VP.applyVerticalPack('realty-vertical-v1', { actor: ownerActor(home), workspaceId: stranger.workspaceId, projectId: stranger.projectId }),
    /not found/i, 'tenant isolation: another owner\'s workspace is not found through this surface');
  await assert.rejects(
    () => VP.applyVerticalPack('realty-vertical-v1', { actor: { user_id: home.userId, workspace_id: home.workspaceId, role: 'owner', kind: 'api-key' }, workspaceId: home.workspaceId, projectId: home.projectId }),
    /owner-session/i, 'API keys are refused — pack application is an owner-session act');

  // Tool surface: an API-key caller gets the owner_only refusal.
  const k = await K.createKey({ workspaceId: home.workspaceId, userId: home.userId, name: 's9 key', scopes: ['read', 'run', 'write'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const keyAuth = { user: home.user, workspace: home.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const refused = await runTool({ auth: keyAuth, toolkit: 'harness', slug: 'vertical-pack', args: { project: home.projectId, action: 'apply', pack_slug: 'realty-vertical-v1', run: true, confirm: true } });
  assert.equal(refused.status, 403, `api key refused (got ${refused.status})`);
});

// ---------------- (2) custody export ----------------

async function seedCustodyData(t, marker) {
  await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, status, address) VALUES (?,?,?,?,?)',
    [t.workspaceId, t.projectId, `S9-${marker}`, 'Needs Bid', `${marker} Street`]);
  const acct = await q('INSERT INTO books_accounts (workspace_id, project_id, number, name, type) VALUES (?,?,?,?,?)',
    [t.workspaceId, t.projectId, `S9${marker.slice(0, 2)}`, `${marker} Income`, 'income']);
  const j = await q('INSERT INTO books_journal (workspace_id, project_id, entry_date, memo, source_kind, source_id) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, '2026-12-01', `${marker} memo`, 'manual', 1]);
  await q('INSERT INTO books_journal_lines (workspace_id, project_id, journal_id, account_id, debit_cents, credit_cents) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, Number(j.insertId), Number(acct.insertId), 12300, 0]);
  await BRAIN.createDocument(t.workspaceId, {
    projectId: t.projectId, collection: 'knowledge', slug: `s9-${marker.toLowerCase()}`,
    title: `${marker} Brain Doc`, bodyMd: `body of ${marker}`,
    provenance: { via: 'test', marker },
  });
}

test('custody export: whole workspace with provenance, and total tenant isolation', async () => {
  const a = await tenant();
  const b = await tenant();
  await seedCustodyData(a, 'ALPHA');
  await seedCustodyData(b, 'BRAVO');

  const bundleA = await CE.buildCustodyExport(a.workspaceId, { actor: ownerActor(a) });
  assert.equal(bundleA.format, 'rankhub-custody-export');
  assert.equal(bundleA.manifest.workspace_id, a.workspaceId);
  assert.equal(bundleA.manifest.sections.jobs, 1);
  assert.equal(bundleA.manifest.sections.brain_documents, 1);
  assert.equal(bundleA.manifest.sections.books.entries, 1);
  assert.equal(bundleA.manifest.sections.books.debit_cents, 12300);
  assert.equal(bundleA.manifest.harness_package_included, true, 'the 8d package export rides inside the bundle');
  assert.ok(bundleA.harness_package && bundleA.harness_package.format === 'rankhub-harness-package');
  const docA = bundleA.brain_documents.find((d) => d.slug === 's9-alpha');
  assert.ok(docA, 'brain document exported');
  assert.equal(docA.provenance.marker, 'ALPHA', 'brain documents carry their provenance');
  assert.match(docA.body_md, /body of ALPHA/);
  assert.ok(bundleA.jobs.some((j) => j.job_code === 'S9-ALPHA'));

  const rawA = JSON.stringify(bundleA);
  assert.ok(!rawA.includes('BRAVO'), 'workspace A export contains NONE of workspace B\'s data');
  const bundleB = await CE.buildCustodyExport(b.workspaceId, { actor: ownerActor(b) });
  const rawB = JSON.stringify(bundleB);
  assert.ok(rawB.includes('BRAVO') && !rawB.includes('ALPHA'), 'workspace B export is exactly its own');
  assert.match(bundleA.manifest.checksum_sha256, /^[a-f0-9]{64}$/, 'manifest carries a content checksum');
});

test('custody route: owner session downloads the bundle; an API key gets nothing', async () => {
  const a = await tenant();
  await seedCustodyData(a, 'ALPHA');
  const b = createBrowser(app, { cookie: `rh_session=${session(a.userId, a.workspaceId)}` });
  const res = await b.get(`/harness/custody-export?project=${a.projectId}`);
  assert.equal(res.statusCode, 200, `owner session downloads (got ${res.statusCode})`);
  assert.match(String(res.headers['content-disposition'] || ''), /attachment/, 'the bundle is a download');
  const bundle = JSON.parse(res.body);
  assert.equal(bundle.format, 'rankhub-custody-export');
  assert.ok(JSON.stringify(bundle).includes('ALPHA'));

  const k = await K.createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 's9 custody key', scopes: ['read'] });
  const raw = await app.inject({ method: 'GET', url: `/harness/custody-export?project=${a.projectId}`, headers: { authorization: `Bearer ${k.raw}` } });
  assert.ok([401, 403, 404].includes(raw.statusCode), `API-key callers are refused (got ${raw.statusCode})`);
  assert.ok(!String(raw.body).includes('ALPHA'), 'no bundle content leaks to an API-key caller');
});
