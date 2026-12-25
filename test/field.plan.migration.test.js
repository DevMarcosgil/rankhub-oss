// test/field.plan.migration.test.js — migration 335 (plan takeoff, Bluebeam parity lane 1): field_plan_pages,
// field_plan_markups, field_measures.source 'plan' + field_measures.plan, field_measure_drafts.payload.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool, isResumable } = await import('../src/db.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const colsOf = async (table) => {
  const rows = await q('SELECT column_name AS c, column_type AS ty, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [table]);
  return Object.fromEntries(rows.map(r => [r.c, r]));
};

test('migration 335 creates plan tables and columns', async () => {
  const pages = await colsOf('field_plan_pages');
  for (const c of ['id', 'workspace_id', 'project_id', 'measure_id', 'document_id', 'page_no', 'width_pt', 'height_pt', 'rotation', 'crop_box', 'raster_key', 'raster_px_per_pt', 'thumb_key', 'pdf_viewports', 'scale', 'status', 'error', 'created_at', 'updated_at']) assert.ok(pages[c], `field_plan_pages.${c}`);
  assert.match(pages.raster_px_per_pt.ty, /^decimal\(10,6\)$/i);
  assert.match(pages.status.ty, /^enum\('queued','ready','failed'\)$/i);
  for (const c of ['crop_box', 'pdf_viewports', 'scale']) assert.match(pages[c].ty, /json|longtext/i, `${c} is JSON (LONGTEXT alias on MariaDB)`);

  const marks = await colsOf('field_plan_markups');
  for (const c of ['id', 'workspace_id', 'project_id', 'measure_id', 'page_id', 'type', 'subject', 'label', 'color', 'vertices_pt', 'value_ft', 'value_sqft', 'count_n', 'appearance', 'author_user_id', 'created_at', 'updated_at', 'deleted_at']) assert.ok(marks[c], `field_plan_markups.${c}`);
  assert.match(marks.type.ty, /^enum\('length','area','count'\)$/i);
  assert.match(marks.value_ft.ty, /^decimal\(12,3\)$/i);
  assert.match(marks.value_sqft.ty, /^decimal\(12,3\)$/i);
  assert.match(marks.vertices_pt.ty, /json|longtext/i);
  assert.equal(marks.deleted_at.n, 'YES');

  const measures = await colsOf('field_measures');
  assert.match(measures.source.ty, /^enum\('draw','draw\+lidar','manual','import_gaf','import_eagleview','auto','plan','import_hover'\)$/i);
  assert.match(measures.plan.ty, /json|longtext/i);
  assert.equal(measures.plan.n, 'YES');
  const drafts = await colsOf('field_measure_drafts');
  assert.match(drafts.payload.ty, /json|longtext/i);
  assert.equal(drafts.payload.n, 'YES');

  const idx = await q("SELECT non_unique AS nu, column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_plan_pages' AND index_name='uq_plan_page' ORDER BY seq_in_index");
  assert.deepEqual(idx.map(r => r.c), ['measure_id', 'page_no']);
  assert.ok(idx.every(r => Number(r.nu) === 0), 'uq_plan_page is UNIQUE');
  const midx = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_plan_markups' AND index_name='idx_plan_markups_page' ORDER BY seq_in_index");
  assert.deepEqual(midx.map(r => r.c), ['measure_id', 'page_id']);
});

test('335 is resumable, sets no charset or collation, uses one ADD COLUMN per statement and no foreign keys', () => {
  const f = '335_field_plan_takeoff.sql';
  const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations', f), 'utf8');
  assert.equal(isResumable(sql, f), true);
  const code = sql.replace(/^\s*--.*$/gm, '');
  assert.doesNotMatch(code, /CHARACTER\s+SET|COLLATE|CHARSET/i);
  assert.doesNotMatch(code, /FOREIGN\s+KEY|REFERENCES/i);
  for (const s of code.split(/;\s*(?:\r?\n|$)/).map(x => x.trim()).filter(Boolean)) {
    assert.ok((s.match(/\bADD\s+COLUMN\b/gi) || []).length <= 1, `one ADD COLUMN per statement: ${s.slice(0, 60)}`);
  }
});
