// Field chat page (/field/chat, tool key field/chat, 2026-10-05). Logic in src/field/chat.js. Reads on GET (no model
// call, no spend); POST actions: ask (one metered model turn, the explicit Run: the form sends run=1, so the route needs the 'run'
// permission; the action is not called 'send', which security.js classifies as publish), confirm and cancel (a read-back
// card), clear (the user's own history). JSON / REST / MCP get the same view model.
import { registerTool } from './registry.js';
import * as chat from '../field/chat.js';
import * as team from '../field/team.js';
import { aiReadiness } from '../field/photo-ai.js';
import { config } from '../config.js';
import { showPrices } from '../simple/prices.js';

const DONE = { ask: 'Sent.', confirm: 'Saved. It is on the job now.', cancel: 'Canceled. Nothing was saved.', clear: 'Your chat history was cleared.' };
const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });

registerTool('field/chat', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Chat entries belong to a job in a project.' };
  const s = scopeOf(ctx);
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) return team.denied('jobs.view', 'Field chat');
  // r9 (#104, #83): AI dollars (the per-message ceiling, a budget refusal's cap) only with money.view and under the
  // Simple-mode price rule; the field toolkit is exempt from scrubPrices, so the gate is here, at the source.
  const seeAi = !!perms.money_view && showPrices(ctx.req.auth);
  await chat.purgeOld(s);
  const qy = ctx.req.query || {};
  let done = {};
  if (ctx.req.method === 'POST') {
    const action = String(qy.action || '');
    const run = {
      ask: () => chat.sendMessage(s, { text: qy.text }),
      confirm: () => chat.confirmProposal(s, { proposal_id: qy.proposal_id }),
      cancel: () => chat.cancelProposal(s, { proposal_id: qy.proposal_id }),
      clear: () => chat.clearHistory(s),
    }[action];
    if (!run) done = { error: 'Unknown action', statusCode: 400 };
    // No paid call without the explicit Run: an ask that does not carry run=1 (a REST/MCP caller that left it out)
    // never reaches the model.
    else if (action === 'ask' && String(qy.run || '') !== '1') done = { action, error: 'Send runs the AI model and needs the explicit Run (run=1). Nothing was sent.', statusCode: 400 };
    else {
      try { done = { action, result: await run() }; } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
      if (done.result?.state === 'needs') done = { action, error: `Field chat needs setup: ${done.result.needs?.what || done.result.message}. Nothing was saved.`, statusCode: 409, needs: done.result };
      else if (done.result?.state === 'budget') done = { action, error: seeAi ? done.result.message : team.maskMoneyText(done.result.message), statusCode: 429 };
    }
  }
  const vm = {
    state: 'ok', view: 'field-chat', kpis: [],
    source: { name: 'RankHub jobs (own records) + the AI model on Send', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: {
      perms, messages: await chat.history(s, { perms }), kinds: chat.KINDS.map(k => ({ key: k, label: chat.KIND_LABELS[k] })),
      can_log: chat.capabilities(perms), time_note: chat.TIME_NOTE,
      ai_needs: aiReadiness(config.anthropicModel), max_cost_usd: seeAi ? chat.maxCostPerMessage() : null, retention_days: chat.retentionDays(), max_text: chat.MAX_TEXT,
      draft: done.statusCode && done.action === 'ask' ? String(qy.text || '').slice(0, chat.MAX_TEXT) : '',
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = DONE[done.action];
    vm.redirect = `/field/chat?${new URLSearchParams({ project: String(ctx.project.id), saved: done.action })}#chat-end`;
  }
  return vm;
}, { cost: 'claude' });
