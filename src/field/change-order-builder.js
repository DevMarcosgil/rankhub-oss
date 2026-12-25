// src/field/change-order-builder.js — the change-order builder (Roofr RX-w3-19, migration 516). A draft change order on a signed
// proposal is built here: sections (add, rename, remove, move), lines from the catalog picker or typed (a credit is a negative
// line), a sales tax rate, and live totals. One entry point, editChangeOrder(scope, { id, op, ... }), so every edit takes the
// same row lock, the same draft-only rule (a shared or signed change order is immutable: 409) and the same server-side
// totals (src/field/change-order-calc.js). Scope is the session's workspace and project; every query uses both. The caller
// gates the write on money.edit (src/tools/field-roofr.js moneyEdit), like every other change-order action.
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { checkFieldLines, jobOffice } from './catalog-offices.js';
import { requireJobAccess } from './job-access.js';
import { catalogById, listCatalog, withUserFavourites } from './catalog.js';
import { filterPriced, pickerQuery, pricedRows } from './item-picker.js';
import { parse, coLines, coTaxBp, signedMoney } from './proposals.js';
import { totalsOf, normalizeSections, nextSectionId, nextLineId, withLineIds, sectionName, catalogUnitPrice, MAX_SECTIONS, MAX_LINES, MAX_DELTA_CENTS, DEFAULT_SECTION_NAME } from './change-order-calc.js';

export const OPS = ['section-add', 'section-rename', 'section-remove', 'section-move', 'section-tax', 'line-move', 'line-add', 'line-update', 'line-remove', 'settings'];
export const LOCKED = 'This change order was already shared, so it can no longer be edited. Make a new change order for further changes.';

async function lockCo(db, scope, id) {
  const row = await db.get(`SELECT co.*, p.job_id, p.tax_rate_bp AS proposal_tax_bp FROM field_change_orders co JOIN field_proposals p ON p.id=co.proposal_id
    WHERE co.id=? AND co.workspace_id=? AND co.project_id=? AND p.workspace_id=co.workspace_id AND p.project_id=co.project_id FOR UPDATE`, [idOf(id, 'Change order'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Change order not found');
  await requireJobAccess(scope, row.job_id, 'Change order not found');
  if (row.status !== 'draft') fail(409, LOCKED);
  return row;
}

// The working copy: sections or null, lines with ids, every line pointing at a section that exists.
function stateOf(row) {
  let sections; try { sections = normalizeSections(parse(row.sections, null)); } catch { sections = null; }
  const lines = withLineIds(parse(row.lines, []));
  if (sections) lines.forEach((l) => { if (!sections.some(s => s.id === l.section)) l.section = sections[0].id; });
  return { sections, lines, taxBp: Number(row.tax_rate_bp) || 0, description: row.description };
}
const sectionOf = (st, id) => { const s = st.sections?.find(x => x.id === String(id ?? '')); if (!s) fail(400, 'Choose a section of this change order'); return s; };
const lineOf = (st, id) => { const l = st.lines.find(x => x.id === String(id ?? '')); if (!l) fail(404, 'Line not found'); return l; };
const flag = (v) => v === true || v === 1 || ['1', 'true', 'on', 'yes'].includes(String(v ?? '').toLowerCase());

// One line from a typed row or a catalog pick, validated by the same coLines the old form used. A catalog line copies the
// picked row's name, unit and price; typing a description, unit or price over it wins. A credit makes the amount negative.
async function newLine(scope, st, input) {
  const raw = { description: input.description, qty: input.qty, unit: input.unit, unit_price: input.unit_price, taxable: flag(input.taxable), section: st.sections ? input.section : null };
  if (input.catalog_id != null && String(input.catalog_id) !== '') {
    const item = (await catalogById(scope, [input.catalog_id])).get(Number(input.catalog_id));
    if (!item) fail(404, 'Catalog item not found');
    const priceId = input.price_id ? Number(input.price_id) : null;
    const row = pricedRows(item).find(r => (priceId ? r.price_id === priceId : r.price_id == null));
    if (!row) fail(404, 'Catalog price not found');
    raw.catalog_id = Number(item.id);
    if (!String(raw.description ?? '').trim()) raw.description = row.name;
    if (!String(raw.unit ?? '').trim()) raw.unit = String(row.unit || row.estimate_unit || 'each').toLowerCase();
    if (String(raw.unit_price ?? '').trim() === '') {
      const price = catalogUnitPrice(row);
      if (price == null) fail(400, `"${row.name}" has no price in the catalog: type a unit price`);
      raw.unit_price_cents = price;
    }
  }
  const [line] = coLines({ lines: [raw] });
  if (flag(input.credit)) { line.unit_price_cents = -Math.abs(line.unit_price_cents); line.line_total_cents = -Math.abs(line.line_total_cents); }
  return line;
}

export async function editChangeOrder(scope, input = {}) {
  const op = String(input.op || '').trim();
  if (!OPS.includes(op)) fail(400, `Unknown change-order edit "${op}"`);
  return tx(async db => {
    const row = await lockCo(db, scope, input.id ?? input.co_id);
    const st = stateOf(row);
    let said = op;
    if (op === 'section-add') {
      const name = sectionName(input.name);
      if (!name) fail(400, 'A section needs a name');
      if ((st.sections?.length || 0) >= MAX_SECTIONS) fail(400, `Use up to ${MAX_SECTIONS} sections`);
      if (!st.sections) { // the first section: lines already on the change order move into "Changes"
        st.sections = [];
        if (st.lines.length) { st.sections.push({ id: 's1', name: DEFAULT_SECTION_NAME }); st.lines.forEach(l => { l.section = 's1'; }); }
      }
      st.sections.push({ id: nextSectionId(st.sections), name }); said = `section "${name}" added`;
    } else if (op === 'section-rename') {
      const s = sectionOf(st, input.section); const name = sectionName(input.name);
      if (!name) fail(400, 'A section needs a name');
      s.name = name; said = `section renamed "${name}"`;
    } else if (op === 'section-tax') {
      const section = sectionOf(st, input.section);
      if (String(input.tax_pct ?? '').trim() === '') delete section.tax_rate_bp;
      else section.tax_rate_bp = coTaxBp({ tax_pct: input.tax_pct }, 0);
      said = 'section tax updated';
    } else if (op === 'section-remove') {
      const s = sectionOf(st, input.section);
      st.lines = st.lines.filter(l => l.section !== s.id); st.sections = st.sections.filter(x => x.id !== s.id);
      if (!st.sections.length) st.sections = null; // back to the implicit single section
      said = `section "${s.name}" removed`;
    } else if (op === 'section-move') {
      const i = st.sections?.findIndex(x => x.id === String(input.section ?? '')) ?? -1;
      if (i < 0) fail(400, 'Choose a section of this change order');
      const j = String(input.dir) === 'up' ? i - 1 : String(input.dir) === 'down' ? i + 1 : fail(400, 'Move a section up or down');
      if (j >= 0 && j < st.sections.length) { [st.sections[i], st.sections[j]] = [st.sections[j], st.sections[i]]; }
      said = 'sections reordered';
    } else if (op === 'line-add') {
      if (st.lines.length >= MAX_LINES) fail(400, `Use up to ${MAX_LINES} lines`);
      if (st.sections) sectionOf(st, input.section);
      const line = await newLine(scope, st, input);
      if (st.sections) line.section = String(input.section);
      st.lines.push({ id: nextLineId(st.lines), ...line }); said = `line "${line.description}" added`;
    } else if (op === 'line-update') {
      const old = lineOf(st, input.line);
      const merged = { ...old, ...Object.fromEntries(['description', 'qty', 'unit', 'unit_price'].filter(k => input[k] !== undefined).map(k => [k, input[k]])) };
      if (input.unit_price !== undefined) delete merged.unit_price_cents; // a typed price replaces the stored cents
      if (input.taxable !== undefined) merged.taxable = flag(input.taxable);
      if (input.section !== undefined && st.sections) merged.section = sectionOf(st, input.section).id;
      const [line] = coLines({ lines: [merged] });
      if (flag(input.credit) && line.unit_price_cents > 0) { line.unit_price_cents = -line.unit_price_cents; line.line_total_cents = -line.line_total_cents; }
      st.lines[st.lines.indexOf(old)] = { id: old.id, ...line, ...(old.catalog_id && !line.catalog_id ? { catalog_id: old.catalog_id } : {}) }; said = `line "${line.description}" changed`;
    } else if (op === 'line-move') {
      const line = lineOf(st, input.line);
      if (!['up', 'down'].includes(input.dir)) fail(400, 'Move a line up or down');
      const siblings = st.lines.filter(other => other.section === line.section);
      const neighbor = siblings[siblings.indexOf(line) + (input.dir === 'up' ? -1 : 1)];
      if (neighbor) {
        const from = st.lines.indexOf(line);
        const to = st.lines.indexOf(neighbor);
        [st.lines[from], st.lines[to]] = [neighbor, line];
      }
      said = 'lines reordered';
    } else if (op === 'line-remove') {
      const l = lineOf(st, input.line); st.lines = st.lines.filter(x => x !== l); said = `line "${l.description}" removed`;
    } else if (op === 'settings') {
      if (input.description !== undefined) st.description = str(input.description, { max: 5000, min: 1, label: 'Description' });
      if (input.tax_pct !== undefined || input.tax_rate_bp !== undefined) st.taxBp = coTaxBp(input, 0); // a blank box means no tax
      said = 'details saved';
    }
    await checkFieldLines(db, scope, row.job_id, st.lines);
    const totals = totalsOf({ sections: st.sections, lines: st.lines, tax_rate_bp: st.taxBp });
    if (Math.abs(totals.delta_cents) > MAX_DELTA_CENTS) fail(400, 'This change is too large');
    await db.run('UPDATE field_change_orders SET description=?, `lines`=?, sections=?, tax_rate_bp=?, subtotal_cents=?, tax_cents=?, delta_cents=? WHERE id=? AND workspace_id=? AND project_id=? AND status=\'draft\'',
      [st.description, JSON.stringify(st.lines), st.sections ? JSON.stringify(st.sections) : null, st.taxBp, totals.subtotal_cents, totals.tax_cents, totals.delta_cents, row.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.change_order.edited', row.id, `CO#${row.number}: ${said} (${signedMoney(totals.delta_cents)})`);
    return { id: Number(row.id), number: Number(row.number), subtotal_cents: totals.subtotal_cents, tax_cents: totals.tax_cents, delta_cents: totals.delta_cents, sections: st.sections, lines: st.lines.length };
  });
}

// The catalog picker beside the builder: the same priced rows and filters as the estimate item picker, search only, at most 40 shown.
export async function pickerFor(scope, qy = {}, jobId = null) {
  const pq = pickerQuery(qy);
  const items = await withUserFavourites(scope, await listCatalog(scope, { active: '1', office: await jobOffice(scope, jobId) }));
  const matched = filterPriced(items.flatMap(pricedRows), pq);
  return { ...pq, total: matched.length, rows: matched.slice(0, 40) };
}
