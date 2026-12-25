// Exercise the real mysql2 pool, including deterministic writes interleaved before a read-back.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';
import { createPackGStore, resolveFacilityAccessRole, filterCardsForRole } from '../src/facility/pack-g-store.js';
import { createPackHStore } from '../src/crr2048/pack-h-store.js';
import { createPackIStore } from '../src/ops/pack-i-store.js';

const { getPool, closePool, q, one } = await import('../src/db.js');
const a = { workspaceId: 301, projectId: 310 };
const b = { workspaceId: 301, projectId: 311 };
const c = { workspaceId: 302, projectId: 310 };
const page = {
  facilitySlug: 'hall-one', buildingName: 'Hall One',
  elderKey: 'coordinator-example', volunteerKey: 'volunteer-example',
};
const storm = { propertyId: 41, stormEventKey: 'rain', summary: { label: 'first' } };
const draft = { actionType: 'title', pageUrl: '/first', diagnosisText: 'Title missing' };
let pool;
before(async () => {
  await ensureTestDb();
  await resetTables();
  pool = getPool();
});
after(closePool);

// Another writer lands a row after INSERT and before the store reads the result.
function interleave(write) {
  return {
    async query(sql, args) {
      const result = await pool.query(sql, args);
      if (/^INSERT/i.test(sql.trim())) await write();
      return result;
    },
  };
}

test('G: same-project rotation works, foreign slug conflicts preserve both keys and page name', async () => {
  for (const store of [createPackGStore(pool), createPackGStore(null)]) {
    const first = await store.createOrUpdateFacilityPage({ ...a, ...page });
    for (const scope of [b, c]) {
      await assert.rejects(store.createOrUpdateFacilityPage({
        ...scope, ...page, buildingName: 'Other hall', elderKey: 'unrelated-example',
      }), { statusCode: 409 });
      assert.equal(await store.getFacilityBySlug(page.facilitySlug, scope), null);
    }
    const before = await store.getFacilityBySlug(page.facilitySlug, a);
    assert.equal(before.building_name, page.buildingName);
    assert.equal(resolveFacilityAccessRole(before, page.elderKey), 'elder');
    assert.equal(resolveFacilityAccessRole(before, page.volunteerKey), 'volunteer');
    const updated = await store.createOrUpdateFacilityPage({ ...a, ...page, elderKey: 'changed-example' });
    assert.equal(updated.id, first.id);
    assert.ok(!('elder_key_hash' in updated) && !('volunteer_key_hash' in updated));
    const saved = await store.getFacilityBySlug(page.facilitySlug, a);
    assert.equal(resolveFacilityAccessRole(saved, page.elderKey), null);
    assert.equal(resolveFacilityAccessRole(saved, 'changed-example'), 'elder');
  }
});

test('G: reject identical keys and disclose only the named volunteer’s task fields', async () => {
  const store = createPackGStore(pool);
  await assert.rejects(store.createOrUpdateFacilityPage({
    ...a, ...page, facilitySlug: 'bad-page', volunteerKey: page.elderKey,
  }), { statusCode: 400 });
  const cards = [{ title: 'Inspect drain', assignee: 'Lee', price_cents: 100, history: ['old'], extra: { margin: 1 } }];
  assert.deepEqual(filterCardsForRole(cards, 'volunteer'), []);
  const [card] = filterCardsForRole(cards, 'volunteer', 'lee');
  assert.equal(card.title, 'Inspect drain');
  assert.equal(card.canSeeCosts, false);
  for (const key of ['price_cents', 'history', 'extra']) assert.ok(!(key in card));
});

test('G: rollups count a project issue once even with multiple buildings, and return no foreign rows', async () => {
  const store = createPackGStore(pool);
  const scope = { ...a, projectId: 400 };
  for (const slug of ['north', 'west']) await store.createOrUpdateFacilityPage({ ...scope, ...page, facilitySlug: slug });
  await store.createOrUpdateFacilityPage({ ...b, ...page, facilitySlug: 'south' });
  const report = { reporterName: 'Example', notesText: 'Inspect door', photos: [] };
  await store.reportIssue({ ...b, ...report });
  const saved = await store.reportIssue({ ...scope, ...report });
  assert.ok(saved.id);
  assert.equal((await one('SELECT notes_text FROM va_facility_issue_reports WHERE workspace_id=? AND project_id=? AND id=?',
    [scope.workspaceId, scope.projectId, saved.id])).notes_text, report.notesText);
  const rollup = await store.getPortfolioRollup(scope);
  assert.equal(rollup.openNeedsBidCount, 1);
  assert.equal(rollup.buildingCount, 2);
  assert.deepEqual(rollup.buildings.map(x => x.facility_slug).sort(), ['north', 'west']);
});

test('H: a second receipt for the same storm cannot replace the first response', async () => {
  const store = createPackHStore(interleave(() => createPackHStore(pool).createStormReceipt({
    ...a, ...storm, summary: { label: 'second' },
  })));
  const receipt = await store.createStormReceipt({ ...a, ...storm });
  assert.deepEqual(JSON.parse(receipt.summary_json), storm.summary);
  assert.equal(receipt.project_id, a.projectId);
});

test('I: enqueue returns the inserted draft when another project queues work immediately', async () => {
  const store = createPackIStore(interleave(() => createPackIStore(pool).enqueueSeoAction({ ...b, ...draft, pageUrl: '/second' })));
  const item = await store.enqueueSeoAction({ ...a, ...draft });
  assert.equal(item.project_id, a.projectId);
  assert.equal(item.page_url, draft.pageUrl);
  assert.equal(item.status, 'draft');
  assert.equal(item.auto_publish, 0);
});

test('I: only the owning project may approve a draft, and approval is idempotent and never publishes', async () => {
  for (const store of [createPackIStore(pool), createPackIStore(null)]) {
    const { id: actionId } = await store.enqueueSeoAction({ ...a, ...draft });
    for (const scope of [b, c]) assert.equal(await store.approveSeoActionDraft({ ...scope, actionId }), null);
    for (let i = 0; i < 2; i++) {
      const saved = await store.approveSeoActionDraft({ ...a, actionId });
      assert.equal(saved.status, 'approved_draft');
      assert.equal(saved.auto_publish, 0);
    }
  }
});

test('I: archived items cannot be restored by a stale approval', async () => {
  const store = createPackIStore(pool);
  const { id: actionId } = await store.enqueueSeoAction({ ...a, ...draft });
  const args = [a.workspaceId, a.projectId, actionId];
  await q("UPDATE va_seo_action_queue SET status='archived' WHERE workspace_id=? AND project_id=? AND id=?", args);
  await assert.rejects(store.approveSeoActionDraft({ ...a, actionId }), { statusCode: 409 });
  assert.equal((await one('SELECT status FROM va_seo_action_queue WHERE workspace_id=? AND project_id=? AND id=?', args)).status, 'archived');
});

test('G/H/I: mounted methods require positive project scope before a query', async () => {
  const missing = { workspaceId: a.workspaceId };
  const g = createPackGStore(pool), h = createPackHStore(pool), i = createPackIStore(pool);
  for (const op of [
    () => g.getFacilityBySlug(page.facilitySlug, missing),
    () => g.createOrUpdateFacilityPage({ ...missing, ...page }),
    () => g.getPortfolioRollup(missing),
    () => g.reportIssue({ ...missing, reporterName: 'Test', notesText: 'Test' }),
    () => h.createStormReceipt({ ...missing, ...storm }),
    () => i.enqueueSeoAction({ ...missing, ...draft }),
    () => i.approveSeoActionDraft({ ...missing, actionId: 1 }),
  ]) await assert.rejects(op(), { statusCode: 400 });
});
