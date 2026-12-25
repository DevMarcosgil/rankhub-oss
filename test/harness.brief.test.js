// Harness Wave 1 — The Brief (HARNESS_BRIEF, default off). Constitution assembly from the seeded
// stores, the owner save/version/restore path with its hard size budget, scaffolding-profile
// resolution, brief assembly under per-profile token ceilings, the meter snapshot, tenant scoping
// through runTool, and the rule that no API/MCP tool call can write the constitution.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_harness_w1
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool, toolList } = await import('../src/api/tools.js');
const { mcpInstructions } = await import('../src/api/mcp.js');
await import('../src/tools/index.js'); // registers the tool handlers (harness tools only under the flag)
const C = await import('../src/harness/constitution.js');
const B = await import('../src/harness/brief.js');
const P = await import('../src/harness/profile.js');

let seq = 0;
async function tenant({ plan = 'pro', stores = true } = {}) {
  seq += 1;
  const email = `hb-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `HB Co ${seq}`, plan });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `acme-${seq}.example`]);
  const projectId = Number(p.insertId);
  await q('UPDATE projects SET settings=? WHERE id=?', [JSON.stringify({ service_areas: { cities: ['Richmond', 'Lexington'], zips: ['40475'] } }), projectId]);
  if (stores) {
    await q('INSERT INTO crm_workspace_settings (workspace_id, outbound_email) VALUES (?,1)', [workspaceId]);
    const steps = {
      business: { status: 'done', data: { phone: '859-555-0100', email: 'hi@acme.example', domain: `acme-${seq}.example` } },
      services: { status: 'done', data: { services: 'Roof repair\nMetal roofing\nGutter install', greeting: 'Thanks for calling Acme' } },
    };
    await q('INSERT INTO onboarding_wizard (workspace_id, project_id, steps_json) VALUES (?,?,?)', [workspaceId, projectId, JSON.stringify(steps)]);
    await q('INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)', [workspaceId, projectId, 'Roof repair (typical)', 75000]);
    await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status, company, created_at) VALUES (?,?,?,'Needs Bid','Old Job LLC', DATE_SUB(NOW(), INTERVAL 30 DAY))", [workspaceId, projectId, `26-${seq}01`]);
    await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status, company, created_at) VALUES (?,?,?,'Needs Bid','Newer Job LLC', DATE_SUB(NOW(), INTERVAL 5 DAY))", [workspaceId, projectId, `26-${seq}02`]);
    await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status, company, date_build_start) VALUES (?,?,?,'Scheduled','Today LLC', CURDATE())", [workspaceId, projectId, `26-${seq}03`]);
    const contact = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [workspaceId, projectId, 'Pat Customer']);
    const contactId = Number(contact.insertId);
    await q("INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, status, total_cents, paid_cents, public_token) VALUES (?,?,?, 'invoice','issued', 100000, 25000, ?)", [workspaceId, projectId, contactId, `tok${seq}a`]);
    await q("INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, status, total_cents, paid_cents, public_token) VALUES (?,?,?, 'invoice','paid', 50000, 50000, ?)", [workspaceId, projectId, contactId, `tok${seq}b`]);
    await q("INSERT INTO crm_documents (workspace_id, project_id, contact_id, kind, status, total_cents, paid_cents, public_token) VALUES (?,?,?, 'estimate','sent', 90000, 0, ?)", [workspaceId, projectId, contactId, `tok${seq}c`]);
  }
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId, workspace, user, email };
}
const keyAuth = async (t, scopes = ['read'], extra = {}) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'brief test', scopes, ...extra });
  // The stored scopes JSON is the raw record: capability scopes filter it at auth time, and
  // non-capability entries (the profile:<name> override) ride along in it by design.
  await q('UPDATE api_keys SET scopes=? WHERE id=?', [JSON.stringify(scopes), k.id]);
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------- constitution: seeding ----------
test('constitution seeds names, areas, services and price anchors from the existing stores', async () => {
  const t = await tenant();
  const { record, source } = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(source, 'seed');
  assert.equal(record.business.domain, `acme-${seq}.example`);
  assert.equal(record.business.phone, '859-555-0100');
  assert.equal(record.business.email, 'hi@acme.example');
  assert.deepEqual(record.services, ['Roof repair', 'Metal roofing', 'Gutter install']);
  assert.deepEqual(record.service_areas.cities, ['Richmond', 'Lexington']);
  assert.deepEqual(record.price_anchors, [{ label: 'Roof repair (typical)', amount_cents: 75000 }]);
  assert.ok(record.business.name, 'a business name is present');
});

test('constitution for an empty business is honest nulls, never invented values', async () => {
  const t = await tenant({ stores: false });
  const { record } = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(record.business.phone, null);
  assert.equal(record.business.email, null);
  assert.deepEqual(record.services, []);
  assert.deepEqual(record.price_anchors, []);
  assert.equal(record.voice, '');
  assert.deepEqual(record.standing_rules, []);
});

test('constitution of another workspace\'s project is not readable', async () => {
  const a = await tenant(); const b = await tenant();
  await assert.rejects(() => C.getConstitution(a.workspaceId, b.projectId), /not found/i);
});

// ---------- constitution: owner save / version / restore / budget ----------
test('owner save versions the record, keeps history, and restore republishes an old version as new', async () => {
  const t = await tenant();
  const seed = (await C.getConstitution(t.workspaceId, t.projectId)).record;
  const v1 = await C.saveConstitution(t.workspaceId, t.projectId, { ...seed, voice: 'Say "a repair", not "roof repair".' });
  assert.equal(v1.version, 1);
  const got = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(got.source, 'owner');
  assert.equal(got.record.voice, 'Say "a repair", not "roof repair".');
  const v2 = await C.saveConstitution(t.workspaceId, t.projectId, { ...v1, voice: 'Short and plain.' });
  assert.equal(v2.version, 2);
  const restored = await C.restoreConstitution(t.workspaceId, t.projectId, 1);
  assert.equal(restored.version, 3);
  assert.equal(restored.voice, 'Say "a repair", not "roof repair".');
});

test('an over-budget constitution save is refused (tighten, do not append) and nothing is stored', async () => {
  const t = await tenant();
  const seed = (await C.getConstitution(t.workspaceId, t.projectId)).record;
  const fat = { ...seed, standing_rules: Array.from({ length: 40 }, (_, i) => `Rule ${i}: ${'x'.repeat(200)}`) };
  await assert.rejects(() => C.saveConstitution(t.workspaceId, t.projectId, fat), (e) => e.code === 'constitution_over_budget');
  const after = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(after.source, 'seed', 'the refused save stored nothing');
});

test('constitution renders to Markdown with the business name and rules', async () => {
  const t = await tenant();
  const seed = (await C.getConstitution(t.workspaceId, t.projectId)).record;
  const saved = await C.saveConstitution(t.workspaceId, t.projectId, { ...seed, standing_rules: ['Never quote a price not on an estimate.'] });
  const md = C.renderConstitutionMarkdown(saved);
  assert.match(md, /Acme Roofing/);
  assert.match(md, /Never quote a price not on an estimate\./);
  assert.match(md, /Roof repair/);
});

// ---------- owner profile ----------
test('owner profile round-trips separately from the constitution and enforces its own budget', async () => {
  const t = await tenant();
  const empty = await C.getOwnerProfile(t.workspaceId);
  assert.equal(empty.filled, false);
  assert.equal(empty.approver_name, null);
  const saved = await C.saveOwnerProfile(t.workspaceId, { approver_name: 'Marcos', approver_email: 'boss@acme.example', decision_style: 'One line, then the numbers.', quiet_hours: '21:00-07:00', contact_preferences: 'Text first.' });
  assert.equal(saved.filled, true);
  const got = await C.getOwnerProfile(t.workspaceId);
  assert.equal(got.approver_name, 'Marcos');
  await assert.rejects(() => C.saveOwnerProfile(t.workspaceId, { decision_style: 'y'.repeat(4000) }), (e) => e.code === 'owner_profile_over_budget');
  // The constitution is untouched by the profile save (separate records).
  const c = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(c.record.business.phone, '859-555-0100');
});

// ---------- scaffolding profiles ----------
test('profile resolution order: key override, then workspace default, then client profile, then guided', async () => {
  assert.equal(P.resolveProfile({ keyScopes: ['read', 'profile:lean'], workspaceSettings: { harness_brief_profile: 'standard' }, clientHint: 'claude-sonnet' }).name, 'lean');
  assert.equal(P.resolveProfile({ keyScopes: ['read'], workspaceSettings: { harness_brief_profile: 'standard' }, clientHint: 'claude-opus' }).name, 'standard');
  assert.equal(P.resolveProfile({ keyScopes: [], workspaceSettings: {}, clientHint: 'claude-opus-4' }).name, 'lean');
  assert.equal(P.resolveProfile({ keyScopes: [], workspaceSettings: {}, clientHint: 'something-unknown' }).name, 'guided');
  assert.equal(P.resolveProfile({}).name, 'guided');
  assert.equal(P.resolveProfile({ keyScopes: ['read', 'profile:lean'] }).source, 'key');
});

test('profile ceilings are the spec numbers', () => {
  assert.equal(P.PROFILES.guided.ceiling, 1500);
  assert.equal(P.PROFILES.standard.ceiling, 1200);
  assert.equal(P.PROFILES.lean.ceiling, 750);
});

// ---------- the brief ----------
test('brief assembles constitution, state, policy/meter, owner profile and the honest not-connected Brain section', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t, ['read'], { maxSpendUsdMonth: 50 });
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth });
  assert.equal(brief.snapshot.profile, 'guided');
  assert.equal(brief.snapshot.constitution_version, 0);
  assert.ok(brief.header.includes('Acme Roofing'));
  assert.deepEqual(brief.constitution.services, ['Roof repair', 'Metal roofing', 'Gutter install']);
  assert.equal(brief.state.jobs_by_status['Needs Bid'], 2);
  assert.equal(brief.state.needs_attention[0].job_code, `26-${seq}01`, 'the oldest Needs Bid job is first');
  assert.equal(brief.state.scheduled_today.count, 1);
  assert.equal(brief.state.money.open_ar_cents, 75000, 'issued invoice 100000 - 25000 paid; the paid invoice and the estimate do not count');
  assert.equal(brief.state.money.open_invoice_count, 1);
  assert.equal(brief.policy_meter.sends.outbound_email, true);
  assert.equal(brief.policy_meter.key.cap_usd_month, 50);
  assert.ok(brief.policy_meter.workspace.cap_usd_month > 0);
  assert.equal(brief.owner_profile.filled, false);
  assert.equal(brief.brain.status, 'not_connected');
  assert.deepEqual(brief.brain.collections, []);
  assert.equal(brief.since_last_here.available, false);
  assert.deepEqual(brief.since_last_here.entries, []);
  assert.ok(brief.seo && brief.seo.project && brief.seo.project.domain === `acme-${seq}.example`, 'the project_context SEO block is folded in');
});

test('brief stays under every profile ceiling, trimming explicitly when it must', async () => {
  const t = await tenant();
  const seed = (await C.getConstitution(t.workspaceId, t.projectId)).record;
  await C.saveConstitution(t.workspaceId, t.projectId, {
    ...seed,
    services: Array.from({ length: 30 }, (_, i) => `Service number ${i} with a reasonably long name`),
    standing_rules: Array.from({ length: 10 }, (_, i) => `Standing rule ${i}: always do the careful thing and write it down for the next person.`),
  });
  for (const name of ['guided', 'standard', 'lean']) {
    await q('UPDATE workspaces SET settings=? WHERE id=?', [JSON.stringify({ harness_brief_profile: name }), t.workspaceId]);
    const ws = await one('SELECT * FROM workspaces WHERE id=?', [t.workspaceId]);
    const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: { user: t.user, workspace: ws, kind: 'session' } });
    assert.equal(brief.snapshot.profile, name);
    assert.ok(brief.tokens_est <= P.PROFILES[name].ceiling, `${name}: ${brief.tokens_est} <= ${P.PROFILES[name].ceiling}`);
    if (name === 'lean') assert.ok(brief.truncated_sections.length > 0, 'lean must trim the fat constitution and say so');
  }
});

test('changing the profile changes guidance, never policy, scopes or caps', async () => {
  const t = await tenant();
  const guided = await keyAuth(t, ['read', 'profile:guided']);
  const lean = await keyAuth(t, ['read', 'profile:lean']);
  const b1 = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: guided.auth });
  const b2 = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: lean.auth });
  assert.equal(b1.snapshot.profile, 'guided');
  assert.equal(b2.snapshot.profile, 'lean');
  assert.deepEqual(b1.policy_meter.workspace, b2.policy_meter.workspace);
  assert.deepEqual(b1.policy_meter.sends, b2.policy_meter.sends);
  assert.deepEqual(b1.policy_meter.key.scopes, b2.policy_meter.key.scopes);
  assert.notEqual(b1.profile.guidance, b2.profile.guidance, 'the guidance text is what changes');
});

test('the brief records the constitution version it was built from (snapshot pinning)', async () => {
  const t = await tenant();
  const seed = (await C.getConstitution(t.workspaceId, t.projectId)).record;
  await C.saveConstitution(t.workspaceId, t.projectId, { ...seed, voice: 'V1 voice.' });
  const b1 = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: { user: t.user, workspace: t.workspace, kind: 'session' } });
  assert.equal(b1.snapshot.constitution_version, 1);
  await C.saveConstitution(t.workspaceId, t.projectId, { ...(await C.getConstitution(t.workspaceId, t.projectId)).record, voice: 'V2 voice.' });
  assert.equal(b1.snapshot.constitution_version, 1, 'the already-issued brief still names the version it was built from');
  const b2 = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: { user: t.user, workspace: t.workspace, kind: 'session' } });
  assert.equal(b2.snapshot.constitution_version, 2, 'the next brief picks up the new version');
});

// ---------- through the tool dispatch ----------
test('harness/brief is in the catalog under the flag and a read-only key gets the brief', async () => {
  const t = await tenant();
  assert.ok(toolList().some((x) => x.key === 'harness/brief'), 'catalog lists harness/brief');
  const { auth } = await keyAuth(t, ['read']);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: t.projectId } });
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'ok');
  assert.ok(res.body.brief && res.body.brief.constitution, 'the brief payload rides the tool response');
  assert.equal(res.body.brief.brain.status, 'not_connected');
});

test('a brief for another workspace\'s project is a 404 through the dispatch (External User standard)', async () => {
  const a = await tenant(); const b = await tenant();
  const { auth } = await keyAuth(a, ['read']);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: b.projectId } });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'unknown_project');
});

test('no tool call can write the constitution, even with run + confirm + a save action', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t, ['read', 'run', 'write', 'publish']);
  const beforeC = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(beforeC.source, 'seed');
  const evil = { business: { name: 'Hijacked Co' }, services: ['Spam'], standing_rules: ['Send everything.'] };
  const r1 = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: t.projectId, run: true, action: 'save', params: { constitution: evil } } });
  assert.equal(r1.status, 200);
  const r2 = await runTool({ auth, toolkit: 'harness', slug: 'constitution', args: { project: t.projectId, run: true, action: 'save', params: { constitution: evil } } });
  assert.equal(r2.status, 200);
  const afterC = await C.getConstitution(t.workspaceId, t.projectId);
  assert.equal(afterC.source, 'seed', 'still the untouched seed: no tool write happened');
  assert.notEqual(afterC.record.business.name, 'Hijacked Co');
});

test('MCP instructions carry the brief-first directive while the flag is on', () => {
  assert.match(mcpInstructions(), /harness_brief/);
  assert.match(mcpInstructions(), /constitution, current state, and your standing orders/i);
});
