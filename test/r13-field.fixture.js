// test/r13-field.fixture.js — shared harness for the round 13 track 4 tests (test/r13-field.*.test.js): a tenant with
// an owner, logins with a field role, JSON clients for /field/<tool> pages and a fake JPEG upload. Names are fake.
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createBrowser } from './helpers.js';

export const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

export function harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }) {
  const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  function multipart(fields, files) {
    const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
    const chunks = [];
    for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  }
  function client(userId, workspaceId, projectId) {
    const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
    const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
    const get = (tool, extra = '') => b.get(url(tool, extra));
    const read = async (tool, extra = '') => { const r = await get(tool, extra); assert.equal(r.statusCode, 200, `${tool}${extra}: ${r.body.slice(0, 400)}`); return r.json(); };
    const act = (tool, payload) => b.post(url(tool), payload);
    const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
    const html = async (path) => { const r = await b.get(path); assert.equal(r.statusCode, 200, `${path}: ${r.body.slice(0, 300)}`); return r.body; };
    const upload = (fields) => {
      const data = Buffer.concat([JPEG.subarray(0, -2), crypto.randomBytes(4), JPEG.subarray(-2)]);
      const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, [{ name: 'original', filename: 'IMG.jpg', type: 'image/jpeg', data }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }]);
      return b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${projectId}`, payload: m.payload, headers: m.headers });
    };
    return { b, get, read, act, must, html, upload, session: session(userId, workspaceId), scope: { workspaceId, projectId, userId } };
  }
  async function tenant(email = 'owner@example.com') {
    const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: 'WS r13' });
    const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `r13-${crypto.randomBytes(3).toString('hex')}.example`]);
    await q("UPDATE users SET ui_mode='advanced' WHERE id=?", [userId]);
    return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
  }
  async function login(t, email, name = 'Pat Pine', role = 'member') {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, role]);
    return { userId: r.insertId, email, ...client(r.insertId, t.workspaceId, t.projectId) };
  }
  async function withRole(t, email, permissions, name) {
    const m = await login(t, email, name);
    const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
    await team.setUserRole(t.scope, { user_id: m.userId, role_id: role.id });
    return m;
  }
  return { client, tenant, login, withRole };
}
