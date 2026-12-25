// test/field.roofr3.fixture.js — shared seed for test/field.proposals.test.js and test/field.order.test.js: a job with a
// customer, a catalog with TEST prices (never real supplier prices), one template with Good / Better / Best, and a final
// manual measure with known totals. Rows are inserted by SQL against the plan 1 / plan 2 column sets (contracts §4, §5) so
// these suites pin the pricing numbers themselves. `option` is a reserved word in MySQL: always backticked.
// db.js is imported lazily: a static import would load src/config.js before a suite sets FILE_STORAGE_DIR.
const db = () => import('../src/db.js');

export const MEASURE_TOTALS = {
  area_sqft: 2460, squares: 24.6, eave_ft: 120, rake_ft: 80, ridge_ft: 40, hip_ft: 0, valley_ft: 0, step_ft: 0, wall_ft: 0, transition_ft: 0, parapet_ft: 0,
  facets: 2, predominant_pitch: '6/12', by_pitch: [{ pitch: 6, area_sqft: 2460, squares: 24.6 }], waste: [],
};
// A real 1×1 transparent PNG (70 bytes) as a data URL — the same fixture plan 0 uses.
export const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
export const SIGNER = { name: 'Pat Example', email: 'pat@example.com', agree: '1' };

// [name, type, measure_key, coverage, unit, cost_cents (TEST values), waste_pct, tax_pct (purchase tax), supplier, sku]
export const CATALOG = [
  ['Architectural shingles', 'material', 'squares', 1, 'sq', 9000, 10, 6, 'ABC Supply', 'TST-SHG'],
  ['Synthetic underlayment', 'material', 'squares', 10, 'roll', 7000, 0, 6, 'ABC Supply', 'TST-UL'],
  ['Drip edge 10 ft', 'material', 'eave_ft', 10, 'each', 1200, 0, 6, 'Local lumber yard', 'TST-DE'],
  ['Install labor', 'labor', 'squares', 1, 'sq', 15000, 0, 0, null, null],
  ['Dump fee', 'other', 'each', 1, 'each', 45000, 0, 0, null, null],
  ['Ice and water shield', 'material', 'eave_ft', 66, 'roll', 9500, 0, 6, 'ABC Supply', 'TST-IW'],
  ['Ridge vent', 'material', 'ridge_ft', 4, 'each', null, 0, 6, null, null],
];
const GOOD = ['Architectural shingles', 'Synthetic underlayment', 'Drip edge 10 ft', 'Install labor', 'Dump fee'];
const BETTER = [...GOOD, 'Ice and water shield'];
const BEST = [...BETTER, 'Ridge vent'];
export const OPTIONS = { good: GOOD, better: BETTER, best: BEST };
// Pricing per option (markup / margin in basis points) and the template's minimum margin.
export const RATES = { good: ['markup', 2500], better: ['markup', 3000], best: ['margin', 3000] };
export const MIN_MARGIN_BP = 1500;

export async function seedRoofr(t, jobOverrides = {}) {
  const { q } = await db();
  const job = await t.must('board', { action: 'create', customer_name: 'Dana Ross', customer_email: 'dana@example.com', address: '12 Test Ln, Richmond KY', squares: '24.6', ...jobOverrides });
  const catalog = {};
  for (const [name, type, key, coverage, unit, cost, waste, tax, supplier, sku] of CATALOG) {
    const r = await q('INSERT INTO field_catalog (workspace_id, project_id, name, type, measure_key, coverage, unit, cost_cents, waste_pct, tax_pct, supplier, sku, pitch_band, active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
      [t.workspaceId, t.projectId, name, type, key, coverage, unit, cost, waste, tax, supplier, sku, 'any']);
    catalog[name] = r.insertId;
  }
  const tpl = await q('INSERT INTO field_templates (workspace_id, project_id, name, roof_kind, intro, terms, warranty, show_qty, show_unit_price, min_margin_bp, active) VALUES (?,?,?,?,?,?,?,?,?,?,1)',
    [t.workspaceId, t.projectId, 'Asphalt reroof', 'shingle', 'Hello {{first_name}}, here is our proposal for {{address}} ({{squares}} squares).', 'Payment is due on completion. No deposit is collected online.', 'Workmanship warranty: 5 years.', 1, 1, MIN_MARGIN_BP]);
  for (const option of ['good', 'better', 'best']) {
    await q('INSERT INTO field_template_options (template_id, `option`, label, pricing, rate_bp, description) VALUES (?,?,?,?,?,?)',
      [tpl.insertId, option, option[0].toUpperCase() + option.slice(1), RATES[option][0], RATES[option][1], `${option} option description`]);
    let sort = 0;
    for (const name of OPTIONS[option]) await q('INSERT INTO field_template_items (template_id, `option`, catalog_id, qty_override, sort) VALUES (?,?,?,?,?)', [tpl.insertId, option, catalog[name], null, sort++]);
  }
  const m = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy, revision) VALUES (?,?,?,?,?,?,?,?,?,1)',
    [t.workspaceId, t.projectId, job.id, 'manual', 'final', '[]', '[]', JSON.stringify(MEASURE_TOTALS), 'unverified']);
  return { job, catalog, template_id: tpl.insertId, measure_id: m.insertId };
}
