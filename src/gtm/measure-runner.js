// GTM Executors Phase 2 — the measurement-verdicts runner adapter.
// Mirrors src/gtm/probe-runner.js / waterfall.js: load the registered
// runner row, pass the Phase 1 mode gate (canExecute) BEFORE anything is
// recorded, execute, then record the run + evidence through
// runner-store's startRun/finishRun.
//
// The output is a PROPOSAL, carried in the run's detail: reply counts by
// label, the positive-reply rate, the campaign's north-star target, and
// the proposed verdict (kill / hold / graduate / insufficient-data) from
// src/gtm/measure.js. This module never touches campaign status, never
// sends, never pauses or graduates anything — the owner acts on the
// proposal through the existing campaign controls, or ignores it.
//
// Reply source: v1 consumed the replies array stored on the runner's
// config (config.replies: strings or {text}/{body} rows), classified on
// the fly by src/gtm/reply-classifier.js. D6 (Dec 24, 2026) added the
// CRM feed behind the same shape: when config.replies is absent, the
// runner first stamps any unlinked replies through the deterministic
// campaign↔reply matcher (src/gtm/reply-link.js — a reply attributes
// to the most recent GTM send before it in its conversation) and then
// counts the campaign's attributed replies from gtm_reply_links
// (migration 930), per campaign and per touch. config.replies, when
// present, still wins exactly as v1 behaved; config.sends likewise
// wins over the CRM send count (ledger rows whose message reached
// 'sent'). The north-star target comes from gtm_campaigns
// .reply_rate_target (migration 923), falling back to config.target.
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { canExecute } from './runners.js';
import { computeRates, proposeVerdict } from './measure.js';
import { classifyReply } from './reply-classifier.js';
import { attributeReplies, campaignReplyStats } from './reply-link.js';

// Up to 2 sample texts per label, so the proposal's evidence shows the
// owner WHAT was classified, not just the counts.
function samplesFor(replies) {
  const out = {};
  for (const r of replies) {
    const text = typeof r === 'string' ? r : String(r?.text ?? r?.body ?? '');
    const label = r && typeof r === 'object' && r.label ? r.label : classifyReply(text).label;
    if (!text) continue;
    (out[label] ||= []);
    if (out[label].length < 2) out[label].push(text.slice(0, 200));
  }
  return out;
}
import * as store from './runner-store.js';

export const MEASURE_RUNNER_KEY = 'measurement-verdicts';

export async function runMeasurementForRunner(s, { runnerId, confirm = false } = {}) {
  if (runnerId == null) fail(400, 'A runner id is required.');
  const runner = await store.runnerById(s, runnerId); // 404s out of scope
  if (runner.runnerKey !== MEASURE_RUNNER_KEY) {
    fail(400, `Runner ${runnerId} is '${runner.runnerKey}', not '${MEASURE_RUNNER_KEY}'.`);
  }

  // The Phase 1 mode gate, exact refusal wording; a refusal records
  // NOTHING — no gtm_runner_runs row exists before this point.
  const gate = canExecute(runner.mode, { confirm });
  if (!gate.ok) fail(400, gate.reason);

  const config = runner.config || {};
  let replies = Array.isArray(config.replies) ? config.replies : null;
  let sends = config.sends != null ? Number(config.sends) : null;
  let source = 'config';
  let byTouch = null;
  if (!replies) {
    // D6 CRM feed: stamp first (idempotent — re-runs move nothing),
    // then count what the link table holds for this campaign.
    await attributeReplies(s, { campaignId: runner.campaignId });
    const stats = await campaignReplyStats(s, runner.campaignId);
    replies = stats.replies.map((r) => ({ label: r.label, text: r.text }));
    if (sends == null) sends = stats.sends;
    source = 'crm';
    byTouch = stats.byTouch;
  }

  // North-star target: the campaign record wins; config is the fallback.
  let target = config.target != null ? Number(config.target) : null;
  const camp = await q('SELECT reply_rate_target FROM gtm_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [runner.campaignId, s.workspaceId, s.projectId]);
  if (camp.length && camp[0].reply_rate_target != null) target = Number(camp[0].reply_rate_target);

  const run = await store.startRun(s, { runnerId: runner.id });
  try {
    const rates = computeRates(replies, sends);
    const proposal = proposeVerdict({
      rate: rates.positiveReplyRate,
      target,
      totalReplies: rates.totalReplies,
      ...(config.minReplies != null ? { minReplies: Number(config.minReplies) } : {}),
    });
    const finished = await store.finishRun(s, run.id, {
      status: 'done',
      processed: rates.totalReplies,
      skippedDone: 0,
      costMicro: 0,
      detail: {
        counts: rates.counts,
        totalReplies: rates.totalReplies,
        positiveReplyRate: rates.positiveReplyRate,
        positivePerSend: rates.positivePerSend,
        replyRatePerSend: rates.replyRatePerSend,
        sends,
        target,
        proposal,
        source,
        ...(byTouch ? { byTouch } : {}),
        samples: samplesFor(replies),
      },
    });
    return { run: finished, rates, proposal, runner, source, byTouch };
  } catch (e) {
    await store.finishRun(s, run.id, { status: 'failed', detail: { error: String(e?.message || e).slice(0, 200) } }).catch(() => {});
    throw e;
  }
}
