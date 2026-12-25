// test/schema.collation.test.js — live fix 2026-10-06: on production (MariaDB 11.8) the Job Board and every Job page
// said "Could not load. Illegal mix of collations (utf8mb4_unicode_ci,IMPLICIT) and (utf8mb4_uca1400_ai_ci,IMPLICIT)",
// so a phone had no job card to tap. 15 migrations declared `DEFAULT CHARSET=utf8mb4` without COLLATE; on 11.8 that
// means utf8mb4_uca1400_ai_ci, while every table with no charset clause inherits the database default
// (utf8mb4_unicode_ci). Round 13 compared field_jobs.work_type with field_work_types.name (listWorkTypes) and broke.
// Migration 142 converts those tables to the database default. This file holds the line:
//   1. static: every table a migration created with its own CHARSET is converted by 142, and no later migration sets
//      a charset or collation (new tables inherit the database default, the one rule that is right on every engine);
//      the only exception is a column-level `COLLATE utf8mb4_bin` (exact-match ids, 041 billing);
//   2. schema: after migrating, every string column uses the database collation (or utf8mb4_bin);
//   3. the production failure, simulated on MariaDB 10.11 / MySQL 8 by giving field_work_types another collation:
//      the board and the job page fail exactly like production, and migration 142 repairs them;
//   4. 390x844 headless Chrome with the iPhone Chrome (CriOS) user agent and touch: tapping a job card on the board
//      opens the job page (skipped without Chrome).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIG = path.join(ROOT, 'migrations');
const FIX = '142_collation_align.sql';
// 441 already ran live (2026-11-14); its file is frozen and still contains DEFAULT CHARSET=utf8mb4.
// These six files are immutable on main. Pin the exact content and require a
// corresponding corrective ALTER for every explicit charset in them.
const ALIGN = '739_align_product_collations.sql';
const frozen = new Map([
  ['588_seo_connected_layer.sql', '3f2d4f92af9c81f0e94950bd8dec4621a6d75cfd81e53b0a23635e2459586aae'],
  ['589_seo_ahrefs_openseo_extras.sql', '90a752a7ec83c19d414239bad69ec7e68dbb1a3f4619a220279ec25ea435fdd2'],
  ['592_planhub_sub_bidding.sql', '7befd67ef82c3a190fe4c9a0ad22e6ed9a1235bdeafb4378dfff4ef7a0c8f708'],
  ['594_crm_deal_smart_tag_rules.sql', 'a1917a1750815a3bd1ad94567797591b1aa76a8ab2cdac6667ab1d7a64691b4d'],
  ['715_seo_fix_engine.sql', '3cccb7022254f9b7a3afb81035cdc524fe0a4bd08752b22719052586453cdc53'],
  ['720_sketch_pro_v23.sql', 'f1222c8272f9e61bd55cf531e786d47edbb72a7b5a92a0d82cb699e3b939a21b'],
]);
const SHIPPED_CHARSET = new Set(['441_crm_contract_signers_lane_a.sql', '581_seo_fixit.sql']);
// Follow-ups that convert an already-shipped table the same way 142 does; they may mention CHARSET/COLLATE.
const COLLATION_CONVERT = new Set([FIX, ALIGN, '499_crm_contract_signers_collation.sql', '582_seo_fix_actions_collation.sql']);

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool, migrate } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const hasChrome = fs.existsSync(DEFAULT_CHROME);
const CRIOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.7339.122 Mobile/15E148 Safari/604.1';

// Re-run 142 through the real runner (one connection, prepared statements), exactly as a deploy would.
async function rerunFix() {
  await q('DELETE FROM schema_migrations WHERE name=?', [FIX]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [FIX]);
  return migrate();
}

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { try { if (fs.existsSync(path.join(MIG, FIX))) await rerunFix(); } finally { await app?.close(); await closePool(); } });
beforeEach(resetTables);

function statements(file) {
  return fs.readFileSync(path.join(MIG, file), 'utf8').replace(/^\s*--.*$/gm, '').split(/;\s*(?:\r?\n|$)/).map(s => s.trim()).filter(Boolean);
}
const COLUMN_BIN = /\bCHARACTER\s+SET\s+utf8mb4\s+COLLATE\s+utf8mb4_bin\b/gi;

test('static: every table a migration created with its own CHARSET is converted by 142; later migrations set no charset or collation', () => {
  assert.ok(fs.existsSync(path.join(MIG, FIX)), `${FIX} must exist`);
  const fix = fs.readFileSync(path.join(MIG, FIX), 'utf8');
  const files = fs.readdirSync(MIG).filter(f => f.endsWith('.sql')).sort();
  const repair = fs.readFileSync(path.join(MIG, ALIGN), 'utf8');
  for (const [name, sha] of frozen) {
    const sql = fs.readFileSync(path.join(MIG, name), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(createHash('sha256').update(sql).digest('hex'), sha, name);
  }
  const missing = []; const offenders = [];
  for (const f of files) {
    if (COLLATION_CONVERT.has(f) || SHIPPED_CHARSET.has(f)) continue;
    for (const st of statements(f)) {
      const table = (st.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?/i) || [])[1];
      const rest = st.replace(COLUMN_BIN, '');
      const sets = /\b(?:CHARSET|CHARACTER\s+SET|COLLATE)\b/i.test(rest);
      if (!sets) continue;
      if (frozen.has(f) && table) {
        assert.ok(repair.includes('ALTER TABLE `' + table + '` CONVERT TO CHARACTER SET utf8mb4 COLLATE '), table);
      } else if (f < FIX) {
        if (!table) offenders.push(`${f}: ${st.slice(0, 80)}`);
        else if (!fix.includes(`TABLE_NAME = '${table}'`)) missing.push(`${f}: ${table}`);
      } else {
        offenders.push(`${f}: ${st.slice(0, 80)}`);
      }
    }
  }
  assert.ok(fs.existsSync(path.join(MIG, '499_crm_contract_signers_collation.sql')), '499 must convert the already-shipped 441 table');
  assert.ok(fs.existsSync(path.join(MIG, '582_seo_fix_actions_collation.sql')), '582 must convert the already-shipped 581 table');
  assert.deepEqual(missing, [], 'tables created with DEFAULT CHARSET that 142 does not convert');
  assert.deepEqual(offenders, [], 'a migration sets a charset/collation: leave it out so the table inherits the database default (MariaDB 11.8 would pick utf8mb4_uca1400_ai_ci)');
});

async function rerun499() {
  const name = '499_crm_contract_signers_collation.sql';
  await q('DELETE FROM schema_migrations WHERE name=?', [name]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [name]);
  return migrate();
}

test('499 converts crm_contract_signers (already-shipped 441) to the field_jobs collation; replay is a no-op', async () => {
  const name = 'crm_contract_signers';
  const target = (await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_jobs'")).k;
  assert.ok(target && /utf8mb4/.test(target) && target !== 'utf8mb4_bin', `field_jobs collation (${target})`);
  assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [name])).k, target, 'after migrate the 441 table matches field_jobs');
  const alt = ['utf8mb4_general_ci', 'utf8mb4_unicode_ci', 'utf8mb4_uca1400_ai_ci'].find((c) => c !== target);
  assert.ok(alt, 'an alternate collation is available to simulate drift');
  await q(`ALTER TABLE crm_contract_signers CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
  assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [name])).k, alt);
  await rerun499();
  assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [name])).k, target, '499 repaired the drifted table');
  const cols = await q("SELECT COLUMN_NAME AS c, COLLATION_NAME AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin'", [name]);
  assert.deepEqual(cols.map((r) => `${r.c} ${r.k}`).filter((s) => !s.endsWith(' ' + target)), [], `every string column is ${target}`);
  // Replay is a no-op (already aligned) and safe.
  await rerun499();
  assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [name])).k, target);
});

async function rerun582() {
  const name = '582_seo_fix_actions_collation.sql';
  await q('DELETE FROM schema_migrations WHERE name=?', [name]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [name]);
  return migrate();
}

test('582 puts seo_fix_actions.payload back on utf8mb4_bin after a drifted convert, and a second run keeps the row', async () => {
  const payloadOf = () => one("SELECT COLLATION_NAME AS k, IS_NULLABLE AS n, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='seo_fix_actions' AND COLUMN_NAME='payload'");
  const clean = await payloadOf();
  assert.equal(clean.n, 'YES', 'payload stays nullable');
  assert.ok(clean.d == null || clean.d === 'NULL', `payload has no default (${clean.d})`);
  assert.equal(clean.k, 'utf8mb4_bin', 'a clean migrate leaves the JSON column on utf8mb4_bin');
  const target = (await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_jobs'")).k;
  const alt = ['utf8mb4_general_ci', 'utf8mb4_unicode_ci'].find((c) => c !== target);
  assert.ok(alt, 'an alternate collation is available to simulate drift');
  await q(`ALTER TABLE seo_fix_actions CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
  assert.equal((await payloadOf()).k, alt, 'the drifted convert moved payload off utf8mb4_bin');
  const fp = 'a'.repeat(64);
  await q('INSERT INTO seo_fix_actions (workspace_id, project_id, fingerprint, payload) VALUES (1, 1, ?, ?)', [fp, JSON.stringify({ keep: true })]);
  const before = Number((await one('SELECT COUNT(*) AS n FROM seo_fix_actions')).n);
  await rerun582();
  const fixed = await payloadOf();
  assert.equal(fixed.k, 'utf8mb4_bin');
  assert.equal(fixed.n, 'YES');
  assert.ok(fixed.d == null || fixed.d === 'NULL', `payload default after restore (${fixed.d})`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM seo_fix_actions')).n), before, 'the convert keeps every row');
  const row = await one('SELECT payload FROM seo_fix_actions WHERE fingerprint=?', [fp]);
  const body = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  assert.deepEqual(body, { keep: true });
  await rerun582();
  assert.equal((await payloadOf()).k, 'utf8mb4_bin', 'a second run leaves the JSON column alone');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM seo_fix_actions')).n), before);
  const again = await one('SELECT payload FROM seo_fix_actions WHERE fingerprint=?', [fp]);
  assert.deepEqual(typeof again.payload === 'string' ? JSON.parse(again.payload) : again.payload, { keep: true });
});

test('schema: after migrating, every string column uses the database collation (or deliberate utf8mb4_bin)', async () => {
  const db = (await one('SELECT @@collation_database AS c')).c;
  const rows = await q(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLLATION_NAME AS k FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND COLLATION_NAME IS NOT NULL AND BINARY COLLATION_NAME <> BINARY ? AND COLLATION_NAME <> 'utf8mb4_bin'`, [db]);
  assert.deepEqual(rows.map(r => `${r.t}.${r.c} ${r.k}`), [], `every string column should be ${db}`);
  const tables = await q(`SELECT TABLE_NAME AS t, TABLE_COLLATION AS k FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND BINARY TABLE_COLLATION <> BINARY ?`, [db]);
  assert.deepEqual(tables.map(r => `${r.t} ${r.k}`), []);
});

test('production failure reproduced (field_work_types on another collation, as MariaDB 11.8 made it) and repaired by 142', async () => {
  const db = (await one('SELECT @@collation_database AS c')).c;
  const alt = ['utf8mb4_general_ci', 'utf8mb4_unicode_ci'].find(c => c !== db);
  const t = await H.tenant('collation@example.com');
  const job = await t.must('board', { action: 'create', customer_name: 'Cole Lation', address: '1 Fake St, Testville, KY' });
  await q('INSERT INTO field_work_types (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Gutters']);
  try {
    await q(`ALTER TABLE field_work_types CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
    // The simulation reproduces production: the comparison listWorkTypes used to make fails across the two tables.
    const RAW = 'SELECT COUNT(*) AS n FROM field_jobs j JOIN field_work_types w ON w.project_id=j.project_id AND j.work_type=w.name';
    await assert.rejects(q(RAW), /Illegal mix of collations/, 'the simulation must fail like production');
    // listWorkTypes now carries an explicit COLLATE, so the Board and Job page load even before 142 has run.
    assert.doesNotMatch(await t.html(`/field/board?project=${t.projectId}`), /Could not load|Illegal mix/);
    assert.doesNotMatch(await t.html(`/field/job?project=${t.projectId}&job=${job.id}`), /Could not load|Illegal mix/);
  } finally {
    await rerunFix();
  }
  assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_work_types'")).k, db);
  await q('SELECT COUNT(*) AS n FROM field_jobs j JOIN field_work_types w ON w.project_id=j.project_id AND j.work_type=w.name'); // 142 repaired the raw comparison
  const board = await t.html(`/field/board?project=${t.projectId}`);
  assert.doesNotMatch(board, /Could not load/);
  assert.match(board, new RegExp(`<a[^>]*href="/field/job\\?project=${t.projectId}&job=${job.id}"[^>]*><strong[^>]*>`), 'the card is a real link');
  const jobPage = await t.html(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.doesNotMatch(jobPage, /Could not load/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_work_types WHERE project_id=?', [t.projectId])).n), 1, 'conversion keeps the rows');
  // A converted table keeps its JSON columns binary (MariaDB JSON = LONGTEXT utf8mb4_bin + json_valid; MySQL JSON has
  // no collation): field_photos.annotations goes through CONVERT TO and comes back as JSON.
  await q(`ALTER TABLE field_photos CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
  await rerunFix();
  const ann = await one("SELECT COLLATION_NAME AS k, DATA_TYPE AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_photos' AND COLUMN_NAME='annotations'");
  assert.ok(ann.k === null || ann.k === 'utf8mb4_bin', `annotations stays binary JSON (${ann.k})`);
  assert.ok(['json', 'longtext'].includes(String(ann.d).toLowerCase()), ann.d);
  assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_photos'")).k, db);
  // Replay is a no-op (already aligned) and safe.
  await rerunFix();
});

// Review 2026-10-06: if the database default ever differs from the tables it holds (a server reporting
// utf8mb4_uca1400_ai_ci while the old tables are utf8mb4_unicode_ci), 142 must align to the old schema (field_jobs),
// not to the database default, or it would leave the new tables on the wrong side and the Board still broken.
test('database default differs from the old tables: 142 aligns to field_jobs, not to @@collation_database', async () => {
  const name = (await one('SELECT DATABASE() AS d')).d;
  const db = (await one('SELECT @@collation_database AS c')).c;
  const core = (await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_jobs'")).k;
  const alt = ['utf8mb4_general_ci', 'utf8mb4_unicode_ci'].find(c => c !== core);
  const t = await H.tenant('dbdefault@example.com');
  const job = await t.must('board', { action: 'create', customer_name: 'Dee Fault', address: '3 Fake St, Testville, KY' });
  try {
    await q(`ALTER DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE ${alt}`);
    await q(`ALTER TABLE field_work_types CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
    await rerunFix();
    assert.equal((await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_work_types'")).k, core);
    const bad = await q(`SELECT COLUMN_NAME AS c, COLLATION_NAME AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME='field_work_types' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> ?`, [core]);
    assert.deepEqual(bad, []);
    const board = await t.html(`/field/board?project=${t.projectId}`);
    assert.doesNotMatch(board, /Could not load/);
    assert.doesNotMatch(await t.html(`/field/job?project=${t.projectId}&job=${job.id}`), /Could not load/);
  } finally {
    await q(`ALTER DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE ${db}`);
  }
});

// Review 2026-10-06: converting a table re-checks its UNIQUE indexes under the new collation. User-entered names that
// differ only in a way the target collation ignores would make the ALTER fail, the deploy refuse to start, and the
// whole app go down. 142 must skip such a table with a warning (table + index, no row values), finish, and let boot
// continue; the Board must still load even when field_work_types itself is the skipped table.
test('duplicate keys under the target collation: 142 skips that table with a warning, finishes, and boot succeeds', async () => {
  const core = (await one("SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_jobs'")).k;
  const alt = ['utf8mb4_general_ci', 'utf8mb4_unicode_ci'].find(c => c !== core);
  const coll = (table) => one('SELECT TABLE_COLLATION AS k FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]).then(r => r.k);
  const t = await H.tenant('dupkeys@example.com');
  const job = await t.must('board', { action: 'create', customer_name: 'Dupe Key', address: '4 Fake St, Testville, KY' });
  try {
    // utf8mb4_bin tells 'Roof Leak' from 'roof leak'; the target (a _ci collation) does not, so converting would
    // raise a duplicate key on uq_field_tags_name / uq_field_work_types_name.
    await q('ALTER TABLE field_tags CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
    await q('ALTER TABLE field_work_types CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
    await q(`ALTER TABLE field_photo_tags CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
    await q('INSERT INTO field_tags (workspace_id, project_id, name) VALUES (?,?,?), (?,?,?)', [t.workspaceId, t.projectId, 'Roof Leak', t.workspaceId, t.projectId, 'roof leak']);
    await q('INSERT INTO field_work_types (workspace_id, project_id, name) VALUES (?,?,?), (?,?,?)', [t.workspaceId, t.projectId, 'Gutters', t.workspaceId, t.projectId, 'gutters']);
    await q('UPDATE field_jobs SET work_type=? WHERE id=?', ['Gutters', job.id]);
    const result = await rerunFix();
    const warn = result.warnings.join('\n');
    assert.equal(result.warnings.length, 1, warn);
    assert.match(warn, /142_collation_align\.sql: .*field_tags skipped, duplicate keys under \S+ in unique index uq_field_tags_name/);
    assert.match(warn, /field_work_types skipped, duplicate keys under \S+ in unique index uq_field_work_types_name/);
    assert.doesNotMatch(warn, /roof leak|gutters/i, 'the warning names the table and index, never row values');
    assert.ok((await q('SELECT name FROM schema_migrations WHERE name=?', [FIX])).length, '142 completed');
    assert.equal((await one('SELECT state FROM schema_migration_runs WHERE name=?', [FIX])).state, 'complete');
    assert.equal(await coll('field_tags'), 'utf8mb4_bin', 'the colliding table is left as it was');
    assert.equal(await coll('field_work_types'), 'utf8mb4_bin');
    assert.equal(await coll('field_photo_tags'), core, 'the tables after it are still converted');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_tags WHERE project_id=?', [t.projectId])).n), 2, 'no row is touched');
    // Boot: a second start re-runs the migration list without throwing, and the Board and Job page load although
    // field_work_types (utf8mb4_bin) and field_jobs still differ.
    await migrate();
    const board = await t.html(`/field/board?project=${t.projectId}`);
    assert.doesNotMatch(board, /Could not load|Illegal mix/);
    assert.match(board, new RegExp(`<a[^>]*href="/field/job\\?project=${t.projectId}&job=${job.id}"[^>]*><strong[^>]*>`));
    assert.doesNotMatch(await t.html(`/field/job?project=${t.projectId}&job=${job.id}`), /Could not load|Illegal mix/);
  } finally {
    await q("DELETE FROM field_tags WHERE BINARY name='roof leak'");
    await q("DELETE FROM field_work_types WHERE BINARY name='gutters'");
  }
  // Once the collision is resolved, the next run converts the table and warns about nothing.
  const clean = await rerunFix();
  assert.deepEqual(clean.warnings, []);
  assert.equal(await coll('field_tags'), core);
  assert.equal(await coll('field_work_types'), core);
});

test('142 leaves lock_wait_timeout as it found it on the runner connection', () => {
  const fix = fs.readFileSync(path.join(MIG, FIX), 'utf8');
  assert.match(fix, /SET @rh_lwt = @@SESSION\.lock_wait_timeout;\s*SET SESSION lock_wait_timeout = 120;/);
  assert.match(fix, /SET SESSION lock_wait_timeout = @rh_lwt;\s*$/);
});

test('iPhone Chrome (CriOS) at 390x844 with touch: tapping a job card on the board opens the job page', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await H.tenant('tap@example.com');
  const job = await t.must('board', { action: 'create', customer_name: 'Tap Tester', address: '2 Fake St, Testville, KY' });
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 2 });
  try {
    await phone.send('Network.setUserAgentOverride', { userAgent: CRIOS_UA, platform: 'iPhone' });
    await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
    await phone.open(`${base}/field/board?project=${t.projectId}`, 900);
    assert.equal(await phone.evaluate('/Could not load/.test(document.body.innerText)'), false, 'board loads');
    const rect = await phone.evaluate(`(() => {
      const a = [...document.querySelectorAll('a[href*="/field/job?"]')].find(x => x.closest('.field-card') && x.querySelector('strong') && x.getBoundingClientRect().width > 0);
      if (!a) return null; a.scrollIntoView({ block: 'center' }); const r = a.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y);
      return { x, y, href: a.getAttribute('href'), onTop: !!hit && (hit === a || a.contains(hit)) };
    })()`);
    assert.ok(rect, 'a visible job link on the board');
    assert.equal(rect.onTop, true, 'nothing sits on top of the job link');
    const point = [{ x: rect.x, y: rect.y }];
    await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point });
    await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    let loc = '';
    for (let i = 0; i < 40 && !/^\/field\/job$/.test(loc); i++) { await new Promise(r => setTimeout(r, 150)); loc = await phone.evaluate('location.pathname').catch(() => ''); }
    assert.equal(loc, '/field/job', `tap opened ${loc}`);
    assert.match(await phone.evaluate('location.search'), new RegExp(`job=${job.id}`));
    await new Promise(r => setTimeout(r, 500));
    assert.equal(await phone.evaluate('/Could not load/.test(document.body.innerText)'), false, 'job page loads');
  } finally { await phone.close(); }
});


test('739 aligns legacy tables on replay without changing JSON, defaults or rows', async () => {
  const { target } = await one("SELECT TABLE_COLLATION AS target FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='field_jobs'");
  const alt = target === 'utf8mb4_general_ci' ? 'utf8mb4_unicode_ci' : 'utf8mb4_general_ci';
  await q(`ALTER TABLE seo_page_plan CONVERT TO CHARACTER SET utf8mb4 COLLATE ${alt}`);
  await q("INSERT INTO seo_page_plan (workspace_id, project_id, cluster_key, primary_keyword, keywords) VALUES (1, 1, 'roof', 'techo', ?)", [JSON.stringify(['techo', 'reparación'])]);
  for (let i = 0; i < 2; i++) {
    await q('DELETE FROM schema_migrations WHERE name=?', [ALIGN]);
    await q('DELETE FROM schema_migration_runs WHERE name=?', [ALIGN]);
    await migrate();
    const row = await one('SELECT keywords, status, created_items, COLLATION(cluster_key) AS k, COLLATION(keywords) AS j FROM seo_page_plan WHERE workspace_id=1 AND project_id=1');
    assert.equal(row.k, target);
    assert.equal(row.j, 'utf8mb4_bin');
    assert.equal(row.status, 'planned');
    assert.equal(row.created_items, null);
    assert.deepEqual(typeof row.keywords === 'string' ? JSON.parse(row.keywords) : row.keywords, ['techo', 'reparación']);
  }
});
