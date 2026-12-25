// Public plan upload link: GET /api/v1/field/upload/<token> (a one-file form) and POST (the file). The signed token in the path is the
// only credential (src/field/plan-upload-link.js). It is verified by planUploadGate, which src/app.js runs BEFORE the multipart body is
// buffered: a bad, expired, rate-limited or revoked link drains the request and answers 401/410/429/403/404 without reading the file.
// The upload then runs as the user who made the link (their role, jobs.edit, documents.edit, job visibility), through addPlanPdf.
// The token is never logged: the request logger redacts the path (redactUrl in src/app.js) and nothing here writes it anywhere.
import crypto from 'node:crypto';
import { consumeRateLimit } from '../security.js';
import { maxBytes } from '../field/files.js';
import { addPlanPdf } from '../field/plan-intake.js';
import { uploadLinkToken, verifyUploadToken, resolveUploadClaims, UPLOAD_LINK_RATE } from '../field/plan-upload-link.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const wantsHtml = (req) => /text\/html/.test(String(req.headers.accept || '')) && !/application\/json/.test(String(req.headers.accept || ''));
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');

// preValidation step: true when it answered (the caller returns reply), false to go on and buffer the body. Only POSTs to an upload link.
export async function planUploadGate(req, reply, drain) {
  try { return await gate(req, reply, drain); } catch (e) {
    req.log.error({ err: e }, "plan upload gate failed"); // never the token
    drain(req); reply.code(500).header("Cache-Control", "no-store").send({ error: "internal_error", message: "The upload could not be checked. Try again." }); return true;
  }
}
async function gate(req, reply, drain) {
  if (req.method !== 'POST') return false;
  const token = uploadLinkToken(req.url);
  if (!token) return false;
  // A browser (Accept text/html) gets a small result page with the same words; any other client gets JSON.
  const stop = (status, error, message, extra = {}) => {
    drain(req);
    if (wantsHtml(req)) html(reply, status, 'Upload a plan', `<h1>Not uploaded</h1><p>${esc(message)}</p>`);
    else reply.code(status).header('Cache-Control', 'no-store').send({ error, message, ...extra });
    return true;
  };
  const v = verifyUploadToken(token);
  if (!v.ok) return stop(v.status, v.error, v.status === 410 ? 'This upload link has expired. Ask for a new one.' : 'This upload link is not valid.');
  if (!(await consumeRateLimit(`plan-upload:${tokenHash(token)}`, UPLOAD_LINK_RATE))) { reply.header('Retry-After', String(UPLOAD_LINK_RATE.seconds)); return stop(429, 'rate_limited', 'Too many uploads with this link. Wait a few minutes or ask for a new link.'); }
  // A body with no declared length (Transfer-Encoding: chunked) cannot be size-checked up front: refuse it before reading anything.
  const declared = Number(req.headers['content-length']);
  if (req.headers['content-length'] === undefined || !Number.isFinite(declared) || declared < 0) return stop(411, 'length_required', 'Send a Content-Length (curl -F does). Chunked uploads are not accepted on an upload link.');
  if (declared > maxBytes() + 256 * 1024) return stop(413, 'too_large', `The file is larger than ${maxBytes() / 1048576} MB.`);
  const r = await resolveUploadClaims(v.claims);
  if (!r.ok) return stop(r.status, r.error, r.message);
  req.planUpload = r;
  req.multipartLimits = { files: 1, fields: 5, parts: 6, fieldSize: 4096 }; // one PDF, a few small fields (the browser form adds _csrf); read by bufferMultipart
  return false;
}

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}h1{font-size:1.25rem}button{font:inherit;padding:.5rem 1rem}.note{color:#555;font-size:.9rem}dt{font-weight:600}</style></head><body>${body}</body></html>`;

const html = (reply, status, title, body) => reply.code(status).header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', CSP).header('X-Robots-Tag', 'noindex').send(page(title, body));

export default async function planUploadLinkRoutes(app) {

  app.get('/api/v1/field/upload/:token', async (req, reply) => {
    const token = uploadLinkToken(req.url);
    const v = token ? verifyUploadToken(token) : { ok: false, status: 401 };
    if (!v.ok) return html(reply, v.status, 'Upload link', `<h1>${v.status === 410 ? 'This link has expired' : 'This link is not valid'}</h1><p>Ask for a new upload link.</p>`);
    const r = await resolveUploadClaims(v.claims);
    if (!r.ok) return html(reply, r.status === 403 ? 403 : r.status === 409 ? 409 : r.status === 404 ? 404 : 401, 'Upload link', `<h1>This link cannot be used</h1><p>${esc(r.message)}</p>`);
    const mb = maxBytes() / 1048576;
    return html(reply, 200, 'Upload a plan', `<h1>Upload a plan PDF${r.job.job_code ? ` to job ${esc(r.job.job_code)}` : ''}</h1>
<form method="post" enctype="multipart/form-data" action="${esc(`/api/v1/field/upload/${token}`)}">
<p><input type="file" name="file" accept="application/pdf,.pdf" required></p>
<p><button type="submit">Upload plan</button></p></form>
<p class="note">PDF only, up to ${esc(mb)} MB. The plan opens as a takeoff and its sheets are prepared; the AI app reads them from there. This link works for 30 minutes and only for this job.</p>`);
  });

  app.post('/api/v1/field/upload/:token', async (req, reply) => {
    const r = req.planUpload;
    if (!r) return reply.code(401).send({ error: 'invalid_token', message: 'This upload link is not valid.' }); // the gate always sets it; belt and braces
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const part = Array.isArray(b.file) ? null : b.file;
    const html_ = wantsHtml(req);
    const refuse = (status, error, message) => (html_ ? html(reply, status, 'Upload a plan', `<h1>Not uploaded</h1><p>${esc(message)}</p><p><a href="">Try again</a></p>`) : reply.code(status).header('Cache-Control', 'no-store').send({ error, message }));
    if (!part) return refuse(400, 'bad_request', 'Send the PDF as a multipart/form-data file field named "file".');
    try {
      const out = await addPlanPdf(r.scope, { job_id: r.job.id, part, open_plan: true });
      if (html_) {
        return html(reply, 200, 'Plan uploaded', `<h1>Plan uploaded</h1><dl><dt>Job</dt><dd>${esc(r.job.job_code || r.job.id)}</dd><dt>Plan</dt><dd>${esc(out.name)}</dd><dt>Sheets</dt><dd>${esc(out.pages)}</dd><dt>Plan id (measure_id)</dt><dd>${esc(out.measure_id)}</dd></dl><p class="note">The sheets are being prepared, about one a minute. Tell the AI app the upload is done; it can read the plan from here.</p>`);
      }
      return reply.code(out.deduped ? 200 : 201).header('Cache-Control', 'no-store').send(out);
    } catch (e) {
      const status = Number(e?.statusCode);
      if (e?.crm && status >= 400 && status < 500) return refuse(status, status === 413 ? 'too_large' : status === 415 ? 'unsupported_media_type' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'bad_request', e.message);
      req.log.error({ err: e }, 'plan upload link failed'); // the log line carries the error, never the token
      return refuse(500, 'internal_error', 'The upload failed. Try again.');
    }
  });
}

// bufferMultipart threw a 4xx on an upload link (a file over FILE_MAX_MB, too many parts, a malformed body). A browser gets the escaped
// result page, any other client JSON with the same words. Called by src/app.js's preValidation; other routes keep Fastify's own error.
export function refuseBuffered(req, reply, e) {
  const status = Number(e?.statusCode) || 400;
  const message = status === 413 && /too large/i.test(String(e.message)) ? `The file is larger than ${maxBytes() / 1048576} MB.` : status === 413 ? 'The upload has too many parts.' : 'The upload could not be read. Send multipart/form-data with one PDF in the field "file".';
  const error = status === 413 ? 'too_large' : status === 415 ? 'unsupported_media_type' : 'bad_request';
  if (wantsHtml(req)) html(reply, status, 'Upload a plan', `<h1>Not uploaded</h1><p>${esc(message)}</p>`);
  else reply.code(status).header('Cache-Control', 'no-store').send({ error, message });
  return reply;
}
