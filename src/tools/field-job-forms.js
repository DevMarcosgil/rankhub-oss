import { registerTool } from './registry.js';
import { scopeOf, source, finish, backTo } from './field-roofr.js';
import * as team from '../field/team.js';
import * as forms from '../field/job-forms.js';

import { searchJobsForPicker, selectedJobForPicker } from '../field/job-picker.js';

const NO_PROJECT = { state: 'empty', message: 'Create a project to keep job forms and answers together.', actions: [{ label: 'Create a project', href: '/projects/new' }] };
const actions = { 'form-save': forms.saveForm, 'form-fill': forms.fillForm, 'form-duplicate': forms.duplicateForm, 'form-visibility': forms.setQuestionVisibility };
const DONE = { 'form-save': 'Form saved.', 'form-fill': 'Form filled.', 'form-duplicate': 'Form duplicated.', 'form-visibility': 'Question visibility saved.' };

registerTool('field/job-forms', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  const grants = await team.permissionsFor(s);
  if (!grants.has('jobs.view')) return team.denied('jobs.view', 'Job forms');
  const qy = ctx.req.query;
  const canEdit = grants.has('jobs.edit');
  const canFill = canEdit || grants.has('forms.fill');
  // Validate the selected job before any template or answer write, even on a stale link.
  const selection = qy.job_id || qy.job;
  let job = null;
  if (selection != null && selection !== '') {
    try { job = await selectedJobForPicker(s, selection); }
    catch (err) {
      if (!err.crm) throw err;
      return { state: 'empty', statusCode: err.statusCode, error: err.message, message: err.message };
    }
  }
  const jobId = job ? Number(job.id) : null;
  let done = {};
  if (ctx.req.method === 'POST') {
    const action = String(qy.action || '');
    const filling = action === 'form-fill';
    if (filling ? !canFill : !canEdit) {
      const error = filling ? 'Your role cannot save answers on this job.' : 'Editing form templates needs jobs.edit.';
      done = { error, statusCode: 403, action };
    } else {
      try {
        if (!Object.hasOwn(actions, action)) done = { error: 'Unknown action', statusCode: 400, action };
        else done = { action, result: await actions[action](s, qy) };
      } catch (e) { if (!e.crm) throw e; done = { action: qy.action, error: e.message, statusCode: e.statusCode }; }
    }
  }
  const panel = ['project', 'records', 'fill', 'build'].includes(qy.panel) ? qy.panel : 'library';
  const needsPicker = !job && (panel === 'records' || panel === 'fill');
  const jobs = needsPicker ? await searchJobsForPicker(s, qy.job_search, { recent: true, includeJobName: true }) : [];
  const templates = await forms.listForms(s);
  const fills = job ? await forms.listFills(s, job.id) : [];
  const vm = {
    view: 'field-job-forms',
    state: 'ok',
    source: source('RankHub job forms'),
    tables: [{ title: 'Forms', columns: [{ key: 'name', label: 'Form' }, { key: 'fields', label: 'Fields' }], rows: templates.map((t) => ({ name: t.name, fields: t.fields.length })) }],
    extra: { starters: forms.STARTERS, panel, templates, fills, jobs, job, job_id: jobId, kinds: forms.FIELD_KINDS,
      can_edit: canEdit, can_fill: canFill && !job?.inactive },
  };
  const next = jobId ? { job: String(jobId) } : {};
  if (qy.from === 'ros') next.from = 'ros';
  if (qy.panel && done.result) {
    if (done.action === 'form-fill') Object.assign(next, { panel: 'records', record: String(done.result.id) });
    else if (done.result.id) Object.assign(next, { panel: 'fill', template: String(done.result.id) });
    else next.panel = 'project';
  }
  return finish(vm, done, done.action ? backTo(ctx, '/field/job-forms', next) : null, DONE);
}, { cost: 'local' });
