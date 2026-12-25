import { one } from '../db.js';
import { appsForRequest } from '../entitlements.js';
import { can as workspaceCan } from '../security.js';
import * as team from '../field/team.js';
import { requireJobAccess } from '../field/job-access.js';
import { restrictedJobNotes } from '../field/job-note-privacy.js';
import { nativeNotes } from '../integrations/rankhub-notes.js';
import { captureRequest, polymathConfigured, MAX_IMPORT_BYTES, NotesError } from '../integrations/polymath.js';
import { contentDisposition } from './proposals.js';

function positiveId(value) {
  return /^[1-9][0-9]*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

// API keys resolve to an owner in some legacy flows. A key, support visit, or act-as
// session must never inherit that person's private notebook or the Polymath bearer.
export function canUseNotes(auth) {
  return auth?.kind === 'session' && auth.workspace?.plan === 'internal' && !auth.internal &&
    !auth.support && !auth.impersonator && positiveId(auth.workspace.id) && positiveId(auth.user?.id);
}

async function notebook(req, write) {
  const auth = req.auth;
  if (!auth) throw new NotesError(401, 'Sign in to open Notes.');
  if (!canUseNotes(auth)) throw new NotesError(403, 'Notes requires a direct sign-in to an internal workspace.');
  if (write && !workspaceCan(auth,'write')) throw new NotesError(403,'Your role cannot edit notes.');
  const workspaceId = Number(auth.workspace.id);
  const userId = Number(auth.user.id);
  const changed = (name, value) => req.headers[name] !== undefined && req.headers[name] !== String(value);
  if (changed('x-notes-workspace', workspaceId) || changed('x-notes-user', userId)) {
    throw new NotesError(403, 'The active account or workspace has changed. Reopen Notes to continue.');
  }
  if (req.params.jobId === undefined) return { vault: 'notes', folder: 'Daily/' + workspaceId + '/' + userId };
  if (!(await appsForRequest(req)).has('field')) throw new NotesError(403, 'Field is not enabled for this workspace.');
  if (!positiveId(req.query.project) || !positiveId(req.params.jobId)) throw new NotesError(404, 'Job not found.');
  const projectId = Number(req.query.project);
  const jobId = Number(req.params.jobId);
  const scope = { workspaceId, projectId, userId };
  await team.requirePerm(scope, 'jobs.view', 'Opening job notes');
  if (write) await team.requirePerm(scope, 'jobs.edit', 'Editing job notes');
  const job = await one(`SELECT j.id, j.job_code, j.address, j.archived_at FROM field_jobs j
    JOIN projects p ON p.id=j.project_id AND p.workspace_id=j.workspace_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.id=? AND j.deleted_at IS NULL AND j.merged_into_id IS NULL`,
    [workspaceId, projectId, jobId]);
  if (!job) throw new NotesError(404, 'Job not found.');
  await requireJobAccess(scope, jobId);
  if (write && job.archived_at) throw new NotesError(403, 'This job is archived. Restore the job before editing its notes.');
  return { vault: 'rankhub', folder: ['RankHub', workspaceId, projectId, 'Jobs', jobId].join('/'), scope, job };
}

export default async function notesRoutes(app, { projectsFor, pickProject }) {
  app.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
  app.setErrorHandler((err, req, reply) => {
    const known = err instanceof NotesError || err.crm === true;
    const status = known || (err.statusCode >= 400 && err.statusCode < 500) ? err.statusCode : 500;
    const message = known ? err.message : status === 500 ? 'Notes could not complete this request.' : 'The note request is invalid.';
    return reply.code(status).send({ error: 'notes_request_failed', message });
  });
  // One notebook truth (notes retention, 2026-12-15): the UI and the API share the
  // SAME default destination, the native RankHub notebook, whether or not Polymath
  // is configured. Polymath/Zettle is reached only by an explicit ?source=polymath
  // (the UI pins every request to the notebook it opened). Nothing here moves or
  // deletes existing Polymath notes; they stay readable through that override and
  // through the reviewed copy-to-polymath flow.
  function source(req) {
    const selected=req.query.source;
    if (selected===undefined) return 'rankhub';
    if (!['rankhub','polymath'].includes(selected)) throw new NotesError(400,'Choose a notebook.');
    return selected;
  }
  async function page(req, reply) {
    const { scope, job } = await notebook(req, false);
    const projects = await projectsFor(req);
    const canEdit = workspaceCan(req.auth, 'write') && !job?.archived_at && (!job || await team.can(scope, 'jobs.edit'));
    return reply.page('notes.ejs', {
      title: job ? 'Job notes' : 'Notes', auth: req.auth, projects, project: await pickProject(req, projects),
      embed: req.query.embed === '1' || req.cookies?.rh_embed === '1', notesMaxImportBytes: MAX_IMPORT_BYTES,
      notesSource: source(req), notesConnected: polymathConfigured(),
      notesCanEdit: canEdit, notesJob: job ? { id: job.id, projectId: scope.projectId, label: job.job_code || job.address, canEdit } : null,
    });
  }
  app.get('/notes', page);
  app.get('/field/jobs/:jobId/notes', page);

  async function notes(req, reply) {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const { folder, vault, scope } = await notebook(req, method !== 'GET');
    if (method !== 'GET' && req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      throw new NotesError(415, 'Send notes as application/json.');
    }
    const restricted = !!scope && !await team.can(scope, 'money.view');
    const opts = { id:req.params.id, method, query:req.query, input:req.body };
    const result = source(req)==='rankhub'
      ? await nativeNotes({ ...opts, workspaceId:Number(req.auth.workspace.id), userId:Number(req.auth.user.id),
          projectId:scope?.projectId, jobId:scope ? Number(req.params.jobId) : 0, restricted })
      : await (restricted ? restrictedJobNotes : captureRequest)({ ...opts,vault,folder });
    return reply.code(result.status).send(result.data);
  }
  app.get('/api/v1/notes', notes);
  app.post('/api/v1/notes', notes);
  app.get('/api/v1/notes/:id', notes);
  app.patch('/api/v1/notes/:id', notes);
  // One-way personal copy only. Never enqueue an automatic retry or send
  // anything from the shared Field notebook. The reviewed version is also
  // Polymath's create key, so retrying an uncertain response is idempotent.
  app.post('/api/v1/notes/:id/copy-to-polymath', async (req,reply)=>{
    const {folder,vault}=await notebook(req,true);
    if (req.headers['content-type']?.split(';')[0].trim()!=='application/json') {
      throw new NotesError(415,'Send approval as application/json.');
    }
    if (req.body?.consent!=='copy-current-version' || typeof req.body.revision!=='string' || Object.keys(req.body).length!==2) {
      throw new NotesError(400,'Review and approve this specific note version.');
    }
    const {data:note}=await nativeNotes({workspaceId:Number(req.auth.workspace.id),userId:Number(req.auth.user.id),
      method:'GET',id:req.params.id});
    if (note.revision!==req.body.revision) throw new NotesError(409,'This note changed. Reopen and review it before copying.');
    const {data}=await captureRequest({vault,folder,method:'POST',input:{
      request_id:note.revision,title:note.title,body:note.body,tags:note.tags,
    }});
    if (!/^[0-9]{14}-[0-9a-f]{24}$/.test(data?.id)) throw new NotesError(502,'Polymath did not confirm the note ID. Check that notebook before retrying.');
    return reply.send({id:data.id});
  });
  app.get('/api/v1/notes/:id/attachments/:name', async (req, reply) => {
    const { vault, folder } = await notebook(req, false);
    if (source(req)!=='polymath') throw new NotesError(404,'Attachments are only available in Polymath.');
    // A native download link may be opened after another tab changes the current login.
    if ((req.query.workspace !== undefined && req.query.workspace !== String(req.auth.workspace.id)) ||
        (req.query.user !== undefined && req.query.user !== String(req.auth.user.id))) {
      throw new NotesError(403, 'The active account or workspace has changed. Reopen Notes to continue.');
    }
    const { data, filename } = await captureRequest({ vault, folder, id: req.params.id, attachment: req.params.name, method: 'GET' });
    return reply.type('application/octet-stream').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', contentDisposition('attachment', filename, req.params.name)).send(data);
  });
  app.get('/api/v1/field/jobs/:jobId/notes', notes);
  app.post('/api/v1/field/jobs/:jobId/notes', notes);
  app.get('/api/v1/field/jobs/:jobId/notes/:id', notes);
  app.patch('/api/v1/field/jobs/:jobId/notes/:id', notes);
  // Encapsulation keeps the stream parser on this route. The application preHandlers check
  // the signed-in session, write permission and CSRF header before any bytes are forwarded.
  await app.register(async (uploads) => {
    uploads.addContentTypeParser('application/zip', (_req, payload, done) => done(null, payload));
    uploads.post('/api/v1/notes/import-keep', { config: { rawMultipart: true } }, async (req, reply) => {
      try {
        const { vault, folder } = await notebook(req, true);
        if (source(req)!=='polymath') throw new NotesError(409,'Choose the Polymath notebook to import a Keep archive.');
        if (req.headers['content-type']?.split(';')[0].trim() !== 'application/zip') {
          throw new NotesError(415, 'Upload a Google Keep Takeout ZIP.');
        }
        if (Number(req.headers['content-length']) > MAX_IMPORT_BYTES) {
          throw new NotesError(413, 'Choose a Keep archive under 128 MiB or split the export.');
        }
        const result = await captureRequest({ vault, folder, method: 'POST', archive: req.body });
        return reply.code(result.status).send(result.data);
      } finally {
        if (!req.raw.readableEnded && !req.raw.destroyed) req.raw.resume();
      }
    });
  });
}
