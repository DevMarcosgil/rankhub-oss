// Grow > Lead Builder (LEAD_BUILDER=1; catalog entry in src/ia.js under
// the same flag; migration 917). Plain-English campaign brief → quoted,
// capped, segmented lead list → optional push into the CRM Call List
// pipeline. The engine (src/lead-builder/engine.js) is provider-agnostic:
// adapters are catalog entries, the quote precedes any spend, the cost
// ledger hard-stops at the campaign cap, the people layer returns the
// literal 'missing' until a people provider is connected, and every
// record is born NOT outreach-ready (DNC/consent scrub is a separate
// surface — this tool never sends anything).
//
// Actions (writes ride the runner's run=true contract, like every tool):
//   create-campaign  params: brief | category, geo_label, location_name,
//                    cap_usd, roles, limit — stores the spec + quote.
//   quote            params: campaign_id — re-quote from the catalog.
//   run              params: campaign_id — fetch, segment, dedupe,
//                    ledger; stores the run + records.
//   push-crm         params: run_id | campaign_id — pushable records become
//                    contacts + Call List deals with segment × role tags.
//                    campaign_id resolves to that campaign's latest
//                    completed run. Without run=true it returns the push
//                    PREVIEW only. New contacts carry city/state parsed
//                    from the record address (engine parseCityState);
//                    a dedupe hit gets its EMPTY city/state filled the
//                    same way — existing values are never overwritten.
//   backfill-contact-locations
//                    params: none — repairs contacts pushed before the
//                    parse existed: walks this project's lead-builder
//                    tagged contacts with a linked lead record, parses
//                    the record address, and fills only the empty
//                    city/state fields via the CRM contact write path.
//                    Idempotent. Without run=true it returns a PREVIEW.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import {
  ADAPTERS, buildSpec, quoteRun, runPipeline, segmentSummary,
  locationNameFor, microToDollars, normalizePhone, dedupeKey,
  parseCityState,
} from '../lead-builder/engine.js';
import { updateContactFull } from '../crm/contacts-extra.js';
import { makeDataForSeoFetcher, isConfigured } from '../lead-builder/dataforseo.js';

const usd = (micro) => `$${microToDollars(micro).toFixed(4)}`;

// Ids arrive as strings (form/query), numbers (JSON), or not at all.
// Number(undefined) is NaN, and the driver inlines NaN into SQL as a
// literal — "Unknown column 'NaN' in 'WHERE'" (approvals #406/#407,
// Dec 22, 2026). Every id this handler puts in a query goes through
// idOf first: a positive integer, or null and a clean error.
const idOf = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

function adaptersTable() {
  return {
    title: 'Provider adapters (catalog — capability · billing unit · price)',
    columns: [
      { key: 'label', label: 'Adapter' },
      { key: 'capabilities', label: 'Capabilities' },
      { key: 'billing', label: 'Billing' },
      { key: 'price', label: 'Unit price' },
      { key: 'state', label: 'State' },
    ],
    rows: ADAPTERS.map((a) => ({
      label: a.label,
      capabilities: a.capabilities.join(', '),
      billing: a.billingUnit,
      price: usd(a.unitPriceMicro),
      state: a.configured ? (a.credential === 'own-key' ? 'own key — never metered' : 'connected') : 'not connected — fields return missing',
    })),
    note: 'Your own provider key always wins and is never metered. A gateway key (Treg or any rival) slots in later as another catalog entry — no engine change.',
  };
}

async function listCampaigns(sc) {
  return q('SELECT c.id, c.brief, c.spec, c.cap_micro, c.status, c.created_at, (SELECT COUNT(*) FROM lead_runs r WHERE r.campaign_id = c.id) AS runs, (SELECT COUNT(*) FROM lead_records rec WHERE rec.campaign_id = c.id) AS records FROM lead_campaigns c WHERE c.workspace_id = ? AND c.project_id = ? ORDER BY c.id DESC LIMIT 25', [sc.workspaceId, sc.projectId]);
}

async function campaignView(sc, campaign) {
  const spec = typeof campaign.spec === 'string' ? JSON.parse(campaign.spec) : campaign.spec;
  const quote = quoteRun(spec);
  const runs = await q('SELECT id, status, quoted_micro, spent_micro, fetched, kept, dupes_in_run, dupes_crm, stopped_reason, created_at FROM lead_runs WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 5', [campaign.id, sc.workspaceId, sc.projectId]);
  return {
    state: 'ok',
    kpis: [
      { label: 'Campaign', value: `#${campaign.id} — ${spec.category || '?'} in ${spec.geo?.label || '?'}` },
      { label: 'Cost cap', value: usd(campaign.cap_micro) },
      { label: 'Quoted run cost', value: `${usd(quote.estMicro)}${quote.withinCap ? '' : ' — OVER CAP'}` },
      { label: 'Runs', value: runs.length },
    ],
    tables: [
      {
        title: 'Campaign spec (as stored)',
        columns: [{ key: 'k', label: 'Field' }, { key: 'v', label: 'Value' }],
        rows: [
          { k: 'Category', v: spec.category || '—' },
          { k: 'Geo', v: spec.geo?.label || '—' },
          { k: 'DataForSEO location', v: spec.geo?.locationName || '— (needed before a run)' },
          { k: 'Signals', v: Object.entries(spec.signals || {}).filter(([, on]) => on).map(([k]) => k).join(', ') },
          { k: 'Roles (people layer)', v: (spec.roles || []).join(', ') || '—' },
          { k: 'Business adapter', v: spec.businessAdapter },
          { k: 'People adapter', v: `${spec.peopleAdapter} — not connected, person fields return missing` },
        ],
      },
      ...(runs.length ? [{
        title: 'Recent runs',
        columns: [
          { key: 'id', label: 'Run', kind: 'int' },
          { key: 'status', label: 'Status' },
          { key: 'spent', label: 'Spent' },
          { key: 'fetched', label: 'Fetched', kind: 'int' },
          { key: 'kept', label: 'Kept', kind: 'int' },
          { key: 'dupes', label: 'Dupes (run/CRM)' },
          { key: 'stopped', label: 'Stopped' },
        ],
        rows: runs.map((r) => ({
          id: r.id, status: r.status, spent: usd(r.spent_micro), fetched: r.fetched, kept: r.kept,
          dupes: `${r.dupes_in_run}/${r.dupes_crm}`, stopped: r.stopped_reason || '—',
        })),
      }] : []),
      adaptersTable(),
    ],
    source: { name: 'Lead Builder (own tables + adapter catalog)', fetchedAt: new Date().toISOString() },
    computed: 'The quote is computed from the adapter catalog before any fetch. Runs charge the provider\u2019s settled cost per call into the run ledger; a charge that would cross the cap is refused whole and the run stops. Lists are stamped NOT OUTREACH-READY until the DNC/consent scrub.',
  };
}

// CRM existence check for dedupe: same phone (digits) or same dedupe key
// material (name match on an existing lead-builder contact).
async function crmLookupFactory(sc) {
  const rows = await q('SELECT name, phone FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL', [sc.workspaceId, sc.projectId]);
  const phones = new Set(rows.map((r) => normalizePhone(r.phone)).filter(Boolean));
  const names = new Set(rows.map((r) => String(r.name || '').toLowerCase().trim()).filter(Boolean));
  return async (rec) => {
    const phone = normalizePhone(rec.phone);
    if (phone && phones.has(phone)) return true;
    return names.has(String(rec.name || '').toLowerCase().trim());
  };
}

async function runCampaign(sc, campaign) {
  const spec = typeof campaign.spec === 'string' ? JSON.parse(campaign.spec) : campaign.spec;
  if (!spec.geo?.locationName) {
    return { state: 'error', message: 'This campaign has no DataForSEO location_name yet — set one (create the campaign with location_name) before running. The engine never guesses a geo.' };
  }
  if (!isConfigured()) {
    return { state: 'needs', message: 'DataForSEO is not configured for this RankHub process.', needs: { what: 'DataForSEO credentials (the fleet account).', envVar: 'DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD', how: 'Set them in the RankHub environment; the Lead Builder uses the same lane as the SEO tools — your own key, never metered by any gateway.' } };
  }
  const quote = quoteRun(spec);
  const ins = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status, quoted_micro) VALUES (?,?,?,?,?)', [campaign.id, sc.workspaceId, sc.projectId, 'running', quote.estMicro]);
  const runId = ins.insertId;
  try {
    const out = await runPipeline({
      spec,
      fetchBusinesses: makeDataForSeoFetcher({ workspaceId: sc.workspaceId }),
      lookupCrm: await crmLookupFactory(sc),
    });
    for (const r of out.records) {
      await q(`INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, website, address, rating, reviews, segment_key, tags, people, dedupe_key, dedupe_status, cost_micro, outreach_ready)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
        [runId, campaign.id, sc.workspaceId, sc.projectId, r.name.slice(0, 200), r.phone.slice(0, 40), r.website.slice(0, 255), r.address.slice(0, 300),
         r.rating ?? null, r.reviews ?? null, r.segmentKey, JSON.stringify(r.tags), JSON.stringify(r.people), r.dedupeKey.slice(0, 220), r.dedupeStatus, r.costMicro]);
    }
    await q('UPDATE lead_runs SET status = ?, spent_micro = ?, fetched = ?, kept = ?, dupes_in_run = ?, dupes_crm = ?, stopped_reason = ?, finished_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ? AND project_id = ?',
      [out.stoppedReason === 'cap' ? 'stopped_cap' : 'done', out.ledger.spentMicro, out.fetched, out.records.length, out.dupesInRun, out.dupesCrm, out.stoppedReason, runId, sc.workspaceId, sc.projectId]);
    await q('UPDATE lead_campaigns SET status = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', ['run', campaign.id, sc.workspaceId, sc.projectId]);
    const segs = segmentSummary(out.records);
    return {
      state: 'ok',
      flash: `Run #${runId}: ${out.records.length} leads kept, spent ${usd(out.ledger.spentMicro)} of ${usd(out.ledger.capMicro)} cap${out.stoppedReason === 'cap' ? ' — stopped at the cap' : ''}. List is NOT OUTREACH-READY.`,
      kpis: [
        { label: 'Fetched', value: out.fetched },
        { label: 'Kept', value: out.records.length },
        { label: 'Dupes dropped (run / CRM)', value: `${out.dupesInRun} / ${out.dupesCrm}` },
        { label: 'Spent', value: `${usd(out.ledger.spentMicro)} (quoted ${usd(out.quote.estMicro)})` },
      ],
      tables: [{
        title: 'Segments (signal grid)',
        columns: [{ key: 'segmentKey', label: 'Segment (website|rating|reviews)' }, { key: 'count', label: 'Businesses', kind: 'int' }],
        rows: segs,
        note: 'no-website rows are the pitch segment. Person contacts (owner / office manager) are marked missing until a people provider is connected — nothing is invented.',
      }],
      source: { name: 'DataForSEO (own key) via Lead Builder', fetchedAt: new Date().toISOString(), cost: microToDollars(out.ledger.spentMicro) },
    };
  } catch (e) {
    await q('UPDATE lead_runs SET status = ?, finished_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ? AND project_id = ?', ['error', runId, sc.workspaceId, sc.projectId]);
    return { state: 'error', message: `Lead Builder run failed: ${e.message}` };
  }
}

// Resolve which run a push-crm call means. Two addressings: run_id
// directly, or campaign_id — the id every other lead-builder action
// takes — meaning that campaign's latest completed run. Approvals
// #406/#407 (Dec 22, 2026) were queued with campaign_id only; the
// handler read run_id, got undefined, and Number(undefined) reached
// SQL as a literal NaN. A missing or non-numeric id is a clean error
// here, never a query. Returns { runId } or { error: <view> }.
async function resolvePushRun(sc, field) {
  const bad = (what) => ({ error: { state: 'error', message: `push-crm needs a numeric ${what}. Re-issue with run_id (a run id) or campaign_id (its latest completed run is pushed). Nothing was written.` } });
  if (field('run_id') != null) {
    const runId = idOf(field('run_id'));
    if (!runId) return bad('run_id');
    const run = await one('SELECT id FROM lead_runs WHERE id = ? AND workspace_id = ? AND project_id = ?', [runId, sc.workspaceId, sc.projectId]);
    return run ? { runId } : { error: { state: 'empty', message: 'No such run in this project.' } };
  }
  if (field('campaign_id') != null) {
    const campaignId = idOf(field('campaign_id'));
    if (!campaignId) return bad('campaign_id');
    const campaign = await one('SELECT id FROM lead_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [campaignId, sc.workspaceId, sc.projectId]);
    if (!campaign) return { error: { state: 'empty', message: 'No such campaign in this project.' } };
    const run = await one("SELECT id FROM lead_runs WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1", [campaignId, sc.workspaceId, sc.projectId]);
    if (!run) return { error: { state: 'error', message: `Campaign #${campaignId} has no completed run to push yet — run it first, then push. Nothing was written.` } };
    return { runId: Number(run.id) };
  }
  return bad('run_id or campaign_id');
}

// Push one run's pushable records into the CRM: contacts + deals in the
// project's "Call List" pipeline (found or created), tagged with the
// segment × role tags. Records already in the CRM (dedupe_status) and
// records already pushed are skipped — a re-push never duplicates.
export async function pushRunToCrm(sc, runId) {
  const records = await q("SELECT * FROM lead_records WHERE run_id = ? AND workspace_id = ? AND project_id = ? AND dedupe_status = 'new' AND crm_contact_id IS NULL ORDER BY id", [runId, sc.workspaceId, sc.projectId]);
  let pipeline = await one('SELECT id FROM crm_pipelines WHERE workspace_id = ? AND project_id = ? AND name = ? ORDER BY id LIMIT 1', [sc.workspaceId, sc.projectId, 'Call List']);
  if (!pipeline) {
    const p = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [sc.workspaceId, sc.projectId, 'Call List']);
    pipeline = { id: p.insertId };
    await q('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)', [sc.workspaceId, pipeline.id, 'New', 0, 'open']);
  }
  const stage = await one('SELECT id FROM crm_stages WHERE workspace_id = ? AND pipeline_id = ? ORDER BY position, id LIMIT 1', [sc.workspaceId, pipeline.id]);
  let created = 0, skipped = 0;
  for (const r of records) {
    const loc = parseCityState(r.address);
    const phoneDigits = normalizePhone(r.phone);
    const dupe = phoneDigits
      ? await one('SELECT id, city, state, revision FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND REPLACE(REPLACE(REPLACE(REPLACE(phone, " ", ""), "-", ""), "(", ""), ")", "") LIKE ? LIMIT 1', [sc.workspaceId, sc.projectId, `%${phoneDigits.slice(-10)}`])
      : null;
    if (dupe) {
      skipped++;
      // Dedupe-update path: fill only the contact's EMPTY city/state from
      // this record's address — an existing value is never overwritten.
      // Best-effort: a fill failure must not kill the push (the
      // backfill-contact-locations action is the reporting repair path).
      if (loc && (!dupe.city || !dupe.state)) {
        try {
          await updateContactFull(
            { workspaceId: sc.workspaceId, projectId: sc.projectId, userId: sc.userId, role: sc.role },
            { contact_id: dupe.id, revision: dupe.revision, ...(dupe.city ? {} : { city: loc.city }), ...(dupe.state ? {} : { state: loc.state }) },
          );
        } catch { /* location fill deferred to the backfill action */ }
      }
      await q("UPDATE lead_records SET dedupe_status = 'crm-existing' WHERE id = ? AND workspace_id = ? AND project_id = ?", [r.id, sc.workspaceId, sc.projectId]);
      continue;
    }
    const tags = [...(typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags || []), 'lead-builder', 'not-outreach-ready'];
    const people = typeof r.people === 'string' ? JSON.parse(r.people) : r.people || [];
    for (const p of people) tags.push(`role:${p.role}`);
    const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, source, city, state) VALUES (?,?,?,?,?,?,?,?,?)',
      [sc.workspaceId, sc.projectId, r.name.slice(0, 160), null, r.phone || '', r.name.slice(0, 160), 'lead-builder', loc?.city || '', loc?.state || '']);
    for (const tag of [...new Set(tags)].slice(0, 12)) {
      await q('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [sc.workspaceId, c.insertId, String(tag).slice(0, 50)]);
    }
    const o = await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status, updated_at, last_activity_at, stage_changed_at) VALUES (?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3))',
      [sc.workspaceId, sc.projectId, c.insertId, stage.id, r.name.slice(0, 160), 0, 'open']);
    await q('UPDATE lead_records SET crm_contact_id = ?, crm_opportunity_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [c.insertId, o.insertId, r.id, sc.workspaceId, sc.projectId]);
    created++;
  }
  return { created, skipped, total: records.length, pipelineId: pipeline.id };
}

// The backfill scan: this project's lead-builder TAGGED contacts that a
// push linked to a lead record (lead_records.crm_contact_id), oldest
// first, one row per contact (the earliest linked record wins). Contacts
// a push deduped into (crm-existing, unlinked) are out of scope by
// design — no record links them to an address.
export async function scanContactLocations(sc) {
  const rows = await q(`SELECT c.id AS contact_id, c.city, c.state, c.revision, lr.address AS address
    FROM crm_contacts c
    JOIN crm_contact_tags t ON t.workspace_id = c.workspace_id AND t.contact_id = c.id AND t.tag = 'lead-builder'
    JOIN lead_records lr ON lr.workspace_id = c.workspace_id AND lr.project_id = c.project_id AND lr.crm_contact_id = c.id
    WHERE c.workspace_id = ? AND c.project_id = ? AND c.archived_at IS NULL AND c.merged_into_id IS NULL
    ORDER BY c.id, lr.id`, [sc.workspaceId, sc.projectId]);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(Number(r.contact_id))) continue;
    seen.add(Number(r.contact_id));
    out.push({ contactId: Number(r.contact_id), city: r.city || '', state: r.state || '', revision: r.revision, address: r.address || '', parsed: parseCityState(r.address) });
  }
  return out;
}

// Fill the empty city/state of every scanned contact from its linked
// record's address, through the CRM contact write path (revision-checked
// updateContactFull — the same path the crm/contacts update action uses).
// Only empty fields are filled; an existing city/state is never
// overwritten. Idempotent: a second run fills 0. Returns exact counts;
// unparseable rows come back with contact id + raw address so a human
// can see precisely what could not be read.
export async function backfillContactLocations(sc) {
  const rows = await scanContactLocations(sc);
  const out = { scanned: rows.length, filled: 0, alreadyFilled: 0, unparseable: [], errors: [] };
  for (const r of rows) {
    if (r.city && r.state) { out.alreadyFilled++; continue; }
    if (!r.parsed) { out.unparseable.push({ contact_id: r.contactId, address: r.address }); continue; }
    try {
      await updateContactFull(
        { workspaceId: sc.workspaceId, projectId: sc.projectId, userId: sc.userId, role: sc.role },
        { contact_id: r.contactId, revision: r.revision, ...(r.city ? {} : { city: r.parsed.city }), ...(r.state ? {} : { state: r.parsed.state }) },
      );
      out.filled++;
    } catch (e) {
      out.errors.push({ contact_id: r.contactId, message: e.message });
    }
  }
  return out;
}

function backfillView(counts, { preview = false } = {}) {
  const summary = preview
    ? `Backfill preview: ${counts.filled} of ${counts.scanned} tagged lead-builder contact(s) would be filled from their linked record addresses (${counts.alreadyFilled} already complete, ${counts.unparseable.length} unparseable). Nothing was written.`
    : `Location backfill: ${counts.filled} contact(s) filled, ${counts.alreadyFilled} already complete, ${counts.unparseable.length} unparseable — of ${counts.scanned} scanned.`;
  return {
    state: 'ok',
    message: summary,
    counts: { scanned: counts.scanned, filled: counts.filled, alreadyFilled: counts.alreadyFilled, unparseable: counts.unparseable, errors: counts.errors || [] },
    flash: summary,
    kpis: [
      { label: 'Scanned', value: counts.scanned },
      { label: preview ? 'Would fill' : 'Filled', value: counts.filled },
      { label: 'Already complete', value: counts.alreadyFilled },
      { label: 'Unparseable', value: counts.unparseable.length },
    ],
    tables: counts.unparseable.length ? [{
      title: 'Unparseable addresses (left empty — never guessed)',
      columns: [{ key: 'contact_id', label: 'Contact', kind: 'int' }, { key: 'address', label: 'Raw address on the lead record' }],
      rows: counts.unparseable,
    }] : [],
    source: { name: 'Lead Builder backfill (crm_contacts ⋈ lead_records)', fetchedAt: new Date().toISOString() },
  };
}

registerTool('grow/lead-builder', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Lead campaigns belong to a project.' };
  const sc = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id, role: ctx.user?.role };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const action = String(body.action || query.action || ctx.input?.action || '');
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  try {
    if (ctx.input?.run && action) {
      if (action === 'create-campaign') {
        const roles = field('roles') ? String(field('roles')).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const { spec, missing } = buildSpec({
          brief: field('brief') || null,
          category: field('category') || undefined,
          geoLabel: field('geo_label') || field('geo') || undefined,
          locationName: field('location_name') || undefined,
          capUsd: field('cap_usd') != null ? Number(field('cap_usd')) : undefined,
          roles,
          limit: field('limit') ? Number(field('limit')) : undefined,
          focusNoWebsite: /no website/i.test(String(field('brief') || '')) || field('focus_no_website') === '1',
        });
        if (!spec.geo.locationName && spec.geo.label) spec.geo.locationName = locationNameFor(spec.geo.label);
        const ins = await q('INSERT INTO lead_campaigns (workspace_id, project_id, brief, spec, cap_micro, status, created_by) VALUES (?,?,?,?,?,?,?)',
          [sc.workspaceId, sc.projectId, field('brief') || null, JSON.stringify(spec), spec.capMicro || 0, 'draft', ctx.user?.id || null]);
        const campaign = await one('SELECT * FROM lead_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [ins.insertId, sc.workspaceId, sc.projectId]);
        const view = await campaignView(sc, campaign);
        const stillMissing = missing.filter((m) => !(m === 'location_name' && spec.geo.locationName));
        return { ...view, flash: `Campaign #${ins.insertId} created${stillMissing.length ? ` — still missing: ${stillMissing.join(', ')} (the run will refuse until supplied)` : ''}. Quoted before any spend; nothing has run yet.` };
      }
      if (action === 'quote') {
        const campaignId = idOf(field('campaign_id'));
        if (!campaignId) return { state: 'error', message: 'quote needs a numeric campaign_id. Nothing was read.' };
        const campaign = await one('SELECT * FROM lead_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [campaignId, sc.workspaceId, sc.projectId]);
        if (!campaign) return { state: 'empty', message: 'No such campaign in this project.' };
        return campaignView(sc, campaign);
      }
      if (action === 'run') {
        const campaignId = idOf(field('campaign_id'));
        if (!campaignId) return { state: 'error', message: 'run needs a numeric campaign_id. Nothing was run.' };
        const campaign = await one('SELECT * FROM lead_campaigns WHERE id = ? AND workspace_id = ? AND project_id = ?', [campaignId, sc.workspaceId, sc.projectId]);
        if (!campaign) return { state: 'empty', message: 'No such campaign in this project.' };
        const spec = typeof campaign.spec === 'string' ? JSON.parse(campaign.spec) : campaign.spec;
        if (!spec.capMicro) return { state: 'error', message: 'This campaign has no cost cap. A Lead Builder run never starts without one — recreate the campaign with cap_usd.' };
        return runCampaign(sc, campaign);
      }
      if (action === 'push-crm') {
        const resolved = await resolvePushRun(sc, field);
        if (resolved.error) return resolved.error;
        const out = await pushRunToCrm(sc, resolved.runId);
        return { state: 'ok', flash: `Pushed run #${resolved.runId} to the Call List pipeline: ${out.created} contact(s) + deal(s) created, ${out.skipped} skipped as already in the CRM. Every pushed record is tagged not-outreach-ready.` };
      }
      if (action === 'backfill-contact-locations') {
        const counts = await backfillContactLocations(sc);
        return backfillView(counts);
      }
      return { state: 'error', message: `Unknown lead-builder action '${action}'.` };
    }
    if (action === 'push-crm') {
      // Preview only — the write itself needs the runner's run=true gate.
      const resolved = await resolvePushRun(sc, field);
      if (resolved.error) return resolved.error;
      const n = await one("SELECT COUNT(*) AS n FROM lead_records WHERE run_id = ? AND workspace_id = ? AND project_id = ? AND dedupe_status = 'new' AND crm_contact_id IS NULL", [resolved.runId, sc.workspaceId, sc.projectId]);
      return { state: 'empty', message: `Push preview for run #${resolved.runId}: ${n ? n.n : 0} new record(s) would become contacts + Call List deals. Run with action=push-crm and run=true to execute. Nothing was written.` };
    }
    if (action === 'backfill-contact-locations') {
      // Preview only — the write itself needs the runner's run=true gate.
      const rows = await scanContactLocations(sc);
      const counts = {
        scanned: rows.length,
        filled: rows.filter((r) => !(r.city && r.state) && r.parsed).length,
        alreadyFilled: rows.filter((r) => r.city && r.state).length,
        unparseable: rows.filter((r) => !(r.city && r.state) && !r.parsed).map((r) => ({ contact_id: r.contactId, address: r.address })),
        errors: [],
      };
      const view = backfillView(counts, { preview: true });
      return { ...view, message: `${view.message} Run with action=backfill-contact-locations and run=true to execute.` };
    }
    const campaigns = await listCampaigns(sc);
    if (!campaigns.length) {
      return {
        state: 'ok',
        message: 'No campaigns yet. Create one with action=create-campaign (brief, or category + geo_label + location_name + cap_usd). The run quotes its cost from the adapter catalog before spending anything.',
        tables: [adaptersTable()],
        source: { name: 'Lead Builder (adapter catalog)', fetchedAt: new Date().toISOString() },
      };
    }
    const latest = campaigns[0];
    const view = await campaignView(sc, latest);
    return {
      ...view,
      tables: [
        {
          title: 'Campaigns',
          columns: [
            { key: 'id', label: '#', kind: 'int' },
            { key: 'market', label: 'Market' },
            { key: 'cap', label: 'Cap' },
            { key: 'status', label: 'Status' },
            { key: 'runs', label: 'Runs', kind: 'int' },
            { key: 'records', label: 'Records', kind: 'int' },
          ],
          rows: campaigns.map((c) => {
            const s = typeof c.spec === 'string' ? JSON.parse(c.spec) : c.spec;
            return { id: c.id, market: `${s.category || '?'} — ${s.geo?.label || '?'}`, cap: usd(c.cap_micro), status: c.status, runs: c.runs, records: c.records };
          }),
        },
        ...view.tables,
      ],
    };
  } catch (e) {
    return { state: 'error', message: `Lead Builder failed: ${e.message}` };
  }
});
