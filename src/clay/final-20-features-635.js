// Wave 635 v2: Final 20 Deferred Features from Wave 622 v2 + Dark External API Seams
// - Lien clocks: NO default statutory deadline; owner/jurisdiction days required or returns owner_config_required
// - Sub hidden-cost score: NO invented delay/CO weights; owner-configured weights required or returns null
// - CMA: Honestly labeled unweighted $/sqft estimate (is_adjusted_cma: false) with optional explicit comp adjustment_cents
// - Squeeze Page & QR Attribution: Explicitly labeled spec_only / print_spec_only

export function assertWave635Enabled(env = process.env) {
  if (String(env?.WAVE_635_ENABLED ?? '0') !== '1') {
    const err = new Error('wave_635_disabled');
    err.code = 'WAVE_635_DISABLED';
    throw err;
  }
}

export function computeTokenHint6(token) {
  if (!token || typeof token !== 'string') return null;
  const t = token.trim();
  return t.length >= 6 ? t.slice(-6) : null;
}

// 1. Open House Check-In & Follow-Up
export function buildOpenHouseSummary(visitors = [], env = process.env) {
  assertWave635Enabled(env);
  return {
    total_visitors: visitors.length,
    unrepresented_buyers: visitors.filter((v) => !v.has_agent).length,
    follow_up_drafts: visitors.map((v) => ({
      visitor_name: v.name,
      interest_level: v.interest_level || 'medium',
      interest_is_heuristic: !v.interest_level,
      status: 'draft_pending_approval',
    })),
  };
}

// 2. Unweighted $/sqft Estimate (with optional caller-supplied comp adjustments; honestly labeled)
export function computeUnweightedPpsfEstimate(comps = [], subjectSqft, env = process.env) {
  assertWave635Enabled(env);
  const valid = comps.filter((c) => Number.isInteger(c.sold_price_cents) && Number(c.sqft) > 0);
  if (valid.length === 0 || !Number(subjectSqft)) {
    return {
      estimated_price_cents: null,
      price_per_sqft_cents: null,
      comp_count: 0,
      is_adjusted_cma: false,
      estimation_method: 'unweighted_price_per_sqft_only',
    };
  }
  const hasExplicitAdjustments = valid.some((c) => Number.isInteger(c.adjustment_cents) && c.adjustment_cents !== 0);
  const avgPpsf = Math.round(
    valid.reduce((acc, c) => {
      const adjPrice = c.sold_price_cents + (Number.isInteger(c.adjustment_cents) ? c.adjustment_cents : 0);
      return acc + adjPrice / Number(c.sqft);
    }, 0) / valid.length
  );
  return {
    comp_count: valid.length,
    price_per_sqft_cents: avgPpsf,
    estimated_price_cents: avgPpsf * Number(subjectSqft),
    is_adjusted_cma: hasExplicitAdjustments,
    estimation_method: hasExplicitAdjustments ? 'caller_adjusted_price_per_sqft' : 'unweighted_price_per_sqft_only',
  };
}

// 3. Buyer Portal View-Model
export function buildBuyerPortalViewModel({ buyer_name, saved_listings = [], scheduled_tours = [], public_token = null } = {}, env = process.env) {
  assertWave635Enabled(env);
  return {
    buyer_name: buyer_name || 'Buyer',
    saved_count: saved_listings.length,
    upcoming_tours_count: scheduled_tours.length,
    saved_listings,
    scheduled_tours,
    token_hint: computeTokenHint6(public_token),
  };
}

// 4. Weekly Seller Report
export function buildWeeklySellerReport({ address_line, views = 0, showings = 0, feedback_notes = [] } = {}, env = process.env) {
  assertWave635Enabled(env);
  return {
    address_line,
    views,
    showings,
    feedback_count: feedback_notes.length,
    price_signal: showings >= 5 && views >= 200 ? 'strong_demand' : showings === 0 ? 'review_pricing_or_marketing' : 'steady',
    is_heuristic: true,
    heuristic_note: 'default_demand_thresholds_5_showings_200_views',
    status: 'draft_pending_approval',
  };
}

// 5. Squeeze Page Spec (honestly labeled spec_only — no standalone route or form handler yet)
export function buildSqueezePageSpec({ title, neighborhood, capture_fields = ['name', 'email', 'phone'], public_token = null } = {}, env = process.env) {
  assertWave635Enabled(env);
  return {
    spec_type: 'spec_only_no_route_yet',
    title,
    neighborhood,
    capture_fields,
    token_hint: computeTokenHint6(public_token),
    status: 'draft',
  };
}

// 6. Referral Tracker (owner-configured referral_bps or null)
export function computeReferralFee({ gross_commission_cents, referral_bps = null } = {}, env = process.env) {
  assertWave635Enabled(env);
  if (!Number.isInteger(gross_commission_cents) || !Number.isInteger(referral_bps)) {
    return { referral_fee_cents: null, status: 'owner_config_required' };
  }
  return {
    referral_fee_cents: Math.round((gross_commission_cents * referral_bps) / 10000),
    status: 'calculated',
  };
}

// 7. Launch Playbook
export function evaluateLaunchPlaybook(steps = [], env = process.env) {
  assertWave635Enabled(env);
  const completed = steps.filter((s) => s.completed).length;
  return {
    total_steps: steps.length,
    completed_steps: completed,
    ready_to_launch: steps.length > 0 && completed === steps.length,
  };
}

// 8. Agent License / CE / E&O Expiry
export function checkAgentComplianceExpiries(records = [], asOfDateIso = '2026-12-07', env = process.env) {
  assertWave635Enabled(env);
  const asOfMs = Date.parse(`${asOfDateIso}T00:00:00Z`);
  return records.map((r) => {
    const warningDays = Number.isInteger(r.warning_days) && r.warning_days > 0 ? r.warning_days : 30;
    const windowMs = warningDays * 24 * 60 * 60 * 1000;
    const expMs = r.expires_on ? Date.parse(`${r.expires_on}T00:00:00Z`) : NaN;
    let status = 'missing';
    if (Number.isFinite(expMs)) {
      if (expMs <= asOfMs) status = 'expired';
      else if (expMs - asOfMs <= windowMs) status = 'expiring_soon';
      else status = 'active';
    }
    return {
      kind: r.kind,
      expires_on: r.expires_on ?? null,
      status,
      warning_days_used: warningDays,
      is_heuristic: !Number.isInteger(r.warning_days) || r.warning_days <= 0,
    };
  });
}

// 9. Desk Fees Ledger
export function summarizeDeskFees(entries = [], env = process.env) {
  assertWave635Enabled(env);
  let totalBilledCents = 0;
  let totalPaidCents = 0;
  for (const e of entries) {
    if (Number.isInteger(e.billed_cents)) totalBilledCents += e.billed_cents;
    if (Number.isInteger(e.paid_cents)) totalPaidCents += e.paid_cents;
  }
  return {
    total_billed_cents: totalBilledCents,
    total_paid_cents: totalPaidCents,
    balance_due_cents: totalBilledCents - totalPaidCents,
  };
}

// 10. Recruiting Pipeline
export function summarizeRecruitingPipeline(candidates = [], env = process.env) {
  assertWave635Enabled(env);
  const byStage = {};
  for (const c of candidates) {
    const st = c.stage || 'lead';
    byStage[st] = (byStage[st] || 0) + 1;
  }
  return { total_candidates: candidates.length, by_stage: byStage };
}

// 11. Sign / Lockbox Custody (extends pm_keys Mig 221; never stores door/lockbox codes)
export function trackSignOrLockboxCustody(asset = {}, env = process.env) {
  assertWave635Enabled(env);
  return {
    asset_type: asset.asset_type || 'sign',
    asset_tag: asset.asset_tag,
    assigned_property_id: asset.property_id ?? null,
    custody_status: asset.returned_at ? 'in_warehouse' : 'deployed',
  };
}

// 12. Material Remnants Inventory
export function calculateRemnantValue(remnants = [], env = process.env) {
  assertWave635Enabled(env);
  return remnants.map((r) => ({
    sku: r.sku,
    qty_usable: Number(r.qty_usable || 0),
    unit_cost_cents: Number.isInteger(r.unit_cost_cents) ? r.unit_cost_cents : null,
    estimated_value_cents: Number.isInteger(r.unit_cost_cents) ? Math.round(r.unit_cost_cents * Number(r.qty_usable || 0)) : null,
  }));
}

// 13. Sub Hidden-Cost Scores (owner-configured delay/CO weights required; zero invented constants)
export function computeSubHiddenCostScore(subMetrics = {}, env = process.env) {
  assertWave635Enabled(env);
  const reworkCents = Number.isInteger(subMetrics.rework_cost_cents) ? subMetrics.rework_cost_cents : 0;
  const delayDays = Number(subMetrics.delay_days || 0);
  const coCount = Number(subMetrics.unapproved_co_count || 0);

  const hasDelayWeight = Number.isInteger(subMetrics.daily_delay_cost_cents);
  const hasCoWeight = Number.isInteger(subMetrics.co_admin_cost_cents);
  if ((delayDays > 0 && !hasDelayWeight) || (coCount > 0 && !hasCoWeight)) {
    return {
      supplier_id: subMetrics.supplier_id ?? null,
      rework_cost_cents: reworkCents,
      delay_days: delayDays,
      hidden_cost_index: null,
      status: 'owner_config_required',
    };
  }

  const delayWeight = hasDelayWeight ? subMetrics.daily_delay_cost_cents : 0;
  const coWeight = hasCoWeight ? subMetrics.co_admin_cost_cents : 0;
  return {
    supplier_id: subMetrics.supplier_id ?? null,
    rework_cost_cents: reworkCents,
    delay_days: delayDays,
    hidden_cost_index: reworkCents + delayDays * delayWeight + coCount * coWeight,
    status: 'calculated',
  };
}

// 14. Statutory Lien Clocks (NO default 75-day statutory deadline; owner/statutory notice days required)
export function evaluateLienClock(firstFurnishDateIso, stateNoticeDays = null, asOfDateIso = '2026-12-07', env = process.env) {
  assertWave635Enabled(env);
  if (!Number.isInteger(stateNoticeDays) || stateNoticeDays <= 0) {
    return {
      deadline_date: null,
      days_remaining: null,
      urgent: null,
      status: 'owner_config_required',
    };
  }
  const startMs = Date.parse(`${firstFurnishDateIso}T00:00:00Z`);
  const asOfMs = Date.parse(`${asOfDateIso}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(asOfMs)) throw new Error('invalid_lien_clock_date');
  const deadlineMs = startMs + stateNoticeDays * 86400000;
  const daysRemaining = Math.ceil((deadlineMs - asOfMs) / 86400000);
  return {
    deadline_date: new Date(deadlineMs).toISOString().slice(0, 10),
    days_remaining: daysRemaining,
    urgent: daysRemaining <= 14,
    status: 'calculated',
  };
}

// 15. Workers' Comp (WC) Audit Prep
export function computeWcAuditExposure(payrollByClass = [], env = process.env) {
  assertWave635Enabled(env);
  let totalWagesCents = 0;
  let estimatedPremiumCents = 0;
  let missingRateCount = 0;
  for (const row of payrollByClass) {
    if (!Number.isInteger(row.wages_cents)) continue;
    totalWagesCents += row.wages_cents;
    if (Number.isInteger(row.rate_per_100_cents)) {
      estimatedPremiumCents += Math.round((row.wages_cents / 10000) * row.rate_per_100_cents);
    } else {
      missingRateCount += 1;
    }
  }
  return {
    total_wages_cents: totalWagesCents,
    estimated_premium_cents: missingRateCount === 0 ? estimatedPremiumCents : null,
    missing_rate_count: missingRateCount,
  };
}

// 16. EBITDA Add-Backs (Diligence Room)
export function computeAdjustedEbitda(baseEbitdaCents, addBacks = [], env = process.env) {
  assertWave635Enabled(env);
  if (!Number.isInteger(baseEbitdaCents)) return { adjusted_ebitda_cents: null, add_backs_total_cents: 0 };
  const addBacksTotal = addBacks.reduce((sum, a) => sum + (Number.isInteger(a.amount_cents) ? a.amount_cents : 0), 0);
  return {
    base_ebitda_cents: baseEbitdaCents,
    add_backs_total_cents: addBacksTotal,
    adjusted_ebitda_cents: baseEbitdaCents + addBacksTotal,
  };
}

// 17. Hyperlocal SEO Page Draft
export function buildHyperlocalSeoPageDraft({ trade, city, state_code, neighborhood } = {}, env = process.env) {
  assertWave635Enabled(env);
  const slug = `/${String(trade || 'service').toLowerCase().replace(/\s+/g, '-')}-${String(city || 'city').toLowerCase().replace(/\s+/g, '-')}-${String(neighborhood || 'local').toLowerCase().replace(/\s+/g, '-')}`;
  return { slug, title: `${trade} in ${neighborhood}, ${city}, ${state_code}`, status: 'draft', auto_publish_enabled: 0 };
}

// 18. GBP Proof Pulse Draft
export function buildGbpProofPulseDraft({ city, service_name, after_photo_id } = {}, env = process.env) {
  assertWave635Enabled(env);
  return {
    summary: `Completed ${service_name} in ${city}.`,
    after_photo_id: after_photo_id ?? null,
    status: 'draft',
    auto_publish_enabled: 0,
  };
}

// 19. Review-to-Objection Tagging
export function tagReviewObjectionThemes(reviewText = '', env = process.env) {
  assertWave635Enabled(env);
  const t = String(reviewText || '').toLowerCase();
  const tags = [];
  if (/(on time|punctual|fast|quick|same day)/.test(t)) tags.push('speed_reliability');
  if (/(clean|neat|spotless|magnetic|swept)/.test(t)) tags.push('jobsite_cleanliness');
  if (/(price|fair|honest|transparent|no surprise)/.test(t)) tags.push('pricing_transparency');
  if (/(communicate|explained|photo|update)/.test(t)) tags.push('communication');
  return { tags };
}

// 20. QR Attribution Tracker (honestly labeled print_spec_only_no_qr_encoder)
export function buildQrAttributionRecord({ campaign_name, destination_url, token } = {}, env = process.env) {
  assertWave635Enabled(env);
  return {
    spec_type: 'print_spec_only_no_qr_encoder',
    campaign_name,
    destination_url,
    token_hint: computeTokenHint6(token),
    scan_count: 0,
  };
}

// Dark External API Seams (Law 5: Ship Dark, flags default 0)
export function checkDarkExternalSeams(env = process.env) {
  assertWave635Enabled(env);
  return {
    auto_campaign_send_enabled: String(env?.auto_campaign_send_enabled ?? '0') === '1',
    ach_payout_enabled: String(env?.ach_payout_enabled ?? '0') === '1',
    external_ai_enabled: String(env?.external_ai_enabled ?? '0') === '1',
    noaa_hail_feed_enabled: String(env?.noaa_hail_feed_enabled ?? '0') === '1',
  };
}
