// src/next-wave/mount-5pack.js — Single-call Fastify mounter for all 5 Next-Wave tracks
// (Migrations 642–645). Ship Dark by default: zero outbound sends, zero live bureau calls,
// zero invented prices, and money.view gating on financial endpoints.

import { buildDiligencePacket, saveDiligenceSnapshot } from '../books/diligence-room.js';
import { buildGbbPresentationCards, savePricebookPackage } from '../field/pricebook-gbb.js';
import { buildOwnerStatement, buildLeaseRenewalQueue, saveOwnerStatement } from '../pm/owner-statements.js';
import { propertyContext, visibleBuilding } from '../pm/operations-access.js';
import { createScreeningRequest } from '../pm/tenant-screening-adapter.js';
import { generateFacilityStarterPack, saveFacilityStarterPack } from '../clay/facility-starter-pack.js';
import { buildIosRuntimeBootstrap } from '../ios/build5-manifest.js';

export const NEXT_WAVE_ROUTES = Object.freeze([
  'POST /api/books/diligence/snapshot',
  'POST /api/field/pricebook/gbb',
  'POST /api/pm/owner-statement/build',
  'POST /api/pm/lease-renewals/preview',
  'POST /pm/screening/request',
  'POST /clay/facility-pack/create',
  'GET /api/ios/bootstrap',
]);

function defaultScope(req) {
  return {
    workspaceId: Number(req.workspaceId ?? req.user?.workspace_id ?? req.session?.workspace_id ?? 0),
    projectId: Number(req.projectId ?? req.user?.project_id ?? req.session?.project_id ?? 0),
    userId: req.user?.id ? Number(req.user.id) : null,
    canViewMoney: Boolean(req.canViewMoney ?? req.user?.can_view_money ?? true),
  };
}

/**
 * Mounts all 5 Next-Wave RankHub packs onto an existing Fastify instance.
 */
export function mountNextWave5Pack(app, { getScope = defaultScope } = {}) {
  if (!app || typeof app.post !== 'function' || typeof app.get !== 'function') {
    throw new TypeError('mountNextWave5Pack requires a Fastify-compatible app instance');
  }

  // Track 1: Exit / PE Diligence Room snapshot (money.view gated)
  app.post('/api/books/diligence/snapshot', async (req, reply) => {
    const scope = getScope(req);
    if (!scope.canViewMoney) return reply.code(403).send({ error: 'money.view permission required' });
    const packet = buildDiligencePacket(req.body || {});
    const saved = await saveDiligenceSnapshot(scope, packet, { label: req.body?.label });
    return reply.send({ ok: true, ...saved, packet });
  });

  // Track 2: ServiceTitan-grade Visual Pricebook & Good/Better/Best Builder
  app.post('/api/field/pricebook/gbb', async (req, reply) => {
    const scope = getScope(req);
    const body = req.body || {};
    if (Array.isArray(body.packages)) {
      return reply.send({ ok: true, cards: buildGbbPresentationCards(body.packages) });
    }
    const margin = await savePricebookPackage(scope, body);
    return reply.send({ ok: true, margin });
  });

  // Track 3a: PM Owner Statements & Trust Reconciliation (money.view gated)
  app.post('/api/pm/owner-statement/build', async (req, reply) => {
    const scope = getScope(req);
    const {rights}=await propertyContext(req,scope);
    const body=req.body||{};
    if (!rights.statements || (body.persist===true && !rights.saveStatement)) return reply.code(403).send({error:'Statement access required.'});
    if (body.persist!==undefined && typeof body.persist!=='boolean') return reply.code(400).send({error:'Choose whether to save the statement.'});
    const property=await visibleBuilding(scope,body.propertyId);
    const statement = buildOwnerStatement({...body,propertyId:property.id,propertyName:property.name});
    if (body.persist===true) {
      await saveOwnerStatement(scope, statement);
    }
    return reply.send({ ok: true, statement });
  });

  // Track 3b: PM Lease Renewal Queue preview
  app.post('/api/pm/lease-renewals/preview', async (req, reply) => {
    const body = req.body || {};
    const {rights}=await propertyContext(req,getScope(req));
    if(!rights.leases) return reply.code(403).send({error:'Lease access required.'});
    if(!Array.isArray(body.leases || []) || !Number.isInteger(body.windowDays??90) || (body.windowDays??90)<1 || (body.windowDays??90)>90)
      return reply.code(400).send({error:'Use a list of leases and a window of 1 to 90 days.'});
    const queue = buildLeaseRenewalQueue(body.leases || [], { windowDays: body.windowDays ?? 90 });
    return reply.send({ ok: true, ...queue });
  });

  // Track 3c: Ship-Dark Tenant Screening Request (draft-only, zero live bureau calls)
  app.post('/pm/screening/request', async (req, reply) => {
    const scope = getScope(req);
    const {rights}=await propertyContext(req,scope);
    if(!rights.editLeases) return reply.code(403).send({error:'Lease editing access required.'});
    const draft = await createScreeningRequest(scope, req.body || {});
    return reply.send({ ok: true, draft });
  });

  // Track 4: Brand-Neutral Facility / Church / HOA Maintenance Starter Pack
  app.post('/clay/facility-pack/create', async (req, reply) => {
    const scope = getScope(req);
    const body = req.body || {};
    const pack = body.preview_only
      ? generateFacilityStarterPack(body)
      : await saveFacilityStarterPack(scope, body);
    return reply.send({ ok: true, pack });
  });

  // Track 5: iOS Build 5+ Runtime Bootstrap
  app.get('/api/ios/bootstrap', async (req, reply) => {
    const q = req.query || {};
    const bootstrap = buildIosRuntimeBootstrap({
      qualityPreset: q.quality_preset || 'high',
      useVerticalAgentDomain: q.domain === 'verticalagent',
    });
    return reply.send({ ok: true, bootstrap });
  });

  return { mounted: NEXT_WAVE_ROUTES };
}
