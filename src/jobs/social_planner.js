// social_planner job (GHL parity wave 2, lane 13): the planner's three sweeps in one 15-minute pass, per the existing
// social_publish pattern. It writes recurring-post children, hands queued posts their next slot and drafts new RSS
// items. It never publishes: every post it writes is a social_posts row that the social_publish sweep (and its publish
// gate, caps and approval hold) handles like any other.
import { registerJob, enqueue } from '../jobs.js';
import { q } from '../db.js';
import { materializeRecurrences, fillQueues } from '../social/planner.js';
import { pollDueFeeds } from '../social/feeds.js';

export const deps = { fetchImpl: undefined };

registerJob('social_planner', async () => {
  const recur = await materializeRecurrences();
  const assigned = await fillQueues();
  const feeds = await pollDueFeeds(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {});
  return { done: true, result: { recurrences: recur.recurrences, children: recur.created, queued: assigned, feeds: feeds.feeds, drafted: feeds.drafted } };
});

// Called from the worker tick. One deduped job per 15-minute slot, and only when a project has a recurrence, a queue with
// a waiting post, or a feed; a workspace that uses none of them costs one cheap count.
export async function ensureSocialPlannerSweep() {
  const [r, qu, f] = await Promise.all([
    q('SELECT COUNT(*) AS n FROM social_recurrences r JOIN projects p ON p.id = r.project_id AND p.workspace_id = r.workspace_id WHERE r.active=1').catch(() => [{ n: 0 }]),
    q('SELECT COUNT(*) AS n FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE s.status="queued" AND p.workspace_id IS NOT NULL').catch(() => [{ n: 0 }]),
    q('SELECT COUNT(*) AS n FROM social_rss_feeds f JOIN projects p ON p.id = f.project_id AND p.workspace_id = f.workspace_id WHERE f.active=1').catch(() => [{ n: 0 }]),
  ]);
  const work = Number(r[0]?.n || 0) + Number(qu[0]?.n || 0) + Number(f[0]?.n || 0);
  if (!work) return 0;
  const slot = new Date(Math.floor(Date.now() / 900000) * 900000).toISOString().slice(0, 16);
  await enqueue('social_planner', { key: `social:planner:${slot}` }, { dedupe: true });
  return work;
}
