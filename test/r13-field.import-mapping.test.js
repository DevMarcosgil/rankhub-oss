// test/r13-field.import-mapping.test.js — round 13 track 4: CSV import custom-field mapping, saved mapping templates and
// the finish summary (JN #11, GHL #23). Custom fields land on the new jobs; a bad custom value becomes a Job Log note;
// the rejected-rows CSV runs the formula guard on every cell; mappings need money.edit like the import itself.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const CSV = [
  'Job ID,Customer Name,Status,Roof Age,Gate Code,Warranty,Where From',
  '26-10-Alpha,Al Alpha,Sold,12,1234,yes,Referral',
  '26-11-Beta,Bo Beta,Needs Bid,old,=HYPERLINK("x"),no,Yard sign',
  'not-a-job,=cmd|calc,Sold,3,9,yes,Web',
].join('\n') + '\n';

test('custom-field mapping: values land, bad values become notes, saved mapping reused, summary + guarded rejected-rows CSV', async () => {
  const t = await H.tenant();
  const age = await t.must('organize', { action: 'create-field', name: 'Roof age', kind: 'number' });
  const gate = await t.must('organize', { action: 'create-field', name: 'Gate code', kind: 'text' });
  const war = await t.must('organize', { action: 'create-field', name: 'Warranty', kind: 'checkbox' });

  // Preview without a mapping: the extra columns are ignored, as before.
  const plain = await t.must('import', { action: 'preview', tab: 'master', csv: CSV });
  assert.deepEqual(plain.ignored, ['Roof Age', 'Gate Code', 'Warranty', 'Where From']);
  assert.equal(plain.custom_values, 0);
  assert.ok(plain.mapping_used.find(u => u.header === 'Job ID').target === 'job_code');

  // Map: Roof Age -> custom number, Gate Code -> custom text, Warranty -> custom checkbox, Where From -> Lead Source.
  const mapping = { 'Roof Age': `cf:${age.id}`, 'Gate Code': `cf:${gate.id}`, Warranty: `cf:${war.id}`, 'Where From': 'lead_source' };
  const viewer = await H.withRole(t, 'view@example.com', ['jobs.view', 'money.view']);
  assert.equal((await viewer.act('import', { action: 'save-mapping', tab: 'master', mapping_name: 'Books', mapping: JSON.stringify(mapping) })).statusCode, 403, 'money.edit like the import');
  assert.equal((await t.act('import', { action: 'save-mapping', tab: 'master', mapping_name: 'Bad', mapping: JSON.stringify({ X: 'not_a_column' }) })).statusCode, 400);
  const saved = await t.must('import', { action: 'save-mapping', tab: 'master', mapping_name: 'Books', map_h_0: 'Roof Age', map_t_0: `cf:${age.id}`, map_h_1: 'Gate Code', map_t_1: `cf:${gate.id}`, map_h_2: 'Warranty', map_t_2: `cf:${war.id}`, map_h_3: 'Where From', map_t_3: 'lead_source' });
  assert.equal(saved.columns, 4);
  const pageJson = await t.read('import', '&tab=master');
  assert.deepEqual(pageJson.extra.r13.mappings.map(m => [m.name, m.tab, m.columns]), [['Books', 'master', 4]]);
  assert.ok(pageJson.extra.r13.custom_fields.some(f => f.name === 'Roof age'));

  // Apply with the saved mapping.
  const r = await t.must('import', { action: 'apply', tab: 'master', csv: CSV, mapping_id: saved.id });
  assert.equal(r.applied, true);
  assert.deepEqual(r.counts, { create: 2, skip: 0, rejected: 1 });
  assert.equal(r.custom_values, 5, 'Alpha: age, gate, warranty; Beta: gate, warranty (age "old" refused)');
  assert.deepEqual(r.ignored, []);
  const alpha = await one("SELECT id, lead_source FROM field_jobs WHERE job_code='26-10-Alpha'");
  const beta = await one("SELECT id FROM field_jobs WHERE job_code='26-11-Beta'");
  assert.equal(alpha.lead_source, 'Referral', 'a builtin column can be mapped from another header');
  const vals = async jobId => Object.fromEntries((await q('SELECT field_id, value FROM field_job_custom_values WHERE job_id=?', [jobId])).map(x => [Number(x.field_id), x.value]));
  assert.deepEqual(await vals(alpha.id), { [age.id]: '12', [gate.id]: '1234', [war.id]: '1' });
  assert.deepEqual(await vals(beta.id), { [gate.id]: '=HYPERLINK("x")', [war.id]: '0' });
  assert.match((await one("SELECT said FROM field_log WHERE job_id=? AND kind='note'", [beta.id])).said, /Imported value for Roof age: old/);

  // The finish summary and the rejected-rows CSV (formula guard on every cell).
  const html = await t.b.post(`/field/import?project=${t.projectId}`, { action: 'preview', tab: 'master', csv: CSV, mapping_id: String(saved.id) });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /<summary>Column mapping<\/summary>/);
  assert.match(html.body, new RegExp(`<option value="cf:${age.id}" selected>Roof age \\(custom field\\)</option>`));
  const done = await t.b.post(`/field/import?project=${t.projectId}`, { action: 'apply', tab: 'master', csv: CSV.replace(/26-1([01])/g, '26-2$1') });
  assert.match(done.body, /<h3>Import finished<\/h3>/);
  assert.match(done.body, /download="rejected-rows-master\.csv" href="data:text\/csv;charset=utf-8,/);
  const href = /href="data:text\/csv;charset=utf-8,([^"]+)"/.exec(done.body)[1];
  const csvOut = decodeURIComponent(href.replace(/&amp;/g, '&').replace(/&#34;/g, '"').replace(/&#39;/g, "'"));
  assert.match(csvOut, /^Sheet row,Job ID,Customer Name/);
  assert.match(csvOut, /'=cmd\|calc/, 'a formula cell opens as text');
  assert.doesNotMatch(csvOut, /(^|,)=cmd/m);
  assert.match(csvOut, /Not a job row/);
  // ?format=csv on the error-csv action gives the same guarded file.
  const dl = await t.b.post(`/field/import?project=${t.projectId}&format=csv&table=0`, { action: 'error-csv', tab: 'master', csv: CSV });
  assert.equal(dl.statusCode, 200);
  assert.match(dl.headers['content-type'], /text\/csv/);
  assert.match(dl.body, /'=cmd\|calc/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_jobs WHERE job_code LIKE '26-1_-%'")).n), 2, 'error-csv never writes (it is a preview)');

  // Delete the saved mapping.
  await t.must('import', { action: 'delete-mapping', mapping_id: saved.id });
  assert.equal((await t.read('import')).extra.r13.mappings.length, 0);
  // A saved mapping of another tab is refused for this tab.
  const ap = await t.must('import', { action: 'save-mapping', tab: 'ap', mapping_name: 'AP', mapping: JSON.stringify({ Vendor: 'supplier' }) });
  assert.equal((await t.act('import', { action: 'preview', tab: 'master', csv: CSV, mapping_id: ap.id })).statusCode, 400);
});
