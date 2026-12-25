// test/office.documents.pure.test.js — Office v1 store builders/validators, no database.
// The pure half of src/office/documents.js: title/content/link validation and row shaping.
// The content cap is the rich renderer's own RICH_MAX, so what saves is what renders.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'mysql://root:rank' + 'hub@127.0.0.1:3307/rankhub_test_office';
process.env.NODE_ENV = 'test';
const O = await import('../src/office/documents.js');

test('buildDocumentRow: defaults, trimming and link parsing', () => {
  assert.deepEqual(O.buildDocumentRow({}), { title: 'Untitled document', content: '', job_id: null, contact_id: null });
  const built = O.buildDocumentRow({ title: '  Change order  ', content: '# Scope', job_id: '12', contact_id: 0 });
  assert.equal(built.title, 'Change order');
  assert.equal(built.content, '# Scope');
  assert.equal(built.job_id, 12);
  assert.equal(built.contact_id, null, 'a zero link means no link');
});

test('buildDocumentRow: rejects an over-long title, over-long content and bad link ids', () => {
  assert.throws(() => O.buildDocumentRow({ title: 'x'.repeat(O.TITLE_MAX + 1) }), /Title is too long/);
  assert.throws(() => O.buildDocumentRow({ content: 'x'.repeat(O.CONTENT_MAX + 1) }), /Document is too long/);
  assert.throws(() => O.buildDocumentRow({ job_id: 'abc' }), /Job is invalid/);
  assert.throws(() => O.buildDocumentRow({ contact_id: -3 }), /Contact is invalid/);
  assert.equal(O.CONTENT_MAX, 8000, 'the cap is the proposal rich renderer cap (RICH_MAX)');
});

test('escapeLike: search wildcards are escaped', () => {
  assert.equal(O.escapeLike('50%_off\\'), '50\\%\\_off\\\\');
  assert.equal(O.escapeLike('plain'), 'plain');
});

test('documentRow: template flag becomes a boolean and link labels are composed', () => {
  const row = O.documentRow({ id: 5, is_template: 1, job_id: 9, job_code: '26-9-Test', job_customer: 'Pat', contact_name: 'Pat', created_at: new Date('2026-12-18T10:00:00Z'), updated_at: new Date('2026-12-18T11:30:00Z') });
  assert.equal(row.is_template, true);
  assert.equal(row.job_label, '26-9-Test · Pat');
  assert.equal(row.contact_label, 'Pat');
  assert.equal(row.updated_label, '2026-12-18 11:30');
  const bare = O.documentRow({ id: 6, is_template: 0, job_id: null, contact_name: null, created_at: null, updated_at: null });
  assert.equal(bare.is_template, false);
  assert.equal(bare.job_label, '');
  assert.equal(bare.updated_label, '');
});
