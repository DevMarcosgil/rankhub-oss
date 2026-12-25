import { appsFor } from '../entitlements.js';
import { can } from '../security.js';
import { permissionsFor } from '../field/team.js';
import { canSeeJob } from '../field/job-access.js';
import { gateDecision, rosContext } from '../ui/roles.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { one } from '../db.js';

// Only registered route templates can enter the pack. No client-provided permission bits.
const policies = new Map();
function allow(paths, destination, apps, permissions, ownerOnly = false) {
  for (const path of paths.split(' ')) policies.set(path, { destination, apps, permissions, ownerOnly });
}
allow('/trust/status /api/closure/plans/effective', 'all-tools', [], [], true);
allow('/api/closure/zettle/notes /api/closure/code-library/sets', 'all-tools', ['field'], ['documents.view'], true);
allow('/api/closure/sync/push /api/closure/sync/status', 'jobs', ['field'], ['jobs.view', 'jobs.edit'], true);
allow('/hx/closure/board/filter', 'jobs', ['field'], ['jobs.view']);
allow('/hx/closure/payments/status', 'money', ['crm'], ['money.view', 'money.edit']);
allow('/api/closure/proposals/settings', 'money', ['field', 'crm'], ['money.view'], true);
allow('/api/closure/proposals/create /api/closure/proposals/:proposalId /p/cover/:token /p/cover/:token/sign',
  'jobs', ['field', 'crm'], ['jobs.view', 'documents.view', 'money.view']);
allow('/api/closure/facility/pages /api/closure/facility/portfolio', 'jobs', ['field'], ['properties.view'], true);
allow('/facility/p/:slug /facility/p/:slug/report-issue', 'jobs', ['field'], ['properties.view']);
allow('/api/closure/crr2048/storm-receipts', 'jobs', ['field', 'pm'], ['properties.view', 'properties.edit']);
allow('/api/closure/crr2048/leak-detective', 'jobs', ['field'], ['jobs.view']);
allow('/api/closure/ops/seo-queue /api/closure/ops/seo-queue/:actionId/approve', 'grow', ['seo'], [], true);
allow('/api/closure/ops/cfo-forecast', 'money', ['books'], ['money.view', 'books.view']);

function id(value) {
  return ['string', 'number'].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) &&
    Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export async function closureAccess(req, reply) {
  const reject = (status, error) => reply.code(status).send({ error });
  const { auth, packScope: s } = req;
  const path = req.routeOptions.url;
  const policy = policies.get(path);
  if (!policy) return reject(404, 'not_found');
  if (!auth?.user?.id || !s?.workspaceId) return reject(401, 'authentication_required');
  if (auth.kind !== 'session' || auth.support || auth.impersonator || auth.internal ||
      s.userId !== auth.user.id || s.workspaceId !== auth.workspace.id ||
      (policy.ownerOnly && auth.user.role !== 'owner')) return reject(403, 'permission_denied');
  if (!id(s.projectId)) return reject(404, 'project_not_found');
  for (const source of [req.query, req.body]) {
    for (const key of ['project', 'project_id', 'projectId']) {
      if (source && Object.hasOwn(source, key) && id(source[key]) !== Number(s.projectId)) return reject(404, 'project_not_found');
    }
    for (const key of ['workspace_id', 'workspaceId']) {
      if (source && Object.hasOwn(source, key) && id(source[key]) !== s.workspaceId) return reject(404, 'project_not_found');
    }
  }
  const apps = await appsFor(s.workspaceId, { plan: s.planCode });
  if (!policy.apps.every(k => apps.has(k))) return reject(403, 'app_not_enabled');
  const seat = req.ros ?? await rosContext(auth, { optionalAssignment: req.uiLibraryMode !== 'preview' });
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const gate = seat ? gateDecision({ level: seat.access?.[policy.destination], method }) : 'allow';
  if (gate === 'not-found') return reject(404, 'not_found');
  const write = method === 'POST';
  if (gate !== 'allow' || !can(auth, write ? 'write' : 'read')) return reject(403, 'permission_denied');
  const grants = await permissionsFor(s);
  const money = s.canMoney === true && grants.has('money.view') && seat?.role?.costData !== false &&
    areaDecision(grants, 'transactions') !== false;
  if (policy.permissions.includes('money.view') && (!money || (write && !grants.has('money.edit')))) {
    return reject(403, 'money_permission_required');
  }
  if (policy.permissions.some(k => !grants.has(k)) ||
      (write && policy.permissions.includes('documents.view') && !grants.has('documents.edit')) ||
      (write && policy.permissions.includes('properties.view') && !grants.has('properties.edit')) ||
      (policy.permissions.includes('properties.view') && grants.has('properties.assigned_only')) ||
      (policy.destination === 'money' && (grants.has('jobs.assigned_only') || grants.has('crm.assigned_only'))) ||
      (policy.destination === 'money' && seat?.role?.jobScope === 'own')) return reject(403, 'permission_denied');

  if (path === '/api/closure/crr2048/storm-receipts') {
    const target = id(req.body?.propertyId);
    if (!target || !await one('SELECT id FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL',
      [target, s.workspaceId, s.projectId])) return reject(404, 'property_not_found');
  }
  if (path === '/api/closure/proposals/create' || req.params?.proposalId || path.startsWith('/p/cover/')) {
    let jobId = id(req.body?.jobId);
    if (path !== '/api/closure/proposals/create') {
      const byToken = path.startsWith('/p/cover/');
      const proposal = await one(byToken
        ? 'SELECT job_id FROM va_cover_proposals WHERE workspace_id=? AND project_id=? AND BINARY customer_token=?'
        : 'SELECT job_id FROM va_cover_proposals WHERE workspace_id=? AND project_id=? AND id=?',
      [s.workspaceId, s.projectId, byToken ? req.params.token : id(req.params.proposalId)]);
      jobId = id(proposal?.job_id);
    }
    if (!jobId || !await one('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=? AND deleted_at IS NULL',
      [s.workspaceId, s.projectId, jobId]) || !await canSeeJob(s, jobId) ||
      (seat?.role?.jobScope === 'assigned' && !grants.has('jobs.assigned_only')) || seat?.role?.jobScope === 'own') {
      return reject(404, 'job_not_found');
    }
  }
  reply.header('Cache-Control', 'private, no-store');
  req.packScope = { ...s, canMoney: money, apps: [...apps] };
}
