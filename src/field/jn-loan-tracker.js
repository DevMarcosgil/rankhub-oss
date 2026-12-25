// src/field/jn-loan-tracker.js — JobNimbus Fall 2026 Rollout parity:
// Track homeowner financing applications, approval decisions, and progress draws
// (up to 50% of approved loan amount on job start + remaining balance on completion)
// directly on the Field job record without requiring live lender API credentials.

import { q, one } from '../db.js';
import { fail, str } from '../crm/store.js';

export const LOAN_STATUSES = Object.freeze([
  'draft',
  'applied',
  'approved',
  'funded_progress',
  'funded_final',
  'declined',
  'canceled',
]);

export const MAX_PROGRESS_DRAW_RATIO = 0.5;

export function validateLoanProgressDraw(approvedCents, drawCents) {
  const approved = Math.max(0, Math.round(Number(approvedCents || 0)));
  const draw = Math.max(0, Math.round(Number(drawCents || 0)));
  const maxDraw = Math.floor(approved * MAX_PROGRESS_DRAW_RATIO);
  if (draw > maxDraw) {
    fail(400, `Progress payment draw cannot exceed 50% of the approved loan amount (max ${maxDraw} cents).`);
  }
  return { approved_cents: approved, progress_draw_cents: draw, remaining_cents: approved - draw };
}

export function summarizeJobLoan(loan) {
  if (!loan) return null;
  const approved = Number(loan.approved_cents || 0);
  const progress = Number(loan.progress_draw_cents || 0);
  const finalDraw = Number(loan.final_draw_cents || 0);
  const totalFunded = progress + finalDraw;
  return {
    id: Number(loan.id),
    field_job_id: Number(loan.field_job_id),
    lender_name: String(loan.lender_name || ''),
    application_ref: String(loan.application_ref || ''),
    status: String(loan.status || 'draft'),
    requested_cents: Number(loan.requested_cents || 0),
    approved_cents: approved,
    progress_draw_cents: progress,
    final_draw_cents: finalDraw,
    total_funded_cents: totalFunded,
    remaining_to_fund_cents: Math.max(0, approved - totalFunded),
    term_months: loan.term_months ? Number(loan.term_months) : null,
    apr_bp: loan.apr_bp != null ? Number(loan.apr_bp) : null,
  };
}

export async function saveJobLoan(scope, input = {}) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');

  const fieldJobId = Number(input.field_job_id ?? input.fieldJobId);
  if (!Number.isInteger(fieldJobId) || fieldJobId <= 0) fail(400, 'Valid field_job_id is required');

  const status = String(input.status || 'draft').trim().toLowerCase();
  if (!LOAN_STATUSES.includes(status)) fail(400, 'Invalid loan status');

  const approvedCents = Math.max(0, Math.round(Number(input.approved_cents || 0) || 0));
  const progressDrawCents = Math.max(0, Math.round(Number(input.progress_draw_cents || 0) || 0));
  if (progressDrawCents > 0) validateLoanProgressDraw(approvedCents, progressDrawCents);

  const finalDrawCents = Math.max(0, Math.round(Number(input.final_draw_cents || 0) || 0));
  if (approvedCents > 0 && progressDrawCents + finalDrawCents > approvedCents) {
    fail(400, 'Total funded draws cannot exceed the approved loan amount');
  }

  const lenderName = str(input.lender_name || '', 120).trim();
  const appRef = str(input.application_ref || '', 80).trim();
  const requestedCents = Math.max(0, Math.round(Number(input.requested_cents || 0) || 0));
  const termMonths = input.term_months ? Math.max(1, Math.min(360, Math.floor(Number(input.term_months)))) : null;
  const aprBp = input.apr_bp != null && input.apr_bp !== '' ? Math.max(0, Math.min(5000, Math.round(Number(input.apr_bp)))) : null;
  const notes = str(input.notes || '', 500).trim();

  if (input.id) {
    await q(
      `UPDATE field_job_loans
          SET lender_name=?, application_ref=?, status=?, requested_cents=?, approved_cents=?,
              progress_draw_cents=?, final_draw_cents=?, term_months=?, apr_bp=?, notes=?, updated_by=?
        WHERE id=? AND workspace_id=? AND project_id=?`,
      [lenderName, appRef, status, requestedCents, approvedCents, progressDrawCents, finalDrawCents, termMonths, aprBp, notes, userId, Number(input.id), workspaceId, projectId],
    );
    return summarizeJobLoan(await one('SELECT * FROM field_job_loans WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.id), workspaceId, projectId]));
  }

  const res = await q(
    `INSERT INTO field_job_loans
      (workspace_id, project_id, field_job_id, proposal_id, lender_name, application_ref, status, requested_cents, approved_cents, progress_draw_cents, final_draw_cents, term_months, apr_bp, notes, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [workspaceId, projectId, fieldJobId, input.proposal_id ? Number(input.proposal_id) : null, lenderName, appRef, status, requestedCents, approvedCents, progressDrawCents, finalDrawCents, termMonths, aprBp, notes, userId],
  );
  return summarizeJobLoan(await one('SELECT * FROM field_job_loans WHERE id=? AND workspace_id=? AND project_id=?', [Number(res.insertId), workspaceId, projectId]));
}

export async function listJobLoans(scope, fieldJobId) {
  const rows = await q(
    `SELECT * FROM field_job_loans
      WHERE workspace_id=? AND project_id=? AND field_job_id=?
      ORDER BY created_at DESC`,
    [scope.workspaceId, scope.projectId, Number(fieldJobId)],
  );
  return rows.map(summarizeJobLoan);
}
