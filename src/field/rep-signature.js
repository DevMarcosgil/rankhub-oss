// src/field/rep-signature.js - Roofr RX-w3-39 / RX-w3-38 (migration 508).
//  - "Your signature": a user's typed full name, stored per user per workspace (field_user_signatures). Only the text is stored;
//    the page and PDF draw the same script face. A user edits only their own (the user id always comes
//    from the session scope, never from the request).
//  - "Company representative signatures": the team setting (field_workspace_kv key proposal.rep_signatures, owner/admin only in
//    the settings tool). A new proposal stores the choice (rep_signature_on) and the job's sales rep login (rep_signature_user_id)
//    when the setting is on; turning it off later does not change a proposal that already exists. No saved signature = nothing shown.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';

export const MAX_SIGNATURE = 80;
export const SETTING_KEY = 'proposal.rep_signatures';
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .,'’-]*$/u;

// Typed text -> the stored text. Blank clears (returns ''). Letters, marks, spaces and . , ' - only: nothing that could be markup.
export function cleanSignatureText(v) {
  const t = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (t.length < 2) fail(400, 'Your signature needs at least 2 characters');
  if (t.length > MAX_SIGNATURE) fail(400, `Your signature can be at most ${MAX_SIGNATURE} characters`);
  if (!NAME_RE.test(t)) fail(400, 'Your signature can hold letters, spaces and . , \' - only');
  return t;
}

// One rule for the printed line under a typed signature, "Name, Company": the settings preview, the customer page and the PDF all read it.
export const signatureCaption = (text, company) => {
  const t = String(text ?? '').trim();
  if (!t) return '';
  const c = String(company ?? '').trim();
  return c ? `${t}, ${c}` : t;
};

export async function getMySignature(scope) {
  if (!scope?.userId) return null;
  const r = await one('SELECT typed_text FROM field_user_signatures WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
  return r ? r.typed_text : null;
}
// The caller's own signature. Any user_id in the input is ignored. Blank removes it.
export async function saveMySignature(scope, input) {
  if (!scope?.userId) fail(403, 'Sign in to save your signature');
  const text = cleanSignatureText(input?.signature_text ?? input?.text);
  if (!text) {
    await q('DELETE FROM field_user_signatures WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
    return { signature_text: null };
  }
  await q('INSERT INTO field_user_signatures (workspace_id, user_id, typed_text) VALUES (?,?,?) ON DUPLICATE KEY UPDATE typed_text=VALUES(typed_text)', [scope.workspaceId, scope.userId, text]);
  return { signature_text: text };
}

export async function repSignaturesOn(workspaceId, db = null) {
  const r = db ? await db.get('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [workspaceId, SETTING_KEY]) : await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [workspaceId, SETTING_KEY]).catch(() => null);
  return !!r && String(r.v) === '1';
}
// The team setting. The caller (the settings tool) has already checked owner/admin; API keys never count as admin there.
export async function setRepSignatures(workspaceId, on) {
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [workspaceId, SETTING_KEY, on ? '1' : '0']);
  return { rep_signatures: !!on };
}

// The login that represents the company on a job: its first sales rep with a login (job people, R5a), else its first
// "sales" assignment (field_job_assignments). Only a user of this workspace counts.
export async function jobRepUserId(db, scope, jobId) {
  const a = await db.get(`SELECT p.user_id FROM field_job_people p JOIN users u ON u.id=p.user_id AND u.workspace_id=p.workspace_id
    WHERE p.job_id=? AND p.workspace_id=? AND p.project_id=? AND p.role='sales_rep' AND p.user_id IS NOT NULL ORDER BY p.position, p.id LIMIT 1`, [jobId, scope.workspaceId, scope.projectId]);
  if (a) return Number(a.user_id);
  const b = await db.get(`SELECT s.user_id FROM field_job_assignments s JOIN users u ON u.id=s.user_id AND u.workspace_id=s.workspace_id
    WHERE s.job_id=? AND s.workspace_id=? AND s.project_id=? AND s.role_label='sales' AND s.user_id IS NOT NULL ORDER BY s.id LIMIT 1`, [jobId, scope.workspaceId, scope.projectId]);
  return b ? Number(b.user_id) : null;
}
// Called inside the creating transaction right after a proposal row is inserted (new, AI draft, copy).
export async function stampNewProposal(db, scope, proposalId, jobId) {
  if (!(await repSignaturesOn(scope.workspaceId, db))) return { on: false, user_id: null };
  const userId = await jobRepUserId(db, scope, jobId);
  await db.run('UPDATE field_proposals SET rep_signature_on=1, rep_signature_user_id=? WHERE id=? AND workspace_id=? AND project_id=?', [userId, proposalId, scope.workspaceId, scope.projectId]);
  return { on: true, user_id: userId };
}
// Resolve the Company preference at send, within the proposal transaction. A missing
// preference preserves the original Field Settings behavior for existing workspaces.
export async function companySignatureAtSend(db, scope, jobId) {
  const profile = await db.get('SELECT proposal_rep_signature FROM workspace_profile WHERE workspace_id=?', [scope.workspaceId]);
  if (profile?.proposal_rep_signature == null) return { configured: false, signature: null };
  if (!Number(profile.proposal_rep_signature)) return { configured: true, signature: null };
  const row = await db.get(`SELECT u.id, u.name, up.signature_name, COALESCE(NULLIF(TRIM(pay.business_name),''), pr.name) AS company
    FROM field_jobs j JOIN projects pr ON pr.id=j.project_id AND pr.workspace_id=j.workspace_id
    JOIN users u ON u.id=COALESCE(j.owner_user_id,?) AND u.workspace_id=j.workspace_id AND u.deactivated_at IS NULL
    LEFT JOIN user_profiles up ON up.workspace_id=j.workspace_id AND up.user_id=u.id
    LEFT JOIN crm_payment_settings pay ON pay.workspace_id=j.workspace_id AND pay.project_id=j.project_id
    WHERE j.id=? AND j.workspace_id=? AND j.project_id=?`, [scope.userId, jobId, scope.workspaceId, scope.projectId]);
  const name = String(row?.signature_name || row?.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  return { configured: true, signature: name ? { user_id: Number(row.id), name, company: row.company || '' } : null };
}

// The saved signature to show on a proposal, or null (flag off, no rep, or the rep has no saved signature: nothing is invented).
export async function repSignatureOf(workspaceId, view) {
  if (view?.rep_signature?.name) return { ...view.rep_signature, text: view.rep_signature.name };
  if (!view || !view.rep_signature_on || !view.rep_signature_user_id) return null;
  const r = await one('SELECT typed_text FROM field_user_signatures WHERE workspace_id=? AND user_id=?', [workspaceId, view.rep_signature_user_id]);
  return r && r.typed_text ? { text: r.typed_text } : null;
}
