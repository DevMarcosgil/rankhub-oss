// Harness Stage 2 — outcome verification (ladder V113).
// The evidence pass found `verified` empty on every sampled work-log entry:
// writers declare what was NOT checked and stop there. Verification closes
// that loop WITHOUT touching history — work-log entries are hash-chained and
// immutable, so a verification is a NEW chained entry (tool 'harness/verify')
// that references the original by sequence number and carries the populated
// verified list. The original entry is never updated.
//
// Checkers are deliberately narrow and deterministic — each re-reads the
// record the original entry claimed to affect, in the entry's own
// workspace+project scope:
//   - the entry's own stored hash recomputes (chain integrity of that entry)
//   - field/* entries carrying a job_id: the field_jobs row exists in scope
//   - entries recording an approval outcome: the harness_approvals row's
//     current status agrees with the recorded outcome
// Anything a checker cannot re-read lands in not_checked, never in verified.
// An entry whose claims disagree with the record is 'contradicted' — that is
// a finding, recorded the same way, not an error.

import { q, one } from '../db.js';
import { writeEntry, entryHashFor } from './worklog.js';
import { parseJson } from './worklog-proof.js';

export const VERIFY_TOOL = 'harness/verify';

const jobIdOf = (entry) => {
  const req = entry.request || {};
  const res = entry.response || {};
  const rs = entry.result_state || {};
  const id = req.job_id ?? req.args?.job_id ?? req.params?.job_id ?? res.job_id ?? res.job?.id ?? rs.job_id ?? null;
  const n = Number(id);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const approvalClaimOf = (entry) => {
  const rs = entry.result_state || {};
  const req = entry.request || {};
  const id = rs.approval_id ?? req.approval_id ?? null;
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { approval_id: n, claimed_status: rs.approval_status || rs.status || null };
};

async function checkEntry(workspaceId, entry) {
  const verified = [];
  const notChecked = [];
  let contradicted = false;

  const raw = await one('SELECT * FROM harness_work_log WHERE workspace_id = ? AND id = ?', [Number(workspaceId), entry.id]);
  if (raw && entryHashFor(raw) === raw.entry_hash) verified.push(`work-log entry #${entry.sequence_no} stored hash recomputes (chain integrity of this entry)`);
  else { contradicted = true; notChecked.push(`work-log entry #${entry.sequence_no} stored hash does NOT recompute — chain integrity of this entry could not be confirmed`); }

  if (String(entry.tool || '').startsWith('field/')) {
    const jobId = jobIdOf(entry);
    if (jobId != null) {
      const job = await one('SELECT id FROM field_jobs WHERE workspace_id = ? AND project_id = ? AND id = ?', [Number(workspaceId), entry.project_id, jobId]);
      if (job) verified.push(`field_jobs row ${jobId} exists in workspace/project scope (re-read at verification time)`);
      else { contradicted = true; notChecked.push(`field_jobs row ${jobId} NOT found in workspace/project scope — the recorded effect is not there`); }
    } else {
      notChecked.push('field entry carries no job_id a checker can re-read');
    }
  }

  const claim = approvalClaimOf(entry);
  if (claim) {
    const row = await one('SELECT id, status FROM harness_approvals WHERE workspace_id = ? AND id = ?', [Number(workspaceId), claim.approval_id]);
    if (!row) { contradicted = true; notChecked.push(`harness_approvals row ${claim.approval_id} NOT found in workspace scope`); }
    else if (claim.claimed_status && row.status !== claim.claimed_status) {
      contradicted = true;
      notChecked.push(`harness_approvals row ${claim.approval_id} is '${row.status}', the entry recorded '${claim.claimed_status}' — the record disagrees with the log`);
    } else {
      verified.push(`harness_approvals row ${claim.approval_id} status '${row.status}' agrees with the recorded outcome (re-read at verification time)`);
    }
  }

  if (!String(entry.tool || '').startsWith('field/') && !claim) {
    notChecked.push(`no deterministic re-read checker for tool '${entry.tool || ''}' yet — business outcome not independently verified`);
  }
  notChecked.push('downstream effects outside the re-read records (messages delivered, money moved at the bank) are not checked here');
  return { verified, notChecked, contradicted };
}

async function loadEntry(workspaceId, sequenceNo) {
  const raw = await one('SELECT * FROM harness_work_log WHERE workspace_id = ? AND sequence_no = ?', [Number(workspaceId), Number(sequenceNo)]);
  if (!raw) return null;
  return {
    id: Number(raw.id), sequence_no: Number(raw.sequence_no), project_id: raw.project_id == null ? null : Number(raw.project_id),
    tool: raw.tool, state: raw.state, summary: raw.summary,
    request: parseJson(raw.request_json), response: parseJson(raw.response_json), result_state: parseJson(raw.result_state_json),
    verified: parseJson(raw.verified_json),
  };
}

// Verify one entry by sequence number. Appends the verification entry and
// returns its outcome. Throws {code:'not_found'} for a foreign/absent entry.
export async function verifyEntry(workspaceId, sequenceNo, { actor = {} } = {}) {
  const ws = Number(workspaceId);
  const entry = await loadEntry(ws, sequenceNo);
  if (!entry) throw Object.assign(new Error(`work-log entry #${sequenceNo} not found in this workspace`), { code: 'not_found' });
  const { verified, notChecked, contradicted } = await checkEntry(ws, entry);
  const outcome = contradicted ? 'contradicted' : (verified.length > 1 || (verified.length === 1 && notChecked.length <= 1) ? 'confirmed' : 'unverifiable');
  const written = await writeEntry({
    workspaceId: ws, projectId: entry.project_id, tool: VERIFY_TOOL, actor,
    request: { verifies_sequence_no: entry.sequence_no, verifies_entry_id: entry.id, verifies_tool: entry.tool },
    response: { outcome },
    approver: { kind: 'verifier', note: 'Outcome verification appended as a new chained entry; the original entry is never modified (V113)' },
    resultState: { state: 'read', outcome, verifies_sequence_no: entry.sequence_no },
    state: 'read',
    summary: `Outcome verification of entry #${entry.sequence_no} (${entry.tool}): ${outcome}`,
    verified: { verified, not_checked: notChecked },
  });
  return { outcome, verified, not_checked: notChecked, verification_sequence_no: written.sequence_no };
}

// Batch: verify recent 'written' entries whose verified list is still empty
// and which no harness/verify entry references yet. Bounded by limit.
export async function verifyRecentOutcomes(workspaceId, { projectId = null, limit = 10, actor = {} } = {}) {
  const ws = Number(workspaceId);
  const args = [ws]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  const rows = await q(`SELECT sequence_no, verified_json FROM harness_work_log WHERE ${where} AND state = 'written' AND tool <> ? ORDER BY sequence_no DESC LIMIT 200`, [...args, VERIFY_TOOL]);
  const already = new Set();
  const vrows = await q(`SELECT request_json FROM harness_work_log WHERE ${where} AND tool = ? ORDER BY sequence_no DESC LIMIT 500`, [...args, VERIFY_TOOL]);
  for (const r of vrows) { const s = parseJson(r.request_json)?.verifies_sequence_no; if (s != null) already.add(Number(s)); }
  const pending = rows.filter((r) => {
    const v = parseJson(r.verified_json);
    return (!Array.isArray(v?.verified) || v.verified.length === 0) && !already.has(Number(r.sequence_no));
  }).slice(0, Math.max(1, Math.min(50, Number(limit) || 10)));
  const results = [];
  for (const r of pending) {
    const out = await verifyEntry(ws, Number(r.sequence_no), { actor });
    results.push({ sequence_no: Number(r.sequence_no), outcome: out.outcome });
  }
  return { verified_count: results.length, results };
}
