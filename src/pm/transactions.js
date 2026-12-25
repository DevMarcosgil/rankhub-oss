// Realty RF8 and the independent CRM-to-property link for RF9.
// A transaction is a Field job anchored to the contract date with a copied side-specific checklist.
import { q } from '../db.js';
import { txRetry, fail, idOf, str, activity, dealVisibilitySql } from '../crm/store.js';
import { dateOf, datePunchList, writeLog } from '../field/store.js';
import { parseCondition } from '../field/checklists-extra.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { createPropertyJobIn } from './properties.js';

const W = (s) => [s.workspaceId, s.projectId];
const SIDE = new Map([['buyer', 'buyer'], ['seller', 'seller'], ['lease', 'tenant']]);
const blank = (v) => v == null || String(v).trim() === '';

async function existingOpportunityProperty(db, scope, opportunityId) {
  const jobs = await db.all(`SELECT id, job_code, type, property_id, archived_at FROM field_jobs
    WHERE opportunity_id=? AND workspace_id=? AND project_id=?
    ORDER BY id FOR UPDATE`, [opportunityId, ...W(scope)]);
  const liveJobs = jobs.filter((j) => !j.archived_at);
  const properties = [...new Set(liveJobs.map((j) => Number(j.property_id)).filter(Boolean))];
  if (properties.length > 1) fail(409, 'This CRM opportunity has jobs on more than one property. Resolve those links before starting a transaction.');
  return { propertyId: properties[0] || null, jobs, liveJobs };
}

// Create the job, copied checklist, party role, and CRM association in one transaction.
export async function startTransaction(scope, input) {
  const propertyId = idOf(input.property_id, 'Property');
  const side = String(input.side || '').trim().toLowerCase();
  if (!SIDE.has(side)) fail(400, 'Choose buyer, seller, or lease');
  const contractDate = dateOf(input.date_contract, 'Contract date');
  if (!contractDate) fail(400, 'Contract date is required');
  const contactId = idOf(input.contact_id, 'Party');
  const unitId = blank(input.unit_id) ? null : idOf(input.unit_id, 'Unit');
  const opportunityId = blank(input.opportunity_id) ? null : idOf(input.opportunity_id, 'CRM opportunity');
  const description = str(input.description || `Transaction: ${side}`, { max: 5000, label: 'Transaction description' });
  const templateName = `Transaction: ${side}`;
  const visibleDeals = opportunityId ? await dealVisibilitySql(scope, 'o') : { sql: '', args: [] };

  return txRetry(async (db) => {
    const template = await db.get('SELECT * FROM field_checklist_templates WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1', [...W(scope), templateName]);
    if (!template) fail(409, `The "${templateName}" checklist is missing or archived. Set up property management on Properties first.`);
    const items = await db.all('SELECT text, required_photo_stage, kind, `condition`, offset_days, options FROM field_checklist_template_items WHERE template_id=? ORDER BY position, id', [template.id]);
    if (!items.length) fail(409, `The "${templateName}" checklist has no items. Add items on Field › Checklists first.`);

    let deal = null;
    if (opportunityId) {
      deal = await db.get(`SELECT o.id, o.title, o.contact_id, o.property_id FROM crm_opportunities o
        WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL${visibleDeals.sql} FOR UPDATE`,
        [opportunityId, ...W(scope), ...visibleDeals.args]);
      if (!deal) fail(404, 'CRM opportunity not found');
      const existing = await existingOpportunityProperty(db, scope, opportunityId);
      if (existing.jobs.length) fail(409, `This CRM opportunity already has Field job ${existing.jobs[0].job_code}. Link that job to a property instead of starting a second one.`);
      if (deal.property_id && existing.propertyId && Number(deal.property_id) !== existing.propertyId) fail(409, 'The CRM opportunity and its existing job point to different properties. Resolve the links before starting a transaction.');
      const linkedPropertyId = Number(deal.property_id) || existing.propertyId;
      if (linkedPropertyId && linkedPropertyId !== propertyId) fail(409, 'This CRM opportunity is already linked to another property');
      if (Number(deal.contact_id) !== contactId) fail(409, 'Choose the same party as the CRM opportunity contact');
    }

    const job = await createPropertyJobIn(db, scope, {
      property_id: propertyId, unit_id: unitId, contact_id: contactId, type: 'Transaction', description,
      date_contract: contractDate, anchor_on: contractDate, opportunity_id: opportunityId,
    }, { allowOpportunity: !!opportunityId });
    const role = SIDE.get(side);
    const roleUnit = Number(job.unit_id || 0);
    await db.run('INSERT IGNORE INTO pm_contact_roles (workspace_id, project_id, contact_id, role, property_id, unit_id, created_by) VALUES (?,?,?,?,?,?,?)', [...W(scope), contactId, role, propertyId, roleUnit, scope.userId ?? null]);

    const checklist = await db.run('INSERT INTO field_checklists (workspace_id, project_id, job_id, name, template_id) VALUES (?,?,?,?,?)', [...W(scope), job.id, templateName, template.id]);
    let position = 0;
    for (const item of items) {
      const condition = parseCondition(item.condition);
      await db.run('INSERT INTO field_checklist_items (checklist_id, position, text, required_photo_stage, kind, `condition`, offset_days, options) VALUES (?,?,?,?,?,?,?,?)', [checklist.insertId, ++position, item.text, item.required_photo_stage, item.kind || 'check', condition ? JSON.stringify(condition) : null, item.offset_days ?? null, item.options ?? null]);
    }
    await datePunchList(db, scope, job.id);
    await writeLog(db, scope, job.id, 'checklist', `Checklist "${templateName}" added (${items.length} items, from template)`);

    if (opportunityId) await db.run('UPDATE crm_opportunities SET property_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND (property_id IS NULL OR property_id=?)', [propertyId, opportunityId, ...W(scope), propertyId]);
    await activity(db, scope, 'pm.transaction.started', job.id, `${side}; contract ${contractDate}; checklist #${checklist.insertId}${deal ? `; opportunity #${opportunityId}` : ''}`);
    return { ...job, side, checklist_id: Number(checklist.insertId), items: items.length, opportunity_id: opportunityId };
  });
}

export async function dealsForProperty(scope, propertyId) {
  const pid = idOf(propertyId, 'Property');
  await requirePropertyAccess(scope, pid);
  const only = await propertyFilterSql(scope, 'o.property_id');
  const visibleDeals = await dealVisibilitySql(scope, 'o');
  return q(`SELECT o.id, o.title, o.status, o.property_id, c.name AS contact_name, s.name AS stage_name
    FROM crm_opportunities o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.project_id=o.project_id
    JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id AND p.project_id=o.project_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.property_id=? AND o.archived_at IS NULL${only.sql}${visibleDeals.sql}
    ORDER BY o.updated_at DESC, o.id DESC LIMIT 200`, [...W(scope), pid, ...only.args, ...visibleDeals.args]);
}

export async function linkDealToProperty(scope, input) {
  const propertyId = idOf(input.property_id, 'Property');
  const opportunityId = idOf(input.opportunity_id, 'CRM opportunity');
  await requirePropertyAccess(scope, propertyId);
  const visibleDeals = await dealVisibilitySql(scope, 'o');
  return txRetry(async (db) => {
    const property = await db.get('SELECT id, name, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [propertyId, ...W(scope)]);
    if (!property) fail(404, 'Property not found');
    if (property.archived_at) fail(409, 'Restore the property before linking a CRM opportunity');
    const deal = await db.get(`SELECT o.id, o.title, o.property_id FROM crm_opportunities o
      WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL${visibleDeals.sql} FOR UPDATE`,
      [opportunityId, ...W(scope), ...visibleDeals.args]);
    if (!deal) fail(404, 'CRM opportunity not found');
    const existing = await existingOpportunityProperty(db, scope, opportunityId);
    if (deal.property_id && existing.propertyId && Number(deal.property_id) !== existing.propertyId) fail(409, 'The CRM opportunity and its existing job point to different properties. Resolve the links before changing the link.');
    const linkedPropertyId = Number(deal.property_id) || existing.propertyId;
    if (linkedPropertyId && linkedPropertyId !== propertyId) fail(409, 'This CRM opportunity is already linked to another property');
    if (Number(deal.property_id) === propertyId) return { id: opportunityId, property_id: propertyId, unchanged: true };
    await db.run('UPDATE crm_opportunities SET property_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND property_id IS NULL', [propertyId, opportunityId, ...W(scope)]);
    await activity(db, scope, 'pm.deal.linked', opportunityId, `${deal.title} -> property #${propertyId}`);
    return { id: opportunityId, property_id: propertyId };
  });
}

export async function unlinkDealFromProperty(scope, input) {
  const propertyId = idOf(input.property_id, 'Property');
  const opportunityId = idOf(input.opportunity_id, 'CRM opportunity');
  await requirePropertyAccess(scope, propertyId);
  const visibleDeals = await dealVisibilitySql(scope, 'o');
  return txRetry(async (db) => {
    const property = await db.get('SELECT id, name FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [propertyId, ...W(scope)]);
    if (!property) fail(404, 'Property not found');
    const deal = await db.get(`SELECT o.id, o.title, o.property_id FROM crm_opportunities o
      WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${visibleDeals.sql} FOR UPDATE`,
      [opportunityId, ...W(scope), ...visibleDeals.args]);
    if (!deal || Number(deal.property_id) !== propertyId) fail(404, 'Linked CRM opportunity not found');
    await db.run('UPDATE crm_opportunities SET property_id=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND property_id=?', [opportunityId, ...W(scope), propertyId]);
    await activity(db, scope, 'pm.deal.unlinked', opportunityId, `${deal.title} <- property #${propertyId}`);
    return { id: opportunityId };
  });
}

export async function unlinkedDeals(scope, propertyId) {
  const pid = idOf(propertyId, 'Property');
  await requirePropertyAccess(scope, pid);
  const visibleDeals = await dealVisibilitySql(scope, 'o');
  return q(`SELECT o.id, o.title, c.name AS contact_name, s.name AS stage_name
    FROM crm_opportunities o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.project_id=o.project_id
    JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id AND p.project_id=o.project_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.property_id IS NULL AND o.archived_at IS NULL${visibleDeals.sql}
    ORDER BY o.updated_at DESC, o.id DESC LIMIT 200`, [...W(scope), ...visibleDeals.args]);
}
