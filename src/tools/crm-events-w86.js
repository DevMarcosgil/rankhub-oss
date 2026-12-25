// GHL parity W8.6 (D-A5-103, D-A5-107): the Events page at /crm/events. Loaded only when CRM_EVENTS=1 (src/tools/index.js).
// Owners and admins create, edit, publish and duplicate events; everyone with project access sees the list and the sign-ups.
// Store: src/crm/event-pages.js. Public page: src/routes/event-public.js. Nothing here sends mail or takes money.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as ev from '../crm/event-pages.js';
import { embedSnippet, EVENT_STATUSES } from '../crm/event-rules.js';

const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role, admin: can(ctx.req.auth, 'admin') });
const LABELS = { 'save-event': 'Event saved.', 'set-event-status': 'Status updated.', 'duplicate-event': 'Copied as a draft. Its web address is new; nothing was sent.', 'check-in': 'Checked in.', 'undo-check-in': 'Check-in undone.' };

// One POST action: { action, result } | { action, statusCode, error } | {} (GET, or an action this page does not own).
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (!can(req.auth, 'admin')) return { action, statusCode: 403, error: 'Only an owner or admin can change events.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode || 400, error: e.message }; throw e; }
}

registerTool('crm/events', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx);
  const q0 = ctx.req.query;
  const done = await perform(ctx, {
    'save-event': (b, sc) => ev.saveEvent(sc, b),
    'set-event-status': (b, sc) => ev.setEventStatus(sc, b),
    'duplicate-event': (b, sc) => ev.duplicateEvent(sc, b),
    // GHL parity W8.7 D-A5-104: only with CRM_EVENT_CHECKIN on; with it off these actions do not exist (400, as on main)
    ...(ev.checkinOn() ? { 'check-in': (b, sc) => ev.setCheckIn(sc, b), 'undo-check-in': (b, sc) => ev.setCheckIn(sc, { ...b, undo: true }) } : {}),
  });
  const savedLabel = LABELS[String(q0.saved || '')] || (done.action && !done.statusCode ? LABELS[done.action] || '' : ''); // a save that renders here (no redirect) names itself
  const extra = { canManage: s.admin, events: [], detail: null, embed: '', publicUrl: '', edit: null, eventStatuses: EVENT_STATUSES, savedLabel, ...(ev.checkinOn() ? { checkinOn: true } : {}) };
  // The public address is stored only as a hash: it is shown on the response that made it (a new event or a rotated link), never again.
  const fresh = done.action === 'save-event' && done.result?.token ? done.result : null;
  if (fresh) {
    try {
      extra.detail = await ev.readEvent(s, fresh.id);
      extra.publicUrl = `${config.appUrl}/ev/${fresh.token}`;
      extra.embed = embedSnippet(config.appUrl, fresh.token, extra.detail.title);
    } catch (e) { if (!e.crm) throw e; }
  } else if (/^\d+$/.test(String(q0.event || ''))) {
    try { extra.detail = await ev.readEvent(s, q0.event); } catch (e) { if (!e.crm) throw e; }
  } else {
    extra.events = await ev.listEvents(s);
  }
  if (s.admin && /^\d+$/.test(String(q0.edit || ''))) { try { extra.edit = await ev.readEvent(s, q0.edit); } catch (e) { if (!e.crm) throw e; } }
  const back = done.action && !done.statusCode && done.action !== 'save-event' ? true : null;
  const vm = { state: 'ok', view: 'crm-events', head: { title: 'Events', tabs: [], actions: [] }, extra };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) {
    // Post, then redirect: the message rides on the address (saved=<action>) because a redirect drops the flash.
    const saved = { saved: done.action };
    if (fresh) { /* rendered here, not redirected: the one-time link is on this page */ }
    else if (done.action === 'save-event' && done.result?.id) vm.redirect = link(ctx, '/crm/events', { event: String(done.result.id), ...saved });
    else if (back) vm.redirect = link(ctx, '/crm/events', { ...(done.result?.id ? { event: String(done.result.id) } : {}), ...saved });
  }
  return vm;
}, { cost: 'local' });
