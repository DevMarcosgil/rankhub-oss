// GTM Harness — store. Every read and write is scoped by
// (workspace_id, project_id) like the code around it. The gate rules
// live in the pure engine (src/gtm/engine.js); this module enforces
// them against real rows:
//   - completing an item in a LOCKED layer fails 409 and writes nothing;
//   - un-completing is never gated;
//   - a gate override needs a reason, is stamped on the layer, and is
//     appended to gtm_gate_events with the actor — the approvals
//     discipline applied to Dobson's layer order.
// Campaign tasks live on the board as field_jobs: createJobForItem
// promotes an item to a real job row (the flows-adapter insert shape)
// and links it; re-running links the same job, never a duplicate.
import { q, one } from '../db.js';
import { fail, idOf, str } from '../crm/store.js';
import { LAYERS, GENERIC_SEED, DEFAULT_SIGNALS, LAUNCH_CAMPAIGN, buildOfferLine, layerStates, dayCounter } from './engine.js';

const ids = (s) => [s.workspaceId, s.projectId];
const HEATS = ['hot', 'warm', 'cold'];
const STATUSES = ['draft', 'active', 'paused', 'done'];
const today = () => new Date().toISOString().slice(0, 10);
const dateOnly = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const json = (v, fallback) => { try { return v == null ? fallback : typeof v === 'string' ? JSON.parse(v) : v; } catch { return fallback; } };

async function campaignRow(s, campaignId) {
  const row = await one('SELECT * FROM gtm_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [campaignId, ...ids(s)]);
  if (!row) fail(404, 'Campaign not found.');
  return row;
}

function campaignShape(row) {
  const c = {
    id: Number(row.id), name: row.name, productName: row.product_name || '',
    pipelineId: row.pipeline_id != null ? Number(row.pipeline_id) : null,
    // Factory × GTM merge (Dec 24, 2026): the campaign IS the launch
    // stage of a factory idea's lineage when these are set (migration
    // 932); pre-merge campaigns carry null and behave exactly as before.
    factoryIdeaId: row.factory_idea_id != null ? Number(row.factory_idea_id) : null,
    factorySpecId: row.factory_spec_id != null ? Number(row.factory_spec_id) : null,
    status: row.status, startedOn: dateOnly(row.started_on),
    targetDays: Number(row.target_days) || 90,
    icp: json(row.icp, {}), offerLine: row.offer_line || '',
  };
  c.clock = dayCounter(c, today());
  return c;
}

async function layersWithItems(s, campaignId) {
  const layers = await q('SELECT * FROM gtm_layers WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? ORDER BY layer_no', [campaignId, ...ids(s)]);
  const items = await q('SELECT * FROM gtm_items WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? ORDER BY sort, id', [campaignId, ...ids(s)]);
  const byLayer = new Map(layers.map((l) => [Number(l.id), []]));
  for (const it of items) byLayer.get(Number(it.layer_id))?.push({
    id: Number(it.id), label: it.label, tag: it.tag || null,
    done: Number(it.done) === 1, jobId: it.job_id != null ? Number(it.job_id) : null,
  });
  const counted = layers.map((l) => {
    const list = byLayer.get(Number(l.id)) || [];
    return {
      id: Number(l.id), no: Number(l.layer_no), name: l.name,
      gateCriteria: l.gate_criteria, items: list,
      total: list.length, done: list.filter((i) => i.done).length,
      overridden: l.override_at != null,
      override: l.override_at != null ? { reason: l.override_reason, by: l.override_by, at: l.override_at } : null,
    };
  });
  const states = layerStates(counted);
  return counted.map((l, i) => ({ ...l, state: states[i].state }));
}

export async function createCampaign(s, input = {}) {
  const name = str(input.name, { min: 1, max: 200, label: 'Campaign name' });
  const productName = input.productName ? str(input.productName, { max: 200, label: 'Product' }) : null;
  let pipelineId = null;
  if (input.pipelineId != null && input.pipelineId !== '') {
    pipelineId = idOf(input.pipelineId, 'Pipeline');
    const p = await one('SELECT id FROM crm_pipelines WHERE id = ? AND workspace_id = ? AND project_id = ?', [pipelineId, ...ids(s)]);
    if (!p) fail(404, 'Pipeline not found.');
  }
  // Factory × GTM merge: a campaign created as an idea's launch stage
  // carries the lineage on its own row (migration 932). The ids name
  // rows in the factory store (the Idea to Launch app's records), so
  // they are validated as ids, not foreign-key checked here.
  const factoryIdeaId = input.factoryIdeaId != null && input.factoryIdeaId !== '' ? idOf(input.factoryIdeaId, 'Factory idea') : null;
  const factorySpecId = input.factorySpecId != null && input.factorySpecId !== '' ? idOf(input.factorySpecId, 'Factory spec') : null;
  const ins = await q('INSERT INTO gtm_campaigns (workspace_id, project_id, name, product_name, pipeline_id, factory_idea_id, factory_spec_id, status, target_days, owner_id) VALUES (?,?,?,?,?,?,?,?,90,?)',
    [...ids(s), name, productName, pipelineId, factoryIdeaId, factorySpecId, 'draft', s.userId ?? null]);
  const campaignId = Number(ins.insertId);
  await seedLayers(s, campaignId, GENERIC_SEED, DEFAULT_SIGNALS.map(({ name: n, heat, firstMove }) => ({ name: n, heat, firstMove })));
  return { id: campaignId };
}

// Stamp an idea's lineage onto a campaign that does not carry one yet
// (a campaign linked by hand from the app before the merge). Fills
// NULLs only: a campaign already claimed as another idea's launch
// stage is never re-stamped — the caller decides what that conflict
// means. Returns the shaped campaign, or null when it does not exist.
export async function setCampaignLineage(s, campaignId, { factoryIdeaId, factorySpecId = null } = {}) {
  const id = idOf(campaignId, 'Campaign');
  const idea = idOf(factoryIdeaId, 'Factory idea');
  const spec = factorySpecId != null && factorySpecId !== '' ? idOf(factorySpecId, 'Factory spec') : null;
  const row = await one('SELECT * FROM gtm_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!row) return null;
  if (row.factory_idea_id == null) {
    await q('UPDATE gtm_campaigns SET factory_idea_id = ?, factory_spec_id = COALESCE(factory_spec_id, ?) WHERE id = ? AND workspace_id = ? AND project_id = ?',
      [idea, spec, id, ...ids(s)]);
    return campaignSummary(s, id);
  }
  return campaignShape(row);
}

// The launch stage of a factory idea, if it has been launched: the
// newest campaign carrying the idea's lineage in this scope, shaped
// like every campaign read. Null when the idea has no launch stage.
export async function campaignForFactoryIdea(s, ideaId) {
  const id = idOf(ideaId, 'Factory idea');
  const row = await one('SELECT * FROM gtm_campaigns WHERE factory_idea_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id DESC', [id, ...ids(s)]);
  return row ? campaignShape(row) : null;
}

// A campaign by id in scope, shaped, or null (campaignDetail's throwing
// read stays the tool-facing one; this is for lineage lookups that
// treat a missing campaign as a state, not an error).
export async function campaignSummary(s, campaignId) {
  const id = idOf(campaignId, 'Campaign');
  const row = await one('SELECT * FROM gtm_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  return row ? campaignShape(row) : null;
}

async function seedLayers(s, campaignId, seedByLayer, signals) {
  for (const layer of LAYERS) {
    const ins = await q('INSERT INTO gtm_layers (campaign_id, workspace_id, project_id, layer_no, name, gate_criteria) VALUES (?,?,?,?,?,?)',
      [campaignId, ...ids(s), layer.no, layer.name, layer.gate]);
    const layerId = Number(ins.insertId);
    const items = seedByLayer[layer.no] || [];
    for (let i = 0; i < items.length; i++) {
      const item = typeof items[i] === 'string' ? { label: items[i] } : items[i];
      await q('INSERT INTO gtm_items (campaign_id, layer_id, workspace_id, project_id, label, tag, sort, done, done_at, done_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [campaignId, layerId, ...ids(s), item.label, item.tag || null, i, item.done ? 1 : 0, item.done ? new Date() : null, item.done ? (s.userId ?? null) : null]);
    }
  }
  for (let i = 0; i < (signals || []).length; i++) {
    const sig = signals[i];
    await q('INSERT INTO gtm_signals (campaign_id, workspace_id, project_id, name, heat, first_move, sort) VALUES (?,?,?,?,?,?,?)',
      [campaignId, ...ids(s), sig.name, sig.heat, sig.firstMove, i]);
  }
}

export async function seedLaunchCampaign(s) {
  const existing = await one('SELECT id FROM gtm_campaigns WHERE workspace_id = ? AND project_id = ? AND name = ?', [...ids(s), LAUNCH_CAMPAIGN.name]);
  if (existing) return { id: Number(existing.id), created: false };
  const ins = await q('INSERT INTO gtm_campaigns (workspace_id, project_id, name, product_name, status, target_days, icp, offer_line, owner_id) VALUES (?,?,?,?,?,90,?,?,?)',
    [...ids(s), LAUNCH_CAMPAIGN.name, LAUNCH_CAMPAIGN.productName, 'active', JSON.stringify(LAUNCH_CAMPAIGN.icp), LAUNCH_CAMPAIGN.offerLine, s.userId ?? null]);
  const campaignId = Number(ins.insertId);
  const seed = {};
  for (const l of LAUNCH_CAMPAIGN.layers) seed[l.no] = l.items;
  await seedLayers(s, campaignId, seed, DEFAULT_SIGNALS.map(({ name: n, heat, firstMove }) => ({ name: n, heat, firstMove })));
  return { id: campaignId, created: true };
}

export async function campaignBook(s) {
  const rows = await q('SELECT * FROM gtm_campaigns WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC', ids(s));
  const campaigns = [];
  for (const row of rows) {
    const c = campaignShape(row);
    const counts = await one('SELECT COUNT(*) AS total, SUM(done) AS done FROM gtm_items WHERE campaign_id = ? AND workspace_id = ? AND project_id = ?', [c.id, ...ids(s)]);
    campaigns.push({ ...c, total: Number(counts?.total) || 0, done: Number(counts?.done) || 0 });
  }
  return { campaigns };
}

export async function campaignDetail(s, campaignId) {
  const row = await campaignRow(s, idOf(campaignId, 'Campaign'));
  const campaign = campaignShape(row);
  const layers = await layersWithItems(s, campaign.id);
  const signals = (await q('SELECT * FROM gtm_signals WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? ORDER BY sort, id', [campaign.id, ...ids(s)]))
    .map((r) => ({ id: Number(r.id), name: r.name, heat: r.heat, firstMove: r.first_move }));
  const gateEvents = (await q('SELECT * FROM gtm_gate_events WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 20', [campaign.id, ...ids(s)]))
    .map((r) => ({ id: Number(r.id), layerId: Number(r.layer_id), action: r.action, reason: r.reason, actorId: r.actor_id, at: r.created_at }));
  // The Needs You card: open steps only the owner (tag Marcos) or a hard
  // gate (tag Gate) can clear, across the whole campaign.
  const needsYou = layers.flatMap((l) => l.items.filter((i) => !i.done && (i.tag === 'Marcos' || i.tag === 'Gate')).map((i) => ({ ...i, layerNo: l.no, layerName: l.name })));
  return { campaign, layers, signals, gateEvents, needsYou };
}

export async function toggleItem(s, itemId, done) {
  const id = idOf(itemId, 'Checklist item');
  const item = await one('SELECT i.*, l.layer_no, l.name AS layer_name, l.gate_criteria FROM gtm_items i JOIN gtm_layers l ON l.id = i.layer_id WHERE i.id = ? AND i.workspace_id = ? AND i.project_id = ?', [id, ...ids(s)]);
  if (!item) fail(404, 'Checklist item not found.');
  const target = !!done;
  if (target && !Number(item.done)) {
    const layers = await layersWithItems(s, Number(item.campaign_id));
    const mine = layers.find((l) => l.id === Number(item.layer_id));
    if (mine && mine.state === 'locked') {
      fail(409, `Layer ${item.layer_no} (${item.layer_name}) is gated: ${item.gate_criteria} Finish the layer above first — or override this gate with a reason, and the override is logged. Nothing was written.`);
    }
  }
  await q('UPDATE gtm_items SET done = ?, done_at = ?, done_by = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [target ? 1 : 0, target ? new Date() : null, target ? (s.userId ?? null) : null, id, ...ids(s)]);
  return { id, done: target };
}

export async function overrideGate(s, layerId, reason) {
  const id = idOf(layerId, 'Layer');
  const clean = str(reason ?? '', { min: 1, max: 500, label: 'Override reason' });
  const layer = await one('SELECT * FROM gtm_layers WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!layer) fail(404, 'Layer not found.');
  await q('UPDATE gtm_layers SET override_reason = ?, override_by = ?, override_at = NOW(3) WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [clean, s.userId ?? null, id, ...ids(s)]);
  await q('INSERT INTO gtm_gate_events (campaign_id, layer_id, workspace_id, project_id, action, reason, actor_id) VALUES (?,?,?,?,?,?,?)',
    [Number(layer.campaign_id), id, ...ids(s), 'override', clean, s.userId ?? null]);
  return { id };
}

export async function linkPipeline(s, campaignId, pipelineId) {
  const c = await campaignRow(s, idOf(campaignId, 'Campaign'));
  const pid = idOf(pipelineId, 'Pipeline');
  const p = await one('SELECT id FROM crm_pipelines WHERE id = ? AND workspace_id = ? AND project_id = ?', [pid, ...ids(s)]);
  if (!p) fail(404, 'Pipeline not found.');
  await q('UPDATE gtm_campaigns SET pipeline_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [pid, c.id, ...ids(s)]);
  return { id: Number(c.id), pipelineId: pid };
}

export async function setCampaignStatus(s, campaignId, status) {
  const c = await campaignRow(s, idOf(campaignId, 'Campaign'));
  if (!STATUSES.includes(status)) fail(400, 'Choose a status: draft, active, paused or done.');
  // Starting a campaign starts its 90-day clock (once — a resume never
  // restarts the clock).
  const start = status === 'active' && !c.started_on ? today() : undefined;
  if (start) await q('UPDATE gtm_campaigns SET status = ?, started_on = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [status, start, c.id, ...ids(s)]);
  else await q('UPDATE gtm_campaigns SET status = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [status, c.id, ...ids(s)]);
  return { id: Number(c.id), status };
}

const icpField = (v, label) => (v == null || v === '' ? '' : str(v, { max: 300, label }));

export async function saveIcp(s, campaignId, input = {}) {
  const c = await campaignRow(s, idOf(campaignId, 'Campaign'));
  const icp = {
    who: icpField(input.who, 'Who'), pain: icpField(input.pain, 'Pain'),
    outcome: icpField(input.outcome, 'Dream outcome'), timeframe: icpField(input.timeframe, 'Timeframe'),
    excluded: icpField(input.excluded, 'Excluded'),
  };
  const offerLine = buildOfferLine(icp) || c.offerLine;
  await q('UPDATE gtm_campaigns SET icp = ?, offer_line = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [JSON.stringify(icp), offerLine || null, c.id, ...ids(s)]);
  return { id: Number(c.id), offerLine };
}

export async function saveSignal(s, campaignId, input = {}) {
  const c = await campaignRow(s, idOf(campaignId, 'Campaign'));
  const name = str(input.name, { min: 1, max: 240, label: 'Signal' });
  const heat = String(input.heat || '').toLowerCase();
  if (!HEATS.includes(heat)) fail(400, 'Signal heat must be hot, warm or cold.');
  const firstMove = str(input.firstMove, { min: 1, max: 240, label: 'First move' });
  if (input.id != null && input.id !== '') {
    const id = idOf(input.id, 'Signal');
    const row = await one('SELECT id FROM gtm_signals WHERE id = ? AND campaign_id = ? AND workspace_id = ? AND project_id = ?', [id, c.id, ...ids(s)]);
    if (!row) fail(404, 'Signal not found.');
    await q('UPDATE gtm_signals SET name = ?, heat = ?, first_move = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [name, heat, firstMove, id, ...ids(s)]);
    return { id };
  }
  const max = await one('SELECT COALESCE(MAX(sort), -1) AS m FROM gtm_signals WHERE campaign_id = ? AND workspace_id = ? AND project_id = ?', [c.id, ...ids(s)]);
  const ins = await q('INSERT INTO gtm_signals (campaign_id, workspace_id, project_id, name, heat, first_move, sort) VALUES (?,?,?,?,?,?,?)',
    [c.id, ...ids(s), name, heat, firstMove, Number(max?.m ?? -1) + 1]);
  return { id: Number(ins.insertId) };
}

export async function deleteSignal(s, signalId) {
  const id = idOf(signalId, 'Signal');
  const row = await one('SELECT id FROM gtm_signals WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!row) fail(404, 'Signal not found.');
  await q('DELETE FROM gtm_signals WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  return { id };
}

// Promote a checklist item to a real job on the Field board. The board
// schema (migration 079+) reads job_code + job_name + status; the code
// is deterministic per item (GTM-<campaign>-<item>) so a re-run can
// never mint a second job for the same step, and the GTM provenance
// rides in the description.
export async function createJobForItem(s, itemId) {
  const id = idOf(itemId, 'Checklist item');
  const item = await one('SELECT i.*, l.layer_no, l.name AS layer_name, c.name AS campaign_name FROM gtm_items i JOIN gtm_layers l ON l.id = i.layer_id JOIN gtm_campaigns c ON c.id = i.campaign_id WHERE i.id = ? AND i.workspace_id = ? AND i.project_id = ?', [id, ...ids(s)]);
  if (!item) fail(404, 'Checklist item not found.');
  if (item.job_id) return { jobId: Number(item.job_id), created: false };
  const ins = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, job_name, description, status, updated_by) VALUES (?,?,?,?,?,?,?)',
    [...ids(s), `GTM-${item.campaign_id}-${item.id}`, String(item.label).slice(0, 240), `GTM Harness — ${item.campaign_name}, Layer ${item.layer_no} (${item.layer_name}), checklist item #${item.id}`, 'Needs Bid', 'app']);
  const jobId = Number(ins.insertId);
  await q('UPDATE gtm_items SET job_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [jobId, id, ...ids(s)]);
  return { jobId, created: true };
}
