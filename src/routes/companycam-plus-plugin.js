// src/routes/companycam-plus-plugin.js
// Ship Dark Fastify plugin for CompanyCam Upgrade features (Waves 1–5).
// Dormant by default; activate only when FIELD_COMPANYCAM_PLUS=1.
// Node 22 ESM, zero external deps.

import { STARTER_CHECKLIST_TEMPLATES, evaluateChecklistCompletion } from '../field/companycam-checklists.js';
import { suggestBeforeAfterPairs, buildComparisonCardModel } from '../field/companycam-before-after.js';
import { buildEvidenceStampData, renderEvidenceStampSvg } from '../field/companycam-evidence-stamp.js';
import { validateBulkPhotoAction } from '../field/companycam-bulk-and-search.js';

export async function companyCamPlusPlugin(app, opts = {}) {
  const enabled = opts.enabled ?? process.env.FIELD_COMPANYCAM_PLUS === '1';
  if (!enabled) return;

  const getScope = opts.getScope || ((req) => req.scope || null);

  app.get('/field/companycam-plus/checklists/templates', async (req, reply) => {
    const scope = await getScope(req);
    if (!scope?.workspaceId) return reply.code(401).send({ error: 'unauthorized' });
    return { ok: true, templates: STARTER_CHECKLIST_TEMPLATES };
  });

  app.post('/field/companycam-plus/checklists/evaluate', async (req, reply) => {
    const scope = await getScope(req);
    if (!scope?.workspaceId) return reply.code(401).send({ error: 'unauthorized' });
    const body = req.body || {};
    const evaluation = evaluateChecklistCompletion(body.items || [], body.linkedPhotosByItemKey || {});
    return { ok: true, evaluation };
  });

  app.post('/field/companycam-plus/before-after/suggest', async (req, reply) => {
    const scope = await getScope(req);
    if (!scope?.workspaceId) return reply.code(401).send({ error: 'unauthorized' });
    const body = req.body || {};
    const scopedPhotos = (Array.isArray(body.photos) ? body.photos : []).filter(
      (p) => !p?.workspace_id || Number(p.workspace_id) === Number(scope.workspaceId),
    );
    const pairs = suggestBeforeAfterPairs(scopedPhotos, {
      maxDistanceMeters: Number(body.maxDistanceMeters || 35),
    });
    return { ok: true, pairs };
  });

  app.post('/field/companycam-plus/before-after/card', async (req, reply) => {
    const scope = await getScope(req);
    if (!scope?.workspaceId) return reply.code(401).send({ error: 'unauthorized' });
    const res = buildComparisonCardModel(req.body || {});
    if (!res.ok) return reply.code(400).send(res);
    return res;
  });

  app.post('/field/companycam-plus/evidence-stamp', async (req, reply) => {
    const scope = await getScope(req);
    if (!scope?.workspaceId) return reply.code(401).send({ error: 'unauthorized' });
    const body = req.body || {};
    const stamp = buildEvidenceStampData({ ...body, workspaceId: scope.workspaceId });
    const svg = renderEvidenceStampSvg(stamp, { width: body.width, barHeight: body.barHeight });
    return { ok: true, stamp, svg };
  });

  app.post('/field/companycam-plus/bulk/validate', async (req, reply) => {
    const scope = await getScope(req);
    if (!scope?.workspaceId || !scope?.projectId) return reply.code(401).send({ error: 'unauthorized' });
    const res = validateBulkPhotoAction({
      ...(req.body || {}),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
    });
    if (!res.ok) return reply.code(res.status || 400).send(res);
    return res;
  });
}
