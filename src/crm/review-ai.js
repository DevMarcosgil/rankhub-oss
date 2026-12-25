// Reputation extras (GHL parity wave 2, lane 18): AI review summaries (GHL-351), reply agents (GHL-349), drip mode for old
// unanswered reviews (GHL-350), the listings plan and recap (GHL-360, 361, 363) and testimonial collectors (REA-004).
// The AI is src/integrations/claude.js and needs ANTHROPIC_API_KEY; without it every AI action says so and writes nothing.
// An AI reply is only ever a DRAFT: it is never approved, never posted, and a person edits and approves it as before.
// Spam reviews are never summarized into, nor answered. `llm` is injectable so tests never reach the network.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import * as claude from '../integrations/claude.js';
import { config } from '../config.js';
import { makeEngine, ListingsError } from '../integrations/listings-engine.js';
import { zonedParts } from './calendar-rules.js';
import {
  normalizeAgent, replyPrompt, summaryPrompt, cleanOutput, inDripWindow, dripPicks, normalizeListingSettings, recapTable, normalizeCollector, normalizeTestimonial, TESTIMONIAL_STATUSES,
} from './review-ai-rules.js';
import { registerJob, enqueue } from '../jobs.js';
import { tzFor } from '../field/settings.js';

export const DRIP_JOB = 'crm_review_drip';
const defaultLlm = async ({ system, user, maxTokens }) => {
  if (!claude.isConfigured()) { const e = new Error('The AI is not connected (ANTHROPIC_API_KEY is not set), so nothing was written.'); e.crm = true; e.statusCode = 409; throw e; }
  try { return (await claude.complete({ system, user, maxTokens })).text; }
  catch (err) { if (err instanceof claude.ClaudeError) { const e = new Error(err.message); e.crm = true; e.statusCode = err.code === 'needs_credentials' ? 409 : 502; throw e; } throw err; }
};
export const aiStatus = () => ({ configured: claude.isConfigured(), model: config.anthropicModel, needs: claude.isConfigured() ? null : claude.needsClaude() });

// ---------- summaries ----------
export async function latestSummary(scope) {
  return one('SELECT id, body, review_count, average_rating, model, created_at FROM crm_review_summaries WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId]);
}
export async function summarize(scope, { llm = defaultLlm } = {}) {
  const rows = await q("SELECT rating, body FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' ORDER BY reviewed_at DESC, id DESC LIMIT 100", [scope.workspaceId, scope.projectId]);
  if (!rows.length) fail(409, 'There are no reviews to summarize yet.');
  const avg = Math.round((rows.reduce((t, r) => t + Number(r.rating), 0) / rows.length) * 100) / 100;
  const { system, user } = summaryPrompt(rows);
  const body = cleanOutput(await llm({ system, user, maxTokens: 400 }), 2000);
  const r = await q('INSERT INTO crm_review_summaries (workspace_id, project_id, body, review_count, average_rating, model, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, body, rows.length, avg, config.anthropicModel.slice(0, 60), scope.userId ?? null]);
  return { id: r.insertId, body, review_count: rows.length, average_rating: avg };
}

// ---------- agents ----------
export const listAgents = (scope) => q('SELECT * FROM crm_review_agents WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
export async function saveAgent(scope, input) {
  return tx(async (db) => {
    const existing = input.agent_id ? await db.get('SELECT * FROM crm_review_agents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.agent_id, 'Agent'), scope.workspaceId, scope.projectId]) : null;
    if (input.agent_id && !existing) fail(404, 'Agent not found');
    const v = normalizeAgent(input, existing);
    if (await db.get('SELECT id FROM crm_review_agents WHERE project_id=? AND name=? AND workspace_id=? AND id<>?', [scope.projectId, v.name, scope.workspaceId, existing?.id ?? 0])) fail(409, 'An agent with that name already exists');
    if (!existing) {
      if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_review_agents WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 10) fail(409, 'Use up to 10 agents');
      const r = await db.run('INSERT INTO crm_review_agents (workspace_id, project_id, name, tone, instructions, active, drip_enabled, drip_min_age_days, drip_per_day, drip_start_hour, drip_end_hour) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, v.name, v.tone, v.instructions, v.active ? 1 : 0, v.drip_enabled ? 1 : 0, v.drip_min_age_days, v.drip_per_day, v.drip_start_hour, v.drip_end_hour]);
      await activity(db, scope, 'review_agent.created', r.insertId, v.name);
      return { id: r.insertId };
    }
    await db.run('UPDATE crm_review_agents SET name=?, tone=?, instructions=?, active=?, drip_enabled=?, drip_min_age_days=?, drip_per_day=?, drip_start_hour=?, drip_end_hour=? WHERE id=? AND workspace_id=?',
      [v.name, v.tone, v.instructions, v.active ? 1 : 0, v.drip_enabled ? 1 : 0, v.drip_min_age_days, v.drip_per_day, v.drip_start_hour, v.drip_end_hour, existing.id, scope.workspaceId]);
    await activity(db, scope, 'review_agent.updated', existing.id, v.name);
    return { id: Number(existing.id) };
  });
}
async function businessName(scope) {
  const p = await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return p?.name || '';
}
// Writes the agent's reply into the review's DRAFT. A person approves it later; a spam review is refused; a reply a person
// already wrote is not overwritten unless replace is set.
export async function draftReply(scope, input, { llm = defaultLlm } = {}) {
  const review = await one('SELECT * FROM crm_reviews WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.review_id, 'Review'), scope.workspaceId, scope.projectId]);
  if (!review) fail(404, 'Review not found');
  const agent = await one('SELECT * FROM crm_review_agents WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [idOf(input.agent_id, 'Agent'), scope.workspaceId, scope.projectId]);
  if (!agent) fail(404, 'Agent not found');
  return writeDraft(scope, review, agent, { llm, replace: ['1', 'true', 'on'].includes(input.replace) });
}
async function writeDraft(scope, review, agent, { llm, replace = false }) {
  if (review.spam_status === 'spam') fail(409, 'This review is flagged as spam, so it gets no AI reply.');
  if (review.reply_draft && !replace) fail(409, 'This review already has a reply. Replace it on purpose to write a new one.');
  const { system, user } = replyPrompt({ agent, review, business: await businessName(scope) });
  const reply = cleanOutput(await llm({ system, user, maxTokens: 300 }), 1500);
  // Only fill a draft that is still as we read it: a person who typed in the meantime wins.
  const r = await q("UPDATE crm_reviews SET reply_draft=?, reply_approved_at=NULL, reply_source='ai', reply_agent_id=?, reply_drafted_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND project_id=? AND (reply_draft IS NULL OR reply_draft='' OR ?)", [reply, agent.id, review.id, scope.workspaceId, scope.projectId, replace ? 1 : 0]);
  if (!Number(r.affectedRows)) fail(409, 'Someone wrote a reply while the AI was working. Theirs was kept.');
  return { id: Number(review.id), reply_draft: reply, approved: false };
}

// ---------- drip mode ----------
// For one project: each active drip agent answers a few of the oldest unanswered reviews per day, only inside its hours.
export async function runDrip(scope, { now = Date.now(), llm = defaultLlm } = {}) {
  const agents = await q("SELECT * FROM crm_review_agents WHERE workspace_id=? AND project_id=? AND active=1 AND drip_enabled=1 ORDER BY id", [scope.workspaceId, scope.projectId]);
  if (!agents.length) return { drafted: 0, skipped: 'no drip agent' };
  const tz = await tzFor({ workspaceId: scope.workspaceId });
  const local = zonedParts(now, tz);
  const hour = Math.floor(local.minute / 60);
  const midnight = new Date(now - local.minute * 60000 - (now % 60000)); // local midnight (a daylight saving day can be an hour off, which only shifts the daily count)
  let drafted = 0;
  for (const agent of agents) {
    if (!inDripWindow(hour, Number(agent.drip_start_hour), Number(agent.drip_end_hour))) continue;
    const today = Number((await one("SELECT COUNT(*) AS n FROM crm_reviews WHERE workspace_id=? AND project_id=? AND reply_agent_id=? AND reply_source='ai' AND reply_drafted_at>=?", [scope.workspaceId, scope.projectId, agent.id, midnight])).n);
    const rows = await q("SELECT id, rating, body, author, reviewed_at, spam_status, reply_draft FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' AND (reply_draft IS NULL OR reply_draft='') ORDER BY reviewed_at ASC, id ASC LIMIT 200", [scope.workspaceId, scope.projectId]);
    const picks = dripPicks(rows.map((r) => ({ id: Number(r.id), rating: Number(r.rating), reviewed_ms: new Date(r.reviewed_at).getTime(), spam: r.spam_status === 'spam', hasReply: !!r.reply_draft })), { nowMs: now, minAgeDays: Number(agent.drip_min_age_days), remaining: Number(agent.drip_per_day) - today });
    for (const p of picks) {
      const review = rows.find((r) => Number(r.id) === p.id);
      try { await writeDraft(scope, review, agent, { llm }); drafted++; }
      catch (e) { if (!e.crm) throw e; if (e.statusCode === 409 && /AI is not connected/.test(e.message)) return { drafted, skipped: 'needs key' }; }
    }
  }
  return { drafted };
}
export async function ensureReviewDripJobs({ now = Date.now() } = {}) {
  const rows = await q("SELECT DISTINCT workspace_id, project_id FROM crm_review_agents WHERE workspace_id > 0 AND active=1 AND drip_enabled=1 LIMIT 500").catch(() => []);
  for (const r of rows) await enqueue(DRIP_JOB, { key: `drip:${r.project_id}:${Math.floor(now / 3600000)}`, projectId: Number(r.project_id) }, { workspaceId: r.workspace_id, dedupe: true });
  return rows.length;
}
registerJob(DRIP_JOB, async (job) => ({ done: true, result: await runDrip({ workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null }) }));

// ---------- listings plan and recap ----------
export async function listingSettings(scope) {
  const r = await one('SELECT * FROM crm_listing_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return r || { engine: 'yext', resale_price_cents: null, recap_cadence: 'off', recap_email: '' };
}
export async function saveListingSettings(scope, input) {
  const existing = await one('SELECT * FROM crm_listing_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const v = normalizeListingSettings(input, existing);
  await q(`INSERT INTO crm_listing_settings (workspace_id, project_id, engine, resale_price_cents, recap_cadence, recap_email) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE engine=VALUES(engine), resale_price_cents=VALUES(resale_price_cents), recap_cadence=VALUES(recap_cadence), recap_email=VALUES(recap_email)`, [scope.workspaceId, scope.projectId, v.engine, v.resale_price_cents, v.recap_cadence, v.recap_email]);
  return v;
}
// The recap as a standard view model (kpis + tables). Refuses with a plain message until the engine is connected.
export async function listingRecap(scope) {
  const s = await listingSettings(scope);
  try {
    const rows = recapTable(await makeEngine(s.engine).scorecard({ projectId: scope.projectId }));
    return { state: 'ok', engine: s.engine, kpis: [{ label: 'Listing views', value: rows.totals.views }, { label: 'Clicks', value: rows.totals.clicks }, { label: 'Click-through', value: rows.totals.ctr == null ? '—' : `${rows.totals.ctr}%` }, { label: 'Profile completeness', value: rows.totals.completeness == null ? '—' : `${rows.totals.completeness}%` }],
      tables: [{ title: 'By site', columns: [{ key: 'site', label: 'Site' }, { key: 'views', label: 'Views', kind: 'int' }, { key: 'clicks', label: 'Clicks', kind: 'int' }, { key: 'ctr', label: 'CTR %', align: 'right' }, { key: 'completeness', label: 'Complete %', align: 'right' }], rows: rows.rows.map((r) => ({ ...r, ctr: r.ctr ?? '—', completeness: r.completeness ?? '—' })) }] };
  } catch (e) {
    if (!(e instanceof ListingsError)) throw e;
    return { state: 'needs', engine: s.engine, message: e.message, kind: e.kind };
  }
}

// ---------- testimonial collectors ----------
export const listCollectors = async (scope) => (await q('SELECT c.*, (SELECT COUNT(*) FROM crm_testimonials t WHERE t.collector_id=c.id AND t.workspace_id=c.workspace_id) AS entries FROM crm_testimonial_collectors c WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id', [scope.workspaceId, scope.projectId])).map((c) => ({ ...c, id: Number(c.id), active: !!c.active, path: `/q/${c.token}` }));
export async function saveCollector(scope, input) {
  return tx(async (db) => {
    const existing = input.collector_id ? await db.get('SELECT * FROM crm_testimonial_collectors WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.collector_id, 'Collector'), scope.workspaceId, scope.projectId]) : null;
    if (input.collector_id && !existing) fail(404, 'Collector not found');
    const v = normalizeCollector(input, existing);
    // D-A5-063 (Batch S): welcome/thanks text persists only with CRM_TESTIMONIALS on; off, the collector is as before.
    const wt = config.crm?.testimonials ? [v.welcome_text, v.thanks_text] : [existing?.welcome_text ?? '', existing?.thanks_text ?? ''];
    if (!existing) {
      if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_testimonial_collectors WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 20) fail(409, 'Use up to 20 collectors');
      const r = await db.run('INSERT INTO crm_testimonial_collectors (workspace_id, project_id, token, title, prompt, active, welcome_text, thanks_text) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, crypto.randomBytes(16).toString('hex'), v.title, v.prompt, v.active ? 1 : 0, wt[0], wt[1]]);
      await activity(db, scope, 'testimonial_collector.created', r.insertId, v.title);
      return { id: r.insertId };
    }
    await db.run('UPDATE crm_testimonial_collectors SET title=?, prompt=?, active=?, welcome_text=?, thanks_text=? WHERE id=? AND workspace_id=?', [v.title, v.prompt, v.active ? 1 : 0, wt[0], wt[1], existing.id, scope.workspaceId]);
    return { id: Number(existing.id) };
  });
}
export async function publicCollector(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  return one('SELECT * FROM crm_testimonial_collectors WHERE token=? AND active=1', [token]);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function submitTestimonial(collector, input) {
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing submission key');
  const v = normalizeTestimonial(input);
  if (!config.crm?.testimonials || (!v.media_id && !v.consent)) {
    await q('INSERT IGNORE INTO crm_testimonials (workspace_id, project_id, collector_id, name, email, video_url, story, request_key) VALUES (?,?,?,?,?,?,?,?)', [collector.workspace_id, collector.project_id, collector.id, v.name, v.email, v.video_url, v.story, input.request_key]);
    return { received: true };
  }
  // D-A5-063/064 (Batch S): an uploaded recording must be a media file of this project; the submitter is matched to
  // (or created as) a contact by email, the consent tick is kept, and video_testimonial_received fires for them.
  return tx(async (db) => {
    const scope = { workspaceId: collector.workspace_id, projectId: collector.project_id, userId: null };
    if (v.media_id) {
      const m = await db.get('SELECT id FROM crm_media WHERE id=? AND workspace_id=? AND project_id=?', [v.media_id, scope.workspaceId, scope.projectId]);
      if (!m) fail(400, 'That recording could not be found');
    }
    let contactId = null;
    if (v.email) {
      const found = await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND LOWER(email)=LOWER(?) LIMIT 1', [scope.workspaceId, scope.projectId, v.email]);
      if (found) contactId = found.id;
      else { const ins = await db.run('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, v.name, v.email]); contactId = ins.insertId; }
    }
    const r = await db.run('INSERT IGNORE INTO crm_testimonials (workspace_id, project_id, collector_id, name, email, video_url, story, request_key, media_id, consent, contact_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, collector.id, v.name, v.email, v.video_url, v.story, input.request_key, v.media_id, v.consent ? 1 : 0, contactId]);
    if (r.affectedRows && contactId) { const { emitEvent } = await import('./events.js'); await emitEvent(db, scope, 'video_testimonial_received', contactId, { collector_id: String(collector.id), consent: v.consent ? 'yes' : 'no' }); }
    return { received: true };
  });
}
export const listTestimonials = (scope, collectorId = null) => q(`SELECT t.*, c.title AS collector FROM crm_testimonials t JOIN crm_testimonial_collectors c ON c.id=t.collector_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND t.project_id=?${collectorId ? ' AND t.collector_id=?' : ''} ORDER BY t.id DESC LIMIT 200`, collectorId ? [scope.workspaceId, scope.projectId, collectorId] : [scope.workspaceId, scope.projectId]);
export async function setTestimonialStatus(scope, input) {
  const status = String(input.status);
  if (!TESTIMONIAL_STATUSES.includes(status)) fail(400, 'Choose pending, approved or hidden');
  const r = await q('UPDATE crm_testimonials SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.testimonial_id, 'Testimonial'), scope.workspaceId, scope.projectId]);
  if (!Number(r.affectedRows)) fail(404, 'Testimonial not found');
  return { status };
}
