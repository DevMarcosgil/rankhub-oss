// src/field/jn-measure-insurance.js — JobNimbus parity JN-287:
// Captures insurance carrier, claim number, date of loss, and adjuster contact
// right on a measurement order/import and syncs cleanly with field_job_insurance.

import { q, one } from '../db.js';
import { fail, str } from '../crm/store.js';

export function normalizeMeasureInsurance(input = {}) {
  const carrierName = str(input.carrier_name ?? input.carrierName ?? '', 160).trim();
  const claimNumber = str(input.claim_number ?? input.claimNumber ?? '', 80).trim();
  const rawDate = String(input.date_of_loss ?? input.dateOfLoss ?? '').trim();
  const dateOfLoss = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
  const adjusterName = str(input.adjuster_name ?? input.adjusterName ?? '', 160).trim();
  const adjusterEmail = str(input.adjuster_email ?? input.adjusterEmail ?? '', 160).trim();
  const adjusterPhone = str(input.adjuster_phone ?? input.adjusterPhone ?? '', 40).trim();

  return {
    carrier_name: carrierName,
    claim_number: claimNumber,
    date_of_loss: dateOfLoss,
    adjuster_name: adjusterName,
    adjuster_email: adjusterEmail,
    adjuster_phone: adjusterPhone,
    has_any: Boolean(carrierName || claimNumber || dateOfLoss || adjusterName || adjusterEmail || adjusterPhone),
  };
}

export async function saveMeasureOrderInsurance(scope, { measureId, fieldJobId = null, ...input }) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Workspace and project scope are required');
  const mId = Number(measureId);
  if (!Number.isInteger(mId) || mId <= 0) fail(400, 'Valid measureId is required');
  const data = normalizeMeasureInsurance(input);
  if (!data.has_any) return null;

  await q(
    `INSERT INTO field_measure_order_insurance
      (workspace_id, project_id, measure_id, field_job_id, carrier_name, claim_number, date_of_loss, adjuster_name, adjuster_email, adjuster_phone)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       field_job_id=VALUES(field_job_id),
       carrier_name=VALUES(carrier_name),
       claim_number=VALUES(claim_number),
       date_of_loss=VALUES(date_of_loss),
       adjuster_name=VALUES(adjuster_name),
       adjuster_email=VALUES(adjuster_email),
       adjuster_phone=VALUES(adjuster_phone)`,
    [
      scope.workspaceId,
      scope.projectId,
      mId,
      fieldJobId ? Number(fieldJobId) : null,
      data.carrier_name,
      data.claim_number,
      data.date_of_loss,
      data.adjuster_name,
      data.adjuster_email,
      data.adjuster_phone,
    ],
  );
  return one(
    'SELECT * FROM field_measure_order_insurance WHERE workspace_id=? AND project_id=? AND measure_id=? LIMIT 1',
    [scope.workspaceId, scope.projectId, mId],
  );
}
