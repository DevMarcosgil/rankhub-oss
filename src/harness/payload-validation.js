// FM3 (approval execution fix, Dec 20 2026): payload fidelity at queue time.
// The gateway used to store Tier 3 payloads verbatim and discover at execution —
// after the owner had reviewed and approved them — that they could never run:
// books/receivables mark-ar-paid stored a CRM invoice id as if it were a job A/R
// line id (approval #249, executed into a 404 "Receivable not found"), and a
// harness/brain reconcile was stored without its ingest_job_id and executed
// targetless (approval #250). What executes must be what was reviewed, so the
// queue path validates the payload BEFORE a row exists: required inputs for the
// action, and — for entity-carrying money actions — that the id names a row of
// the kind the handler will actually look up. A refusal here is a gateway
// refusal (the caller re-issues a correct call), never an approval.
import { q } from '../db.js';

// Required inputs per tool:action (or bare tool). Fields are read from args or
// args.params — the two bags a stored call carries.
const REQUIRED_INPUTS = new Map([
  ['harness/brain:reconcile', ['ingest_job_id']],
  ['books/receivables:mark-ar-paid', ['id']],
  ['books/receivables:mark-ar-unpaid', ['id']],
]);

const fieldOf = (args, field) => args?.params?.[field] ?? args?.[field];
const present = (v) => v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;

// Returns null when the payload may queue, or { code, message } naming exactly
// what is wrong. Messages are written for the calling agent AND the owner: they
// say what the id/field actually is and what to do instead.
export async function validateQueuedPayload({ workspaceId, projectId, tool, action, args = {} } = {}) {
  const required = REQUIRED_INPUTS.get(`${tool}:${action}`) || REQUIRED_INPUTS.get(tool) || [];
  for (const field of required) {
    if (!present(fieldOf(args, field))) {
      return { code: 'payload_incomplete', message: `${tool}${action ? ` (${action})` : ''} requires '${field}' — without it the approved action would execute against nothing. Nothing was queued; re-issue the call with ${field}.` };
    }
  }
  // Lead Builder push-crm executes against exactly one run: addressed by
  // run_id, or by campaign_id (the handler pushes that campaign's latest
  // completed run). With neither, the approved action has no target —
  // approvals #406/#407 (Dec 22, 2026) were queued holding only a project
  // and executed into a NaN query before the handler learned to resolve
  // campaign_id; a payload with no usable id at all still refuses here.
  if (tool === 'grow/lead-builder' && action === 'push-crm') {
    if (!present(fieldOf(args, 'run_id')) && !present(fieldOf(args, 'campaign_id'))) {
      return { code: 'payload_incomplete', message: `grow/lead-builder (push-crm) requires 'run_id' or 'campaign_id' — without one the approved push would execute against nothing. Nothing was queued; re-issue the call with run_id or campaign_id.` };
    }
  }
  // Entity kind: the Books receivables surface unions CRM invoices and field_ar
  // lines under bare numeric ids, but mark-ar-paid resolves field_ar only. The
  // UI hides the button for invoice rows (can_mark:false); this is the API/MCP
  // equivalent of that guard, applied before the owner is asked to review.
  if (tool === 'books/receivables' && (action === 'mark-ar-paid' || action === 'mark-ar-unpaid') && projectId != null) {
    const id = Number(fieldOf(args, 'id'));
    const ar = await q('SELECT id FROM field_ar WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, Number(workspaceId), Number(projectId)]);
    if (!ar.length) {
      const inv = await q("SELECT id, number FROM crm_documents WHERE id = ? AND workspace_id = ? AND project_id = ? AND kind = 'invoice'", [id, Number(workspaceId), Number(projectId)]);
      if (inv.length) {
        return { code: 'payload_wrong_entity', message: `ID ${id} is CRM invoice ${inv[0].number || `#${id}`}, not a job A/R line — ${action} only marks field A/R lines. Nothing was queued. To record a payment on that invoice, use the CRM invoice payment path (crm/payments).` };
      }
      return { code: 'payload_entity_not_found', message: `No job A/R line #${id} exists in this project — ${action} would fail at execution. Nothing was queued.` };
    }
  }
  return null;
}
