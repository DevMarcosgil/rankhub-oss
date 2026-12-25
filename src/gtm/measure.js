// GTM Executors Phase 2, Lane B — pure campaign measurement. No DB, no
// I/O, no status mutation: this module COUNTS replies and PROPOSES a
// verdict. A human (or a later, separately-gated executor) acts on the
// proposal; nothing here can kill, hold or graduate a campaign by itself.
//
// Input shape: measure consumes a plain replies array — each entry may
// be a raw string, a { text } object, or a pre-classified { label }
// object. (There is no clean campaign link for replies in the schema
// today: crm_messages.campaign_id points at crm_campaigns, and
// gtm_campaigns has no reply table — the coordinator wires the source.)
import { classifyReply, LABELS } from './reply-classifier.js';

const labelOf = (r) => {
  if (r == null) return 'other';
  if (typeof r === 'string') return classifyReply(r).label;
  if (typeof r.label === 'string' && LABELS.includes(r.label)) return r.label;
  if (typeof r.text === 'string') return classifyReply(r.text).label;
  if (typeof r.body === 'string') return classifyReply(r.body).label;
  return 'other';
};

// computeRates(replies, sends?)
//   counts            — every label, zero-filled
//   totalReplies      — replies.length
//   positiveReplyRate — positives / total replies (the Dobson north
//                       star); 0 when there are no replies, never NaN
//   positivePerSend   — positives / sends, only when sends is given
//   replyRatePerSend  — total replies / sends, only when sends is given
export function computeRates(replies, sends) {
  const list = Array.isArray(replies) ? replies : [];
  const counts = Object.fromEntries(LABELS.map((l) => [l, 0]));
  for (const r of list) counts[labelOf(r)] += 1;
  const totalReplies = list.length;
  const hasSends = sends != null && Number(sends) > 0;
  return {
    counts,
    totalReplies,
    sends: hasSends ? Number(sends) : null,
    positiveReplyRate: totalReplies ? counts.positive / totalReplies : 0,
    positivePerSend: hasSends ? counts.positive / Number(sends) : null,
    replyRatePerSend: hasSends ? totalReplies / Number(sends) : null,
  };
}

// Verdict thresholds (explicit, and echoed back in the evidence):
//   totalReplies < minReplies (default 20)  -> 'insufficient-data'
//     A rate read on a handful of replies is noise; no proposal is made.
//   rate >= target                          -> 'graduate'
//     The north star is met on enough replies: propose scaling it.
//   rate >= HOLD_FRACTION * target (0.75)   -> 'hold'
//     Near the target: propose holding — more volume or a copy/angle
//     iteration before judging. Exactly 75% of target still holds.
//   rate <  HOLD_FRACTION * target          -> 'kill'
//     Clearly below target on enough replies: propose killing it.
export const HOLD_FRACTION = 0.75;
export const DEFAULT_MIN_REPLIES = 20;
// Rates are fractions; a rate computed as 3/80 must read as exactly the
// 0.75-of-target floor it mathematically is, so comparisons carry a
// 1e-9 epsilon instead of depending on binary float coincidence.
const EPS = 1e-9;

export function proposeVerdict({ rate, target, totalReplies, minReplies = DEFAULT_MIN_REPLIES } = {}) {
  const r = Number(rate) || 0;
  const t = Number(target) || 0;
  const n = Number(totalReplies) || 0;
  const min = Number(minReplies) || DEFAULT_MIN_REPLIES;
  const holdFloor = HOLD_FRACTION * t;
  const evidence = { rate: r, target: t, totalReplies: n, minReplies: min, holdFloor, holdFraction: HOLD_FRACTION };
  // No north-star target = nothing to judge against. Without this guard
  // a missing target reads as 0 and every rate "beats" it — a graduate
  // proposal manufactured from a config gap. Name the gap instead.
  if (target == null || !(t > 0)) return { verdict: 'insufficient-data', evidence: { ...evidence, why: 'No north-star target is set on the campaign — there is nothing to judge the rate against.' } };
  if (n < min) return { verdict: 'insufficient-data', evidence: { ...evidence, why: `${n} replies is below the ${min}-reply minimum — the rate is not readable yet.` } };
  if (r >= t - EPS) return { verdict: 'graduate', evidence: { ...evidence, why: `Positive reply rate ${r} meets or beats the target ${t} on ${n} replies.` } };
  if (r >= holdFloor - EPS) return { verdict: 'hold', evidence: { ...evidence, why: `Rate ${r} is below target ${t} but within the hold band (>= ${holdFloor}).` } };
  return { verdict: 'kill', evidence: { ...evidence, why: `Rate ${r} is below the hold floor ${holdFloor} (75% of target ${t}) on ${n} replies.` } };
}
