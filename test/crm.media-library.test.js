// test/crm.media-library.test.js - GHL parity W5.6 (GHL-744 media library, GHL-238 upload API, D-A1-056 share links with a client upload
// inbox and one-click revoke). Behind CRM_MEDIA_LIBRARY. Covered: the type allow-list and the magic-byte check (an html, svg or script
// file is refused, and so is a real image renamed); a name with path parts never becomes a path; the size limit; download headers
// (attachment, nosniff, sandboxing CSP, inline only for a png, jpeg, gif or webp); a share link stores only its hash, shows its files,
// and a wrong token and a revoked one get the same answer; revoke turns the files off at once; a client upload stores a file and an
// inbox row and creates no contact, deal, conversation, message or workflow run; an upload-off link refuses uploads; the per-address
// limit on uploads; a viewer cannot write; the API upload needs the write scope; another workspace and another project of the same
// workspace cannot read, share or revoke these files. Needs MariaDB. Names and emails are fixtures.
// The flag-off behaviour is in crm.media-library-flag-off.test.js.
import { test, before, after, beforeEach } from 'node:test';
import { randomBytes, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.mediaLibrary = true;
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const ml = await import('../src/crm/media-library.js');
const files = await import('../src/field/files.js');
const { mediaUploadGate } = await import('../src/routes/media-library.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.mediaLibrary = true; app = await buildApp({ logger: false }); await app.listen({ port: 0, host: '127.0.0.1' }); });
after(async () => { config.crm.mediaLibrary = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant({ plan = 'pro' } = {}) {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `ml${seq}@example.com`, password: 'longenough123', workspaceName: `Media ${seq}`, plan });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand one', `mlone${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand two', `mltwo${seq}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, p1, p2, b };
}
async function roleBrowser(t, role) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${seq}@example.com`, role, hashPassword('longenough123'), role]);
  return createBrowser(app, { cookie: `rh_session=${session(Number(r.insertId), t.workspaceId)}` });
}

// A real PNG signature (the magic bytes are what the check reads) plus filler.
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('fixture image bytes')]);
const PDF = Buffer.from('%PDF-1.4\nfixture document\n%%EOF');
function multipart(fields, file) {
  const boundary = `----rhtest${randomBytes(8).toString('hex')}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (file) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), file.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (b, p, file, fields = {}) => { const m = multipart(fields, file); return b.request({ method: 'POST', url: `/crm/media-library?project=${p}&action=upload`, ...m }); };
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const tokenOf = (html) => { const m = /\/m\/([a-f0-9]{32})/.exec(String(html)); assert.ok(m, 'a share address is shown once'); return m[1]; };
// The security layer adds a per-request csrf-token meta to every HTML page; compare the page itself.
const notFoundBody = (res) => String(res.body).replace(/<meta name="csrf-token"[^>]*>/g, '');

// Makes a link through the page form, the way an owner does, and returns the address token.
async function makeShare(t, p, mediaIds, { allowUpload = false, label = 'Photos' } = {}) {
  const body = [...mediaIds.map((id) => `media_ids=${id}`), `label=${encodeURIComponent(label)}`, allowUpload ? 'allow_upload=1' : ''].filter(Boolean).join('&');
  const res = await t.b.request({ method: 'POST', url: `/crm/media-library?project=${p}&tab=shares&action=share`, payload: body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  return tokenOf(res.body);
}
async function libraryFile(t, p, name = 'photo.png', data = PNG) {
  const res = await upload(t.b, p, { name, data });
  assert.ok([200, 302, 303].includes(res.statusCode), `upload status ${res.statusCode} ${res.body.slice(0, 200)}`);
  return Number((await one('SELECT id FROM crm_media WHERE workspace_id=? AND project_id=? AND filename=? ORDER BY id DESC LIMIT 1', [t.workspaceId, p, name])).id);
}
const clientBrowser = () => createBrowser(app, {});

test('an owner uploads a PNG; it is stored under a hash key, listed, and downloads as an attachment with safe headers', async () => {
  const t = await tenant({ plan: 'pro' });
  const res = await upload(t.b, t.p1, { name: 'front door.png', data: PNG });
  assert.ok([302, 303].includes(res.statusCode), res.body.slice(0, 200));
  const row = await one('SELECT * FROM crm_media WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.p1]);
  assert.equal(row.kind, 'image');
  assert.equal(row.mime, 'image/png');
  assert.equal(row.sha256, sha(PNG));
  assert.match(row.storage_key, /^\d+\/\d+\/[0-9a-f]{2}\/[0-9a-f]{64}$/, 'the key is built from the hash, never the name');
  const id = Number(row.id);
  const dl = await t.b.get(`/crm/media-library/file/${id}?project=${t.p1}`);
  assert.equal(dl.statusCode, 200);
  assert.equal(dl.headers['content-type'], 'image/png');
  assert.match(dl.headers['content-disposition'], /^attachment; filename="front door\.png"/);
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.match(dl.headers['content-security-policy'], /sandbox/);
  const shown = await t.b.get(`/crm/media-library/file/${id}?project=${t.p1}&inline=1`);
  assert.match(shown.headers['content-disposition'], /^inline;/, 'a png may show inline');
  const page = await t.b.get(`/crm/media-library?project=${t.p1}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Source: <strong>RankHub CRM \(own records\)/);
});

test('an html, svg, script or program file is refused, and so is a real image renamed to a document', async () => {
  const t = await tenant();
  const bad = [
    { name: 'page.html', data: Buffer.from('<script>alert(1)</script>') },
    { name: 'logo.svg', data: Buffer.from('<svg onload="alert(1)"/>') },
    { name: 'run.js', data: Buffer.from('alert(1)') },
    { name: 'tool.exe', data: Buffer.from('MZ') },
    { name: 'photo.png.html', data: PNG },
    { name: 'fake.pdf', data: PNG },
    { name: 'empty.png', data: Buffer.alloc(0) },
  ];
  for (const f of bad) {
    const res = await upload(t.b, t.p1, f);
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${f.name} refused (${res.statusCode})`);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media WHERE workspace_id=?', [t.workspaceId])).n), 0, 'nothing was stored');
});

test('a file name with path parts never becomes a path, and a name is stored as display text only', async () => {
  const t = await tenant();
  const res = await upload(t.b, t.p1, { name: '../../../etc/evil.png', data: PNG });
  assert.ok([302, 303].includes(res.statusCode), res.body.slice(0, 200));
  const row = await one('SELECT filename, storage_key FROM crm_media WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.p1]);
  assert.equal(row.filename, 'evil.png');
  assert.ok(!String(row.storage_key).includes('..') && !String(row.storage_key).includes('etc'));
});

test('the size limit is enforced before a byte is stored', async () => {
  const t = await tenant();
  const prev = config.files.maxMb;
  config.files.maxMb = 1;
  try {
    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    const res = await upload(t.b, t.p1, { name: 'big.png', data: big });
    assert.ok(res.statusCode === 413 || res.statusCode >= 400, `refused (${res.statusCode})`);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media WHERE workspace_id=?', [t.workspaceId])).n), 0);
  } finally { config.files.maxMb = prev; }
});

test('a share link stores only its hash, shows its files, and a wrong token and a revoked one answer the same way', async () => {
  const t = await tenant();
  const id = await libraryFile(t, t.p1);
  const token = await makeShare(t, t.p1, [id]);
  const row = await one('SELECT token_hash, token_hint FROM crm_media_shares WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.p1]);
  assert.equal(row.token_hash, sha(Buffer.from(token, 'utf8')), 'only the SHA-256 of the token is kept');
  assert.equal(row.token_hint, token.slice(-6));
  assert.ok(!JSON.stringify(await q('SELECT * FROM crm_media_shares')).includes(token), 'the full token appears nowhere in the table');
  const pub = clientBrowser();
  const page = await pub.get(`/m/${token}`);
  assert.equal(page.statusCode, 200);
  assert.match(String(page.body), /Photos/);
  assert.match(String(page.body), new RegExp(`/m/${token}/file/${id}`));
  const file = await pub.get(`/m/${token}/file/${id}`);
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'image/png');
  const wrong = await pub.get(`/m/${'0'.repeat(32)}`);
  const wrongFile = await pub.get(`/m/${'0'.repeat(32)}/file/${id}`);
  assert.equal(wrong.statusCode, 404);
  assert.equal(wrongFile.statusCode, 404);
  // revoke with one click on the share page
  const shares = await one('SELECT id FROM crm_media_shares WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.p1]);
  const rv = await t.b.request({ method: 'POST', url: `/crm/media-library?project=${t.p1}&tab=shares&action=revoke-share`, payload: `share_id=${shares.id}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok([200, 302, 303].includes(rv.statusCode), `revoke ${rv.statusCode}`);
  const revokedPage = await pub.get(`/m/${token}`);
  const revokedFile = await pub.get(`/m/${token}/file/${id}`);
  assert.equal(revokedPage.statusCode, 404);
  assert.equal(revokedFile.statusCode, 404);
  assert.equal(notFoundBody(revokedPage), notFoundBody(wrong), 'a revoked link and a wrong one answer the same page');
  assert.equal(notFoundBody(revokedFile), notFoundBody(wrongFile), 'and the same file answer');
});

test('a file that is hidden from the library stops showing on every link at once', async () => {
  const t = await tenant();
  const id = await libraryFile(t, t.p1);
  const token = await makeShare(t, t.p1, [id]);
  const ar = await t.b.request({ method: 'POST', url: `/crm/media-library?project=${t.p1}&action=archive`, payload: `media_id=${id}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok([200, 302, 303].includes(ar.statusCode));
  assert.equal((await clientBrowser().get(`/m/${token}/file/${id}`)).statusCode, 404);
  assert.ok(await one('SELECT sha256 FROM crm_media WHERE id=?', [id]), 'the row and its bytes are kept');
});

test('a client upload stores a file and an inbox row, and creates no contact, deal, conversation, message or workflow run', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true, label: 'Send us your photos' });
  const tables = ['crm_contacts', 'crm_opportunities', 'crm_conversations', 'crm_messages', 'crm_workflow_runs', 'crm_workflow_events'];
  const count = async (tb) => Number((await q(`SELECT COUNT(*) AS n FROM ${tb} WHERE workspace_id=?`, [t.workspaceId]))[0].n);
  const before = {};
  for (const tb of tables) before[tb] = await count(tb);
  const m = multipart({ name: 'Ana Example', note: 'roof photos' }, { name: 'roof.jpg', data: Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.from('jpeg bytes')]) });
  const res = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...m });
  assert.equal(res.statusCode, 303, res.body.slice(0, 200));
  assert.match(res.headers.location, /\?done=1$/);
  const media = await one("SELECT source, kind, filename FROM crm_media WHERE workspace_id=? AND source='client'", [t.workspaceId]);
  assert.ok(media, 'the file is in the library');
  assert.equal(media.kind, 'image');
  const inbox = await one('SELECT uploader_name, note FROM crm_media_uploads WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(inbox.uploader_name, 'Ana Example');
  assert.equal(inbox.note, 'roof photos');
  for (const tb of tables) assert.equal(await count(tb), before[tb], `${tb} did not change`);
});

test('a link without uploads refuses a client file, and an unsupported type is refused with a notice', async () => {
  const t = await tenant();
  const closed = await makeShare(t, t.p1, [await libraryFile(t, t.p1)]);
  const r1 = await clientBrowser().request({ method: 'POST', url: `/m/${closed}/upload`, ...multipart({}, { name: 'x.png', data: PNG }) });
  assert.equal(r1.statusCode, 404, 'a link without uploads answers like a wrong token');
  assert.equal(notFoundBody(r1), notFoundBody(await clientBrowser().request({ method: 'POST', url: `/m/${'e'.repeat(32)}/upload`, ...multipart({}, { name: 'x.png', data: PNG }) })));
  const open = await makeShare(t, t.p1, [], { allowUpload: true });
  const r2 = await clientBrowser().request({ method: 'POST', url: `/m/${open}/upload`, ...multipart({}, { name: 'x.html', data: Buffer.from('<p>x</p>') }) });
  assert.match(r2.headers.location, /err=type$/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media WHERE source='client'")).n), 0);
});

test('a client upload through a revoked or wrong token gets the same not-available page', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  await q('UPDATE crm_media_shares SET revoked_at=NOW(3) WHERE workspace_id=?', [t.workspaceId]);
  const revoked = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({}, { name: 'x.png', data: PNG }) });
  const wrong = await clientBrowser().request({ method: 'POST', url: `/m/${'f'.repeat(32)}/upload`, ...multipart({}, { name: 'x.png', data: PNG }) });
  assert.equal(revoked.statusCode, 404);
  assert.equal(wrong.statusCode, 404);
  assert.equal(notFoundBody(revoked), notFoundBody(wrong));
});

test('uploads through one address are limited per address', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const statuses = [];
  for (let i = 0; i < 22; i += 1) {
    const r = await createBrowser(app, { cookie: 'rh_csrf=x' }).request({ method: 'POST', url: `/m/${token}/upload`, headers: { 'x-forwarded-for': '203.0.113.9' }, ...multipart({}, { name: `n${i}.png`, data: Buffer.concat([PNG, Buffer.from(String(i))]) }) });
    statuses.push(r.statusCode);
  }
  assert.ok(statuses.includes(429), `a burst gets 429 (saw ${[...new Set(statuses)]})`);
});

test('a viewer can see the library but cannot upload, share or revoke', async () => {
  const t = await tenant();
  const id = await libraryFile(t, t.p1);
  const v = await roleBrowser(t, 'viewer');
  const up = await upload(v, t.p1, { name: 'v.png', data: PNG });
  assert.ok(up.statusCode >= 400, `viewer upload refused (${up.statusCode})`);
  const share = await v.request({ method: 'POST', url: `/crm/media-library?project=${t.p1}&action=share`, payload: `media_ids=${id}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok(share.statusCode >= 400 || !/\/m\/[a-f0-9]{32}/.test(String(share.body)), 'viewer makes no link');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media_shares')).n), 0);
});

test('the REST upload needs the write scope; a read key can list but not upload', async () => {
  const t = await tenant();
  const writeKey = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'writer', scopes: ['read', 'write'] });
  const readKey = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'reader', scopes: ['read'] });
  const raw = (k) => k.raw;
  const body = JSON.stringify({ filename: 'api.png', content_base64: PNG.toString('base64') });
  const ok1 = await app.inject({ method: 'POST', url: `/api/v1/crm/media?project=${t.p1}`, headers: { authorization: `Bearer ${raw(writeKey)}`, 'content-type': 'application/json' }, payload: body });
  assert.equal(ok1.statusCode, 201, ok1.body);
  assert.equal(JSON.parse(ok1.body).kind, 'image');
  const no = await app.inject({ method: 'POST', url: `/api/v1/crm/media?project=${t.p1}`, headers: { authorization: `Bearer ${raw(readKey)}`, 'content-type': 'application/json' }, payload: body });
  assert.equal(no.statusCode, 403);
  const list = await app.inject({ method: 'GET', url: `/api/v1/crm/media?project=${t.p1}`, headers: { authorization: `Bearer ${raw(readKey)}` } });
  assert.equal(list.statusCode, 200);
  assert.equal(JSON.parse(list.body).files.length, 1);
});

test('the same upload works through the tool route that MCP run_tool calls (JSON, base64), and needs run and the write scope', async () => {
  const t = await tenant();
  const writeKey = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'mcp-writer', scopes: ['read', 'write'] });
  const readKey = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'mcp-reader', scopes: ['read'] });
  const body = JSON.stringify({ run: true, action: 'upload', project: t.p1, filename: 'mcp.png', content_base64: PNG.toString('base64') });
  const up = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/media-library', headers: { authorization: `Bearer ${writeKey.raw}`, 'content-type': 'application/json' }, payload: body });
  assert.equal(up.statusCode, 200, up.body.slice(0, 300));
  assert.ok(await one("SELECT id FROM crm_media WHERE filename='mcp.png' AND workspace_id=?", [t.workspaceId]), 'the file is in the library');
  const denied = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/media-library', headers: { authorization: `Bearer ${readKey.raw}`, 'content-type': 'application/json' }, payload: body });
  assert.ok(denied.statusCode === 403 || denied.statusCode === 401, `read key refused (${denied.statusCode})`);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media WHERE filename='mcp.png'")).n), 1, 'the refused call stored nothing');
});

test('another workspace and another project of the same workspace cannot read, share or revoke these files', async () => {
  const t = await tenant();
  const other = await tenant();
  const id = await libraryFile(t, t.p1);
  const token = await makeShare(t, t.p1, [id]);
  // another project of the same workspace: the file is not there, and a share cannot use it
  assert.equal((await t.b.get(`/crm/media-library/file/${id}?project=${t.p2}`)).statusCode, 404);
  const cross = await t.b.request({ method: 'POST', url: `/crm/media-library?project=${t.p2}&tab=shares&action=share`, payload: `media_ids=${id}&label=x`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok(cross.statusCode >= 400 || !/\/m\/[a-f0-9]{32}/.test(String(cross.body)), 'a share in project two cannot take a file of project one');
  // another workspace: no read, no revoke
  assert.equal((await other.b.get(`/crm/media-library/file/${id}?project=${other.p1}`)).statusCode, 404);
  const share = await one('SELECT id FROM crm_media_shares WHERE workspace_id=?', [t.workspaceId]);
  const rv = await other.b.request({ method: 'POST', url: `/crm/media-library?project=${other.p1}&action=revoke-share`, payload: `share_id=${share.id}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok(rv.statusCode >= 200);
  assert.equal((await clientBrowser().get(`/m/${token}`)).statusCode, 200, 'the other tenant did not turn the link off');
});

// ---- review fixes (security review of PR #464) ----
function fakeReply() {
  return { statusCode: 200, body: '', headers: {}, code(n) { this.statusCode = n; return this; }, header(k, v) { this.headers[k] = v; return this; }, type() { return this; }, send(b) { this.body = b; return this; } };
}
const gateReq = (url, headers = {}) => ({ method: 'POST', url, headers, ip: '198.51.100.7', log: { error() {} } });

test('the upload gate refuses an anonymous large body with a wrong token before any byte is read', async () => {
  const req = gateReq(`/m/${'0'.repeat(32)}/upload`, { 'content-length': '40000000' });
  const reply = fakeReply();
  let drained = 0;
  const refused = await mediaUploadGate(req, reply, () => { drained += 1; });
  assert.equal(refused, true, 'the gate answers, so the body is never buffered');
  assert.equal(drained, 1, 'the body is drained, not read');
  assert.equal(reply.statusCode, 404);
  assert.ok(String(reply.body).includes('not available'), 'the same page a revoked link gets');
  assert.equal(req.multipartLimits, undefined, 'no limits are set for a refused request');
});

test('the upload gate: no Content-Length, an oversize declared body, and a valid link with small limits', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const none = fakeReply();
  assert.equal(await mediaUploadGate(gateReq(`/m/${token}/upload`, {}), none, () => {}), true);
  assert.equal(none.statusCode, 411, 'a chunked body is refused');
  const big = fakeReply();
  assert.equal(await mediaUploadGate(gateReq(`/m/${token}/upload`, { 'content-length': String(60 * 1024 * 1024) }), big, () => {}), true);
  assert.equal(big.statusCode, 413);
  const ok = gateReq(`/m/${token}/upload`, { 'content-length': '2048' });
  assert.equal(await mediaUploadGate(ok, fakeReply(), () => {}), false, 'a valid link goes on to the body');
  assert.equal(ok.multipartLimits.files, 1);
  assert.equal(ok.multipartLimits.fields, 4);
  assert.equal(ok.multipartLimits.parts, 5);
  assert.ok(ok.mediaUpload?.share?.workspace_id === t.workspaceId, 'the gate hands the route its link');
  const revoked = await makeShare(t, t.p1, [], { allowUpload: true });
  await q('UPDATE crm_media_shares SET revoked_at=NOW(3) WHERE token_hash=?', [sha(Buffer.from(revoked, 'utf8'))]);
  const rev = fakeReply();
  assert.equal(await mediaUploadGate(gateReq(`/m/${revoked}/upload`, { 'content-length': '2048' }), rev, () => {}), true);
  assert.equal(rev.statusCode, 404);
});

test('per-link file and byte caps stop a client upload before its bytes are written', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const prev = { ...ml.QUOTA };
  try {
    ml.QUOTA.linkFiles = 1;
    const first = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({}, { name: 'one.png', data: PNG }) });
    assert.match(first.headers.location, /\?done=1$/);
    const second = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({}, { name: 'two.png', data: Buffer.concat([PNG, Buffer.from('2')]) }) });
    assert.match(second.headers.location, /err=limit$/, 'the file cap');
    ml.QUOTA.linkFiles = 200;
    ml.QUOTA.linkBytes = 10;
    const third = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({}, { name: 'three.png', data: Buffer.concat([PNG, Buffer.from('3')]) }) });
    assert.match(third.headers.location, /err=full$/, 'the byte cap');
    assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media WHERE source='client' AND filename IN ('two.png','three.png')")).n), 0, 'refused bytes were never stored');
  } finally { Object.assign(ml.QUOTA, prev); }
});

test('the workspace byte quota refuses a library upload before its bytes are written', async () => {
  const t = await tenant();
  const prev = { ...ml.QUOTA };
  try {
    ml.QUOTA.workspaceBytes = 10;
    const res = await upload(t.b, t.p1, { name: 'big-ish.png', data: PNG });
    assert.ok(res.statusCode >= 400 || /full/.test(String(res.body)), `refused (${res.statusCode})`);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media WHERE workspace_id=?', [t.workspaceId])).n), 0);
  } finally { Object.assign(ml.QUOTA, prev); }
});

test('a link expires: default 30 days, a picked date, no expiry, and an expired link answers like a wrong one', async () => {
  const t = await tenant();
  const id = await libraryFile(t, t.p1);
  const pastRes = await t.b.request({ method: 'POST', url: `/crm/media-library?project=${t.p1}&tab=shares&action=share`, payload: `media_ids=${id}&label=old&expires=2000-01-01`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok(pastRes.statusCode >= 400, `a past date is refused (${pastRes.statusCode})`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media_shares')).n), 0);
  const token = await makeShare(t, t.p1, [id]);
  const row = await one('SELECT TIMESTAMPDIFF(DAY, NOW(3), expires_at) AS d FROM crm_media_shares WHERE workspace_id=?', [t.workspaceId]);
  assert.ok(Number(row.d) >= 29 && Number(row.d) <= 30, `default is 30 days (${row.d})`);
  const body2 = [`media_ids=${id}`, 'label=forever', 'no_expiry=1'].join('&');
  const forever = await t.b.request({ method: 'POST', url: `/crm/media-library?project=${t.p1}&tab=shares&action=share`, payload: body2, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(forever.statusCode, 200);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media_shares WHERE label='forever' AND expires_at IS NULL")).n), 1);
  await q("UPDATE crm_media_shares SET expires_at = NOW(3) - INTERVAL 1 DAY WHERE label='Photos'");
  const pub = clientBrowser();
  const expired = await pub.get(`/m/${token}`);
  const wrong = await pub.get(`/m/${'9'.repeat(32)}`);
  assert.equal(expired.statusCode, 404);
  assert.equal(notFoundBody(expired), notFoundBody(wrong), 'an expired link answers like a wrong token');
  assert.equal((await pub.get(`/m/${token}/file/${id}`)).statusCode, 404);
});

test('a public file carries nosniff, an attachment disposition, a sandboxing CSP, and inline only for an image', async () => {
  const t = await tenant();
  const id = await libraryFile(t, t.p1, 'photo.png', PNG);
  const token = await makeShare(t, t.p1, [id]);
  const pub = clientBrowser();
  const dl = await pub.get(`/m/${token}/file/${id}`);
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.match(dl.headers['content-disposition'], /^attachment;/);
  assert.match(dl.headers['content-security-policy'], /sandbox/);
  assert.equal(dl.headers['cache-control'], 'private, no-store');
  const shown = await pub.get(`/m/${token}/file/${id}?inline=1`);
  assert.match(shown.headers['content-disposition'], /^inline;/);
});

test('renamed zip and polyglot files: a zip renamed .docx is refused, an office zip and a polyglot image are kept as attachments', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const send = async (name, data) => clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({}, { name, data }) });
  const plainZip = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('index.html<script>alert(1)</script>')]);
  const r1 = await send('report.docx', plainZip);
  assert.match(r1.headers.location, /err=type$/, 'a zip with no Office parts is refused as .docx');
  const officeZip = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);
  const r2 = await send('scope.docx', officeZip);
  assert.match(r2.headers.location, /\?done=1$/);
  const polyPng = Buffer.concat([PNG, Buffer.from('<script>alert(1)</script>')]);
  const r3 = await send('poly.png', polyPng);
  assert.match(r3.headers.location, /\?done=1$/, 'a png with trailing markup is still a png');
  const polyPdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('<html><script>alert(1)</script></html>')]);
  const r4 = await send('poly.pdf', polyPdf);
  assert.match(r4.headers.location, /\?done=1$/);
  const stored = await q("SELECT id, filename FROM crm_media WHERE source='client' AND filename IN ('scope.docx','poly.png','poly.pdf') ORDER BY id");
  assert.equal(stored.length, 3);
  for (const f of stored) {
    const dl = await t.b.get(`/crm/media-library/file/${f.id}?project=${t.p1}`);
    assert.equal(dl.headers['x-content-type-options'], 'nosniff');
    assert.match(dl.headers['content-disposition'], /^attachment;/, `${f.filename} downloads, never renders`);
  }
});

test('the old office formats and csv are refused from a client, and an html file is refused', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  for (const name of ['sheet.csv', 'letter.doc', 'book.xls', 'deck.ppt', 'page.html']) {
    const res = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({}, { name, data: Buffer.from('a,b\n1,2\n') }) });
    assert.match(res.headers.location, /err=type$/, `${name} refused from a client`);
  }
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media WHERE source='client'")).n), 0);
});

test('an API key cannot make or turn off a share link, whatever its scopes', async () => {
  const t = await tenant();
  const id = await libraryFile(t, t.p1);
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'share-try', scopes: ['read', 'write', 'admin'] });
  const body = JSON.stringify({ run: true, action: 'share', project: t.p1, label: 'via key', media_ids: String(id) });
  const res = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/media-library', headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: body });
  assert.ok(res.statusCode >= 400 || /API key cannot/.test(res.body), `refused (${res.statusCode}) ${res.body.slice(0, 160)}`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media_shares')).n), 0, 'no link was made');
  await q("INSERT INTO crm_media_shares (workspace_id, project_id, label, token_hash, token_hint, allow_upload) VALUES (?,?,?,?,?,0)", [t.workspaceId, t.p1, 'x', 'c'.repeat(64), 'cccccc']);
  const sid = (await one('SELECT id FROM crm_media_shares')).id;
  const rv = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/media-library', headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: JSON.stringify({ run: true, action: 'revoke-share', project: t.p1, share_id: String(sid) }) });
  assert.ok(rv.statusCode >= 400 || /API key cannot/.test(rv.body), 'revoke is refused for a key too');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media_shares WHERE revoked_at IS NULL')).n), 1, 'the link is still live');
});

test('client files are hidden from a viewer and cannot be downloaded by one', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const sent = await clientBrowser().request({ method: 'POST', url: `/m/${token}/upload`, ...multipart({ name: 'Ana', note: 'x' }, { name: 'client-roof.jpg', data: Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.from('jpeg')]) }) });
  assert.match(sent.headers.location, /\?done=1$/);
  const clientId = (await one("SELECT id FROM crm_media WHERE source='client'")).id;
  const v = await roleBrowser(t, 'viewer');
  const list = await v.get(`/crm/media-library?project=${t.p1}`);
  assert.ok(!String(list.body).includes('client-roof.jpg'), 'the viewer library list does not name the client file');
  assert.equal((await v.get(`/crm/media-library/file/${clientId}?project=${t.p1}`)).statusCode, 404, 'nor download it');
  const owner = await t.b.get(`/crm/media-library?project=${t.p1}&tab=inbox`);
  assert.ok(String(owner.body).includes('client-roof.jpg'), 'the owner inbox lists it');
  assert.ok(String(owner.body).includes('come from outside'), 'the inbox carries the caution');
});

test('a refused client upload never deletes bytes another record holds (a Field file with the same bytes survives)', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const scope = { workspaceId: t.workspaceId, projectId: t.p1, userId: null };
  const fieldCopy = await files.putBytes(scope, PNG); // a Field document, a deal file or a chat attachment with these bytes
  const share = await ml.resolveShare(token);
  const saved = await ml.saveUpload(scope, { filename: 'same.png', buffer: PNG, source: 'client', share });
  assert.equal(saved.existed, true, 'the bytes were already on disk');
  await ml.discardStored(saved, share); // what a refused recheck does
  assert.ok(await files.readLocal(fieldCopy.storage_key), 'the other record still has its bytes');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media WHERE source='client'")).n), 0, 'the upload row itself is gone');
});

test('only a signed-in owner or admin session may make or turn off a share link', () => {
  assert.equal(ml.canShare({ session: true, role: 'owner' }), true);
  assert.equal(ml.canShare({ session: true, role: 'admin' }), true);
  assert.equal(ml.canShare({ session: true, role: 'member' }), false);
  assert.equal(ml.canShare({ session: false, role: 'owner' }), false, 'an API key, a device or an internal call is refused');
  assert.equal(ml.canShare({ session: undefined, role: 'owner' }), false);
});

test('an oversize multipart body with a wrong token is refused by the gate before it is buffered', async () => {
  const prev = config.files.maxMb;
  config.files.maxMb = 1;
  try {
    const big = multipart({ name: 'x' }, { name: 'big.png', data: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 0x41)]) });
    const res = await clientBrowser().request({ method: 'POST', url: `/m/${'7'.repeat(32)}/upload`, ...big });
    assert.equal(res.statusCode, 404, `gate answer, not the multipart limit (${res.statusCode})`);
    assert.ok(String(res.body).includes('not available'), 'the same page a wrong token gets');
  } finally { config.files.maxMb = prev; }
});

test('a chunked body with no Content-Length is refused on a real connection before it is read', async () => {
  const t = await tenant();
  const token = await makeShare(t, t.p1, [], { allowUpload: true });
  const { request } = await import('node:http');
  const port = app.server.address().port;
  const got = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: `/m/${token}/upload`, headers: { 'transfer-encoding': 'chunked', 'content-type': 'multipart/form-data; boundary=zz' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.write('--zz\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n\r\n');
    req.end(`${PNG.toString('latin1')}\r\n--zz--\r\n`);
  });
  assert.equal(got.status, 411, got.body);
});
