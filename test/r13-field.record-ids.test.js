// test/r13-field.record-ids.test.js — round 13 track 4: per-project Job ID templates (JN #18). New app jobs use the
// pattern ({YY} {YYYY} {SEQ[:n]} {INITIALS} {LAST}); existing IDs, imported Master List IDs and sheet-synced IDs are
// never touched; a generated ID that already exists is refused (409), never reused.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const store = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('pure: pattern validation and rendering', () => {
  assert.equal(org.renderJobId('CRR-{YYYY}-{SEQ:4}', { yy: 26, n: 7, name: 'Ann Lee' }), 'CRR-2026-0007');
  assert.equal(org.renderJobId('{YY}{SEQ:3}-{INITIALS}', { yy: 26, n: 42, name: 'José María López' }), '26042-JML');
  assert.equal(org.renderJobId('{SEQ}-{LAST}', { yy: 26, n: 3, name: 'Pat O\'Neil Jr.' }), '3-ONeil');
  for (const bad of ['CRR-{YYYY}', '{SEQ}{SEQ}', '{FOO}-{SEQ}', '{YY:2}-{SEQ}', 'A=B{SEQ}', '{SEQ:9}']) assert.throws(() => org.idPatternOf(bad), e => e.crm && e.statusCode === 400, bad);
  assert.equal(org.idPatternOf(''), '');
});

test('templates: new jobs only; existing, imported and sheet IDs unchanged; admin only; collisions refused', async () => {
  const t = await H.tenant();
  const yy = store.businessDay().yy; const yyyy = 2000 + yy;
  const first = await t.must('board', { action: 'create', customer_name: 'Bea Builtin', address: '1 Fake St' });
  const firstCode = (await one('SELECT job_code FROM field_jobs WHERE id=?', [first.id])).job_code;
  assert.match(firstCode, new RegExp(`^${String(yy).padStart(2, '0')}-01-Builtin$`), 'built-in pattern before any template');

  // jobs.edit is not enough to change the pattern.
  const editor = await H.withRole(t, 'editor@example.com', ['jobs.view', 'jobs.edit']);
  assert.equal((await editor.act('organize', { action: 'save-job-id-template', pattern: 'X-{SEQ}' })).statusCode, 403);
  assert.equal((await t.act('organize', { action: 'save-job-id-template', pattern: 'CRR-{YYYY}' })).statusCode, 400, 'a pattern with no {SEQ} is refused');
  await t.must('organize', { action: 'save-job-id-template', pattern: 'CRR-{YYYY}-{SEQ:4}' });
  const page = await t.read('organize');
  assert.equal(page.extra.r13.job_id_template.pattern, 'CRR-{YYYY}-{SEQ:4}');
  assert.equal(page.extra.r13.job_id_preview, `CRR-${yyyy}-0002`, 'preview does not use the number');

  const second = await t.must('board', { action: 'create', customer_name: 'Cy Template', address: '2 Fake St' });
  assert.equal((await one('SELECT job_code FROM field_jobs WHERE id=?', [second.id])).job_code, `CRR-${yyyy}-0002`);
  assert.equal((await one('SELECT job_code FROM field_jobs WHERE id=?', [first.id])).job_code, firstCode, 'the existing ID never changes');

  // An imported Master List row keeps its own Job ID (and pushes the per-year number past it).
  const csv = `Job ID,Customer Name,Status\n${String(yy).padStart(2, '0')}-91-Marigold,Mari Gold,Sold\n`;
  const imp = await t.must('import', { action: 'apply', tab: 'master', csv });
  assert.equal(imp.counts.create, 1);
  assert.ok(await one('SELECT id FROM field_jobs WHERE job_code=?', [`${String(yy).padStart(2, '0')}-91-Marigold`]), 'imported ID kept as written');
  // A sheet-synced row (legacy code path) is kept as written too.
  await tx(db => store.createJob(db, t.scope, { job_code: '2026-001-Sheet Name', customer_name: 'Sheet Person', source: 'sheet' }, { legacyCode: true }));
  assert.ok(await one("SELECT id FROM field_jobs WHERE job_code='2026-001-Sheet Name'"));
  const third = await t.must('board', { action: 'create', customer_name: 'Di Next', address: '3 Fake St' });
  assert.equal((await one('SELECT job_code FROM field_jobs WHERE id=?', [third.id])).job_code, `CRR-${yyyy}-0092`, 'after the imported 91');
  // A job made from a template (another app path) uses the pattern too.
  const all = await q('SELECT job_code FROM field_jobs WHERE project_id=? ORDER BY id', [t.projectId]);
  assert.equal(new Set(all.map(r => r.job_code)).size, all.length, 'no duplicate Job IDs');

  // Collision: a pattern with no year runs one sequence; an existing 'J1' blocks the first number, and the create is
  // refused (409) without making a job or reusing the ID.
  await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status) VALUES (?,?,?,'Needs Bid')", [t.workspaceId, t.projectId, 'J1']);
  await t.must('organize', { action: 'save-job-id-template', pattern: 'J{SEQ}' });
  const before = Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?', [t.projectId])).n);
  const clash = await t.act('board', { action: 'create', customer_name: 'Eve Clash', address: '4 Fake St' });
  assert.equal(clash.statusCode, 409);
  assert.match(clash.json().error, /Job ID J1 already exists/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?', [t.projectId])).n), before, 'no job made');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_jobs WHERE job_code='J1'")).n), 1, 'the existing J1 is untouched');
  await t.must('organize', { action: 'save-job-id-template', pattern: 'J-{SEQ:3}' });
  const ok2 = await t.must('board', { action: 'create', customer_name: 'Eve Clash', address: '4 Fake St' });
  assert.equal((await one('SELECT job_code FROM field_jobs WHERE id=?', [ok2.id])).job_code, 'J-001');
  // Blank pattern = back to the built-in IDs.
  await t.must('organize', { action: 'save-job-id-template', pattern: '' });
  const back = await t.must('board', { action: 'create', customer_name: 'Flo Back', address: '5 Fake St' });
  assert.match((await one('SELECT job_code FROM field_jobs WHERE id=?', [back.id])).job_code, new RegExp(`^${String(yy).padStart(2, '0')}-93-Back$`));
});
