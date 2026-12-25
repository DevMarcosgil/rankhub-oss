import { config } from '../config.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { rivalMovementBook, RIVAL_MOVEMENT_ROOT } from './rival-movement.js';

// RIVAL_MOVEMENT (default off): routes exist only while the flag is on, the
// same opt-in pattern as Live Campaigns. Mounted beside the campaign journal
// in territory-routes.js, behind the same owner preHandler.
export function mountRivalMovement(app, preHandler) {
  if (!config.rivalMovement) return;
  async function handle(req, reply) {
    const s = req.packScope;
    reply.header('Referrer-Policy', 'no-referrer');
    if (!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo'))
      return reply.code(403).send({ error: 'owner_required' });
    const book = await rivalMovementBook(s);
    if (!book) return reply.code(404).send({ error: 'project_not_found' });
    if (req.query.format === 'json') return book;
    return reply.view('ros/page-rival-movement.ejs', {
      ...await ownerGrowShell(req, s.projectId), projectId: s.projectId, book,
      canMarket: !!req.canOpenRelated?.('/ros/grow/market'),
    });
  }
  app.get(RIVAL_MOVEMENT_ROOT, { preHandler }, handle);
}
