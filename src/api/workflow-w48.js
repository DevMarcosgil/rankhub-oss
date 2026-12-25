// src/api/workflow-w48.js - GHL parity W4.8 lane H (GHL-418, GHL-419), flag CRM_WORKFLOW_API (default off; every route answers 404 while off):
//   GET    /api/v1/ghl/workflows/                              the workflows of a location (project): id, name, status, version
//   POST   /api/v1/ghl/contacts/:contactId/workflow/:workflowId   add the contact to a published workflow (re-entry rules apply)
//   DELETE /api/v1/ghl/contacts/:contactId/workflow/:workflowId   stop the contact's active run in that workflow
// Mounted from src/api/ghl.js ghlRoutes. GET needs the read scope and the others the write scope (security.permissionFor); the contact and
// the workflow must both belong to the location (project) of the key's workspace. Nothing here sends a message.
import { q, one } from '../db.js';
import { config } from '../config.js';
import * as wf from '../crm/workflows.js';
import { pausedFor } from '../crm/workflow-pauses.js';
import { requireContactOwn } from '../field/job-access.js';

export const workflowApiOn = () => config.crm?.workflowApi === true;

export function workflowOut(w) {
  return { id: String(w.id), name: w.name, status: w.status === 'published' ? 'published' : 'draft', version: w.published_version_id ? (w.published_version_number ?? null) : null, locationId: String(w.project_id ?? ''), folder: w.folder || null, updatedAt: w.updated_at instanceof Date ? w.updated_at.toISOString() : w.updated_at ?? null };
}
export function workflowRoutes({ scopeFor, scopeOfRecord, audit, fail, loc }) {
  const gate = (fn) => async (req) => { if (!workflowApiOn()) fail(404, 'not_found', 'Not available on this server.'); return fn(req); };
  return [
    ['GET', '/api/v1/ghl/workflows/', gate(async (req) => {
      const { scope } = await scopeFor(req, loc(req));
      const rows = await wf.listWorkflows(scope);
      const ids = rows.map((w) => w.published_version_id).filter(Boolean);
      const vers = ids.length ? await q(`SELECT id, version FROM crm_workflow_versions WHERE id IN (${ids.map(() => '?').join(',')}) AND workspace_id=? AND project_id=?`, [...ids, scope.workspaceId, scope.projectId]) : [];
      const num = new Map(vers.map((v) => [Number(v.id), Number(v.version)])); // the stored published version number, never a guess
      return { workflows: rows.map((w) => workflowOut({ ...w, project_id: scope.projectId, published_version_number: num.get(Number(w.published_version_id)) ?? null })) };
    }), 'read'],
    ['POST', '/api/v1/ghl/contacts/:contactId/workflow/:workflowId', gate(async (req) => {
      const { scope } = await scopeOfRecord(req, 'contact', req.params.contactId);
      await requireContactOwn(scope, req.params.contactId); // CRM_ASSIGNED_ONLY: a contact outside the login's set answers 404
      const r = await wf.enrollManual(scope, { workflow_id: req.params.workflowId, contact_ids: [req.params.contactId], source: 'api' });
      await audit(req, scope, 'workflow.enroll', Number(req.params.contactId));
      const hold = r.enrolled > 0 ? null : await pausedFor({ all: q }, scope, req.params.workflowId);
      return { succeded: true, enrolled: r.enrolled > 0, note: r.enrolled > 0 ? undefined : hold ? `Not added: the date pause "${hold.name}" is on for this workflow.` : 'Already in this workflow (re-entry is off).' };
    }), 'write'],
    ['DELETE', '/api/v1/ghl/contacts/:contactId/workflow/:workflowId', gate(async (req) => {
      const { scope } = await scopeOfRecord(req, 'contact', req.params.contactId);
      await requireContactOwn(scope, req.params.contactId);
      const w = await wf.ownedWorkflow({ get: one }, scope, req.params.workflowId, false, { need: 'view' }); // workspace, project, deleted and folder rights, as the POST
      const r = await q("UPDATE crm_workflow_runs SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE workflow_id=? AND contact_id=? AND workspace_id=? AND project_id=? AND status IN ('active','waiting')", [w.id, Number(req.params.contactId), scope.workspaceId, scope.projectId]);
      await audit(req, scope, 'workflow.remove', Number(req.params.contactId));
      return { succeded: true, removed: Number(r.affectedRows) };
    }), 'write'],
  ];
}
