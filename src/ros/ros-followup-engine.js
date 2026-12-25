/**
 * RankHub ROS — Stale Bid Follow-Up Queue Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Surfaces "Bid Sent" quotes older than N days (default 3) with ready-to-send
 * polite, non-pushy homeowner check-in texts so bids don't die on the vine.
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';

export function buildBidFollowUpQueue({
  jobs = [],
  companyName = 'Your Contractor',
  staleDays = 3,
  now = new Date(),
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const biz = sanitizeContractorCopy(companyName) || 'our team';
  const nowMs = new Date(now).getTime();
  const minAgeMs = Math.max(1, Number(staleDays) || 3) * 86400000;

  const items = (Array.isArray(jobs) ? jobs : [])
    .filter((j) => {
      if (safeProjectId && j?.project_id !== undefined && Number(j.project_id) !== safeProjectId) return false;
      if (String(j.stage || j.status || '').toLowerCase() !== 'bid_submitted') return false;
      const sentMs = Date.parse(j.bid_sent_at || j.updated_at || j.created_at || '');
      if (!Number.isFinite(sentMs)) return false;
      return (nowMs - sentMs) >= minAgeMs;
    })
    .map((j) => {
      const sentMs = Date.parse(j.bid_sent_at || j.updated_at || j.created_at);
      const daysWaiting = Math.floor((nowMs - sentMs) / 86400000);
      const first = sanitizeContractorCopy(j.customer_name || '').split(/\s+/)[0] || 'there';
      const title = sanitizeContractorCopy(j.title || 'your estimate');
      const sms = `Hi ${first}, just checking in from ${biz} on the quote we sent for ${title}. Any questions I can answer for you?`;
      return {
        job_id: j.id ?? null,
        title,
        customer_name: sanitizeContractorCopy(j.customer_name || 'Customer'),
        phone: sanitizeContractorCopy(j.phone || ''),
        days_waiting: daysWaiting,
        amount_display: formatNullHonestMoney(j.amount_cents ?? null),
        sms_text: sms,
        href: j.id ? `/field/board?job=${encodeURIComponent(String(j.id))}` : '/field/board',
      };
    })
    .sort((a, b) => b.days_waiting - a.days_waiting);

  return {
    project_id: safeProjectId,
    stale_days_threshold: Math.max(1, Number(staleDays) || 3),
    count: items.length,
    items,
  };
}
