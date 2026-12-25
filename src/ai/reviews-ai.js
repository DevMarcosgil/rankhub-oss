// Reviews AI: drafts a reply to a customer review and summarizes what the reviews say. It only ever writes a DRAFT into the
// review's reply box (crm_reviews.reply_draft, through reputation.saveReply, never approved here); nothing is posted to Google,
// Facebook or anywhere else. Drip mode paces the background pass to a few drafts a day so a person can keep up.
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';
import * as rep from '../crm/reputation.js';
import { isNegative } from '../crm/reputation-rules.js';
import { runLlm } from './llm.js';
import { unsupportedClaims } from './text.js';

export const TONES = ['warm', 'professional', 'friendly', 'brief'];
const flag = (v) => ['1', 'true', 'on', 1, true].includes(v) ? 1 : 0;

export async function reviewSettings(scope) {
  const r = await one('SELECT * FROM crm_ai_review_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return r ? { enabled: Number(r.enabled), tone: r.tone, instructions: r.instructions || '', signoff: r.signoff, drip_per_day: Number(r.drip_per_day), saved: true } : { enabled: 0, tone: 'warm', instructions: '', signoff: '', drip_per_day: 3, saved: false };
}
export async function saveReviewSettings(scope, input) {
  const cur = await reviewSettings(scope);
  const tone = input.tone === undefined ? cur.tone : (TONES.includes(input.tone) ? input.tone : fail(400, `Tone is ${TONES.join(', ')}`));
  const drip = input.drip_per_day === undefined || input.drip_per_day === '' ? cur.drip_per_day : Number(input.drip_per_day);
  if (!Number.isInteger(drip) || drip < 1 || drip > 25) fail(400, 'Drafts per day must be a whole number from 1 to 25');
  const instructions = input.instructions === undefined ? cur.instructions : str(input.instructions, { max: 2000, label: 'Instructions' });
  const signoff = input.signoff === undefined ? cur.signoff : str(input.signoff, { max: 120, label: 'Sign-off' });
  const enabled = input.enabled === undefined ? cur.enabled : flag(input.enabled);
  await q(`INSERT INTO crm_ai_review_settings (workspace_id, project_id, enabled, tone, instructions, signoff, drip_per_day, updated_by) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), tone=VALUES(tone), instructions=VALUES(instructions), signoff=VALUES(signoff), drip_per_day=VALUES(drip_per_day), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, enabled, tone, instructions, signoff, drip, scope.userId ?? null]);
  return reviewSettings(scope);
}

// Pure, so tests can pin what the model is told.
export function replyPrompt({ review, settings, business, negative }) {
  const system = [
    `You write a public reply, from ${business || 'the business'}, to a customer review. Tone: ${settings.tone}.`,
    'Thank the reviewer by first name if the name is given. Refer to something specific they wrote. 35 to 90 words. Plain text, no hashtags, no emoji.',
    negative ? 'This review is negative. Be calm and sincere, say you are sorry the experience fell short, do not argue, do not admit legal fault, do not offer money, discounts or free work, and invite them to contact the business directly to put it right.' : 'This review is positive. Be gracious and short.',
    'Never invent facts, names of staff, prices, dates, phone numbers or web addresses. Only use details that appear in the review or the owner instructions.',
    settings.instructions ? `Owner instructions:\n${settings.instructions}` : '',
    settings.signoff ? `End with this sign-off exactly: ${settings.signoff}` : '',
  ].filter(Boolean).join('\n');
  const user = `Reviewer: ${review.author}\nRating: ${review.rating} of 5\nSource: ${review.source}\nReview:\n${String(review.body || '(no text, rating only)').slice(0, 2500)}`;
  return { system, user };
}

/** draftReply(scope, reviewId, { force }) -> { status: 'drafted' | 'held', reply?, reason? } */
export async function draftReply(scope, reviewId, { force = false } = {}) {
  const id = idOf(reviewId, 'Review');
  const review = await one('SELECT * FROM crm_reviews WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!review) fail(404, 'Review not found');
  if (review.spam_status === 'spam') fail(409, 'This review is flagged as spam. Mark it as a real review first.');
  if (review.reply_draft && !force) fail(409, 'This review already has a reply draft. Draft again to replace it.');
  const settings = await reviewSettings(scope);
  const cfg = await rep.settings(scope);
  const business = (await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))?.name || '';
  const negative = isNegative(Number(review.rating), cfg.negative_max_rating);
  const { system, user } = replyPrompt({ review, settings, business, negative });
  const out = await runLlm(scope, { feature: 'reviews', system, user, maxTokens: 400, brandFacing: true, ref: `review:${id}` });
  const mark = (held) => q('INSERT INTO crm_ai_review_drafts (workspace_id, project_id, review_id, held) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE held=VALUES(held), drafted_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, scope.projectId, id, held ? 1 : 0]);
  if (out.held.length) { await mark(true); return { status: 'held', reason: `Held by the brand check (${out.held.map((h) => h.kind).join(', ')})` }; }
  const reply = out.text.replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!reply) { await mark(true); return { status: 'held', reason: 'The model returned no reply' }; }
  const bad = unsupportedClaims(reply, [review.body, settings.instructions, settings.signoff].join('\n'));
  if (bad.length) { await mark(true); return { status: 'held', reason: `Held: it mentions a ${bad[0].kind} that is not in the review or your instructions (${bad[0].text})` }; }
  await rep.saveReply(scope, { review_id: id, reply_draft: reply.slice(0, 4000) }); // a draft; approval is a separate, human step
  await mark(false);
  return { status: 'drafted', reply };
}

// Drip mode: the background pass makes at most drip_per_day drafts in any rolling 24 hours, newest reviews first.
export async function dripPass({ now = Date.now(), log = () => {} } = {}) {
  const rows = await q("SELECT r.* FROM crm_ai_review_settings r JOIN crm_ai_settings s ON s.workspace_id=r.workspace_id WHERE r.enabled=1 AND s.enabled=1 ORDER BY r.id LIMIT 500", []);
  const total = { projects: rows.length, drafted: 0, held: 0, errors: 0 };
  for (const r of rows) {
    const scope = { workspaceId: r.workspace_id, projectId: r.project_id, userId: null };
    try {
      const used = Number((await one('SELECT COUNT(*) AS n FROM crm_ai_review_drafts WHERE workspace_id=? AND project_id=? AND drafted_at>=?', [r.workspace_id, r.project_id, new Date(now - 86400000)])).n);
      const room = Number(r.drip_per_day) - used;
      if (room <= 0) continue;
      const todo = await q(`SELECT v.id FROM crm_reviews v WHERE v.workspace_id=? AND v.project_id=? AND v.spam_status<>'spam' AND (v.reply_draft IS NULL OR v.reply_draft='')
        AND NOT EXISTS (SELECT 1 FROM crm_ai_review_drafts d WHERE d.review_id=v.id AND d.workspace_id=v.workspace_id) ORDER BY v.reviewed_at DESC, v.id DESC LIMIT ${room | 0}`, [r.workspace_id, r.project_id]);
      for (const t of todo) { const out = await draftReply(scope, t.id); if (out.status === 'drafted') total.drafted++; else total.held++; }
    } catch (e) { total.errors++; log('error', `reviews ai ${r.project_id}: ${e.message}`); }
  }
  return total;
}

// AI review summaries: deterministic counts plus a model-written summary of themes. Saved as a draft record.
export async function summarizeReviews(scope, { days = 90 } = {}) {
  const span = Math.max(7, Math.min(730, Number(days) || 90));
  const from = new Date(Date.now() - span * 86400000).toISOString().slice(0, 10);
  const rows = await q("SELECT author, rating, body, source, reviewed_at FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' AND reviewed_at>=? ORDER BY reviewed_at DESC, id DESC LIMIT 60", [scope.workspaceId, scope.projectId, from]);
  if (!rows.length) fail(400, `There are no reviews in the last ${span} days to summarize.`);
  const by = [0, 0, 0, 0, 0, 0]; let sum = 0;
  for (const r of rows) { by[r.rating]++; sum += Number(r.rating); }
  const stats = { reviews: rows.length, average: Math.round((sum / rows.length) * 100) / 100, by_rating: { 5: by[5], 4: by[4], 3: by[3], 2: by[2], 1: by[1] }, days: span };
  const list = rows.map((r, i) => `${i + 1}. ${r.rating}/5 (${r.source}) ${String(r.body || '(rating only)').slice(0, 400)}`).join('\n');
  const out = await runLlm(scope, { feature: 'reviews', maxTokens: 600,
    system: 'You summarize customer reviews for a small business owner. Write: what customers praise, what they complain about, and one or two things worth acting on. Use only what the reviews say, quote short phrases only when they appear in a review, and give no figures other than counts you can see in the list. Plain text, under 180 words.',
    user: `Reviews from the last ${span} days (${stats.reviews}, average ${stats.average}):\n${list}`, ref: 'review-summary' });
  const body = `${out.text}\n\nCounts (from the stored reviews): ${stats.reviews} reviews, average ${stats.average}; 5 stars ${by[5]}, 4 stars ${by[4]}, 3 stars ${by[3]}, 2 stars ${by[2]}, 1 star ${by[1]}.`;
  const r = await q("INSERT INTO crm_ai_drafts (workspace_id, project_id, kind, title, prompt, body, input_tokens, output_tokens, created_by) VALUES (?,?,'review_summary',?,?,?,?,?,?)",
    [scope.workspaceId, scope.projectId, `Review summary, last ${span} days`, JSON.stringify(stats), body, out.usage.input, out.usage.output, scope.userId ?? null]);
  return { draft_id: r.insertId, body, stats };
}
export async function listSummaries(scope) {
  return q("SELECT id, title, body, created_at FROM crm_ai_drafts WHERE workspace_id=? AND project_id=? AND kind='review_summary' ORDER BY id DESC LIMIT 10", [scope.workspaceId, scope.projectId]);
}
export async function reviewsNeedingReply(scope) {
  return q(`SELECT v.id, v.author, v.rating, v.source, v.body, v.reviewed_at, v.reply_draft, d.held FROM crm_reviews v LEFT JOIN crm_ai_review_drafts d ON d.review_id=v.id AND d.workspace_id=v.workspace_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.spam_status<>'spam' ORDER BY (v.reply_draft IS NOT NULL AND v.reply_draft<>'') ASC, v.reviewed_at DESC, v.id DESC LIMIT 40`, [scope.workspaceId, scope.projectId]);
}
