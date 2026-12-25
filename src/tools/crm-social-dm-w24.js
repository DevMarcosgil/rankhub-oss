// GHL parity W2.4 (migration 357): Messenger and Instagram direct messages and quick replies, on /crm/social-dm.
// Reading is open to anyone who may see the contact (a login limited to its own contacts sees only those threads). Replying is open
// the same way; quick-reply sets are owner/admin. A reply is held with a plain reason unless CRM_SOCIAL_DM=1 and CRM_SEND_ENABLED=1,
// a Facebook Page is connected, and the person wrote within 24 hours.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as D from '../social/dm-w24.js';
import { CHANNEL_LABEL, LIMITS } from '../social/dm-rules-w24.js';
import { connectionFor } from '../connections.js';

const link = (ctx, extra = {}) => `/crm/social-dm?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const DONE = { reply: 'Reply handled.', 'save-quick-reply': 'Quick-reply set saved.', 'delete-quick-reply': 'Quick-reply set removed.' };

registerTool('crm/social-dm', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const s = scopeOf(ctx); const q0 = req.query;
  let done = {};
  if (req.method === 'POST') {
    const action = String(q0.action || '');
    const actions = { reply: (b, sc) => D.reply(sc, b), 'save-quick-reply': (b, sc) => D.saveQuickReply(sc, b), 'delete-quick-reply': (b, sc) => D.deleteQuickReply(sc, b) };
    if (!actions[action]) done = { statusCode: 400, error: 'Unknown action' };
    else if (action !== 'reply' && !can(req.auth, 'admin')) done = { action, statusCode: 403, error: 'Only an owner or admin can change this.' };
    else { try { done = { action, result: await actions[action](q0, s) }; } catch (e) { if (e.crm) done = { action, statusCode: e.statusCode, error: e.message }; else throw e; } }
  }
  const [threads, sets] = await Promise.all([D.listThreads(s), D.listQuickReplies(s)]);
  const open = /^\d+$/.test(String(q0.conversation || q0.conversation_id || '')) ? await D.thread(s, q0.conversation || q0.conversation_id).catch((e) => { if (e.crm) return null; throw e; }) : null;
  const vm = {
    state: 'ok', view: 'crm-social-dm',
    head: { title: 'Social messages', tabs: [], actions: [{ label: 'Comments inbox', href: `/social/planner?project=${ctx.project.id}&tab=comments` }] },
    kpis: [{ label: 'Messenger and Instagram', value: D.dmOn() ? 'on' : 'off' }, { label: 'Conversations', value: threads.length }, { label: 'Quick-reply sets', value: sets.length }],
    source: { name: 'RankHub CRM (own records); Meta Messenger and Instagram when connected', cost: 0 },
    extra: { on: D.dmOn(), threads, open, sets, labels: CHANNEL_LABEL, limits: LIMITS, canManage: can(req.auth, 'admin'), gate: D.gate({ token: !!connectionFor('meta')?.token }) },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result;
    const held = done.result?.status === 'blocked' || done.result?.status === 'failed';
    vm.flash = held ? `Not sent: ${done.result.reason}` : DONE[done.action];
    if (!held) vm.redirect = link(ctx, done.action === 'reply' ? { conversation: String(q0.conversation_id || ''), saved: 'reply' } : { saved: done.action });
  }
  return vm;
}, { cost: 'local' });
