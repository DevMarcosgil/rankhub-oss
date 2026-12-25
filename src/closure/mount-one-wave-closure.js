/**
 * Unified Fastify Mounter for the One-Wave Production Closure Pack.
 * Exports: mountOneWaveClosure(app, { getScope, pool, flags })
 *
 * Enforces:
 *   - 401 when getScope(req) returns null/unauthenticated
 *   - 403 without scope.canMoney on all money-touching routes
 *   - 404 on cross-workspace access
 *   - Ship-dark flags default OFF (CRR_2048_LIVE_ENABLED=false, PROPOSAL_NUDGE_SEND_ENABLED=false)
 */
import { PLANS } from '../plans.js';
import { forecast, assumptions } from '../books/forecast.js';
import { businessDay } from '../field/store.js';
import { checkPlanLimit } from '../launch/plan-bundle-adapter.js';
import { createPackDZettleCodeStore } from '../launch/pack-d-zettle-code-store.js';
import { createPackEStore } from '../stack/pack-e-store.js';
import { createPackFStore, computeUnitPriceCents } from '../proposals/pack-f-store.js';
import { createPackGStore, resolveFacilityAccessRole, filterCardsForRole } from '../facility/pack-g-store.js';
import { createPackHStore, buildLeakDetectiveReport } from '../crr2048/pack-h-store.js';
import { createPackIStore } from '../ops/pack-i-store.js';

function requireScope(getScope, req, reply) {
  const scope = getScope ? getScope(req) : null;
  if (!scope || !scope.workspaceId) {
    reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  return scope;
}

function requireMoney(scope, reply) {
  if (!scope.canMoney) {
    reply.code(403).send({ error: 'money_permission_required' });
    return false;
  }
  return true;
}

export function mountOneWaveClosure(app, { getScope, pool = null, flags = {} } = {}) {
  const crrLive = Boolean(flags.CRR_2048_LIVE_ENABLED ?? false);
  const nudgeSendLive = Boolean(flags.PROPOSAL_NUDGE_SEND_ENABLED ?? false);

  const dStore = createPackDZettleCodeStore(pool);
  const eStore = createPackEStore(pool);
  const fStore = createPackFStore(pool);
  const gStore = createPackGStore(pool);
  const hStore = createPackHStore(pool);
  const iStore = createPackIStore(pool);

  // --- PACK D: Plan Bundle + Zettle + Code Library + Public Trust/Landing ---
  app.get('/api/closure/plans/effective', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const key = Object.hasOwn(PLANS, scope.planKey) ? scope.planKey : 'free';
    const current = PLANS[key];
    const [[{ used }]] = await pool.query('SELECT COUNT(*) AS used FROM projects WHERE workspace_id=?', [scope.workspaceId]);
    const plan = {
      key, name: current.label, monthlyCents: current.priceUsd * 100, apps: scope.apps,
      limits: { projects: current.projects }, pricingModel: 'flat_per_workspace',
      hasCreditMeter: false, hasPerSeatPricing: false,
    };
    return reply.send({
      plan, hasMoneyApp: scope.canMoney && scope.apps.some(k => ['books', 'crm', 'field'].includes(k)),
      projectQuota: checkPlanLimit(plan, 'projects', Number(used)),
    });
  });

  app.post('/api/closure/zettle/notes', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const { slug, title, bodyText, noteKind, noteDate } = req.body || {};
    const note = await dStore.upsertZettleNote({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      slug,
      title,
      bodyText,
      noteKind,
      noteDate,
    });
    return reply.code(201).send({ note });
  });

  app.get('/api/closure/zettle/notes', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const notes = await dStore.listZettleNotes(scope);
    return reply.send({ notes });
  });

  app.post('/api/closure/code-library/sets', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const { setKey, standardFamily, jurisdiction, title } = req.body || {};
    const set = await dStore.upsertCodeSet({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      setKey,
      standardFamily,
      jurisdiction,
      title,
    });
    return reply.code(201).send({ set });
  });

  app.get('/trust/status', async (req, reply) => {
    if (!requireScope(getScope, req, reply)) return;
    const [[row]] = await pool.query('SELECT COUNT(*) AS migrations FROM schema_migrations');
    return reply.send({ database: 'reachable', migrations: Number(row.migrations) });
  });

  // --- PACK E: DB-Backed Offline Sync + HTMX Partials ---
  app.post('/api/closure/sync/push', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length > 200) return reply.code(400).send({ error: 'invalid_batch' });
    const result = await eStore.applyOutboxBatch({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      items,
    });
    return reply.send({ ...result, receiptOnly: true });
  });

  app.get('/api/closure/sync/status', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const receipts = await eStore.listReceipts(scope);
    return reply.send({ syncedCount: receipts.length, receipts });
  });

  app.get('/hx/closure/board/filter', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const stage = String(req.query?.stage || 'all').replace(/[<>"'&]/g, '');
    return reply
      .type('text/html; charset=utf-8')
      .send(`<div class="va-hx-stage-banner" data-stage="${stage}">Showing stage: ${stage}</div>`);
  });

  app.post('/hx/closure/payments/status', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    if (!requireMoney(scope, reply)) return;
    const status = String(req.body?.status || 'draft').replace(/[<>"'&]/g, '');
    return reply.type('text/html; charset=utf-8').send(`<span class="va-badge">${status}</span>`);
  });

  // --- PACK F: DB-Backed Proposal Covers + Public Cover 3 E-Sign ---
  app.get('/api/closure/proposals/settings', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    if (!requireMoney(scope, reply)) return;
    const settings = await fStore.getSettings({ workspaceId: scope.workspaceId, projectId: scope.projectId || 0 });
    return reply.send({ settings, nudgeSendLive });
  });

  app.post('/api/closure/proposals/settings', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    if (!requireMoney(scope, reply)) return;
    const { coverStyle, marginRateBps, termsAndWarrantyText, displayMode } = req.body || {};
    if ((marginRateBps != null && (!Number.isSafeInteger(marginRateBps) || marginRateBps < 0 || marginRateBps >= 9500)) ||
        [coverStyle, displayMode, termsAndWarrantyText].some(v => v != null && typeof v !== 'string') ||
        coverStyle?.length > 32 || displayMode?.length > 32) return reply.code(400).send({ error: 'invalid_settings' });
    const settings = await fStore.saveSettings({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      coverStyle, marginRateBps, termsAndWarrantyText, displayMode,
    });
    return reply.send({ settings });
  });

  app.post('/api/closure/proposals/create', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    if (!requireMoney(scope, reply)) return;
    const { jobId, templateKey, coverStyle } = req.body || {};
    if ((templateKey !== undefined && (typeof templateKey !== 'string' || !templateKey.trim() || templateKey.length > 64)) ||
        (coverStyle !== undefined && (typeof coverStyle !== 'string' || !coverStyle.trim() || coverStyle.length > 32))) {
      return reply.code(400).send({ error: 'invalid_cover' });
    }
    const proposal = await fStore.createProposal({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      jobId: Number(jobId || 0),
      templateKey,
      coverStyle,
    });
    return reply.code(201).send({ proposal, publicUrl: `/p/cover/${proposal.customer_token}` });
  });

  app.get('/api/closure/proposals/:proposalId', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    if (!requireMoney(scope, reply)) return;
    const proposal = await fStore.getProposalById({ workspaceId: scope.workspaceId, projectId: scope.projectId, proposalId: req.params.proposalId });
    if (!proposal) return reply.code(404).send({ error: 'not_found' });
    const settings = await fStore.getSettings({ workspaceId: scope.workspaceId, projectId: scope.projectId || 0 });
    const samplePrice = computeUnitPriceCents(req.query?.unitCostCents ?? null, settings.margin_rate_bps);
    return reply.send({ proposal, pricingIncomplete: samplePrice == null });
  });

  app.get('/p/cover/:token', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const proposal = await fStore.getProposalByToken(req.params.token, scope);
    if (!proposal) return reply.code(404).send({ error: 'proposal_not_found' });
    return reply.send({
      coverStyle: proposal.cover_style,
      status: proposal.status,
      takesDeposit: false,
      signingAvailable: false,
    });
  });

  app.post('/p/cover/:token/sign', async (req, reply) => {
    // No server-owned tier totals in migration 698. Do not accept client pricing.
    if (pool) return reply.code(409).send({ error: 'approved_pricing_required' });
    const { selectedTier, signedByName, signedTotalCents = null, checklistLines = [] } = req.body || {};
    const result = await fStore.signProposalByToken({
      customerToken: req.params.token,
      selectedTier,
      signedByName,
      signedTotalCents,
      checklistLines,
    });
    if (!result) return reply.code(404).send({ error: 'proposal_not_found' });
    return reply.send(result);
  });

  // --- PACK G: Generalized Two-Key Facility Pages + Portfolio ---
  app.post('/api/closure/facility/pages', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const { facilitySlug, buildingName, elderKey, volunteerKey } = req.body || {};
    if (pool && [elderKey, volunteerKey].some(key => typeof key !== 'string' || key.trim().length < 16)) {
      return reply.code(400).send({ error: 'distinct_long_keys_required' });
    }
    const page = await gStore.createOrUpdateFacilityPage({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      facilitySlug, buildingName, elderKey, volunteerKey,
    });
    return reply.code(201).send({ page });
  });

  app.get('/api/closure/facility/portfolio', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const rollup = await gStore.getPortfolioRollup(scope);
    return reply.send(rollup);
  });

  app.get('/facility/p/:slug', async (req, reply) => {
    const scope = pool ? requireScope(getScope, req, reply) : getScope(req);
    if (pool && !scope) return;
    const page = await gStore.getFacilityBySlug(req.params.slug, scope ?? {});
    if (!page) return reply.code(404).send({ error: 'facility_not_found' });
    const role = resolveFacilityAccessRole(page, req.query?.key);
    if (!role) return reply.code(403).send({ error: 'invalid_facility_key' });
    const rows = pool ? (await pool.query(
      'SELECT id, title, sf_code, frequency, assignee_name AS assignee FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY id',
      [scope.workspaceId, scope.projectId]))[0] : (req.facilityCards || []);
    const cards = filterCardsForRole(rows, role, req.query?.volunteer || null);
    return reply.send({
      buildingName: page.building_name,
      themeKey: page.theme_key,
      role,
      cards,
    });
  });

  app.post('/facility/p/:slug/report-issue', async (req, reply) => {
    const scope = pool ? requireScope(getScope, req, reply) : getScope(req);
    if (pool && !scope) return;
    const page = await gStore.getFacilityBySlug(req.params.slug, scope ?? {});
    if (!page) return reply.code(404).send({ error: 'facility_not_found' });
    const role = resolveFacilityAccessRole(page, req.body?.key || req.query?.key);
    if (!role) return reply.code(403).send({ error: 'invalid_facility_key' });
    if (req.body?.photos?.length) return reply.code(400).send({ error: 'use_photos_tab' });
    const issue = await gStore.reportIssue({
      workspaceId: page.workspace_id,
      projectId: page.project_id,
      reporterName: req.body?.reporterName,
      notesText: req.body?.notesText,
      photos: [],
    });
    return reply.code(201).send({ issue });
  });

  // --- PACK H: CRR 2048 (Ship Dark) ---
  app.post('/api/closure/crr2048/storm-receipts', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const { propertyId, stormEventKey, summary } = req.body || {};
    const receipt = await hStore.createStormReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      propertyId: Number(propertyId), stormEventKey, summary,
    });
    return reply.code(201).send({ receipt, liveMode: crrLive });
  });

  app.post('/api/closure/crr2048/leak-detective', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const report = buildLeakDetectiveReport(req.body || {});
    return reply.send({ report, liveMode: crrLive });
  });

  // --- PACK I: SEO Action Queue + Link Repository + Role EOS + 13-Week Forecast ---
  app.post('/api/closure/ops/seo-queue', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const { actionType, pageUrl, queryText, diagnosisText, draftFixText } = req.body || {};
    const item = await iStore.enqueueSeoAction({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId || 0,
      actionType, pageUrl, queryText, diagnosisText, draftFixText,
    });
    return reply.code(201).send({ item });
  });

  app.post('/api/closure/ops/seo-queue/:actionId/approve', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const approved = await iStore.approveSeoActionDraft({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actionId: req.params.actionId,
    });
    if (!approved) return reply.code(404).send({ error: 'not_found' });
    return reply.send({ item: approved });
  });

  app.get('/api/closure/ops/cfo-forecast', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    if (!requireMoney(scope, reply)) return;
    const settings = await assumptions(scope);
    const report = await forecast(scope, {
      today: businessDay().date, assumptions: { ...settings, horizon_weeks: 13 },
    });
    // Keep integer cents exact at the JSON boundary, including balances beyond Number.MAX_SAFE_INTEGER.
    const weekly = report.weekly.map(row => ({
      from: row.from, to: row.to, opening_cents: String(row.opening_cents),
      inflow_cents: String(row.inflow_cents), outflow_cents: String(row.outflow_cents),
      net_cents: String(row.net_cents), closing_cents: String(row.closing_cents),
    }));
    return reply.send({ forecast: { source: 'Books', asOf: report.today, assumptions: report.assumptions, weekly } });
  });

  return { dStore, eStore, fStore, gStore, hStore, iStore };
}
