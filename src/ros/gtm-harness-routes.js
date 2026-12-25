import { config } from '../config.js';
import { q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import * as store from '../gtm/store.js';
import * as runnerStore from '../gtm/runner-store.js';
import { runWaterfall, listContacts } from '../gtm/waterfall.js';
import { runProbeForRunner } from '../gtm/probe-runner.js';
import { runMeasurementForRunner } from '../gtm/measure-runner.js';
import { productionAdapters } from '../gtm/waterfall-adapters.js';
import { canExecute, modeAllowedFor } from '../gtm/runners.js';
import { coverageMath, PLAYBOOKS, STACK_RULE, SENDING_RATES, DEFAULT_SENDING_PROVIDER, sendingRateFor } from '../gtm/engine.js';
import * as stageStore from '../gtm/stage-store.js';

// GTM Executors Phase 4 (GTM_RUNNERS): the dependency list arrives as
// a comma-separated field of item ids ("" clears the set).
const parseDeps = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

// GTM Executors Phase 3 (GTM_RUNNERS): the same helpers the Classic
// tool uses — the drafter's pending Tier-2 drafts for the campaign
// detail (contact name resolved), every runner per item keyed by
// runner key, and the watcher columns (migration 924) merged into the
// store's signal shape. The draft-runner module is a sibling lane's
// contract, imported lazily so flag-off loads never touch it.
async function loadDrafts(sc, campaignId) {
  try {
    const { listCampaignDrafts } = await import('../gtm/draft-runner.js');
    const drafts = await listCampaignDrafts(sc, campaignId);
    const contactIds = [...new Set((drafts || []).map((d) => (d.payload || {}).contact_id ?? (d.payload || {}).contactId).filter((v) => v != null).map(Number))];
    if (contactIds.length) {
      const marks = contactIds.map(() => '?').join(',');
      const rows = await q(`SELECT id, name FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND id IN (${marks})`, [sc.workspaceId, sc.projectId, ...contactIds]);
      const names = new Map(rows.map((r) => [Number(r.id), r.name]));
      for (const d of drafts) {
        const cid = Number((d.payload || {}).contact_id ?? (d.payload || {}).contactId);
        if (names.get(cid)) d.contactName = names.get(cid);
      }
    }
    return drafts;
  } catch { return []; }
}

// (Phase 3's local runnersByKey helper was dropped at the Phase 2+3
// merge: runnerStore.runnersByItemKey returns the same itemId ->
// runnerKey map, with each runner's history attached — a superset.)

async function enrichSignals(sc, detail, campaignId) {
  try {
    const rows = await q('SELECT id, score, source, contact_id FROM gtm_signals WHERE campaign_id = ? AND workspace_id = ? AND project_id = ?', [campaignId, sc.workspaceId, sc.projectId]);
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    const contactIds = [...new Set(rows.map((r) => r.contact_id).filter((v) => v != null).map(Number))];
    let names = new Map();
    if (contactIds.length) {
      const marks = contactIds.map(() => '?').join(',');
      const cs = await q(`SELECT id, name FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND id IN (${marks})`, [sc.workspaceId, sc.projectId, ...contactIds]);
      names = new Map(cs.map((r) => [Number(r.id), r.name]));
    }
    for (const s of detail.signals) {
      const r = byId.get(s.id);
      if (!r) continue;
      if (r.score != null) s.score = Number(r.score);
      if (r.source) s.source = r.source;
      if (r.contact_id != null) { s.contactId = Number(r.contact_id); if (names.get(s.contactId)) s.contactName = names.get(s.contactId); }
    }
  } catch { /* migration 924 columns absent — manual rows render as before */ }
}

export const GTM_ROOT = '/ros/grow/gtm-harness';

// GTM Harness (GTM_HARNESS, default off): routes exist only while the
// flag is on — the experiment-tracker pattern. Mounted beside the
// campaign journal in territory-routes.js, behind the same owner
// preHandler, over the SAME store the Classic tool uses
// (src/gtm/store.js) — no duplicate logic. The gate is enforced in the
// store; this layer only carries its verdicts (a locked layer's
// completion answers 409 with the gate's reason).
export function mountGtmHarness(app, preHandler) {
  if (!config.gtmHarness) return;
  async function handle(req, reply) {
    const s = req.packScope, projectId = s.projectId;
    reply.header('Referrer-Policy', 'no-referrer');
    if (!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo'))
      return reply.code(403).send({ error: 'owner_required' });
    const json = req.query.format === 'json';
    const post = req.method === 'POST';
    const scope = { workspaceId: s.workspaceId, projectId: s.projectId, userId: s.userId };
    let error = '';
    try {
      if (post) {
        const b = req.body || {};
        const act = String(b.action || '');
        let out = null;
        if (act === 'toggle') out = await store.toggleItem(scope, b.item, b.done === '1' || b.done === 'true' || b.done === true);
        else if (act === 'override') out = await store.overrideGate(scope, b.layer, b.reason);
        else if (act === 'seed-launch') out = await store.seedLaunchCampaign(scope);
        else if (act === 'create-campaign') out = await store.createCampaign(scope, { name: b.name, productName: b.product_name || null, pipelineId: b.pipeline_id || null, factoryIdeaId: b.factory_idea_id || null, factorySpecId: b.factory_spec_id || null });
        else if (act === 'save-icp') out = await store.saveIcp(scope, b.campaign, { who: b.who, pain: b.pain, outcome: b.outcome, timeframe: b.timeframe, excluded: b.excluded });
        else if (act === 'save-signal') out = await store.saveSignal(scope, b.campaign, { id: b.signal || null, name: b.name, heat: b.heat, firstMove: b.first_move });
        else if (act === 'delete-signal') out = await store.deleteSignal(scope, b.signal);
        else if (act === 'link-pipeline') out = await store.linkPipeline(scope, b.campaign, b.pipeline_id);
        else if (act === 'set-status') out = await store.setCampaignStatus(scope, b.campaign, String(b.status || ''));
        else if (act === 'create-job') out = await store.createJobForItem(scope, b.item);
        else if (config.gtmRunners && act === 'attach-runner') {
          const attachCheck = modeAllowedFor(b.runner_key || 'enrichment-waterfall', b.mode || 'manual');
          if (!attachCheck.ok) return reply.code(409).send({ error: attachCheck.reason });
          let cfg = {};
          if (b.config) { try { cfg = typeof b.config === 'string' ? JSON.parse(b.config) : b.config; } catch { return reply.code(400).send({ error: 'Runner config is not valid JSON.' }); } }
          out = await runnerStore.attachRunner(scope, { itemId: b.item, runnerKey: b.runner_key || 'enrichment-waterfall', mode: b.mode || 'manual', config: cfg });
        }
        else if (config.gtmRunners && act === 'set-runner-mode') {
          const existing = await runnerStore.runnerById(scope, b.runner);
          const modeCheck = modeAllowedFor(existing.runnerKey, String(b.mode || ''));
          if (!modeCheck.ok) return reply.code(409).send({ error: modeCheck.reason });
          out = await runnerStore.setRunnerMode(scope, b.runner, String(b.mode || ''));
        }
        else if (config.gtmRunners && act === 'run-waterfall') {
          const runners = await runnerStore.runnersForCampaign(scope, Number(b.campaign));
          const r = runners.find((x) => x.itemId === Number(b.item) && x.runnerKey === 'enrichment-waterfall');
          if (!r) return reply.code(404).send({ error: 'No enrichment runner is attached to that step.' });
          const gate = canExecute(r.mode, { confirm: b.confirm === '1' || b.confirm === 'true' || b.confirm === true });
          if (!gate.ok) return reply.code(409).send({ error: gate.reason });
          const contacts = await listContacts(scope, r.config.tag || 'lead-builder');
          out = await runWaterfall(scope, {
            runnerId: r.id, mode: r.mode, contacts,
            capCents: Number(b.cap_cents) || Number(r.config.capCents) || 25,
            dryRun: b.dry_run === '1' || b.dry_run === 'true',
            adapters: productionAdapters({ workspaceId: scope.workspaceId }),
          });
        }
        else if (config.gtmRunners && act === 'run-probe') {
          const runners = await runnerStore.runnersForCampaign(scope, Number(b.campaign));
          const r = runners.find((x) => x.itemId === Number(b.item) && x.runnerKey === 'foundation-probes');
          if (!r) return reply.code(404).send({ error: 'No probe runner is attached to that step.' });
          out = await runProbeForRunner(scope, { runnerId: r.id, confirm: b.confirm === '1' || b.confirm === 'true' || b.confirm === true });
        }
        else if (config.gtmRunners && act === 'run-measurement') {
          const runners = await runnerStore.runnersForCampaign(scope, Number(b.campaign));
          const r = runners.find((x) => x.itemId === Number(b.item) && x.runnerKey === 'measurement-verdicts');
          if (!r) return reply.code(404).send({ error: 'No measurement runner is attached to that step.' });
          out = await runMeasurementForRunner(scope, { runnerId: r.id, confirm: b.confirm === '1' || b.confirm === 'true' || b.confirm === true });
        }
        else if (config.gtmRunners && act === 'run-drafter') {
          const runners = await runnerStore.runnersForCampaign(scope, Number(b.campaign ?? b.campaign_id));
          const r = runners.find((x) => x.itemId === Number(b.item ?? b.item_id) && x.runnerKey === 'activation-drafter');
          if (!r) return reply.code(404).send({ error: 'No activation drafter is attached to that step.' });
          const modeCheck = modeAllowedFor('activation-drafter', r.mode);
          if (!modeCheck.ok) return reply.code(409).send({ error: modeCheck.reason });
          const confirm = b.confirm === '1' || b.confirm === 'true' || b.confirm === true;
          const gate = canExecute(r.mode, { confirm });
          if (!gate.ok) return reply.code(409).send({ error: gate.reason });
          const { runDrafter } = await import('../gtm/draft-runner.js');
          out = await runDrafter(scope, { campaignId: Number(b.campaign ?? b.campaign_id), itemId: Number(b.item ?? b.item_id), confirm, actorId: scope.userId ?? null });
        }
        else if (config.gtmRunners && act === 'run-watcher') {
          let events;
          try { events = JSON.parse(String(b.events_json || '')); } catch { return reply.code(400).send({ error: 'events_json must be a JSON array of recorded signal events.' }); }
          if (!Array.isArray(events)) return reply.code(400).send({ error: 'events_json must be a JSON array of recorded signal events.' });
          const runners = await runnerStore.runnersForCampaign(scope, Number(b.campaign ?? b.campaign_id));
          const r = runners.find((x) => x.itemId === Number(b.item ?? b.item_id) && x.runnerKey === 'signal-watcher');
          if (!r) return reply.code(404).send({ error: 'No signal watcher is attached to that step.' });
          const confirm = b.confirm === '1' || b.confirm === 'true' || b.confirm === true;
          const gate = canExecute(r.mode, { confirm });
          if (!gate.ok) return reply.code(409).send({ error: gate.reason });
          const { runWatcher } = await import('../gtm/watcher.js');
          out = await runWatcher(scope, { campaignId: Number(b.campaign ?? b.campaign_id), itemId: Number(b.item ?? b.item_id), events, confirm, actorId: scope.userId ?? null });
        }
        else if (config.gtmRunners && act === 'set-item-deps') {
          // GTM Executors Phase 4: the explicit dependency graph — a
          // step waits only on the steps named here. Cycle / cross-
          // campaign / foreign writes fail in the store (400/404).
          out = await stageStore.setDependencies(scope, b.item ?? b.item_id, parseDeps(b.depends_on));
        }
        else if (config.gtmRunners && act === 'work-next') {
          // GTM Executors Phase 4: one scheduler pass. Parked and
          // blocked steps are passed over — the pipeline keeps moving.
          out = await stageStore.workNext(scope, { actorId: scope.userId ?? null });
        }
        else return reply.code(400).send({ error: 'unknown_action' });
        if (json) return out;
        const back = GTM_ROOT + '?project=' + projectId + (b.campaign ? '&campaign=' + b.campaign : '') + '&saved=1';
        return reply.redirect(back, 303);
      }
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      if (json) return reply.send({ error: e.message });
      error = e.message;
    }
    const book = await store.campaignBook(scope);
    const wanted = req.query.campaign ? Number(req.query.campaign) : null;
    const current = book.campaigns.find((c) => c.id === wanted) || book.campaigns.find((c) => c.status === 'active') || book.campaigns[0] || null;
    const detail = current ? await store.campaignDetail(scope, current.id) : null;
    if (detail && config.gtmRunners) detail.runners = await runnerStore.runnersByItem(scope, current.id);
    if (detail && config.gtmRunners) detail.runnersByKey = await runnerStore.runnersByItemKey(scope, current.id);
    if (detail && config.gtmRunners) {
      // GTM Executors Phase 4: derived stages for this campaign + the
      // scope-wide owner queue (parked steps with age).
      detail.stageBoard = await stageStore.stageBoard(scope, { campaignId: current.id });
      detail.ownerQueue = await stageStore.ownerQueue(scope);
    }
    if (detail && config.gtmRunners) detail.drafts = await loadDrafts(scope, current.id);
    if (detail && config.gtmRunners) await enrichSignals(scope, detail, current.id);
    const calcInput = {
      tam: req.query.tam ?? 3500, contactsPerAccount: req.query.contacts ?? 3,
      inboxes: req.query.inboxes ?? 30,
      provider: sendingRateFor(req.query.provider) ? req.query.provider : DEFAULT_SENDING_PROVIDER,
      sendsPerInboxPerDay: req.query.sends ?? '',
      touchesPerContact: req.query.touches ?? 1,
    };
    const calc = coverageMath(calcInput);
    if (json) return { campaigns: book.campaigns, current: detail, calc };
    return reply.view('ros/page-gtm-harness.ejs', {
      ...await ownerGrowShell(req, projectId), projectId, book, current: detail, calc, calcInput,
      rateTable: SENDING_RATES,
      playbooks: PLAYBOOKS, stackRule: STACK_RULE, error, saved: req.query.saved === '1',
      canJournal: !!req.canOpenRelated?.('/ros/grow/campaigns'),
      canBoard: !!req.canOpenRelated?.('/ros/grow/board'),
    });
  }
  app.get(GTM_ROOT, { preHandler }, handle);
  app.post(GTM_ROOT, { preHandler }, handle);
}
