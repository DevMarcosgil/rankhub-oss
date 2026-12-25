// GHL parity W5.6 (GHL-238, media upload API): /api/v1/crm/media. POST uploads one file to the media library; GET lists its live files.
// Registered inside v1Routes only when CRM_MEDIA_LIBRARY=1 (src/api/v1.js), so key auth, scopes and the per-key rate limit apply.
//   POST multipart, field "file" (curl -F file=@photo.jpg), or JSON {"filename": "...", "content_base64": "..."} (the JSON body
//   limit is 2 MB, so JSON carries about 1.4 MB of file; use multipart for more, up to FILE_MAX_MB).
//   ?project=<id> picks the project (default: the first). A foreign id answers 404. Writes need the write scope; the list needs read.
// The type allow-list, the magic-byte check and the storage are in src/crm/media-library.js. The name a client sends is never a path.
import { hasApp, APP_LABELS } from '../entitlements.js';
import { ownedProject } from '../connections.js';
import * as files from '../field/files.js';
import * as ml from '../crm/media-library.js';

const CODES = { 400: 'bad_request', 403: 'forbidden', 404: 'not_found', 413: 'too_large', 429: 'rate_limited' };

export function mediaApiRoutes(app, { sendError }) {
  const scopeOf = async (req, reply) => {
    if (!(await hasApp(req.auth, 'crm'))) { sendError(reply, 403, 'app_not_enabled', `${APP_LABELS.crm} is not enabled for this workspace. Settings › Apps lists what is on.`); return null; }
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const project = await ownedProject(req.auth.workspace.id, Number(req.query?.project ?? b.project) || null).catch(() => null);
    if (!project) { sendError(reply, 404, 'not_found', 'Project not found in this workspace.'); return null; }
    return { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role, viaApiKey: req.auth.kind === 'api-key' };
  };
  const failWith = (req, reply, e) => {
    const status = Number(e?.statusCode);
    if (e?.crm && status >= 400 && status < 500) return sendError(reply, status, CODES[status] || 'bad_request', e.message);
    req.log.error({ err: e }, 'media request failed');
    return sendError(reply, 500, 'internal_error', 'The media request failed. Try again.');
  };

  app.get('/api/v1/crm/media', async (req, reply) => {
    const scope = await scopeOf(req, reply);
    if (!scope) return reply;
    try { return { files: await ml.listMedia(scope, { kind: String(req.query?.kind || ''), search: String(req.query?.q || ''), folder: String(req.query?.folder || '') }) }; } catch (e) { return failWith(req, reply, e); }
  });

  app.post('/api/v1/crm/media', async (req, reply) => {
    const scope = await scopeOf(req, reply);
    if (!scope) return reply;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const up = [].concat(b.file ?? []).find(files.isUpload);
    try {
      let out;
      if (up) out = await ml.uploadToLibrary(scope, { filename: up.filename, buffer: up.buffer, folderId: [].concat(b.folder_id ?? [])[0] });
      else if (typeof b.content_base64 === 'string' && b.content_base64) out = await ml.uploadToLibrary(scope, { filename: String(b.filename ?? ''), buffer: Buffer.from(b.content_base64, 'base64'), folderId: b.folder_id });
      else return sendError(reply, 400, 'bad_request', 'Send the file as multipart/form-data in a field named "file" (curl -F file=@photo.jpg), or as JSON {"filename", "content_base64"}.');
      return reply.code(201).send(out);
    } catch (e) { return failWith(req, reply, e); }
  });
}
