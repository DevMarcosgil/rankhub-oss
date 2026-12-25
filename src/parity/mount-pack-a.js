/**
 * Pack A — Single Fastify Route Mounter
 *
 * Mount contract:
 *   mountPackA(app, { getScope, store, env })
 *
 *   getScope(req) -> { workspaceId, projectId, canMoney } | null
 *     - null / missing workspaceId -> 401 unauthorized
 *     - missing canMoney on money routes -> 403 forbidden
 *     - cross-workspace lookup -> 404 not_found
 *
 *   store -> the async store surface below. Defaults to the in-memory
 *     factory (tests); src/app.js passes createMariaDBPackAStore()
 *     (src/parity/pack-a-store.js, migrations 650–653).
 *
 * Every outbound send/sync/publish surface ships dark (flag defaults OFF).
 */

import * as bluebeam from './pack-a-bluebeam-engine.js';
import * as lanes from './pack-a-lanes-engine.js';

export function createInMemoryPackAStore() {
  let nextId = 1;
  const takeoffDocs = [];
  const takeoffScales = [];
  const takeoffMarkups = [];
  const hubTokens = [];
  const crmSurfaces = [];
  const financialSummaries = [];
  const cotalityScopes = [];
  const seoReports = [];
  const gbpSyncRecords = [];
  const roofrAssets = [];
  const inScope = (row, scope) => row.workspaceId === scope.workspaceId && row.projectId === scope.projectId;
  return {
    async insertTakeoffDocument(doc) {
      const row = { id: nextId++, ...doc };
      takeoffDocs.push(row);
      return row;
    },
    async getTakeoffDocument(scope, id) {
      return takeoffDocs.find((d) => d.id === id && inScope(d, scope)) || null;
    },
    async insertTakeoffScale(scale) {
      const row = { id: nextId++, ...scale };
      takeoffScales.push(row);
      return row;
    },
    async listTakeoffScales(scope, documentId) {
      return takeoffScales.filter((s) => s.documentId === documentId && inScope(s, scope));
    },
    async insertTakeoffMarkup(markup) {
      const row = { id: nextId++, ...markup };
      takeoffMarkups.push(row);
      return row;
    },
    async listTakeoffMarkups(scope, documentId) {
      return takeoffMarkups.filter((m) => m.documentId === documentId && inScope(m, scope) && !m.isDeleted);
    },
    async insertClientHubToken(record) {
      const row = { id: nextId++, ...record };
      hubTokens.push(row);
      return row;
    },
    async insertFinancialSummary(row) {
      const stored = { id: nextId++, ...row };
      financialSummaries.push(stored);
      return stored;
    },
    async insertCotalityScope(row) {
      const stored = { id: nextId++, ...row };
      cotalityScopes.push(stored);
      return stored;
    },
    async insertCrmSurface(row) {
      const stored = { id: nextId++, ...row };
      crmSurfaces.push(stored);
      return stored;
    },
    async insertSeoReport(row) {
      const stored = { id: nextId++, ...row };
      seoReports.push(stored);
      return stored;
    },
    async insertGbpSyncRecord(row) {
      const stored = { id: nextId++, ...row };
      gbpSyncRecords.push(stored);
      return stored;
    },
    async insertRoofrAsset(row) {
      const stored = { id: nextId++, ...row };
      roofrAssets.push(stored);
      return stored;
    }
  };
}

function requireScope(getScope, req, reply, { money = false } = {}) {
  const scope = typeof getScope === 'function' ? getScope(req) : null;
  if (!scope || !scope.workspaceId || !scope.projectId) {
    reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  if (money && !scope.canMoney) {
    reply.code(403).send({ error: 'forbidden_money_view_required' });
    return null;
  }
  return scope;
}

export function mountPackA(app, { getScope, store = createInMemoryPackAStore(), env = process.env } = {}) {
  // --- Bluebeam Takeoff & Markup Routes ---
  app.post('/api/pack-a/takeoff/documents', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const doc = await store.insertTakeoffDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      jobId: body.jobId || null,
      title: String(body.title || 'Untitled Takeoff'),
      docKind: String(body.docKind || 'pdf'),
      pageCount: Math.max(1, parseInt(body.pageCount, 10) || 1),
      layers: Array.isArray(body.layers) ? body.layers : ['Default']
    });
    reply.code(201).send({ ok: true, document: doc });
  });

  app.get('/api/pack-a/takeoff/documents/:id', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const id = Number(req.params.id);
    const doc = await store.getTakeoffDocument(scope, id);
    if (!doc) return reply.code(404).send({ error: 'not_found' });
    const scales = await store.listTakeoffScales(scope, id);
    const markups = await store.listTakeoffMarkups(scope, id);
    reply.send({
      ok: true,
      document: doc,
      scales,
      markups,
      summaryBySubject: bluebeam.summarizeMeasurementsBySubject(markups)
    });
  });

  app.post('/api/pack-a/takeoff/documents/:id/scales', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const id = Number(req.params.id);
    const doc = await store.getTakeoffDocument(scope, id);
    if (!doc) return reply.code(404).send({ error: 'not_found' });
    const body = req.body || {};
    const calibrated = body.mode === 'two_point'
      ? bluebeam.calibrateTwoPointScale(body)
      : bluebeam.calibrateTypedScale(body);
    const scale = await store.insertTakeoffScale({ workspaceId: scope.workspaceId, projectId: scope.projectId, documentId: id, ...calibrated });
    reply.code(201).send({ ok: true, scale });
  });

  app.post('/api/pack-a/takeoff/documents/:id/markups', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const id = Number(req.params.id);
    const doc = await store.getTakeoffDocument(scope, id);
    if (!doc) return reply.code(404).send({ error: 'not_found' });
    const body = req.body || {};
    const markup = await store.insertTakeoffMarkup({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      documentId: id,
      pageNumber: Math.max(1, parseInt(body.pageNumber, 10) || 1),
      layerName: body.layerName || 'Default',
      markupType: bluebeam.VALID_MARKUP_TYPES.includes(body.markupType) ? body.markupType : 'polygon',
      subject: String(body.subject || 'Markup'),
      label: body.label || null,
      unit: body.unit || null,
      measuredValue: body.measuredValue != null ? Number(body.measuredValue) : null,
      slopedValue: body.slopedValue != null ? Number(body.slopedValue) : null,
      countValue: body.countValue != null ? parseInt(body.countValue, 10) : null,
      statusValue: body.statusValue || 'open',
      isDeleted: false
    });
    reply.code(201).send({ ok: true, markup });
  });

  app.get('/api/pack-a/takeoff/documents/:id/export', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const id = Number(req.params.id);
    const doc = await store.getTakeoffDocument(scope, id);
    if (!doc) return reply.code(404).send({ error: 'not_found' });
    const markups = await store.listTakeoffMarkups(scope, id);
    const format = String((req.query && req.query.format) || 'csv').toLowerCase();
    if (format === 'xml') {
      return reply.send({ ok: true, format: 'xml', content: bluebeam.exportTakeoffXml(doc.title, markups) });
    }
    return reply.send({ ok: true, format: 'csv', content: bluebeam.exportTakeoffCsv(markups) });
  });

  // --- Jobber Lane: Booking, Client Hub, Quote Follow-up (Draft-Only) ---
  app.post('/api/pack-a/jobber/client-hub/tokens', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const { rawToken, record } = lanes.createClientHubTokenRecord({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      customerId: Number(body.customerId || 0),
      scope: body.scope
    });
    await store.insertClientHubToken(record);
    reply.code(201).send({
      ok: true,
      token: rawToken,
      publicEnabled: lanes.isFlagEnabled('PACK_A_CLIENT_HUB_PUBLIC', env),
      contactLine: lanes.CUSTOMER_CONTACT_LINE
    });
  });

  app.post('/api/pack-a/jobber/quote-followups/draft', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const draft = lanes.buildQuoteFollowupDraft(req.body || {});
    reply.code(201).send({
      ok: true,
      draft,
      sendGateEnabled: lanes.isFlagEnabled('PACK_A_QUOTE_FOLLOWUP_SEND', env)
    });
  });

  // --- Money-Gated Routes (JobNimbus Financial Summary + Cotality S8-S12 Scopes) ---
  app.post('/api/pack-a/money/financial-summary', async (req, reply) => {
    const scope = requireScope(getScope, req, reply, { money: true });
    if (!scope) return;
    const summary = lanes.computeFinancialSummaryCents(req.body || {});
    const row = await store.insertFinancialSummary({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      jobId: Number((req.body && req.body.jobId) || 0),
      ...summary
    });
    reply.code(201).send({ ok: true, summary: row });
  });

  app.post('/api/pack-a/money/cotality/scopes', async (req, reply) => {
    const scope = requireScope(getScope, req, reply, { money: true });
    if (!scope) return;
    try {
      const built = lanes.buildCotalityScope(req.body || {});
      const row = await store.insertCotalityScope({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...built });
      reply.code(201).send({ ok: true, scope: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  // --- GoHighLevel, Semrush, CompanyCam, Roofr Draft/Config Surfaces ---
  app.post('/api/pack-a/crm/surfaces', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const row = await store.insertCrmSurface({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      lane: String(body.lane || 'gohighlevel'),
      surfaceType: String(body.surfaceType || 'pipeline'),
      title: String(body.title || 'Untitled Surface'),
      status: 'draft',
      sendEnabled: false,
      config: body.config || {}
    });
    reply.code(201).send({ ok: true, surface: row, ghlSendingEnabled: lanes.isFlagEnabled('PACK_A_GHL_SENDING', env) });
  });

  app.post('/api/pack-a/seo/reports', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const report = lanes.normalizeDataForSeoReport(req.body || {});
    const row = await store.insertSeoReport({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...report });
    reply.code(201).send({ ok: true, report: row });
  });

  app.post('/api/pack-a/companycam/gbp-sync/check', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const result = lanes.detectGbpSyncConflicts(body.localProfile, body.remoteProfile);
    const row = await store.insertGbpSyncRecord(
      { workspaceId: scope.workspaceId, projectId: scope.projectId, ...result },
      { localProfile: body.localProfile ?? null, remoteProfile: body.remoteProfile ?? null }
    );
    reply.code(201).send({ ok: true, check: row, liveSyncFlag: lanes.isFlagEnabled('PACK_A_GBP_TWO_WAY_SYNC', env) });
  });

  app.post('/api/pack-a/roofr/assets', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const row = await store.insertRoofrAsset({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      assetKind: String(body.assetKind || 'work_order_draft'),
      title: String(body.title || 'Untitled Asset'),
      payload: body.payload || {},
      status: 'draft',
      emailSendEnabled: lanes.isFlagEnabled('PACK_A_ROOFR_WO_EMAIL_SEND', env)
    });
    reply.code(201).send({ ok: true, asset: row });
  });

  return { store };
}
