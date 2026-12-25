// Photo AI and Webhooks tool pages (r6 photoai lane, 2026-10-05). Same request shape as src/tools/field-share.js:
// reads on GET, writes are POSTs with an `action` field; ?format=json / REST / MCP get the same view model.
//   field/photo-ai   a job's photos -> Summarize, Daily log, Progress recap, Walkthrough note, Translate. Each one is
//                    an explicit Run button with its estimated cost beside it (dollars only for money.view; everyone
//                    else sees the token budget). Results are saved: reports (src/field/photo-reports.js) and
//                    translations (field_ai_translations, migration 116). Logic: src/field/photo-ai-runs.js.
//   field/webhooks   owner-only: field webhooks (090 field_webhooks + 116 deliveries), signed with HMAC-SHA256 in
//                    X-RankHub-Signature, delivered by the job queue with retries. Logic: src/field/webhooks.js.
// Nothing on either page calls a paid API on render: only a POST (Run) does, and the metered client checks it.
import { registerTool } from './registry.js';
import * as field from '../field/store.js';
import * as photos from '../field/photos.js';
import * as reports from '../field/photo-reports.js';
import * as ai from '../field/photo-ai.js';
import * as runs from '../field/photo-ai-runs.js';
import * as automations from '../field/photo-automations.js'; // 523: Assistant Automations section
import * as hooks from '../field/webhooks.js';
import * as team from '../field/team.js';
import { showPrices } from '../simple/prices.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Photos belong to a project (one per brand or business).' };
const source = (name, cost = 0) => ({ name, fetchedAt: new Date().toISOString(), cost });
const AI_KINDS = new Set(['daily_log', 'progress_recap', 'walkthrough']);
const isSummary = r => r.kind === 'photo_report' && /^Photo summary \(AI\)/.test(r.title || '');

const AI_DONE = { summarize: 'Photo summary saved as a draft report.', 'daily-log': 'Daily log saved as a draft report.', 'progress-recap': 'Progress recap saved as a draft report.', walkthrough: 'Walkthrough note saved as a draft report.', translate: 'Translation saved.' };

async function perform(ctx, actions, see = false) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: runs.aiErrorText(e.message, see), statusCode: e.statusCode }; throw e; } // r9: no $ in a budget refusal for a viewer without AI cost
}
// r7 (#104 blocker): AI dollar figures are gated at the source, not left to a generic scrub, because the field toolkit
// is exempt from scrubPrices in src/app.js and ?format=json / REST / MCP return the view model as is.
// A viewer sees AI cost only with money.view (#83: a custom role with 'admin' but no money.* sees none) AND under
// the Simple-mode price rule (src/simple/prices.js showPrices: the owner, Advanced mode, or an API key / MCP caller).
export const seesAiCost = (ctx, perms) => !!perms?.money_view && showPrices(ctx?.req?.auth);
const COST_KEYS = new Set(['usd', 'cost_usd', 'estimate_usd']);
// A copy with every AI dollar field set to null (shape kept, so pages and clients see "no figure", not a missing
// key). Token counts stay: they are usage, not money. see=true returns the value untouched.
export function scrubAiCost(v, see) {
  if (see || v == null || typeof v !== 'object' || v instanceof Date) return v;
  if (Array.isArray(v)) return v.map(x => scrubAiCost(x, false));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, COST_KEYS.has(k) ? null : scrubAiCost(x, false)]));
}
// Dollars only for a viewer who may see AI cost (seesAiCost); others get the token budget.
export function costLine(est, moneyView) {
  if (!est) return '';
  const tokens = `up to ${est.input_tokens.toLocaleString('en-US')} input + ${est.output_tokens.toLocaleString('en-US')} output tokens`;
  if (moneyView && est.usd != null) return `Estimated cost: up to ${ai.fmtUsd(est.usd)} (${est.photos} photo${est.photos === 1 ? '' : 's'}, ${tokens}). Billed on the actual usage.`;
  return `Uses AI credit: ${est.photos} photo${est.photos === 1 ? '' : 's'}, ${tokens}.`;
}
export function doneFlash(action, result, moneyView) {
  if (result?.state === 'needs') return `AI needs setup first: ${result.needs?.what || result.message}.`;
  const cost = moneyView && result?.cost_usd != null ? ` Cost ${ai.fmtUsd(result.cost_usd)}.` : '';
  return `${AI_DONE[action] || 'Done.'}${cost}`;
}

registerTool('field/photo-ai', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) return team.denied('jobs.view', 'Photo AI');
  const see = seesAiCost(ctx, perms);
  const done = await perform(ctx, {
    summarize: (b, sc) => runs.runSummary(sc, { job_id: b.job_id, photo_ids: b.photo_ids }),
    'daily-log': (b, sc) => runs.runDailyLog(sc, { job_id: b.job_id, for_date: b.for_date }),
    'progress-recap': (b, sc) => runs.runProgressRecap(sc, { job_id: b.job_id, from: b.from, to: b.to }),
    walkthrough: (b, sc) => runs.runWalkthrough(sc, { job_id: b.job_id, transcript: b.transcript, photo_ids: b.photo_ids }),
    translate: (b, sc) => runs.runTranslate(sc, { source: b.source, source_id: b.source_id, text: b.text, to: b.to }),
    // 523: Assistant Automations — internal actions only, nothing is sent anywhere.
    'add-automation': (b, sc) => automations.createRule(sc, b),
    'toggle-automation': async (b, sc) => { const cur = (await automations.listRules(sc)).find(r => r.id === Number(b.id)); if (!cur) throw Object.assign(new Error('Automation rule not found'), { crm: true, statusCode: 404 }); return automations.updateRule(sc, { id: b.id, enabled: cur.enabled ? 0 : 1 }); },
    'remove-automation': (b, sc) => automations.deleteRule(sc, { id: b.id }),
  }, see);
  const qy = ctx.req.query;
  const jobs = (await field.listJobs(s, {})).map(j => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '', status: j.status }));
  const jobId = Number(qy.job_id || qy.job || 0) || null;
  const job = jobId ? jobs.find(j => j.id === jobId) || null : null;
  // r11 photos (BUG-050): no job but picked photo_ids (from a selection) = those photos, so Summarize and its cost
  // estimate count them. Each one is read through photos.readPhoto (same project, assigned-only access); a photo the
  // login may not see, a video or a trashed photo is left out.
  const picked = job ? [] : [...new Set([].concat(qy.photo_ids ?? qy.photos ?? []).flatMap(v => String(v).split(',')).map(v => v.trim()).filter(v => /^\d+$/.test(v)))].slice(0, ai.MAX_PHOTOS);
  const pickedPhotos = [];
  for (const id of picked) {
    try { const ph = await photos.readPhoto(s, id); if (ph.kind === 'photo' && !ph.deleted_at) pickedPhotos.push(ph); } catch (e) { if (!e.crm) throw e; }
  }
  const list = job ? (await photos.listPhotos(s, { job_id: job.id, kind: 'photo', limit: ai.MAX_PHOTOS })).items : pickedPhotos;
  const jobReports = job ? (await reports.listReports(s, { job_id: job.id })).filter(r => AI_KINDS.has(r.kind) || isSummary(r)).slice(0, 20) : [];
  const translations = await runs.listTranslations(s, { limit: 10 });
  const needs = ai.aiReadiness();
  const today = field.businessDay().date;
  const n = list.length;
  const est = {
    summary: ai.estimateCost('summary', { photos: n }),
    daily_log: ai.estimateCost('daily_log', { photos: n }),
    progress_recap: ai.estimateCost('progress_recap', { photos: n }),
    walkthrough: ai.estimateCost('walkthrough', { photos: 0, textChars: 4000 }),
    translate: ai.estimateCost('translate', { textChars: 5000 }),
  };
  const lines = Object.fromEntries(Object.entries(est).map(([k, v]) => [k, costLine(v, see)]));
  const vm = {
    state: 'ok', view: 'field-photo-ai',
    kpis: [{ label: job || !n ? 'Photos on this job' : 'Photos picked', value: n }, { label: 'AI reports on this job', value: jobReports.length }, { label: 'Translations', value: translations.length }],
    source: source('RankHub photos (own records) + Claude on Run only'),
    extra: {
      jobs, job, photos: list, reports: jobReports, translations, perms, today, ai_ready: !needs, ai_needs: needs, estimates: scrubAiCost(est, see), cost_lines: lines, ai_cost_visible: see,
      ai_usage: await runs.aiUsage(s).catch(() => null),
      automations: { rules: await automations.listRules(s).catch(() => []), executions: await automations.listExecutions(s, { limit: 20 }).catch(() => []), triggers: automations.AUTOMATION_TRIGGERS, actions: automations.AUTOMATION_ACTIONS, stages: automations.AUTOMATION_STAGES },
      langs: runs.TRANSLATE_LANGS, max_photos: ai.MAX_PHOTOS, result: scrubAiCost(done.result || null, see), action: done.action || null,
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) vm.flash = doneFlash(done.action, done.result, see);
  return vm;
}, { cost: 'local' });

// ---------------------------------------------------------------- Webhooks (owner only)
const HOOK_DONE = { 'add-webhook': 'Webhook added. Copy its secret into your receiver.', pause: 'Webhook paused.', resume: 'Webhook resumed.', rotate: 'New secret made. Update your receiver.', 'set-events': 'Events saved.', remove: 'Webhook removed.', test: 'Test delivery queued. It shows in the log within a minute.' };
registerTool('field/webhooks', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (ctx.user.role !== 'owner') return { state: 'empty', statusCode: 403, denied: 'owner', message: 'Webhooks are managed by the workspace owner only.' };
  const done = await perform(ctx, {
    'add-webhook': (b, sc) => hooks.createWebhook(sc, { name: b.name, url: b.url, events: b.events }),
    pause: (b, sc) => hooks.setWebhook(sc, { id: b.id, active: '0' }),
    resume: (b, sc) => hooks.setWebhook(sc, { id: b.id, active: '1' }),
    rotate: (b, sc) => hooks.setWebhook(sc, { id: b.id, rotate: 1 }),
    'set-events': (b, sc) => hooks.setWebhook(sc, { id: b.id, events: b.events ?? [] }),
    remove: (b, sc) => hooks.removeWebhook(sc, { id: b.id }),
    test: (b, sc) => hooks.sendTest(sc, { id: b.id }),
  });
  const [list, log] = await Promise.all([hooks.listWebhooks(s), hooks.recentDeliveries(s, 50)]);
  const vm = {
    state: 'ok', view: 'field-webhooks',
    kpis: [{ label: 'Webhooks', value: list.length }, { label: 'Active', value: list.filter(h => h.active).length }, { label: 'Failed deliveries (last 50)', value: log.filter(d => d.status === 'failed').length }],
    source: source('RankHub field webhooks (own records)'),
    extra: { webhooks: list, deliveries: log, events: hooks.FIELD_EVENTS, labels: hooks.EVENT_LABELS, max_attempts: hooks.MAX_ATTEMPTS },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = HOOK_DONE[done.action] || 'Saved.'; if (done.action !== 'add-webhook' && done.action !== 'rotate') vm.redirect = `/field/webhooks?project=${ctx.project.id}&saved=${encodeURIComponent(done.action)}`; }
  return vm;
}, { cost: 'local' });

// ---- r13-photos (round 13, track 6) ----
// AI checklists and AI to-dos (CC #83/#84) and job-thread translation (CC #82) on the Photo AI page:
//   propose            Run: the model reads the job's photo thumbnails and notes and PROPOSES items (saved as a proposal,
//                      field_ai_proposals). Shown as read-back cards. jobs.edit.
//   confirm-proposal   writes only the ticked (and optionally edited) items, through the existing field/job handlers
//                      (runTool: 'add-checklist' / 'add-task'), so their rules apply. jobs.edit; a crew cannot write.
//   dismiss-proposal   marks the proposal dismissed; nothing is written.
//   translate-thread   Run: one photo comment or note of this job into Spanish/English, cached per item. jobs.view.
{
  const { getTool } = await import('./registry.js');
  const jobThread = await import('../field/job-thread.js');
  const prev = getTool('field/photo-ai')?.handler;
  const R13_DONE = { propose: 'Suggestions ready. Nothing is saved to the job until you confirm.', 'confirm-proposal': 'Saved to the job.', 'dismiss-proposal': 'Suggestions dismissed. Nothing was saved.', 'translate-thread': 'Translated.' };
  registerTool('field/photo-ai', async (ctx) => {
    const qy = ctx.req.query || {}; const action = String(qy.action || '');
    const s = scopeOf(ctx);
    let done = null;
    if (ctx.project && ctx.req.method === 'POST' && Object.hasOwn(R13_DONE, action)) {
      const perms0 = await team.permFlags(s);
      if (!perms0.jobs_view) return team.denied('jobs.view', 'Photo AI');
      try {
        const run = {
          propose: () => runs.runProposal(s, { job_id: qy.job_id, kind: qy.kind, photo_ids: qy.photo_ids }),
          'confirm-proposal': () => runs.confirmProposal(s, { id: qy.proposal_id, picks: qy.pick ?? [], texts: qy.text, checklist_name: qy.checklist_name, save_template: qy.save_template, template_name: qy.template_name, auth: ctx.req.auth || { user: ctx.user, workspace: ctx.workspace } }),
          'dismiss-proposal': () => runs.dismissProposal(s, { id: qy.proposal_id }),
          'translate-thread': () => jobThread.translateThreadItem(s, { item: qy.item, to: qy.to }),
        }[action];
        done = { action, result: await run() };
      } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
    const vm = await prev(done ? { ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: { project: String(ctx.project.id), ...(qy.job_id ? { job_id: String(qy.job_id) } : {}) } } }) } : ctx);
    if (!ctx.project || vm?.state !== 'ok') return vm;
    const perms = vm.extra.perms || {}; const see = seesAiCost(ctx, perms);
    const job = vm.extra.job;
    if (job) {
      vm.extra.proposals = await runs.listProposals(s, job.id);
      vm.extra.thread_items = await jobThread.translatableThread(s, job.id, { moneyView: !!perms.money_view });
      vm.extra.cost_lines.proposals = costLine(ai.estimateCost('proposals', { photos: Math.min(vm.extra.photos.length, runs.PROPOSAL_PHOTOS), textChars: 4000 }), see);
      vm.extra.cost_lines.translate_item = costLine(ai.estimateCost('translate', { textChars: 600 }), see);
    }
    if (done) {
      if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = runs.aiErrorText(done.error, see); vm.error = vm.flash; }
      else {
        const r = done.result; vm.result = scrubAiCost(r, see); vm.extra.r13_action = done.action;
        if (r?.state === 'needs') vm.flash = `AI needs setup first: ${r.needs?.what || r.message}.`;
        else if (done.action === 'confirm-proposal') vm.flash = `${r.made.length} saved to the job${r.failed.length ? `; ${r.failed.length} could not be saved: ${r.failed.map(f => f.error).join('; ').slice(0, 300)}` : ''}.`;
        else if (done.action === 'translate-thread' && r.cached) vm.flash = 'Translation (saved earlier; no new cost).';
        else vm.flash = `${R13_DONE[done.action]}${see && r?.cost_usd != null ? ` Cost ${ai.fmtUsd(r.cost_usd)}.` : ''}`;
        if (job && done.action !== 'translate-thread') vm.extra.proposals = await runs.listProposals(s, job.id);
        if (job && done.action === 'translate-thread') vm.extra.thread_items = await jobThread.translatableThread(s, job.id, { moneyView: !!perms.money_view });
      }
    }
    return vm;
  }, { cost: 'local' });
}
// ---- end r13-photos ----
