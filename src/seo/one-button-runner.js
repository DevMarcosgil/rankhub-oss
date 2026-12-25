/**
 * One-Button End-to-End SEO + AI SEO (GEO) + GBP Runner (Wave 2).
 *
 * Single deterministic pipeline executed identically by:
 * - Human operator (1-tap ROS mobile sheet)
 * - AI Agent (MCP tool `seo.one_button_run`)
 *
 * Pipeline stages:
 * 1. Plan & Draft (GEO /llms.txt, Service x City pages, Job-to-SEO Flywheel drafts)
 * 2. Dry-Run Diff Preview (via pluggable site adapter)
 * 3. Controlled Apply with Rollback Snapshots (Ship Dark guarded)
 * 4. Post-Push Live Verification + IndexNow payload (Ship Dark guarded)
 */
import { getAdapter } from './adapters/index.js';
import { buildLlmsTxt, buildServiceCityDraft } from './geo-factory.js';
import { buildJobFlywheelPack } from './job-flywheel.js';
import { verifyLiveTargets } from './live-verifier.js';
import { buildStaticApplyBundle, submitIndexNow } from './indexing-and-export.js';

export async function runOneButtonSeoFix({
  workspace_id,
  project_id,
  mode = 'dry_run',
  confirm_apply = false,
  triggered_by = 'human',
  adapter_type = 'wordpress_rest',
  connection = {},
  brand = null,
  service_city_specs = [],
  actions = [],
  redirects = [],
  completed_job = null,
  photos = [],
  verify_targets = [],
  indexnow_key = '',
} = {}, { fetchImpl = globalThis.fetch, env = process.env, store = null } = {}) {
  const ws = Number(workspace_id || 0);
  const proj = Number(project_id || 0);
  if (!ws || !proj) {
    const err = new Error('project_required');
    err.statusCode = 400;
    throw err;
  }

  // Stage 1: Draft GEO + Service x City + Job Flywheel
  const llmsTxt = brand ? buildLlmsTxt(brand) : null;
  const serviceCityDrafts = Array.isArray(service_city_specs)
    ? service_city_specs.map((spec) => buildServiceCityDraft({ ...(brand || {}), ...spec }))
    : [];

  const flywheelPack = completed_job
    ? buildJobFlywheelPack({
        workspace_id: ws,
        project_id: proj,
        job: completed_job,
        photos,
        brand: brand || {},
      })
    : null;

  if (store && flywheelPack) {
    await store.saveJobFlywheelPack(flywheelPack);
  }

  // Combine explicit actions with drafted Service x City page upserts
  const allActions = [
    ...(Array.isArray(actions) ? actions : []),
    ...serviceCityDrafts.map((d) => ({
      action_type: 'upsert_page',
      title: d.h1,
      slug: d.slug,
      status: 'draft',
      content: d.direct_answer,
      meta: {
        rank_math_title: d.seo_title,
        rank_math_description: d.meta_description,
      },
    })),
  ];

  // Stage 2: Dry-Run Preview via Adapter
  const adapter = getAdapter(adapter_type || connection?.adapter_type || 'wordpress_rest', { fetchImpl, env });
  const previews = allActions.map((a) => adapter.previewAction(a, connection));

  // Stage 3: Controlled Apply (Ship Dark guarded)
  const applyResults = [];
  let applyBlockedReason = null;
  if (mode === 'apply') {
    if (confirm_apply !== true) {
      applyBlockedReason = 'confirm_apply_required';
    } else {
      for (const action of allActions) {
        applyResults.push(await adapter.applyAction(action, connection, { mode: 'apply' }));
      }
      if (applyResults.some((r) => r.error === 'ship_dark_push_disabled')) {
        applyBlockedReason = 'ship_dark_push_disabled';
      }
    }
  }

  // Stage 4: Export Bundle + Optional IndexNow + Live Verification
  const urlsToIndex = [
    ...(Array.isArray(verify_targets) ? verify_targets.map((t) => t.url).filter(Boolean) : []),
    ...applyResults.map((r) => r.external_url).filter(Boolean),
  ];
  const exportBundle = brand?.domain
    ? buildStaticApplyBundle({
        domain: brand.domain,
        llmsTxt: llmsTxt || '',
        redirects,
        urls: urlsToIndex,
        indexNowKey: indexnow_key,
      })
    : null;

  const indexNowResult = exportBundle?.indexnow_payload
    ? await submitIndexNow(exportBundle.indexnow_payload, { fetchImpl, env, mode })
    : null;

  const verification = Array.isArray(verify_targets) && verify_targets.length > 0
    ? await verifyLiveTargets(verify_targets, { fetchImpl })
    : null;

  if (store && verification) {
    for (const res of verification.results) {
      await store.saveVerificationRun({
        workspace_id: ws,
        project_id: proj,
        target_url: res.url,
        overall_status: res.ok ? 'pass' : 'fail',
        passed_count: res.passed_count,
        failed_count: res.failed_count,
        checks: res.checks,
        triggered_by,
      });
    }
  }

  return {
    ok: !applyBlockedReason && (!verification || verification.overall_status !== 'fail'),
    workspace_id: ws,
    project_id: proj,
    mode,
    triggered_by,
    adapter_type: adapter.type,
    summary: {
      service_city_drafts: serviceCityDrafts.length,
      flywheel_drafts: flywheelPack ? flywheelPack.drafts.length : 0,
      actions_previewed: previews.length,
      actions_applied: applyResults.filter((r) => r.applied).length,
      apply_blocked_reason: applyBlockedReason,
      verification_status: verification?.overall_status || 'skipped',
    },
    llms_txt: llmsTxt,
    service_city_drafts: serviceCityDrafts,
    flywheel_pack: flywheelPack,
    previews,
    apply_results: applyResults,
    export_bundle: exportBundle,
    indexnow: indexNowResult,
    verification,
  };
}
