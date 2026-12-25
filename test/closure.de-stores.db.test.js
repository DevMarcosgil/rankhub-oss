import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';
import { closePool, getPool, one } from '../src/db.js';
import { createPackDZettleCodeStore } from '../src/launch/pack-d-zettle-code-store.js';
import { createPackEStore } from '../src/stack/pack-e-store.js';

const home = { workspaceId: 1, projectId: 22 };
const sibling = { workspaceId: 1, projectId: 23 };
const other = { workspaceId: 2, projectId: 22 };
const conflict = { statusCode: 409, message: 'conflict' };
let d, e;

before(async () => {
  await ensureTestDb();
  await resetTables();
  d = createPackDZettleCodeStore(getPool());
  e = createPackEStore(getPool());
});
after(closePool);

test('D and E require a valid workspace and project even on lists and empty batches', async () => {
  for (const scope of [{ workspaceId: 1 }, { ...home, projectId: 0 }, { ...home, workspaceId: -1 }]) {
    await assert.rejects(d.listZettleNotes(scope), { statusCode: 400 });
    await assert.rejects(d.listCodeSets(scope), { statusCode: 400 });
    await assert.rejects(d.upsertZettleNote({ ...scope, slug: 'scope', title: 'Test' }), { statusCode: 400 });
    await assert.rejects(e.listReceipts(scope), { statusCode: 400 });
    await assert.rejects(e.applyOutboxBatch(scope), { statusCode: 400 });
  }
});

test('D note readback and upsert cannot expose or replace a sibling project note', async () => {
  const note = { slug: 'Crew Checklist', title: 'Private', bodyText: 'First draft' };
  const first = await d.upsertZettleNote({ ...home, ...note });
  const updated = await d.upsertZettleNote({ ...home, ...note, bodyText: 'Revised' });
  assert.equal(updated.id, first.id);
  assert.equal(updated.body_text, 'Revised');
  await assert.rejects(d.upsertZettleNote({ ...sibling, slug: 'crew-checklist', title: 'Replacement' }), conflict);
  assert.deepEqual(await d.listZettleNotes(sibling), []);
  assert.deepEqual(await d.listZettleNotes(home), [updated]);
  const separate = await d.upsertZettleNote({ ...other, ...note });
  assert.notEqual(separate.id, first.id);
  assert.deepEqual(await d.listZettleNotes(other), [separate]);
});

test('D code sets stay private on key reuse and same-project updates persist all fields', async () => {
  const code = { setKey: 'residential', title: 'Private', standardFamily: 'IRC', jurisdiction: 'Local' };
  const first = await d.upsertCodeSet({ ...home, ...code });
  await assert.rejects(d.upsertCodeSet({ ...sibling, ...code, title: 'Replacement' }), conflict);
  assert.deepEqual(await d.listCodeSets(sibling), []);
  assert.equal((await d.listCodeSets(home))[0].title, code.title);
  const updated = await d.upsertCodeSet({ ...home, ...code, standardFamily: 'IBC', jurisdiction: 'State' });
  assert.equal(updated.id, first.id);
  assert.equal(updated.standard_family, 'IBC');
  assert.equal(updated.jurisdiction, 'State');
  assert.notEqual((await d.upsertCodeSet({ ...other, ...code })).id, first.id);
});

test('D note links and documents reference only records in their own project', async () => {
  const link = { fromSlug: 'left', toSlug: 'right' };
  await d.upsertZettleNote({ ...home, slug: 'left', title: 'Left' });
  await d.upsertZettleNote({ ...sibling, slug: 'right', title: 'Right' });
  await assert.rejects(d.linkZettleNotes({ ...home, ...link }), conflict);
  await d.upsertZettleNote({ ...home, slug: 'end', title: 'End' });
  link.toSlug = 'end';
  const saved = await d.linkZettleNotes({ ...home, ...link });
  await assert.rejects(d.linkZettleNotes({ ...sibling, ...link, relationType: 'alternate' }), conflict);
  const dbLink = await one('SELECT id, relation_type FROM va_zettle_links WHERE workspace_id = ? AND project_id = ? AND id = ?',
    [home.workspaceId, home.projectId, saved.id]);
  assert.deepEqual(dbLink, { id: saved.id, relation_type: 'reference' });
  const doc = { setKey: 'permit', sectionRef: 'A', title: 'Details', summaryNotes: 'Private' };
  await d.upsertCodeSet({ ...home, setKey: doc.setKey, title: 'Permit', standardFamily: 'IRC', jurisdiction: 'Local' });
  await assert.rejects(d.addCodeDocument({ ...sibling, ...doc }), conflict);
  const savedDoc = await d.addCodeDocument({ ...home, ...doc });
  assert.equal(savedDoc.summary_notes, doc.summaryNotes);
  assert.equal(savedDoc.private_to_workspace, 1);
  assert.ok(savedDoc.id > 0);
});

test('E concurrent retries accept one receipt and return that exact stored receipt on all replays', async () => {
  const batch = { ...home, items: [{ clientUuid: 'race', entityType: 'job' }] };
  const results = await Promise.all(Array.from({ length: 6 }, () => e.applyOutboxBatch(batch)));
  const applied = results.flatMap(r => r.applied);
  const duplicates = results.flatMap(r => r.deduplicated);
  assert.equal(applied.length, 1);
  assert.equal(duplicates.length, 5);
  for (const row of duplicates) assert.deepEqual(row, applied[0]);
  assert.deepEqual((await e.listReceipts(home)).filter(r => r.client_uuid === 'race'), applied);
});

test('E concurrent sibling projects cannot claim or see a receipt with the same UUID', async () => {
  const items = [{ clientUuid: 'competing', entityType: 'photo' }];
  const scopes = [home, sibling];
  const results = await Promise.allSettled(scopes.map(scope => e.applyOutboxBatch({ ...scope, items })));
  const winner = results.findIndex(r => r.status === 'fulfilled');
  assert.ok(winner >= 0);
  assert.equal(results[winner].value.applied[0].project_id, scopes[winner].projectId);
  const loser = results[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert.equal(loser.reason.statusCode, 409);
  assert.equal(loser.reason.message, 'conflict');
  const rows = await e.listReceipts(scopes[1 - winner]);
  assert.equal(rows.some(r => r.client_uuid === 'competing'), false);
});

test('E stale updates report versions only within the project and UUIDs remain reusable in other workspaces', async () => {
  const item = { clientUuid: 'version', entityType: 'job', clientVersion: 4 };
  const first = await e.applyOutboxBatch({ ...home, items: [item] });
  const items = [{ ...item, operation: 'update', clientVersion: 2 }];
  await assert.rejects(e.applyOutboxBatch({ ...sibling, items }), conflict);
  const replay = await e.applyOutboxBatch({ ...home, items });
  assert.equal(replay.appliedCount, 0);
  assert.equal(replay.deduplicatedCount, 0);
  assert.equal(replay.conflictCount, 1);
  assert.deepEqual(replay.conflicts, [{ clientUuid: 'version', entityType: 'job', serverVersion: 4, clientVersion: 2 }]);
  const separate = await e.applyOutboxBatch({ ...other, items: [item] });
  assert.equal(separate.appliedCount, 1);
  assert.notEqual(separate.applied[0].id, first.applied[0].id);
});

test('E does not acknowledge or leave partial batches on invalid input or a sibling collision', async () => {
  const first = { clientUuid: 'a-rollback', entityType: 'job' };
  const taken = { clientUuid: 'z-taken', entityType: 'job' };
  await e.applyOutboxBatch({ ...sibling, items: [taken] });
  await assert.rejects(e.applyOutboxBatch({ ...home, items: [first, taken] }), conflict);
  assert.equal((await e.listReceipts(home)).some(r => r.client_uuid === first.clientUuid), false);
  for (const invalid of [null, {}, { ...first, clientVersion: -1 }, { ...first, clientUuid: 'x'.repeat(65) }]) {
    await assert.rejects(e.applyOutboxBatch({ ...home, items: [first, invalid] }), { statusCode: 400 });
  }
  assert.equal((await e.listReceipts(home)).some(r => r.client_uuid === first.clientUuid), false);
});
