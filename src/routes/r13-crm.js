// r13-crm routes that are not tool pages:
//   GET /k/<click_token>/<n>  public click redirect (src/crm/click-track.js): only to an address stored on that message;
//                             unknown token or index = 404, never an arbitrary URL. Listed in security.js isPublicPath.
//   GET /crm/contracts/<id>/contract.pdf and /certificate.pdf  signed-in PDFs (documents.view), deterministic bytes.
import { resolveClick, recordClick } from '../crm/click-track.js';
import * as contracts from '../crm/contracts.js';
import * as team from '../field/team.js';
import { consumeRateLimit } from '../security.js';
import { one } from '../db.js';

export default async function r13CrmRoutes(app) {
  app.get('/k/:token/:n', async (req, reply) => {
    const hit = await resolveClick(req.params.token, req.params.n);
    if (!hit) return reply.code(404).header('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send('This link is not valid.');
    // A HEAD (link scanners) follows nothing and counts nothing; a GET counts one click (rate limited per IP).
    if (req.method === 'GET' && await consumeRateLimit(`click:${req.ip}`, { limit: 120, seconds: 60 }).catch(() => false)) await recordClick(hit.messageId, { userAgent: String(req.headers['user-agent'] || ''), linkIndex: Number(req.params.n) }).catch((e) => req.log.error({ err: e }, 'click count'));
    return reply.code(302).header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('Location', hit.url).send();
  });

  const scopeFor = async (req) => {
    const wid = req.auth.workspace.id;
    const pid = Number(req.query.project || req.cookies?.rh_project || 0);
    const p = pid ? await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [pid, wid]) : null;
    return p ? { workspaceId: wid, projectId: Number(p.id), userId: req.auth.user.id, role: req.auth.user.role } : null;
  };
  const pdf = (which) => async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const scope = await scopeFor(req);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    if (!(await team.can(scope, 'documents.view'))) return reply.code(403).send({ error: 'permission_denied', message: 'Contracts need the "documents.view" permission.' });
    try {
      const k = await contracts.readContract(scope, req.params.id);
      const bytes = which === 'certificate' ? await contracts.certificateBytes(scope, k.id) : await contracts.contractBytes(scope, k);
      return reply.header('Content-Type', 'application/pdf').header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename="${which === 'certificate' ? 'Certificate' : 'Contract'}-${Number(k.id)}.pdf"`).send(bytes);
    } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  };
  app.get('/crm/contracts/:id/contract.pdf', pdf('contract'));
  app.get('/crm/contracts/:id/certificate.pdf', pdf('certificate'));
}
