// Guarded ROS plugin for the 2029 Field-to-Search & Agentic Hub (SEO_FIELD_2029).
// Flag-gated: returns 404 while SEO_FIELD_2029 is off. Uses the exact same engine
// (src/seo/field-seo-2029.js) as Classic /seo/field-2029.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { config } from '../config.js';
import { can } from '../security.js';
import {
  ALLOWED_UNITS,
  mineFieldEstimateEvidence,
  mineCityWorkProof,
  listEvidenceSnapshots,
  listCityProofs,
  approveEvidenceSnapshot,
  archiveEvidenceSnapshot,
  approveCityProof,
  archiveCityProof,
  pushEvidenceDraftToWordPress,
  saveAgenticSettings,
  attributionReport2029,
  agenticReadinessAudit,
} from '../seo/field-seo-2029.js';

export function registerFieldSeo2029RosRoutes(app, store) {
  async function guard(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.seo?.field2029) return reply.code(404).send({ error: 'not_found' });
    if (req.query?.project && req.query.project !== String(req.packScope.projectId)) {
      return reply.code(404).send({ error: 'project_not_found' });
    }
  }

  async function renderPage(req, reply, flash = '', error = '') {
    const projectId = req.packScope.projectId;
    const scope = {
      workspaceId: req.packScope.workspaceId,
      projectId,
      userId: req.auth?.user?.id ?? null,
      role: req.auth?.user?.role || 'member',
    };
    const settings = await store.getSettingsData({ projectId });
    const project = settings?.project || { id: projectId, name: '', domain: '' };
    const shell = buildRosNativeShellLocals(req, settings, {
      projectId,
      classicHref: `/seo/field-2029?project=${projectId}`,
      backHref: `/ros/grow?project=${projectId}`,
      backLabel: 'Grow',
    });
    const [audit, rawSnapshots, cityProofs, attribution] = await Promise.all([
      agenticReadinessAudit(scope, { project, appUrl: config.appUrl }),
      listEvidenceSnapshots(scope),
      listCityProofs(scope),
      attributionReport2029(scope, { from: req.query?.from || '', to: req.query?.to || '', basis: req.query?.basis || 'accrual' }),
    ]);
    const moneyVisible = ['owner', 'admin'].includes(scope.role) || can(req.auth, 'money.view');
    const snapshots = moneyVisible
      ? rawSnapshots
      : rawSnapshots.map((s) => (s.status === 'approved' ? s : { ...s, q1_unit_cents: null, median_unit_cents: null, q3_unit_cents: null }));
    return reply.view('ros/page-grow-field-2029.ejs', {
      ...shell,
      projectId,
      project,
      audit,
      snapshots,
      cityProofs,
      attribution,
      units: ALLOWED_UNITS,
      isAdmin: ['owner', 'admin'].includes(scope.role),
      moneyVisible,
      flash,
      error,
    });
  }

  app.get('/ros/grow/field-2029', { preHandler: guard }, async (req, reply) => renderPage(req, reply));

  app.post('/ros/grow/field-2029', { preHandler: guard }, async (req, reply) => {
    const projectId = req.packScope.projectId;
    const scope = {
      workspaceId: req.packScope.workspaceId,
      projectId,
      userId: req.auth?.user?.id ?? null,
      role: req.auth?.user?.role || 'member',
    };
    const settings = await store.getSettingsData({ projectId });
    const domain = settings?.project?.domain || '';
    const projectName = settings?.project?.name || '';
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = String(body.action || '');
    try {
      if (action === 'mine-evidence') {
        const res = await mineFieldEstimateEvidence(scope, body, { projectDomain: domain, projectName, appUrl: config.appUrl });
        return renderPage(req, reply, res.ok ? 'Evidence snapshot mined from locked estimates.' : '', res.ok ? '' : res.message);
      }
      if (action === 'approve-snapshot') {
        await approveEvidenceSnapshot(scope, body);
        return renderPage(req, reply, 'Snapshot approved for public agent discovery.');
      }
      if (action === 'archive-snapshot') {
        await archiveEvidenceSnapshot(scope, body);
        return renderPage(req, reply, 'Snapshot archived.');
      }
      if (action === 'mine-city-proof') {
        const res = await mineCityWorkProof(scope, body);
        return renderPage(req, reply, res.ok ? 'City work proof pack mined from active jobs.' : '', res.ok ? '' : res.message);
      }
      if (action === 'approve-city-proof') {
        await approveCityProof(scope, body);
        return renderPage(req, reply, 'City work proof pack approved for public discovery.');
      }
      if (action === 'archive-city-proof') {
        await archiveCityProof(scope, body);
        return renderPage(req, reply, 'City work proof pack archived.');
      }
      if (action === 'push-wp-draft') {
        const res = await pushEvidenceDraftToWordPress(scope, body, { appUrl: config.appUrl });
        return renderPage(req, reply, res.ok ? res.message : '', res.ok ? '' : res.message);
      }
      if (action === 'save-agentic-settings') {
        await saveAgenticSettings(scope, body, { projectDomain: domain, appUrl: config.appUrl });
        return renderPage(req, reply, 'Agent discovery settings saved.');
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode || 400);
      return renderPage(req, reply, '', e.message);
    }
  });
}
