// The AI Employee background tick (one minute). Registered once from src/jobs/index.js. It runs only while something is turned on
// (a Conversation AI bot or Reviews AI in a workspace that has AI Employee on); the job ends itself when nothing is, and
// ensureTickJob() (called when an owner turns a bot or Reviews AI on) starts it again.
import { one } from '../db.js';
import { registerJob } from '../jobs.js';
import { botPass, TICK_JOB } from './conversation-ai.js';
import { dripPass } from './reviews-ai.js';

export const TICK_EVERY_MS = 60000;
export async function anythingOn() {
  const bots = await one('SELECT COUNT(*) AS n FROM crm_ai_bots b JOIN crm_ai_settings s ON s.workspace_id=b.workspace_id WHERE b.enabled=1 AND s.enabled=1', []);
  const reviews = await one('SELECT COUNT(*) AS n FROM crm_ai_review_settings r JOIN crm_ai_settings s ON s.workspace_id=r.workspace_id WHERE r.enabled=1 AND s.enabled=1', []);
  return Number(bots?.n || 0) + Number(reviews?.n || 0) > 0;
}
export async function tick({ log = () => {}, now = Date.now() } = {}) {
  const bots = await botPass({ now, log });
  const reviews = await dripPass({ now, log });
  return { bots, reviews };
}
registerJob(TICK_JOB, async (job, { log = () => {} } = {}) => {
  const result = await tick({ log });
  if (!(await anythingOn())) return { done: true, result };
  return { done: false, next: new Date(Date.now() + TICK_EVERY_MS), payload: { ...job.payload, last: result } };
});
