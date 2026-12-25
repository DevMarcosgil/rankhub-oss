// Harness > Live Edit — Annotations (LIVE_EDIT, Dec 25, 2026).
//
// The agent side of the Annotate mode: the owner's visual fix-it notes,
// filed from the in-app panel (owner browser session only), land here as
// work items an agent can pick up. Actions:
//   reads:  listannotations (status filter) · getannotation (screenshot
//           included — it is the evidence the fix is built from)
//   write:  resolveannotation (run=true, Tier 2) — move one annotation to
//           in_progress or done, with a resolution note when it closes.
// Project scope: an annotation filed on a page of this project, or with
// no project at all, is visible here; another project's is a 404, never
// a leak. The CSS overrides themselves are NOT exposed: an API key can
// never write CSS that renders for every visitor — that stays with the
// owner's own signed-in browser (src/routes/live-edit-plugin.js).
import { registerTool } from './registry.js';
import * as LE from '../live-edit/store.js';

const READ_ACTIONS = new Set(['listannotations', 'getannotation']);
const WRITE_ACTIONS = new Set(['resolveannotation']);

registerTool('harness/live-edit', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Choose a project first. Live Edit annotations are read and resolved in a project scope.' };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  const action = String(field('action') || query.mode || field('mode') || 'listannotations').toLowerCase();
  if (!READ_ACTIONS.has(action) && !WRITE_ACTIONS.has(action)) {
    return { state: 'error', statusCode: 400, message: `Unknown harness/live-edit action '${action}'. Reads: listannotations, getannotation. Write: resolveannotation (run=true).` };
  }
  if (WRITE_ACTIONS.has(action) && !ctx.input?.run) {
    return { state: 'error', statusCode: 400, message: `${action} is a write: send "run": true. Nothing was changed.` };
  }
  const wsId = ctx.workspace.id;
  try {
    if (action === 'listannotations') {
      const annotations = await LE.listAnnotations(wsId, { projectId: ctx.project.id, status: field('status') || null });
      return {
        state: 'ok', annotations,
        computed: 'The owner\'s Live Edit annotations for this project (plus unprojected ones): marks pinned to the element each concerns, the owner\'s words, and a status. Work them like fix-it tickets: resolveannotation to in_progress when you start, done with a resolution_note when the fix is implemented and verified.',
      };
    }
    if (action === 'getannotation') {
      const annotation = await LE.getAnnotation(wsId, Number(field('annotation_id') ?? field('id') ?? 0) || null);
      if (!annotation || (annotation.project_id != null && Number(annotation.project_id) !== Number(ctx.project.id))) {
        return { state: 'empty', statusCode: 404, message: `No Live Edit annotation #${field('annotation_id') ?? field('id')} in this project.` };
      }
      return { state: 'ok', annotation };
    }
    // resolveannotation
    const id = Number(field('annotation_id') ?? field('id') ?? 0) || null;
    const existing = await LE.getAnnotation(wsId, id);
    if (!existing || (existing.project_id != null && Number(existing.project_id) !== Number(ctx.project.id))) {
      return { state: 'empty', statusCode: 404, message: `No Live Edit annotation #${field('annotation_id') ?? field('id')} in this project.` };
    }
    const status = String(field('status') || 'done').toLowerCase();
    if (!['in_progress', 'done'].includes(status)) {
      return { state: 'error', statusCode: 400, message: `resolveannotation status must be in_progress or done, not '${status}'.` };
    }
    const annotation = await LE.setAnnotationStatus(wsId, id, {
      status,
      resolutionNote: field('resolution_note') ?? field('note') ?? null,
      actor: {
        user_id: ctx.req?.auth?.apiKeyId ? null : ctx.user?.id ?? null,
        api_key_id: ctx.req?.auth?.apiKeyId ?? null,
      },
    });
    return { state: 'ok', annotation, flash: `Annotation #${annotation.id} is now ${annotation.status}.` };
  } catch (e) {
    if (e.code === 'invalid_args') return { state: 'error', statusCode: 400, message: `Live Edit: ${e.message}` };
    if (e.code === 'not_found') return { state: 'error', statusCode: 404, message: `Live Edit: ${e.message}` };
    if (e.code === 'invalid_transition') return { state: 'error', statusCode: 409, message: `Live Edit: ${e.message}` };
    if (e.statusCode) return { state: 'error', statusCode: e.statusCode, message: `Live Edit: ${e.message}` };
    return { state: 'error', message: `Live Edit: ${e.message}` };
  }
});
