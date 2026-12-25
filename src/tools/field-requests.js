// GHL parity lane B (D-A2-135, D-A2-048): Jobs > Requests (/field/requests). Loaded by src/tools/index.js only with
// CRM_FIELD_REQUESTS=1. Reads on GET (status tab open / converted / archived, search); writes are POSTs with an `action`:
// add-request, convert, archive, reopen (jobs.edit) and save-page, save-reasons (admin). The request page editor and its public
// address show only with CRM_FIELD_REQUEST_PAGE=1. Nothing here sends anything to the person who asked (a workflow you built on a new contact or deal may, as it does for New job).
import { randomUUID } from 'node:crypto';
import { registerTool } from './registry.js';
import * as reqs from '../field/requests.js';
import * as R from '../field/request-rules.js';
import * as team from '../field/team.js';

const DONE = {
  'add-request': 'Request added.', convert: 'The request is now a job.', archive: 'Request archived.', reopen: 'Request is open again.',
  'save-page': 'Request page saved.', 'save-reasons': 'Archive reasons saved.',
};
const link = (ctx, extra = {}) => `/field/requests?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;

registerTool('field/requests', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Requests belong to a project (one per brand or business).' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  if (!(await team.can(s, 'jobs.edit'))) return team.denied('jobs.edit', 'Job requests');
  if (await reqs.restricted(s)) return { state: 'empty', statusCode: 403, denied: 'jobs.assigned_only', message: reqs.RESTRICTED_TEXT }; // a role limited to its own jobs or contacts: the queue holds everyone's details
  const b = ctx.req.query;
  const status = R.STATUSES.includes(b.status) ? b.status : 'open';
  const vm = { state: 'ok', view: 'field-requests', source: { name: 'own job requests', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (ctx.req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'add-request': () => reqs.createRequest(s, b),
      convert: () => reqs.convertRequest(s, b),
      archive: () => reqs.archiveRequest(s, b),
      reopen: () => reqs.reopenRequest(s, b),
      'save-page': () => (reqs.pageOn() ? reqs.saveSettings(s, b) : Promise.reject(Object.assign(new Error('The request page is switched off on this server.'), { crm: true, statusCode: 404 }))),
      'save-reasons': () => reqs.saveSettings(s, { archive_reasons: b.archive_reasons }),
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = DONE[action];
        const back = action === 'convert' ? { status: 'converted' } : action === 'archive' ? { status: 'archived' } : action === 'reopen' ? { status: 'open' } : { status };
        vm.redirect = link(ctx, { ...back, saved: action });
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }
  const [rows, counts, settings, admin] = await Promise.all([reqs.listRequests(s, { status, search: b.search }), reqs.counts(s), reqs.getSettings(s), team.can(s, 'admin')]);
  vm.kpis = [{ label: 'Open', value: counts.open }, { label: 'Became jobs', value: counts.converted }, { label: 'Archived', value: counts.archived }];
  vm.extra = {
    status, statuses: R.STATUSES.map((k) => ({ key: k, label: R.STATUS_LABEL[k], count: counts[k] })), rows, search: String(b.search || '').slice(0, 80), saved: String(b.saved || ''),
    reasons: settings.archive_reasons, reasons_text: settings.archive_reasons.join('\n'), can_admin: admin, page_on: reqs.pageOn(),
    page: reqs.pageOn() ? { ...settings, services_text: settings.services.join('\n'), section_keys: R.SECTIONS, section_label: R.SECTION_LABEL } : null,
    request_key: randomUUID(),
  };
  return vm;
}, { cost: 'local' });
