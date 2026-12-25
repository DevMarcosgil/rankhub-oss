// Log File Analysis upload (SEO lane S5): POST /x/seo/log-upload?project=<id>&name=<file name>
//
// The browser sends the log file itself as the request body (content type application/x-rankhub-log), not as a
// multipart form: the body arrives as a stream, is counted while it is read, unpacked on the fly when it is gzip, and
// folded into counters line by line (src/engines/log-analysis.js). Nothing is buffered whole and nothing is written to
// disk; only the counts are stored (src/engines/log-store.js). The CSRF token travels in the X-CSRF-Token header (the
// app-wide hook in src/security.js), the role needs the "run" permission, and the project must belong to the workspace.
import { one } from '../db.js';
import { analyzeStream, LogLimitError, LIMITS } from '../engines/log-analysis.js';
import { saveImport } from '../engines/log-store.js';

export const LOG_CONTENT_TYPE = 'application/x-rankhub-log';

export default async function seoLogRoutes(app) {
  // Encapsulated: the stream parser exists for this one route only. Hooks added to the root before this plugin was
  // registered (security, auth) still apply here.
  await app.register(async (scope) => {
    scope.addContentTypeParser(LOG_CONTENT_TYPE, (_req, payload, done) => done(null, payload));
    scope.post('/x/seo/log-upload', { config: { permission: 'run' } }, async (req, reply) => {
      const send = (status, body) => reply.code(status).send(body);
      const len = Number(req.headers['content-length']);
      if (Number.isFinite(len) && len > LIMITS.upload) { req.raw.resume(); return send(413, { ok: false, error: `The file is larger than ${Math.round(LIMITS.upload / 1048576)} MB. Compress it (.gz) or split it and upload each part.` }); }
      const projectId = Number(req.query?.project) || 0;
      const project = projectId ? await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [projectId, req.auth.workspace.id]) : null;
      if (!project) { req.raw.resume(); return send(404, { ok: false, error: 'Project not found.' }); }
      try {
        const analysis = await analyzeStream(req.body);
        if (!analysis.lines) return send(400, { ok: false, error: 'The file is empty.' });
        if (!analysis.parsed) return send(400, { ok: false, error: 'No line looked like a combined or nginx access-log line: ip - - [date] "GET /path HTTP/1.1" status bytes "referer" "user agent".' });
        const id = await saveImport({ workspaceId: req.auth.workspace.id, projectId: project.id }, { filename: String(req.query?.name || '').slice(0, 191) || null, userId: req.auth.user?.id ?? null, analysis });
        return send(200, { ok: true, id, lines: analysis.lines, parsed: analysis.parsed, bot: analysis.bot, unparsed: analysis.unparsed, firstDay: analysis.firstDay, lastDay: analysis.lastDay, gzip: analysis.gzip });
      } catch (e) {
        if (e instanceof LogLimitError) { try { req.raw.resume(); } catch { /* closed */ } reply.header('connection', 'close'); return send(413, { ok: false, error: e.message }); }
        throw e;
      }
    });
  });
}
