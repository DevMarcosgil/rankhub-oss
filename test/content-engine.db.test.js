// G-06 DB tests (migration 949): generate -> queue -> edit (guard re-runs) -> approve
// files an UNPUBLISHED site page -> reject files nothing; tenant isolation; the approved
// page is verifiably not live (published_content NULL, site unpublished).
// Run one file at a time with the test DB (AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const CE = await import('../src/tools/content-engine.js');
const S = await import('../src/sites/store.js');
const { pricingHits } = await import('../src/seo/content-engine.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); await resetTables(); });
after(async () => { await app?.close(); await closePool(); });

async function tenant(email) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, "internal")', [`WS ${email}`, email.split('@')[0]]);
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Brand", ?, 2840)', [ws.insertId, `${email.split('@')[0]}.example`]);
  return { workspaceId: Number(ws.insertId), projectId: Number(pr.insertId) };
}

const SOP_BODY = [
  '# Roof replacement', '',
  '## How long does a roof replacement take?',
  'Most homes are finished in two to three days once the crew starts work.',
  'Weather can add a day, and we tell you the moment the forecast changes the plan.',
  '',
  '## Pricing notes',
  'TPO runs $5 to $7 per square foot and our margin is 40 percent on materials.',
  'Shingles cost $450 per square from the supplier on the internal pricing sheet.',
  '',
  '## What happens after you call',
  'We come out, measure the roof, and walk the attic for hidden water damage.',
  'Then you get the options in writing and decide with no pressure at all.',
].join('\n');

async function seed(t) {
  await q("INSERT INTO brain_documents (workspace_id, project_id, collection, title, body_md, status) VALUES (?, ?, 'procedures', 'Roof replacement', ?, 'current')", [t.workspaceId, t.projectId, SOP_BODY]);
  await q('INSERT INTO keywords (project_id, keyword, volume) VALUES (?, "roof repair near me", 900), (?, "how much does a metal roof cost", 300), (?, "signs you need a new roof", 150)', [t.projectId, t.projectId, t.projectId]);
}

test('generate: drafts land in the queue scrubbed, local keywords skipped, second run adds none', async () => {
  const t = await tenant('gen@example.com');
  await seed(t);
  const out = await CE.generateDrafts(t.workspaceId, t.projectId, 1, { businessName: 'Brand' });
  assert.ok(out.created >= 3, `expected >=3 drafts, got ${out.created}`);
  const queue = await CE.listQueue(t.workspaceId, t.projectId);
  assert.equal(queue.length, out.created);
  assert.ok(queue.every((p) => p.status === 'draft'));
  assert.ok(queue.some((p) => p.kind === 'faq') && queue.some((p) => p.kind === 'cost') && queue.some((p) => p.kind === 'next_steps'));
  assert.ok(!queue.some((p) => /near me/.test(p.target_query)));
  for (const p of queue) {
    assert.ok(!/\$\s?\d/.test(p.body_md), `figure leaked into draft #${p.id}`);
    assert.ok(!/per square|40 percent/.test(p.body_md));
    for (const s of p.body_md.split(/(?<=[.!?])\s+/)) assert.deepEqual(pricingHits(s), []);
  }
  const scrubbed = queue.reduce((s, p) => s + Number(p.guard_report?.removedCount || 0), 0);
  assert.ok(scrubbed >= 1, 'the SOP pricing sentences were removed somewhere in the pipeline');
  const again = await CE.generateDrafts(t.workspaceId, t.projectId, 1, {});
  assert.equal(again.created, 0);
});

test('edit: the pricing guard re-runs on owner edits', async () => {
  const t = await tenant('edit@example.com');
  await seed(t);
  await CE.generateDrafts(t.workspaceId, t.projectId, 1, {});
  const [draft] = await CE.listQueue(t.workspaceId, t.projectId);
  const saved = await CE.editDraft(t.workspaceId, t.projectId, draft.id, { title: draft.title, body_md: '# Edited\n\nOur price is $99 per square foot, take it or leave it.\n\nWe show up on time and clean up every day.' });
  assert.ok(!/\$/.test(saved.body_md));
  assert.match(saved.body_md, /clean up every day/);
  assert.ok(saved.guard_report.editScrub.removedCount >= 1);
});

test('approve: files an UNPUBLISHED site page; reject: files nothing; both need a draft', async () => {
  const t = await tenant('review@example.com');
  await seed(t);
  await CE.generateDrafts(t.workspaceId, t.projectId, 1, {});
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: 1, admin: true };
  const site = await S.createSite(scope, { kind: 'website', name: 'Main site' });
  const queue = await CE.listQueue(t.workspaceId, t.projectId);
  const target = queue[0];
  const done = await CE.reviewDraft(t.workspaceId, { id: t.projectId }, { id: 1 }, target.id, { decision: 'approve', site_id: site.id });
  assert.equal(done.status, 'approved');
  const page = await one('SELECT * FROM site_pages WHERE id = ?', [done.site_page_id]);
  assert.ok(page, 'a site page was filed');
  assert.equal(page.published_content, null, 'THE point: the filed page is unpublished');
  assert.match(String(page.content), /heading|text/);
  const siteRow = await one('SELECT status FROM site_sites WHERE id = ?', [site.id]);
  assert.notEqual(siteRow.status, 'published');
  // second review of the same row is refused
  await assert.rejects(() => CE.reviewDraft(t.workspaceId, { id: t.projectId }, { id: 1 }, target.id, { decision: 'approve', site_id: site.id }), /already approved/);

  const other = queue[1];
  const before = await one('SELECT COUNT(*) AS n FROM site_pages WHERE workspace_id = ?', [t.workspaceId]);
  const rej = await CE.reviewDraft(t.workspaceId, { id: t.projectId }, { id: 1 }, other.id, { decision: 'reject', note: 'not our voice' });
  assert.equal(rej.status, 'rejected');
  const afterN = await one('SELECT COUNT(*) AS n FROM site_pages WHERE workspace_id = ?', [t.workspaceId]);
  assert.equal(Number(afterN.n), Number(before.n), 'reject files no page');
});

test('isolation: another workspace sees an empty queue and cannot review foreign drafts', async () => {
  const a = await tenant('isoa@example.com'); await seed(a);
  await CE.generateDrafts(a.workspaceId, a.projectId, 1, {});
  const b = await tenant('isob@example.com');
  assert.deepEqual(await CE.listQueue(b.workspaceId, b.projectId), []);
  const [draft] = await CE.listQueue(a.workspaceId, a.projectId);
  const foreign = await CE.getQueued(b.workspaceId, b.projectId, draft.id);
  assert.equal(foreign, null);
});
