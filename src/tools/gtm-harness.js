// App Factory — Launch (GTM) (GTM_HARNESS=1; catalog entry in
// src/ia.js under the same flag; migration 921). Factory × GTM merge
// (Dec 24, 2026): this tool's canonical home is apps/gtm-harness, the
// Launch stage of the Idea to Launch app; grow/gtm-harness remains a
// SLUG_ALIASES key that resolves here (registry, REST, MCP, pages).
// The Classic twin of /ros/grow/gtm-harness over the SAME store
// (src/gtm/store.js) — no duplicate logic. A campaign is Dobson's five
// layers as stages with hard gates; the tools tab carries the working
// 90-Day Coverage Calculator, the ICP Builder and the Signal × Role
// Matrix.
//
// Actions (writes ride the runner's run=true contract, like every tool):
//   create-campaign  params: name, product_name, pipeline_id,
//                    factory_idea_id, factory_spec_id (the campaign as
//                    a factory idea's launch stage — migration 930)
//   seed-launch      pre-load "Finish RankHub — HarnessBiz Launch"
//   toggle-item      params: item_id, done (1/0) — the gate is enforced
//                    in the store: a locked layer refuses with 409
//   override-gate    params: layer_id, reason — logged, owner discipline
//   save-icp         params: campaign_id, who, pain, outcome, timeframe,
//                    excluded — regenerates the offer line
//   save-signal / delete-signal / link-pipeline / set-status /
//   create-job       params: campaign_id / item_id as named
import { registerTool } from './registry.js';
import { q } from '../db.js';
import { config } from '../config.js';
import * as store from '../gtm/store.js';
import * as runnerStore from '../gtm/runner-store.js';
import { runWaterfall, listContacts } from '../gtm/waterfall.js';
import { runProbeForRunner } from '../gtm/probe-runner.js';
import { runMeasurementForRunner } from '../gtm/measure-runner.js';
import { productionAdapters } from '../gtm/waterfall-adapters.js';
import { canExecute, modeAllowedFor } from '../gtm/runners.js';
import { coverageMath, PLAYBOOKS, STACK_RULE, SENDING_RATES, DEFAULT_SENDING_PROVIDER, sendingRateFor } from '../gtm/engine.js';
import * as stageStore from '../gtm/stage-store.js';
import { queueLine } from '../gtm/stage-engine.js';

// GTM Executors Phase 4 (GTM_RUNNERS): the dependency list arrives as
// a comma-separated field of item ids ("" clears the set).
const parseDeps = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

// GTM Executors Phase 3 (GTM_RUNNERS): the drafter's pending Tier-2
// drafts for the campaign detail, with the contact's name resolved for
// display. The draft-runner module is a sibling lane's contract
// (runDrafter / listCampaignDrafts in src/gtm/draft-runner.js); it is
// imported lazily so flag-off loads never touch it.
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

// Watcher-written signals carry score/source/contact (migration 924);
// the store's signal shape predates those columns, so merge them in
// here (flag-on only). Manual matrix rows have NULLs and stay untouched.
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

const TABS = [
  { key: 'campaigns', label: 'Campaigns' },
  { key: 'campaign', label: 'Campaign' },
  { key: 'tools', label: 'Tools' },
];

registerTool('apps/gtm-harness', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. GTM campaigns belong to a project.' };
  const sc = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  const action = String(field('action') || '');
  let flash = '';
  try {
    if (ctx.input?.run && action) {
      const campaignId = field('campaign_id') ? Number(field('campaign_id')) : null;
      if (action === 'create-campaign') {
        const { id } = await store.createCampaign(sc, { name: field('name'), productName: field('product_name') || null, pipelineId: field('pipeline_id') || null, factoryIdeaId: field('factory_idea_id') || null, factorySpecId: field('factory_spec_id') || null });
        flash = `Campaign #${id} created — five layers seeded, Layer 1 open, the rest gated behind it.`;
      } else if (action === 'seed-launch') {
        const { id, created } = await store.seedLaunchCampaign(sc);
        flash = created ? `Campaign #${id} pre-loaded: "Finish RankHub — HarnessBiz Launch" with its real remaining steps.` : `The launch campaign (#${id}) is already on the board — nothing duplicated.`;
      } else if (action === 'toggle-item') {
        const out = await store.toggleItem(sc, field('item_id'), field('done') === '1' || field('done') === 'true' || field('done') === true);
        flash = out.done ? 'Step checked off.' : 'Step unchecked.';
      } else if (action === 'override-gate') {
        await store.overrideGate(sc, field('layer_id'), field('reason'));
        flash = 'Gate overridden — the reason is on the record.';
      } else if (action === 'save-icp') {
        const { offerLine } = await store.saveIcp(sc, campaignId, { who: field('who'), pain: field('pain'), outcome: field('outcome'), timeframe: field('timeframe'), excluded: field('excluded') });
        flash = `ICP saved. Offer line: ${offerLine}`;
      } else if (action === 'save-signal') {
        await store.saveSignal(sc, campaignId, { id: field('signal_id') || null, name: field('name'), heat: field('heat'), firstMove: field('first_move') });
        flash = 'Signal saved.';
      } else if (action === 'delete-signal') {
        await store.deleteSignal(sc, field('signal_id'));
        flash = 'Signal removed.';
      } else if (action === 'link-pipeline') {
        await store.linkPipeline(sc, campaignId, field('pipeline_id'));
        flash = 'Pipeline linked.';
      } else if (action === 'set-status') {
        await store.setCampaignStatus(sc, campaignId, String(field('status') || ''));
        flash = 'Campaign status updated.';
      } else if (action === 'create-job') {
        const { jobId, created } = await store.createJobForItem(sc, field('item_id'));
        flash = created ? `Job #${jobId} is on the Field board for that step.` : `That step is already job #${jobId} on the board.`;
      } else if (config.gtmRunners && action === 'attach-runner') {
        // GTM Executors Phase 1 (GTM_RUNNERS): the runner registry.
        // Phase 3: a def may restrict its modes (the activation drafter
        // is assisted-only) — refuse at attach time, not just at run.
        const attachCheck = modeAllowedFor(field('runner_key') || 'enrichment-waterfall', field('mode') || 'manual');
        if (!attachCheck.ok) return { state: 'error', message: attachCheck.reason };
        // Phase 2: an optional config (JSON) rides along — probes carry
        // their fixture inputs and measurement its replies there.
        let cfg = {};
        if (field('config')) { try { cfg = JSON.parse(String(field('config'))); } catch { return { state: 'error', message: 'Runner config is not valid JSON.' }; } }
        const r = await runnerStore.attachRunner(sc, { itemId: field('item_id'), runnerKey: field('runner_key') || 'enrichment-waterfall', mode: field('mode') || 'manual', config: cfg });
        flash = `Runner attached to that step in ${r.mode} mode.`;
      } else if (config.gtmRunners && action === 'set-runner-mode') {
        const existing = await runnerStore.runnerById(sc, field('runner_id'));
        const modeCheck = modeAllowedFor(existing.runnerKey, String(field('mode') || ''));
        if (!modeCheck.ok) return { state: 'error', message: modeCheck.reason };
        const r = await runnerStore.setRunnerMode(sc, field('runner_id'), String(field('mode') || ''));
        flash = `Runner mode is now ${r.mode}.`;
      } else if (config.gtmRunners && action === 'run-waterfall') {
        const runners = await runnerStore.runnersForCampaign(sc, campaignId);
        const r = runners.find((x) => x.itemId === Number(field('item_id')) && x.runnerKey === 'enrichment-waterfall');
        if (!r) return { state: 'error', message: 'No enrichment runner is attached to that step.' };
        const gate = canExecute(r.mode, { confirm: field('confirm') === '1' || field('confirm') === 'true' || field('confirm') === true });
        if (!gate.ok) return { state: 'error', message: gate.reason };
        const contacts = await listContacts(sc, r.config.tag || 'lead-builder');
        const out = await runWaterfall(sc, {
          runnerId: r.id, mode: r.mode, contacts,
          capCents: Number(field('cap_cents')) || Number(r.config.capCents) || 25,
          dryRun: field('dry_run') === '1' || field('dry_run') === 'true',
          adapters: productionAdapters({ workspaceId: sc.workspaceId }),
        });
        flash = `Waterfall ${out.run.dryRun ? 'dry run' : 'run'} #${out.run.id} on ${contacts.length} listed contacts: ${out.processed} processed, ${out.skippedDone} already done, $${(out.costMicro / 1000000).toFixed(4)} spent.`;
      } else if (config.gtmRunners && action === 'run-probe') {
        // GTM Executors Phase 2: foundation probes (fixture-fed).
        const runners = await runnerStore.runnersForCampaign(sc, campaignId);
        const r = runners.find((x) => x.itemId === Number(field('item_id')) && x.runnerKey === 'foundation-probes');
        if (!r) return { state: 'error', message: 'No probe runner is attached to that step.' };
        const out = await runProbeForRunner(sc, { runnerId: r.id, confirm: field('confirm') === '1' || field('confirm') === 'true' || field('confirm') === true });
        flash = `Probe run #${out.run.id} (${r.config.probeType || 'probe'}): ${out.result.status.toUpperCase()} — ${out.result.summary}`;
      } else if (config.gtmRunners && action === 'run-measurement') {
        // GTM Executors Phase 2: measurement verdicts — a PROPOSAL in
        // the run history; campaign status is never touched here.
        const runners = await runnerStore.runnersForCampaign(sc, campaignId);
        const r = runners.find((x) => x.itemId === Number(field('item_id')) && x.runnerKey === 'measurement-verdicts');
        if (!r) return { state: 'error', message: 'No measurement runner is attached to that step.' };
        const out = await runMeasurementForRunner(sc, { runnerId: r.id, confirm: field('confirm') === '1' || field('confirm') === 'true' || field('confirm') === true });
        flash = `Measurement run #${out.run.id}: ${out.rates.totalReplies} replies, positive rate ${(out.rates.positiveReplyRate * 100).toFixed(1)}% — proposed verdict: ${out.proposal.verdict.toUpperCase()} (a proposal only; campaign status unchanged).`;
      } else if (config.gtmRunners && action === 'run-drafter') {
        // GTM Executors Phase 3: draft the outreach sequence for the
        // campaign's listed contacts. Drafts only — every draft lands
        // as a Tier-2 approval; this action never sends.
        const runners = await runnerStore.runnersForCampaign(sc, campaignId);
        const r = runners.find((x) => x.itemId === Number(field('item_id')) && x.runnerKey === 'activation-drafter');
        if (!r) return { state: 'error', message: 'No activation drafter is attached to that step.' };
        const modeCheck = modeAllowedFor('activation-drafter', r.mode);
        if (!modeCheck.ok) return { state: 'error', message: modeCheck.reason };
        const confirm = field('confirm') === '1' || field('confirm') === 'true' || field('confirm') === true;
        const gate = canExecute(r.mode, { confirm });
        if (!gate.ok) return { state: 'error', message: gate.reason };
        const { runDrafter } = await import('../gtm/draft-runner.js');
        const out = await runDrafter(sc, { campaignId, itemId: Number(field('item_id')), confirm, actorId: sc.userId ?? null });
        flash = `Drafter run #${out.runId}: ${out.created} drafts created, ${out.skippedDone} already drafted.`;
      } else if (config.gtmRunners && action === 'run-watcher') {
        // GTM Executors Phase 3: score a recorded signal batch onto the
        // campaign. events_json is the batch as a JSON array string —
        // a parse failure is a clean error, never a crash.
        let events;
        try { events = JSON.parse(String(field('events_json') || '')); } catch { return { state: 'error', message: 'events_json must be a JSON array of recorded signal events.' }; }
        if (!Array.isArray(events)) return { state: 'error', message: 'events_json must be a JSON array of recorded signal events.' };
        const runners = await runnerStore.runnersForCampaign(sc, campaignId);
        const r = runners.find((x) => x.itemId === Number(field('item_id')) && x.runnerKey === 'signal-watcher');
        if (!r) return { state: 'error', message: 'No signal watcher is attached to that step.' };
        const confirm = field('confirm') === '1' || field('confirm') === 'true' || field('confirm') === true;
        const gate = canExecute(r.mode, { confirm });
        if (!gate.ok) return { state: 'error', message: gate.reason };
        const { runWatcher } = await import('../gtm/watcher.js');
        const out = await runWatcher(sc, { campaignId, itemId: Number(field('item_id')), events, confirm, actorId: sc.userId ?? null });
        const failedCount = Array.isArray(out.failed) ? out.failed.length : Number(out.failed) || 0;
        flash = `Watcher run #${out.runId}: ${out.created} signals recorded, ${out.skippedDone} already recorded, ${failedCount} invalid.`;
      } else if (config.gtmRunners && action === 'set-item-deps') {
        // GTM Executors Phase 4 (GTM_RUNNERS): the explicit dependency
        // graph — a step waits only on the steps named here.
        const out = await stageStore.setDependencies(sc, field('item_id'), parseDeps(field('depends_on')));
        flash = out.dependsOn.length
          ? `Dependencies saved — that step now waits on step${out.dependsOn.length > 1 ? 's' : ''} ${out.dependsOn.map((d) => '#' + d).join(', ')}.`
          : 'Dependencies cleared for that step.';
      } else if (config.gtmRunners && action === 'work-next') {
        // GTM Executors Phase 4: one scheduler pass. Parked and
        // blocked steps are passed over — the pipeline keeps moving.
        const out = await stageStore.workNext(sc, { actorId: sc.userId ?? null });
        if (!out.worked) flash = `Stage engine: nothing ready to work right now. ${out.line}.`;
        else if (out.outcome === 'completed') flash = `Stage engine: worked step #${out.itemId} — completed. ${queueLine(out.counts)}.`;
        else if (out.outcome === 'parked') flash = `Stage engine: step #${out.itemId} is parked on approval — the pipeline keeps moving. ${queueLine(out.counts)}.`;
        else if (out.outcome === 'gate-held') flash = `Stage engine: step #${out.itemId} ran — its layer gate holds completion. ${queueLine(out.counts)}.`;
        else flash = `Stage engine: worked step #${out.itemId} (${out.outcome}). ${queueLine(out.counts)}.`;
      } else {
        return { state: 'error', message: `Unknown gtm-harness action '${action}'.` };
      }
    }
  } catch (e) {
    return { state: 'error', message: `GTM Harness: ${e.message}` };
  }

  const tab = TABS.some((t) => t.key === ctx.input?.tab) ? ctx.input.tab : 'campaigns';
  const book = await store.campaignBook(sc);
  const wanted = field('campaign_id') ? Number(field('campaign_id')) : null;
  const current = book.campaigns.find((c) => c.id === wanted) || book.campaigns.find((c) => c.status === 'active') || book.campaigns[0] || null;
  const detail = current ? await store.campaignDetail(sc, current.id) : null;
  if (detail && config.gtmRunners) detail.runners = await runnerStore.runnersByItem(sc, current.id);
  if (detail && config.gtmRunners) detail.runnersByKey = await runnerStore.runnersByItemKey(sc, current.id);
  if (detail && config.gtmRunners) {
    // GTM Executors Phase 4: derived stages for this campaign + the
    // scope-wide owner queue (parked steps with age).
    detail.stageBoard = await stageStore.stageBoard(sc, { campaignId: current.id });
    detail.ownerQueue = await stageStore.ownerQueue(sc);
  }
  if (detail && config.gtmRunners) detail.drafts = await loadDrafts(sc, current.id);
  if (detail && config.gtmRunners) await enrichSignals(sc, detail, current.id);
  const pipelines = await q('SELECT id, name FROM crm_pipelines WHERE workspace_id = ? AND project_id = ? ORDER BY name', [sc.workspaceId, sc.projectId]);
  const calcInput = {
    tam: field('tam') ?? 3500, contactsPerAccount: field('contacts') ?? 3,
    inboxes: field('inboxes') ?? 30,
    provider: sendingRateFor(field('provider')) ? field('provider') : DEFAULT_SENDING_PROVIDER,
    sendsPerInboxPerDay: field('sends') ?? '',
    touchesPerContact: field('touches') ?? 1,
  };
  const calc = coverageMath({
    tam: calcInput.tam, contactsPerAccount: calcInput.contactsPerAccount,
    inboxes: calcInput.inboxes, provider: calcInput.provider,
    sendsPerInboxPerDay: calcInput.sendsPerInboxPerDay,
    touchesPerContact: calcInput.touchesPerContact,
  });
  return {
    state: 'ok', flash: flash || undefined,
    tabs: TABS.map((t) => ({ ...t, href: `?tab=${t.key}${ctx.project ? `&project=${ctx.project.id}` : ''}${current ? `&campaign_id=${current.id}` : ''}` })),
    view: 'gtm-harness',
    extra: { book, detail, pipelines, calc, calcInput, rateTable: SENDING_RATES, playbooks: PLAYBOOKS, stackRule: STACK_RULE, tab },
    source: { name: 'GTM Harness (own tables)', fetchedAt: new Date().toISOString() },
    computed: 'Layer states are computed on read from the checklist itself: a layer passes only when every step is done; the next layer stays locked until then, unless the owner overrode its gate with a logged reason. The coverage math is Dobson\'s Pillar 2 — total contacts ÷ daily sends — on the numbers you type, nothing fetched.',
  };
});
