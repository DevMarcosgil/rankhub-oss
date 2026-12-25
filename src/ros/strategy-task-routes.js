import { config } from '../config.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { mode } from './campaign-engine.js';
import { spawnTaskForMove, strategyTaskBoard } from './strategy-task-bridge.js';

const path = '/ros/grow/strategy-tasks';
// STRATEGY_TASKS (default off): routes exist only while the flag is on, the same
// opt-in pattern as Live Campaigns. Mounted beside the strategy turns in
// territory-routes.js, behind the same owner preHandler.
export function mountStrategyTasks(app, preHandler) {
  if (!config.strategyTasks) return;
  async function handle(req, reply) {
    const s = req.packScope, projectId = s.projectId;
    reply.header('Referrer-Policy', 'no-referrer');
    if (!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo'))
      return reply.code(403).send({ error: 'owner_required' });
    const json = req.query.format === 'json';
    try {
      if (req.method === 'POST') {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (b.action !== 'spawn') return reply.code(400).send({ error: 'Unknown action' });
        const result = await spawnTaskForMove(s, b.move_id);
        if (json) return result;
        const params = new URLSearchParams({ project: String(projectId), saved: '1' });
        if (typeof req.query.vertical === 'string') params.set('vertical', req.query.vertical);
        return reply.redirect(path + '?' + params.toString(), 303);
      }
      const vertical = mode(req.query.vertical);
      const board = await strategyTaskBoard(s, vertical);
      if (json) return board;
      return reply.view('ros/page-strategy-tasks.ejs', {
        ...await ownerGrowShell(req, projectId), projectId, board, vertical,
        saved: req.query.saved === '1',
        canStrategy: !!req.canOpenRelated?.('/ros/grow/strategy'),
        canTasks: !!req.canOpenRelated?.('/ros/tasks'),
      });
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({ error: e.message });
    }
  }
  app.get(path, { preHandler }, handle);
  app.post(path, { preHandler }, handle);
}
