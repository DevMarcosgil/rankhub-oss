// Photo Inbox tool page (2026-10-23): GET /field/photo-inbox?project=N[&folder=ID]. Data: src/field/photo-inbox.js.
// Everything that changes data runs from public/photo-inbox.js against the REST routes in src/routes/field-photos.js
// (upload, folders, move, auto-file, Google Photos), so the page itself only reads.
import { registerTool } from './registry.js';
import * as inbox from '../field/photo-inbox.js';
import * as gphotos from '../field/gphotos.js';
import * as team from '../field/team.js';

registerTool('field/photo-inbox', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Photos belong to a project (one per brand or business).' };
  const scope = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const perms = await team.permFlags(scope);
  if (!perms.jobs_view) return team.denied('jobs.view', 'The Photo Inbox');
  const view = await inbox.inboxView(scope, ctx.req.query || {});
  const gp = await gphotos.status(scope);
  const flash = { denied: 'Google Photos was not connected (you said no on the Google screen).', scope: 'Google did not give access to Google Photos. Try again and tick the Google Photos box.', norefresh: 'Google did not hand back a lasting key. Try connecting again.', error: 'Google Photos could not be connected. Try again.' }[String(ctx.req.query?.gphotos || '')] || null;
  return {
    state: 'ok', view: 'field-photo-inbox', headStyle: 'crm', flash,
    kpis: [], source: { name: 'RankHub photos (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { inbox: view, perms, can_file: !!perms.jobs_edit, gphotos: { ...gp, start: String(ctx.req.query?.gphotos || '') === 'start' } },
  };
}, { cost: 'local' });
