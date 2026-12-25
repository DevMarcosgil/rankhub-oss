// Live defect 2026-10-12 (pm/leases, pm/maintenance): max_rows trimmed out.tables but not the picker lists in out.extra,
// so a reply with an empty table still carried up to 500 contacts. DB-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapeResult } from '../src/api/mcp-tools.js';

const contacts = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, name: `c${i + 1}` }));
const body = { tool: 'pm/leases', tables: [{ title: 'Leases', rows: [] }], extra: { contacts, units: [{ id: 1 }], form: { a: 1 }, note: 'x' } };

test('max_rows trims top-level arrays in extra and says by how much', () => {
  const out = JSON.parse(shapeResult({ status: 200, body }, { max_rows: 3 }).content[0].text);
  assert.equal(out.extra.contacts.length, 3);
  assert.deepEqual(out.extra.contacts[0], { id: 1, name: 'c1' });
  assert.equal(out.extra.units.length, 1, 'a short list is untouched');
  assert.deepEqual(out.extra.form, { a: 1 });
  assert.equal(out.extra.note, 'x');
  assert.equal(out.extra.extra_trimmed.totals.contacts, 500);
  assert.equal(out.extra.extra_trimmed.totals.units, undefined);
  assert.match(out.extra.extra_trimmed.note, /max_rows/);
});

test('default max (25) applies to extra lists too; max_rows 500 returns the full picker', () => {
  const d = JSON.parse(shapeResult({ status: 200, body }, {}).content[0].text);
  assert.equal(d.extra.contacts.length, 25);
  const full = JSON.parse(shapeResult({ status: 200, body }, { max_rows: 500 }).content[0].text);
  assert.equal(full.extra.contacts.length, 500);
  assert.equal(full.extra.extra_trimmed, undefined, 'nothing trimmed, no note');
});

test('a body without extra is unchanged', () => {
  const out = JSON.parse(shapeResult({ status: 200, body: { tables: [] } }, { max_rows: 3 }).content[0].text);
  assert.deepEqual(out, { tables: [] });
});

// Review 2026-10-12: the max_rows description still said tables only.
test('the max_rows description names the lists in extra too', async () => {
  const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');
  const runTool = MCP_TOOLS.find((t) => t.name === 'run_tool');
  assert.match(runTool.inputSchema.properties.max_rows.description, /extra/);
});

// Drive-test friction batch (2026-12-19): field_job_create returns the created job
// record only, not the whole board view model it used to echo back.
test('field_job_create is narrowed to the created record', () => {
  const created = { id: 647, job_code: '26-121-Sample', structured_job_code: 'JOB-2026-0121', status: 'Needs Bid', type: 'Repair', contact_id: 5520, opportunity_id: 1104, price_cents: null, address: '1 Main St', project_id: 22, workflow_id: 3, internal_note: 'not part of the receipt' };
  const boardBody = { state: 'ok', view: 'field-board', flash: 'Job created.', redirect: '/field/job?project=22&job=647', result: created, tables: [{ title: 'Board', rows: contacts }], extra: { jobs: contacts } };
  const out = JSON.parse(shapeResult({ status: 200, body: boardBody }, {}, 'field_job_create').content[0].text);
  assert.equal(out.job.id, 647);
  assert.equal(out.job.job_code, '26-121-Sample');
  assert.equal(out.job.structured_job_code, 'JOB-2026-0121');
  assert.equal(out.job.status, 'Needs Bid');
  assert.equal(out.job.internal_note, undefined, 'only the receipt fields are returned');
  assert.equal(out.tables, undefined, 'the board tables are not echoed');
  assert.equal(out.extra, undefined, 'the board extras are not echoed');
  assert.match(out.note, /field_jobs/);
});

test('the narrowing applies to field_job_create only, and never to an error body', () => {
  const boardBody = { state: 'ok', view: 'field-board', result: { id: 1 }, tables: [{ title: 'Board', rows: contacts }] };
  const other = JSON.parse(shapeResult({ status: 200, body: boardBody }, { max_rows: 3 }, 'field_jobs').content[0].text);
  assert.ok(Array.isArray(other.tables), 'other tools keep the standard shaping');
  const err = shapeResult({ status: 400, body: { error: 'bad' } }, {}, 'field_job_create');
  assert.equal(err.isError, true);
  assert.deepEqual(JSON.parse(err.content[0].text), { error: 'bad' });
});
