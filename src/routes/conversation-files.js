// Conversation files (W2.1): a signed-in download of a message attachment, the signed public link a text provider fetches, and the
// signed upload link API clients PUT bytes to (initiate and complete go through the tool route /api/v1/tools/crm/conversations).
//   GET /crm/conversations/file/:id        session; the file's conversation must be one this login may see (404 otherwise)
//   GET /cf/<id>.<exp>.<mac>               public, signed for that one file, 30 days; used for MMS and WhatsApp media links
//   PUT /api/v1/conversations/upload/<id>.<exp>.<mac>   public, signed for that one pending upload, 15 minutes; raw bytes, never more than announced
import { consumeRateLimit } from '../security.js';
import { one } from '../db.js';
import { maxBytes, safeName, canInline } from '../field/files.js';
import { openMessageFile, openPublicFile, receiveUpload } from '../crm/inbox-w21.js';

const TOKEN = '\\d{1,15}\\.\\d{9,12}\\.[A-Za-z0-9_-]{43}';
const send = (reply, f, { inline = false } = {}) => reply
  .header('Content-Type', f.mime).header('Content-Length', String(f.bytes.length))
  .header('Content-Disposition', `${inline && canInline(f.mime) ? 'inline' : 'attachment'}; filename="${safeName(f.name)}"`)
  .header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox").send(f.bytes);

export default async function conversationFileRoutes(app) {
  app.get('/crm/conversations/file/:id', { config: { permission: 'read' } }, async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const id = Number(req.params.id);
    const row = Number.isSafeInteger(id) && id > 0 ? await one('SELECT project_id FROM crm_message_files WHERE id=? AND workspace_id=?', [id, req.auth.workspace.id]) : null;
    if (!row || (req.query.project && Number(req.query.project) !== Number(row.project_id))) return reply.code(404).send({ error: 'not_found', message: 'File not found' }); // W2.2: a file belongs to its own project only
    try {
      const f = await openMessageFile({ workspaceId: req.auth.workspace.id, projectId: row.project_id, userId: req.auth.user.id, role: req.auth.user.role }, id);
      return send(reply.header('Cache-Control', 'private, no-store'), f, { inline: req.query.inline === '1' });
    } catch (e) {
      if (e.crm) return reply.code(e.statusCode || 400).send({ error: 'not_found', message: e.message });
      throw e;
    }
  });

  app.get('/cf/:token', async (req, reply) => {
    if (!await consumeRateLimit(`cf:${req.ip}`, { limit: 120, seconds: 60 })) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    const r = await openPublicFile(String(req.params.token || ''));
    if (r.status !== 200) return reply.code(r.status === 410 ? 410 : 404).send({ error: r.status === 410 ? 'link_expired' : 'not_found' });
    return send(reply.header('Cache-Control', 'private, max-age=600'), r, { inline: true });
  });

  // The raw-bytes parser lives in its own scope so the rest of the app keeps its JSON-only parsing.
  await app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: maxBytes() + 1024 }, (_req, body, done) => done(null, body));
    scope.put('/api/v1/conversations/upload/:token', { bodyLimit: maxBytes() + 1024 }, async (req, reply) => {
      if (!new RegExp(`^${TOKEN}$`).test(String(req.params.token || ''))) return reply.code(401).send({ error: 'invalid_link' });
      if (!await consumeRateLimit(`conv-upload:${req.ip}`, { limit: 60, seconds: 60 })) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
      try {
        const r = await receiveUpload(req.params.token, req.body);
        return reply.code(r.status).header('Cache-Control', 'no-store').send(r.body);
      } catch (e) {
        if (e.crm) return reply.code(e.statusCode || 400).send({ error: e.message });
        req.log.error({ err: e }, 'conversation upload failed'); // never the token
        return reply.code(500).send({ error: 'upload_failed' });
      }
    });
  });
}
