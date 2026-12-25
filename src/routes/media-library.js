// GHL parity W5.6 (CRM_MEDIA_LIBRARY): the media library's file download for a signed-in person, and the public share link /m/<token>
// (GET the page, GET one file, POST a client upload). Registered only when the flag is on (src/app.js); security.js lets the three
// public paths through without a session only when the flag is on. The 32-hex token is the credential: a wrong token and a revoked one
// get the same 404 page. Every route is rate limited per address before the token is looked at.
import { consumeRateLimit } from '../security.js';
import { ownedProject } from '../connections.js';
import { hasApp, APP_LABELS } from '../entitlements.js';
import { config } from '../config.js';
import { hashToken } from '../util/token-hash.js';
import * as ml from '../crm/media-library.js';
import * as files from '../field/files.js';
import * as mp from '../crm/media-plus.js';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const NOT_AVAILABLE = 'This link is not available. It may have been turned off, or the address may be wrong.';
// The only notices the public page shows, chosen by a code in ?err=. Any other value is ignored.
const UPLOAD_ERRORS = { type: 'That file type is not allowed here. Send a photo, a PDF, a Word or Excel file in its current format, a video or audio file.', size: 'That file is too large.', empty: 'That file is empty.', limit: 'This link has reached its upload limit.', full: 'This link has no room left for that file.', off: 'Uploads are not turned on for this link.', nofile: 'Choose a file first.', other: 'The file could not be sent. Try again.' };
const codeOf = (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(UPLOAD_ERRORS, v) ? v : '');
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const ACCEPT = ml.CLIENT_EXTS.map((e) => `.${e}`).join(',');

// The public page: plain HTML, no script, so it works framed or in a plain browser.
export function sharePage(share, items, { token, done = false, err = '' } = {}) {
  const viewOnly = Number(share.view_only) === 1; // lane L: a view-only link names its files and shows images; it offers no download address
  const list = items.length
    ? `<ul class="files">${items.map((f) => `<li>${ml.isInlineMime(f.mime) ? `<img src="/m/${esc(token)}/file/${esc(f.id)}?inline=1" alt="" loading="lazy">` : ''}${viewOnly ? `<strong>${esc(f.filename)}</strong>` : `<a href="/m/${esc(token)}/file/${esc(f.id)}">${esc(f.filename)}</a>`} <span>${esc(f.kind)} · ${esc(sizeText(Number(f.bytes)))}</span></li>`).join('')}</ul>`
    : '<p>No files are shared on this link yet.</p>';
  const form = share.allow_upload
    ? `<section><h2>Send us a file</h2>
        <form method="post" action="/m/${esc(token)}/upload" enctype="multipart/form-data">
          <label>File<input type="file" name="file" required accept="${esc(ACCEPT)}"></label>
          <label>Your name<input name="name" maxlength="120" autocomplete="name"></label>
          <label>Note<textarea name="note" maxlength="500" rows="3"></textarea></label>
          <button type="submit">Send file</button>
        </form></section>`
    : '';
  const notice = done ? '<p class="ok" role="status">Thank you. Your file was sent.</p>' : (codeOf(err) ? `<p class="err" role="alert">${esc(UPLOAD_ERRORS[err])}</p>` : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title>${esc(share.label || 'Shared files')}</title>
<style>body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1b1f24;background:#fff}main{max-width:720px;margin:0 auto;padding:16px}
h1{font-size:1.5rem;margin:.2em 0}h2{font-size:1.15rem;margin:1.2em 0 .4em}ul.files{list-style:none;padding:0;margin:0}ul.files li{padding:10px 0;border-bottom:1px solid #e3e7ea}
ul.files img{display:block;max-width:100%;height:auto;margin-bottom:6px;border-radius:6px}ul.files span{color:#4a5560;font-size:.9em}a{color:#1f5fbf}
form{display:grid;gap:10px}label{display:grid;gap:4px;font-weight:600}input,textarea{font:inherit;padding:8px;border:1px solid #b9c1c8;border-radius:6px;min-height:40px}
button{font:inherit;font-weight:600;padding:10px 14px;border:0;border-radius:6px;background:#1f5fbf;color:#fff;min-height:44px;cursor:pointer;justify-self:start}
.ok{background:#e8f6ec;padding:8px 12px;border-radius:6px}.err{background:#fde8e8;padding:8px 12px;border-radius:6px}</style></head>
<body><main>
<h1>${esc(share.label || 'Shared files')}</h1>
${notice}
${list}
${form}
</main></body></html>`;
}

const unavailable = (reply) => reply.code(404).type('text/html; charset=utf-8').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link not available</title></head><body><main style="font-family:system-ui;max-width:640px;margin:0 auto;padding:16px"><h1>Link not available</h1><p>${esc(NOT_AVAILABLE)}</p></main></body></html>`);
const tooMany = (reply) => reply.code(429).header('Retry-After', '900').type('text/plain').send('Too many requests. Try again later.');

// preValidation gate for POST /m/<token>/upload (the same shape as planUploadGate in plan-upload-link.js), run BEFORE the body is buffered:
// the address and the token are checked first, then the length, so an anonymous large body with a wrong token is never read.
// true = answered (the caller returns reply); false = go on and buffer the body with req.multipartLimits.
const UPLOAD_PATH = /^\/m\/([a-f0-9]{32})\/upload$/;
const HEADROOM = 256 * 1024;
export async function mediaUploadGate(req, reply, drain) {
  const m = UPLOAD_PATH.exec(String(req.url || '').split('?')[0]);
  if (req.method !== 'POST' || !m || !config.crm.mediaLibrary) return false;
  try {
    const token = m[1];
    // Per address and per token, before any database read of the token. A wrong token uses its own bucket and is refused the same way.
    if (!(await consumeRateLimit(`media-upload:${req.ip}`, { limit: 20, seconds: 900 }))) { drain(req); reply.header('Retry-After', '900'); tooMany(reply); return true; }
    if (!(await consumeRateLimit(`media-upload-token:${hashToken(token)}`, { limit: 60, seconds: 900 }))) { drain(req); reply.header('Retry-After', '900'); tooMany(reply); return true; }
    const share = await ml.resolveShare(token);
    if (!share || !share.allow_upload) { drain(req); unavailable(reply); return true; }
    const declared = Number(req.headers['content-length']);
    if (req.headers['content-length'] === undefined || !Number.isFinite(declared) || declared < 0) {
      drain(req); reply.code(411).type('text/plain').send('Send a Content-Length. Chunked uploads are not accepted on a share link.'); return true;
    }
    if (declared > files.maxBytes() + HEADROOM) {
      drain(req); reply.code(413).type('text/plain').send(`The file is larger than ${files.maxBytes() / 1048576} MB.`); return true;
    }
    req.mediaUpload = { share };
    req.multipartLimits = { files: 1, fields: 4, parts: 5, fieldSize: 1024 }; // one file and a name and a note (the form adds _csrf)
    return false;
  } catch (e) {
    req.log.error({ err: e }, 'media upload gate failed'); // never the token
    drain(req);
    reply.code(500).type('text/plain').send('The upload could not be checked. Try again.');
    return true;
  }
}

// One "bytes=a-b" range of a buffer of `size` bytes: {start,end}, null (no or unusable header: send the whole file) or 'bad' (416).
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '') || size < 1) return null;
  let start; let end;
  if (m[1] === '') { const n = Number(m[2]); if (n < 1) return 'bad'; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) return 'bad';
  return { start, end };
}

export default async function mediaLibraryRoutes(app) {
  // Staff: one file of this project's library, as a download (an image may be shown inline).
  app.get('/crm/media-library/file/:id', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!(await hasApp(req.auth, 'crm'))) return reply.code(403).send({ error: 'app_not_enabled', message: `${APP_LABELS.crm} is not enabled for this workspace.` });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    try {
      const f = await ml.readMedia(scope, req.params.id, { includeClient: await ml.canWrite(scope) });
      for (const [k, v] of Object.entries(ml.mediaHeaders(f, { inline: req.query.inline === '1', preview: config.crm.mediaPlus === true }))) reply.header(k, v);
      const range = config.crm.mediaPlus === true ? parseRange(req.headers.range, f.buffer.length) : null;
      if (config.crm.mediaPlus === true) reply.header('Accept-Ranges', 'bytes');
      if (range === 'bad') return reply.code(416).header('Content-Range', `bytes */${f.buffer.length}`).send();
      if (range) { // iOS Safari asks for media in byte ranges
        reply.header('Content-Range', `bytes ${range.start}-${range.end}/${f.buffer.length}`).header('Content-Length', range.end - range.start + 1);
        return reply.code(206).send(f.buffer.subarray(range.start, range.end + 1));
      }
      return reply.send(f.buffer);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  app.get('/m/:token', async (req, reply) => {
    if (!await consumeRateLimit(`media-view:${req.ip}`, { limit: 120, seconds: 900 })) return tooMany(reply);
    const token = String(req.params.token || '');
    const share = await ml.resolveShare(token);
    if (!share) return unavailable(reply);
    const items = await ml.sharedFiles(share);
    await mp.recordAccess(share, null, 'view');
    return reply.type('text/html; charset=utf-8').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex')
      .send(sharePage(share, items, { token, done: req.query?.done === '1', err: codeOf(req.query?.err) }));
  });

  app.get('/m/:token/file/:id', async (req, reply) => {
    if (!await consumeRateLimit(`media-file:${req.ip}`, { limit: 240, seconds: 900 })) return tooMany(reply);
    const share = await ml.resolveShare(String(req.params.token || ''));
    if (!share) return unavailable(reply);
    const f = await ml.sharedFile(share, req.params.id);
    if (!f) return unavailable(reply);
    const inline = req.query?.inline === '1';
    if (Number(share.view_only) === 1 && !(inline && ml.isInlineMime(f.mime))) return unavailable(reply); // view only: images on the page, nothing to download
    await mp.recordAccess(share, Number(req.params.id), inline ? 'open' : 'download');
    for (const [k, v] of Object.entries(ml.mediaHeaders(f, { inline }))) reply.header(k, v);
    return reply.send(f.buffer);
  });

  // A client sends a file. mediaUploadGate (preValidation, src/app.js) has already checked the address, the token, the length and the
  // rate limits, and set the multipart limits; this handler only stores the file.
  app.post('/m/:token/upload', async (req, reply) => {
    const token = String(req.params.token || '');
    const share = req.mediaUpload?.share || await ml.resolveShare(token);
    if (!share) return unavailable(reply);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const part = [].concat(body.file ?? []).find(files.isUpload);
    const first = (v) => (Array.isArray(v) ? v[0] : v);
    const back = (code) => reply.code(303).header('Location', `/m/${encodeURIComponent(token)}${code ? `?err=${code}` : '?done=1'}`).send();
    if (!part) return back('nofile');
    try {
      await ml.clientUpload(share, { filename: part.filename, buffer: part.buffer, uploader_name: first(body.name) ?? '', note: first(body.note) ?? '' });
      return back('');
    } catch (e) {
      if (!e.crm) throw e;
      if (e.statusCode === 404) return unavailable(reply);
      const code = e.statusCode === 429 ? 'limit' : e.code === 'link_full' ? 'full' : e.statusCode === 413 ? (/library/.test(e.message) ? 'other' : 'size') : e.statusCode === 403 ? 'off' : /empty/.test(e.message) ? 'empty' : /not allowed|not a real/.test(e.message) ? 'type' : 'other';
      return back(code);
    }
  });
}
