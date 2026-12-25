// 1-Tap Daily Field Pack seeder — the DB side of ./daily-templates-seed.js.
// Writes buildSeedPayloadsForProject() payloads into the shipped tables,
// idempotently: a row whose name already exists in the project is skipped and
// counted as existing, so a second tap never duplicates the pack.
//   forms      -> field_form_templates + field_form_fields (labels as text fields)
//   checklists -> field_checklist_templates + field_checklist_template_items
//   pdfs       -> crm_estimate_templates (starter_key = pack code, sections as the overview)
//   catalog    -> field_catalog (cost_cents stays NULL, no price rows; pack code kept in sku)
import { q, one } from '../db.js';
import { buildSeedPayloadsForProject } from './daily-templates-seed.js';
import { upsertTemplate } from '../crm/estimate-templates.js';

const UNIT_MAP = { LF: 'lf', EA: 'each', SF: 'sq', HR: 'hour', SY: 'sq' };
const parseJson = (s, fallback) => { try { const v = JSON.parse(s || ''); return v ?? fallback; } catch { return fallback; } };

export async function seedDailyFieldPack({ workspaceId, projectId, brandKey = null, userId = null } = {}) {
  const payload = buildSeedPayloadsForProject({ workspaceId, projectId, brandKey });
  const counts = {
    forms: { inserted: 0, existing: 0 },
    checklists: { inserted: 0, existing: 0 },
    pdfs: { inserted: 0, existing: 0 },
    catalog_items: { inserted: 0, existing: 0 },
  };
  const exists = async (table, name) => !!(await one(`SELECT id FROM ${table} WHERE project_id=? AND name=?`, [projectId, name]).catch(() => null));

  for (const f of payload.forms) {
    if (await exists('field_form_templates', f.title)) { counts.forms.existing++; continue; }
    const r = await q('INSERT INTO field_form_templates (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)',
      [workspaceId, projectId, String(f.title).slice(0, 120), userId]);
    const fields = parseJson(f.fields_json, []);
    for (let i = 0; i < fields.length; i++) {
      await q('INSERT INTO field_form_fields (workspace_id, project_id, template_id, label, kind, sort_order) VALUES (?,?,?,?,?,?)',
        [workspaceId, projectId, r.insertId, String(fields[i]).slice(0, 120), 'text', i]);
    }
    counts.forms.inserted++;
  }

  for (const c of payload.checklists) {
    if (await exists('field_checklist_templates', c.title)) { counts.checklists.existing++; continue; }
    const r = await q("INSERT INTO field_checklist_templates (workspace_id, project_id, name, source) VALUES (?,?,?,'daily-pack')",
      [workspaceId, projectId, String(c.title).slice(0, 120)]);
    const items = parseJson(c.items_json, []);
    for (let i = 0; i < items.length; i++) {
      await q('INSERT INTO field_checklist_template_items (template_id, position, text) VALUES (?,?,?)',
        [r.insertId, i + 1, String(items[i]).slice(0, 255)]);
    }
    counts.checklists.inserted++;
  }

  for (const p of payload.pdfs) {
    if (await exists('crm_estimate_templates', p.title)) { counts.pdfs.existing++; continue; }
    const sections = parseJson(p.sections_json, []);
    await upsertTemplate({ workspaceId, projectId, userId }, {
      name: String(p.title).slice(0, 120),
      category: 'other',
      kind: 'both',
      overview: sections.map((s) => String(s)).join('\n').slice(0, 4000),
      starter_key: p.code,
      tags: p.doc_kind || '',
    });
    counts.pdfs.inserted++;
  }

  for (const item of payload.catalog_items) {
    if (await exists('field_catalog', item.name)) { counts.catalog_items.existing++; continue; }
    const unit = UNIT_MAP[String(item.unit || '').toUpperCase()] || 'each';
    await q('INSERT INTO field_catalog (workspace_id, project_id, public_id, name, type, measure_key, unit, cost_cents, notes, sku) VALUES (?,?,UUID(),?,?,?,?,NULL,?,?)',
      [workspaceId, projectId, String(item.name).slice(0, 120), 'other', unit, unit, String(item.scope_text || '').slice(0, 1000), String(item.code).slice(0, 60)]);
    counts.catalog_items.inserted++;
  }

  const inserted = Object.values(counts).reduce((n, c) => n + c.inserted, 0);
  const existing = Object.values(counts).reduce((n, c) => n + c.existing, 0);
  return { ...counts, inserted, existing, project_id: projectId, brand_key: payload.brand_key };
}
