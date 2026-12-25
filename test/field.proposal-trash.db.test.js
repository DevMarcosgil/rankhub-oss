// test/field.proposal-trash.db.test.js — Proposal Trash (Dec 20, 2026, Marcos's order): Move to trash on the
// proposals list + detail, a per-project Trash view with restore and delete-now, rolling 30-day auto-delete,
// and the sent/accepted guard (trashing a sent or signed proposal needs a confirm that voids it first; the
// customer link then resolves to the voided state, never a silent 404). A restored voided proposal stays
// voided — restore never resurrects it back to sent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-trash-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const lists = await import('../src/field/proposal-lists.js');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b, act, must, read };
}
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}
const rowOf = (id) => one('SELECT status, deleted_at, status_before_trash FROM field_proposals WHERE id=?', [id]);

test('trash a draft: it leaves the list, the counts and listProposals; the trash view shows it with its own auto-delete date', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const keep = await draft(a, f); const gone = await draft(a, f);
  await lists.trashProposal(a.scope, { id: gone.id });
  const page = await lists.listPage(a.scope, {});
  assert.deepEqual(page.cards.map(c => c.id), [keep.id]);
  assert.equal(page.counts.all, 1);
  assert.deepEqual((await proposals.listProposals(a.scope, {})).map(p => p.id), [keep.id]);
  const trash = await lists.listProposalTrash(a.scope);
  assert.equal(trash.length, 1);
  assert.equal(trash[0].id, gone.id);
  assert.ok(trash[0].deleted_at, 'the trash date is on the row');
  const delta = new Date(trash[0].auto_delete_at).getTime() - new Date(trash[0].deleted_at).getTime();
  assert.ok(Math.abs(delta - 30 * 86400000) < 5000, 'auto-delete is the trash date + 30 days');
  // A trashed proposal refuses edits until restored (the job-trash rule).
  await assert.rejects(lists.setOutcome(a.scope, { id: gone.id, outcome: 'won' }), /trash/i);
});

test('restore round-trip: a trashed draft comes back a draft, in the list, out of the trash view', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  await lists.trashProposal(a.scope, { id: d.id });
  const out = await lists.restoreProposal(a.scope, { id: d.id });
  assert.equal(out.status, 'draft');
  const row = await rowOf(d.id);
  assert.equal(row.status, 'draft'); assert.equal(row.deleted_at, null); assert.equal(row.status_before_trash, null);
  assert.deepEqual((await lists.listPage(a.scope, {})).cards.map(c => c.id), [d.id]);
  assert.equal((await lists.listProposalTrash(a.scope)).length, 0);
  await assert.rejects(lists.restoreProposal(a.scope, { id: d.id }), /not in the trash/i);
});

test('sent proposal: trash without the void confirm is refused; with it, the proposal voids and the customer link shows voided', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  const sent = await proposals.sendProposal(a.scope, { id: d.id, revision: 1 });
  const token = sent.public_path.slice(3);
  await assert.rejects(lists.trashProposal(a.scope, { id: d.id }), /void/i, 'no confirm, no trash');
  assert.equal((await rowOf(d.id)).deleted_at, null);
  const out = await lists.trashProposal(a.scope, { id: d.id, confirm_void: '1' });
  assert.equal(out.voided, true);
  const row = await rowOf(d.id);
  assert.equal(row.status, 'voided'); assert.equal(row.status_before_trash, 'sent'); assert.ok(row.deleted_at);
  // The customer link resolves to the voided state — never a silent 404, and it cannot be signed.
  const pub = await proposals.publicProposal(token);
  assert.ok(pub, 'the link still resolves');
  assert.equal(pub.status, 'voided');
  assert.equal(pub.can_sign, false);
  await assert.rejects(proposals.signProposal(token, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 }), /void/i);
});

test('a signed (accepted) proposal also needs the void confirm, and voiding drops it out of the signed rollup', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  const sent = await proposals.sendProposal(a.scope, { id: d.id, revision: 1 });
  await proposals.signProposal(sent.public_path.slice(3), { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal((await rowOf(d.id)).status, 'signed');
  await assert.rejects(lists.trashProposal(a.scope, { id: d.id }), /void/i);
  await lists.trashProposal(a.scope, { id: d.id, confirm_void: true });
  const page = await lists.listPage(a.scope, {});
  assert.equal(page.counts.all, 0);
  const jobPage = await proposals.listProposals(a.scope, { job_id: f.job.id });
  assert.equal(jobPage.length, 0);
});

test('restore of a voided proposal keeps it voided — never back to sent', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  await proposals.sendProposal(a.scope, { id: d.id, revision: 1 });
  await lists.trashProposal(a.scope, { id: d.id, confirm_void: '1' });
  const out = await lists.restoreProposal(a.scope, { id: d.id });
  assert.equal(out.status, 'voided');
  const row = await rowOf(d.id);
  assert.equal(row.status, 'voided'); assert.equal(row.deleted_at, null);
  const page = await lists.listPage(a.scope, {});
  assert.deepEqual(page.cards.map(c => c.id), [d.id], 'a restored voided proposal is back on the list');
  assert.equal(page.cards[0].group, 'lost', 'and reads as a dead proposal, not an open one');
});

test('delete now: permanent, owner-only, and only from the trash', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  await assert.rejects(lists.purgeProposal(a.scope, { id: d.id }), /trash first/i, 'not trashed yet');
  await lists.trashProposal(a.scope, { id: d.id });
  await assert.rejects(lists.purgeProposal({ ...a.scope, role: 'member' }, { id: d.id }), /owner/i, 'a member cannot delete permanently');
  const out = await lists.purgeProposal(a.scope, { id: d.id });
  assert.equal(out.deleted, true);
  assert.equal(await one('SELECT COUNT(*) AS n FROM field_proposals WHERE id=?', [d.id]).then(r => Number(r.n)), 0);
  assert.equal(await one('SELECT COUNT(*) AS n FROM crm_documents WHERE id=?', [d.document_id]).then(r => Number(r.n)), 0, 'its document goes with it');
  await assert.rejects(proposals.readProposal(a.scope, d.id), /not found/i);
});

test('auto-delete: only proposals past their own 30 days are purged', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const old = await draft(a, f); const fresh = await draft(a, f);
  await lists.trashProposal(a.scope, { id: old.id });
  await lists.trashProposal(a.scope, { id: fresh.id });
  await q('UPDATE field_proposals SET deleted_at=DATE_SUB(NOW(3), INTERVAL 31 DAY) WHERE id=?', [old.id]);
  const out = await lists.purgeExpiredProposalTrash({});
  assert.equal(out.purged, 1); assert.equal(out.due, 1);
  assert.equal(await one('SELECT COUNT(*) AS n FROM field_proposals WHERE id=?', [old.id]).then(r => Number(r.n)), 0, 'the 31-day proposal is gone');
  assert.equal(await one('SELECT COUNT(*) AS n FROM field_proposals WHERE id=?', [fresh.id]).then(r => Number(r.n)), 1, 'the fresh one stays');
  assert.deepEqual((await lists.listProposalTrash(a.scope)).map(r => r.id), [fresh.id]);
});

test('the tool actions work over HTTP: trash from the list, restore + delete-now from the trash page', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  const trashed = await a.act('proposals', { action: 'trash-proposal', id: d.id });
  assert.equal(trashed.statusCode, 200, trashed.body);
  let page = await a.read('proposal-trash');
  assert.equal(page.extra.proposals.length, 1);
  assert.equal(page.extra.proposals[0].id, d.id);
  const restored = await a.act('proposal-trash', { action: 'restore-proposal', id: d.id });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal((await a.read('proposal-trash')).extra.proposals.length, 0);
  await a.must('proposals', { action: 'trash-proposal', id: d.id });
  const purged = await a.act('proposal-trash', { action: 'purge-proposal', id: d.id });
  assert.equal(purged.statusCode, 200, purged.body);
  assert.equal(await one('SELECT COUNT(*) AS n FROM field_proposals WHERE id=?', [d.id]).then(r => Number(r.n)), 0);
});
