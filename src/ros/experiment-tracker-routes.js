import { config } from '../config.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { mode } from './campaign-engine.js';
import { EXPERIMENT_ROOT, experimentBook, saveExperiment } from './experiment-tracker.js';

// EXPERIMENT_TRACKER (default off): routes exist only while the flag is on,
// the same opt-in pattern as Live Campaigns. Mounted beside the campaign
// journal in territory-routes.js, behind the same owner preHandler.
export function mountExperiments(app, preHandler) {
  if (!config.experimentTracker) return;
  async function handle(req, reply) {
    const s = req.packScope, projectId = s.projectId;
    reply.header('Referrer-Policy', 'no-referrer');
    if (!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo'))
      return reply.code(403).send({ error: 'owner_required' });
    const json = req.query.format === 'json';
    const post = req.method === 'POST';
    let vertical, error = '';
    try {
      vertical = mode(req.query.vertical);
      if (post && req.query.id !== undefined && String(req.body?.id ?? '') !== req.query.id)
        return reply.code(404).send({ error: 'experiment_not_found' });
      if (post) {
        const saved = await saveExperiment(s, vertical, req.body || {});
        if (json) return saved;
        return reply.redirect(EXPERIMENT_ROOT + '?project=' + projectId + '&vertical=' + vertical + '&id=' + saved.id + '&saved=1', 303);
      }
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      if (!vertical || json || e.statusCode === 404) return reply.send({ error: e.message });
      error = e.message;
    }
    const book = await experimentBook(s, vertical);
    if (req.query.id !== undefined && !book.experiments.some(e => String(e.id) === req.query.id))
      return reply.code(404).send({ error: 'experiment_not_found' });
    if (json) return book;
    const current = book.experiments.find(e => e.id === Number(req.query.id)) || null;
    return reply.view('ros/page-experiments.ejs', {
      ...await ownerGrowShell(req, projectId), projectId, book, current, vertical, error,
      saved: req.query.saved === '1',
      canJournal: !!req.canOpenRelated?.('/ros/grow/campaigns'),
      canLive: !!req.canOpenRelated?.('/ros/grow/campaigns-live'),
    });
  }
  app.get(EXPERIMENT_ROOT, { preHandler }, handle);
  app.post(EXPERIMENT_ROOT, { preHandler }, handle);
}
