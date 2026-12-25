// Whole-account data export routes (migration 261, src/account-export.js). Workspace OWNER only, browser session only (an API key
// never exports an account). The page is Settings > Data export (generic /settings/:page in src/app.js, view settings/export.ejs).
//   POST /settings/export                    ask for an export; a background job builds the ZIP
//   POST /settings/export/:id/download       the owner's button: streams the ZIP of a ready export
//   GET  /settings/export/download/:token    the emailed link: the token AND a signed-in owner of the same workspace are both required
// Every refusal looks the same to a stranger (403 for a non-owner, 404 for a bad / expired / other-workspace link). Each request,
// build and download is written to the activity log (crm_activity: account.export.*).
import fs from 'node:fs';
import { consumeRateLimit } from '../security.js';
import { requestExport, readyExport, recordDownload } from '../account-export.js';

export default async function accountExportRoutes(app) {
  const ownerOnly = (req, reply) => {
    if (req.auth?.kind === 'session' && req.auth.user?.role === 'owner') return true;
    reply.code(403).send({ error: 'owner_required', message: 'Only the workspace owner can export the account data.' });
    return false;
  };
  const send = async (req, reply, found, how) => {
    if (!found) return reply.code(404).type('text/plain').send('This export is not available. It may have expired; ask for a new one in Settings > Data export.');
    await recordDownload(req.auth.workspace.id, req.auth.user.id, found.row.id, how);
    const size = fs.statSync(found.file).size;
    const stream = fs.createReadStream(found.file);
    // Fastify's sendStream already ends the response and destroys this payload when the read fails.
    return reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="rankhub-export-${found.row.id}.zip"`)
      .header('Content-Length', String(size)).header('Cache-Control', 'private, no-store').header('X-Robots-Tag', 'noindex, nofollow').send(stream);
  };
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };

  app.post('/settings/export', async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    if (await limited(req, reply, 'export-request', 10)) return reply;
    const r = await requestExport({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id });
    const msg = r.already ? 'An export is already being built. It will appear here when it is ready.' : 'Export started. You will get a notification (and an email when mail is set up) when it is ready.';
    return reply.redirect(`/settings/export?message=${encodeURIComponent(msg)}`);
  });

  app.post('/settings/export/:id/download', async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    if (await limited(req, reply, 'export-download', 30)) return reply;
    return send(req, reply, await readyExport(req.auth.workspace.id, { id: req.params.id }), 'button');
  });

  app.get('/settings/export/download/:token', async (req, reply) => {
    if (!ownerOnly(req, reply)) return reply;
    if (await limited(req, reply, 'export-link', 30)) return reply;
    return send(req, reply, await readyExport(req.auth.workspace.id, { token: req.params.token }), 'emailed link');
  });
}
