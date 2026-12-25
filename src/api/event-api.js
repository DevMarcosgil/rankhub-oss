// GHL parity W8.6 D-A5-103 (flag CRM_EVENTS, default off): events over REST. Routes live under /api/v1/events and are registered only
// with the flag on (src/api/v1.js). Reads need the project. Writes need an owner or admin signed in (a session); an API key never
// writes an event, whatever its scopes. Every call is scoped by workspace and project. Nothing here sends mail. The surface is data
// in src/api/event-spec.js.
import { config } from '../config.js';
import { one } from '../db.js';
import * as ev from '../crm/event-pages.js';
import { embedSnippet } from '../crm/event-rules.js';
import { can } from '../security.js';
import { EVENT_SPEC } from './event-spec.js';

const fail = (statusCode, message) => { const e = new Error(message); e.crm = true; e.statusCode = statusCode; throw e; };

// The public address and frame code need the token, which is stored only as a hash. They are answered once, on the call that made
// the token (create, duplicate, or save with rotate_token): later reads show token_hint (the last 6 characters) instead.
const withLink = (out, title) => (out.token ? { ...out, public_url: `${config.appUrl}/ev/${out.token}`, embed: embedSnippet(config.appUrl, out.token, title || out.title || '') } : out);

const RUN = {
  list: (p, s) => ev.listEvents(s),
  // Sign-up names and emails go only to an owner or admin in a session (s.names). A plain read key gets the counts.
  get: (p, s) => ev.readEvent(s, p.id, { names: s.names === true }),
  save: async (p, s) => withLink(await ev.saveEvent(s, p), p.title),
  status: (p, s) => ev.setEventStatus(s, p),
  duplicate: async (p, s) => withLink(await ev.duplicateEvent(s, p)),
  checkin: (p, s) => ev.setCheckIn(s, p), // GHL parity W8.7 D-A5-104: in the spec only with CRM_EVENT_CHECKIN
};

async function scopeFor(req) {
  const ws = req.auth.workspace;
  const raw = req.body?.project ?? req.query?.project;
  const p = raw == null || raw === '' ? await one('SELECT id FROM projects WHERE workspace_id=? ORDER BY id LIMIT 1', [ws.id]) : await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(raw) || 0, ws.id]);
  if (!p) fail(404, 'No such project in this workspace.');
  return { workspaceId: ws.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, role: req.auth.user?.role ?? null };
}

export function eventRoutes(app, { sendError }) {
  for (const [key, method, url, needsAdmin] of EVENT_SPEC) {
    app.route({
      method, url, config: { permission: method === 'GET' ? 'read' : 'write' },
      handler: async (req, reply) => {
        try {
          const scope = await scopeFor(req);
          // Owner or admin, signed in. security.can gives no admin to an API key, so a key (even one made by an owner) cannot write.
          const admin = can(req.auth, 'admin') && req.auth.kind === 'session';
          if (needsAdmin && !admin) return sendError(reply, 403, 'permission_denied', 'Changing events needs an owner or admin signed in. An API key cannot change events.');
          const params = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}), ...(req.params || {}) };
          const names = admin; // names and emails of sign-ups: an owner or admin signed in (a key gets counts only)
          return reply.send(await RUN[key](params, { ...scope, admin, names }));
        } catch (e) {
          if (e.crm) return sendError(reply, e.statusCode || 400, 'event_error', e.message);
          throw e;
        }
      },
    });
  }
}
