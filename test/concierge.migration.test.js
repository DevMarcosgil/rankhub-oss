// test/concierge.migration.test.js — Concierge Plan A: migrations 160-161 (resumable, replay-safe, no charset clause, no
// nullable column in a UNIQUE key) and the Concierge job Type every project accepts (src/field/sheet-lists.js APP_TYPES).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, isResumable } = await import('../src/db.js');
const { typeLabels } = await import('../src/field/store.js');
const { offList, APP_TYPES, CONCIERGE_TYPE } = await import('../src/field/sheet-lists.js');
const { typeLabelsOf, canonSheet } = await import('../src/field/sheet-sync.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const FILES = ['160_concierge_core.sql', '161_concierge_requests.sql'];
const sqlOf = (f) => fs.readFileSync(path.resolve(import.meta.dirname, '../migrations', f), 'utf8');
// Same split as src/db.js splitStatements.
const statements = (sql) => sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
const TABLES = ['concierge_partners', 'concierge_moves', 'concierge_move_log', 'concierge_requests', 'concierge_request_items', 'concierge_ai_runs'];

test('160 and 161 are resumable, set no charset or collation, and replay as a no-op', async () => {
  for (const f of FILES) {
    const sql = sqlOf(f);
    assert.equal(isResumable(sql, f), true, `${f} carries -- resumable`);
    assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /CHARACTER\s+SET|COLLATE|CHARSET/i, `${f}: no charset clause`);
    for (const s of statements(sql)) assert.match(s, /^CREATE TABLE IF NOT EXISTS /, `${f}: only CREATE TABLE IF NOT EXISTS`);
    for (const s of statements(sql)) await q(s); // replay on the migrated test database
  }
  for (const t of TABLES) {
    const r = await one('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [t]);
    assert.equal(Number(r.n), 1, t);
  }
  const done = await q('SELECT name FROM schema_migrations WHERE name IN (?)', [FILES]);
  assert.equal(done.length, 2, 'the runner recorded both files');
});

test('no nullable column sits in a UNIQUE key of a Concierge table', async () => {
  const rows = await q(`SELECT s.table_name AS t, s.index_name AS i, s.column_name AS c, k.is_nullable AS n
    FROM information_schema.statistics s
    JOIN information_schema.columns k ON k.table_schema=s.table_schema AND k.table_name=s.table_name AND k.column_name=s.column_name
    WHERE s.table_schema=DATABASE() AND s.table_name LIKE 'concierge\\_%' AND s.non_unique=0`);
  assert.ok(rows.some((r) => r.i === 'uq_concierge_moves_portal_hash'), 'the portal token hash is unique');
  assert.ok(rows.some((r) => r.i === 'uq_concierge_partners_pair'), 'one partner row per pair');
  // Migration 253 hashes the portal token: the raw column and its hash are nullable (a move starts with no link).
  for (const r of rows.filter((x) => !['portal_token', 'portal_token_hash'].includes(x.c))) assert.equal(r.n, 'NO', `${r.t}.${r.i}: column ${r.c} is nullable`);
});

test('the columns Plan A writes exist with the spec types', async () => {
  const cols = async (t) => Object.fromEntries((await q('SELECT column_name AS c, data_type AS d, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map((r) => [r.c, r]));
  const m = await cols('concierge_moves');
  for (const c of ['from_workspace_id', 'from_project_id', 'referrer_user_id', 'contact_id', 'to_workspace_id', 'to_project_id', 'provider_contact_id', 'provider_opportunity_id', 'job_id', 'assignee_user_id', 'client_role', 'address', 'city', 'state', 'zip', 'inspection_date', 'under_contract_date', 'closing_date', 'possession_date', 'stage', 'status', 'escalated_at', 'escalated_reason', 'cobrand_name', 'cobrand_logo', 'cobrand_color', 'portal_token', 'portal_revoked_at', 'itinerary_document_id', 'itinerary_rendered_for', 'revision', 'created_by', 'created_at', 'updated_at', 'cancelled_at']) assert.ok(m[c], `concierge_moves.${c}`);
  assert.equal(m.portal_token.n, 'YES', '253: the raw token column is emptied');
  assert.ok(m.portal_token_hash, 'the hash column exists');
  assert.equal(m.closing_date.d, 'date');
  assert.equal(m.job_id.n, 'YES');
  const r = await cols('concierge_requests');
  for (const c of ['move_id', 'workspace_id', 'project_id', 'kind', 'title', 'description', 'urgency', 'document_id', 'parent_request_id', 'proposal_id', 'status', 'submitted_by', 'accepted_at', 'done_at', 'invoice_document_id', 'created_by', 'created_at', 'updated_at']) assert.ok(r[c], `concierge_requests.${c}`);
  const i = await cols('concierge_request_items');
  for (const c of ['request_id', 'seq', 'text', 'trade', 'source', 'page_ref', 'catalog_id', 'qty', 'route', 'vendor_id', 'work_order_id', 'status', 'warranty_until']) assert.ok(i[c], `concierge_request_items.${c}`);
  assert.equal(i.qty.d, 'decimal');
  assert.equal(i.route.n, 'YES', 'NULL until routed');
  const a = await cols('concierge_ai_runs');
  assert.equal(a.cost_microusd.d, 'bigint');
  const l = await cols('concierge_move_log');
  for (const c of ['move_id', 'actor_workspace_id', 'actor_user_id', 'kind', 'text', 'created_at']) assert.ok(l[c], `concierge_move_log.${c}`);
});

test('Concierge is a job Type with no list, a warning list and a strict list; the push never holds it', () => {
  assert.equal(CONCIERGE_TYPE, 'Concierge');
  assert.deepEqual(APP_TYPES, ['Concierge']);
  assert.ok(typeLabels({}).includes('Concierge'));
  const warn = { master: { type: { values: ['Repair', 'Warranty'], strict: false } } };
  const strict = { master: { type: { values: ['Repair', 'Warranty', 'Reroof'], strict: true } } };
  assert.ok(typeLabels(warn).includes('Concierge'));
  assert.deepEqual(typeLabels(strict), ['Repair', 'Warranty', 'Reroof', 'Concierge']);
  assert.equal(offList(strict, 'master', 'type', 'Concierge'), null, 'written like a custom status: the sheet flags that one cell');
  assert.equal(offList(strict, 'master', 'type', 'concierge'), null, 'any case');
  assert.match(offList(strict, 'master', 'type', 'Doors'), /not in the Roofing Books dropdown/);
  // Deviation (Task 1): the push reads its cells back through canonSheet; a pushed Concierge cell must read as itself.
  assert.equal(canonSheet('type', 'Concierge', undefined, typeLabelsOf(strict)), 'Concierge', 'the read-back of a pushed Concierge cell is not bad');
  assert.equal(canonSheet('type', 'concierge', undefined, typeLabelsOf({})), 'Concierge');
});
