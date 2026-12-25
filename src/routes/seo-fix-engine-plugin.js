// SEO Fix Engine routes (external pack 2026-12-09, adapted at intake): one-button
// SEO / AI-SEO (GEO) / GBP fix plans on top of the shipped audit + fixit lanes.
// Everything sits behind config.seo.fixEngine (SEO_FIX_ENGINE=1, default off):
// while the flag is off this plugin registers nothing, so the routes 404 and the
// MCP tools stay hidden (SEO_TOOL_FLAG in src/api/mcp-tools.js).
// Ship dark inside the engine too: the WordPress adapter is built disabled unless
// SEO_WP_PUSH_ENABLED=1, and no GBP adapter is registered (GBP actions skip with
// no_adapter_registered until a GBP connection exists). Dry-run is the default on
// every execute; a live apply requires the plan's approval token (stored hashed).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { currentUser } from '../auth.js';
import {
  compileFixActionsFromAudit,
  buildJobToSeoDraftBundle,
  WordPressRestAdapter,
  verifyFixActionLive,
  newApprovalToken,
  hashApprovalToken,
  approvalTokenMatches,
} from '../seo/fix-engine.js';

const asJson = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

function adaptersFor() {
  return {
    wordpress_rest: new WordPressRestAdapter({
      siteUrl: 'https://example.invalid', // per-project WP connection wiring lands with the push lane; adapter stays disabled until then
      username: '',
      appPassword: '',
      enabled: process.env.SEO_WP_PUSH_ENABLED === '1' && false, // hard dark: no live WP writes from this surface yet
    }),
    // wp_cli_ssh / gbp_api / static_git_pr / internal_draft: not registered — actions skip honestly.
  };
}

async function logExecution(scope, planId, mode, triggeredBy, totals, diff) {
  await q(
    `INSERT INTO seo_fix_executions (project_id, fix_plan_id, mode, triggered_by_type, triggered_by_id, actions_total, actions_succeeded, actions_failed, diff_summary_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [scope.projectId, planId, mode, triggeredBy.type, triggeredBy.id, totals.total, totals.succeeded, totals.failed, JSON.stringify(diff || {})],
  ).catch(() => {});
}

export function registerSeoFixEngineRoutes(instance, { adapters }) {
  // Generate a Fix Plan from audit issues (Human "Draft Fix Plan" OR AI seo_generate_fix_plan)
  instance.post('/api/seo/fix-plans/generate', async (req, reply) => {
    const scope = req.scope;
    if (!scope?.workspaceId || !scope?.projectId) return reply.code(400).send({ error: 'project_required' });
    const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]);
    if (!project) return reply.code(404).send({ error: 'project_not_found' });

    const { domain, issues = [], target_cities = [], default_og_image = '', triggered_by_type = 'human', triggered_by_id = null } = req.body || {};
    if (!domain) return reply.code(400).send({ error: 'domain_required' });

    const compiled = compileFixActionsFromAudit({ domain, issues, targetCities: target_cities, defaultOgImage: default_og_image });
    const approvalToken = newApprovalToken();

    const planResult = await q(
      `INSERT INTO seo_fix_plans (project_id, domain, title, status, triggered_by_type, triggered_by_id, target_cities_json, approval_token_hash)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
      [scope.projectId, domain, `SEO/GEO Fix Plan — ${domain}`, triggered_by_type === 'ai_agent' ? 'ai_agent' : 'human', triggered_by_id ? String(triggered_by_id) : null, JSON.stringify(target_cities), hashApprovalToken(approvalToken)],
    );
    const planId = planResult.insertId;

    for (const a of compiled) {
      await q(
        `INSERT INTO seo_fix_plan_actions (project_id, fix_plan_id, pillar, action_type, adapter, risk_tier, target_url, after_payload_json, verification_rule)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [scope.projectId, planId, a.pillar, a.action_type, a.adapter, a.risk_tier, a.target_url, JSON.stringify(a.after_payload_json), JSON.stringify(a.verification_rule)],
      );
    }

    return reply.code(201).send({ fix_plan_id: planId, project_id: scope.projectId, actions_count: compiled.length, approval_token: approvalToken, actions: compiled });
  });

  // Preview (dry-run) or Apply a Fix Plan. Dry-run is the default; a live apply
  // requires the plan's approval token.
  instance.post('/api/seo/fix-plans/:planId/execute', async (req, reply) => {
    const scope = req.scope;
    if (!scope?.workspaceId || !scope?.projectId) return reply.code(400).send({ error: 'project_required' });
    const planId = Number(req.params.planId);
    const dryRun = req.body?.dry_run !== false;
    const approvalToken = req.body?.approval_token || null;

    const plan = await one('SELECT * FROM seo_fix_plans WHERE id = ? AND project_id = ?', [planId, scope.projectId]);
    if (!plan) return reply.code(404).send({ error: 'fix_plan_not_found' });
    if (!dryRun && !approvalTokenMatches(approvalToken, plan.approval_token_hash)) {
      return reply.code(403).send({ error: 'valid_approval_token_required' });
    }

    const actions = await q('SELECT * FROM seo_fix_plan_actions WHERE fix_plan_id = ? AND project_id = ?', [planId, scope.projectId]);
    const results = [];
    let succeeded = 0;
    let failed = 0;
    for (const action of actions) {
      const adapter = adapters[action.adapter];
      let out;
      try {
        out = adapter
          ? await adapter.execute({ ...action, after_payload_json: asJson(action.after_payload_json, {}) }, { dryRun })
          : { status: 'skipped', reason: 'no_adapter_registered' };
      } catch (err) {
        out = { status: 'failed', error: String(err?.message || err) };
      }
      if (out.status === 'failed') failed += 1; else succeeded += 1;
      await q('UPDATE seo_fix_plan_actions SET status = ?, before_snapshot_json = ? WHERE id = ? AND project_id = ?',
        [out.status === 'dry_run_ok' ? 'dry_run_ok' : out.status, out.before_snapshot ? JSON.stringify(out.before_snapshot) : null, action.id, scope.projectId]).catch(() => {});
      results.push({ action_id: action.id, action_type: action.action_type, ...out });
    }

    await q('UPDATE seo_fix_plans SET status = ? WHERE id = ? AND project_id = ?',
      [dryRun ? 'dry_run_passed' : 'applied', planId, scope.projectId]).catch(() => {});
    await logExecution(scope, planId, dryRun ? 'dry_run' : 'apply',
      { type: req.body?.triggered_by_type === 'ai_agent' ? 'ai_agent' : 'human', id: req.body?.triggered_by_id ? String(req.body.triggered_by_id) : String(scope.userId) },
      { total: actions.length, succeeded, failed }, { results: results.map((r) => ({ action_id: r.action_id, status: r.status })) });

    return reply.send({ fix_plan_id: planId, dry_run: dryRun, results });
  });

  // Live-verify every action in the plan against its verification rule.
  instance.post('/api/seo/fix-plans/:planId/verify', async (req, reply) => {
    const scope = req.scope;
    if (!scope?.workspaceId || !scope?.projectId) return reply.code(400).send({ error: 'project_required' });
    const planId = Number(req.params.planId);
    const plan = await one('SELECT id FROM seo_fix_plans WHERE id = ? AND project_id = ?', [planId, scope.projectId]);
    if (!plan) return reply.code(404).send({ error: 'fix_plan_not_found' });

    const actions = await q('SELECT * FROM seo_fix_plan_actions WHERE fix_plan_id = ? AND project_id = ?', [planId, scope.projectId]);
    const checks = [];
    for (const action of actions) {
      const res = await verifyFixActionLive({ target_url: action.target_url, verification_rule: asJson(action.verification_rule, {}) });
      await q('UPDATE seo_fix_plan_actions SET status = ?, verification_result = ? WHERE id = ? AND project_id = ?',
        [res.passed ? 'verified' : action.status, JSON.stringify(res), action.id, scope.projectId]).catch(() => {});
      checks.push({ action_id: action.id, target_url: action.target_url, ...res });
    }
    const allPassed = checks.every((c) => c.passed);
    if (allPassed) await q("UPDATE seo_fix_plans SET status = 'verified', verified_at = NOW() WHERE id = ? AND project_id = ?", [planId, scope.projectId]).catch(() => {});
    await logExecution(scope, planId, 'verify',
      { type: req.body?.triggered_by_type === 'ai_agent' ? 'ai_agent' : 'human', id: req.body?.triggered_by_id ? String(req.body.triggered_by_id) : String(scope.userId) },
      { total: checks.length, succeeded: checks.filter((c) => c.passed).length, failed: checks.filter((c) => !c.passed).length }, {});
    return reply.send({ fix_plan_id: planId, verified: allPassed, checks });
  });

  // Job-to-SEO flywheel: draft bundle for a completed job (drafts only).
  instance.post('/api/seo/fix-plans/job-bundle', async (req, reply) => {
    const scope = req.scope;
    if (!scope?.workspaceId || !scope?.projectId) return reply.code(400).send({ error: 'project_required' });
    const project = await one('SELECT id, name, phone FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]);
    if (!project) return reply.code(404).send({ error: 'project_not_found' });
    const { job = {}, review_url = '' } = req.body || {};
    const bundle = buildJobToSeoDraftBundle({ project: { name: project.name, phone: project.phone || '' }, job, reviewUrl: review_url });
    return reply.send({ project_id: scope.projectId, bundle });
  });
}

export default async function seoFixEnginePlugin(app) {
  if (!config.seo.fixEngine) return; // SEO_FIX_ENGINE off: no routes, as if the engine were not installed
  await app.register(async (instance) => {
    instance.addHook('preHandler', async (req, reply) => {
      const auth = req.auth || await currentUser(req).catch(() => null);
      const user = auth?.user || auth; // currentUser returns { user, workspace, ... }; the row lives at .user
      if (!user) return reply.code(401).send({ error: 'Sign in required' });
      const projectId = Number(req.body?.project_id || req.query?.project || req.body?.project || 0) || null;
      req.scope = { workspaceId: user.workspace_id ?? user.workspaceId ?? auth?.workspace?.id ?? null, projectId, userId: user.id };
    });
    registerSeoFixEngineRoutes(instance, { adapters: adaptersFor() });
  });
}
