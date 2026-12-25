// src/field/doc-signing.js — "Request signature" and "Fill & Sign" for job documents (2026-10-04, approved by Marcos).
// A request is one field_document_sign_requests row (migration 094): one document, one named signer, an expiry, and
// a one-time public link /sign/<token>. The token is 32 random bytes (base64url, 43 chars) shown to the owner exactly
// once; the table's token column (CHAR(32)) holds only the first 32 hex characters of its sha256, so a database read
// never yields a working link. The public page shows the document, a drawing canvas, a typed name and an "I agree"
// box; the POST stores the signature through signDocument() (src/field/signatures.js, migration 093) with the sha256
// of the document bytes the signer saw, marks the request signed and writes the Job Log. "Sign as me" signs the same
// way inside the app as the logged-in user. NOTHING is emailed or texted: the owner copies the link and sends it.
//
// Glue lives elsewhere, each block marked "doc-signing": src/tools/index.js calls installSigningTools() after the
// field toolkits load; src/app.js registers signingRoutes; src/security.js lists /sign/<token> as public; the documents
// table view includes views/public/sign.ejs (mode 'pad') for the in-app canvas.
import crypto from 'node:crypto';
import { hashToken } from '../util/token-hash.js';
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { emitEvent } from '../crm/events.js'; // wave 2 lane 17: Documents & Contracts trigger
import { writeLog } from './store.js';
import { signDocument, parseSignaturePng, readSignaturePng } from './signatures.js';
import * as team from './team.js';
import * as docs from './documents.js';
import * as files from './files.js';
import { afterSigned } from './pdf-signer.js'; // L6: a PDF Signer document gets a stamped signed copy
import { consumeRateLimit, wantsJson } from '../security.js';
import { config } from '../config.js';

export const KIND = 'document';
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 90;
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const DONE = {
  'request-signature': 'Signature link created. Copy it now; it is shown once and is never emailed or texted.',
  'cancel-signature': 'Signature request canceled.',
  'sign-as-me': 'Signed.',
  'email-signature': 'Signing link emailed (queued; nothing goes out while Outbound email is off in Settings).', // Roofr L5: src/field/doc-send.js
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---- tokens ----
export const newToken = () => crypto.randomBytes(32).toString('base64url');
// Sign requests were hashed from the start (the first 32 hex characters of the token's SHA-256), so they need no 253 backfill.
export const tokenKey = token => hashToken(token).slice(0, 32);
export const signUrl = token => `${config.appUrl}/sign/${token}`;

// pending | signed | canceled | expired (expired is computed: a pending row past expires_at).
function statusOf(r) {
  if (r.status !== 'pending') return r.status;
  return Number(r.is_expired) ? 'expired' : 'pending';
}
const REQ_COLS = 'r.*, (r.expires_at IS NOT NULL AND r.expires_at < NOW()) AS is_expired';

async function needPermission(scope, permission, what) {
  if (!(await team.can(scope, permission))) fail(403, `${what} needs the "${permission}" permission. Ask the workspace owner to change your role on Team.`);
}
async function lockDocument(db, scope, id) {
  const d = await db.get('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  if (d.job_id != null) await team.requireJobAccess(scope, d.job_id, 'Document not found'); // r11: assigned-only roles
  if (!docs.canRead({ role: scope.role }, d)) fail(403, 'Only the owner can use an owner-only document');
  if (d.archived_at) fail(409, 'This document is archived.');
  return d;
}
async function roleOf(scope) {
  if (scope.role) return scope.role;
  const u = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  return u?.role || null;
}
// sha256 of the bytes as they are now (local cache, else Drive). 503 when the file is nowhere yet.
async function documentHash(doc) {
  const bytes = await docs.documentBytes(doc);
  if (!bytes) fail(503, 'The file is not available right now, so it cannot be signed. Try again shortly.');
  return files.sha256(bytes);
}

// ---- owner actions ----
// The owner (or a role with documents.edit) creates a link for one signer. Returns the token once; it is not stored.
export async function requestSignature(scope, input) {
  await needPermission(scope, 'documents.edit', 'Requesting a signature');
  const role = await roleOf(scope);
  const name = str(input.signer_name, { max: 120, min: 2, label: 'Signer name' });
  const email = str(input.signer_email, { max: 191, label: 'Signer email' });
  if (email && !EMAIL.test(email)) fail(400, 'Signer email does not look like an email address');
  const days = input.expires_days == null || input.expires_days === '' ? DEFAULT_DAYS : Number(input.expires_days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) fail(400, `Expiry must be 1 to ${MAX_DAYS} days`);
  const token = newToken();
  return tx(async db => {
    const d = await lockDocument(db, { ...scope, role }, input.document_id);
    const r = await db.run(`INSERT INTO field_document_sign_requests (workspace_id, project_id, document_id, token, signer_name, signer_email, status, expires_at, created_by)
      VALUES (?,?,?,?,?,?,'pending', DATE_ADD(NOW(), INTERVAL ? DAY), ?)`, [scope.workspaceId, scope.projectId, d.id, tokenKey(token), name, email, days, scope.userId ?? null]);
    await writeLog(db, scope, d.job_id, KIND, `Signature requested on "${d.name}" from ${name}${email ? ` <${email}>` : ''} (link expires in ${days} day${days === 1 ? '' : 's'}; not sent, copied by hand)`, { source: 'app' });
    await emitEvent(db, scope, 'documents_contracts', { contactId: null, jobId: d.job_id ?? null }, { status: 'sent', document_type: 'document', document_id: Number(d.id), name: d.name });
    return { id: Number(r.insertId), document_id: d.id, job_id: d.job_id, signer_name: name, signer_email: email, expires_days: days, token, url: signUrl(token) };
  });
}
export async function cancelSignature(scope, input) {
  await needPermission(scope, 'documents.edit', 'Canceling a signature request');
  const role = await roleOf(scope);
  return tx(async db => {
    const r = await db.get('SELECT * FROM field_document_sign_requests WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.request_id, 'Signature request'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Signature request not found');
    const d = await lockDocument(db, { ...scope, role }, r.document_id);
    if (r.status === 'signed') fail(409, 'This request is already signed.');
    if (r.status === 'canceled') return { id: Number(r.id), document_id: d.id, job_id: d.job_id, status: 'canceled' };
    await db.run("UPDATE field_document_sign_requests SET status='canceled' WHERE id=?", [r.id]);
    await writeLog(db, scope, d.job_id, KIND, `Signature request on "${d.name}" for ${r.signer_name} canceled`, { source: 'app' });
    return { id: Number(r.id), document_id: d.id, job_id: d.job_id, status: 'canceled' };
  });
}
// Fill & Sign: the logged-in user signs a document in the app. input.png is the canvas data URL.
export async function signAsMe(scope, input) {
  await needPermission(scope, 'documents.view', 'Signing a document');
  if (!truthy(input.agree)) fail(400, 'Tick "I agree" to sign.');
  const me = await one('SELECT id, name, email, role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!me) fail(403, 'Unknown user');
  const typed = str(input.typed_name || me.name || me.email, { max: 120, min: 2, label: 'Typed name' });
  const png = parseSignaturePng(input.png);
  const role = scope.role || me.role;
  const peek = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.document_id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Document not found');
  if (peek.job_id != null) await team.requireJobAccess(scope, peek.job_id, 'Document not found'); // r11
  const hash = await documentHash(peek);
  return tx(async db => {
    const d = await lockDocument(db, { ...scope, role }, peek.id);
    if (d.sha256 !== peek.sha256) fail(409, 'The document changed while you were signing. Reload and sign again.');
    const sig = await signDocument(scope, { kind: KIND, document_id: d.id, signer: { name: typed, email: me.email, ip: input.ip, user_agent: input.user_agent }, png, hash, strokes: input.strokes }, db); // 117: pen strokes
    const signedCopy = await afterSigned(db, scope, d, { png, typedName: typed }); // L6
    await writeLog(db, scope, d.job_id, KIND, `Signed by ${typed} (in the app) on "${d.name}"`, { source: 'app' });
    await emitEvent(db, scope, 'documents_contracts', { contactId: null, jobId: d.job_id ?? null }, { status: 'signed', document_type: 'document', document_id: Number(d.id), name: d.name });
    return { id: d.id, document_id: d.id, job_id: d.job_id, signature_id: sig.id, signed_at: sig.signed_at, sha256: hash, signed_document_id: signedCopy };
  });
}
const truthy = v => v === true || v === 'on' || v === '1' || v === 'true' || v === 'yes';

// ---- owner view data ----
// Per document: its requests (newest first, status computed) and its signatures (with the request that produced
// each, when any). Adds doc.signing to every row in place.
export async function attachSigning(scope, documents) {
  if (!documents?.length) return documents;
  const ids = documents.map(d => Number(d.id));
  const marks = ids.map(() => '?').join(',');
  const [reqs, sigs] = await Promise.all([
    q(`SELECT ${REQ_COLS} FROM field_document_sign_requests r WHERE r.workspace_id=? AND r.project_id=? AND r.document_id IN (${marks}) ORDER BY r.id DESC`, [scope.workspaceId, scope.projectId, ...ids]),
    q(`SELECT s.id, s.document_id, s.signer_name, s.signer_email, s.sha256, s.signed_at FROM field_signatures s WHERE s.workspace_id=? AND s.project_id=? AND s.kind=? AND s.document_id IN (${marks}) ORDER BY s.id`, [scope.workspaceId, scope.projectId, KIND, ...ids]),
  ]);
  const by = new Map(ids.map(id => [id, { requests: [], signatures: [] }]));
  for (const r of reqs) {
    by.get(Number(r.document_id))?.requests.push({ id: Number(r.id), signer_name: r.signer_name, signer_email: r.signer_email, status: statusOf(r), expires_on: day(r.expires_at), signed_signature_id: r.signed_signature_id == null ? null : Number(r.signed_signature_id), created_on: day(r.created_at) });
  }
  for (const s of sigs) {
    const b = by.get(Number(s.document_id)); if (!b) continue;
    b.signatures.push({ id: Number(s.id), signer_name: s.signer_name, signer_email: s.signer_email, sha256: s.sha256, signed_on: day(s.signed_at), png_url: `/field/documents/signatures/${Number(s.id)}/png`, current: s.sha256 === docs_sha(documents, s.document_id) });
  }
  for (const d of documents) d.signing = by.get(Number(d.id)) || { requests: [], signatures: [] };
  return documents;
}
const docs_sha = (rows, id) => rows.find(d => Number(d.id) === Number(id))?.sha256;
const day = v => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

// ---- public link ----
// The request behind a token with its document, or null. Never trusts anything but the hashed token.
export async function findRequest(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  const r = await one(`SELECT ${REQ_COLS} FROM field_document_sign_requests r WHERE r.token=?`, [tokenKey(token)]);
  if (!r) return null;
  const d = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [r.document_id, r.workspace_id, r.project_id]);
  if (!d) return null;
  return { request: { ...r, state: d.archived_at && statusOf(r) === 'pending' ? 'unavailable' : statusOf(r) }, document: d };
}
// The public POST: validates the state under a row lock, hashes the bytes, stores the signature, closes the request.
export async function signPublic(token, input) {
  const found = await findRequest(token);
  if (!found) fail(404, 'This signing link is not valid.');
  if (!truthy(input.agree)) fail(400, 'Tick "I agree" to sign.');
  const typed = str(input.typed_name, { max: 120, min: 2, label: 'Typed name' });
  const png = parseSignaturePng(input.png);
  const scope = { workspaceId: found.request.workspace_id, projectId: found.request.project_id, userId: null };
  const hash = await documentHash(found.document);
  return tx(async db => {
    const r = await db.get(`SELECT ${REQ_COLS} FROM field_document_sign_requests r WHERE r.id=? FOR UPDATE`, [found.request.id]);
    const d = await db.get('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [r.document_id, scope.workspaceId, scope.projectId]);
    const state = statusOf(r);
    if (state === 'signed') fail(409, 'This document has already been signed with this link.');
    if (state === 'canceled') fail(410, 'This signing request was canceled.');
    if (state === 'expired') fail(410, 'This signing link has expired.');
    if (!d || d.archived_at) fail(410, 'This document is no longer available.');
    if (d.sha256 !== found.document.sha256) fail(409, 'The document changed while you were signing. Reload the page and sign again.');
    const sig = await signDocument(scope, { kind: KIND, document_id: d.id, signer: { name: typed, email: r.signer_email || null, ip: input.ip, user_agent: input.user_agent }, png, hash, strokes: input.strokes }, db); // 117: pen strokes
    await db.run("UPDATE field_document_sign_requests SET status='signed', signed_signature_id=?, signed_at=NOW(3) WHERE id=?", [sig.id, r.id]);
    const signedCopy = await afterSigned(db, scope, d, { png, typedName: typed }); // L6
    await writeLog(db, scope, d.job_id, KIND, `Signed by ${typed}${typed.toLowerCase() !== String(r.signer_name).toLowerCase() ? ` (requested for ${r.signer_name})` : ''} on "${d.name}" via the signing link`, { source: 'app' });
    await emitEvent(db, scope, 'documents_contracts', { contactId: null, jobId: d.job_id ?? null }, { status: 'signed', document_type: 'document', document_id: Number(d.id), name: d.name });
    return { request_id: Number(r.id), document_id: d.id, signature_id: sig.id, signed_at: sig.signed_at, sha256: hash, signed_document_id: signedCopy };
  });
}

// ---- routes ----
// GET/POST /sign/:token (public, layout-public, rate limited per IP like /b and /d), GET /sign/:token/file (the preview
// bytes while the link is open), GET /field/documents/signatures/:id/png (authenticated signature image).
export async function signingRoutes(app) {
  const view = (reply, data) => reply.view('public/sign.ejs', { customerDoc: true, title: data.document ? `Sign ${data.document.name}` : 'Signing link', mode: 'page', error: null, done: null, state: null, request: null, document: null, token: '', values: {}, ...data }, { layout: 'layout-public.ejs' });
  const shape = (f, token) => ({
    request: { signer_name: f.request.signer_name, expires_on: day(f.request.expires_at) },
    document: { name: f.document.name, mime: f.document.mime, inline: files.canInline(f.document.mime), image: /^image\//.test(f.document.mime), size_label: docs.sizeLabel(f.document.size_bytes) },
    state: f.request.state, token,
  });
  const CODES = { signed: 409, canceled: 410, expired: 410, unavailable: 410 };

  app.get('/sign/:token', async (req, reply) => {
    if (!await consumeRateLimit(`doc-sign-view:${req.ip}`, { limit: 120, seconds: 900 })) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    const f = await findRequest(req.params.token);
    if (!f) { reply.code(404); return wantsJson(req) ? { error: 'Signing link unavailable' } : view(reply, { state: 'invalid' }); }
    const data = shape(f, req.params.token);
    if (CODES[data.state]) reply.code(CODES[data.state]);
    if (wantsJson(req)) return { state: data.state, document: data.document.name, signer_name: data.request.signer_name, expires_on: data.request.expires_on };
    return view(reply, data);
  });

  app.get('/sign/:token/file', async (req, reply) => {
    if (!await consumeRateLimit(`doc-sign-view:${req.ip}`, { limit: 120, seconds: 900 })) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    const f = await findRequest(req.params.token);
    if (!f) return reply.code(404).send({ error: 'not_found' });
    if (f.request.state !== 'pending') return reply.code(CODES[f.request.state] || 410).send({ error: f.request.state });
    let bytes;
    try { bytes = await docs.documentBytes(f.document); } catch { bytes = null; }
    if (!bytes) return reply.code(503).send({ error: 'file_unavailable' });
    const inline = files.canInline(f.document.mime) && req.query.download !== '1';
    reply.header('Content-Type', f.document.mime);
    reply.header('Content-Length', String(bytes.length));
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${files.safeName(f.document.name)}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(bytes);
  });

  app.post('/sign/:token', async (req, reply) => {
    if (!await consumeRateLimit(`doc-sign:${req.ip}`, { limit: 20, seconds: 900 })) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    const f = await findRequest(req.params.token);
    if (!f) { reply.code(404); return json ? { error: 'Signing link unavailable' } : view(reply, { state: 'invalid' }); }
    const b = req.body || {};
    try {
      const out = await signPublic(req.params.token, { typed_name: b.typed_name, agree: b.agree, png: b.png, strokes: b.strokes, ip: req.ip, user_agent: req.headers['user-agent'] });
      if (json) return { signed: true, signed_at: out.signed_at, sha256: out.sha256 };
      return view(reply, { ...shape(f, req.params.token), state: 'signed', done: { name: String(b.typed_name || '').trim(), sha256: out.sha256 } });
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'public document signing failed'); return reply.code(500).send({ error: 'server_error', message: 'Your signature could not be saved. Please try again.' }); }
      reply.code(e.statusCode);
      if (json) return { error: e.message };
      const fresh = (await findRequest(req.params.token)) || f;
      return view(reply, { ...shape(fresh, req.params.token), error: e.message, values: { typed_name: b.typed_name } });
    }
  });

  app.get('/field/documents/signatures/:id/png', { config: { permission: 'read' } }, async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const id = Number(req.params.id);
    const s = Number.isInteger(id) && id > 0 ? await one('SELECT id, workspace_id, project_id, kind, document_id FROM field_signatures WHERE id=? AND workspace_id=?', [id, req.auth.workspace.id]) : null;
    if (!s) return reply.code(404).send({ error: 'not_found' });
    if (s.document_id != null) {
      const d = await one('SELECT access, job_id FROM field_documents WHERE id=? AND workspace_id=?', [s.document_id, req.auth.workspace.id]);
      if (d && !docs.canRead(req.auth.user, d)) return reply.code(403).send({ error: 'owner_only' });
      // r11: a document signature on a job an assigned-only role may not see is a 404 (src/field/job-access.js).
      if (d && s.kind === KIND && d.job_id != null && !(await team.canSeeJob({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id }, d.job_id))) return reply.code(404).send({ error: 'not_found' });
      // field-permissions-enforce (2026-10-04): a document's signature image needs documents.view, like the download.
      if (!(await team.can({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id }, 'documents.view'))) return reply.code(403).send({ error: 'forbidden', message: team.denied('documents.view', 'Document signatures').message });
    }
    const png = await readSignaturePng({ workspaceId: s.workspace_id, projectId: s.project_id }, s.id);
    if (!png) return reply.code(404).send({ error: 'not_found' });
    reply.header('Content-Type', 'image/png');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(png);
  });
}

// ---- tool-page glue ----
// Wraps field/job and field/documents (registered in src/tools/field.js) so the three actions run here and every
// documents table row carries doc.signing. request-signature renders in place (no redirect) so the link shows once.
export const ACTIONS = { 'request-signature': requestSignature, 'cancel-signature': cancelSignature, 'sign-as-me': signAsMe,
  'email-signature': async (scope, input) => (await import('./doc-send.js')).emailSignatureRequest(scope, input), // Roofr L5: send the link by email, only on the click, behind the Outbound email switch
};
export function installSigningTools({ registerTool, getTool }) {
  const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
  const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
  const keep = (qy, keys) => Object.fromEntries(keys.filter(k => qy[k] != null && qy[k] !== '').map(k => [k, String(qy[k])]));
  const wrap = (key, { keys, back, rowsOf, gate }) => {
    const prev = getTool(key)?.handler;
    if (!prev) return;
    registerTool(key, async (ctx) => {
      const qy = ctx.req.query; const action = ctx.req.method === 'POST' ? String(qy.action || '') : '';
      if (!ctx.project || !ACTIONS[action]) { const vm = await prev(ctx); await decorate(ctx, vm, rowsOf); return vm; }
      const s = scopeOf(ctx);
      if (gate && !(await team.can(s, gate))) return team.denied(gate, 'This page');
      let done;
      try { done = { action, result: await ACTIONS[action](s, { ...qy, ip: ctx.req.ip, user_agent: ctx.req.headers?.['user-agent'] }) }; }
      catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
      const query = keep(qy, keys);
      if (key === 'field/job') {
        if (!query.job && (qy.job_id || done.result?.job_id)) query.job = String(qy.job_id || done.result.job_id);
        query.tab = 'documents';
      }
      const vm = await prev(asGet(ctx, { ...query, project: String(ctx.project.id) }));
      await decorate(ctx, vm, rowsOf);
      if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; return vm; }
      vm.result = done.result; vm.flash = DONE[action];
      if (action === 'request-signature') {
        // Shown once: only in this response, on the row it belongs to. The database keeps a hash, not the token.
        const row = (rowsOf(vm) || []).find(d => Number(d.id) === Number(done.result.document_id));
        if (row?.signing) row.signing.new_link = { url: done.result.url, signer_name: done.result.signer_name, request_id: done.result.id };
        vm.extra = { ...(vm.extra || {}), sign_link: { url: done.result.url, signer_name: done.result.signer_name, document_id: done.result.document_id } };
      } else if (action === 'email-signature' && done.result?.preview) {
        const prow = (rowsOf(vm) || []).find(d => Number(d.id) === Number(qy.document_id));
        if (prow?.signing) prow.signing.email_preview = done.result; // Preview: shown on the document's row, nothing was sent or made
        vm.flash = 'Preview below. Nothing was sent and no signature request was made.';
      } else vm.redirect = `${back}?${new URLSearchParams({ ...query, project: String(ctx.project.id), saved: action })}`;
      return vm;
    }, { cost: 'local' });
  };
  async function decorate(ctx, vm, rowsOf) {
    const rows = vm?.state === 'ok' ? rowsOf(vm) : null;
    if (!rows?.length) return;
    await attachSigning(scopeOf(ctx), rows);
    const canRequest = await team.can(scopeOf(ctx), 'documents.edit');
    for (const d of rows) d.signing.can_request = canRequest;
    if (canRequest) { // Roofr L5: the Send by email form's template picker and the job's files (one lookup per job)
      const dlg = await import('./send-dialog.js');
      const templates = await dlg.templateChoices(scopeOf(ctx), 'pdf_signer').catch(() => []);
      const byJob = new Map();
      for (const d of rows) {
        if (d.job_id != null && !byJob.has(Number(d.job_id))) byJob.set(Number(d.job_id), await dlg.attachableFiles(scopeOf(ctx), { jobId: Number(d.job_id) }).catch(() => []));
        d.signing.dialog = { templates, files: d.job_id != null ? byJob.get(Number(d.job_id)) : [] };
      }
    }
  }
  wrap('field/job', { keys: ['job', 'tab', 'folder', 'archived'], back: '/field/job', rowsOf: vm => vm.extra?.documents?.documents, gate: 'jobs.view' });
  wrap('field/documents', { keys: ['search', 'folder', 'archived', 'job'], back: '/field/documents', rowsOf: vm => vm.extra?.documents });
}
