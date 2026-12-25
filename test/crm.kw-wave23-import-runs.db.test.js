// KW Wave 2 F8: every import that writes records leaves one row in crm_import_runs — CSV applies included, and the
// GoHighLevel finish (which used to record nothing) included. Counts on the row are the importer's own counts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { createWorkspaceWithOwner } from '../src/auth.js';
import { q, closePool } from '../src/db.js';
import * as imp from '../src/crm/import-w14.js';
import * as runs from '../src/crm/import-runs.js';

const available = await dbAvailable();
if (available) await resetTables();
after(async () => { await closePool(); });

// KW Wave 2 recovery fix (Dec 24): this helper originally called createWorkspaceWithOwner
// with a { name, ownerName, ownerEmail } shape this codebase's auth.js does not accept
// (it takes { workspaceName, email, password, name } and reads email.split), so every test
// threw before its first assertion and the file then hung on the never-closed pool. The
// helper now uses the same call shape as the sibling kw-wave23 suites.
async function workspace(name) {
  const email = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${name}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  return { workspaceId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' } };
}

test('a CSV apply records one run with the importer counts (2 good rows, 1 bad)', { skip: !available }, async () => {
  const t = await workspace('KW Wave23 Imports CSV');
  const csv = 'First,Email\nGood One,good1@example.com\nBad Row,not-an-email\nGood Two,good2@example.com\n';
  const pv = await imp.previewImport(t.scope, { csv, mapping: { first_name: 'First', email: 'Email' } });
  const res = await imp.applyImport(t.scope, { batch_id: pv.id, confirm: '1' });
  assert.equal(res.created, 2);
  assert.equal(res.rejected, 1);
  const list = await runs.listRuns(t.scope);
  assert.equal(list.length, 1, 'exactly one run row for the apply');
  const r = list[0];
  assert.equal(r.source, 'csv');
  assert.equal(r.rows_in, 3);
  assert.equal(r.created_count, 2);
  assert.equal(r.failed_count, 1);
  assert.equal(r.batch_id, Number(pv.id));
});

test('the GHL finish records a run, and runs are scoped to their project', { skip: !available }, async () => {
  const t = await workspace('KW Wave23 Imports GHL');
  const other = await workspace('KW Wave23 Imports Other');
  const rec = await runs.recordRun(t.scope, { source: 'ghl', file_name: 'Main Location', rows_in: 10, created: 4, updated: 5, skipped: 1, failed: 0 });
  assert.ok(rec && rec.id > 0);
  const list = await runs.listRuns(t.scope);
  assert.equal(list.length, 1);
  assert.equal(list[0].source, 'ghl');
  assert.equal(list[0].created_count, 4);
  assert.equal((await runs.listRuns(other.scope)).length, 0, 'another project sees none of these runs');
  assert.equal(await runs.recordRun(t.scope, { source: 'carrier-pigeon' }), null, 'an unknown source is refused, not stored');
});
