// Single Fastify mounter for Pack D (Vertical Agent Launch Buildables, Migrations 680-689).

import { trustPage } from './public-trust.js';
import { provisionHandler } from '../routes/agency-launch.js';
import { publicDocuments } from '../agency/trust.js';
import { config } from '../config.js';
import { isNative } from '../native.js';
import {
  TRUE_PLAN_BUNDLE,
  resolveLegacyAppGrants,
  runAiCostSafetyProofHarness,
  buildTelephonyChecklist,
} from './phase0-core.js';
import {
  buildContractorOnboardingFlow,
  createWorkLogEntry,
  buildWorkLogExport,
  buildJobBrief,
  buildRoofingShapedPack,
  buildBlueprintLandingModel,
  buildBusinessInABoxTemplates,
} from './phase1-pilot.js';
import {
  normalizeLearnCatalogBatch,
  evaluateLearnerProgression,
  verifyStartTrackExercise,
  createZettleNote,
  issueScopedMcpToken,
  buildExternalMcpServerRegistration,
  evaluateWorkshopPromotion,
  buildDiscussModeToolDraft,
  STARTER_FLOW_GALLERY,
  validateAutomationCanvas,
  createCodeLibraryEntry,
} from './phase2-college-workshop.js';
import {
  buildRebillDraftInvoice,
  buildTrustPackage,
} from './phase3-scale-trust.js';
import {
  appendWorkLogEntry,
  listWorkLogEntries,
  upsertLearnCatalogItems,
  listLearnCatalogItems,
  insertMcpToken,
  listMcpTokens,
  findMcpToken,
  revokeMcpToken,
  insertMcpExternalServer,
  listMcpExternalServers,
  getLatestMigrationNumber,
} from './pack-d-store.js';

export function mountPackD(app, { getScope, getHealthState } = {}) {
  const zettleStore = [];
  const codeLibraryStore = [];

  function requireScope(req, reply) {
    const scope = typeof getScope === 'function' ? getScope(req) : null;
    if (!scope || !scope.workspaceId) {
      reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return scope;
  }

  function requireMoney(scope, reply) {
    if (!scope.canMoney) {
      reply.code(403).send({ error: 'Money permission required' });
      return false;
    }
    return true;
  }

  // Append-only Work Log, persisted to va_work_log (migration 683).
  async function logWork(scope, fields) {
    return appendWorkLogEntry(
      createWorkLogEntry({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        ...fields,
      })
    );
  }

  // Public Blueprint Landing & Trust Status pages
  app.get('/verticalagent', renderVerticalLanding);

  if (config.publicTrustCenter) {
    app.get('/trust/terms', async (_req,reply) => trustPage('terms',reply));
    app.get('/trust/dpa', async (_req,reply) => trustPage('dpa',reply));
  }
  app.get('/trust', async (req, reply) => {
    if (config.publicTrustCenter) return trustPage('trust',reply);
    let health = null;
    try { health = typeof getHealthState === 'function' ? await getHealthState() : null; }
    catch { /* no health signal */ }
    let latestMigration = null;
    try {
      latestMigration = await getLatestMigrationNumber();
    } catch {
      latestMigration = null;
    }
    const trust = buildTrustPackage({ health, latestMigration });
    if (typeof reply.view === 'function') {
      const release = await publicDocuments(req.headers.host).catch(() => null);
      const model = { status_page: trust.status_page, name: release?.name || config.appName,
        documents: release?.documents || {}, unavailable: !release };
      if (req.headers.accept?.includes('application/json')) return reply.send(model);
      return reply.view('partials/pack-d-trust.ejs', { ...model, appName: model.name, title: 'Trust and status',
        brandStyle: '', customerDoc: true }, { layout: 'layout-public.ejs' });
    }
    return reply.code(200).send(trust);
  });

  // Phase 0 #1: One True Plan Bundle
  app.get('/api/launch/plans', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({
      workspace_id: scope.workspaceId,
      plans: TRUE_PLAN_BUNDLE,
      active_grants: resolveLegacyAppGrants(scope.planCode || 'free'),
    });
  });

  // Phase 0 #2: AI Cost Ledger & Safety Proof Harness (money.view 403-gated)
  app.get('/api/launch/ai-cost-ledger', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope || !requireMoney(scope, reply)) return;
    return reply.code(200).send({
      workspace_id: scope.workspaceId,
      proof: runAiCostSafetyProofHarness(scope.planCode || 'free'),
    });
  });

  // Phase 0 #3: Telephony Provisioning Checklist (Ship Dark)
  app.get('/api/launch/telephony-checklist', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({
      workspace_id: scope.workspaceId,
      checklist: buildTelephonyChecklist({}),
    });
  });

  // Phase 0 #4: Platform Super-Admin View (platform role required)
  app.get('/api/platform/super-admin/workspaces', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!req.auth) {
      return reply.code(403).send({ error: 'Platform administrator access required' });
    }
    const { platformLookup } = await import('../routes/platform.js');
    return platformLookup(req, reply);
  });

  // Phase 1 #5-10: Contractor Onboarding, Work Log, Job Brief, Roofing Pack, Business-in-a-Box
  app.post('/api/launch/contractor-onboarding', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const plan = buildContractorOnboardingFlow(req.body || {});
    await logWork(scope, {
      actorType: 'user',
      actorLabel: scope.userLabel || 'Owner',
      category: 'onboarding',
      summaryText: `Shaped starter workspace for ${plan.trade_label}`,
    });
    return reply.code(201).send(plan);
  });

  app.get('/api/launch/work-log', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const q = req.query || {};
    const items = await listWorkLogEntries({
      workspaceId: scope.workspaceId,
      actor: q.actor || '',
      day: q.day || '',
    });
    return reply.code(200).send({ workspace_id: scope.workspaceId, entries: items });
  });

  app.get('/api/launch/work-log/export', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const q = req.query || {};
    const items = await listWorkLogEntries({
      workspaceId: scope.workspaceId,
      actor: q.actor || '',
      day: q.day || '',
      limit: 5000,
    });
    const out = buildWorkLogExport(items, q.format || 'json');
    if (typeof reply.header === 'function') {
      reply.header('content-type', out.content_type);
      if (out.filename) reply.header('content-disposition', `attachment; filename="${out.filename}"`);
    }
    return reply.code(200).send(out.body);
  });

  app.post('/api/launch/job-brief', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(buildJobBrief(req.body || {}));
  });

  app.get('/api/launch/roofing-pack', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(buildRoofingShapedPack());
  });

  app.get('/api/launch/business-in-a-box', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({ drafts: buildBusinessInABoxTemplates() });
  });

  // Phase 2 #11-20: Learn, Progression, Zettle (tenant-isolated 404), MCP, Workshop, Flows, Canvas, Code Library
  app.post('/api/launch/learn/ingest', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const batch = normalizeLearnCatalogBatch((req.body && req.body.items) || [], scope.workspaceId);
    const stored = await upsertLearnCatalogItems(batch, scope.projectId);
    return reply.code(200).send({ ingested_count: stored, items: batch });
  });

  app.get('/api/launch/learn/shelf', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const items = await listLearnCatalogItems(scope.workspaceId);
    return reply.code(200).send({ workspace_id: scope.workspaceId, items });
  });

  app.post('/api/launch/learn/progression', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const body = req.body || {};
    return reply.code(200).send(evaluateLearnerProgression(body.catalog || [], body.completedKeys || []));
  });

  app.post('/api/launch/learn/verify-exercise', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(verifyStartTrackExercise(req.body || {}));
  });

  app.post('/api/launch/zettle/notes', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const note = createZettleNote({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      ...(req.body || {}),
    });
    const record = { id: zettleStore.length + 1, ...note };
    zettleStore.push(record);
    return reply.code(201).send(record);
  });

  app.get('/api/launch/zettle/notes/:id', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const id = Number(req.params && req.params.id);
    const found = zettleStore.find((n) => n.id === id && Number(n.workspace_id) === Number(scope.workspaceId));
    if (!found) return reply.code(404).send({ error: 'Note not found' });
    return reply.code(200).send(found);
  });

  app.post('/api/launch/mcp/tokens', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const issued = issueScopedMcpToken({
      workspaceId: scope.workspaceId,
      label: (req.body && req.body.label) || 'External AI',
      scopes: (req.body && req.body.scopes) || ['jobs:read'],
    });
    const stored = await insertMcpToken(issued.record, scope.projectId);
    await logWork(scope, {
      actorType: 'mcp',
      actorLabel: stored.token_label,
      category: 'mcp_token_issued',
      summaryText: `Issued scoped MCP token (${stored.scopes.join(', ')})`,
    });
    return reply.code(201).send({ raw_token: issued.raw_token, record: stored });
  });

  app.get('/api/launch/mcp/tokens', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const tokens = await listMcpTokens(scope.workspaceId);
    return reply.code(200).send({ workspace_id: scope.workspaceId, tokens });
  });

  app.post('/api/launch/mcp/tokens/:id/revoke', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const id = Number(req.params && req.params.id);
    const existing = await findMcpToken(scope.workspaceId, id);
    if (!existing) return reply.code(404).send({ error: 'Token not found' });
    const revoked = existing.revoked ? existing : await revokeMcpToken(scope.workspaceId, id);
    if (!existing.revoked) {
      await logWork(scope, {
        actorType: 'user',
        actorLabel: scope.userLabel || 'Owner',
        category: 'mcp_token_revoked',
        summaryText: `Revoked scoped MCP token "${revoked.token_label}" (${revoked.scopes.join(', ')})`,
      });
    }
    return reply.code(200).send({ record: revoked });
  });

  app.post('/api/launch/mcp/servers', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const body = req.body || {};
    const built = buildExternalMcpServerRegistration({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      serverName: body.server_name || body.serverName || body.name || '',
      endpointUrl: body.endpoint_url || body.endpointUrl || body.url || '',
      scopes: body.scopes || [],
    });
    if (!built.ok) return reply.code(built.statusCode).send({ error: built.error });
    const stored = await insertMcpExternalServer(built.record);
    await logWork(scope, {
      actorType: 'user',
      actorLabel: scope.userLabel || 'Owner',
      category: 'mcp_server_registered',
      summaryText: `Registered external MCP server "${stored.server_name}" (${stored.endpoint_url})`,
    });
    return reply.code(201).send({ record: stored });
  });

  app.get('/api/launch/mcp/servers', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const servers = await listMcpExternalServers(scope.workspaceId);
    return reply.code(200).send({ workspace_id: scope.workspaceId, servers });
  });

  app.post('/api/launch/workshop/discuss', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(201).send(buildDiscussModeToolDraft({ workspaceId: scope.workspaceId, ...(req.body || {}) }));
  });

  app.post('/api/launch/workshop/promote', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(evaluateWorkshopPromotion(req.body || {}));
  });

  app.get('/api/launch/flows/gallery', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({ flows: STARTER_FLOW_GALLERY });
  });

  app.post('/api/launch/flows/canvas/validate', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(validateAutomationCanvas(req.body || {}));
  });

  app.post('/api/launch/code-library', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const entry = createCodeLibraryEntry({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      ...(req.body || {}),
    });
    const record = { id: codeLibraryStore.length + 1, ...entry };
    codeLibraryStore.push(record);
    return reply.code(201).send(record);
  });

  // Phase 3 #21-22: Rebilling Draft (money.view 403-gated), Agency Self-Serve
  app.post('/api/launch/rebill/draft', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope || !requireMoney(scope, reply)) return;
    return reply.code(201).send(
      buildRebillDraftInvoice({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        ...(req.body || {}),
      })
    );
  });

  // The agency gate uses the actual signed-in owner and active plan. No scope aliases from the body.
  app.post('/api/launch/agency/child-workspaces', provisionHandler);

  return { pack: 'pack-d', mounted: true };
}

export async function renderVerticalLanding(req, reply) {
  const model = buildBlueprintLandingModel();
  if (config.verticalAgentLanding && typeof reply.view === 'function') {
    const native = isNative(req);
    const member = req.auth?.kind === 'session';
    const signup = !member && !native && config.signupEnabled;
    reply.header('Cache-Control', 'private, no-store');
    return reply.view('public/vertical-agent.ejs', {
      brand: model.brand_name, native, member, signup, hasProjects: !!req.landingHasProjects,
      // Dec 23, 2026 app-only model (display only — PLANS stays the billing
      // source): hosted $37/mo, bring your own AI. The Dec 22 free tier
      // display is held with the parked release.
      tiers: native ? [] : [
        { code: 'hosted', label: 'Hosted', price: 37, projects: 'All' },
      ],
    });
  }
  // The fallback fragment needs the public layout + its own stylesheet, or it
  // ships as a bare <section> with no document shell (crawl S3, Dec 20, 2026).
  if (typeof reply.view === 'function') return reply.view('partials/pack-d-landing.ejs', { ...model, title: 'HarnessBiz' }, { layout: 'layout-public.ejs' });
  return reply.code(200).send(model);
}
