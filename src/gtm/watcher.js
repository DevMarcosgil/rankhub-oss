// GTM Executors Phase 3 — the signal watcher runner (store). Events
// arrive as data (a recorded batch handed to runWatcher); this module
// makes NO external calls, scrapes nothing and spends nothing. Per
// event: normalize → map to a CRM contact in scope → score → write a
// gtm_signals row exactly once (the signal_key, migration 924's UNIQUE
// key, is the dedupe). Invalid events are counted in the run record's
// detail.failed with their reasons and are never written. The run is
// recorded in gtm_runner_runs the way the waterfall records it.
// Design: docs/gtm-executors-phase3-design.md ("Watcher").
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { canExecute, modeAllowedFor, toE164 } from './runners.js';
import { TAXONOMY, normalizeEvent, scoreSignal, heatFor, signalKeyFor } from './signals.js';
import * as runnerStore from './runner-store.js';

const ids = (s) => [s.workspaceId, s.projectId];

// Resolve an event's contact inside this scope only: an explicit
// contact_id must exist here (a foreign id resolves to nothing, never
// leaks across scopes); otherwise match by email, then by phone
// (E164-compared, the CRM's normalization). Unmatched → null.
async function mapContact(s, ev) {
  if (ev.contactId != null && ev.contactId !== '') {
    const id = Number(ev.contactId);
    if (!Number.isFinite(id)) return null;
    const row = await one('SELECT id FROM crm_contacts WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
    return row ? Number(row.id) : null;
  }
  if (ev.email) {
    const row = await one('SELECT id FROM crm_contacts WHERE LOWER(email) = ? AND workspace_id = ? AND project_id = ? AND archived_at IS NULL ORDER BY id LIMIT 1',
      [ev.email, ...ids(s)]);
    if (row) return Number(row.id);
  }
  if (ev.phone) {
    const target = toE164(ev.phone);
    if (target) {
      const rows = await q("SELECT id, phone FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND phone <> '' AND archived_at IS NULL ORDER BY id", ids(s));
      const hit = rows.find((r) => toE164(r.phone) === target);
      if (hit) return Number(hit.id);
    }
  }
  return null;
}

export async function runWatcher(s, { campaignId, itemId, events, confirm = false, actorId = null } = {}) {
  const cid = idOf(campaignId, 'Campaign');
  const campaign = await one('SELECT id FROM gtm_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [cid, ...ids(s)]);
  if (!campaign) fail(404, 'Campaign not found.');

  const runners = await runnerStore.runnersForCampaign(s, cid);
  const runner = runners.find((r) => r.itemId === Number(itemId) && r.runnerKey === 'signal-watcher');
  if (!runner) fail(404, 'No signal watcher is attached to that step.');
  const allowed = modeAllowedFor('signal-watcher', runner.mode);
  if (!allowed.ok) fail(400, allowed.reason);
  const gate = canExecute(runner.mode, { confirm });
  if (!gate.ok) fail(400, gate.reason);

  let batch = events;
  if (typeof batch === 'string') {
    try { batch = JSON.parse(batch); } catch { fail(400, 'Watcher events must be a JSON array.'); }
  }
  if (!Array.isArray(batch)) fail(400, 'Watcher events must be an array.');

  const scope = actorId != null ? { ...s, userId: actorId } : s;
  const run = await runnerStore.startRun(scope, { runnerId: runner.id });
  const now = new Date();
  let created = 0;
  let skippedDone = 0;
  const failed = [];

  for (const raw of batch) {
    let ev;
    try {
      ev = normalizeEvent(raw);
    } catch (e) {
      failed.push({ reason: String(e?.message || e).slice(0, 300), title: raw?.title ?? raw?.name ?? null });
      continue;
    }
    const contactId = await mapContact(s, ev);
    const scored = { ...ev, contactId };
    const score = scoreSignal(scored, now);
    const key = signalKeyFor(scored);
    const existing = await one('SELECT id FROM gtm_signals WHERE workspace_id = ? AND project_id = ? AND signal_key = ?', [...ids(s), key]);
    if (existing) { skippedDone += 1; continue; }
    const max = await one('SELECT COALESCE(MAX(sort), -1) AS m FROM gtm_signals WHERE campaign_id = ? AND workspace_id = ? AND project_id = ?', [cid, ...ids(s)]);
    const detail = {
      ...ev.detail,
      externalId: ev.externalId ?? null,
      email: ev.email ?? null,
      phone: ev.phone ?? null,
    };
    try {
      await q(`INSERT INTO gtm_signals (campaign_id, workspace_id, project_id, name, heat, first_move, sort, signal_key, contact_id, score, source, observed_at, detail)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [cid, ...ids(s), ev.title.slice(0, 240), heatFor(score), TAXONOMY[ev.type].firstMove.slice(0, 240),
          Number(max?.m ?? -1) + 1, key, contactId, score, ev.source.slice(0, 120), ev.observedAt, JSON.stringify(detail)]);
      created += 1;
    } catch (e) {
      // The UNIQUE key is the backstop: a concurrent write of the same
      // event is a skip, not an error.
      if (e && (e.code === 'ER_DUP_ENTRY' || /duplicate/i.test(String(e.message)))) skippedDone += 1;
      else throw e;
    }
  }

  const finished = await runnerStore.finishRun(scope, run.id, {
    status: 'done', processed: created, skippedDone, costMicro: 0,
    detail: { failed, events: batch.length, campaignId: cid },
  });
  return { runId: finished.id, created, skippedDone, failed };
}
