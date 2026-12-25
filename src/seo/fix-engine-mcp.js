/**
 * Dual Human + AI Agent MCP Tool Layer for RankHub SEO Fix Engine (Wave 2).
 *
 * Exposes 7 canonical MCP tools backed by the exact same engine used by the ROS UI:
 * 1. seo.run_audit
 * 2. seo.generate_fix_plan
 * 3. seo.preview_fix_plan
 * 4. seo.apply_fix_plan
 * 5. seo.verify_fix_plan
 * 6. seo.one_button_run
 * 7. seo.approve_flywheel_draft
 */
import { getAdapter } from './adapters/index.js';
import { buildLlmsTxt, buildServiceCityDraft } from './geo-factory.js';
import { buildJobFlywheelPack } from './job-flywheel.js';
import { verifyLiveTargets } from './live-verifier.js';
import { runOneButtonSeoFix } from './one-button-runner.js';

export const SEO_FIX_ENGINE_MCP_TOOLS = [
  {
    name: 'seo.run_audit',
    description: 'Run live SEO, GEO, and schema checks against target URLs for a scoped project.',
    input_schema: { required: ['workspace_id', 'project_id', 'targets'] },
  },
  {
    name: 'seo.generate_fix_plan',
    description: 'Generate prioritized SEO, AI SEO (GEO), Service x City, and Job-to-SEO Flywheel drafts.',
    input_schema: { required: ['workspace_id', 'project_id'] },
  },
  {
    name: 'seo.preview_fix_plan',
    description: 'Run a zero-write dry-run diff preview across all actions in a fix plan.',
    input_schema: { required: ['workspace_id', 'project_id', 'actions'] },
  },
  {
    name: 'seo.apply_fix_plan',
    description: 'Apply approved fix plan actions through the configured adapter (enforces Ship Dark + rollback snapshot).',
    input_schema: { required: ['workspace_id', 'project_id', 'connection', 'actions', 'confirm_apply'] },
  },
  {
    name: 'seo.verify_fix_plan',
    description: 'Verify live HTTP status, redirects, titles, og:image, /llms.txt, and JSON-LD after push.',
    input_schema: { required: ['workspace_id', 'project_id', 'targets'] },
  },
  {
    name: 'seo.one_button_run',
    description: 'Execute the complete end-to-end Draft -> Preview -> Controlled Apply -> Live Verify pipeline in one call.',
    input_schema: { required: ['workspace_id', 'project_id'] },
  },
  {
    name: 'seo.approve_flywheel_draft',
    description: 'Approve a persisted Job-to-SEO flywheel draft (blocks wp_job_log if real photos are missing).',
    input_schema: { required: ['workspace_id', 'project_id', 'draft_id'] },
  },
];

function assertScope(args = {}) {
  const workspaceId = Number(args.workspace_id || 0);
  const projectId = Number(args.project_id || 0);
  if (!workspaceId || !projectId) {
    const err = new Error('project_required');
    err.statusCode = 400;
    throw err;
  }
  return { workspace_id: workspaceId, project_id: projectId };
}

export function createSeoFixEngineMcpHandler({ fetchImpl = globalThis.fetch, env = process.env, store = null } = {}) {
  async function invoke(toolName, args = {}) {
    const scope = assertScope(args);

    switch (toolName) {
      case 'seo.run_audit': {
        const targets = Array.isArray(args.targets) ? args.targets : [];
        const report = await verifyLiveTargets(targets, { fetchImpl });
        return { ok: true, tool: toolName, ...scope, report };
      }

      case 'seo.generate_fix_plan': {
        const llmsTxt = args.brand ? buildLlmsTxt(args.brand) : null;
        const servicePages = Array.isArray(args.service_city_specs)
          ? args.service_city_specs.map((spec) => buildServiceCityDraft({ ...(args.brand || {}), ...spec }))
          : [];
        const flywheel = args.job
          ? buildJobFlywheelPack({
              ...scope,
              job: args.job,
              photos: args.photos || [],
              brand: args.brand || {},
            })
          : null;
        if (store && flywheel) {
          await store.saveJobFlywheelPack(flywheel);
        }
        return {
          ok: true,
          tool: toolName,
          ...scope,
          mode: 'draft',
          llms_txt: llmsTxt,
          service_city_drafts: servicePages,
          job_flywheel: flywheel,
        };
      }

      case 'seo.preview_fix_plan': {
        const adapter = getAdapter(args.adapter_type || args.connection?.adapter_type || 'wordpress_rest', {
          fetchImpl,
          env,
        });
        const actions = Array.isArray(args.actions) ? args.actions : [];
        const previews = actions.map((action) => adapter.previewAction(action, args.connection || {}));
        return { ok: true, tool: toolName, ...scope, mode: 'dry_run', previews };
      }

      case 'seo.apply_fix_plan': {
        if (args.confirm_apply !== true) {
          return {
            ok: false,
            tool: toolName,
            ...scope,
            error: 'confirm_apply_required',
          };
        }
        const adapter = getAdapter(args.adapter_type || args.connection?.adapter_type || 'wordpress_rest', {
          fetchImpl,
          env,
        });
        const actions = Array.isArray(args.actions) ? args.actions : [];
        const results = [];
        for (const action of actions) {
          results.push(await adapter.applyAction(action, args.connection || {}, { mode: 'apply' }));
        }
        const appliedCount = results.filter((r) => r.applied).length;
        const blockedCount = results.filter((r) => r.error === 'ship_dark_push_disabled').length;
        return {
          ok: blockedCount === 0 && results.every((r) => r.ok),
          tool: toolName,
          ...scope,
          applied_count: appliedCount,
          blocked_count: blockedCount,
          results,
        };
      }

      case 'seo.verify_fix_plan': {
        const targets = Array.isArray(args.targets) ? args.targets : [];
        const verification = await verifyLiveTargets(targets, { fetchImpl });
        return { ok: verification.overall_status === 'pass', tool: toolName, ...scope, verification };
      }

      case 'seo.one_button_run': {
        const result = await runOneButtonSeoFix(
          { ...args, ...scope, triggered_by: args.triggered_by || 'ai_agent' },
          { fetchImpl, env, store },
        );
        return { tool: toolName, ...result };
      }

      case 'seo.approve_flywheel_draft': {
        if (!store) {
          const err = new Error('store_not_configured');
          err.statusCode = 503;
          throw err;
        }
        const approved = await store.approveFlywheelDraft({
          ...scope,
          draft_id: args.draft_id,
          approved_by: args.approved_by || null,
        });
        return { tool: toolName, ...scope, ...approved };
      }

      default: {
        const err = new Error(`unknown_mcp_tool:${toolName}`);
        err.statusCode = 404;
        throw err;
      }
    }
  }

  return {
    tools: SEO_FIX_ENGINE_MCP_TOOLS,
    invoke,
  };
}
