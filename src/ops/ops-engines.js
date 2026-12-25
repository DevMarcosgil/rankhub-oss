// Pack I — Ops Engines: SEO Action Queue, Own Link Repository, Role EOS Scorecards & Today Consoles.

export const PACK_I_FLAGS = Object.freeze({
  SEO_ACTION_AUTO_PUBLISH: false,
  LINK_SCAN_LIVE_ENABLED: false,
});

export const SEED_OWNED_DOMAINS = Object.freeze([
  'acmeroofing.example',
  'acmerepair.example',
  'acmefacilities.example',
  'acmelistings.example',
  'acmelistings.example',
]);

// 1. SEO Action Queue wiring (GA4 + GSC -> drafts only, nothing auto-publishes)
export function buildSeoActionQueue({ gscRows = [], gbpGaps = [], statOnlyPages = [] } = {}) {
  const actions = [];
  const queryMap = new Map();

  for (const row of gscRows) {
    const pos = Number(row.position || 0);
    const imp = Number(row.impressions || 0);
    const ctr = Number(row.ctr || 0);
    if (pos >= 4 && pos <= 20) {
      actions.push({
        action_type: 'striking_distance',
        page_url: row.page,
        query_text: row.query,
        diagnosis_text: `Position ${pos.toFixed(1)} with ${imp} impressions — within striking distance.`,
        draft_fix_text: `Draft on-page section & internal link strengthening for "${row.query}".`,
        status: 'draft',
        auto_publish: false,
      });
    }
    if (imp >= 200 && ctr < 0.02) {
      actions.push({
        action_type: 'low_ctr_meta_rewrite',
        page_url: row.page,
        query_text: row.query,
        diagnosis_text: `High impressions (${imp}) with ${(ctr * 100).toFixed(2)}% CTR.`,
        draft_fix_text: `Draft title and meta description rewrite targeting "${row.query}".`,
        status: 'draft',
        auto_publish: false,
      });
    }
    const qKey = String(row.query || '').toLowerCase();
    if (qKey) {
      const urls = queryMap.get(qKey) || new Set();
      urls.add(row.page);
      queryMap.set(qKey, urls);
    }
  }

  for (const [qKey, urls] of queryMap.entries()) {
    if (urls.size > 1) {
      actions.push({
        action_type: 'cannibalization_flag',
        page_url: Array.from(urls).join(', '),
        query_text: qKey,
        diagnosis_text: `${urls.size} pages competing for "${qKey}".`,
        draft_fix_text: 'Draft canonical/consolidation or internal-link hierarchy recommendation.',
        status: 'draft',
        auto_publish: false,
      });
    }
  }

  for (const gap of gbpGaps) {
    actions.push({
      action_type: 'gbp_gap',
      page_url: gap.profile_url || 'gbp',
      query_text: gap.field || '',
      diagnosis_text: gap.diagnosis || 'GBP profile field incomplete.',
      draft_fix_text: gap.draft_fix || 'Draft GBP update awaiting owner approval.',
      status: 'draft',
      auto_publish: false,
    });
  }

  // Stat-only page retrofit: stat -> diagnosis -> generated fix, or fold
  const retrofits = statOnlyPages.map((p) => ({
    page_url: p.page_url,
    action: p.has_diagnosis ? 'retrofit_stat_diagnosis_fix' : 'fold_into_parent',
    auto_publish: false,
  }));

  return { actions, retrofits, auto_publish: PACK_I_FLAGS.SEO_ACTION_AUTO_PUBLISH };
}

// 2. Own Link Repository (append-only scans, never wipe)
export function appendLinkScan(existingEdges = [], newEdges = [], scanRunId = 1) {
  const byKey = new Map(existingEdges.map((e) => [`${e.source_url}=>${e.target_url}`, { ...e }]));
  let appended = 0;
  for (const edge of newEdges) {
    const key = `${edge.source_url}=>${edge.target_url}`;
    if (byKey.has(key)) {
      const prev = byKey.get(key);
      prev.last_seen_at = edge.seen_at || new Date().toISOString();
      prev.status = 'active';
      byKey.set(key, prev);
    } else {
      byKey.set(key, {
        ...edge,
        scan_run_id: scanRunId,
        status: 'active',
        first_seen_at: edge.seen_at || new Date().toISOString(),
        last_seen_at: edge.seen_at || new Date().toISOString(),
      });
      appended += 1;
    }
  }
  const merged = Array.from(byKey.values());
  const domainCounts = {};
  for (const d of SEED_OWNED_DOMAINS) domainCounts[d] = 0;
  for (const e of merged) {
    for (const d of SEED_OWNED_DOMAINS) {
      if (String(e.target_url || '').includes(d)) domainCounts[d] += 1;
    }
  }
  return { edges: merged, appended, domain_counts: domainCounts, coverage_label: 'owned_repository_append_only' };
}

// 3. Role EOS Scorecards + Per-Role Today Consoles (9 roles, max 5 attention items, honest 13-week cash forecast gap)
export const EOS_ROLES = Object.freeze([
  'Owner',
  'CEO',
  'CFO',
  'CMO',
  'Accountant/Office Manager',
  'Foreman',
  'Salesman',
  'Sales Manager',
  'Production Manager',
]);

export function buildRoleTodayConsole({ role = 'Owner', attentionItems = [], metrics = {}, cashForecastSeries = null } = {}) {
  const validRole = EOS_ROLES.includes(role) ? role : 'Owner';
  const top5 = attentionItems.slice(0, 5);

  let scorecard = {};
  if (validRole === 'Owner') {
    scorecard = {
      revenue_booked_cents: metrics.revenue_booked_cents ?? null,
      gross_margin_pct: metrics.gross_margin_pct ?? null,
      cash_position_cents: metrics.cash_position_cents ?? null,
      ar_aging_cents: metrics.ar_aging_cents ?? null,
      jobs_sold: metrics.jobs_sold ?? null,
      jobs_completed: metrics.jobs_completed ?? null,
      contract_to_completion_days: metrics.contract_to_completion_days ?? null,
      five_star_review_pct: metrics.five_star_review_pct ?? null,
      leads_count: metrics.leads_count ?? null,
      close_rate_pct: metrics.close_rate_pct ?? null,
    };
  } else if (validRole === 'CFO') {
    const hasRealForecast = Array.isArray(cashForecastSeries) && cashForecastSeries.length > 0;
    scorecard = {
      cash_position_cents: metrics.cash_position_cents ?? null,
      thirteen_week_cash_forecast: hasRealForecast ? cashForecastSeries : null,
      thirteen_week_forecast_status: hasRealForecast ? 'computed_from_books' : 'empty_no_source_data',
      ar_aging_cents: metrics.ar_aging_cents ?? null,
      ap_aging_cents: metrics.ap_aging_cents ?? null,
      job_cost_variance_cents: metrics.job_cost_variance_cents ?? null,
      overhead_vs_plan_cents: metrics.overhead_vs_plan_cents ?? null,
    };
  } else if (validRole === 'CMO') {
    scorecard = {
      leads_by_source: metrics.leads_by_source ?? {},
      cost_per_lead_cents: metrics.cost_per_lead_cents ?? null,
      close_rate_by_source: metrics.close_rate_by_source ?? {},
      review_velocity_30d: metrics.review_velocity_30d ?? null,
      spend_vs_booked_revenue_cents: metrics.spend_vs_booked_revenue_cents ?? null,
    };
  } else if (validRole === 'Production Manager') {
    scorecard = {
      jobs_by_stage: metrics.jobs_by_stage ?? {},
      problem_jobs_count: metrics.problem_jobs_count ?? null,
      completions_count: metrics.completions_count ?? null,
      labor_vs_budget_cents: metrics.labor_vs_budget_cents ?? null,
    };
  } else {
    scorecard = { role: validRole, active_items: top5.length };
  }

  return { role: validRole, max_attention_items: 5, attention_items: top5, scorecard };
}
