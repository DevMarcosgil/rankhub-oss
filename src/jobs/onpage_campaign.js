// onpage_campaign job (gaps G43/G44): checks every URL + keyword pair of one On-Page campaign with the same
// analysis as the single-page checker. Payload { key: 'onpage:<campaignId>', campaignId, cursor, stats }.
// Chunked like rank_check: as many pages as fit in the tick deadline, then requeue with the cursor (last page
// id) so a restart never pays twice. Calls go through the workspace's DataForSEO client (plan cap + ledger;
// SERPs cached 7 days, so a re-run within a week costs $0 for those pairs).
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { makeClient } from '../data/dataforseo.js';
import { planFor } from '../plans.js';

// Test seam: tests replace analyze with a fake; the real one is loaded lazily to avoid a tools <-> jobs cycle.
export const onPageJobDeps = {
  analyze: async (args) => (await import('../tools/seo-engines.js')).analyzeOnPage(args),
  client: (opts) => makeClient(opts),
};

registerJob('onpage_campaign', async (job, ctx) => {
  const { campaignId } = job.payload;
  const campaign = await one('SELECT * FROM onpage_campaigns WHERE id = ?', [campaignId]);
  if (!campaign) return { done: true, result: { skipped: 'campaign gone' } };
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [campaign.workspace_id]);
  const plan = planFor(workspace);
  const dfs = onPageJobDeps.client({ workspaceId: campaign.workspace_id, workspace, plan });
  const stats = { ...(job.payload.stats || { checked: 0, cost: 0, errors: 0 }) };
  let cursor = Number(job.payload.cursor || 0);
  const deadline = ctx.deadline || Date.now() + 20000;
  for (;;) {
    if (Date.now() > deadline - 5000) return { done: false, payload: { ...job.payload, cursor, stats } };
    const page = await one('SELECT * FROM onpage_campaign_pages WHERE campaign_id = ? AND id > ? ORDER BY id LIMIT 1', [campaignId, cursor]);
    if (!page) break;
    try {
      const a = await onPageJobDeps.analyze({ dfs, url: page.url, keyword: page.keyword, location: campaign.location_code, device: campaign.device });
      const cost = Number(a.res?.cost || 0);
      // A deeper imported position (e.g. 15 from Position Tracking at depth 30) is kept when the top-10 check misses the page.
      const pos = a.parsed?.position ?? (page.position != null && page.position > 10 ? page.position : null);
      const ideas = (a.ideas || []).map((i) => ({ category: i.category, text: String(i.text).slice(0, 300) }));
      await q('UPDATE onpage_campaign_pages SET position = ?, ideas_count = ?, ideas = ?, my_words = ?, median_words = ?, checked_at = NOW(), cost_usd = ?, error = NULL WHERE id = ?', [pos, ideas.length, JSON.stringify(ideas), a.myWords ?? null, a.median ?? null, cost, page.id]);
      stats.checked++;
      stats.cost = Math.round((stats.cost + cost) * 100000) / 100000;
    } catch (e) {
      if (e.code === 'cap_reached' || e.code === 'needs_credentials') throw e;
      stats.errors++;
      await q('UPDATE onpage_campaign_pages SET error = ?, checked_at = NOW() WHERE id = ?', [String(e.message || e).slice(0, 500), page.id]);
    }
    cursor = page.id;
  }
  await q('UPDATE onpage_campaigns SET last_run_at = NOW() WHERE id = ?', [campaignId]);
  return { done: true, result: stats };
});
