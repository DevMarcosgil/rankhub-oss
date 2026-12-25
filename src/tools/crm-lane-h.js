// W4.7 lane H pages: Bulk jobs (CRM_BULK_JOBS) and Workflow map (CRM_WORKFLOW_MAP). Each is a tool that answers 404 while its flag is off.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as jobs from '../crm/bulk-jobs-w48.js';
import * as wmap from '../crm/workflow-map-w48.js';
import { layoutWorkflowMap } from '../crm/workflow-map-layout.js';
import { listWorkflows } from '../crm/workflows.js';
import { listSmartLists } from '../crm/depth.js';
import * as crm from '../crm/store.js';
import { localToIso } from '../crm/calendar.js';
import { tzFor } from '../field/settings.js';

const src = () => ({ name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 });
const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const off = { state: 'error', message: 'Not available on this server.', statusCode: 404 };
const noProject = { state: 'empty', message: 'Create a project first.' };

registerTool('crm/bulk-jobs', async (ctx) => {
  if (!jobs.bulkJobsOn()) return off;
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const b = ctx.req.query;
  const vm = { state: 'ok', view: 'crm-bulk-jobs', headStyle: 'crm', source: src() };
  ctx.path = '/crm/bulk-jobs';
  const actions = {
    'create-job': async () => {
      let start_at = b.start_at;
      if (!start_at && b.start_local) { const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(String(b.start_local)); if (!m) { const e = new Error('Choose a valid start time'); e.crm = true; e.statusCode = 400; throw e; } start_at = localToIso(m[1], m[2], await tzFor({ workspaceId: s.workspaceId })); }
      const interval = b.mode === 'drip' ? b.interval_minutes : 0;
      return jobs.createJob(s, { ...b, start_at, interval_minutes: interval, contact_ids: list(b.contact_ids) });
    },
    'pause-job': () => jobs.pauseJob(s, b), 'resume-job': () => jobs.resumeJob(s, b), 'cancel-job': () => jobs.cancelJob(s, b),
  };
  const done = { 'create-job': 'Job created. The contacts are added at the start time.', 'pause-job': 'Job paused.', 'resume-job': 'Job resumed.', 'cancel-job': 'Job cancelled. Contacts already added stay added.' };
  if (ctx.req.method === 'POST') {
    const action = String(b.action || '');
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; } else if (!can(ctx.req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can change bulk jobs.'; } else {
      try { vm.result = await actions[action](); vm.flash = done[action]; vm.redirect = link(ctx, '/crm/bulk-jobs', { saved: action }); } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }
  const all = await jobs.listJobs(s, { status: b.status });
  const stats = jobs.jobStats(all);
  const workflows = (await listWorkflows(s)).filter((w) => w.status === 'published');
  vm.kpis = [{ label: 'Jobs moving', value: stats.live }, { label: 'Contacts waiting', value: stats.waiting }, { label: 'Paused', value: stats.paused }, { label: 'With problems', value: stats.problems }];
  vm.extra = { jobs: all, stats, workflows, lists: await listSmartLists(s), contacts: (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name })), canManage: can(ctx.req.auth, 'admin'), status: b.status || '',
    problems: b.job ? await jobs.jobProblems(s, b.job).catch((e) => { if (!e.crm) throw e; return []; }) : [], jobId: b.job || '' };
  vm.head = { title: 'Bulk jobs', tabs: [], actions: [] };
  return vm;
}, { cost: 'local' });

registerTool('crm/workflow-map', async (ctx) => {
  if (!wmap.workflowMapOn()) return off;
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const b = ctx.req.query;
  const m = await wmap.workflowMap(s, { search: b.search, status: ['published', 'draft', 'paused'].includes(b.status) ? b.status : '', linkedOnly: b.linked === '1' });
  const vm = { state: m.total ? 'ok' : 'empty', message: 'No workflows yet.', view: 'crm-workflow-map', headStyle: 'crm', source: src() };
  vm.kpis = [{ label: 'Workflows', value: m.total }, { label: 'Shown', value: m.shown }, { label: 'Links', value: m.edges.length }, { label: 'Unavailable link targets', value: m.edges.filter((e) => e.to_missing).length }];
  vm.extra = { map: m, graph: layoutWorkflowMap(m, b.focus), search: b.search || '', status: b.status || '', linked: b.linked === '1' };
  vm.head = { title: 'Workflow map', tabs: [], actions: [] };
  const names = new Map([...m.nodes, ...m.linked].map(n => [n.id, n.name]));
  vm.tables = [{ title: 'Links', columns: [{ key: 'from_name', label: 'From' }, { key: 'kind', label: 'Does' }, { key: 'to_name', label: 'To' }, { key: 'step', label: 'Step', kind: 'int' }],
    rows: m.edges.map((e) => ({ from_name: names.get(e.from) || '(unavailable)', kind: e.kind === 'add' ? 'adds to' : 'removes from', to_name: e.to_missing ? '(unavailable)' : names.get(e.to) || '(unavailable)', step: e.step })) }];
  return vm;
}, { cost: 'local' });
