// Harness Stage 7 — the named detector suite (ladder V76).
// Always-on checks with one-tap fix lists. Each detector is a deterministic,
// workspace+project-scoped READ that returns findings; every finding carries
// the exact next call that would fix the item (its fix descriptor) — the
// suite NEVER executes a fix, edits a row, or queues an approval. A run's
// only possible write is one work-log summary entry, and only when the
// caller asks to log (a scheduled check does; an ad-hoc read does not).
// A detector that throws is reported in detector_errors and never kills the
// run — a blind detector is a finding about the suite, not a crash.
// Thresholds are named constants returned with every run (V137: age
// thresholds sit next to the money thresholds, visible, not buried).

import { q } from '../db.js';
import { config } from '../config.js';

export const detectorsEnabled = () => !!config.harness?.detectors;

export const THRESHOLDS = {
  stale_needs_bid_days: 14,
  draft_estimate_days: 7,
  open_ar_days: 60,
  approval_expiry_hours: 4,
};

const DAY_MS = 24 * 3600 * 1000;
const ageDays = (v, now) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? Math.floor((now - t) / DAY_MS) : null; };

async function staleNeedsBid(ws, pid, now) {
  const rows = await q(`SELECT id, job_code, created_at FROM field_jobs
    WHERE workspace_id = ? AND project_id = ? AND status = 'Needs Bid' AND deleted_at IS NULL
      AND created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT 50`,
    [ws, pid, THRESHOLDS.stale_needs_bid_days]);
  return rows.map((r) => ({
    detector: 'stale_needs_bid', severity: 'warn',
    entity: { job_id: Number(r.id), job_code: r.job_code },
    age_days: ageDays(r.created_at, now),
    message: `Job ${r.job_code} has waited in Needs Bid for ${ageDays(r.created_at, now)} days (threshold ${THRESHOLDS.stale_needs_bid_days}).`,
    fix: { label: 'Open the job and work the bid', tool: 'field/job', action: 'get', args: { job_id: Number(r.id) } },
  }));
}

async function draftEstimateAging(ws, pid, now) {
  const rows = await q(`SELECT id, job_id, name, created_at FROM field_estimates
    WHERE workspace_id = ? AND project_id = ? AND status = 'draft' AND deleted_at IS NULL
      AND created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT 50`,
    [ws, pid, THRESHOLDS.draft_estimate_days]);
  return rows.map((r) => ({
    detector: 'draft_estimate_aging', severity: 'warn',
    entity: { estimate_id: Number(r.id), job_id: Number(r.job_id), name: r.name },
    age_days: ageDays(r.created_at, now),
    message: `Estimate draft "${r.name}" is ${ageDays(r.created_at, now)} days old and still unsent (threshold ${THRESHOLDS.draft_estimate_days}).`,
    fix: { label: 'Open the estimate and finish or send it', tool: 'field/estimate', action: 'get', args: { estimate_id: Number(r.id) } },
  }));
}

async function openArAging(ws, pid, now) {
  const { listOpenItems } = await import('../books/open-items.js');
  const { rows } = await listOpenItems({ workspaceId: ws, projectId: pid }, 'ar');
  const out = [];
  for (const r of rows) {
    if (!r.balance_cents) continue;
    const days = r.age_days != null ? Number(r.age_days) : ageDays(r.due_date || r.on_date, now);
    if (days == null || days <= THRESHOLDS.open_ar_days) continue;
    out.push({
      detector: 'open_ar_aging', severity: 'warn',
      entity: { job_id: r.job_id == null ? null : Number(r.job_id), job_code: r.job_code || null, balance_cents: Number(r.balance_cents), party: r.party || null },
      age_days: days,
      message: `${r.job_code || 'An open item'} carries $${(Number(r.balance_cents) / 100).toFixed(2)} unpaid for ${days} days (threshold ${THRESHOLDS.open_ar_days}).`,
      fix: { label: 'Open the open-items list and chase it', tool: 'books/open-items', action: 'list', args: { side: 'ar' } },
    });
    if (out.length >= 50) break;
  }
  return out;
}

async function approvalExpiryRisk(ws, pid, now) {
  const { listApprovals } = await import('./policy.js');
  const pending = await listApprovals(ws, { status: 'pending', projectId: pid, limit: 200 });
  const out = [];
  for (const a of pending) {
    const exp = a.expires_at ? new Date(a.expires_at).getTime() : NaN;
    if (!Number.isFinite(exp) || exp - now < 0 || exp - now > THRESHOLDS.approval_expiry_hours * 3600 * 1000) continue;
    out.push({
      detector: 'approval_expiry_risk', severity: 'warn',
      entity: { approval_id: a.id, tool: a.tool },
      age_days: null, expires_in_ms: exp - now,
      message: `Approval #${a.id} (${a.tool}) expires in ${Math.max(1, Math.round((exp - now) / 60000))} minutes — undecided, it dies by expiry and nothing runs.`,
      fix: { label: 'Open the approval session and decide it', tool: 'harness/approvals', action: 'session', args: {} },
    });
  }
  return out;
}

async function brainConflictsOpen(ws, pid) {
  const { brainCounts } = await import('./brain/sources.js');
  const counts = await brainCounts(ws).catch(() => null);
  const open = Number(counts?.open_conflicts || 0);
  if (!open) return [];
  return [{
    detector: 'brain_conflicts_open', severity: 'info',
    entity: { open_conflicts: open },
    age_days: null,
    message: `The Brain holds ${open} open knowledge conflicts — documents that disagree. They stay surfaced until the owner pins the winner in the Brain screen.`,
    fix: null, note: 'No tool call fixes a knowledge conflict; the owner pins it in the Brain screen.',
  }];
}

async function duplicatePayoutOpen(ws, pid) {
  if (!config.harness?.moneyOut) return [];
  const rows = await q(`SELECT LOWER(TRIM(payee)) AS payee_key, amount_cents, COUNT(*) AS c, GROUP_CONCAT(id) AS ids
    FROM harness_payout_instructions
    WHERE workspace_id = ? AND project_id = ? AND status IN ('draft','approved_ready')
    GROUP BY payee_key, amount_cents HAVING c > 1 LIMIT 20`, [ws, pid]);
  return rows.map((r) => ({
    detector: 'duplicate_payout_open', severity: 'warn',
    entity: { payee: r.payee_key, amount_cents: Number(r.amount_cents), instruction_ids: String(r.ids).split(',').map(Number) },
    age_days: null,
    message: `${r.c} open payout instructions exist for the same payee and amount ($${(Number(r.amount_cents) / 100).toFixed(2)}) — the duplicate-bill blocker stops new ones; these predate it or came through drafts.`,
    fix: { label: 'Open the payout list and cancel the duplicate', tool: 'harness/payouts', action: 'list', args: {} },
  }));
}

const DETECTORS = [
  ['stale_needs_bid', staleNeedsBid],
  ['draft_estimate_aging', draftEstimateAging],
  ['open_ar_aging', openArAging],
  ['approval_expiry_risk', approvalExpiryRisk],
  ['brain_conflicts_open', brainConflictsOpen],
  ['duplicate_payout_open', duplicatePayoutOpen],
];

export async function runDetectors(workspaceId, { projectId = null, now = Date.now(), log = false, actor = {} } = {}) {
  if (!detectorsEnabled()) {
    const e = new Error('The detector suite rides HARNESS_DETECTORS, which is off.');
    e.code = 'detectors_disabled';
    throw e;
  }
  const ws = Number(workspaceId); const pid = projectId == null ? null : Number(projectId);
  const findings = [];
  const detectorErrors = [];
  for (const [name, fn] of DETECTORS) {
    try {
      const found = await fn(ws, pid, now);
      findings.push(...found);
    } catch (e) {
      detectorErrors.push({ detector: name, code: e.code || 'detector_failed', message: e.message });
    }
  }
  const byDetector = {};
  for (const f of findings) byDetector[f.detector] = (byDetector[f.detector] || 0) + 1;
  if (log && config.harness?.worklog) {
    const { writeEntry } = await import('./worklog.js');
    await writeEntry({
      workspaceId: ws, projectId: pid, tool: 'harness/detectors', state: 'written',
      actor, summary: `Detector run: ${findings.length} findings across ${Object.keys(byDetector).length} detectors${detectorErrors.length ? `; ${detectorErrors.length} detectors errored` : ''}.`,
      resultState: { findings: findings.length, by_detector: byDetector, detector_errors: detectorErrors.length },
      verified: { verified: [], not_checked: ['detector findings are unverified reads — the suite reports, it does not verify outcomes'] },
    }).catch(() => null);
  }
  return {
    generated_at: new Date(now).toISOString(),
    project_id: pid,
    thresholds: { ...THRESHOLDS },
    findings,
    by_detector: byDetector,
    detector_errors: detectorErrors,
    note: 'Detectors report; they never fix. Each finding carries the one-tap fix call for a human or agent to run deliberately.',
  };
}
