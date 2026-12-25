// src/saas/onboarding-engine.js — Multi-tenant SaaS self-serve onboarding & entitlements.
// Law 1 & 4: Solo-simple by default, growth without migration, Ship Dark flags OFF.

import { q } from '../db.js';
import { fail, str } from '../crm/store.js';

export const PLAN_ENTITLEMENTS = Object.freeze({
  solo: {
    tier: 'solo',
    label: 'Solo Operator',
    max_seats: 1,
    max_branches: 1,
    features: ['field_core', 'books_core', 'crm_core', 'clay_starter_pack', 'mobile_390px'],
  },
  growth: {
    tier: 'growth',
    label: 'Growing Brand',
    max_seats: 15,
    max_branches: 3,
    features: ['field_core', 'books_core', 'crm_core', 'clay_starter_pack', 'mobile_390px', 'pricebook_gbb', 'aiseo_workbench', 'pm_owner_statements'],
  },
  enterprise: {
    tier: 'enterprise',
    label: 'Multi-Branch & Exit-Ready',
    max_seats: 250,
    max_branches: 50,
    features: ['field_core', 'books_core', 'crm_core', 'clay_starter_pack', 'mobile_390px', 'pricebook_gbb', 'aiseo_workbench', 'pm_owner_statements', 'enterprise_rollup', 'diligence_room'],
  },
});

export const INDUSTRY_PACKS = Object.freeze({
  solo_roofer: { key: 'solo_roofer', label: 'Roofing & Exterior Contractor', default_apps: ['field', 'crm', 'books', 'seo'], clay_pack: 'roofer_starter' },
  property_services: { key: 'property_services', label: 'Property & Commercial Maintenance', default_apps: ['field', 'crm', 'books'], clay_pack: 'property_services' },
  property_manager: { key: 'property_manager', label: 'Property Management & Rentals', default_apps: ['pm', 'books', 'crm', 'field'], clay_pack: 'pm_trust_pack' },
  realty_team: { key: 'realty_team', label: 'Real Estate & Brokerage Team', default_apps: ['crm', 'pm', 'seo', 'books'], clay_pack: 'realty_listing_pack' },
  facility_committee: { key: 'facility_committee', label: 'Facility / Church / HOA Maintenance', default_apps: ['field', 'pm', 'books'], clay_pack: 'facility_sf1_sf7' },
  multi_branch_enterprise: { key: 'multi_branch_enterprise', label: 'Multi-Branch Service Enterprise', default_apps: ['field', 'crm', 'books', 'pm', 'seo'], clay_pack: 'enterprise_rollup' },
});

export function buildOnboardingPlan({ companyName = '', planTier = 'solo', industryPack = 'solo_roofer', primaryDomain = '' } = {}) {
  const cleanCompany = str(companyName || '', 160).trim();
  if (!cleanCompany) fail(400, 'companyName is required');
  const plan = PLAN_ENTITLEMENTS[String(planTier || 'solo').toLowerCase()];
  if (!plan) fail(400, 'planTier must be solo, growth, or enterprise');
  const pack = INDUSTRY_PACKS[String(industryPack || 'solo_roofer').toLowerCase()];
  if (!pack) fail(400, 'Unsupported industryPack');

  return {
    company_name: cleanCompany,
    primary_domain: str(primaryDomain || '', 160).trim().toLowerCase(),
    plan,
    pack,
    ship_dark_defaults: {
      outbound_send_enabled: false,
      live_billing_enabled: false,
      live_screening_enabled: false,
    },
    day_one_checklist: [
      { key: 'brand_profile', label: 'Confirm company name, phone, and logo', done: true },
      { key: 'clay_pack', label: `Load ${pack.label} starter templates`, done: false },
      { key: 'pricebook', label: 'Enter owner-verified unit costs/prices (no defaults invented)', done: false },
      { key: 'team_hats', label: 'Set role hats (solo operator holds all hats day one)', done: false },
    ],
  };
}

export async function saveOnboardingSession(scope, input = {}) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  const plan = buildOnboardingPlan(input);
  await q(
    `INSERT INTO saas_onboarding_sessions
      (workspace_id, project_id, plan_tier, industry_pack, company_name, primary_domain, ship_dark_mode, checklist_json, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON DUPLICATE KEY UPDATE
       plan_tier=VALUES(plan_tier), industry_pack=VALUES(industry_pack),
       company_name=VALUES(company_name), primary_domain=VALUES(primary_domain),
       checklist_json=VALUES(checklist_json)`,
    [workspaceId, projectId, plan.plan.tier, plan.pack.key, plan.company_name, plan.primary_domain, JSON.stringify(plan), userId],
  );
  return plan;
}
