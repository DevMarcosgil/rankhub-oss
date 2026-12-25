// Material orders across every job (Roofr walk rows RX-w4-22, 25; lane K): /field/orders. Search, status filter, sort,
// paging and a guarded delete. Logic: src/field/order-list.js. Reading needs jobs.view; deleting needs money.edit.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as list from '../field/order-list.js';
import * as copy from '../field/order-copy.js'; // L4 (RX-w4-24, 26)

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });

registerTool('field/orders', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Jobs belong to a project (one per brand or business).' };
  const s = scopeOf(ctx); const qy = ctx.req.query;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Material orders');
  const canEdit = await team.can(s, 'money.edit');
  let flash = ''; let status = 200; let error = '';
  if (ctx.req.method === 'POST') {
    try {
      const act = String(qy.action || '');
      if (act === 'duplicate-order') {
        if (!canEdit) { status = 403; error = 'Copying an order needs the "money.edit" permission.'; }
        else { const r = await copy.duplicateOrder(s, qy); flash = `Material order copied to MO-${r.id} (draft, ${r.lines} line${r.lines === 1 ? '' : 's'}).`; }
      } else if (act !== 'delete-order') { status = 400; error = 'Unknown action'; }
      else if (!canEdit) { status = 403; error = 'Deleting an order needs the "money.edit" permission.'; }
      else { const r = await list.deleteOrder(s, qy); flash = `Material order #${r.id} deleted.`; }
    } catch (e) { if (!e.crm) throw e; status = e.statusCode || 400; error = e.message; }
  }
  const res = await list.listOrders(s, qy);
  const vm = {
    state: 'ok', view: 'field-orders',
    kpis: [{ label: 'Orders', value: res.all_count }, { label: 'Draft', value: res.counts.draft }, { label: 'Out with a supplier', value: res.counts.sent + res.counts.confirmed }, { label: 'Delivered', value: res.counts.delivered }],
    source: { name: 'RankHub material orders (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { list: res, can_edit: canEdit, recent_jobs: await copy.recentJobs(s), status_labels: list.STATUS_LABELS, query: { os: res.statuses.join(','), oq: res.search, osort: `${res.sort.key}:${res.sort.dir}` } },
  };
  if (error) { vm.statusCode = status; vm.flash = error; vm.error = error; } else if (flash) vm.flash = flash;
  return vm;
}, { cost: 'local' });
