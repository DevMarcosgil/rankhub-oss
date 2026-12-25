/**
 * Automated SEO Audit-to-Fix-Pack Runner.
 * Runs all RankHub SEO Parity engines in one pass and produces:
 *   01-executive-summary.{md,json}
 *   02-technical-fix-pack.{md,json}
 *   03-content-growth-pack.{md,json}
 *   04-ai-visibility-and-local-pack.{md,json}
 *   05-agent-deploy-manifest.json  (gate-checked, AI-agent-ready fix/deploy queue)
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  extractFullSerpRows,
  computeCompetitorCurves,
  discoverCompetitors,
  normalizeDomain,
} from './serp-storage.js';
import { reconcileIssueState, computeIssueAgeDays } from './issue-ledger.js';
import {
  evaluateWorkOutcome,
  buildWorkItemFromIssue,
  buildWorkItemFromGap,
} from './work-outcomes.js';
import { buildWeeklyInsightFacts, renderWeeklyInsightText } from './timeline-insights.js';
import {
  generateAutoPageKeywordPairs,
  matchGapsToClosestPage,
  buildPagePlanFromClusters,
} from './auto-pairs-and-plan.js';
import { scoreSearchOpportunities } from './search-opportunities.js';
import { diffChangedUrls } from './indexnow.js';
import { evaluateGa4MeasurementHealth } from './audit-extras.js';
import { computeCrossBrandShareOfVoice } from './ai-sov.js';

/**
 * Classifies whether an AI agent may auto-stage/deploy a fix or must pause for owner approval.
 * Follows RankHub's reversible vs. irreversible gate doctrine.
 */
function classifyGate(actionType, severity) {
  if (actionType === 'disavow_submit' || actionType === 'delete_page' || actionType === 'live_publish') {
    return { tier: 'requires_owner_approval', reversible: false };
  }
  if (actionType === 'technical_fix' || actionType === 'onpage_optimize' || actionType === 'create_brief') {
    return { tier: severity === 'error' ? 'auto_stage_pr' : 'auto_stage_draft', reversible: true };
  }
  return { tier: 'requires_owner_approval', reversible: true };
}

/**
 * Runs the full SEO parity analysis over a project snapshot and generates
 * all 5 structured reports + the AI-agent deploy manifest.
 */
export function runSeoAuditAndFixPack(snapshot = {}, options = {}) {
  const generatedAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const project = snapshot.project || { id: 0, name: 'Unnamed Project', domain: 'example.com' };
  const domain = normalizeDomain(project.domain);
  const projectContext = snapshot.projectContext?.context || {
    brand_rules: [],
    positioning: '',
    goals: [],
  };

  // 1. M5 Full-Depth SERP processing, curves & competitor discovery
  const normalizedRuns = (snapshot.rankRuns || []).map((r) => ({
    date: r.date,
    keyword: r.keyword,
    serp_rows: r.serp_rows || extractFullSerpRows(r.rawItems || [], r.maxDepth || 100),
  }));
  const ownCurves = computeCompetitorCurves(normalizedRuns, domain);
  const latestCurve = ownCurves[ownCurves.length - 1] || null;
  const discoveredRivals = discoverCompetitors(normalizedRuns, { excludeDomain: domain, maxRank: 100, limit: 20 });

  // 2. M2 Persistent Issue Ledger reconciliation
  const issueRecon = reconcileIssueState(
    snapshot.priorIssueStates || [],
    snapshot.currentCrawlIssues || [],
    { crawlId: snapshot.crawlId || 1, crawledAt: generatedAt }
  );

  // 3. M3 Work Outcomes evaluation
  const evaluatedOutcomes = (snapshot.pendingWorkItems || []).map((item) => ({
    ...item,
    evaluation: evaluateWorkOutcome(item, item.current_metric_value, { now: generatedAt }),
  }));

  // 4. M13 Weekly Timeline & Insights
  const weekStart = snapshot.weekStart || generatedAt.slice(0, 10);
  const weeklyFacts = buildWeeklyInsightFacts({
    weekStart,
    rankMovers: snapshot.rankMovers || [],
    events: snapshot.timelineEvents || [],
    windowDays: 7,
  });
  const weeklyNarrative = renderWeeklyInsightText(weeklyFacts);

  // 5. open-seo Search Opportunities (0-100) + M7 Auto Page-Keyword Pairs + M4 Page Plan
  const opportunities = scoreSearchOpportunities(snapshot.gscPages || [], snapshot.ga4Pages || []);
  const openIssuesForPairs = issueRecon.nextStates.filter((s) => s.status === 'open' || s.status === 'regressed');
  const autoPairs = generateAutoPageKeywordPairs({
    trackedKeywords: snapshot.trackedKeywords || [],
    gscRows: snapshot.gscQueries || [],
    openCrawlIssues: openIssuesForPairs,
  });
  const gapMatches = matchGapsToClosestPage(snapshot.gapKeywords || [], snapshot.crawledPages || []);
  const pagePlan = buildPagePlanFromClusters(snapshot.keywordClusters || [], snapshot.crawledPages || []);

  // 6. GA4 Health + AI Share of Voice + IndexNow diff
  const ga4Health = evaluateGa4MeasurementHealth(snapshot.ga4HealthInput || { sessions28d: 0, keyEvents: [] });
  const aiSov = computeCrossBrandShareOfVoice(snapshot.aiResponses || [], snapshot.aiBrands || []);
  const indexNowLedger = new Map(Object.entries(snapshot.indexNowLedger || {}));
  const indexNowDiff = diffChangedUrls(snapshot.publishedUrls || [], indexNowLedger);

  // 7. Build Report Payloads
  const executiveReport = {
    report_type: 'executive_summary',
    generated_at: generatedAt,
    project,
    kpis: latestCurve,
    issue_counts: issueRecon.counts,
    ga4_health: { status: ga4Health.status, score: ga4Health.score },
    ai_sov_leader: aiSov.leaderboard[0] || null,
    weekly_facts: weeklyFacts,
    weekly_narrative: weeklyNarrative,
    outcomes_evaluated: evaluatedOutcomes.length,
    top_rivals_discovered: discoveredRivals.slice(0, 5),
  };

  const technicalFixPack = {
    report_type: 'technical_fix_pack',
    generated_at: generatedAt,
    project,
    counts: issueRecon.counts,
    active_issues: openIssuesForPairs.map((s) => ({
      ...s,
      age_days: computeIssueAgeDays(s.first_seen_at, generatedAt),
    })),
    tasks_to_create: issueRecon.tasksToCreate.map((t) => buildWorkItemFromIssue(t, { now: generatedAt })),
    tasks_to_close: issueRecon.tasksToClose,
    tasks_to_reopen: issueRecon.tasksToReopen,
    indexnow_changed_urls: indexNowDiff.changed,
    indexnow_rejected_urls: indexNowDiff.rejected,
  };

  const contentGrowthPack = {
    report_type: 'content_growth_pack',
    generated_at: generatedAt,
    project,
    search_opportunities: opportunities,
    auto_page_keyword_pairs: autoPairs,
    page_plan: pagePlan,
    gap_matches: gapMatches,
    gap_work_items: gapMatches.slice(0, 15).map((g) => buildWorkItemFromGap(g, { now: generatedAt })),
  };

  const aiAndLocalPack = {
    report_type: 'ai_visibility_and_local_pack',
    generated_at: generatedAt,
    project,
    ga4_health: ga4Health,
    ai_share_of_voice: aiSov,
    local_events: (snapshot.timelineEvents || []).filter((e) => e.location_id != null || e.kind === 'gbp' || e.kind === 'review'),
  };

  // 8. Build 05-agent-deploy-manifest.json (prioritized, gate-checked AI execution queue)
  const actions = [];
  let seq = 1;

  for (const iss of openIssuesForPairs) {
    const gate = classifyGate('technical_fix', iss.severity);
    actions.push({
      action_id: `ACT-${String(seq++).padStart(3, '0')}`,
      category: 'technical_seo',
      priority: iss.severity === 'error' ? 1 : 2,
      gate_tier: gate.tier,
      reversible: gate.reversible,
      status: iss.status,
      target_url: iss.url_key,
      rule_id: iss.rule_id,
      fix_brief: `Resolve ${iss.severity} "${iss.rule_id}" on ${iss.url_key} (status: ${iss.status}, regressed_count: ${iss.regressed_count || 0}).`,
      verification: `Re-crawl ${iss.url_key} and confirm rule "${iss.rule_id}" transitions to "fixed" in seo_issue_state.`,
      baseline_metric: { key: 'site_audit_errors', value: 1 },
      check_after_days: 7,
    });
  }

  for (const pair of autoPairs.slice(0, 10)) {
    const gate = classifyGate('onpage_optimize', 'warning');
    actions.push({
      action_id: `ACT-${String(seq++).padStart(3, '0')}`,
      category: 'onpage_content',
      priority: 2,
      gate_tier: gate.tier,
      reversible: gate.reversible,
      target_url: pair.url,
      target_keyword: pair.keyword,
      fix_brief: `Optimize ${pair.url} for "${pair.keyword}" (pos #${pair.position ?? 'n/a'}, source: ${pair.source}). Also resolve ${pair.open_crawl_issues.length} attached crawl issue(s).`,
      verification: `Track "${pair.keyword}" for 14-30 days; verify organic position improves and CTR rises in GSC.`,
      baseline_metric: { key: 'position', value: pair.position ?? 100 },
      check_after_days: 21,
    });
  }

  for (const planRow of pagePlan.slice(0, 10)) {
    const gate = classifyGate('create_brief', 'notice');
    actions.push({
      action_id: `ACT-${String(seq++).padStart(3, '0')}`,
      category: 'page_plan',
      priority: 3,
      gate_tier: gate.tier,
      reversible: gate.reversible,
      target_url: planRow.target_url,
      target_keyword: planRow.primary_keyword,
      action_kind: planRow.action_kind,
      fix_brief:
        planRow.action_kind === 'improve'
          ? `Expand existing page ${planRow.target_url} to cover cluster "${planRow.primary_keyword}" (${planRow.keywords.length} keywords).`
          : `Create new page brief for cluster "${planRow.primary_keyword}" (${planRow.keywords.length} keywords) and add to Rank Watch.`,
      verification: `Confirm page is published, indexed via GSC URL Inspection, and pinged via IndexNow.`,
      baseline_metric: { key: 'position', value: 100 },
      check_after_days: 30,
    });
  }

  if (ga4Health.status !== 'healthy') {
    actions.push({
      action_id: `ACT-${String(seq++).padStart(3, '0')}`,
      category: 'analytics_tracking',
      priority: 1,
      gate_tier: 'requires_owner_approval',
      reversible: true,
      target_url: `https://${domain}`,
      fix_brief: `Fix GA4 measurement health (score ${ga4Health.score}/100): ${ga4Health.findings.map((f) => f.message).join(' ')}`,
      verification: `Re-run GA4 measurement health check and confirm call/form key events fire.`,
      baseline_metric: { key: 'ga4_health_score', value: ga4Health.score },
      check_after_days: 7,
    });
  }

  actions.sort((a, b) => a.priority - b.priority);

  const deployManifest = {
    schema_version: '1.0.0',
    generated_at: generatedAt,
    project,
    brand_compliance_rails: projectContext.brand_rules || [],
    deploy_policy: {
      allow_auto_pr_stage: true,
      require_owner_approval_for_live_deploy: true,
      require_post_deploy_indexnow_ping: true,
    },
    indexnow_queue: indexNowDiff.changed.map((c) => c.url),
    action_count: actions.length,
    actions,
  };

  // 9. Render Human-Readable Markdown Reports
  const markdown = {
    '01-executive-summary.md': renderExecutiveMd(executiveReport),
    '02-technical-fix-pack.md': renderTechnicalMd(technicalFixPack),
    '03-content-growth-pack.md': renderContentMd(contentGrowthPack),
    '04-ai-visibility-and-local-pack.md': renderAiLocalMd(aiAndLocalPack),
  };

  const json = {
    '01-executive-summary.json': executiveReport,
    '02-technical-fix-pack.json': technicalFixPack,
    '03-content-growth-pack.json': contentGrowthPack,
    '04-ai-visibility-and-local-pack.json': aiAndLocalPack,
    '05-agent-deploy-manifest.json': deployManifest,
  };

  return { markdown, json, manifest: deployManifest };
}

function renderExecutiveMd(r) {
  const k = r.kpis || {};
  return [
    `# SEO Executive Summary — ${r.project.name} (${r.project.domain})`,
    `Generated: ${r.generated_at}`,
    '',
    '## Weekly Narrative',
    r.weekly_narrative,
    '',
    '## Core KPIs',
    `- **Organic Visibility:** ${k.organicVisibilityPct ?? 'n/a'}% | **Pack-Inclusive Visibility:** ${k.packInclusiveVisibilityPct ?? 'n/a'}%`,
    `- **Ranked Coverage:** ${k.coveragePct ?? 'n/a'}% (${k.rankedCount ?? 0}/${k.totalKeywords ?? 0} keywords) | **Avg Organic Position:** ${k.avgOrganicPosition ?? 'n/a'}`,
    `- **Issue Ledger:** ${r.issue_counts.opened} opened, ${r.issue_counts.stillOpen} still open, ${r.issue_counts.fixed} fixed, ${r.issue_counts.regressed} regressed`,
    `- **GA4 Measurement Health:** ${r.ga4_health.status} (${r.ga4_health.score}/100)`,
    '',
    '## Top Discovered Competitors (Depth 1-100)',
    ...(r.top_rivals_discovered.length
      ? r.top_rivals_discovered.map((c) => `- **${c.domain}** — ${c.keywordsMatched} matched keywords, avg rank #${c.avgRank}, best #${c.bestRank}`)
      : ['- None recorded in current rank runs.']),
  ].join('\n');
}

function renderTechnicalMd(r) {
  return [
    `# Technical SEO Fix Pack — ${r.project.name}`,
    `Generated: ${r.generated_at}`,
    '',
    `## Active Issues (${r.active_issues.length})`,
    ...(r.active_issues.length
      ? r.active_issues.map((i) => `- [${i.severity.toUpperCase()}] **${i.rule_id}** on \`${i.url_key}\` (status: ${i.status}, age: ${i.age_days}d)`)
      : ['- No active issues.']),
    '',
    '## Automated Task Lifecycle',
    `- **Create:** ${r.tasks_to_create.length} | **Auto-Close:** ${r.tasks_to_close.length} | **Reopen (Regressed):** ${r.tasks_to_reopen.length}`,
    '',
    `## IndexNow Queue (${r.indexnow_changed_urls.length} changed URLs ready to ping)`,
    ...(r.indexnow_changed_urls.length
      ? r.indexnow_changed_urls.map((u) => `- ${u.url}`)
      : ['- No changed URLs pending IndexNow submission.']),
  ].join('\n');
}

function renderContentMd(r) {
  return [
    `# Content & Growth Pack — ${r.project.name}`,
    `Generated: ${r.generated_at}`,
    '',
    '## Top Search Opportunities (0-100 Priority Score)',
    ...(r.search_opportunities.length
      ? r.search_opportunities.slice(0, 10).map((o) => `- **${o.opportunityScore}/100** \`${o.path}\` — ${o.impressions} impr, pos #${o.position}, ${o.keyEvents} key events`)
      : ['- No GSC + GA4 pages joined yet.']),
    '',
    '## Auto Page-Keyword Pairs (Positions 4-20 + Low-CTR)',
    ...(r.auto_page_keyword_pairs.length
      ? r.auto_page_keyword_pairs.slice(0, 10).map((p) => `- \`${p.url}\` -> **"${p.keyword}"** (pos #${p.position ?? 'n/a'}, ${p.open_crawl_issues.length} open crawl issues)`)
      : ['- No striking-distance pairs detected.']),
    '',
    '## Page Plan (Improve vs. Create)',
    ...(r.page_plan.length
      ? r.page_plan.map((p) => `- **${p.action_kind.toUpperCase()}** "${p.primary_keyword}" (${p.keywords.length} kw) -> ${p.target_url || 'NEW PAGE'}`)
      : ['- No clusters supplied.']),
  ].join('\n');
}

function renderAiLocalMd(r) {
  return [
    `# AI Visibility, Analytics & Local Pack — ${r.project.name}`,
    `Generated: ${r.generated_at}`,
    '',
    `## GA4 Measurement Health: ${r.ga4_health.status.toUpperCase()} (${r.ga4_health.score}/100)`,
    ...(r.ga4_health.findings.length
      ? r.ga4_health.findings.map((f) => `- [${f.severity.toUpperCase()}] ${f.message}`)
      : ['- All checks passed.']),
    '',
    `## Cross-Brand AI Share of Voice (${r.ai_share_of_voice.promptCount} prompts)`,
    ...(r.ai_share_of_voice.leaderboard.length
      ? r.ai_share_of_voice.leaderboard.map((b) => `- **${b.brand}** (${b.domain}): ${b.shareOfVoicePct}% SoV, ${b.promptCoveragePct}% prompt coverage, ${b.citedCount} citations`)
      : ['- No AI prompt responses supplied.']),
  ].join('\n');
}

/**
 * Materializes all 9 report & manifest files into outDir.
 */
export async function writeReportBundle(bundle, outDir) {
  await mkdir(outDir, { recursive: true });
  const written = [];

  for (const [name, content] of Object.entries(bundle.markdown)) {
    const filePath = path.join(outDir, name);
    await writeFile(filePath, content + '\n', 'utf8');
    written.push(filePath);
  }
  for (const [name, data] of Object.entries(bundle.json)) {
    const filePath = path.join(outDir, name);
    await writeFile(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    written.push(filePath);
  }
  return written;
}
