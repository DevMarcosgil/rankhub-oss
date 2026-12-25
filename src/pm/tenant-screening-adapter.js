// src/pm/tenant-screening-adapter.js — Track 3: Ship-Dark Tenant Screening Spine
// Lives on Contacts (Law 2 & 5). External bureau calls are OFF by default:
// zero credentials, zero live bureau requests, explicit applicant consent required.

import { requireContactOwn } from '../field/job-access.js';
import { visiblePropertyIds } from './access.js';
import { validId, visibleBuilding } from './operations-access.js';
import { q, one } from '../db.js';
import { fail, str } from '../crm/store.js';

export const SCREENING_LIVE_ENABLED = false;
export const ALLOWED_PROVIDERS = Object.freeze(['ship_dark_stub', 'transunion_smartmove', 'rentspree']);

export function buildScreeningDraft({ contactId, propertyId = null, unitLabel = '', applicantConsent = false, provider = 'ship_dark_stub', notes = '' } = {}) {
  const cid = Number(contactId);
  if (!validId(contactId)) fail(400, 'Valid contactId is required');
  const prov = String(provider || 'ship_dark_stub').trim().toLowerCase();
  if (!ALLOWED_PROVIDERS.includes(prov)) fail(400, 'Unsupported screening provider');

  if (propertyId!==null && !validId(propertyId)) fail(400,'Choose a valid property.');
  if (typeof applicantConsent!=='boolean') fail(400,'Use true or false for recorded consent.');
  const consent = applicantConsent === true;
  return {
    contact_id: cid,
    property_id: propertyId ? Number(propertyId) : null,
    unit_label: str(unitLabel, {max:80,label:'Unit'}).trim(),
    provider: prov,
    applicant_consent: consent,
    status: consent ? 'draft_pending_provider' : 'consent_required',
    live_dispatch: false,
    ship_dark_notice: SCREENING_LIVE_ENABLED
      ? 'Live screening enabled.'
      : 'Saved as a draft. No screening was ordered or charged.',
    notes: str(notes, {max:500,label:'Notes'}).trim(),
  };
}

export async function createScreeningRequest(scope, input = {}) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  const draft = buildScreeningDraft(input);
  if (draft.property_id) await visibleBuilding(scope,draft.property_id);
  else if (draft.unit_label || await visiblePropertyIds(scope)) fail(400,'Choose a property for this draft.');
  if (draft.unit_label && !await one('SELECT id FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id=? AND label=?',
      [workspaceId,projectId,draft.property_id,draft.unit_label])) fail(404,'Unit not found.');
  if(!await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL AND merged_into_id IS NULL',
      [workspaceId,projectId,draft.contact_id])) fail(404,'Contact not found.');
  await requireContactOwn(scope,draft.contact_id);

  await q(
    `INSERT INTO pm_screening_requests
      (workspace_id, project_id, contact_id, property_id, unit_label, provider, status, applicant_consent, consent_captured_at, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      workspaceId, projectId, draft.contact_id, draft.property_id, draft.unit_label,
      draft.provider, draft.status, draft.applicant_consent ? 1 : 0,
      draft.applicant_consent ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
      draft.notes, userId,
    ],
  );
  return draft;
}
