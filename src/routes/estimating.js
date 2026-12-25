// src/routes/estimating.js — the one plain route of the estimating lane: the estimate as an XML file in the Cotality Estimate
// import vocabulary (src/field/estimating-xml.js). Everything else about an estimate goes through the tool pages
// field/estimates and field/estimate (src/tools/field-estimating.js). Same scope rule as the measure PDF: the active
// project (?project, else the rh_project cookie, else the first project), jobs.view, and a job an assigned-only role may
// not see is a 404.
import { one } from '../db.js';
import { ownedProject } from '../connections.js';
import * as team from '../field/team.js';
import { estimateXmlFile, estimatePdfFile, estimateXlsxFile } from '../field/estimating.js';
import { catalogImageFile } from '../field/catalog.js';
import { estimatePacketFile } from '../field/estimate-packet.js';
import { estimateGlaFile } from '../field/estimate-gla.js';

import { buildClaimPacket, claimPacketChoices, readClaimPacketParts } from '../field/claim-packet.js';
import { drainRequest } from '../field/files.js';

const packetWorkspaces = new Set();

const FILES = {
  xml: { load: estimateXmlFile, type: 'application/xml; charset=utf-8', body: (f) => f.xml, label: 'Estimate XML' },
  pdf: { load: estimatePdfFile, type: 'application/pdf', body: (f) => f.bytes, label: 'Estimate PDF' },
  // The photo packet carries no money: jobs.view (the job check below) is enough.
  gla: { load: estimateGlaFile, type: 'application/pdf', body: (f) => f.bytes, label: 'Square footage report', noMoney: true },
  packet: { load: estimatePacketFile, type: 'application/pdf', body: (f) => f.bytes, label: 'Photo packet', noMoney: true },
  xlsx: { load: estimateXlsxFile, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: (f) => f.bytes, label: 'Estimate spreadsheet' },
};

export default async function estimatingRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.code(401).send({ error: 'authentication_required' }); };
  const send = (ext) => async (req, reply) => {
    const spec = FILES[ext];
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return reply.code(404).send({ error: 'not_found' });
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'not_found' });
    const row = await one('SELECT id, workspace_id, project_id, job_id FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [id, req.auth.workspace.id, project.id]);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id };
    if (!(await team.canSeeJob(scope, row.job_id))) return reply.code(404).send({ error: 'not_found' });
    if (!spec.noMoney && !(await team.can(scope, 'money.view'))) return reply.code(403).send(team.denied('money.view', spec.label));
    let f;
    try { f = await spec.load(scope, id, { compareId: req.query.compare }); } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
    reply.header('Content-Type', spec.type).header('Content-Disposition', `attachment; filename="${f.filename}"`).header('Cache-Control', 'private, no-store').header('X-Content-SHA256', f.sha256);
    return reply.send(spec.body(f));
  };
  const claimPacketContext = async (req, reply) => {
    const id = Number(req.params.id), pid = Number(req.query.project);
    const unavailable = () => reply.code(404).send({ error: 'not_found', message: 'Estimate not found.' });
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(pid) || pid < 1) return unavailable();
    const workspaceId = req.auth.workspace.id;
    const project = await ownedProject(workspaceId, pid).catch(() => null);
    if (!project || Number(project.id) !== pid) return unavailable();
    const scope = { workspaceId, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    const row = await one('SELECT e.id, e.job_id, e.name, e.revision FROM field_estimates e JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id WHERE e.id=? AND e.workspace_id=? AND e.project_id=? AND e.deleted_at IS NULL', [id, workspaceId, project.id]);
    if (!row || !(await team.canSeeJob(scope, row.job_id))) return unavailable();
    if (!(await team.can(scope, 'money.view'))) return reply.code(403).send(team.denied('money.view', 'Insurance packet'));
    return { scope, row, documents: await team.can(scope, 'documents.view') };
  };
  app.get('/field/estimate/:id/claim-packet', { preHandler: auth, config: { permission: 'read' } }, async (req, reply) => {
    const ctx = await claimPacketContext(req, reply);
    if (reply.sent) return;
    const choices = await claimPacketChoices(ctx.scope, ctx.row, ctx.documents);
    return reply.header('Cache-Control', 'private, no-store').view('tools/field-claim-packet.ejs', {
      title: 'Insurance packet', row: ctx.row, choices, pid: ctx.scope.projectId, canAddDocuments: ctx.documents, csrfToken: req.csrfToken,
    });
  });
  app.post('/field/estimate/:id/claim-packet.pdf', { preHandler: auth, config: { permission: 'read', rawMultipart: true } }, async (req, reply) => {
    const ctx = await claimPacketContext(req, reply);
    if (reply.sent) { drainRequest(req); return; }
    if (String(req.query.revision ?? '') !== String(ctx.row.revision)) {
      drainRequest(req);
      return reply.code(409).send({ error: 'estimate_changed', message: 'The estimate changed. Reload the packet builder and try again.' });
    }
    if (packetWorkspaces.size >= 3 || packetWorkspaces.has(ctx.scope.workspaceId)) {
      drainRequest(req);
      return reply.code(429).header('Retry-After', '10').send({ error: 'packet_busy', message: 'A packet is being built. Please try again in a moment.' });
    }
    packetWorkspaces.add(ctx.scope.workspaceId);
    // A slow or stalled upload must not reserve a workspace's packet slot indefinitely.
    const uploadTimer = setTimeout(() => req.raw.destroy(), 90_000);
    uploadTimer.unref();
    try {
      const parts = await readClaimPacketParts(req);
      clearTimeout(uploadTimer);
      const bytes = await buildClaimPacket(ctx.scope, ctx.row, parts, ctx.documents);
      return reply.type('application/pdf').header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename="Claim-packet-${ctx.row.id}.pdf"`).send(bytes);
    } catch (e) {
      if (e.claimPacket || e.crm) return reply.code(e.statusCode).send({ error: 'packet_unavailable', message: e.message });
      throw e;
    } finally { clearTimeout(uploadTimer); packetWorkspaces.delete(ctx.scope.workspaceId); }
  });
  app.get('/field/catalog-image/:id', { preHandler: auth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return reply.code(404).send({ error: 'not_found' });
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await team.can(scope, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Catalog image'));
    const file = await catalogImageFile(scope, id);
    if (!file) return reply.code(404).send({ error: 'not_found' });
    return reply.header('Content-Type', file.type).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(file.bytes);
  });
  app.get('/field/estimate/:id.xml', { preHandler: auth }, send('xml'));
  app.get('/field/estimate/:id.pdf', { preHandler: auth }, send('pdf'));
  app.get('/field/estimate/:id.xlsx', { preHandler: auth }, send('xlsx'));
  app.get('/field/estimate/:id/packet.pdf', { preHandler: auth }, send('packet'));
  app.get('/field/estimate/:id/gla.pdf', { preHandler: auth }, send('gla'));
}

