// RankHub Routines — the standing AI routines from the routines board
// (~/workspace/your_files/rankhub-routines-brainstorm-2026-12-14.md), built as
// product inside the harness instead of one-off project workflows.
//
// Two kinds of routine:
//   - 'flow' routines are Flows blueprints (graph below). Installing one
//     creates a draft workflow in the project, ship-dark, exactly like a
//     marketplace blueprint. Every customer-facing step is a draft node that
//     pauses for 1-tap owner approval — a routine NEVER sends on its own.
//   - 'scan' routines (added by later routine branches) are scheduled sweeps
//     that write findings to va_routine_findings for the owner to act on.
//
// Everything here sits behind FLOWS_ROUTINES (default OFF): with the flag off
// the catalog endpoints 404 and no page shows the Routines panel.

import { RSI_FLAG, isRsiSeoAeoEnabled, scanRsiSeoAeo } from './rsi-seo.js';

export const ROUTINES_FLAG = 'FLOWS_ROUTINES';

export function isRoutinesEnabled(env = process.env) {
  return String(env?.[ROUTINES_FLAG] ?? '0') === '1';
}

// ---------------------------------------------------------------------------
// R-09 — Speed-to-Lead First Text (board #1 build priority)
// Trigger: a new field job is created (CRM event 'job.created', mapped to the
// flow event 'lead.created' in dispatcher.js). The generic lead template
// (roofing-lead-to-draft-estimate) also drafts an intro text, but it is a
// one-off starter template chained to estimate creation; R-09 is the standing
// routine: it fires on EVERY new lead, personalizes name / service / area
// from the lead payload, and its only job is the first text, drafted within
// minutes, waiting for the owner's tap.
// ---------------------------------------------------------------------------
const SPEED_TO_LEAD_BLUEPRINT = Object.freeze({
  template_key: 'routine-speed-to-lead-first-text',
  name: 'Routine R-09 · Speed-to-Lead First Text',
  trade_pack: 'all',
  description: 'Standing routine: when a new lead lands, draft a personalized first text (name, service, area) for 1-tap owner approval. Never auto-sends.',
  trigger_kind: 'rankhub_event',
  trigger_event_key: 'lead.created',
  graph: {
    nodes: [
      {
        id: 'n_trigger',
        name: 'New Lead Created',
        type: 'trigger.rankhub_event',
        position: [80, 140],
        parameters: { event_key: 'lead.created' },
      },
      {
        id: 'n_set',
        name: 'Personalize From Lead',
        type: 'logic.set',
        position: [340, 140],
        parameters: {
          fields: {
            customer_name: '{{ $json.customer_name | trim | default("there") }}',
            customer_phone: '{{ $json.customer_phone | trim }}',
            service: '{{ $json.service | trim | default("your project") }}',
            area: '{{ $json.area | trim | default("your area") }}',
          },
        },
      },
      {
        id: 'n_sms',
        name: 'Draft First Text',
        type: 'external.sms_draft',
        position: [600, 140],
        parameters: {
          to: '{{ $json.customer_phone }}',
          message: 'Hi {{ $json.customer_name }}, thanks for reaching out about {{ $json.service }} in {{ $json.area }}. We just got your request and would be glad to take a look. What time works for a quick visit?',
        },
      },
    ],
    connections: {
      'New Lead Created': { main: [[{ node: 'Personalize From Lead', type: 'main', index: 0 }]] },
      'Personalize From Lead': { main: [[{ node: 'Draft First Text', type: 'main', index: 0 }]] },
    },
  },
});

// ---------------------------------------------------------------------------
// Scan routines: findings store + board cleanup sweep (R-101).
// A scan reads the project's own records (scoped workspace_id + project_id on
// every query) and writes findings to va_routine_findings (migration 815).
// Scans NEVER mutate the records they inspect — the owner taps the fix.
// ---------------------------------------------------------------------------
export function createRoutineFindingsStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createRoutineFindingsStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }
  const mem = [];
  let seq = 1;

  // Persist one scan run: upsert the findings it produced, and resolve any
  // still-open findings from earlier runs of the same routine that this run
  // no longer sees (the problem went away). Owner-set acked/done rows are
  // left alone until their problem disappears.
  async function recordScan(scope, routineKey, findings, now = new Date()) {
    const seen = new Set(findings.map((f) => f.finding_key));
    let resolved = 0;
    if (inMemory) {
      for (const f of findings) {
        const existing = mem.find((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && r.routine_key === routineKey && r.finding_key === f.finding_key);
        if (existing) {
          existing.title = f.title;
          existing.severity = f.severity;
          existing.detail = f.detail || null;
          existing.last_seen_at = now;
          if (existing.status === 'resolved') { existing.status = 'open'; existing.resolved_at = null; }
        } else {
          mem.push({
            id: seq++, workspace_id: scope.workspaceId, project_id: scope.projectId,
            routine_key: routineKey, finding_key: f.finding_key, check_key: f.check_key,
            severity: f.severity, title: f.title, detail: f.detail || null,
            status: 'open', first_seen_at: now, last_seen_at: now, resolved_at: null,
          });
        }
      }
      for (const r of mem) {
        if (r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && r.routine_key === routineKey && r.status === 'open' && !seen.has(r.finding_key)) {
          r.status = 'resolved'; r.resolved_at = now; resolved += 1;
        }
      }
      return { recorded: findings.length, resolved };
    }
    for (const f of findings) {
      await pool.query(
        `INSERT INTO va_routine_findings (workspace_id, project_id, routine_key, finding_key, check_key, severity, title, detail_json, status, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
         ON DUPLICATE KEY UPDATE check_key = VALUES(check_key), severity = VALUES(severity), title = VALUES(title),
           detail_json = VALUES(detail_json), last_seen_at = VALUES(last_seen_at),
           status = IF(status = 'resolved', 'open', status), resolved_at = IF(status = 'resolved', NULL, resolved_at)`,
        [scope.workspaceId, scope.projectId, routineKey, f.finding_key, f.check_key, f.severity, f.title, f.detail ? JSON.stringify(f.detail) : null, now, now]
      );
    }
    const [open] = await pool.query(
      `SELECT finding_key FROM va_routine_findings WHERE workspace_id = ? AND project_id = ? AND routine_key = ? AND status = 'open'`,
      [scope.workspaceId, scope.projectId, routineKey]
    );
    for (const row of open) {
      if (!seen.has(row.finding_key)) {
        await pool.query(
          `UPDATE va_routine_findings SET status = 'resolved', resolved_at = ? WHERE workspace_id = ? AND project_id = ? AND routine_key = ? AND finding_key = ?`,
          [now, scope.workspaceId, scope.projectId, routineKey, row.finding_key]
        );
        resolved += 1;
      }
    }
    return { recorded: findings.length, resolved };
  }

  async function listFindings(scope, { routineKey = null, status = 'open', limit = 200 } = {}) {
    const maxRows = Math.min(Math.max(Number(limit) || 200, 1), 500);
    if (inMemory) {
      return mem
        .filter((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && (!routineKey || r.routine_key === routineKey) && (!status || r.status === status))
        .slice(-maxRows).reverse();
    }
    const params = [scope.workspaceId, scope.projectId];
    let sql = 'SELECT * FROM va_routine_findings WHERE workspace_id = ? AND project_id = ?';
    if (routineKey) { sql += ' AND routine_key = ?'; params.push(routineKey); }
    if (status) { sql += ' AND status = ?'; params.push(status); }
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(maxRows);
    const [rows] = await pool.query(sql, params);
    return rows.map((r) => ({ ...r, detail: r.detail_json ? JSON.parse(r.detail_json) : null }));
  }

  return { recordScan, listFindings };
}

// Query helper for the later scanners (R-38/R-94/R-68/R-10/R-23): returns
// the rows array from a promise pool.
async function rows(pool, sql, params) {
  const [r] = await pool.query(sql, params);
  return r;
}

const DAY_MS = 86400000;
function daysBetween(from, to) {
  return Math.floor((to.getTime() - new Date(from).getTime()) / DAY_MS);
}

// R-101 — Board Cleanup Sweep (weekly). Every check from the board spec:
// wrong status, aging Needs Bid, duplicates, missing data, unsent draft
// estimates, completed-but-uninvoiced, canceled jobs still on the board,
// idle contacts, unlinked photos, overdue tasks. Read-only.
export async function scanBoardCleanup(pool, scope, {
  now = new Date(),
  needsBidAgeDays = 14,
  idleContactDays = 30,
  draftEstimateDays = 2,
} = {}) {
  const W = scope.workspaceId;
  const P = scope.projectId;
  const findings = [];
  const add = (check_key, severity, finding_key, title, detail) => findings.push({ check_key, severity, finding_key, title, detail });

  const [wonRows] = await pool.query(
    `SELECT j.id, j.job_code FROM field_jobs j
      WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL AND j.status = 'Bid Submitted'
        AND (j.date_contract IS NOT NULL OR EXISTS (
          SELECT 1 FROM crm_documents d WHERE d.field_job_id = j.id AND d.workspace_id = ? AND d.project_id = ?
            AND d.kind = 'estimate' AND d.status IN ('accepted', 'invoiced')))`,
    [W, P, W, P]
  );
  for (const j of wonRows) {
    add('won_still_bid_submitted', 'warn', `job:${j.id}:won-still-bid-submitted`,
      `Job ${j.job_code} looks won (contract date or accepted estimate) but still sits in Bid Submitted`,
      { job_id: Number(j.id), job_code: j.job_code, suggested_status: 'Sold' });
  }

  const needsBidCutoff = new Date(now.getTime() - needsBidAgeDays * DAY_MS);
  const [agingRows] = await pool.query(
    `SELECT id, job_code, created_at FROM field_jobs
      WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND status = 'Needs Bid' AND created_at < ?`,
    [W, P, needsBidCutoff]
  );
  for (const j of agingRows) {
    const age = daysBetween(j.created_at, now);
    add('needs_bid_aging', 'warn', `job:${j.id}:needs-bid-aging`,
      `Job ${j.job_code} has waited in Needs Bid for ${age} days`,
      { job_id: Number(j.id), job_code: j.job_code, age_days: age });
  }

  const [dupRows] = await pool.query(
    `SELECT contact_id, LOWER(TRIM(address)) AS addr, COUNT(*) AS n, GROUP_CONCAT(id) AS ids, GROUP_CONCAT(job_code) AS codes
       FROM field_jobs
      WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND contact_id IS NOT NULL AND TRIM(address) <> ''
      GROUP BY contact_id, LOWER(TRIM(address)) HAVING COUNT(*) > 1`,
    [W, P]
  );
  for (const d of dupRows) {
    add('duplicate_jobs', 'warn', `dup:${d.contact_id}:${String(d.addr).slice(0, 80)}`,
      `${d.n} active jobs for the same customer at "${d.addr}" — possible duplicates (${d.codes})`,
      { contact_id: Number(d.contact_id), address: d.addr, job_ids: String(d.ids).split(',').map(Number), job_codes: String(d.codes).split(',') });
  }

  const [missingRows] = await pool.query(
    `SELECT j.id, j.job_code, j.contact_id, j.address, c.phone AS contact_phone
       FROM field_jobs j LEFT JOIN crm_contacts c ON c.id = j.contact_id AND c.workspace_id = ?
      WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL
        AND j.status NOT IN ('Canceled', 'Paid')
        AND (TRIM(j.address) = '' OR j.contact_id IS NULL OR c.phone IS NULL OR TRIM(c.phone) = '')`,
    [W, W, P]
  );
  for (const j of missingRows) {
    const missing = [];
    if (!String(j.address || '').trim()) missing.push('address');
    if (j.contact_id == null) missing.push('contact');
    else if (!String(j.contact_phone || '').trim()) missing.push('phone');
    add('missing_data', 'info', `job:${j.id}:missing-data`,
      `Job ${j.job_code} is missing ${missing.join(', ')}`,
      { job_id: Number(j.id), job_code: j.job_code, missing });
  }

  const draftCutoff = new Date(now.getTime() - draftEstimateDays * DAY_MS);
  const [draftRows] = await pool.query(
    `SELECT id, number, title, total_cents, field_job_id, created_at FROM crm_documents
      WHERE workspace_id = ? AND project_id = ? AND kind = 'estimate' AND status = 'draft' AND created_at < ?`,
    [W, P, draftCutoff]
  );
  for (const d of draftRows) {
    const age = daysBetween(d.created_at, now);
    add('draft_estimate_unsent', 'warn', `doc:${d.id}:draft-estimate-unsent`,
      `Estimate ${d.number || d.id} (${d.title || 'untitled'}) drafted ${age} days ago and never sent`,
      { document_id: Number(d.id), job_id: d.field_job_id ? Number(d.field_job_id) : null, total_cents: Number(d.total_cents), age_days: age });
  }

  const [uninvoicedRows] = await pool.query(
    `SELECT j.id, j.job_code FROM field_jobs j
      WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL
        AND j.status NOT IN ('Canceled', 'Paid')
        AND (j.status = 'Completed' OR j.date_completed IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM crm_documents d WHERE d.field_job_id = j.id AND d.workspace_id = ? AND d.project_id = ?
            AND d.kind = 'invoice' AND d.status <> 'void')`,
    [W, P, W, P]
  );
  for (const j of uninvoicedRows) {
    add('completed_not_invoiced', 'warn', `job:${j.id}:completed-not-invoiced`,
      `Job ${j.job_code} is completed but has no invoice`,
      { job_id: Number(j.id), job_code: j.job_code });
  }

  const [canceledRows] = await pool.query(
    `SELECT id, job_code FROM field_jobs
      WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND status = 'Canceled'`,
    [W, P]
  );
  for (const j of canceledRows) {
    add('canceled_on_board', 'info', `job:${j.id}:canceled-on-board`,
      `Canceled job ${j.job_code} is still on the active board`,
      { job_id: Number(j.id), job_code: j.job_code, suggested_action: 'archive' });
  }

  const idleCutoff = new Date(now.getTime() - idleContactDays * DAY_MS);
  const [idleRows] = await pool.query(
    `SELECT c.id, c.name, c.created_at FROM crm_contacts c
      WHERE c.workspace_id = ? AND c.project_id = ? AND c.archived_at IS NULL AND c.created_at < ?
        AND NOT EXISTS (SELECT 1 FROM field_jobs j WHERE j.contact_id = c.id AND j.workspace_id = ?)
        AND NOT EXISTS (SELECT 1 FROM crm_documents d WHERE d.contact_id = c.id AND d.workspace_id = ?)
      ORDER BY c.created_at ASC LIMIT 100`,
    [W, P, idleCutoff, W, W]
  );
  for (const c of idleRows) {
    add('idle_contact', 'info', `contact:${c.id}:idle`,
      `Contact ${c.name} has had no job or document in ${daysBetween(c.created_at, now)} days`,
      { contact_id: Number(c.id), name: c.name });
  }

  const [photoRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM field_photos
      WHERE workspace_id = ? AND project_id = ? AND job_id IS NULL AND deleted_at IS NULL`,
    [W, P]
  );
  const unlinked = Number(photoRows[0]?.n || 0);
  if (unlinked > 0) {
    add('unlinked_photos', 'info', 'photos:unlinked',
      `${unlinked} photo${unlinked === 1 ? ' is' : 's are'} not linked to any job`,
      { count: unlinked });
  }

  const [taskRows] = await pool.query(
    `SELECT id, title, due_at FROM crm_tasks
      WHERE workspace_id = ? AND project_id = ? AND completed_at IS NULL AND due_at IS NOT NULL AND due_at < ?
      ORDER BY due_at ASC LIMIT 100`,
    [W, P, now]
  );
  for (const t of taskRows) {
    add('overdue_task', 'warn', `task:${t.id}:overdue`,
      `Task "${t.title}" is overdue by ${daysBetween(t.due_at, now)} days`,
      { task_id: Number(t.id), title: t.title, due_at: t.due_at });
  }

  return findings;
}

// R-59 — Bid Follow-up Cadence (daily). The production CRR pack already has a
// bid follow-up FLOW (project 2 workflows, Dec 14); what no standing routine
// owned was the cadence itself: which open bids hit day 2 / 7 / 21 today, with
// the follow-up already drafted. This scan is that tracker. It reads jobs
// still in Bid Submitted whose proposal was sent (field_proposals.sent_at),
// and emits ONE finding per bid — for the furthest cadence step reached —
// carrying a ready follow-up draft in detail.draft_message. The owner sends
// with one tap from the finding; the scan never sends. When the bid moves
// (sold, lost, canceled) the finding resolves on the next run.
export const BID_FOLLOWUP_STEPS = Object.freeze([2, 7, 21]);

export function bidFollowupDraft(stepDay, { customerName, jobCode, amountCents }) {
  const name = String(customerName || 'there').trim() || 'there';
  const amount = amountCents != null ? ` ($${(Number(amountCents) / 100).toLocaleString('en-US')})` : '';
  if (stepDay >= 21) {
    return `Hi ${name}, last check-in on the proposal we sent for job ${jobCode}. If the timing or the price isn't right, tell me and I'll adjust it or close it out — no pressure either way.`;
  }
  if (stepDay >= 7) {
    return `Hi ${name}, following up on your proposal${amount} for job ${jobCode}. We can still hold a spot on the schedule — want me to walk you through the options?`;
  }
  return `Hi ${name}, just checking in on the proposal we sent for job ${jobCode}. Any questions I can answer about it?`;
}

export async function scanBidFollowupCadence(pool, scope, { now = new Date() } = {}) {
  const W = scope.workspaceId;
  const P = scope.projectId;
  const [rows] = await pool.query(
    `SELECT j.id, j.job_code, j.price_cents, j.contact_id, c.name AS customer_name, c.phone AS customer_phone,
            MAX(p.sent_at) AS sent_at
       FROM field_jobs j
       JOIN field_proposals p ON p.job_id = j.id AND p.workspace_id = ? AND p.project_id = ? AND p.status = 'sent' AND p.sent_at IS NOT NULL
       LEFT JOIN crm_contacts c ON c.id = j.contact_id AND c.workspace_id = ?
      WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL AND j.status = 'Bid Submitted'
      GROUP BY j.id, j.job_code, j.price_cents, j.contact_id, c.name, c.phone`,
    [W, P, W, W, P]
  );
  const findings = [];
  for (const r of rows) {
    const age = daysBetween(r.sent_at, now);
    const step = [...BID_FOLLOWUP_STEPS].reverse().find((s) => age >= s);
    if (!step) continue;
    findings.push({
      check_key: 'bid_followup_due',
      severity: step >= 21 ? 'warn' : 'info',
      finding_key: `job:${r.id}:bid-followup:day${step}`,
      title: `Bid ${r.job_code} is at day ${age} with no answer — day-${step} follow-up is drafted`,
      detail: {
        job_id: Number(r.id),
        job_code: r.job_code,
        contact_id: r.contact_id ? Number(r.contact_id) : null,
        customer_name: r.customer_name || null,
        customer_phone: r.customer_phone || null,
        amount_cents: r.price_cents != null ? Number(r.price_cents) : null,
        step_day: step,
        days_since_sent: age,
        draft_message: bidFollowupDraft(step, { customerName: r.customer_name, jobCode: r.job_code, amountCents: r.price_cents }),
      },
    });
  }
  return findings;
}

// R-17 — Estimate Aging Chase (daily). R-101's sweep also flags unsent draft
// estimates (one line in a board-wide list, at 2 days); R-17 is the dedicated
// chase: every CRM estimate still in draft past the threshold gets its own
// finding carrying the job, the amount, the customer, and the text that
// should go out WITH the estimate — so the owner's whole job is: open the
// finding, send the estimate, paste the text. Sorted oldest-first.
export function estimateAgingDraft({ customerName, jobCode, title, amountCents }) {
  const name = String(customerName || 'there').trim() || 'there';
  const amount = amountCents != null && Number(amountCents) > 0 ? ` — $${(Number(amountCents) / 100).toLocaleString('en-US')}` : '';
  const what = jobCode ? ` for job ${jobCode}` : (title ? ` for "${title}"` : '');
  return `Hi ${name}, here's the estimate we put together${what}${amount}. Take a look and tell me what questions you have — happy to walk through it.`;
}

export async function scanEstimateAging(pool, scope, { now = new Date(), thresholdDays = 3 } = {}) {
  const W = scope.workspaceId;
  const P = scope.projectId;
  const cutoff = new Date(now.getTime() - thresholdDays * DAY_MS);
  const [rows] = await pool.query(
    `SELECT d.id, d.number, d.title, d.total_cents, d.field_job_id, d.contact_id, d.created_at,
            c.name AS customer_name, c.phone AS customer_phone, j.job_code
       FROM crm_documents d
       LEFT JOIN crm_contacts c ON c.id = d.contact_id AND c.workspace_id = ?
       LEFT JOIN field_jobs j ON j.id = d.field_job_id AND j.workspace_id = ?
      WHERE d.workspace_id = ? AND d.project_id = ? AND d.kind = 'estimate' AND d.status = 'draft' AND d.created_at < ?
      ORDER BY d.created_at ASC LIMIT 200`,
    [W, W, W, P, cutoff]
  );
  return rows.map((d) => {
    const age = daysBetween(d.created_at, now);
    return {
      check_key: 'estimate_aging',
      severity: age >= 7 ? 'warn' : 'info',
      finding_key: `doc:${d.id}:estimate-aging`,
      title: `Estimate ${d.number || d.id} (${d.title || 'untitled'}) has sat unsent for ${age} days — $${(Number(d.total_cents) / 100).toLocaleString('en-US')} of finished work earning nothing`,
      detail: {
        document_id: Number(d.id),
        number: d.number || null,
        title: d.title || null,
        total_cents: Number(d.total_cents),
        job_id: d.field_job_id ? Number(d.field_job_id) : null,
        job_code: d.job_code || null,
        contact_id: d.contact_id ? Number(d.contact_id) : null,
        customer_name: d.customer_name || null,
        customer_phone: d.customer_phone || null,
        age_days: age,
        draft_message: estimateAgingDraft({ customerName: d.customer_name, jobCode: d.job_code, title: d.title, amountCents: d.total_cents }),
      },
    };
  });
}

// R-38 — Review Ask After Paid Job (daily). The review-request engine
// (src/ros/ros-review-request-engine.js) and its job-page composer already
// exist; what was missing is the trigger — nobody opens the composer for a
// job that just got paid. This scan finds jobs that turned Paid in the last
// 14 days, builds the ask with the REAL engine (job-grounded copy, "a
// repair" wording, consent gates respected — a blocked job produces no
// finding), and files it as a finding whose detail carries the ready draft.
// The owner sends from the job's review composer; nothing auto-sends.
export async function scanReviewAsks(pool, { workspaceId, projectId }) {
  const jobs = await rows(pool, `
    SELECT j.id, j.job_code
      FROM field_jobs j
     WHERE j.workspace_id = ? AND j.project_id = ?
       AND j.status = 'Paid' AND j.archived_at IS NULL
       AND j.status_changed_at >= NOW() - INTERVAL 14 DAY
     ORDER BY j.status_changed_at DESC LIMIT 50`, [workspaceId, projectId]);
  if (!jobs.length) return [];
  // Dynamic imports: the ROS adapter already reaches back into this module
  // for Today, so a static import here would close a load cycle.
  const { createRosStoreAdapter } = await import('../ros/ros-store-adapter.js');
  const { jobReviewPreview } = await import('../ros/ros-review-request-engine.js');
  const store = createRosStoreAdapter({ workspaceId, projectId, userId: null, role: 'owner' });
  const findings = [];
  for (const job of jobs) {
    let preview;
    try { preview = await jobReviewPreview(store, projectId, job.id); } catch { continue; }
    const review = preview?.review;
    if (!review?.ready || (!review.sms_text && !review.email_body)) continue;
    findings.push({
      finding_key: `job:${job.id}:review-ask`,
      check_key: 'review_ask_due',
      severity: 'info',
      title: `${job.job_code} is paid — the review ask for ${preview.customerName || 'the customer'} is drafted`,
      detail: {
        job_id: job.id,
        job_code: job.job_code,
        customer: preview.customerName || null,
        draft_sms: review.sms_text || null,
        draft_email_subject: review.email_subject || null,
        draft_email_body: review.email_body || null,
        review_url: preview.reviewUrl || null,
        composer: `/ros/jobs/${job.id}/review?project=${projectId}`,
      },
    });
  }
  return findings;
}

// R-33 — Board-vs-Bank Truth Check (weekly). For every invoice, three records
// should agree: the document's status, its paid_cents ledger figure, and the
// payment evidence (crm_manual_payments recorded by staff + crm_pay_transactions
// from the card processor, net of succeeded refunds). When they disagree, the
// board is lying to somebody — the case that already happened: an invoice
// "Paid" on the board while the processor said overdue. Read-only; money is
// integer cents everywhere.
export async function scanBoardVsBank(pool, scope, { now = new Date() } = {}) {
  const W = scope.workspaceId;
  const P = scope.projectId;
  void now;
  const [rows] = await pool.query(
    `SELECT d.id, d.number, d.title, d.status, d.total_cents, d.paid_cents, d.credited_cents, d.field_job_id,
            j.job_code,
            COALESCE(mp.manual_cents, 0) AS manual_cents,
            COALESCE(tx.succeeded_cents, 0) AS succeeded_cents,
            COALESCE(tx.refunded_cents, 0) AS refunded_cents,
            COALESCE(tx.failed_count, 0) AS failed_count,
            COALESCE(tx.pending_count, 0) AS pending_count
       FROM crm_documents d
       LEFT JOIN field_jobs j ON j.id = d.field_job_id AND j.workspace_id = ?
       LEFT JOIN (SELECT document_id, SUM(amount_cents) AS manual_cents FROM crm_manual_payments
                   WHERE workspace_id = ? AND project_id = ? GROUP BY document_id) mp ON mp.document_id = d.id
       LEFT JOIN (SELECT document_id,
                         SUM(CASE WHEN status = 'succeeded' THEN amount_cents ELSE 0 END) AS succeeded_cents,
                         SUM(CASE WHEN status = 'succeeded' THEN refunded_cents ELSE 0 END) AS refunded_cents,
                         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
                         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count
                    FROM crm_pay_transactions
                   WHERE workspace_id = ? AND project_id = ? GROUP BY document_id) tx ON tx.document_id = d.id
      WHERE d.workspace_id = ? AND d.project_id = ? AND d.kind = 'invoice' AND d.status <> 'void'`,
    [W, W, P, W, P, W, P]
  );
  const findings = [];
  const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  for (const d of rows) {
    const total = Number(d.total_cents);
    const paid = Number(d.paid_cents);
    const credited = Number(d.credited_cents);
    const evidence = Number(d.manual_cents) + Number(d.succeeded_cents) - Number(d.refunded_cents);
    const label = `Invoice ${d.number || d.id}${d.job_code ? ` (job ${d.job_code})` : ''}`;
    const base = { document_id: Number(d.id), job_id: d.field_job_id ? Number(d.field_job_id) : null, total_cents: total, paid_cents: paid, evidence_cents: evidence };
    if (d.status === 'paid' && paid + credited < total) {
      findings.push({
        check_key: 'paid_but_short', severity: 'warn', finding_key: `doc:${d.id}:paid-but-short`,
        title: `${label} is marked Paid but only ${money(paid + credited)} of ${money(total)} is covered — ${money(total - paid - credited)} is still owed`,
        detail: { ...base, short_cents: total - paid - credited },
      });
    }
    if (d.status === 'paid' && evidence <= 0 && total > 0) {
      findings.push({
        check_key: 'paid_no_evidence', severity: 'warn', finding_key: `doc:${d.id}:paid-no-evidence`,
        title: `${label} is marked Paid with no payment on record (no manual payment, no succeeded card charge)`,
        detail: { ...base, failed_charges: Number(d.failed_count), pending_charges: Number(d.pending_count) },
      });
    }
    if (d.status !== 'paid' && total > 0 && evidence >= total) {
      findings.push({
        check_key: 'money_in_status_stale', severity: 'warn', finding_key: `doc:${d.id}:money-in-status-stale`,
        title: `${label} has ${money(evidence)} paid against it but still shows "${d.status}" — the money arrived, the board didn't`,
        detail: { ...base, board_status: d.status },
      });
    }
    if (evidence > 0 && paid !== evidence) {
      findings.push({
        check_key: 'ledger_drift', severity: 'info', finding_key: `doc:${d.id}:ledger-drift`,
        title: `${label}: the invoice ledger says ${money(paid)} paid, the payment records say ${money(evidence)} — off by ${money(Math.abs(paid - evidence))}`,
        detail: { ...base, drift_cents: paid - evidence },
      });
    }
    if (d.status === 'paid' && Number(d.failed_count) > 0 && Number(d.succeeded_cents) <= 0 && Number(d.manual_cents) <= 0) {
      findings.push({
        check_key: 'failed_at_processor', severity: 'warn', finding_key: `doc:${d.id}:failed-at-processor`,
        title: `${label} is marked Paid but its card charge FAILED at the processor and nothing else covers it`,
        detail: { ...base, failed_charges: Number(d.failed_count) },
      });
    }
  }
  return findings;
}

// R-94 — Board Truth Audit (weekly). R-101 checks board HYGIENE (stale,
// duplicated, unlinked); R-33 checks invoice money. R-94 checks whether the
// board's claims about a job are TRUE against its own records: a stage with
// no bid behind it, a won amount that disagrees with the accepted estimate,
// a completion date on an unfinished job, a schedule date already past, a
// contact linked from another project, a "won" stage with nothing won.
// Read-only; every finding carries the exact correction in plain words.
export async function scanBoardTruthAudit(pool, { workspaceId, projectId }) {
  const findings = [];
  const add = (job, checkKey, title, fix) => findings.push({
    finding_key: `job:${job.id}:${checkKey}`,
    check_key: checkKey,
    severity: 'warn',
    title,
    detail: { job_id: job.id, job_code: job.job_code, suggested_fix: fix },
  });
  const scope = [workspaceId, projectId];

  // Stage claims a bid was submitted, but no sent estimate/proposal exists.
  for (const j of await rows(pool, `
    SELECT j.id, j.job_code FROM field_jobs j
     WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL AND j.status = 'Bid Submitted'
       AND NOT EXISTS (SELECT 1 FROM crm_documents d WHERE d.workspace_id = j.workspace_id AND d.project_id = j.project_id
                        AND d.field_job_id = j.id AND d.kind IN ('estimate', 'proposal') AND d.status IN ('sent', 'accepted', 'invoiced', 'paid'))
       AND NOT EXISTS (SELECT 1 FROM field_proposals p WHERE p.workspace_id = j.workspace_id AND p.project_id = j.project_id
                        AND p.job_id = j.id AND p.sent_at IS NOT NULL)`, scope)) {
    add(j, 'stage_without_bid', `${j.job_code} says Bid Submitted, but no bid was ever sent on it`,
      'Send the estimate, or move the job back to Needs Bid.');
  }
  // Won amount disagrees with the accepted estimate.
  for (const j of await rows(pool, `
    SELECT j.id, j.job_code, j.price_cents AS amount_cents, d.total_cents
      FROM field_jobs j
      JOIN crm_documents d ON d.workspace_id = j.workspace_id AND d.project_id = j.project_id
       AND d.field_job_id = j.id AND d.kind = 'estimate' AND d.status IN ('accepted', 'invoiced')
     WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL
       AND j.price_cents IS NOT NULL AND j.price_cents > 0 AND d.total_cents > 0
       AND j.price_cents <> d.total_cents`, scope)) {
    add(j, 'won_amount_mismatch', `${j.job_code} is on the board at $${(j.amount_cents / 100).toFixed(2)} but the accepted estimate says $${(j.total_cents / 100).toFixed(2)}`,
      'Correct the job value to match the accepted estimate, or re-issue the estimate if the scope changed.');
  }
  // Completion date recorded on a job that is not finished.
  for (const j of await rows(pool, `
    SELECT id, job_code FROM field_jobs
     WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL
       AND date_completed IS NOT NULL
       AND status IN ('Needs Bid', 'Bid Submitted', 'Scheduled', 'In Progress')`, scope)) {
    add(j, 'completed_date_lie', `${j.job_code} has a completion date but its stage says it is not finished`,
      'Finish the job (move it to Completed) or clear the completion date.');
  }
  // Still "Scheduled" for a date that has already passed.
  for (const j of await rows(pool, `
    SELECT id, job_code, DATE_FORMAT(date_build_start, '%Y-%m-%d') AS ds FROM field_jobs
     WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL
       AND status = 'Scheduled' AND date_build_start IS NOT NULL AND date_build_start < CURDATE()`, scope)) {
    add(j, 'schedule_in_past', `${j.job_code} is still Scheduled for ${j.ds}, which has passed`,
      'Reschedule it, start it, or move it back — a past schedule date means the day was missed.');
  }
  // Contact linked from a different project (cross-scope link).
  for (const j of await rows(pool, `
    SELECT j.id, j.job_code FROM field_jobs j
      JOIN crm_contacts c ON c.id = j.contact_id
     WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL
       AND j.contact_id IS NOT NULL
       AND (c.workspace_id <> j.workspace_id OR c.project_id <> j.project_id)`, scope)) {
    add(j, 'contact_cross_scope', `${j.job_code} is linked to a contact that belongs to a different project`,
      'Re-link the job to the customer record in this project — cross-project links leak data between businesses.');
  }
  // In a won stage with nothing won: no accepted estimate, no contract date.
  for (const j of await rows(pool, `
    SELECT j.id, j.job_code, j.status FROM field_jobs j
     WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL
       AND j.status IN ('Sold', 'In Progress', 'Completed', 'Paid')
       AND j.date_contract IS NULL
       AND NOT EXISTS (SELECT 1 FROM crm_documents d WHERE d.workspace_id = j.workspace_id AND d.project_id = j.project_id
                        AND d.field_job_id = j.id AND d.kind = 'estimate' AND d.status IN ('accepted', 'invoiced'))`, scope)) {
    add(j, 'won_without_evidence', `${j.job_code} sits in ${j.status} with no accepted estimate and no contract date`,
      'Attach the accepted estimate or set the contract date — or move the job back if it was never won.');
  }
  return findings;
}

// R-68 — Inbox Triage (daily). Every open conversation in the CRM inbox
// whose latest message is an unanswered inbound is classified lead / money /
// admin / noise by deterministic keyword rules. Leads are BOARDED: a Needs
// Bid job is created from the conversation (the one write this routine is
// allowed — it is an internal record, never a customer-facing send; the
// standing lead-intake rule Marcos set Dec 14). Money items surface as
// same-day findings. Admin and noise are only counted in the digest
// finding, so the owner reads one line instead of the whole inbox.
const TRIAGE_NOISE = /unsubscribe|out of office|automatic reply|delivery (status|failure)|mailer-daemon|do not reply|noreply/i;
const TRIAGE_MONEY = /invoice|payment|paid|billing|refund|card (declined|charged)|balance due|amount due|check (is|was) (in|sent)|venmo|zelle/i;
const TRIAGE_LEAD = /quote|estimate|how much|price|cost to|repair|leak|replace|install|schedule|available|need (a|someone|help)|looking for|water (in|on)|roof|gutter|drain/i;

export function classifyInboundMessage(text) {
  const t = String(text || '');
  if (TRIAGE_NOISE.test(t)) return 'noise';
  if (TRIAGE_MONEY.test(t)) return 'money';
  if (TRIAGE_LEAD.test(t)) return 'lead';
  return 'admin';
}

export async function scanInboxTriage(pool, { workspaceId, projectId }) {
  const convs = await rows(pool, `
    SELECT v.id, v.contact_id, v.channel, c.name AS contact_name, c.phone AS contact_phone,
           c.is_sample, m.body AS last_body, m.subject AS last_subject
      FROM crm_conversations v
      JOIN crm_contacts c ON c.id = v.contact_id AND c.workspace_id = v.workspace_id
      JOIN crm_messages m ON m.id = v.last_message_id AND m.workspace_id = v.workspace_id
     WHERE v.workspace_id = ? AND v.project_id = ? AND v.status = 'open'
       AND m.direction = 'inbound'
       AND v.last_message_at >= NOW() - INTERVAL 2 DAY
     ORDER BY v.last_message_at DESC LIMIT 100`, [workspaceId, projectId]);
  const findings = [];
  const counts = { lead: 0, money: 0, admin: 0, noise: 0, boarded: 0 };
  let createJobTx = null;
  for (const v of convs) {
    const kind = classifyInboundMessage(`${v.last_subject || ''} ${v.last_body || ''}`);
    counts[kind] += 1;
    if (kind === 'money') {
      findings.push({
        finding_key: `conv:${v.id}:money`,
        check_key: 'inbox_money_item',
        severity: 'warn',
        title: `Money item in the inbox from ${v.contact_name || 'a contact'} — check it today`,
        detail: { conversation_id: v.id, contact_id: v.contact_id, channel: v.channel, preview: String(v.last_body || '').slice(0, 200) },
      });
    }
    if (kind === 'lead' && !Number(v.is_sample)) {
      // Board it unless this contact already has a recent job or the thread
      // already has an outbound reply (handled elsewhere).
      const [existing] = await rows(pool, `
        SELECT id FROM field_jobs WHERE workspace_id = ? AND project_id = ? AND contact_id = ?
          AND archived_at IS NULL AND status <> 'Canceled' AND created_at >= NOW() - INTERVAL 30 DAY LIMIT 1`,
        [workspaceId, projectId, v.contact_id]);
      const [replied] = await rows(pool, `
        SELECT id FROM crm_messages WHERE workspace_id = ? AND conversation_id = ? AND direction = 'outbound' LIMIT 1`,
        [workspaceId, v.id]);
      if (!existing && !replied) {
        if (!createJobTx) {
          ({ createJobTx } = await import('../field/store.js'));
        }
        const job = await createJobTx(
          { workspaceId, projectId, userId: null },
          {
            customer_name: v.contact_name || 'Inbox lead',
            contact_id: v.contact_id,
            customer_phone: v.contact_phone || undefined,
            status: 'Needs Bid',
            type: 'Repair',
            source: 'app',
            lead_source: 'Inbox Triage',
            description: String(v.last_body || '').slice(0, 400),
          });
        counts.boarded += 1;
        findings.push({
          finding_key: `conv:${v.id}:lead-boarded`,
          check_key: 'inbox_lead_boarded',
          severity: 'info',
          title: `New lead boarded as ${job.job_code} (${v.contact_name || 'unknown caller'}) — Needs Bid`,
          detail: { conversation_id: v.id, contact_id: v.contact_id, job_id: job.id, job_code: job.job_code },
        });
      }
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  findings.push({
    finding_key: `inbox-digest:${today}`,
    check_key: 'inbox_digest',
    severity: counts.money > 0 ? 'warn' : 'info',
    title: `Inbox triage: ${counts.boarded} lead(s) boarded, ${counts.money} money item(s), ${counts.admin} admin, ${counts.noise} noise`,
    detail: { counts },
  });
  return findings;
}

// R-10 — After-Hours Coverage (morning scan). The AI receptionist itself
// already exists (src/field/receptionist.js + field_receptionist_calls,
// plan-gated, Twilio webhooks in src/routes/field-voice-hooks.js) — it
// answers, qualifies, and creates the lead/job. What was missing is the
// owner's side of the bargain: the morning summary of what happened
// overnight, and emergencies pulled out of the pile. This scan reads last
// night's calls (17:00 → 08:00), files one digest finding, one warn finding
// per emergency-sounding call, and — once a week — a reminder finding when
// coverage is not even switched on for the project.
const OVERNIGHT_EMERGENCY = /water (coming|pouring) in|actively leaking|leaking (right )?now|tree (fell|on the|on our)|fire|flood|no heat|gas smell|ceiling (caved|collapsed|falling)|burst pipe/i;

export function isOvernightEmergency(text) {
  return OVERNIGHT_EMERGENCY.test(String(text || ''));
}

export async function scanAfterHours(pool, { workspaceId, projectId }) {
  const findings = [];
  const [settings] = await rows(pool, `
    SELECT plan_status, trial_ends_at FROM field_receptionist_settings
     WHERE workspace_id = ? AND project_id = ? LIMIT 1`, [workspaceId, projectId]);
  const active = !!settings && (settings.plan_status === 'active'
    || (settings.plan_status === 'trial' && (!settings.trial_ends_at || new Date(settings.trial_ends_at) > new Date())));
  if (!active) {
    const now = new Date();
    const week = `${now.getUTCFullYear()}-W${String(Math.ceil((((now - Date.UTC(now.getUTCFullYear(), 0, 1)) / 86400000) + 1) / 7)).padStart(2, '0')}`;
    findings.push({
      finding_key: `after-hours-off:${week}`,
      check_key: 'after_hours_coverage_off',
      severity: 'info',
      title: 'After-hours coverage is not on for this business — overnight callers reach voicemail',
      detail: { settings_found: !!settings, plan_status: settings?.plan_status || null },
    });
    return findings;
  }
  const calls = await rows(pool, `
    SELECT id, from_number, summary, transcript, job_id, contact_id, duration_sec
      FROM field_receptionist_calls
     WHERE workspace_id = ? AND project_id = ?
       AND created_at >= (CURDATE() - INTERVAL 7 HOUR)
       AND created_at < (CURDATE() + INTERVAL 8 HOUR)
     ORDER BY created_at`, [workspaceId, projectId]);
  let emergencies = 0;
  let booked = 0;
  for (const c of calls) {
    if (c.job_id) booked += 1;
    if (isOvernightEmergency(`${c.summary || ''} ${c.transcript || ''}`)) {
      emergencies += 1;
      findings.push({
        finding_key: `receptionist-call:${c.id}:emergency`,
        check_key: 'overnight_emergency',
        severity: 'warn',
        title: `Possible emergency overnight from ${c.from_number || 'unknown number'} — check the call summary now`,
        detail: { call_id: c.id, from_number: c.from_number, job_id: c.job_id, summary: String(c.summary || '').slice(0, 300) },
      });
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  findings.push({
    finding_key: `overnight-digest:${today}`,
    check_key: 'overnight_digest',
    severity: emergencies > 0 ? 'warn' : 'info',
    title: `Overnight: ${calls.length} call(s) answered by the receptionist, ${booked} became jobs, ${emergencies} possible emergency(ies)`,
    detail: {
      calls: calls.map((c) => ({
        call_id: c.id, from_number: c.from_number, job_id: c.job_id,
        summary: String(c.summary || '').slice(0, 160),
      })),
    },
  });
  return findings;
}

// R-23 — Photo Completeness Check (daily). A finished job without a
// before/during/after photo set cannot prove the work — no warranty
// defense, no review-ask story, no portfolio shot. This scan checks jobs
// completed in the last 7 days against field_photos stages and files one
// finding per incomplete job naming exactly which sets are missing, the
// same day it matters. Read-only; the finding is the task.
export async function scanPhotoCompleteness(pool, { workspaceId, projectId }) {
  const jobs = await rows(pool, `
    SELECT j.id, j.job_code,
           SUM(p.stage = 'before') AS n_before,
           SUM(p.stage = 'during') AS n_during,
           SUM(p.stage = 'after') AS n_after,
           COUNT(p.id) AS n_total
      FROM field_jobs j
      LEFT JOIN field_photos p ON p.workspace_id = j.workspace_id AND p.project_id = j.project_id
       AND p.job_id = j.id AND p.archived_at IS NULL AND p.deleted_at IS NULL
     WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL
       AND j.status IN ('Completed', 'Paid')
       AND j.date_completed >= CURDATE() - INTERVAL 7 DAY
     GROUP BY j.id, j.job_code
     ORDER BY j.date_completed DESC LIMIT 100`, [workspaceId, projectId]);
  const findings = [];
  for (const j of jobs) {
    const missing = [];
    if (!Number(j.n_before)) missing.push('before');
    if (!Number(j.n_during)) missing.push('during');
    if (!Number(j.n_after)) missing.push('after');
    if (!missing.length) continue;
    findings.push({
      finding_key: `job:${j.id}:photo-completeness`,
      check_key: 'photo_set_incomplete',
      severity: 'warn',
      title: Number(j.n_total) === 0
        ? `${j.job_code} finished with NO photos at all — no proof of work`
        : `${j.job_code} finished missing its ${missing.join(' + ')} photo set (${Number(j.n_total)} photos on file)`,
      detail: {
        job_id: j.id, job_code: j.job_code, missing,
        counts: { before: Number(j.n_before || 0), during: Number(j.n_during || 0), after: Number(j.n_after || 0), total: Number(j.n_total || 0) },
      },
    });
  }
  return findings;
}

// R-55 — AI-Allergic Prospect Sweep (weekly, Monday). Ranks trade x town
// cells by AI-undersaturation for the AI My Pros prospecting lane: a cell
// where AI answers name NO provider for this business is an "AI-allergic"
// market with no AI person in it yet. The scan reads only this project's
// own records — the latest Prompt Tracking runs (ai_runs / ai_prompts) for
// the AEO signal, and the CRM opportunity funnel for the conversion
// snapshot. The other two score signals (job-posting, review-pain) are
// computed outside RankHub from public sources and live in the conversion
// tracker; findings here mark them NOT_CHECKED rather than inventing them.
// Scoring weights are transparent and fixed: AEO 40 / hiring 30 /
// review-pain 30 (see AI_ALLERGIC_WEIGHTS). Read-only; files findings only.
export const AI_ALLERGIC_WEIGHTS = Object.freeze({ aeo: 40, hiring: 30, review_pain: 30 });

export async function scanAiAllergicProspects(pool, { workspaceId, projectId }) {
  const findings = [];
  const add = (check_key, severity, finding_key, title, detail) => findings.push({ check_key, severity, finding_key, title, detail });

  // 1) AEO undersaturation: latest run per (prompt, engine). A prompt whose
  // latest answers never mention this business is an open AI-allergic cell.
  const latest = await rows(pool, `
    SELECT r.prompt_id, r.engine, r.mentions_brand, r.cited_domains, r.run_at, p.prompt AS prompt_text
      FROM ai_runs r
      JOIN ai_prompts p ON p.id = r.prompt_id AND p.project_id = r.project_id AND p.active = 1
      JOIN (SELECT prompt_id, engine, MAX(run_at) AS mx
              FROM ai_runs WHERE project_id = ? GROUP BY prompt_id, engine) m
        ON m.prompt_id = r.prompt_id AND m.engine = r.engine AND m.mx = r.run_at
     WHERE r.project_id = ?`, [projectId, projectId]);

  if (!latest.length) {
    add('aeo_not_armed', 'warn', 'ai-allergic:not-armed',
      'AI-Allergic sweep has no Prompt Tracking data in this project yet — run Prompt Tracking before the sweep can score cells',
      { signals: { aeo: 'NOT_CHECKED', hiring: 'NOT_CHECKED', review_pain: 'NOT_CHECKED' } });
  } else {
    const byPrompt = new Map();
    for (const r of latest) {
      const key = Number(r.prompt_id);
      if (!byPrompt.has(key)) {
        byPrompt.set(key, {
          prompt_id: key, prompt: String(r.prompt_text || ''), engines: new Set(),
          named: false, latest_run_at: null, cited: new Set(),
        });
      }
      const cell = byPrompt.get(key);
      cell.engines.add(String(r.engine));
      if (Number(r.mentions_brand) === 1) cell.named = true;
      const at = r.run_at ? new Date(r.run_at) : null;
      if (at && (!cell.latest_run_at || at > cell.latest_run_at)) cell.latest_run_at = at;
      let cited = r.cited_domains;
      if (typeof cited === 'string') { try { cited = JSON.parse(cited); } catch { cited = []; } }
      if (Array.isArray(cited)) for (const d of cited) { if (d) cell.cited.add(String(d)); }
    }
    for (const cell of byPrompt.values()) {
      if (cell.named) continue;
      add('aeo_cell_open', 'info', `prompt:${cell.prompt_id}:ai-allergic-open`,
        `AI-allergic cell still open: no AI answer names this business for "${cell.prompt.slice(0, 120)}"`,
        {
          prompt_id: cell.prompt_id,
          prompt: cell.prompt,
          engines_checked: [...cell.engines],
          latest_run_at: cell.latest_run_at ? cell.latest_run_at.toISOString() : null,
          cited_domains: [...cell.cited].slice(0, 8),
          score: {
            aeo: AI_ALLERGIC_WEIGHTS.aeo,
            hiring: 'NOT_CHECKED',
            review_pain: 'NOT_CHECKED',
            weights: AI_ALLERGIC_WEIGHTS,
            evidence: 'Latest Prompt Tracking runs for this project name no provider for this business (mentions_brand = 0 on every engine checked).',
          },
        });
    }
  }

  // 2) Conversion snapshot: the project's own CRM opportunity funnel, so the
  // weekly run also reports movement through the prospecting stages.
  const funnelRows = await rows(pool, `
    SELECT status, COUNT(*) AS n FROM crm_opportunities
     WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL
     GROUP BY status`, [workspaceId, projectId]);
  const funnel = { open: 0, won: 0, lost: 0, total: 0 };
  for (const r of funnelRows) {
    const n = Number(r.n || 0);
    funnel.total += n;
    if (Object.prototype.hasOwnProperty.call(funnel, String(r.status))) funnel[String(r.status)] = n;
  }
  add('prospect_funnel_snapshot', 'info', 'ai-allergic:funnel-snapshot',
    `Prospect funnel snapshot: ${funnel.open} open / ${funnel.won} won / ${funnel.lost} lost opportunities in this project`,
    { funnel, source: 'crm_opportunities (workspace + project scoped, unarchived)' });

  return findings;
}

export const ROUTINE_SCANNERS = Object.freeze({
  'ai-allergic-prospect-sweep': scanAiAllergicProspects,
  'board-cleanup-sweep': scanBoardCleanup,
  'bid-followup-cadence': scanBidFollowupCadence,
  'estimate-aging-chase': scanEstimateAging,
  'board-vs-bank-truth': scanBoardVsBank,
  'review-ask-after-paid': scanReviewAsks,
  'board-truth-audit': scanBoardTruthAudit,
  'inbox-triage': scanInboxTriage,
  'after-hours-coverage': scanAfterHours,
  'photo-completeness-check': scanPhotoCompleteness,
  'rsi-seo-aeo-loop': scanRsiSeoAeo,
});

// Run one scan routine and persist its findings. Returns the run summary.
export async function runRoutineScan(pool, scope, routineKey, opts = {}) {
  const scanner = ROUTINE_SCANNERS[routineKey];
  if (!scanner) {
    const err = new Error(`routine_scan_not_found:${routineKey}`);
    err.code = 'ROUTINE_SCAN_NOT_FOUND';
    throw err;
  }
  const findings = await scanner(pool, scope, opts);
  const store = createRoutineFindingsStore({ pool });
  const summary = await store.recordScan(scope, routineKey, findings, opts.now || new Date());
  return { routine_key: routineKey, ...summary };
}

// The catalog. Later routine branches append their entries here; an entry is
// only listed once its build actually ships in the same branch.
export const ROUTINE_CATALOG = Object.freeze([
  {
    routine_id: 'R-23',
    key: 'photo-completeness-check',
    name: 'Photo Completeness Check',
    kind: 'scan',
    cadence: 'daily',
    flag: ROUTINES_FLAG,
    description: 'Daily: every job finished in the last week is checked for its before / during / after photo sets. A missing set surfaces the same day with the job named — no photos means no proof of work, no warranty defense, and no story for the review ask.',
  },
  {
    routine_id: 'R-10',
    key: 'after-hours-coverage',
    name: 'After-Hours Coverage',
    kind: 'scan',
    cadence: 'daily (morning)',
    flag: ROUTINES_FLAG,
    description: 'The AI receptionist answers overnight (it already exists — plan-gated in Receptionist settings). Every morning this routine reports what it did: calls answered, leads that became jobs, and any call that sounded like a true emergency pulled out as an urgent finding. If coverage is off, it says so once a week instead of letting callers hit voicemail silently.',
  },
  {
    routine_id: 'R-68',
    key: 'inbox-triage',
    name: 'Inbox Triage',
    kind: 'scan',
    cadence: 'daily',
    flag: ROUTINES_FLAG,
    description: 'Daily: unanswered inbox conversations are classed lead / money / admin / noise. Leads are boarded as Needs Bid jobs on the spot (the standing lead-intake rule), money items are flagged for today, and everything else rolls into one digest line. Nothing is ever sent.',
  },
  {
    routine_id: 'R-94',
    key: 'board-truth-audit',
    name: 'Board Truth Audit',
    kind: 'scan',
    cadence: 'weekly',
    flag: ROUTINES_FLAG,
    description: 'Weekly: every job\'s stage, money, dates, and contact link is cross-checked against its own documents — a Bid Submitted stage with no bid sent, a won amount that disagrees with the accepted estimate, a completion date on an unfinished job, a schedule date already past, a contact linked from another project. Each mismatch names the exact correction. Read-only.',
  },
  {
    routine_id: 'R-09',
    key: 'speed-to-lead-first-text',
    name: 'Speed-to-Lead First Text',
    kind: 'flow',
    cadence: 'real-time',
    flag: ROUTINES_FLAG,
    description: 'New lead created → within minutes a personalized first text (name, service, area) waits as a 1-tap approval draft.',
    blueprint: SPEED_TO_LEAD_BLUEPRINT,
  },
  {
    routine_id: 'R-59',
    key: 'bid-followup-cadence',
    name: 'Bid Follow-up Cadence',
    kind: 'scan',
    cadence: 'daily',
    flag: ROUTINES_FLAG,
    description: 'Daily: every bid still unanswered at day 2, 7, and 21 gets a finding with the follow-up text already drafted — the owner taps send. Complements the CRR pack bid follow-up flow by owning the cadence clock.',
  },
  {
    routine_id: 'R-17',
    key: 'estimate-aging-chase',
    name: 'Estimate Aging Chase',
    kind: 'scan',
    cadence: 'daily',
    flag: ROUTINES_FLAG,
    description: 'Daily: every estimate draft unsent past 3 days surfaces with its job, amount, customer, and the send text already drafted — unsent drafts are finished work earning nothing.',
  },
  {
    routine_id: 'R-38',
    key: 'review-ask-after-paid',
    name: 'Review Ask After Paid Job',
    kind: 'scan',
    cadence: 'daily',
    flag: ROUTINES_FLAG,
    description: 'Daily: when a job turns Paid, the review ask is drafted by the review engine — the actual work named, "a repair" wording, your Google review link — and waits as a finding for your tap. Consent-blocked customers are skipped, and nothing auto-sends.',
  },
  {
    routine_id: 'R-33',
    key: 'board-vs-bank-truth',
    name: 'Board-vs-Bank Truth Check',
    kind: 'scan',
    cadence: 'weekly',
    flag: ROUTINES_FLAG,
    description: 'Weekly: every invoice\'s board status is cross-checked against its payment records (manual payments + processor charges, net of refunds). Paid-but-short, paid-with-no-payment, money-in-but-still-open, ledger drift, and charges that failed at the processor all surface before they become write-offs.',
  },
  {
    routine_id: 'R-55',
    key: 'ai-allergic-prospect-sweep',
    name: 'AI-Allergic Prospect Sweep',
    kind: 'scan',
    cadence: 'weekly (Mon)',
    flag: ROUTINES_FLAG,
    description: 'Weekly: re-scores the AI-allergic prospecting cells from this project\'s own Prompt Tracking runs — every tracked prompt whose latest AI answers still name no provider for this business stays an open cell (AEO signal, 40 of 100; job-posting 30 and review-pain 30 are scored from public sources in the conversion tracker and are never invented here) — and files the CRM opportunity funnel snapshot beside it, so conversion movement shows up in the same panel. Read-only; findings only, nothing is ever sent.',
  },
  {
    routine_id: 'R-101',
    key: 'board-cleanup-sweep',
    name: 'Board Cleanup Sweep',
    kind: 'scan',
    cadence: 'weekly',
    flag: ROUTINES_FLAG,
    description: 'Weekly sweep of the whole board: wrong statuses, aging Needs Bid jobs, duplicates, missing address/contact/phone, unsent draft estimates, completed jobs never invoiced, canceled jobs still on the board, idle contacts, unlinked photos, overdue tasks. Finds and queues — the owner taps each fix.',
  },
  {
    routine_id: 'R-102',
    key: 'rsi-seo-aeo-loop',
    name: 'RSI SEO/AEO Loop — CRR',
    kind: 'scan',
    cadence: 'daily / weekly / monthly / quarterly / annual / event-triggered',
    flag: RSI_FLAG,
    description: 'The bounded recursive self-improvement loop for SEO/AEO (spec: rankhub-rsi-seo-aeo-routine-spec-2026-12-20): Sense → Hypothesize → Pre-register → Gate → Deploy → Measure vs holdout → Keep/Kill → Ledger. Every tactic is a pre-registered experiment with a written forecast and kill criterion, measured against untouched holdout cells; the primary metric is measured calls → jobs → margin, rankings are diagnostics only. Tier 3 actions (sends, publishes, filings, money) only ever enqueue to the owner decision queue. Sub-routines run on daily/weekly/monthly/quarterly/annual/event cadences. Behind FLOWS_RSI_SEO_AEO (default OFF) on top of FLOWS_ROUTINES; pilot is Project 2 only.',
  },
]);

export function getRoutine(idOrKey) {
  const needle = String(idOrKey || '');
  return ROUTINE_CATALOG.find((r) => r.routine_id === needle || r.key === needle) || null;
}

export function listRoutines() {
  return ROUTINE_CATALOG.map(({ blueprint, ...rest }) => ({
    ...rest,
    template_key: blueprint ? blueprint.template_key : null,
    trigger_kind: blueprint ? blueprint.trigger_kind : null,
    trigger_event_key: blueprint ? blueprint.trigger_event_key : null,
  }));
}

// The catalog as a given environment may see it: entries gated behind
// their own flag (today only R-102 / FLOWS_RSI_SEO_AEO) are hidden unless
// that flag is on. Both shells read the same list, so the parity rule
// holds by construction.
export function listRoutinesForEnv(env = process.env) {
  return listRoutines().filter((r) => r.flag !== RSI_FLAG || isRsiSeoAeoEnabled(env));
}
