// Live Edit + Annotate — the owner-session JSON API (LIVE_EDIT).
//
// Every route here is owner/admin BROWSER SESSION only. An API key gets a
// flat 403 owner_session_required: CSS that renders for every visitor is
// written only from the owner's own signed-in browser, and annotations
// are the owner's words filed from that same browser. (Agents READ and
// RESOLVE annotations through the harness/live-edit tool instead.)
// Browser-session POSTs ride the platform CSRF hook like every form.
import { config } from '../config.js';
import { currentUser } from '../auth.js';
import * as LE from '../live-edit/store.js';
import { isOwnerSession } from '../live-edit/install.js';

export default async function liveEditRoutes(app) {
  if (!config.liveEdit) return;

  async function guard(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.code(401).send({ error: 'authentication_required' }); return null; }
    if (!isOwnerSession(req.auth)) {
      reply.code(403).send({ error: 'owner_session_required', message: 'Live Edit is owner-only and session-only: sign in as the owner or an admin in a browser. API keys can read and resolve annotations through the harness/live-edit tool, never write CSS.' });
      return null;
    }
    return req.auth;
  }

  const fail = (reply, e) => {
    if (e.code === 'invalid_css' || e.code === 'invalid_args') return reply.code(400).send({ error: e.code, message: e.message });
    if (e.code === 'not_found') return reply.code(404).send({ error: 'not_found', message: e.message });
    if (e.code === 'invalid_transition') return reply.code(409).send({ error: 'invalid_transition', message: e.message });
    throw e;
  };

  app.get('/api/live-edit/overrides', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const overrides = await LE.listOverrides(a.workspace.id, { pagePath: req.query?.path || null });
      return { ok: true, overrides };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/live-edit/overrides', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const b = req.body || {};
      const override = await LE.saveOverride(a.workspace.id, {
        scope: b.scope || 'page', pagePath: b.page_path || '', selector: b.selector,
        cssText: b.css, userId: a.user.id,
      });
      return { ok: true, override };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/live-edit/overrides/:id/rollback', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const override = await LE.rollbackOverride(a.workspace.id, req.params.id, (req.body || {}).version, a.user.id);
      return { ok: true, override };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/live-edit/overrides/:id/deactivate', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const override = await LE.deactivateOverride(a.workspace.id, req.params.id, a.user.id);
      return { ok: true, override };
    } catch (e) { return fail(reply, e); }
  });

  app.get('/api/live-edit/annotations', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const annotations = await LE.listAnnotations(a.workspace.id, { status: req.query?.status || null });
      return { ok: true, annotations };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/live-edit/annotations', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const b = req.body || {};
      const annotation = await LE.createAnnotation(a.workspace.id, {
        projectId: b.project_id ?? null, pagePath: b.page_path || '', selector: b.selector || null,
        note: b.note, marks: b.marks || [], screenshot: b.screenshot ?? null,
        status: b.send ? 'sent' : 'draft', userId: a.user.id,
      });
      return { ok: true, annotation };
    } catch (e) { return fail(reply, e); }
  });

  app.get('/api/live-edit/annotations/:id', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    const annotation = await LE.getAnnotation(a.workspace.id, req.params.id);
    if (!annotation) return reply.code(404).send({ error: 'not_found', message: `No annotation #${req.params.id} in this workspace.` });
    return { ok: true, annotation };
  });

  app.post('/api/live-edit/annotations/:id/status', async (req, reply) => {
    const a = await guard(req, reply); if (!a) return;
    try {
      const b = req.body || {};
      const annotation = await LE.setAnnotationStatus(a.workspace.id, req.params.id, {
        status: b.status, resolutionNote: b.resolution_note ?? null, actor: { user_id: a.user.id },
      });
      return { ok: true, annotation };
    } catch (e) { return fail(reply, e); }
  });
}
