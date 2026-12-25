// Roofr lane L4 (RX-w1-37): the Work orders panel on the job page Overview tab (view: views/partials/field-job-work-orders.ejs).
// Loaded in the late pass of src/tools/index.js, so it wraps the field/job handler. Reads only; the panel's forms post to
// /field/work-orders (src/tools/field-dispatch.js), which owns the permissions and the actions.
import { registerTool, getTool } from './registry.js';
import * as jwo from '../field/job-work-orders.js';
import * as team from '../field/team.js';

const prevJob = getTool('field/job')?.handler;
if (prevJob) registerTool('field/job', async (ctx) => {
  const vm = await prevJob(ctx);
  if (!ctx.project || vm.state !== 'ok' || !vm.extra?.record?.job) return vm;
  if (vm.extra.tab && vm.extra.tab !== 'overview') return vm;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  if (!(await team.can(s, 'jobs.view'))) return vm; // the work orders page needs the same permission
  try {
    const [canEdit, moneyView] = await Promise.all([team.can(s, 'jobs.edit'), team.can(s, 'money.view')]);
    const panel = await jwo.forJob(s, vm.extra.record.job.id, { canEdit });
    // Same rule as the work orders page (field-dispatch.js): "$" amounts in the title are masked without money.view.
    if (!moneyView) for (const r of panel.rows) r.title = team.maskMoneyText(r.title);
    vm.extra.job_work_orders = panel;
  }
  catch (e) { if (!e.crm) throw e; } // a visibility refusal leaves the panel off, never the page
  return vm;
}, { cost: 'local' });
