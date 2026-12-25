// Harness Stage 9 — Custody Export surface (flag HARNESS_CUSTODY_EXPORT,
// default off). The single action: GET the caller's whole workspace as one
// downloadable bundle (src/harness/custody-export.js). Scope resolves
// through ownerPageScope — a direct owner session only; API keys, delegated
// and impersonated auth never produce a scope, so they get the same 404 as
// the flag being off. Read-only: the handler only reads and sends.
import { harnessPage, ownerPageScope } from './harness-page.js';
import { config } from '../config.js';
import { buildCustodyExport } from '../harness/custody-export.js';

async function sendBundle(req, reply) {
  const scope = await ownerPageScope(req, config.harness?.custodyExport);
  if (!scope) return reply.code(404).send({ error: 'not_found' });
  try {
    const bundle = await buildCustodyExport(scope.workspaceId, { actor: { user_id: scope.userId } });
    const stamp = new Date().toISOString().slice(0, 10);
    return reply
      .header('content-disposition', `attachment; filename="rankhub-custody-workspace-${scope.workspaceId}-${stamp}.json"`)
      .type('application/json')
      .send(JSON.stringify(bundle, null, 2));
  } catch (e) {
    if (e.code === 'custody_export_disabled' || e.code === 'not_found') return reply.code(404).send({ error: 'not_found' });
    throw e;
  }
}

function renderCustodyCard(downloadHref) {
  return `<section class="rh-card"><h1>Workspace custody export</h1>
<p>Download this workspace's whole record as one bundle: jobs, the books summary, Brain documents with their provenance, and the harness package export. Read-only — exporting changes nothing.</p>
<p><a class="rh-button" href="${downloadHref}">Download the custody bundle</a></p></section>`;
}

export function registerHarnessCustodyClassicRoutes(app) {
  app.get('/harness/custody-export', async (req, reply) => sendBundle(req, reply));
  app.get('/harness/custody', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness?.custodyExport);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'Custody export', renderCustodyCard(`/harness/custody-export?project=${scope.projectId}`)));
  });
}

export function registerHarnessCustodyRosRoutes(app) {
  app.get('/ros/settings/harness/custody-export', async (req, reply) => sendBundle(req, reply));
  // A small landing page in the ROS settings style, so the action is
  // reachable by a human owner and not only by URL.
  app.get('/ros/settings/harness/custody', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness?.custodyExport);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'Custody export', renderCustodyCard(`/ros/settings/harness/custody-export?project=${scope.projectId}`), { ros: true }));
  });
}
