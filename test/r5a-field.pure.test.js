// test/r5a-field.pure.test.js — Roofr lane R5a (2026-10-18), the parts that need no database: section subtotals
// (groupBySection), the typed-names rules of the job people list, the Spanish copy's language rule and the push kind.
// Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { groupBySection, SECTION_MAX } from '../src/field/templates.js';
import { mirrorText, namesFromText, ROLES } from '../src/field/job-people.js';
import { langOf, MACHINE_NOTE, FIELDS } from '../src/field/work-order-translate.js';
import { NOTIFICATION_KINDS, KIND_LABELS } from '../src/crm/comm-rules.js';

const line = (name, cents, section) => ({ name, line_total_cents: cents, ...(section ? { section } : {}) });

test('groupBySection: no section named = null, so a proposal made before sections renders as it did', () => {
  assert.equal(groupBySection([line('a', 100), line('b', 250)]), null);
  assert.equal(groupBySection([]), null);
  assert.equal(groupBySection(undefined), null);
  assert.equal(groupBySection([line('a', 100, '   ')]), null, 'a blank section name is no section');
});

test('groupBySection: one subtotal per section, first-appearance order, and the subtotals add up to the option total in integer cents', () => {
  const lines = [line('Shingles', 123457, 'Roofing'), line('Labor', 99999, 'Labor'), line('Underlayment', 7001, 'Roofing'), line('Dump fee', 45000), line('Ridge', 3, 'Roofing')];
  const g = groupBySection(lines);
  assert.deepEqual(g.map(x => x.name), ['Roofing', 'Labor', ''], 'the unnamed lines collect last-seen in their own group');
  assert.deepEqual(g.map(x => x.subtotal_cents), [123457 + 7001 + 3, 99999, 45000]);
  const total = lines.reduce((a, l) => a + l.line_total_cents, 0);
  assert.equal(g.reduce((a, x) => a + x.subtotal_cents, 0), total, 'sum of sections = option subtotal');
  assert.ok(g.every(x => Number.isInteger(x.subtotal_cents)));
  assert.equal(g[0].lines.length, 3);
});

test('groupBySection: an unpriced line makes only its own section unpriced; a hidden line still counts', () => {
  const g = groupBySection([line('a', 100, 'One'), { name: 'b', line_total_cents: null, section: 'Two' }, { name: 'c', line_total_cents: 50, section: 'One', show: false }]);
  assert.equal(g.find(x => x.name === 'One').subtotal_cents, 150, 'hidden lines roll into the section like they roll into the option total');
  assert.equal(g.find(x => x.name === 'Two').subtotal_cents, null);
});

test('fixture that must fail: a section total that does not add up is caught by the sum check', () => {
  const lines = [line('a', 100, 'One'), line('b', 200, 'Two')];
  const g = groupBySection(lines);
  g[0].subtotal_cents += 1; // a tampered subtotal
  assert.notEqual(g.reduce((a, x) => a + x.subtotal_cents, 0), lines.reduce((a, l) => a + l.line_total_cents, 0));
  assert.equal(SECTION_MAX, 80);
});

test('job people: roles, joined mirror text and typed names', () => {
  assert.deepEqual(ROLES, ['sales_rep', 'crew', 'subcontractor']);
  assert.equal(mirrorText('crew', ['Ana Test', 'Ben Test']), 'Ana Test, Ben Test');
  assert.equal(mirrorText('sales_rep', ['x'.repeat(60), 'y'.repeat(60)]).length, 80, 'fits the field_jobs.sales_rep column');
  assert.equal(mirrorText('crew', []), '');
  assert.deepEqual(namesFromText('Ana Test, Ben Test;  ana test ,, '), ['Ana Test', 'Ben Test'], 'split on commas, no blanks, no repeats');
  assert.deepEqual(namesFromText(''), []);
  // typed text that equals the mirror of the list is left alone (the reconcile rule)
  const names = namesFromText('Ana Test, Ben Test');
  assert.equal(mirrorText('crew', names), 'Ana Test, Ben Test');
});

test('work order language: only English and Spanish; the copy is labelled machine-translated in both languages', () => {
  assert.equal(langOf('ES'), 'es'); assert.equal(langOf('fr'), 'en', 'anything else falls back to English'); assert.equal(langOf(undefined), 'en');
  assert.match(MACHINE_NOTE.es, /automáticamente/); assert.match(MACHINE_NOTE.en, /Machine-translated/);
  assert.deepEqual(FIELDS, ['title', 'instructions', 'materials_note'], 'no price, crew, address or date is ever translated or sent');
});

test('push: proposal_viewed is a notification kind with a label (so each user can switch it off), and fits crm_notifications.kind VARCHAR(24)', () => {
  assert.ok(NOTIFICATION_KINDS.includes('proposal_viewed'));
  assert.ok(KIND_LABELS.proposal_viewed);
  assert.ok('proposal_viewed'.length <= 24);
});

test('migration 260: additive only, resumable, no MODIFY COLUMN, no drops, backfill guarded by NOT EXISTS', () => {
  const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/260_roofr_r5a_field.sql'), 'utf8');
  assert.match(sql, /^-- resumable/);
  const code = sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
  assert.ok(!/MODIFY\s+COLUMN|DROP\s+|TRUNCATE|DELETE\s+FROM/i.test(code));
  const inserts = code.split(/;\s*\n/).filter(s => /^\s*INSERT INTO field_job_people/i.test(s));
  assert.equal(inserts.length, 3);
  for (const s of inserts) assert.match(s, /NOT EXISTS/);
});
