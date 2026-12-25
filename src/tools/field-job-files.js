import { registerTool } from './registry.js';
import { scopeOf, source, finish, backTo } from './field-roofr.js';
import * as team from '../field/team.js';
import * as files from '../field/job-files.js';

const NO_PROJECT = { state: 'empty', message: 'Create a project first.' };
const DONE = { 'folder-save': 'Folder saved.', 'file-items': 'Filed.', 'zip-download': 'Zip ready.' };
const scope = (ctx) => ({ ...scopeOf(ctx), role: ctx.user?.role });

registerTool('field/job-files', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scope(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Job files');
  const qy = ctx.req.query;
  let done = {};
  if (ctx.req.method === 'POST') {
    const actionName = String(qy.action || '');
    if (actionName !== 'zip-download' && !(await team.can(s, 'jobs.edit'))) done = { error: 'Filing needs jobs.edit.', statusCode: 403, action: qy.action };
    else {
      try {
        const action = String(qy.action || '');
        const result = action === 'folder-save' ? await files.saveFolder(s, qy)
          : action === 'file-items' ? await files.fileItems(s, qy)
          : action === 'zip-download' ? await files.planJobZip(s, qy)
          : null;
        if (!result) done = { error: 'Unknown action', statusCode: 400, action };
        else if (action === 'zip-download') {
          // The bytes are the streaming GET (result.url). Building the archive here would hold it in the JSON body.
          done = { action, result: { filename: result.filename, files: result.files, job_id: result.job_id, url: result.url } };
        }
        else done = { action, result };
      } catch (e) { if (!e.crm) throw e; done = { action: qy.action, error: e.message, statusCode: e.statusCode }; }
    }
  }
  const jobId = Number(qy.job || qy.job_id || 0);
  if (!jobId) return finish({ view: 'field-job-files', state: 'empty', message: 'Open job files from a job: /field/job-files?job=<id>.', tables: [], extra: {} }, done, null, DONE);
  let page;
  try { page = await files.listJobFiles(s, jobId, qy.group || ''); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const fileKind = files.fileKindOf(qy.file_kind);
  const visibleItems = files.filterFileKind(page.items, fileKind);
  const vm = {
    view: 'field-job-files',
    state: visibleItems.length ? 'ok' : 'empty',
    message: visibleItems.length ? undefined : 'No files match these filters.',
    source: source('RankHub job files'),
    tables: [{ title: 'Files', columns: [{ key: 'kind', label: 'Kind' }, { key: 'name', label: 'Name' }], rows: visibleItems }],
    extra: { ...page, items: visibleItems, file_kind: fileKind, job_id: jobId, group: qy.group || '', can_edit: await team.can(s, 'jobs.edit'), ...(done.action === 'zip-download' && done.result ? { zip: done.result } : {}) },
  };
  return finish(vm, done, done.action ? backTo(ctx, '/field/job-files', { job: String(jobId), group: qy.group || '', ...(fileKind ? { file_kind: fileKind } : {}) }) : null, DONE);
}, { cost: 'local' });
