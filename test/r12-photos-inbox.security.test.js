// test/r12-photos-inbox.security.test.js — round 12, track 4 (photos + inbox): src/security.js isPublicPath.
//   PR #119 residual: the public invoice PDF /d/<32 hex>.pdf opens logged out (it was sent to /login), an unknown
//   token stays a 404 (never the login page), and nothing near it (other suffixes, other lengths) became public.
//   The website chat widget (BQ-20) and campaign click redirect (BQ-19) are deferred, so their paths are NOT public.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { isPublicPath } = await import('../src/security.js');
const pay = await import('../src/crm/payments.js');
const crm = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const HEX = 'ab'.repeat(16);

test('isPublicPath: /d/<32hex>.pdf only; the deferred widget/click shapes are not public', () => {
  assert.equal(isPublicPath(`/d/${HEX}.pdf`), true);
  assert.equal(isPublicPath(`/d/${HEX}`), true, 'the page itself was already public');
  for (const p of [`/d/${HEX}.pdfx`, `/d/${HEX}.PDF`, `/d/${HEX.slice(2)}.pdf`, `/d/${HEX}/x.pdf`, `/d/${HEX}.pdf/`, '/d/../x.pdf']) assert.equal(isPublicPath(p), false, p);
  // BQ-20 shipped (GHL lane 2): exactly widget.js, messages and poll under a 32-hex token are public; nothing wider is.
  for (const p of [`/wc/${HEX}/messages`, `/wc/${HEX}/poll`, `/wc/${HEX}/widget.js`]) assert.equal(isPublicPath(p), true, p);
  for (const p of [`/wc/${HEX}/messages/1`, `/wc/${HEX}/other`, `/wc/${HEX}`, `/wc/${HEX.slice(2)}/messages`, `/wc/${HEX.toUpperCase()}/messages`, `/wc/${HEX}/messages/`]) assert.equal(isPublicPath(p), false, p);
  // r13-crm: BQ-19 shipped the click redirect /k/<32hex>/<n> (only to a URL stored on that message); nothing wider is public.
  for (const p of [`/k/${HEX}/0`, `/k/${HEX}/12`]) assert.equal(isPublicPath(p), true, p);
  for (const p of [`/k/${HEX}`, `/k/${HEX}/x`, `/k/${HEX}/1234`, `/k/${HEX.slice(2)}/0`, `/k/${HEX}/0/extra`]) assert.equal(isPublicPath(p), false, p);
});

test('BQ-20: a logged-out POST to /wc/<token>/messages reaches the widget handler (unknown token = 404), and a path outside the three is still refused', async () => {
  const r = await app.inject({ method: 'POST', url: `/wc/${HEX}/messages`, payload: { body: 'hi' }, headers: { accept: 'application/json' } });
  assert.equal(r.statusCode, 404, 'no such widget');
  const other = await app.inject({ method: 'POST', url: `/wc/${HEX}/messages/1`, payload: { body: 'hi' }, headers: { accept: 'application/json' } });
  assert.ok([401, 403].includes(other.statusCode), `refused before any handler (${other.statusCode})`);
});

test('logged out: GET /d/<token>.pdf of an issued invoice is a PDF; an unknown token is a 404, not the login page', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS pdf' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'pdf.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const c = await crm.createContactTx(scope, { name: 'Pat Example', email: 'pat@example.com' });
  const d = await pay.createDocument(scope, { kind: 'invoice', contact_id: c.id, title: 'Roof repair' });
  await pay.addLine(scope, { document_id: d.id, description: 'Patch', quantity: '1', unit_price: '250.00' });
  const anon = createBrowser(app);
  const token = (await docPath(d)).slice(3); // migration 253: the address is minted, never read back
  const draft = await anon.get(`/d/${token}.pdf`);
  assert.equal(draft.statusCode, 404, 'a draft has no public PDF');
  await pay.finalize(scope, { document_id: d.id });
  const r = await anon.get(`/d/${token}.pdf`);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.headers['content-type'], /application\/pdf/);
  assert.equal(r.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const unknown = await anon.get(`/d/${'0'.repeat(32)}.pdf`);
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.headers.location, undefined, 'never a redirect to /login');
  const near = await anon.get(`/d/${token}.pdfx`);
  assert.equal(near.statusCode, 302, 'any other suffix still needs a session');
  assert.match(near.headers.location, /^\/login/);
});
