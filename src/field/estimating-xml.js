// src/field/estimating-xml.js — the estimate as an XML file in the element vocabulary the Cotality Estimate (ex-Symbility)
// importer reads: "Import Estimate XML" on its Estimates page accepts *.xml only. The element names below are the ones its
// import parser looks up (recovered from the program's own string table during the clean-room study, JARVIS repo
// projects/cotality-estimate/FINDINGS.md section 5); nothing else of the vendor's is used. Two things are ours and are
// marked as assumptions until one real import confirms them: the wrapper elements (Claim / Estimates / Estimate / Items /
// Item / Diagrams / Diagram) and money written in dollars with two decimals. Pure: no database, no app imports.
import { DEPRECIATION_TYPES } from './estimating-math.js';

export const XML_ASSUMPTIONS = [
  'Wrapper elements (Claim, Estimates, Estimate, Items, Item, Diagrams, Diagram) are ours; the importer\'s field names are confirmed, its container names are not.',
  'Money is written in dollars with two decimals; quantities and percentages as plain numbers.',
];

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const el = (name, v) => (v === undefined || v === null || v === '' ? '' : `<${name}>${esc(v)}</${name}>`);
const usd = (c) => (Number(c || 0) / 100).toFixed(2);
const yn = (b) => (b ? 'true' : 'false');
// Our depreciation rule names in the importer's words. Our pct = their Fixed (a fixed percentage).
const DEP_TYPE = { none: 'NONE', flat: 'Flat', pct: 'Fixed', per_year: 'PerYear', life_expectancy: 'LifeExpectancy' };
const USAGE = { new: 'Light', above_average: 'Light', average: 'Normal', below_average: 'Heavy' };
const ACTION_NAME = { replace: 'Replace', remove: 'Remove', remove_replace: 'Remove & Replace', detach_reset: 'Detach & Reset', clean: 'Clean', paint: 'Paint', install: 'Install', repair: 'Repair', other: 'Other' };
const ACTION_CODE = { replace: '+', remove: '-', remove_replace: '&', detach_reset: 'D', clean: 'C', paint: 'P', install: 'I', repair: 'R', other: 'O' };
// Area kinds in the diagram importer's Type values. A room belongs to a floorplan, which the importer has no Type for.
const DIAGRAM_TYPE = { roof: 'RoofPlan', exterior: 'ExteriorPlan' };

function itemXml(line, area) {
  const it = line.item; const d = it.depreciation; const t = line.totals;
  const parts = [
    el('ItemDescription', it.description), el('ActionCode', ACTION_CODE[it.action] || 'O'), el('ActionName', ACTION_NAME[it.action] || 'Other'),
    el('GradeCode', it.grade ? it.grade.slice(0, 8).toUpperCase() : ''), el('GradeDescription', it.grade),
    el('ContainerName', area ? area.name : ''), el('DiagramName', area && area.kind !== 'general' ? (area.diagram_name || area.name) : ''),
    el('Coverage', it.coverage_key), el('Credit', yn(it.credit)),
    el('Quantity', t.quantity), el('Waste', it.waste_pct), el('IncludeSubtractions', yn(it.include_subtractions)),
    el('UnitMaterials', usd(it.unit_materials_cents)), el('UnitLabor', usd(it.unit_labor_cents)), el('UnitEquipment', usd(it.unit_equipment_cents)), el('UnitMarketConditions', usd(it.unit_market_cents)),
    el('IncidentalLaborRatio', 0),
    el('ApplyOverheadAndProfit', yn(it.apply_op)), ...it.apply_tax.map((f, i) => el(`ApplyTax${i + 1}`, yn(f))),
    el('ApplyDepreciationToUnitPrice', yn(d.type !== 'none')), el('RecoverableDepreciation', yn(d.recoverable)),
    el('DepreciationType', DEP_TYPE[DEPRECIATION_TYPES.includes(d.type) ? d.type : 'none']),
  ];
  if (d.type !== 'none') {
    parts.push(el('DepreciationAge', d.age), el('DepreciationMaximum', d.max_pct));
    if (d.type === 'flat') parts.push(el('DepreciationFlat', usd(d.flat_cents)));
    if (d.type === 'pct') parts.push(el('DepreciationFixed', d.pct));
    if (d.type === 'per_year') parts.push(el('DepreciationFirstYear', d.first_year_pct), el('DepreciationAdditionalYear', d.additional_year_pct));
    if (d.type === 'life_expectancy') parts.push(el('DepreciationUsefulLife', d.useful_life), el('DepreciationUsage', USAGE[d.condition] || 'Normal'), el('LifeExpectancy', d.useful_life));
  }
  // The measure the quantity follows, named as the importer names it; a typed quantity names none, and a combined formula uses Surfaces.
  if (it.quantity_source === 'formula') parts.push(el('Surfaces', t.quantity));
  else if (it.quantity_source !== 'typed') parts.push(el(it.quantity_source === 'WallsSubs' ? 'Walls' : it.quantity_source === 'ExteriorSubs' ? 'Exterior' : it.quantity_source === 'PerimeterFloor' ? 'Floor' : it.quantity_source === 'PerimeterCeiling' ? 'Ceiling' : it.quantity_source, t.quantity));
  if (it.note) parts.push(`<Notes>${el('Note', it.note)}</Notes>`);
  return `<Item>${parts.join('')}</Item>`;
}

// estimate: { name, kind }, areas: [{ id, kind, name }], result: estimateTotals() output whose lines carry area_id.
export function estimateXml({ estimate, areas = [], result, job = null }) {
  const byId = new Map(areas.map((a) => [Number(a.id), a]));
  const items = result.lines.filter((l) => l.item.kind === 'item').map((l) => itemXml(l, byId.get(Number(l.area_id)) || null));
  const diagrams = areas.filter((a) => DIAGRAM_TYPE[a.kind]).map((a) => `<Diagram>${el('Name', a.name)}${el('Type', DIAGRAM_TYPE[a.kind])}</Diagram>`);
  const head = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- RankHub Field estimate export. Field names follow the Cotality Estimate import vocabulary; see XML_ASSUMPTIONS in src/field/estimating-xml.js. -->\n`;
  const claim = [el('ClaimNumber', job?.claim_number), el('JobCode', job?.job_code), el('LossAddress', job?.address)].join('');
  return `${head}<Claim>${claim}<Estimates><Estimate>${el('Name', estimate.name)}${el('Kind', estimate.kind)}<Items>${items.join('')}</Items></Estimate></Estimates><Diagrams>${diagrams.join('')}</Diagrams></Claim>\n`;
}
