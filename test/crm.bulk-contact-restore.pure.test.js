import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import * as ejs from 'ejs';
import { contactDeleteRevisions, readBulkContactRun, sameContactDeletion } from '../src/crm/bulk-contact-restore.js';

const saved = { version: 1, contacts: [{ id: 7, revision: 2 }, { id: 8, revision: 6 }] };
test('restorable run membership validates every ID/revision and rejects duplicates', () => {
  assert.deepEqual([...contactDeleteRevisions(JSON.stringify(saved))], [[7, 2], [8, 6]]);
  for (const bad of [null, '{invalid', { version: 2, contacts: [] }, { version: 1, contacts: [{ id: 7, revision: 0 }] },
    { version: 1, contacts: [{ id: 7, revision: 1 }, { id: 7, revision: 2 }] },
    { version: 1, contacts: [{ id: '7', revision: 2 }] }, { version: 1, contacts: Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, revision: 2 })) }]) {
    assert.equal(contactDeleteRevisions(bad), null);
  }
});
test('an individual or subsequent deletion cannot be restored through an old run', () => {
  const revisions = contactDeleteRevisions(saved);
  assert.equal(sameContactDeletion(revisions, { id: '7', revision: '2' }), true);
  assert.equal(sameContactDeletion(revisions, { id: 7, revision: 4 }), false);
  assert.equal(sameContactDeletion(revisions, { id: 15, revision: 2 }), false);
  assert.equal(sameContactDeletion(null, { id: 7, revision: 2 }), false);
});
test('run lookup filters by workspace, project, resource kind and operation and handles legacy runs', async () => {
  const scope = { workspaceId: 12, projectId: 34 };
  let queries = 0;
  const db = { get: async (sql, args) => {
    queries++;
    assert.match(sql, /t\.workspace_id=r\.workspace_id AND t\.project_id=r\.project_id/);
    assert.match(sql, /r\.id=\? AND r\.workspace_id=\? AND r\.project_id=\? AND r\.object_kind='contact' AND r\.op='delete'/);
    assert.deepEqual(args, ['bulk-contacts', 17, 12, 34]);
    return { id: '17', changed: '2', payload: null };
  } };
  const r = await readBulkContactRun(db, scope, '17');
  assert.deepEqual([r.id, r.changed, r.revisions], [17, 2, null]);
  for (const n of ['', '1e2', ['17'], -1, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(readBulkContactRun(db, scope, n), { statusCode: 400 });
  assert.equal(queries, 1);
  await assert.rejects(readBulkContactRun({ get: async () => null }, scope, 18), { statusCode: 404 });
});
const render = (extra) => ejs.renderFile(fileURLToPath(new URL('../views/partials/crm-contact-restore.ejs', import.meta.url)), {
  x: { canManage: true, bulkRestoreOn: true, deleted: [], ...extra }, base: '/crm/contacts', pid: 34, hidden: '', tr: v => v, fmt: () => '',
});
test('tracked run form preserves run ID and clearly limits restore to the contact record', async () => {
  const html = await render({ restoreRun: { id: 17, tracked: true }, deleted: [{ id: 7, name: 'Fixture contact' }] });
  assert.match(html, /Bulk contact delete run #17/);
  assert.match(html, /name="bulk_run" value="17"/);
  assert.match(html, /name="contact_id" value="7"/);
  assert.match(html, /does not bring back a cleared email address/);
  assert.match(html, /All deleted contacts/);
});
test('untracked, unauthorized and empty runs never render a run restore form', async () => {
  const old = await render({ restoreRun: { id: 2, tracked: false } });
  assert.match(old, /membership was not recorded/);
  assert.doesNotMatch(old, /name="action"/);
  const empty = await render({ restoreRun: { id: 2, tracked: true } });
  assert.match(empty, /No contacts are still deleted from this run/);
  const denied = await render({ canManage: false, bulkRestoreOn: false });
  assert.match(denied, /Only an owner or admin/);
  assert.doesNotMatch(denied, /name="action"|Bulk run history/);
});
