import { config } from '../config.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { mode } from './campaign-engine.js';
import { liveCampaignBook, liveCampaignCsv } from './live-campaigns.js';

const path = '/ros/grow/campaigns-live';
// LIVE_CAMPAIGNS (default off): routes exist only while the flag is on, the
// same opt-in pattern as the merch plugin. Mounted beside the campaign
// journal in territory-routes.js, behind the same owner preHandler.
export function mountLiveCampaigns(app, preHandler) {
  if (!config.liveCampaigns) return;
  async function handle(req, reply) {
    const s = req.packScope, projectId = s.projectId;
    reply.header('Referrer-Policy', 'no-referrer');
    if (!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo'))
      return reply.code(403).send({ error: 'owner_required' });
    let vertical;
    try { vertical = mode(req.query.vertical); }
    catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({ error: e.message });
    }
    const book = await liveCampaignBook(s, vertical);
    const current = book.campaigns.find(c => String(c.id) === String(req.query.id)) ||
      book.campaigns.find(c => ['active', 'paused'].includes(c.state)) || book.campaigns[0] || null;
    if (req.query.format === 'csv') {
      if (!current) return reply.code(404).send({ error: 'campaign_not_found' });
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', 'attachment; filename="live-campaign-' + current.id + '.csv"');
      return liveCampaignCsv(book, current);
    }
    if (req.query.format === 'json') return { ...book, currentId: current?.id ?? null };
    return reply.view('ros/page-live-campaigns.ejs', {
      ...await ownerGrowShell(req, projectId), projectId, book, current, vertical,
      canJournal: !!req.canOpenRelated?.('/ros/grow/campaigns'),
      canTerritory: !!req.canOpenRelated?.('/ros/grow/territories'),
    });
  }
  app.get(path, { preHandler }, handle);
}
