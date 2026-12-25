// Plan upload link token (src/field/plan-upload-link.js) and its gate (src/routes/plan-upload-link.js planUploadGate). DB-free: the
// token checks are CPU only, and the gate must refuse a bad link before it does anything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { signSession, readSession } from '../src/auth.js';
import { mintUploadToken, verifyUploadToken, uploadLinkToken, UPLOAD_LINK_TTL_MS, UPLOAD_LINK_PATH, uploadUrlFor } from '../src/field/plan-upload-link.js';
import { planUploadGate } from '../src/routes/plan-upload-link.js';
import { isPublicPath, PLAN_UPLOAD_RX } from '../src/security.js';
import { redactUrl } from '../src/app.js';

const CLAIMS = { workspaceId: 7, projectId: 3, jobId: 12, userId: 5, sessionVersion: 2, keyId: 44 };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

test('mint and verify: 30 minutes, bound to workspace, project, job, user', () => {
  assert.equal(UPLOAD_LINK_TTL_MS, 30 * 60 * 1000);
  const now = 1_800_000_000_000;
  const m = mintUploadToken(CLAIMS, now);
  assert.equal(m.expires_in_seconds, 1800);
  assert.equal(m.expires_at, new Date(now + UPLOAD_LINK_TTL_MS).toISOString());
  const v = verifyUploadToken(m.token, now + 1000);
  assert.equal(v.ok, true);
  assert.deepEqual([v.claims.w, v.claims.pr, v.claims.j, v.claims.u, v.claims.sv, v.claims.kid], [7, 3, 12, 5, 2, '44']);
  assert.equal(v.claims.exp, now + UPLOAD_LINK_TTL_MS);
});

test('expired is 410, a tampered or foreign token is 401', () => {
  const now = Date.now();
  const m = mintUploadToken(CLAIMS, now - UPLOAD_LINK_TTL_MS - 1000);
  assert.deepEqual(verifyUploadToken(m.token, now), { ok: false, status: 410, error: 'link_expired' });
  const good = mintUploadToken(CLAIMS, now).token;
  const [body, sig] = good.split('.');
  // change the job in the body, keep the old signature
  const forged = b64({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), j: 99 });
  for (const bad of [`${forged}.${sig}`, `${body}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`, `${body}.`, `.${sig}`, body, '', 'x.y', `${body}.${sig}.extra`, null, undefined, 12345]) {
    const r = verifyUploadToken(bad, now);
    assert.deepEqual([r.ok, r.status, r.error], [false, 401, 'invalid_token'], String(bad).slice(0, 40));
  }
  // expiry cannot be extended: editing exp breaks the signature
  const longer = b64({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), exp: now + 10 * UPLOAD_LINK_TTL_MS });
  assert.equal(verifyUploadToken(`${longer}.${sig}`, now).status, 401);
});

test('purpose separation: a session token is never an upload token and an upload token is never a session', () => {
  const now = Date.now();
  // a real session payload, and one dressed with the upload claim names
  const session = signSession({ uid: 5, wid: 7, sv: 2, exp: now + 3600000 });
  const dressed = signSession({ p: 'plan-upload', w: 7, pr: 3, j: 12, u: 5, sv: 2, kid: '44', exp: now + 3600000 });
  for (const t of [session, dressed]) assert.equal(verifyUploadToken(t, now).status, 401);
  const upload = mintUploadToken(CLAIMS, now).token;
  assert.equal(readSession(upload), null);
  // an HMAC with the raw server secret (what signSession does) over the upload body does not verify either
  const [body] = upload.split('.');
  const rawMac = crypto.createHmac('sha256', 'dev-secret-not-for-production').update(body).digest('base64url');
  assert.equal(verifyUploadToken(`${body}.${rawMac}`, now).status, 401);
});

test('a token without the plan-upload purpose claim or with bad ids is refused even with a good signature shape', () => {
  // The signature check comes first, so this only proves the claim checks are not the sole line of defence: wrong shapes are 401.
  const now = Date.now();
  const m = mintUploadToken({ ...CLAIMS, jobId: 0 }, now); // job 0 signs fine but is not a job id
  assert.equal(verifyUploadToken(m.token, now).status, 401);
});

test('path helpers: only a well formed token path is an upload link, and it is public', () => {
  const t = mintUploadToken(CLAIMS).token;
  const path = `${UPLOAD_LINK_PATH}${t}`;
  assert.equal(uploadLinkToken(path), t);
  assert.equal(uploadLinkToken(`${path}?x=1`), t);
  assert.equal(PLAN_UPLOAD_RX.test(path), true);
  assert.equal(isPublicPath(path), true);
  for (const p of [`${UPLOAD_LINK_PATH}nope`, `${UPLOAD_LINK_PATH}${t}/extra`, `/api/v1/field/upload/`, `/api/v1/field/photos/upload`, `/api/v1/field/jobs/1/documents`]) {
    assert.equal(uploadLinkToken(p), null, p);
    assert.equal(isPublicPath(p), false, p);
  }
  assert.match(uploadUrlFor(t), new RegExp(`^https?://.+${UPLOAD_LINK_PATH}`));
});

test('the request log never carries the token', () => {
  const t = mintUploadToken(CLAIMS).token;
  const out = redactUrl(`${UPLOAD_LINK_PATH}${t}?x=1`);
  assert.equal(out.includes(t.slice(0, 20)), false);
  assert.equal(out, `${UPLOAD_LINK_PATH}[redacted]`);
});

// A fake request/reply: the gate must answer and drain, and never reach the body.
function fake(method, url, headers = {}) {
  const sent = { drained: 0, status: null, body: null, headers: {} };
  const req = { method, url, headers, log: { error() {} }, get body() { throw new Error('the gate must not read the body'); } };
  const reply = { code(s) { sent.status = s; return reply; }, header(k, v) { sent.headers[k.toLowerCase()] = v; return reply; }, send(b) { sent.body = b; return reply; } };
  return { req, reply, sent, drain: () => { sent.drained++; } };
}

test('planUploadGate: a bad, tampered or expired link is drained and refused before any body read', async () => {
  const good = mintUploadToken(CLAIMS).token;
  const [body, sig] = good.split('.');
  const tampered = `${b64({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), j: 99 })}.${sig}`;
  const expired = mintUploadToken(CLAIMS, Date.now() - UPLOAD_LINK_TTL_MS - 5000).token;
  const cases = [[tampered, 401, 'invalid_token'], [expired, 410, 'link_expired'], [signSession({ uid: 5, wid: 7, sv: 2, exp: Date.now() + 5000 }), 401, 'invalid_token']];
  for (const [t, status, error] of cases) {
    const f = fake('POST', `${UPLOAD_LINK_PATH}${t}`, { 'content-type': 'multipart/form-data; boundary=x', 'content-length': '999' });
    assert.equal(await planUploadGate(f.req, f.reply, f.drain), true);
    assert.equal(f.sent.status, status);
    assert.equal(f.sent.body.error, error);
    assert.equal(f.sent.drained, 1, 'drained');
    assert.equal(f.sent.headers['cache-control'], 'no-store');
    assert.equal(JSON.stringify(f.sent.body).includes(t.slice(0, 30)), false, 'the answer never echoes the token');
  }
});

test('planUploadGate leaves other requests alone (GET, other paths)', async () => {
  const t = mintUploadToken(CLAIMS).token;
  for (const [m, u] of [['GET', `${UPLOAD_LINK_PATH}${t}`], ['POST', '/api/v1/field/jobs/1/documents'], ['POST', '/field/documents']]) {
    const f = fake(m, u);
    assert.equal(await planUploadGate(f.req, f.reply, f.drain), false, `${m} ${u}`);
    assert.equal(f.sent.drained, 0);
  }
});
