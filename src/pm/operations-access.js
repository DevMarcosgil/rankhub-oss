import { one } from '../db.js';
import { fail } from '../crm/store.js';
import { propertyFilterSql } from './access.js';
import { permissionsFor } from '../field/team.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { can } from '../security.js';
import { appsFor } from '../entitlements.js';
import { gateDecision, rosContext } from '../ui/roles.js';

export const validId = n => (typeof n==='number'||typeof n==='string') &&
  /^[1-9]\d*$/.test(String(n)) && Number.isSafeInteger(Number(n));

export function pmRights(req, grants, seat=req.ros) {
  const allowed=(area,method='GET')=>!seat || gateDecision({level:seat.access?.[area],method})==='allow';
  const view = grants.has('properties.view') && allowed('customers');
  const leases = view && grants.has('leases.view');
  const direct = !req.auth.impersonator && !req.auth.support && !req.auth.internal;
  const write = direct && can(req.auth,'write') && allowed('customers','POST');
  const money = view && grants.has('money.view') && areaDecision(grants,'transactions')!==false &&
    allowed('money') && (!seat || (seat.role?.costData===true && seat.role?.jobScope==='all')) && !grants.has('jobs.assigned_only') && !grants.has('crm.assigned_only');
  return {view,leases,edit:view && write && grants.has('properties.edit'),admin:view && write && grants.has('admin'),
    editLeases:leases && write && grants.has('leases.edit'),
    statements:direct && money,saveStatement:direct && money && write && allowed('money','POST') && grants.has('money.edit'),
    jobs:view && allowed('jobs') && grants.has('jobs.view') && !grants.has('jobs.assigned_only'),
    documents:view && grants.has('documents.view')};
}

export async function propertyContext(req, scope) {
  if (!req.auth?.user?.id || !scope?.userId || !req.apps?.has('pm') || !can(req.auth,'read'))
    fail(403,'Property Management access is required.');
  if (!validId(scope.projectId)) fail(404,'Choose a business.');
  const supplied=[req.query?.project,req.body?.project,req.query?.projectId,req.body?.projectId,req.query?.project_id,req.body?.project_id];
  if (supplied.some(n=>n!==undefined && (!validId(n)||Number(n)!==Number(scope.projectId))))
    fail(400,'Choose one business for this request.');
  const [grants,seat,apps]=await Promise.all([
    permissionsFor(scope),req.ros || rosContext(req.auth,{optionalAssignment:req.uiLibraryMode!=='preview'}),
    appsFor(scope.workspaceId,{plan:req.auth.workspace.plan}),
  ]);
  if(!apps.has('pm')) fail(403,'Property Management access is required.');
  const rights=pmRights(req,grants,seat);
  if(!rights.view) fail(403,'Property access is required.');
  return {scope,rights,grants,seat};
}

export async function visibleBuilding(scope,propertyId) {
  if (!validId(propertyId)) fail(400,'Choose a property.');
  const vis=await propertyFilterSql(scope,'p.id');
  const row=await one(`SELECT p.id,p.name,p.reserve_cents FROM pm_properties p
    WHERE p.workspace_id=? AND p.project_id=? AND p.id=? AND p.archived_at IS NULL${vis.sql}`,
    [scope.workspaceId,scope.projectId,Number(propertyId),...vis.args]);
  if(!row) fail(404,'Property not found.');
  return row;
}
