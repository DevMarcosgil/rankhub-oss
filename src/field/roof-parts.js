// src/field/roof-parts.js - every part of a roof job as catalog data (Marcos, 2026-10-31: "all the facets to a roof as
// selectable, so even if we don't know the price the field is there and we can add a price later").
// Two lists, loaded by the Catalog's "Load all roof parts" action (src/field/parts.js), every cost NULL:
//   GENERIC_PARTS  the parts a roofer expects that the Jumpstart list (catalog.js) does not carry.
//   BRAND_PARTS    the 109 brand products of Roofr's material list (roof-parts-brands.js) with their SKUs and coverage.
// No price, pack size or coverage is invented. A generic part is measured in its own unit with coverage 1, the way the
// Jumpstart items are (one linear foot of valley metal covers one linear foot), and changed to the supplier's pack later.
// A part with no measurement mapping takes a typed quantity (a count: vents, boots, a dumpster). The category is the
// catalog's own `category` column (free text, 40 characters); categoryOf() also groups older items that have none.
// Pure: no database here.
import { BRAND_ROWS } from './roof-parts-brands.js';

export const CATEGORIES = ['Shingles', 'Starter', 'Hip and ridge', 'Underlayment', 'Ice and water', 'Flashing', 'Drip edge', 'Vents', 'Accessories', 'Fasteners and sealants', 'Decking', 'Flat roof', 'Labor', 'Disposal and permits', 'Other'];
export const NO_BRAND = 'No brand';
const GENERIC_BRAND = 'Generic';
const UNIT_NOTE = 'Starts in its measured unit with coverage 1. Change the unit and coverage to how your supplier sells it.';
const TYPED_NOTE = 'Typed quantity: set the count on the proposal line. Change the unit if your supplier sells it another way.';
const BAND_NOTE = 'Pitch bands: low is 0-4/12, medium 5-8/12, steep 9/12 and up. Templates pick the band from the roof\'s predominant pitch.';

// g(name, category, keys, unit, extra): keys [] = the quantity is typed.
const g = (name, category, keys, unit, extra = {}) => ({
  name, category, type: 'material', measure_keys: keys, measure_key: keys[0] || 'each', unit, coverage: 1, pitch_band: 'any', supplier: null,
  brand: GENERIC_BRAND, notes: keys.length ? UNIT_NOTE : TYPED_NOTE, ...extra,
});
const labor = (name, keys, unit, extra = {}) => g(name, 'Labor', keys, unit, { type: 'labor', ...extra });
const other = (name, category, keys, unit, extra = {}) => g(name, category, keys, unit, { type: 'other', ...extra });

export const GENERIC_PARTS = [
  // Shingles
  g('Three-tab shingles', 'Shingles', ['squares_pitched'], 'sq'),
  g('Impact-resistant shingles (Class 4)', 'Shingles', ['squares_pitched'], 'sq'),
  g('Designer shingles', 'Shingles', ['squares_pitched'], 'sq'),
  // Starter, hip and ridge
  g('Starter strip - rakes', 'Starter', ['rake_ft'], 'lf'),
  g('Hip and ridge cap - ridges and hips', 'Hip and ridge', ['ridge_ft', 'hip_ft'], 'lf'),
  // Underlayment
  g('Felt underlayment 15 lb', 'Underlayment', ['squares_pitched'], 'sq'),
  g('Felt underlayment 30 lb', 'Underlayment', ['squares_pitched'], 'sq'),
  g('Self-adhering underlayment - full deck', 'Underlayment', ['squares_pitched'], 'sq'),
  // Ice and water
  g('Ice and water shield - eaves', 'Ice and water', ['eave_ft'], 'lf'),
  g('Ice and water shield - rakes', 'Ice and water', ['rake_ft'], 'lf'),
  g('Ice and water shield - around penetrations', 'Ice and water', [], 'roll'),
  // Flashing
  g('Valley metal', 'Flashing', ['valley_ft'], 'lf'),
  g('Apron flashing', 'Flashing', ['wall_ft'], 'lf'),
  g('Headwall flashing', 'Flashing', ['wall_ft'], 'lf'),
  g('Counter flashing', 'Flashing', ['wall_ft'], 'lf'),
  g('Wall flashing', 'Flashing', ['wall_ft'], 'lf'),
  g('Transition flashing', 'Flashing', ['transition_ft'], 'lf'),
  g('Curb flashing', 'Flashing', ['curb_ft'], 'lf'),
  g('Chimney flashing', 'Flashing', [], 'each'),
  g('Chimney cricket', 'Flashing', [], 'each'),
  g('Skylight flashing kit', 'Flashing', [], 'each'),
  g('Kick-out flashing', 'Flashing', [], 'each'),
  g('Pipe flashing - lead or metal', 'Flashing', [], 'each'),
  g('Dormer flashing', 'Flashing', [], 'each'),
  // Drip edge
  g('Gutter apron', 'Drip edge', ['eave_ft'], 'lf'),
  g('Drip edge - gable and rake (heavy gauge)', 'Drip edge', ['rake_ft'], 'lf'),
  // Vents
  g('Box vents (static)', 'Vents', [], 'each'),
  g('Turbine vents', 'Vents', [], 'each'),
  g('Power vents (attic fan)', 'Vents', [], 'each'),
  g('Soffit vents', 'Vents', [], 'each'),
  g('Soffit vent - continuous strip', 'Vents', ['eave_ft'], 'lf'),
  g('Gable vents', 'Vents', [], 'each'),
  g('Exhaust vent flashing (bath and kitchen)', 'Vents', [], 'each'),
  g('Ridge vent end caps', 'Vents', [], 'each'),
  // Accessories
  g('Snow guards', 'Accessories', [], 'each'),
  g('Roof walkway pads', 'Accessories', [], 'each'),
  g('Skylight (replacement unit)', 'Accessories', [], 'each'),
  g('Chimney cap', 'Accessories', [], 'each'),
  g('Satellite dish re-mount', 'Accessories', [], 'each'),
  // Fasteners and sealants
  g('Plastic cap nails', 'Fasteners and sealants', ['squares_pitched'], 'sq'),
  g('Roofing screws', 'Fasteners and sealants', [], 'box'),
  g('Roof cement', 'Fasteners and sealants', [], 'pail'),
  g('Polyurethane sealant', 'Fasteners and sealants', [], 'tube'),
  g('Primer', 'Fasteners and sealants', [], 'pail'),
  // Decking
  g('Decking replacement - plywood', 'Decking', [], 'sheet', { notes: `Each sheet replaced after tear-off. ${TYPED_NOTE}` }),
  g('Decking replacement - OSB', 'Decking', [], 'sheet', { notes: `Each sheet replaced after tear-off. ${TYPED_NOTE}` }),
  g('Decking replacement - plank (1x6)', 'Decking', [], 'piece', { notes: `Each board replaced after tear-off. ${TYPED_NOTE}` }),
  g('Fascia board replacement', 'Decking', [], 'lf'),
  g('Soffit replacement', 'Decking', [], 'lf'),
  g('Rafter or truss repair', 'Decking', [], 'each'),
  // Flat roof
  g('Flat roof drain', 'Flat roof', [], 'each'),
  g('Scupper', 'Flat roof', [], 'each'),
  g('Pitch pan', 'Flat roof', [], 'each'),
  g('Membrane pipe boot', 'Flat roof', [], 'each'),
  g('Flat roof cover board', 'Flat roof', ['squares_flat'], 'sq'),
  g('Tapered insulation', 'Flat roof', ['squares_flat'], 'sq'),
  g('Vapor barrier', 'Flat roof', ['squares_flat'], 'sq'),
  g('Membrane seam tape', 'Flat roof', [], 'roll'),
  g('Base flashing membrane - parapets', 'Flat roof', ['parapet_ft'], 'lf'),
  g('Edge metal and coping', 'Flat roof', ['parapet_ft'], 'lf'),
  g('Metal roof panels', 'Other', ['squares_pitched'], 'sq'),
  g('Metal ridge cap', 'Other', ['ridge_ft', 'hip_ft'], 'lf'),
  g('Metal eave and rake trim', 'Other', ['eave_ft', 'rake_ft'], 'lf'),
  // Labor
  labor('Second-layer tear-off', ['squares_pitched'], 'sq', { notes: 'Extra tear-off when a second layer of shingles is on the roof. Per square.' }),
  labor('Steep charge', ['squares_pitched'], 'sq', { notes: `Extra per square on a steep roof. ${BAND_NOTE}` }),
  labor('Two-story charge', ['squares_pitched'], 'sq', { notes: 'Extra per square when the eaves are two stories up.' }),
  labor('Dormer charge', [], 'each', { notes: 'One per dormer. Set the count as a quantity on the proposal line.' }),
  labor('Decking replacement labor', [], 'sheet', { notes: 'Per sheet replaced. Set the count as a quantity on the proposal line.' }),
  labor('Chimney flashing labor', [], 'each'),
  labor('Skylight install labor', [], 'each'),
  labor('Gutter install labor', ['eave_ft'], 'lf'),
  labor('Detach and reset (solar, satellite, gutters)', [], 'hour'),
  labor('Hourly labor', [], 'hour'),
  // Gutters and edge trim (materials)
  g('Gutters - seamless aluminum', 'Other', ['eave_ft'], 'lf'),
  g('Gutter guards', 'Other', ['eave_ft'], 'lf'),
  g('Downspouts', 'Other', [], 'lf', { notes: `Feet of downspout. ${TYPED_NOTE}` }),
  g('Gutter end caps and miters', 'Other', [], 'each'),
  // Disposal and permits
  other('Dumpster', 'Disposal and permits', [], 'each', { notes: 'One per job. Set a quantity on the proposal line for more.' }),
  other('Cleanup and magnet sweep', 'Disposal and permits', [], 'each', { notes: 'One per job.' }),
  other('Inspection fee', 'Disposal and permits', [], 'each', { notes: 'One per job where the city or county requires it.' }),
  other('Crane or lift rental', 'Disposal and permits', [], 'each'),
  other('Temporary tarp or roof protection', 'Disposal and permits', [], 'each'),
  other('Porta-potty rental', 'Disposal and permits', [], 'each'),
];

const brandNote = (brand, skus, runit) => [
  `Brand: ${brand}.`,
  skus.length ? `SKUs: ${skus.join(' · ')}.` : null,
  `Roofr sells it by the ${runit.toLowerCase()}; coverage is Roofr's figure from its material list. Check it against your supplier before ordering.`,
].filter(Boolean).join(' ');
export const BRAND_PARTS = BRAND_ROWS.map(([brand, name, unit, runit, abc, qxo, srs, keys, coverage, category]) => {
  const skus = [abc && `ABC ${abc}`, qxo && `QXO ${qxo}`, srs && `SRS ${srs}`].filter(Boolean);
  return {
    name, category, type: 'material', measure_keys: keys, measure_key: keys[0] || 'each', unit, coverage: keys.length ? coverage : 1, pitch_band: 'any', supplier: null,
    sku: abc || qxo || srs || null, brand, notes: brandNote(brand, skus, runit),
  };
});

// Every part "Load all roof parts" adds, with the brand tag kept in notes (the catalog has no brand column).
export const ROOF_PARTS = [...GENERIC_PARTS, ...BRAND_PARTS];
// The catalog row for a part: cost always NULL.
export const partRow = (p) => {
  const { brand, ...rest } = p;
  return { ...rest, notes: p.notes && /^Brand: /.test(p.notes) ? p.notes : `Brand: ${brand || GENERIC_BRAND}. ${p.notes || ''}`.trim(), cost_cents: null };
};

// ---- grouping for the picker (pure) ----
// "Brand: GAF." at the start of the notes. Items typed by hand or from the Jumpstart list have none.
export const brandOf = (item) => {
  const m = /^Brand: ([^.]{1,40})\./.exec(String(item?.notes || ''));
  return m ? m[1].trim() : NO_BRAND;
};
const RULES = [
  [/starter/i, 'Starter'], [/hip and ridge|hip & ridge|ridge cap/i, 'Hip and ridge'], [/ice and water|ice & water|i&w/i, 'Ice and water'],
  [/drip edge|gutter apron/i, 'Drip edge'], [/vent|turbine|louver/i, 'Vents'], [/underlayment|felt|synthetic/i, 'Underlayment'],
  [/flashing|step flash|valley metal|boots?\b|chimney/i, 'Flashing'], [/nail|screw|sealant|cement|caulk|adhesive|fastener/i, 'Fasteners and sealants'],
  [/plywood|osb|deck|fascia|soffit/i, 'Decking'], [/tpo|pvc|epdm|membrane|insulation board|termination|parapet|cap sheet|base sheet/i, 'Flat roof'],
  [/shingle/i, 'Shingles'], [/dump|permit|dumpster|cleanup|inspection/i, 'Disposal and permits'],
];
// The group an item sits in: its own category when it has one the picker knows (any text is kept as its own group), else a
// guess from the name and type, else Other. Older items (Jumpstart, typed by hand) have no category and are never changed.
export function categoryOf(item) {
  const own = String(item?.category || '').trim();
  if (own) return CATEGORIES.find(c => c.toLowerCase() === own.toLowerCase()) || own;
  if (item?.type === 'labor') return 'Labor';
  const name = String(item?.name || '');
  for (const [re, cat] of RULES) if (re.test(name)) return cat;
  return item?.type === 'other' ? 'Disposal and permits' : 'Other';
}
const flat = (s) => String(s || '').toLowerCase();
// Groups the items for the picker. ticked: Set of catalog ids already on the option. Known categories first, in the
// roofing order; any other category name after them, A to Z. A group lists its ticked items first, then by name.
export function groupParts(items, { ticked = new Set(), search = '', brand = '' } = {}) {
  const s = flat(search).trim();
  const groups = new Map();
  for (const it of items || []) {
    if (brand && brandOf(it) !== brand) continue;
    if (s && !flat(`${it.name} ${it.sku || ''} ${it.supplier || ''} ${brandOf(it)}`).includes(s)) continue;
    const cat = categoryOf(it);
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push({ ...it, brand: brandOf(it), category_name: cat, ticked: ticked.has(Number(it.id)), priced: it.cost_cents != null });
  }
  const order = (c) => { const i = CATEGORIES.indexOf(c); return i < 0 ? CATEGORIES.length : i; };
  return [...groups.entries()].sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]))
    .map(([name, list]) => ({
      name, items: list.sort((a, b) => Number(b.ticked) - Number(a.ticked) || a.name.localeCompare(b.name)),
      ticked: list.filter(i => i.ticked).length, unpriced: list.filter(i => !i.priced).length,
    }));
}
export const brandsOf = (items) => [...new Set((items || []).map(brandOf))].sort((a, b) => (a === NO_BRAND ? 1 : b === NO_BRAND ? -1 : a.localeCompare(b)));

// ---- Jumpstart wizard (RX-w6-42): pick brands, preview their items, save them to the catalog ----
// The items are the brand products of Roofr's material list already carried in roof-parts-brands.js (name, unit, ABC / QXO / SRS SKU and
// coverage as read 2026-10-30; the file header names its source). Nothing is made up here: no price, no SKU, no supplier. Every price stays
// empty and is typed later in the Catalog, or imported from a supplier price file (CSV import). Pure: no database.
export const JUMPSTART_ITEMS = BRAND_ROWS.map(([brand, name, unit, runit, abc, qxo, srs, keys, coverage, category], i) => ({
  brand, name, unit, sold_by: runit, abc: abc || '', qxo: qxo || '', srs: srs || '', category, coverage: keys.length ? coverage : 1, part: BRAND_PARTS[i],
}));
export const JUMPSTART_BRANDS = [...new Set(BRAND_ROWS.map(r => r[0]))];
// Typed or ticked brand names (an array, or one text split on | and commas) -> the known brand names, in list order, each once. Anything unknown is dropped.
export function brandsFromInput(v) {
  const want = new Set([].concat(v ?? []).flatMap(x => String(x).split(/[|,]/)).map(x => x.trim().toLowerCase()).filter(Boolean));
  return JUMPSTART_BRANDS.filter(b => want.has(b.toLowerCase()));
}
// Step 1: the brands with how many items each has, and how many are already in this catalog (haveNames: lower-case item names).
export function jumpstartBrandList(haveNames = new Set()) {
  return JUMPSTART_BRANDS.map(brand => {
    const list = JUMPSTART_ITEMS.filter(i => i.brand === brand);
    return { brand, count: list.length, loaded: list.filter(i => haveNames.has(i.name.toLowerCase())).length };
  });
}
// Step 2: the preview of the picked brands. already = a catalog item of that name exists (it is never touched). price is always empty.
export function jumpstartPlan(brands, haveNames = new Set()) {
  const picked = brandsFromInput(brands);
  const items = JUMPSTART_ITEMS.filter(i => picked.includes(i.brand)).map(({ part, ...i }) => ({ ...i, price: null, already: haveNames.has(i.name.toLowerCase()) }));
  return { brands: picked, items, new_count: items.filter(i => !i.already).length, existing_count: items.filter(i => i.already).length };
}
// Step 3: the catalog parts the save adds for the picked brands.
export const jumpstartParts = (brands) => { const picked = brandsFromInput(brands); return JUMPSTART_ITEMS.filter(i => picked.includes(i.brand)).map(i => i.part); };
