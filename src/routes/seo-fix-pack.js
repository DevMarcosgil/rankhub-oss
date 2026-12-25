/**
 * Fastify Routes & MCP Tool Definitions for RankHub SEO Fix-Pack Runner.
 * Tenant-scoped by workspace_id + project_id; dry-run safe by default.
 */

import { runSeoAuditAndFixPack } from '../engines/seo-parity/report-runner.js';
import { submitIndexNow } from '../engines/seo-parity/indexnow.js';

export const SEO_FIX_PACK_MCP_TOOLS = [
  {
    name: 'seo_run_fix_pack',
    description:
      'Runs the full RankHub SEO parity analysis (full-depth SERP, issue ledger, Search Opportunities, auto-pairs, page plan, GA4 health, AI SoV) and returns 4 reports plus a gate-checked AI deploy manifest.',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'integer' },
        persist: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'seo_get_deploy_manifest',
    description:
      'Fetches the latest 05-agent-deploy-manifest.json for a project so an AI coding/ops agent can execute safe PR/draft fixes and flag owner-gated deploys.',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'integer' },
        gate_tier: { type: 'string', enum: ['all', 'auto_stage_pr', 'auto_stage_draft', 'requires_owner_approval'] },
      },
    },
  },
  {
    name: 'seo_mark_action_deployed',
    description:
      'Marks a manifest action as deployed, logs a publish timeline event, schedules a check_after outcome verification, and optionally pings IndexNow for changed URLs.',
    inputSchema: {
      type: 'object',
      required: ['project_id', 'action_id'],
      properties: {
        project_id: { type: 'integer' },
        action_id: { type: 'string' },
        deployed_urls: { type: 'array', items: { type: 'string' } },
        ping_indexnow: { type: 'boolean', default: false },
      },
    },
  },
];

/**
 * Registers Fastify routes with injected DB/snapshot store helpers so it drops
 * cleanly into RankHub's Fastify app with zero coupling.
 */
export function registerSeoFixPackRoutes(fastify, deps) {
  const { loadProjectSnapshot, saveBundle, getLatestBundle, recordDeployment, indexNowConfig } = deps;

  fastify.post('/api/seo/fix-pack/run', async (req, reply) => {
    const scope = req.scope; // { workspaceId, projectId, userId }
    if (!scope?.workspaceId || !scope?.projectId) {
      return reply.code(400).send({ error: 'Missing tenant scope (workspaceId, projectId)' });
    }

    const snapshot = await loadProjectSnapshot(scope);
    const bundle = runSeoAuditAndFixPack(snapshot);

    if (req.body?.persist && saveBundle) {
      await saveBundle(scope, bundle);
    }

    return reply.send({
      ok: true,
      project: snapshot.project,
      action_count: bundle.manifest.action_count,
      reports: Object.keys(bundle.markdown),
      manifest: bundle.manifest,
      json: bundle.json,
    });
  });

  fastify.get('/api/seo/fix-pack/latest', async (req, reply) => {
    const scope = req.scope;
    const latest = await getLatestBundle(scope);
    if (!latest) return reply.code(404).send({ error: 'No fix-pack run found for this project' });

    const tierFilter = req.query?.gate_tier;
    const actions =
      tierFilter && tierFilter !== 'all'
        ? latest.manifest.actions.filter((a) => a.gate_tier === tierFilter)
        : latest.manifest.actions;

    return reply.send({
      ok: true,
      manifest: { ...latest.manifest, actions, action_count: actions.length },
      markdown: latest.markdown,
    });
  });

  fastify.post('/api/seo/fix-pack/mark-deployed', async (req, reply) => {
    const scope = req.scope;
    const { action_id, deployed_urls = [], ping_indexnow = false, summary = '' } = req.body || {};
    if (!action_id) return reply.code(400).send({ error: 'Missing action_id' });

    let indexNowResult = null;
    if (ping_indexnow && deployed_urls.length && indexNowConfig) {
      const cfg = await indexNowConfig(scope);
      if (cfg?.host && cfg?.key) {
        indexNowResult = await submitIndexNow({
          host: cfg.host,
          key: cfg.key,
          keyLocation: cfg.keyLocation,
          urlList: deployed_urls,
        });
      }
    }

    const recorded = recordDeployment
      ? await recordDeployment(scope, { action_id, deployed_urls, summary, indexNowResult })
      : { action_id, recorded_at: new Date().toISOString() };

    return reply.send({ ok: true, recorded, indexNowResult });
  });
}
