import { config } from '../config.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { strategyBrief } from '../api/strategy-brief.js';

const path = '/ros/grow/strategy-coach';
// STRATEGY_COACH (default off): routes exist only while the flag is on, the
// same opt-in pattern as Live Campaigns. Mounted beside the campaigns in
// territory-routes.js, behind the same owner preHandler.
//
// This page is a pure rendering of the existing brief computation: it calls
// strategyBrief (src/api/strategy-brief.js) — the exact function the REST and
// MCP business_strategy_brief layers call — with the request's own month /
// simulation parameters, and renders what it returns. No brief logic is
// forked or re-implemented here, and nothing is written: the brief itself is
// read-only and this route registers GET only.
export function mountStrategyCoach(app, preHandler) {
  if (!config.strategyCoach) return;
  async function handle(req, reply) {
    const s = req.packScope, projectId = s.projectId;
    reply.header('Referrer-Policy', 'no-referrer');
    if (!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo'))
      return reply.code(403).send({ error: 'owner_required' });
    // Pass the brief's own parameters through untouched (project/format are
    // routing, not brief input) so its strict validation decides: unknown or
    // malformed parameters come back as its error, surfaced as 400.
    const query = { ...req.query };
    delete query.project; delete query.format;
    const brief = await strategyBrief(s, query);
    if (!brief) return reply.code(404).send({ error: 'not_found' });
    if (brief.error) return reply.code(400).send({ error: brief.error });
    if (req.query.format === 'json') return brief;
    return reply.view('ros/page-strategy-coach.ejs', {
      ...await ownerGrowShell(req, projectId), projectId, brief,
      isSimulation: !!brief.simulation,
      canCampaigns: !!req.canOpenRelated?.('/ros/grow/campaigns'),
      canTerritory: !!req.canOpenRelated?.('/ros/grow/territories'),
      canMarket: !!req.canOpenRelated?.('/ros/grow/market'),
      canTasks: !!req.canOpenRelated?.('/ros/tasks'),
    });
  }
  app.get(path, { preHandler }, handle);
}
