/**
 * Daily Field Operations 200-Template Pack Helper & Idempotent Seeder
 * Extends shipped spines:
 *   - field_form_templates (Mig 493)
 *   - field_checklist_templates (Mig 088 / 522)
 *   - crm_estimate_templates (Mig 145)
 *   - field_catalog (Mig 092 / 381)
 */
import { DAILY_FORMS_50 } from './data/daily-forms-50.js';
import { DAILY_CHECKLISTS_50 } from './data/daily-checklists-50.js';
import { DAILY_PDFS_50 } from './data/daily-pdfs-50.js';
import { DAILY_CATALOG_50 } from './data/daily-catalog-50.js';

const WSG_RE = /white\s*services\s*group|\bwsg\b/i;
const PRICE_RE = /\$\s*\d+/;
const WARRANTY_RE = /\b\d{1,2}[\s-]?year\s+warrant/i;
const GAUGE_RE = /\b\d{2}[\s-]?(?:gauge|ga\.?)\b/i;
const CPS_FORBIDDEN_RE = /\b(licensed|24[\s-]?hour|24\/7|plumb\w*|drain\s*clean\w*|sewer|water\s+heater)\b/i;

export const DAILY_FIELD_TEMPLATES_200 = Object.freeze({
  pack_name: 'RankHub Daily Field Operations 200-Template Pack',
  counts: {
    field_forms: DAILY_FORMS_50.length,
    field_checklists: DAILY_CHECKLISTS_50.length,
    pdf_and_proposal_templates: DAILY_PDFS_50.length,
    daily_field_catalog_items: DAILY_CATALOG_50.length,
    total_templates: DAILY_FORMS_50.length + DAILY_CHECKLISTS_50.length + DAILY_PDFS_50.length + DAILY_CATALOG_50.length,
  },
  field_forms: DAILY_FORMS_50,
  field_checklists: DAILY_CHECKLISTS_50,
  pdf_and_proposal_templates: DAILY_PDFS_50,
  daily_field_catalog_items: DAILY_CATALOG_50,
});

export function loadDailyTemplatePack() {
  return DAILY_FIELD_TEMPLATES_200;
}

export function validateTemplatePackGuardrails(pack = loadDailyTemplatePack()) {
  const errors = [];
  if (!pack || typeof pack !== 'object') {
    return { ok: false, errors: ['Pack must be a non-null object'] };
  }
  const sections = [
    ['field_forms', 50],
    ['field_checklists', 50],
    ['pdf_and_proposal_templates', 50],
    ['daily_field_catalog_items', 50],
  ];
  for (const [key, expected] of sections) {
    const list = pack[key];
    if (!Array.isArray(list) || list.length !== expected) {
      errors.push(`${key} expected ${expected} items, got ${Array.isArray(list) ? list.length : 'non-array'}`);
    }
  }
  const serialized = JSON.stringify(pack);
  if (WSG_RE.test(serialized)) errors.push('WSG / Legacy Services Group reference found');
  if (PRICE_RE.test(serialized)) errors.push('Invented dollar price found');
  if (WARRANTY_RE.test(serialized)) errors.push('Hard-coded warranty years found');
  if (GAUGE_RE.test(serialized)) errors.push('Hard-coded metal gauge found');

  for (const [key] of sections) {
    for (const item of pack[key] || []) {
      if (item.brand_key === 'cps' && CPS_FORBIDDEN_RE.test(JSON.stringify(item))) {
        errors.push(`CPS guardrail violation in ${item.template_code || item.item_code}`);
      }
      if (key === 'daily_field_catalog_items') {
        if (item.cost_cents !== null || item.unit_price_cents !== null) {
          errors.push(`Catalog item ${item.item_code} must keep cost_cents and unit_price_cents NULL`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function filterTemplatesByBrand(brandKey = null, pack = loadDailyTemplatePack()) {
  const k = brandKey ? String(brandKey).trim().toLowerCase() : null;
  const match = (item) => !k || item.brand_key === k || item.brand_key === 'general';
  return {
    field_forms: pack.field_forms.filter(match),
    field_checklists: pack.field_checklists.filter(match),
    pdf_and_proposal_templates: pack.pdf_and_proposal_templates.filter(match),
    daily_field_catalog_items: pack.daily_field_catalog_items.filter(match),
  };
}

export function buildSeedPayloadsForProject({ workspaceId, projectId, brandKey = null } = {}) {
  if (!Number.isInteger(workspaceId) || workspaceId <= 0) {
    throw new Error('workspaceId (positive INT) is required');
  }
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new Error('projectId (positive INT) is required');
  }
  const filtered = filterTemplatesByBrand(brandKey);
  return {
    workspace_id: workspaceId,
    project_id: projectId,
    brand_key: brandKey || 'all',
    forms: filtered.field_forms.map((f) => ({
      workspace_id: workspaceId,
      project_id: projectId,
      code: f.template_code,
      title: f.title_en,
      title_es: f.title_es,
      status: 'draft',
      fields_json: JSON.stringify(f.fields),
    })),
    checklists: filtered.field_checklists.map((c) => ({
      workspace_id: workspaceId,
      project_id: projectId,
      code: c.template_code,
      title: c.title_en,
      title_es: c.title_es,
      status: 'draft',
      items_json: JSON.stringify(c.items),
    })),
    pdfs: filtered.pdf_and_proposal_templates.map((p) => ({
      workspace_id: workspaceId,
      project_id: projectId,
      code: p.template_code,
      doc_kind: p.doc_kind,
      title: p.title,
      status: 'draft',
      sections_json: JSON.stringify(p.sections),
    })),
    catalog_items: filtered.daily_field_catalog_items.map((i) => ({
      workspace_id: workspaceId,
      project_id: projectId,
      code: i.item_code,
      category: i.category,
      name: i.name,
      unit: i.unit,
      cost_cents: null,
      unit_price_cents: null,
      scope_text: i.scope_text,
    })),
  };
}
