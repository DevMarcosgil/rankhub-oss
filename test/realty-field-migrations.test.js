// test/realty-field-migrations.test.js — realty field RF1 (spec "Tests", realty-field-migrations, RF1 files 210-212):
// each file is resumable, sets no charset, holds only CREATE TABLE IF NOT EXISTS or one-change ALTERs, replays twice with
// no change, and keeps every nullable column out of a UNIQUE key. RF2-RF8 append their files to FILES.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, isResumable } = await import('../src/db.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const FILES = ['210_pm_properties.sql', '211_pm_job_links.sql', '212_pm_people.sql', '215_pm_maintenance.sql', '216_pm_approvals.sql', '217_pm_approval_consent.sql', '220_pm_portal_links.sql', '221_realty_listing_prep.sql', '222_realty_showings.sql', '223_realty_assets.sql', '227_pm_inspections.sql', '228_pm_turnovers.sql', '231_pm_leases.sql', '232_pm_charges.sql', '236_realty_checklist_item_offsets.sql'];
const TABLES = ['pm_properties', 'pm_units', 'pm_contact_roles', 'pm_ownerships', 'pm_role_properties', 'pm_requests', 'pm_settings', 'pm_owner_approvals', 'pm_portal_links', 'pm_inspections', 'pm_turnovers', 'pm_deposit_deductions', 'pm_leases', 'pm_lease_parties', 'pm_rent_steps', 'pm_charges', 'rf_showings', 'rf_showing_feedback', 'rf_assets', 'rf_asset_moves'];
const sqlOf = (f) => fs.readFileSync(path.resolve(import.meta.dirname, '../migrations', f), 'utf8');
// Same split as src/db.js splitStatements.
const statements = (sql) => sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
const ALREADY = new Set(['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME']); // the runner skips these (src/db.js:116)
async function replay(f) {
  for (const s of statements(sqlOf(f))) {
    try { await q(s); } catch (e) { if (!ALREADY.has(e.code)) throw e; }
  }
}
const LINK_COLS = ['property_id', 'unit_id', 'priority', 'nte_cents', 'approval', 'chargeback', 'anchor_on', 'offset_days', 'due_on', 'disposition'];
const columns = () => q(`SELECT table_name AS t, column_name AS c, column_type AS ty, is_nullable AS n, column_default AS d
  FROM information_schema.columns WHERE table_schema=DATABASE()
    AND (table_name LIKE 'pm\\_%' OR table_name LIKE 'rf\\_%'
      OR (table_name IN ('field_jobs', 'field_work_orders', 'field_checklist_items', 'field_checklist_template_items') AND column_name IN (?)))
  ORDER BY table_name, column_name`, [LINK_COLS]);
const indexes = () => q(`SELECT table_name AS t, index_name AS i, seq_in_index AS k, column_name AS c, non_unique AS u
  FROM information_schema.statistics WHERE table_schema=DATABASE()
    AND (table_name LIKE 'pm\\_%' OR table_name LIKE 'rf\\_%' OR (table_name='field_jobs' AND index_name='idx_field_jobs_property'))
  ORDER BY table_name, index_name, seq_in_index`);
const col = (t, c) => one('SELECT data_type AS d, is_nullable AS n, column_default AS def, character_maximum_length AS len FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [t, c]);
const unquote = (v) => (v == null ? null : String(v).replace(/^'(.*)'$/, '$1')); // MariaDB quotes string defaults, MySQL does not

test('every realty field file: resumable, no charset clause, only CREATE TABLE IF NOT EXISTS or one-change ALTERs, applied by the runner', async () => {
  for (const f of FILES) {
    const sql = sqlOf(f);
    assert.equal(isResumable(sql, f), true, `${f} carries -- resumable`);
    assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /CHARACTER\s+SET|COLLATE|CHARSET/i, `${f}: no charset clause`);
    for (const line of sql.split(/\r?\n/)) if (/^\s*--/.test(line)) assert.doesNotMatch(line, /;\s*$/, `${f}: a comment line ending in ; would split the file`);
    for (const s of statements(sql)) {
      assert.match(s, /^(CREATE TABLE IF NOT EXISTS |ALTER TABLE \w+ ADD (COLUMN|INDEX) )/, `${f}: ${s.slice(0, 70)}`);
      if (s.startsWith('ALTER')) assert.equal((s.match(/\bADD\b/g) || []).length, 1, `${f}: one change per ALTER`);
    }
  }
  for (const t of TABLES) {
    const r = await one('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [t]);
    assert.equal(Number(r.n), 1, t);
  }
  const done = await q('SELECT name FROM schema_migrations WHERE name IN (?)', [FILES]);
  assert.equal(done.length, FILES.length, 'the runner recorded every file');
});

test('replaying every realty field file twice changes no column and no index', async () => {
  const before0 = { cols: await columns(), idx: await indexes() };
  assert.ok(before0.cols.length > 40, `columns read: ${before0.cols.length}`);
  for (let i = 0; i < 2; i++) for (const f of FILES) await replay(f);
  assert.deepEqual(await columns(), before0.cols);
  assert.deepEqual(await indexes(), before0.idx);
});

test('no nullable column sits in a UNIQUE key of the original RF migration tables', async () => {
  // Later PM workflows use a nullable slot to retain retired form versions.
  // Keep this RF1-RF8 invariant on every table created by the files it reviews.
  const realtyTables = [...new Set(FILES.flatMap(f => [...sqlOf(f).matchAll(/CREATE TABLE IF NOT EXISTS (pm_\w+|rf_\w+)/g)].map(match => match[1])))];
  const rows = await q(`SELECT s.table_name AS t, s.index_name AS i, s.column_name AS c, k.is_nullable AS n
    FROM information_schema.statistics s
    JOIN information_schema.columns k ON k.table_schema=s.table_schema AND k.table_name=s.table_name AND k.column_name=s.column_name
    WHERE s.table_schema=DATABASE() AND s.table_name IN (?) AND s.non_unique=0`, [realtyTables]);
  for (const i of ['uq_pm_units_label', 'uq_pm_units_qr', 'uq_pm_contact_roles', 'uq_pm_ownerships', 'uq_pm_role_properties', 'uq_pm_settings_project', 'uq_pm_owner_approvals', 'uq_pm_portal_hash', 'uq_rf_showings_appt', 'uq_rf_assets']) assert.ok(rows.some((r) => r.i === i), `${i} exists`);
  for (const r of rows) assert.equal(r.n, 'NO', `${r.t}.${r.i}: column ${r.c} is nullable`);
});

test('the columns RF1 writes: money is BIGINT cents, the QR token is CHAR(32) NOT NULL, job and work-order links are nullable', async () => {
  for (const [t, c, d, n] of [
    ['pm_properties', 'approval_limit_cents', 'bigint', 'YES'], ['pm_properties', 'reserve_cents', 'bigint', 'NO'], ['pm_properties', 'mgmt_document_id', 'bigint', 'YES'],
    ['pm_properties', 'revision', 'int', 'NO'], ['pm_units', 'property_id', 'bigint', 'NO'], ['pm_units', 'market_rent_cents', 'bigint', 'YES'],
    ['pm_units', 'qr_token', 'char', 'NO'], ['pm_units', 'baths', 'decimal', 'YES'], ['pm_ownerships', 'pct_bp', 'int', 'NO'],
    ['pm_ownerships', 'from_on', 'date', 'NO'], ['pm_ownerships', 'to_on', 'date', 'YES'], ['pm_ownerships', 'contact_id', 'bigint', 'NO'],
    ['pm_ownerships', 'company_id', 'bigint', 'NO'], ['pm_contact_roles', 'property_id', 'bigint', 'NO'], ['pm_contact_roles', 'unit_id', 'bigint', 'NO'],
    ['pm_role_properties', 'role_id', 'bigint', 'NO'], ['field_jobs', 'property_id', 'bigint', 'YES'], ['field_jobs', 'unit_id', 'bigint', 'YES'],
    ['field_work_orders', 'unit_id', 'bigint', 'YES'], ['field_work_orders', 'nte_cents', 'bigint', 'YES'], ['field_work_orders', 'priority', 'varchar', 'NO'],
    ['field_work_orders', 'approval', 'varchar', 'NO'], ['field_work_orders', 'chargeback', 'tinyint', 'NO'],
  ]) {
    const r = await col(t, c);
    assert.ok(r, `${t}.${c} exists`);
    assert.equal(r.d, d, `${t}.${c} type`);
    assert.equal(r.n, n, `${t}.${c} nullable`);
  }
  assert.equal(Number((await col('pm_units', 'qr_token')).len), 32);
  assert.equal(unquote((await col('field_work_orders', 'priority')).def), 'routine');
  assert.equal(unquote((await col('field_work_orders', 'approval')).def), 'none');
  assert.equal(unquote((await col('field_work_orders', 'chargeback')).def), '0');
  assert.equal(unquote((await col('pm_properties', 'reserve_cents')).def), '0');
  assert.equal(unquote((await col('pm_contact_roles', 'unit_id')).def), '0');
  const idx = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_jobs' AND index_name='idx_field_jobs_property' ORDER BY seq_in_index");
  assert.deepEqual(idx.map((r) => r.c), ['project_id', 'property_id']);
});
test('the columns RF2 writes: request links are nullable, lease_id is NOT NULL DEFAULT 0, targets are nullable hours, one settings row per project', async () => {
  for (const [t, c, d, n] of [
    ['pm_requests', 'unit_id', 'bigint', 'YES'], ['pm_requests', 'property_id', 'bigint', 'YES'], ['pm_requests', 'lease_id', 'bigint', 'NO'],
    ['pm_requests', 'contact_id', 'bigint', 'YES'], ['pm_requests', 'category', 'varchar', 'NO'], ['pm_requests', 'priority', 'varchar', 'NO'],
    ['pm_requests', 'description', 'text', 'NO'], ['pm_requests', 'availability', 'varchar', 'NO'], ['pm_requests', 'entry_ok', 'tinyint', 'NO'],
    ['pm_requests', 'pets', 'varchar', 'NO'], ['pm_requests', 'submission_id', 'bigint', 'YES'], ['pm_requests', 'job_id', 'bigint', 'YES'],
    ['pm_requests', 'work_order_id', 'bigint', 'YES'], ['pm_requests', 'status', 'varchar', 'NO'], ['pm_requests', 'status_note', 'varchar', 'NO'],
    ['pm_requests', 'status_changed_at', 'datetime', 'NO'], ['pm_requests', 'triaged_by', 'int', 'YES'], ['pm_requests', 'triaged_at', 'datetime', 'YES'],
    ['pm_requests', 'created_by', 'int', 'YES'], ['pm_requests', 'revision', 'int', 'NO'],
    ['pm_settings', 'intake_form_id', 'bigint', 'NO'], ['pm_settings', 'target_emergency_hours', 'int', 'YES'],
    ['pm_settings', 'target_urgent_hours', 'int', 'YES'], ['pm_settings', 'target_routine_hours', 'int', 'YES'], ['pm_settings', 'revision', 'int', 'NO'],
  ]) {
    const r = await col(t, c);
    assert.ok(r, `${t}.${c} exists`);
    assert.equal(r.d, d, `${t}.${c} type`);
    assert.equal(r.n, n, `${t}.${c} nullable`);
  }
  assert.equal(Number((await col('pm_requests', 'category')).len), 40);
  assert.equal(Number((await col('pm_requests', 'availability')).len), 300);
  assert.equal(Number((await col('pm_requests', 'pets')).len), 120);
  assert.equal(Number((await col('pm_requests', 'status_note')).len), 500);
  assert.equal(unquote((await col('pm_requests', 'lease_id')).def), '0');
  assert.equal(unquote((await col('pm_requests', 'priority')).def), 'routine');
  assert.equal(unquote((await col('pm_requests', 'status')).def), 'new');
  assert.equal(unquote((await col('pm_requests', 'entry_ok')).def), '0');
  assert.equal(unquote((await col('pm_settings', 'intake_form_id')).def), '0');
  const idx = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='pm_settings' AND index_name='uq_pm_settings_project' ORDER BY seq_in_index");
  assert.deepEqual(idx.map((r) => r.c), ['project_id']);
  const uniques = await q("SELECT DISTINCT index_name AS i FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='pm_requests' AND non_unique=0 AND index_name<>'PRIMARY'");
  assert.deepEqual(uniques, [], 'pm_requests has no UNIQUE key (its optional links are nullable)');
});
test('the columns RF3 writes: the approval amount is BIGINT cents NOT NULL, one row per owner per work order, the proposal is optional; portal links hold a CHAR(64) NOT NULL token hash (raw CHAR(32) token retired, nullable; migration 253/255) with a revoke time', async () => {
  for (const [t, c, d, n] of [
    ['pm_owner_approvals', 'work_order_id', 'bigint', 'NO'], ['pm_owner_approvals', 'property_id', 'bigint', 'NO'], ['pm_owner_approvals', 'owner_contact_id', 'bigint', 'NO'],
    ['pm_owner_approvals', 'amount_cents', 'bigint', 'NO'], ['pm_owner_approvals', 'proposal_id', 'bigint', 'YES'], ['pm_owner_approvals', 'status', 'varchar', 'NO'],
    ['pm_owner_approvals', 'decided_at', 'datetime', 'YES'], ['pm_owner_approvals', 'decided_note', 'varchar', 'NO'], ['pm_owner_approvals', 'via', 'varchar', 'NO'],
    ['pm_owner_approvals', 'created_by', 'int', 'YES'], ['pm_owner_approvals', 'revision', 'int', 'NO'], ['pm_owner_approvals', 'updated_at', 'datetime', 'NO'],
    ['pm_portal_links', 'kind', 'varchar', 'NO'], ['pm_portal_links', 'lease_id', 'bigint', 'NO'], ['pm_portal_links', 'contact_id', 'bigint', 'NO'],
    ['pm_portal_links', 'token', 'char', 'YES'], ['pm_portal_links', 'token_hash', 'char', 'NO'], ['pm_portal_links', 'created_by', 'int', 'YES'], ['pm_portal_links', 'revoked_at', 'datetime', 'YES'],
    ['pm_portal_links', 'views', 'int', 'NO'], ['pm_portal_links', 'last_viewed_at', 'datetime', 'YES'],
  ]) {
    const r = await col(t, c);
    assert.ok(r, `${t}.${c} exists`);
    assert.equal(r.d, d, `${t}.${c} type`);
    assert.equal(r.n, n, `${t}.${c} nullable`);
  }
  assert.equal(Number((await col('pm_owner_approvals', 'decided_note')).len), 500);
  assert.equal(Number((await col('pm_portal_links', 'token')).len), 32);
  assert.equal(Number((await col('pm_portal_links', 'token_hash')).len), 64);
  assert.equal(unquote((await col('pm_owner_approvals', 'status')).def), 'pending');
  assert.equal(unquote((await col('pm_owner_approvals', 'via')).def), 'portal');
  assert.equal(unquote((await col('pm_owner_approvals', 'decided_note')).def), '');
  assert.equal(unquote((await col('pm_portal_links', 'lease_id')).def), '0');
  assert.equal(unquote((await col('pm_portal_links', 'contact_id')).def), '0');
  assert.equal(unquote((await col('pm_portal_links', 'views')).def), '0');
  const idx = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='pm_owner_approvals' AND index_name='uq_pm_owner_approvals' ORDER BY seq_in_index");
  assert.deepEqual(idx.map((r) => r.c), ['work_order_id', 'owner_contact_id']);
  const scope = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='pm_portal_links' AND index_name='idx_pm_portal_scope' ORDER BY seq_in_index");
  assert.deepEqual(scope.map((r) => r.c), ['project_id', 'kind', 'lease_id', 'contact_id', 'revoked_at']);
});

test('the columns RF4 writes: inspections and turnovers point at a unit and a job, lease_id and compare_to_id are NOT NULL DEFAULT 0, deductions are BIGINT cents with an optional photo and item, no UNIQUE key', async () => {
  for (const [t, c, d, n] of [
    ['pm_inspections', 'unit_id', 'bigint', 'NO'], ['pm_inspections', 'property_id', 'bigint', 'NO'], ['pm_inspections', 'lease_id', 'bigint', 'NO'],
    ['pm_inspections', 'kind', 'varchar', 'NO'], ['pm_inspections', 'job_id', 'bigint', 'NO'], ['pm_inspections', 'checklist_id', 'bigint', 'NO'],
    ['pm_inspections', 'compare_to_id', 'bigint', 'NO'], ['pm_inspections', 'report_document_id', 'bigint', 'YES'], ['pm_inspections', 'performed_on', 'date', 'NO'],
    ['pm_inspections', 'status', 'varchar', 'NO'], ['pm_inspections', 'created_by', 'int', 'YES'], ['pm_inspections', 'revision', 'int', 'NO'],
    ['pm_inspections', 'updated_at', 'datetime', 'NO'],
    ['pm_turnovers', 'unit_id', 'bigint', 'NO'], ['pm_turnovers', 'lease_id', 'bigint', 'NO'], ['pm_turnovers', 'move_out_on', 'date', 'NO'],
    ['pm_turnovers', 'target_ready_on', 'date', 'YES'], ['pm_turnovers', 'job_id', 'bigint', 'NO'], ['pm_turnovers', 'status', 'varchar', 'NO'],
    ['pm_turnovers', 'ready_at', 'datetime', 'YES'], ['pm_turnovers', 'created_by', 'int', 'YES'], ['pm_turnovers', 'revision', 'int', 'NO'],
    ['pm_turnovers', 'updated_at', 'datetime', 'NO'],
    ['pm_deposit_deductions', 'project_id', 'int', 'NO'], ['pm_deposit_deductions', 'turnover_id', 'bigint', 'NO'], ['pm_deposit_deductions', 'text', 'varchar', 'NO'],
    ['pm_deposit_deductions', 'amount_cents', 'bigint', 'NO'], ['pm_deposit_deductions', 'photo_id', 'bigint', 'YES'], ['pm_deposit_deductions', 'inspection_item_id', 'bigint', 'YES'],
    ['pm_deposit_deductions', 'created_by', 'int', 'YES'],
  ]) {
    const r = await col(t, c);
    assert.ok(r, `${t}.${c} exists`);
    assert.equal(r.d, d, `${t}.${c} type`);
    assert.equal(r.n, n, `${t}.${c} nullable`);
  }
  assert.equal(Number((await col('pm_deposit_deductions', 'text')).len), 300);
  assert.equal(unquote((await col('pm_inspections', 'lease_id')).def), '0');
  assert.equal(unquote((await col('pm_inspections', 'compare_to_id')).def), '0');
  assert.equal(unquote((await col('pm_inspections', 'status')).def), 'scheduled');
  assert.equal(unquote((await col('pm_turnovers', 'lease_id')).def), '0');
  assert.equal(unquote((await col('pm_turnovers', 'status')).def), 'notice');
  assert.equal(await col('pm_deposit_deductions', 'revision'), null, 'deductions are added and removed, never edited');
  const uniq = await q("SELECT table_name AS t, index_name AS i FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name IN ('pm_inspections', 'pm_turnovers', 'pm_deposit_deductions') AND non_unique=0 AND index_name<>'PRIMARY'");
  assert.deepEqual(uniq, [], 'no UNIQUE key on the RF4 tables');
  const idx = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='pm_turnovers' AND index_name='idx_pm_turnovers_job' ORDER BY seq_in_index");
  assert.deepEqual(idx.map((r) => r.c), ['job_id'], 'the Turn card hook finds its turnover by job_id');
});

test('the columns RF5 writes: leases on a unit with BIGINT money, nullable end, late fee and grace; parties and steps unique per lease; charges unique per (lease, kind, period, seq) with document_id NOT NULL DEFAULT 0', async () => {
  for (const [t, c, d, n] of [
    ['pm_leases', 'unit_id', 'bigint', 'NO'], ['pm_leases', 'property_id', 'bigint', 'NO'], ['pm_leases', 'start_on', 'date', 'NO'], ['pm_leases', 'end_on', 'date', 'YES'],
    ['pm_leases', 'rent_cents', 'bigint', 'NO'], ['pm_leases', 'deposit_cents', 'bigint', 'NO'], ['pm_leases', 'due_day', 'tinyint', 'NO'],
    ['pm_leases', 'late_fee_cents', 'bigint', 'YES'], ['pm_leases', 'grace_days', 'tinyint', 'YES'], ['pm_leases', 'status', 'varchar', 'NO'],
    ['pm_leases', 'renewal_of_id', 'bigint', 'NO'], ['pm_leases', 'document_id', 'bigint', 'YES'], ['pm_leases', 'activated_at', 'datetime', 'YES'],
    ['pm_leases', 'move_out_on', 'date', 'YES'], ['pm_leases', 'ended_at', 'datetime', 'YES'], ['pm_leases', 'revision', 'int', 'NO'], ['pm_leases', 'updated_at', 'datetime', 'NO'],
    ['pm_lease_parties', 'lease_id', 'bigint', 'NO'], ['pm_lease_parties', 'contact_id', 'bigint', 'NO'], ['pm_lease_parties', 'role', 'varchar', 'NO'],
    ['pm_rent_steps', 'lease_id', 'bigint', 'NO'], ['pm_rent_steps', 'effective_on', 'date', 'NO'], ['pm_rent_steps', 'rent_cents', 'bigint', 'NO'],
    ['pm_charges', 'lease_id', 'bigint', 'NO'], ['pm_charges', 'kind', 'varchar', 'NO'], ['pm_charges', 'period', 'char', 'NO'], ['pm_charges', 'seq', 'int', 'NO'],
    ['pm_charges', 'due_on', 'date', 'NO'], ['pm_charges', 'amount_cents', 'bigint', 'NO'], ['pm_charges', 'status', 'varchar', 'NO'], ['pm_charges', 'document_id', 'bigint', 'NO'],
    ['pm_charges', 'source_work_order_id', 'bigint', 'NO'], ['pm_charges', 'memo', 'varchar', 'NO'], ['pm_charges', 'posting_at', 'datetime', 'YES'], ['pm_charges', 'posted_at', 'datetime', 'YES'],
    ['pm_charges', 'revision', 'int', 'NO'],
  ]) {
    const r = await col(t, c);
    assert.ok(r, `${t}.${c} exists`);
    assert.equal(r.d, d, `${t}.${c} type`);
    assert.equal(r.n, n, `${t}.${c} nullable`);
  }
  assert.equal(Number((await col('pm_charges', 'period')).len), 7);
  for (const [t, c, v] of [['pm_leases', 'status', 'draft'], ['pm_leases', 'renewal_of_id', '0'], ['pm_leases', 'due_day', '1'], ['pm_leases', 'deposit_cents', '0'], ['pm_lease_parties', 'role', 'tenant'],
    ['pm_charges', 'status', 'draft'], ['pm_charges', 'seq', '0'], ['pm_charges', 'document_id', '0'], ['pm_charges', 'source_work_order_id', '0']]) {
    assert.equal(unquote((await col(t, c)).def), v, `${t}.${c} default`);
  }
  assert.equal(await col('pm_lease_parties', 'revision'), null, 'parties are added and removed, never edited');
  const uniq = await q(`SELECT table_name AS t, index_name AS i, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS c FROM information_schema.statistics WHERE table_schema=DATABASE()
    AND table_name IN ('pm_leases', 'pm_lease_parties', 'pm_rent_steps', 'pm_charges') AND non_unique=0 AND index_name<>'PRIMARY' GROUP BY table_name, index_name ORDER BY table_name`);
  assert.deepEqual(uniq.map((r) => [r.t, r.c]), [['pm_charges', 'lease_id,kind,period,seq'], ['pm_lease_parties', 'lease_id,contact_id'], ['pm_rent_steps', 'lease_id,effective_on']]);
});

test('the columns RF7 writes: the offset, due date, anchor and disposition are nullable; showings are unique per (project, appointment, kind); assets per (project, kind, label, serial); a seller card carries its property', async () => {
  for (const [t, c, d, n] of [
    ['field_checklist_template_items', 'offset_days', 'int', 'YES'], ['field_checklist_items', 'due_on', 'date', 'YES'], ['field_jobs', 'anchor_on', 'date', 'YES'], ['field_checklist_items', 'disposition', 'varchar', 'YES'],
    ['rf_showings', 'property_id', 'bigint', 'NO'], ['rf_showings', 'job_id', 'bigint', 'YES'], ['rf_showings', 'appointment_id', 'bigint', 'NO'], ['rf_showings', 'kind', 'varchar', 'NO'],
    ['rf_showings', 'starts_at', 'datetime', 'NO'], ['rf_showings', 'ends_at', 'datetime', 'NO'], ['rf_showings', 'agent_name', 'varchar', 'NO'], ['rf_showings', 'agent_contact_id', 'bigint', 'YES'],
    ['rf_showings', 'status', 'varchar', 'NO'], ['rf_showings', 'seller_decided_at', 'datetime', 'YES'], ['rf_showings', 'seller_note', 'varchar', 'NO'], ['rf_showings', 'revision', 'int', 'NO'],
    ['rf_showing_feedback', 'showing_id', 'bigint', 'NO'], ['rf_showing_feedback', 'submission_id', 'bigint', 'YES'], ['rf_showing_feedback', 'rating', 'tinyint', 'YES'],
    ['rf_showing_feedback', 'price_view', 'varchar', 'YES'], ['rf_showing_feedback', 'note', 'text', 'NO'],
    ['rf_assets', 'kind', 'varchar', 'NO'], ['rf_assets', 'label', 'varchar', 'NO'], ['rf_assets', 'serial', 'varchar', 'NO'], ['rf_assets', 'property_id', 'bigint', 'NO'], ['rf_assets', 'status', 'varchar', 'NO'], ['rf_assets', 'revision', 'int', 'NO'],
    ['rf_asset_moves', 'asset_id', 'bigint', 'NO'], ['rf_asset_moves', 'action', 'varchar', 'NO'], ['rf_asset_moves', 'moved_at', 'datetime', 'NO'], ['rf_asset_moves', 'to_user_id', 'int', 'YES'],
    ['rf_asset_moves', 'to_contact_id', 'bigint', 'YES'], ['rf_asset_moves', 'to_text', 'varchar', 'NO'], ['rf_asset_moves', 'property_id', 'bigint', 'NO'], ['rf_asset_moves', 'moved_by', 'int', 'YES'],
    ['pm_portal_links', 'property_id', 'bigint', 'NO'],
  ]) {
    const k = await col(t, c);
    assert.ok(k, `${t}.${c} exists`);
    assert.equal(k.d, d, `${t}.${c} type`);
    assert.equal(k.n, n, `${t}.${c} nullable`);
  }
  for (const [t, c, v] of [['rf_showings', 'appointment_id', '0'], ['rf_assets', 'serial', ''], ['rf_assets', 'property_id', '0'], ['rf_asset_moves', 'property_id', '0'], ['pm_portal_links', 'property_id', '0'], ['rf_showings', 'status', 'requested'], ['rf_assets', 'status', 'in']]) {
    assert.equal(unquote((await col(t, c)).def), v, `${t}.${c} default`);
  }
  const keyCols = async (t, i) => (await q('SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? AND index_name=? ORDER BY seq_in_index', [t, i])).map((r) => r.c);
  assert.deepEqual(await keyCols('rf_showings', 'uq_rf_showings_appt'), ['project_id', 'appointment_id', 'kind']);
  assert.deepEqual(await keyCols('rf_assets', 'uq_rf_assets'), ['project_id', 'kind', 'label', 'serial']);
  assert.deepEqual(await keyCols('pm_portal_links', 'idx_pm_portal_property'), ['project_id', 'kind', 'property_id', 'revoked_at']);
});
