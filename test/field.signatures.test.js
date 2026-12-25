// test/field.signatures.test.js — field_signatures (migration 093) and src/field/signatures.js, the one signer every
// field document shares. Same harness as test/field.checklists.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}

test('migration 093 creates field_signatures with blob, hash and both target columns', async () => {
  const cols = await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_signatures'");
  const by = Object.fromEntries(cols.map(r => [r.c, r]));
  assert.ok(by.id && by.workspace_id && by.project_id && by.kind && by.signer_name && by.signed_at, 'core columns');
  assert.equal(by.document_id.n, 'YES'); assert.equal(by.file_id.n, 'YES');
  assert.match(by.png.ty, /mediumblob/i);
  assert.match(by.sha256.ty, /char\(64\)/i);
  assert.equal(by.png.n, 'NO'); assert.equal(by.sha256.n, 'NO');
});

const sig = await import('../src/field/signatures.js');
const store = await import('../src/field/store.js');

// A real 1×1 transparent PNG (67 bytes) as a data URL.
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const HASH = 'a'.repeat(64);
const signer = { name: 'Pat Example', email: 'pat@example.com', ip: '203.0.113.9', user_agent: 'node-test' };

test('parseSignaturePng accepts a PNG data URL and rejects a JPEG or an oversized image (fixtures that must fail)', () => {
  const buf = sig.parseSignaturePng(PNG_1PX);
  assert.ok(Buffer.isBuffer(buf)); assert.deepEqual(buf.subarray(0, 8), sig.PNG_MAGIC);
  const jpeg = 'data:image/png;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0]).toString('base64');
  assert.throws(() => sig.parseSignaturePng(jpeg), /PNG/);
  const big = 'data:image/png;base64,' + Buffer.concat([sig.PNG_MAGIC, Buffer.alloc(sig.MAX_PNG_BYTES)]).toString('base64');
  assert.throws(() => sig.parseSignaturePng(big), /too large/i);
  assert.throws(() => sig.parseSignaturePng('not a data url'), /PNG/);
});

test('signDocument stores a signature for a document and listSignatures returns it without the blob', async () => {
  const t = await tenant('sign1@example.com');
  const png = sig.parseSignaturePng(PNG_1PX);
  const out = await sig.signDocument(t.scope, { kind: 'proposal', document_id: 41, signer, png, hash: HASH });
  assert.ok(out.id > 0); assert.ok(out.signed_at instanceof Date);
  const rows = await sig.listSignatures(t.scope, { kind: 'proposal', document_id: 41 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].signer_name, 'Pat Example'); assert.equal(rows[0].sha256, HASH); assert.equal(rows[0].signer_ip, '203.0.113.9');
  assert.equal(rows[0].png, undefined, 'list never carries the blob');
  const back = await sig.readSignaturePng(t.scope, out.id);
  assert.deepEqual(back, png);
});

test('signDocument works for a file_id target and is re-exported from store.js', async () => {
  const t = await tenant('sign2@example.com');
  const out = await store.signDocument(t.scope, { kind: 'document', file_id: 7, signer: { name: 'Jo Signer' }, png: sig.parseSignaturePng(PNG_1PX), hash: HASH });
  const rows = await store.listSignatures(t.scope, { kind: 'document', file_id: 7 });
  assert.equal(rows[0].id, out.id); assert.equal(rows[0].document_id, null); assert.equal(Number(rows[0].file_id), 7);
  assert.equal(rows[0].signer_email, null);
});

test('signDocument rejects bad input (fixtures that must fail): hash shape, missing/ambiguous target, short name, non-PNG', async () => {
  const t = await tenant('sign3@example.com');
  const png = sig.parseSignaturePng(PNG_1PX);
  const bad = async (input, re) => { await assert.rejects(() => sig.signDocument(t.scope, input), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, re); return true; }); };
  await bad({ kind: 'proposal', document_id: 1, signer, png, hash: 'A'.repeat(64) }, /hash/i);
  await bad({ kind: 'proposal', document_id: 1, signer, png, hash: 'a'.repeat(63) }, /hash/i);
  await bad({ kind: 'proposal', signer, png, hash: HASH }, /document_id or file_id/i);
  await bad({ kind: 'proposal', document_id: 1, file_id: 2, signer, png, hash: HASH }, /document_id or file_id/i);
  await bad({ kind: 'proposal', document_id: 1, signer: { name: 'X' }, png, hash: HASH }, /name/i);
  await bad({ kind: 'proposal', document_id: 1, signer, png: Buffer.from('hello'), hash: HASH }, /PNG/);
  await bad({ kind: '', document_id: 1, signer, png, hash: HASH }, /kind/i);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_signatures'))[0].n, 0, 'nothing stored');
});

test('listSignatures is scoped to the workspace (another tenant sees nothing)', async () => {
  const a = await tenant('sign4a@example.com'); const b = await tenant('sign4b@example.com');
  await sig.signDocument(a.scope, { kind: 'proposal', document_id: 5, signer, png: sig.parseSignaturePng(PNG_1PX), hash: HASH });
  assert.equal((await sig.listSignatures(b.scope, { kind: 'proposal', document_id: 5 })).length, 0);
  assert.equal(await sig.readSignaturePng(b.scope, 1), null);
});
