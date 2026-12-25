// test/security.hash-share-tokens.test.js - migration 253: every older public link stores only the SHA-256 of its token.
// For each link type: a row shaped like the OLD schema (raw token, no hash) is put in, migration 253's statements are replayed
// (they are written to be replay-safe: the runner skips an existing column or key, the data statements are guarded), and the
// OLD address must still resolve; the raw column must be emptied (except showcases, public by design); and a link made now
// must store no raw token. MUST-FAIL fixtures: an unknown token, a revoked link and a wrong-kind token answer nothing.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { hashToken, tokenHint } = await import('../src/util/token-hash.js');
const field = await import('../src/field/store.js');
const share = await import('../src/field/share.js');
const reports = await import('../src/field/photo-reports.js');
const portal = await import('../src/field/portal.js');
const pmPortal = await import('../src/pm/portal.js');
const links = await import('../src/crm/public-links.js');
const pay = await import('../src/crm/payments.js');
const engine = await import('../src/engines/share-links.js');
const myReports = await import('../src/tools/reports.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const MIG = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/253_hash_share_tokens.sql'), 'utf8');
const statements = (sql) => sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
// What the migration runner does: a column or key that already exists is skipped.
async function replay253() {
  for (const s of statements(MIG)) {
    try { await q(s); } catch (e) { if (!['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME'].includes(e.code)) throw e; }
  }
}
const hex = () => crypto.randomBytes(16).toString('hex');
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Acme ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { scope: { workspaceId, projectId: p.insertId, userId }, w: workspaceId, p: p.insertId };
}

test('253: no charset clause, every table converted, hash computed with SHA2', () => {
  assert.doesNotMatch(MIG.replace(/^\s*--.*$/gm, ''), /CHARACTER\s+SET|COLLATE|CHARSET/i);
  for (const t of ['field_share_links', 'field_photo_reports', 'field_portal_links', 'pm_portal_links', 'concierge_moves', 'reports', 'report_snapshots', 'engine_share_links', 'public_link_tokens']) assert.match(MIG, new RegExp(t), t);
  assert.match(MIG, /SHA2\(/);
  assert.match(MIG, /--\s*resumable/);
});

test('the shared hash helper is the one value everything stores', async () => {
  assert.equal(hashToken('abc'), crypto.createHash('sha256').update('abc').digest('hex'));
  const [r] = await q("SELECT SHA2('abc', 256) AS h");
  assert.equal(r.h, hashToken('abc'), 'SQL SHA2 (the backfill) equals the Node hash (the lookup)');
  assert.equal(tokenHint('0123456789abcdef'), 'abcdef');
  const audit = await import('../src/engines/audit-share.js');
  const tours = await import('../src/pm/tours.js');
  const bids = await import('../src/field/sub-bids-core.js');
  const accounts = await import('../src/accounts.js');
  for (const fn of [audit.hashToken, tours.hashToken, bids.hashBidToken, accounts.tokenHash]) assert.equal(fn('x'), hashToken('x'));
});

test('photo galleries: an old gallery and an old showcase still open; the gallery keeps no raw token; a new one stores none', async () => {
  const t = await tenant();
  const old = hex(); const oldShow = hex();
  await q("INSERT INTO field_share_links (workspace_id, project_id, kind, token, title, photo_ids) VALUES (?,?,'gallery',?,'Old gallery','[1]')", [t.w, t.p, old]);
  await q("INSERT INTO field_share_links (workspace_id, project_id, kind, token, title, photo_ids) VALUES (?,?,'showcase',?,'Old showcase','[1]')", [t.w, t.p, oldShow]);
  assert.equal(await share.readShareLink(old), null, 'before the migration backfill the hash is missing (this is the state 253 repairs)');
  await replay253();
  const g = await share.readShareLink(old);
  assert.ok(g && g.kind === 'gallery' && g.token === old);
  assert.equal((await share.readShareLink(oldShow)).kind, 'showcase');
  const rows = await q('SELECT kind, token, token_hash, token_hint FROM field_share_links ORDER BY id');
  assert.equal(rows[0].token, null, 'a gallery keeps no raw token');
  assert.equal(rows[0].token_hash, hashToken(old));
  assert.equal(rows[0].token_hint, old.slice(-6));
  assert.equal(rows[1].token, oldShow, 'a showcase is public by design and keeps its token');
  assert.equal(await share.readShareLink(hex()), null, 'unknown token');
  // new links
  const job = await field.createJobTx(t.scope, { customer_name: 'A', address: '1 Main St' });
  const made = await share.createShareLink(t.scope, { kind: 'timeline', job_id: job.id });
  assert.match(made.token, /^[a-f0-9]{32}$/, 'the token comes back once');
  const row = await one('SELECT token, token_hash FROM field_share_links WHERE id=?', [made.id]);
  assert.equal(row.token, null);
  assert.equal(row.token_hash, hashToken(made.token));
  assert.ok((await share.readShareLink(made.token)).id === made.id);
  const listed = (await share.listShareLinks(t.scope, {})).find((l) => l.id === made.id);
  assert.equal(listed.token, null, 'the list holds no working address');
  assert.equal(listed.token_hash, undefined);
  await share.revokeShareLink(t.scope, { id: made.id });
  assert.equal(await share.readShareLink(made.token), null, 'revoked answers nothing');
  // over HTTP
  assert.equal((await app.inject({ method: 'GET', url: `/g/${old}`, headers: { accept: 'application/json' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/g/${hex()}`, headers: { accept: 'application/json' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/s/${old}`, headers: { accept: 'application/json' } })).statusCode, 404, 'a gallery token on the showcase prefix is wrong-kind');
});

test('photo reports: an old final report opens; finalize stores only the hash; a second finalize keeps the link', async () => {
  const t = await tenant();
  const old = hex();
  await q("INSERT INTO field_photo_reports (workspace_id, project_id, kind, title, photo_ids, status, public_token) VALUES (?,?,'photo_report','Old report','[]','final',?)", [t.w, t.p, old]);
  await replay253();
  const r = await reports.readReportPublic(old);
  assert.ok(r && r.title === 'Old report' && r.public_token === old);
  assert.equal((await one('SELECT public_token FROM field_photo_reports WHERE title=?', ['Old report'])).public_token, null);
  const draft = await reports.createReport(t.scope, { kind: 'photo_report', title: 'New', photo_ids: [] });
  assert.equal(draft.public_token, null);
  const fin = await reports.finalizeReport(t.scope, { id: draft.id });
  assert.match(fin.public_token, /^[a-f0-9]{32}$/);
  const row = await one('SELECT public_token, public_token_hash FROM field_photo_reports WHERE id=?', [draft.id]);
  assert.equal(row.public_token, null);
  assert.equal(row.public_token_hash, hashToken(fin.public_token));
  assert.equal((await reports.finalizeReport(t.scope, { id: draft.id })).public_token, null, 'a second finalize keeps the link and returns no token');
  assert.ok(await reports.readReportPublic(fin.public_token));
  const renewed = await reports.newReportLink(t.scope, { id: draft.id });
  assert.equal(await reports.readReportPublic(fin.public_token), null, 'the replaced address stops working');
  assert.ok(await reports.readReportPublic(renewed.public_token));
  assert.equal((await reports.listReports(t.scope, {})).every((x) => x.public_token === undefined), true, 'the list never carries a token');
});

test('customer portal: an old portal link opens; a new one stores only the hash', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'A', address: '1 Main St' });
  const old = hex();
  await q('INSERT INTO field_portal_links (workspace_id, project_id, job_id, token) VALUES (?,?,?,?)', [t.w, t.p, job.id, old]);
  await replay253();
  const l = await portal.readPortalLink(old);
  assert.ok(l && Number(l.job_id) === Number(job.id) && l.token === old);
  assert.equal((await one('SELECT token FROM field_portal_links LIMIT 1')).token, null);
  const made = await portal.createPortalLink(t.scope, { job_id: job.id });
  const row = await one('SELECT token, token_hash FROM field_portal_links WHERE revoked_at IS NULL');
  assert.equal(row.token, null);
  assert.equal(row.token_hash, hashToken(made.token));
  assert.equal(await portal.readPortalLink(old), null, 'the new link turned the old one off');
  assert.equal((await portal.portalForJob(t.scope, job.id)).path, null);
});

test('owner, tenant and seller portal links: old tokens are hashed, the raw column is emptied, owner link resolves', async () => {
  const t = await tenant();
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,'Olive Owner')", [t.w, t.p]);
  const o = hex(); const te = hex(); const se = hex();
  // The state 253 repairs: before it, pm_portal_links had no hash column. Migration 255 made the hash NOT NULL, so loosen it for this replay.
  await q('ALTER TABLE pm_portal_links MODIFY COLUMN token_hash CHAR(64) NULL');
  await q("INSERT INTO pm_portal_links (workspace_id, project_id, kind, contact_id, token) VALUES (?,?,'owner',?,?)", [t.w, t.p, c.insertId, o]);
  await q("INSERT INTO pm_portal_links (workspace_id, project_id, kind, lease_id, token) VALUES (?,?,'tenant',77,?)", [t.w, t.p, te]);
  await q("INSERT INTO pm_portal_links (workspace_id, project_id, kind, property_id, token) VALUES (?,?,'seller',55,?)", [t.w, t.p, se]);
  await replay253();
  const rows = await q('SELECT kind, token, token_hash FROM pm_portal_links ORDER BY id');
  assert.deepEqual(rows.map((r) => r.token), [null, null, null]);
  assert.deepEqual(rows.map((r) => r.token_hash), [hashToken(o), hashToken(te), hashToken(se)]);
  const link = await pmPortal.readOwnerLink(o);
  assert.ok(link && link.owner_name === 'Olive Owner' && link.token === o);
  assert.equal(await pmPortal.readOwnerLink(te), null, 'a tenant token is not an owner link');
  assert.equal(await pmPortal.readOwnerLink(hex()), null);
  await q('ALTER TABLE pm_portal_links MODIFY COLUMN token_hash CHAR(64) NOT NULL'); // back to the 255 shape
});

test('live report links: the old /reports/share/<token> still renders; the raw token is gone; new links store only the hash', async () => {
  const t = await tenant();
  const old = crypto.randomBytes(36).toString('base64url').slice(0, 48);
  const r = await q("INSERT INTO reports (workspace_id, project_id, name, widgets, share_token) VALUES (?,?,'Old report','[]',?)", [t.w, t.p, old]);
  await q("INSERT INTO report_snapshots (report_id, share_token, widgets) VALUES (?,?,'{}')", [r.insertId, old]);
  await replay253();
  const rep = await myReports.reportByShareToken(old);
  assert.ok(rep && rep.name === 'Old report' && rep.share_token === old);
  const row = await one('SELECT share_token, share_token_hash FROM reports WHERE id=?', [r.insertId]);
  assert.equal(row.share_token, null);
  assert.equal(row.share_token_hash, hashToken(old));
  const snap = await myReports.latestSnapshot(await one('SELECT * FROM reports WHERE id=?', [r.insertId]));
  assert.ok(snap, 'the owner-only snapshot follows the hash');
  assert.equal((await app.inject({ method: 'GET', url: `/reports/share/${old}` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/reports/share/${crypto.randomBytes(36).toString('base64url').slice(0, 48)}` })).statusCode, 404);
  const token = await myReports.makeShareLink(t.w, r.insertId);
  assert.equal(await myReports.reportByShareToken(old), null, 'a new link replaces the old one');
  assert.ok(await myReports.reportByShareToken(token));
});

test('strategy-list and map-rank links: old tokens resolve; new ones store only the hash; Share twice keeps the live link', async () => {
  const t = await tenant();
  const old = crypto.randomBytes(36).toString('base64url').slice(0, 48);
  await q("INSERT INTO engine_share_links (workspace_id, kind, ref_id, token) VALUES (?, 'maprank', ?, ?)", [t.w, t.p, old]);
  await replay253();
  const s = await engine.resolveShare('maprank', old);
  assert.ok(s && Number(s.ref_id) === t.p);
  assert.equal(await engine.resolveShare('list', old), null, 'wrong kind');
  assert.equal((await one('SELECT token FROM engine_share_links LIMIT 1')).token, null);
  const again = await engine.createShare(t.w, 'maprank', t.p);
  assert.equal(again.token, null, 'a live link is reused, and its address is not known');
  const fresh = await engine.renewShare(t.w, 'maprank', t.p);
  assert.ok(fresh.token);
  assert.equal(await engine.resolveShare('maprank', old), null);
  assert.ok(await engine.resolveShare('maprank', fresh.token));
  assert.equal(await engine.isLiveShare(t.w, 'maprank', t.p, fresh.token), true);
  assert.equal(await engine.isLiveShare(t.w, 'maprank', t.p + 1, fresh.token), false);
});

test('customer documents: an old /d link, an old change-order link and an old proposal link still resolve; several links per document', async () => {
  const t = await tenant();
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,'Carl Customer')", [t.w, t.p]);
  const oldDoc = hex(); const oldCo = hex();
  const d = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, paid_cents, public_token) VALUES (?,?,'invoice','INV-1','issued',?,10000,0,?)", [t.w, t.p, c.insertId, oldDoc]);
  const co = await q("INSERT INTO field_change_orders (workspace_id, project_id, proposal_id, number, description, `lines`, delta_cents, status, public_token) VALUES (?,?,999,1,'x','[]',100,'sent',?)", [t.w, t.p, oldCo]);
  assert.equal(await pay.publicDocument(oldDoc), null, 'before the backfill there is no hash');
  await replay253();
  const doc = await pay.publicDocument(oldDoc);
  assert.ok(doc && doc.number === 'INV-1' && doc.public_token === oldDoc);
  assert.equal((await one('SELECT public_token FROM crm_documents WHERE id=?', [d.insertId])).public_token, null);
  assert.equal((await one('SELECT public_token FROM field_change_orders WHERE id=?', [co.insertId])).public_token, null);
  const tokRows = await q('SELECT kind, ref_id, source, token_hash FROM public_link_tokens ORDER BY id');
  assert.deepEqual(tokRows.map((r) => [r.kind, Number(r.ref_id), r.source, r.token_hash]), [['document', Number(d.insertId), 'legacy', hashToken(oldDoc)], ['change_order', Number(co.insertId), 'legacy', hashToken(oldCo)]]);
  assert.equal(await pay.publicDocument(hex()), null);
  // a staff link is an extra one: the one already in the customer's inbox keeps working
  const sc = { ...t.scope };
  const fresh = await pay.documentLink(sc, { document_id: d.insertId });
  const freshToken = fresh.public_path.replace('/d/', '');
  assert.ok(await pay.publicDocument(freshToken));
  assert.ok(await pay.publicDocument(oldDoc), 'the earlier link still works');
  assert.equal((await app.inject({ method: 'GET', url: `/d/${oldDoc}`, headers: { accept: 'application/json' } })).statusCode, 200);
  // a draft has no customer link; a revoked document link answers nothing
  await q("UPDATE crm_documents SET status='draft' WHERE id=?", [d.insertId]);
  await assert.rejects(() => pay.documentLink(sc, { document_id: d.insertId }), /draft/i);
  assert.equal(await pay.publicDocument(oldDoc), null, 'drafts are never public');
  await q("UPDATE crm_documents SET status='issued' WHERE id=?", [d.insertId]);
  assert.equal(await links.revokeLinks(sc, 'document', d.insertId), 2);
  assert.equal(await pay.publicDocument(oldDoc), null);
  assert.equal(await pay.publicDocument(freshToken), null);
  // scoping: another workspace cannot mint or revoke
  const other = await tenant('other@example.com');
  await assert.rejects(() => pay.documentLink(other.scope, { document_id: d.insertId }));
  assert.equal(await links.revokeLinks(other.scope, 'document', d.insertId), 0);
});

test('a new document, proposal and change order start with no raw token', async () => {
  const t = await tenant();
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,'Carl Customer')", [t.w, t.p]);
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.insertId });
  const row = await one('SELECT public_token FROM crm_documents WHERE id=?', [d.id]);
  assert.equal(row.public_token, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM public_link_tokens')).n), 0, 'no link exists until one is made');
});
