// Claim pages (migration 380): /field/claim. Reads need jobs.view (the photo and file list needs documents.view; an API key
// also needs money.view, owner decision 2026-11-12). Dates, assignments, milestones,
// forms and notes need jobs.edit. Coverages and copying them onto an estimate need money.edit.
// A delete posts twice: the first answer only asks again.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as fieldStore from '../field/store.js';
import * as claim from '../field/claim-pages.js';
import { redactClaim, COVERAGE_KEYS, FORM_KINDS, FORM_KIND_LABEL } from '../field/claim-rules.js';
import { money } from '../field/store.js';
import { scopeOf, source, finish, backTo } from './field-roofr.js';

const NO_PROJECT = { state: 'empty', message: 'Create a project first. A claim belongs to a job inside a project.' };
const TABS = [
  ['loss', 'Loss'], ['policy', 'Policy'], ['assignments', 'Assignments'], ['milestones', 'Milestones'],
  ['timeline', 'Timeline'], ['forms', 'Forms'], ['documents', 'Documents'],
];
const TAB_OF = {
  'save-policy': 'policy', 'save-coverage': 'policy', 'delete-coverage': 'policy', 'use-coverages': 'policy',
  'save-assignment': 'assignments', 'delete-assignment': 'assignments',
  'save-milestone': 'milestones', 'delete-milestone': 'milestones',
  'save-form': 'forms', 'delete-form': 'forms', 'add-note': 'timeline',
};
const MONEY_ACTIONS = new Set(['save-coverage', 'delete-coverage', 'use-coverages']);
const WORDS = {
  'save-policy': 'Policy dates saved.',
  'save-coverage': 'Coverage saved.',
  'delete-coverage': 'Coverage removed.',
  'use-coverages': 'Coverages copied onto the estimate. Its totals were recomputed.',
  'save-assignment': 'Assignment saved.',
  'delete-assignment': 'Assignment removed.',
  'save-milestone': 'Milestone saved.',
  'delete-milestone': 'Milestone removed.',
  'save-form': 'Form saved.',
  'delete-form': 'Form removed.',
  'add-note': 'Note added to the timeline.',
};
const usd = (c) => money(Number(c || 0));

async function perform(ctx) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fns = {
    'save-policy': (b, s) => claim.savePolicy(s, b),
    'save-coverage': (b, s) => claim.saveCoverage(s, b),
    'delete-coverage': (b, s) => claim.deleteCoverage(s, b),
    'use-coverages': (b, s) => claim.useCoverages(s, b),
    'save-assignment': (b, s) => claim.saveAssignment(s, b),
    'delete-assignment': (b, s) => claim.deleteAssignment(s, b),
    'save-milestone': (b, s) => claim.saveMilestone(s, b),
    'delete-milestone': (b, s) => claim.deleteMilestone(s, b),
    'save-form': (b, s) => claim.saveForm(s, b),
    'delete-form': (b, s) => claim.deleteForm(s, b),
    'add-note': (b, s) => claim.addNote(s, b),
  };
  const fn = fns[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  const need = MONEY_ACTIONS.has(action) ? 'money.edit' : 'jobs.edit';
  try {
    if (!(await team.can(scopeOf(ctx), need))) return { action, error: `This needs the "${need}" permission. Ask the workspace owner to change your role on Team.`, statusCode: 403 };
    return { action, result: await fn(req.query, scopeOf(ctx)) };
  } catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}

registerTool('field/claim', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Claim');
  const refusal = await claim.claimApiRefusal(s, ctx.req?.auth); // an API key needs jobs.view and money.view
  if (refusal) return { state: 'error', statusCode: 403, message: refusal };
  const qy = ctx.req.query;
  const done = await perform(ctx);
  const pending = done.result?.pending_delete || null;
  const jobId = Number(qy.job || qy.job_id || 0) || null;
  const pid = ctx.project.id;
  const tab = TABS.some(([k]) => k === qy.tab) ? qy.tab : (TAB_OF[done.action] || 'loss');
  if (!jobId) {
    const jobs = await fieldStore.listJobs(s, {});
    const vm = {
      view: 'field-claim', state: jobs.length ? 'ok' : 'empty',
      message: jobs.length ? undefined : 'No jobs yet.',
      source: source('RankHub claim (own records)'),
      extra: { jobs: jobs.map((j) => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '' })), job: null, tabs: TABS, tab, vocabulary: { coverage_keys: COVERAGE_KEYS, form_kinds: FORM_KINDS, form_labels: FORM_KIND_LABEL } },
    };
    return finish(vm, done, null, WORDS);
  }
  let page;
  try { page = await claim.readClaim(s, jobId, { q: qy.q || '', kind: qy.kind || '', docQ: qy.doc_q || '' }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const moneyView = await team.can(s, 'money.view');
  if (!moneyView) page = redactClaim(page);
  const m = page.math;
  const showMoney = moneyView && m && page.revision;
  const vm = {
    view: 'field-claim',
    state: 'ok',
    kpis: showMoney ? [
      { label: 'RCV', value: usd(m.rcv) },
      { label: 'ACV', value: usd(m.acv) },
      { label: 'Deductible', value: usd(m.deductible) },
      { label: 'Net of deductible', value: usd(m.rcv_less_deductible) },
    ] : [{ label: 'Coverages', value: page.coverages.length }, { label: 'Assignments', value: page.assignments.length }, { label: 'Forms', value: page.forms.length }],
    source: source('RankHub claim (own records)'),
    computed: 'Loss figures are the amounts typed on the job claim. A blank depreciation is replacement cost minus actual cash value, and it is never below zero. Use these coverages copies the stored name, limit and deductible onto one estimate, and that estimate is recomputed on the server. A coverage already on the estimate stays as it is unless Replace is ticked.',
    tables: [
      { title: 'Coverages', columns: [{ key: 'coverage_key', label: 'Coverage' }, { key: 'name', label: 'Name' }, { key: 'limit_label', label: 'Limit' }, { key: 'deductible_label', label: 'Deductible' }], rows: page.coverages },
      { title: 'Assignments', columns: [{ key: 'originator', label: 'Originator' }, { key: 'firm', label: 'Firm' }, { key: 'sent_on', label: 'Sent' }, { key: 'received_on', label: 'Received' }, { key: 'status', label: 'Status' }], rows: page.assignments },
      { title: 'Documents', columns: [{ key: 'kind', label: 'Kind' }, { key: 'title', label: 'Title' }, { key: 'at', label: 'When' }], rows: page.documents },
    ],
    extra: {
      ...page, tab, tabs: TABS, pending, can_edit: await team.can(s, 'jobs.edit'), can_money: await team.can(s, 'money.edit'),
      vocabulary: { coverage_keys: COVERAGE_KEYS, form_kinds: FORM_KINDS, form_labels: FORM_KIND_LABEL },
      links: { job: `/field/job?project=${pid}&job=${page.job.id}`, insurance: `/field/job?project=${pid}&job=${page.job.id}&tab=insurance`, estimates: `/field/estimates?project=${pid}&job=${page.job.id}` },
    },
  };
  if (pending) {
    vm.result = done.result;
    vm.extra.pending = pending;
    vm.flash = 'Press the button again to remove it. Nothing was removed.';
    return vm;
  }
  const back = done.action && !done.statusCode ? backTo(ctx, '/field/claim', { job: String(jobId), tab: TAB_OF[done.action] || tab }) : null;
  return finish(vm, done, back, WORDS);
}, { cost: 'local' });
