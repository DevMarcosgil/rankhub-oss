// Rentals calendar (GHL parity wave 2, lane 18; REA-016): a listing is something rented by the night (a unit, a room, a piece
// of equipment) with a nightly rate, minimum and maximum nights, a guest limit, additional fees and add-ons the owner sets.
// A stay holds the listing from check-in to check-out; two stays never overlap (checking out the day another checks in is
// fine). Every price is the owner's own number in integer cents; nothing is estimated. Same contract as depth.js: every
// function takes a scope from the session, except the public functions that take a listing found by its token.
// W3.2 (migration 360): categories, stacking price rules, a refundable deposit and the owner's own tax rate, blocked dates, changing a stay,
// the guest's own cancellation link inside a window the owner sets, and booking, change and cancel messages (rental-notify.js).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, createContact, formFields, validateAnswers } from './store.js';
import { emitEvent } from './events.js';
import { normalizeListing, validDay, stayOverlaps, idList, parseJsonList } from './service-rules.js';
import * as P from './rental-pricing.js';
import * as ICS from './rental-ics.js'; // lane B D-A2-098
import { queueRentalNotices } from './rental-notify.js';
import { config } from '../config.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const MAX_LISTINGS = 100;
const MAX_STAY_NIGHTS = 365;
const today = () => new Date().toISOString().slice(0, 10);
const addDay = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// W3.3 D-A2-094: identical units. Read and written only while CRM_RENTAL_UNITS is on; off, the listing JSON and every query are as before.
const unitsOn = () => config.crm?.rentalUnits === true;
const MAX_UNITS = 50;
// Lane B D-A2-029 (migration 447): a CRM form attached to a listing, answered on the public page. Read and written only while
// CRM_RENTAL_FORMS is on; off, the listing JSON carries no form_id and a public booking takes no answers, as before.
export const formsOn = () => config.crm?.rentalForms === true;
// Lane B D-A2-098 (migration 448): blocked nights imported from a calendar file (CRM_RENTAL_ICS_IMPORT).
export const icsOn = () => config.crm?.rentalIcsImport === true;
// Batch R2: named variants (D-A2-094, CRM_RENTAL_VARIANTS), rate units (D-A2-099, CRM_RENTAL_RATE_UNITS) and the scheduled
// calendar fetch (D-A2-098, CRM_RENTAL_ICS_SYNC). Each reads and writes only while its own flag is on; off, a listing is as before.
export const variantsOn = () => config.crm?.rentalVariants === true;
export const rateUnitsOn = () => config.crm?.rentalRateUnits === true;
export const icsSyncOn = () => config.crm?.rentalIcsSync === true;
const present = (r) => { const { units, form_id: formId, rate_unit: rateUnit, variants, ics_url: icsUrl, ics_last_sync_at: icsSyncAt, ics_last_error: icsError, ...rest } = r; return { ...rest, ...(unitsOn() ? { units: Number(units || 1) } : {}), ...(formsOn() ? { form_id: formId != null ? Number(formId) : null } : {}), ...(rateUnitsOn() ? { rate_unit: rateUnit || 'night' } : {}), ...(variantsOn() ? { variants: parseJsonList(variants) } : {}), ...(icsSyncOn() ? { ics_url: icsUrl || '', ics_last_sync_at: icsSyncAt || null, ics_last_error: icsError || '' } : {}), id: Number(r.id), nightly_cents: Number(r.nightly_cents), min_nights: Number(r.min_nights), max_nights: Number(r.max_nights), max_guests: Number(r.max_guests), active: !!r.active, fees: parseJsonList(r.fees), addons: parseJsonList(r.addons), path: `/r/${r.token}`,
  category_id: r.category_id != null ? Number(r.category_id) : null, price_rules: parseJsonList(r.price_rules), price_rules_text: P.rulesText(parseJsonList(r.price_rules)), deposit_cents: Number(r.deposit_cents || 0), tax_bps: Number(r.tax_bps || 0), tax_percent: P.bpsText(Number(r.tax_bps || 0)), cancel_days: Number(r.cancel_days || 0) }; };

export async function listListings(scope) {
  return (await q('SELECT l.*, c.name AS category_name FROM crm_rental_listings l LEFT JOIN crm_rental_categories c ON c.id=l.category_id AND c.workspace_id=l.workspace_id WHERE l.workspace_id=? AND l.project_id=? ORDER BY l.name, l.id', [scope.workspaceId, scope.projectId])).map((r) => ({ ...present(r), category_name: r.category_name || '' }));
}
async function ownedListing(db, scope, id, lock = false) {
  const r = await db.get(`SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Listing'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Listing not found');
  return r;
}

// ---------- categories (S-355) ----------
export async function listCategories(scope) {
  const rows = await q('SELECT c.id, c.name, c.position, (SELECT COUNT(*) FROM crm_rental_listings l WHERE l.category_id=c.id AND l.workspace_id=c.workspace_id) AS listings FROM crm_rental_categories c WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.position, c.name', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), name: r.name, position: Number(r.position), listings: Number(r.listings) }));
}
export async function saveCategory(scope, input) {
  const name = P.cleanCategoryName(input.name);
  return tx(async (db) => {
    const existing = input.category_id ? await db.get('SELECT * FROM crm_rental_categories WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.category_id, 'Category'), scope.workspaceId, scope.projectId]) : null;
    if (input.category_id && !existing) fail(404, 'Category not found');
    try {
      if (existing) { await db.run('UPDATE crm_rental_categories SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, existing.id, scope.workspaceId, scope.projectId]); await activity(db, scope, 'rental_category.updated', existing.id, name); return { id: Number(existing.id) }; }
      if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_rental_categories WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 50) fail(409, 'Use up to 50 rental categories');
      const pos = Number((await db.get('SELECT COUNT(*) AS n FROM crm_rental_categories WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
      const r = await db.run('INSERT INTO crm_rental_categories (workspace_id, project_id, name, position) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, pos]);
      await activity(db, scope, 'rental_category.created', r.insertId, name);
      return { id: r.insertId };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A category with that name already exists'); throw e; }
  });
}
// Listings in a deleted category are kept, with no category.
export async function deleteCategory(scope, input) {
  return tx(async (db) => {
    const c = await db.get('SELECT * FROM crm_rental_categories WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.category_id, 'Category'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Category not found');
    await db.run('UPDATE crm_rental_listings SET category_id=NULL WHERE category_id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_rental_categories WHERE id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'rental_category.deleted', c.id, c.name);
    return { removed: true };
  });
}

// The W3.2 fields of a listing, checked: category, price rules, deposit, tax and the guest's cancellation window. A key left out keeps what the listing has.
async function extraFields(db, scope, input, existing) {
  const has = (k) => input[k] !== undefined;
  let categoryId = existing?.category_id != null ? Number(existing.category_id) : null;
  if (has('category_id')) {
    if (input.category_id === '' || input.category_id === null) categoryId = null;
    else {
      categoryId = idOf(input.category_id, 'Category');
      if (!await db.get('SELECT id FROM crm_rental_categories WHERE id=? AND workspace_id=? AND project_id=?', [categoryId, scope.workspaceId, scope.projectId])) fail(404, 'Category not found');
    }
  }
  let taxBps = existing ? Number(existing.tax_bps || 0) : 0;
  if (has('tax')) taxBps = P.cleanTax(input.tax);
  else if (has('tax_bps')) { taxBps = Number(input.tax_bps); if (!Number.isInteger(taxBps) || taxBps < 0 || taxBps > 3000) fail(400, 'Tax rate must be 0% to 30%'); }
  let cancelDays = existing ? Number(existing.cancel_days || 0) : 0;
  if (has('cancel_days')) { cancelDays = Number(input.cancel_days === '' ? 0 : input.cancel_days); if (!Number.isInteger(cancelDays) || cancelDays < 0 || cancelDays > 365) fail(400, 'The cancellation window is 0 to 365 days'); }
  let units = existing ? Number(existing.units || 1) : 1;
  if (unitsOn() && has('units')) { units = input.units === '' ? 1 : Number(input.units); if (!Number.isInteger(units) || units < 1 || units > MAX_UNITS) fail(400, `Units are 1 to ${MAX_UNITS}`); }
  let formId = existing?.form_id != null ? Number(existing.form_id) : null;
  if (formsOn() && has('form_id')) {
    if (input.form_id === '' || input.form_id === null) formId = null;
    else {
      formId = idOf(input.form_id, 'Form');
      if (!await db.get('SELECT id FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [formId, scope.workspaceId, scope.projectId])) fail(400, 'That form is not in this project');
    }
  }
  // Batch R2 fields, each behind its own flag; a key left out keeps what the listing has.
  let rateUnit = existing?.rate_unit || 'night';
  if (rateUnitsOn() && has('rate_unit')) { rateUnit = String(input.rate_unit || 'night'); if (!['night', 'hour', 'week', 'month'].includes(rateUnit)) fail(400, 'A listing is priced by the night, hour, week or month'); }
  let variants = existing ? parseJsonList(existing.variants) : [];
  if (variantsOn() && has('variants')) variants = P.cleanVariants(input.variants);
  let icsUrl = existing?.ics_url || '';
  if (icsSyncOn() && has('ics_url')) { icsUrl = String(input.ics_url ?? '').trim(); if (icsUrl && !/^https:\/\/\S{1,490}$/.test(icsUrl)) fail(400, 'The calendar address must be an https link'); }
  return {
    category_id: categoryId,
    price_rules: has('price_rules') ? P.cleanPriceRules(input.price_rules) : (existing ? parseJsonList(existing.price_rules) : []),
    deposit_cents: P.cleanDeposit(input) ?? (existing ? Number(existing.deposit_cents || 0) : 0),
    tax_bps: taxBps, cancel_days: cancelDays, units, form_id: formId, rate_unit: rateUnit, variants, ics_url: icsUrl,
  };
}
export async function saveListing(scope, input) {
  return tx(async (db) => {
    const existing = input.listing_id ? await ownedListing(db, scope, input.listing_id, true) : null;
    const v = normalizeListing(input, existing);
    const x = await extraFields(db, scope, input, existing);
    if (!existing) {
      if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_rental_listings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= MAX_LISTINGS) fail(409, `Use up to ${MAX_LISTINGS} listings`);
      const r = await db.run('INSERT INTO crm_rental_listings (workspace_id, project_id, token, name, description, nightly_cents, min_nights, max_nights, max_guests, fees, addons, active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, crypto.randomBytes(16).toString('hex'), v.name, v.description, v.nightly_cents, v.min_nights, v.max_nights, v.max_guests, JSON.stringify(v.fees), JSON.stringify(v.addons), v.active ? 1 : 0]);
      await db.run('UPDATE crm_rental_listings SET category_id=?, price_rules=?, deposit_cents=?, tax_bps=?, cancel_days=? WHERE id=? AND workspace_id=? AND project_id=?', [x.category_id, JSON.stringify(x.price_rules), x.deposit_cents, x.tax_bps, x.cancel_days, r.insertId, scope.workspaceId, scope.projectId]);
      if (unitsOn()) await db.run('UPDATE crm_rental_listings SET units=? WHERE id=? AND workspace_id=? AND project_id=?', [x.units, r.insertId, scope.workspaceId, scope.projectId]);
      if (formsOn()) await db.run('UPDATE crm_rental_listings SET form_id=? WHERE id=? AND workspace_id=? AND project_id=?', [x.form_id, r.insertId, scope.workspaceId, scope.projectId]);
      if (rateUnitsOn()) await db.run('UPDATE crm_rental_listings SET rate_unit=? WHERE id=? AND workspace_id=? AND project_id=?', [x.rate_unit, r.insertId, scope.workspaceId, scope.projectId]);
      if (variantsOn()) await db.run('UPDATE crm_rental_listings SET variants=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(x.variants), r.insertId, scope.workspaceId, scope.projectId]);
      if (icsSyncOn()) await db.run('UPDATE crm_rental_listings SET ics_url=? WHERE id=? AND workspace_id=? AND project_id=?', [x.ics_url, r.insertId, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'rental_listing.created', r.insertId, v.name);
      return { id: r.insertId };
    }
    if (unitsOn() && x.units < Number(existing.units || 1)) await checkUnitsFit(db, scope, existing, x.units);
    await db.run('UPDATE crm_rental_listings SET name=?, description=?, nightly_cents=?, min_nights=?, max_nights=?, max_guests=?, fees=?, addons=?, active=?, category_id=?, price_rules=?, deposit_cents=?, tax_bps=?, cancel_days=? WHERE id=? AND workspace_id=? AND project_id=?',
      [v.name, v.description, v.nightly_cents, v.min_nights, v.max_nights, v.max_guests, JSON.stringify(v.fees), JSON.stringify(v.addons), v.active ? 1 : 0, x.category_id, JSON.stringify(x.price_rules), x.deposit_cents, x.tax_bps, x.cancel_days, existing.id, scope.workspaceId, scope.projectId]);
    if (unitsOn()) await db.run('UPDATE crm_rental_listings SET units=? WHERE id=? AND workspace_id=? AND project_id=?', [x.units, existing.id, scope.workspaceId, scope.projectId]);
    if (formsOn()) await db.run('UPDATE crm_rental_listings SET form_id=? WHERE id=? AND workspace_id=? AND project_id=?', [x.form_id, existing.id, scope.workspaceId, scope.projectId]);
    if (rateUnitsOn()) await db.run('UPDATE crm_rental_listings SET rate_unit=? WHERE id=? AND workspace_id=? AND project_id=?', [x.rate_unit, existing.id, scope.workspaceId, scope.projectId]);
    if (variantsOn()) await db.run('UPDATE crm_rental_listings SET variants=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(x.variants), existing.id, scope.workspaceId, scope.projectId]);
    if (icsSyncOn()) await db.run('UPDATE crm_rental_listings SET ics_url=? WHERE id=? AND workspace_id=? AND project_id=?', [x.ics_url, existing.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'rental_listing.updated', existing.id, v.name);
    return { id: Number(existing.id) };
  });
}
// A paused listing still lets a guest who already booked look at or cancel their stay.
export async function listingForStay(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  const r = await one('SELECT * FROM crm_rental_listings WHERE token=? AND workspace_id>0', [token]); // the token alone names the listing; workspace_id>0 only satisfies the scope gate
  return r ? present(r) : null;
}
export async function publicListing(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  const r = await one('SELECT * FROM crm_rental_listings WHERE token=? AND active=1', [token]);
  return r ? present(r) : null;
}

// ---------- blocked dates (D-A2-096) ----------
export async function listBlocks(scope, listingId) {
  const l = await ownedListing({ get: one }, scope, listingId);
  const withSource = icsOn(); // lane B D-A2-098: imported blocks are marked; off, the rows are as before
  return (await q(`SELECT id, start_date, end_date, reason${withSource ? ', source' : ''} FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id=? AND end_date>=? ORDER BY start_date, id LIMIT 300`, [scope.workspaceId, scope.projectId, l.id, today()])).map((b) => ({ id: Number(b.id), start_date: b.start_date, end_date: b.end_date, reason: b.reason, ...(withSource ? { imported: b.source === 'ics' } : {}) }));
}
// Lane B D-A2-098: blocked nights from another platform's calendar file. An event already imported (same UID) moves with the file; a
// new one is added; an event over a booked stay is not imported and is listed back so staff can sort it out. Blocks imported earlier
// whose event is no longer in the file are kept (counted as not_in_file): staff open them again by hand, so nothing is deleted here.
export async function importIcs(scope, input = {}) {
  if (!icsOn()) fail(404, 'Calendar import is switched off on this server.');
  const parsed = ICS.parseIcs(input.ics);
  return tx(async (db) => {
    const l = await ownedListing(db, scope, input.listing_id, true);
    const out = await applyIcsImport(db, scope, l, parsed);
    await activity(db, scope, 'rental.ics_imported', l.id, `${l.name}: ${out.added} added, ${out.updated} moved, ${out.conflicts.length} over booked stays`);
    return out;
  });
}
// The import itself, inside a transaction that already holds the listing row lock. Shared by the paste/upload import above and by
// the scheduled fetch (Batch R2 D-A2-098, rental-ics-sync.js), so both paths move blocks exactly the same way.
export async function applyIcsImport(db, scope, l, parsed) {
  const from = today();
  {
    const prior = await db.all("SELECT id, ext_uid, start_date, end_date FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id=? AND source='ics'", [scope.workspaceId, scope.projectId, l.id]);
    const byUid = new Map(prior.map((b) => [b.ext_uid, b]));
    let count = Number((await db.get('SELECT COUNT(*) AS n FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id=?', [scope.workspaceId, scope.projectId, l.id])).n);
    const out = { added: 0, updated: 0, unchanged: 0, past: 0, over_limit: 0, too_long: 0, skipped: parsed.skipped, conflicts: [], not_in_file: 0 };
    const seen = new Set();
    for (const ev of parsed.events) {
      const span = ICS.blockSpan(ev);
      if (span.end_date < from) { out.past++; continue; }
      try { P.cleanBlock({ start_date: span.start_date, end_date: span.end_date, reason: 'Imported calendar' }); } catch (e) { if (!e.crm) throw e; out.too_long++; continue; } // the same two-year limit as Block these dates
      seen.add(ev.uid);
      const prev = byUid.get(ev.uid);
      if (prev && ymd(prev.start_date) === span.start_date && ymd(prev.end_date) === span.end_date) { out.unchanged++; continue; }
      const stays = Number((await db.get("SELECT COUNT(*) AS n FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND start_date<=? AND end_date>?", [scope.workspaceId, scope.projectId, l.id, span.end_date, span.start_date])).n);
      if (stays) { out.conflicts.push({ summary: ev.summary, start: span.start_date, end: span.end_date }); continue; }
      const reason = (ev.summary || 'Imported calendar').slice(0, 160);
      if (prev) {
        await db.run('UPDATE crm_rental_blocks SET start_date=?, end_date=?, reason=? WHERE id=? AND workspace_id=? AND project_id=?', [span.start_date, span.end_date, reason, prev.id, scope.workspaceId, scope.projectId]);
        out.updated++;
      } else {
        if (count >= 300) { out.over_limit++; continue; }
        await db.run("INSERT INTO crm_rental_blocks (workspace_id, project_id, listing_id, start_date, end_date, reason, source, ext_uid) VALUES (?,?,?,?,?,?,'ics',?)", [scope.workspaceId, scope.projectId, l.id, span.start_date, span.end_date, reason, ev.uid]);
        count++; out.added++;
      }
    }
    out.not_in_file = prior.filter((b) => !seen.has(b.ext_uid) && ymd(b.end_date) >= from).length;
    return out;
  }
}
export async function addBlock(scope, input) {
  const v = P.cleanBlock(input);
  return tx(async (db) => {
    const l = await ownedListing(db, scope, input.listing_id, true);
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id=?', [scope.workspaceId, scope.projectId, l.id])).n) >= 300) fail(409, 'Use up to 300 blocked date ranges on one listing');
    const stays = Number((await db.get("SELECT COUNT(*) AS n FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND start_date<=? AND end_date>?", [scope.workspaceId, scope.projectId, l.id, v.end_date, v.start_date])).n);
    if (stays) fail(409, `${stays} booked stay${stays === 1 ? '' : 's'} overlap${stays === 1 ? 's' : ''} those dates. Cancel or change them first.`);
    const r = await db.run('INSERT INTO crm_rental_blocks (workspace_id, project_id, listing_id, start_date, end_date, reason) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, l.id, v.start_date, v.end_date, v.reason]);
    await activity(db, scope, 'rental.blocked', r.insertId, `${l.name}: ${v.start_date} to ${v.end_date}`);
    return { id: r.insertId, ...v };
  });
}
export async function removeBlock(scope, input) {
  return tx(async (db) => {
    const b = await db.get('SELECT * FROM crm_rental_blocks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.block_id, 'Blocked dates'), scope.workspaceId, scope.projectId]);
    if (!b) fail(404, 'Blocked dates not found');
    await db.run('DELETE FROM crm_rental_blocks WHERE id=? AND workspace_id=? AND project_id=?', [b.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'rental.unblocked', b.id, `${b.start_date} to ${b.end_date}`);
    return { removed: true };
  });
}

// The days a listing is taken or blocked, for a calendar view or the public page: [{ start, end }] that touch [from, to). A block carries blocked: true.
// W3.3 review fixes: night by night counts. A stay covers its nights from check-in up to, not including, check-out; a block covers its
// first to last date. Dates are read as YYYY-MM-DD whatever the driver returns (DATE columns come back as Date objects here).
const ymd = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const norm = (rows) => rows.map((r) => ({ listing_id: r.listing_id, start_date: ymd(r.start_date), end_date: ymd(r.end_date) }));
function nightTable(stays, from, to, blocks = []) {
  const out = [];
  for (let d = from; d < to; d = addDay(d, 1)) {
    out.push({ day: d, taken: stays.filter((s) => s.start_date <= d && d < s.end_date).length, blocked: blocks.some((b) => b.start_date <= d && d <= b.end_date) });
  }
  return out;
}
// One query for the stays and one for the blocks over every listing asked about, grouped by listing in code.
async function spansFor(workspaceId, projectId, listingIds, from, to) {
  const out = new Map();
  if (!listingIds.length) return out;
  const ph = listingIds.map(() => '?').join(',');
  const stays = norm(await q("SELECT listing_id, start_date, end_date FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id IN (" + ph + ") AND status='confirmed' AND start_date<? AND end_date>? ORDER BY start_date", [workspaceId, projectId, ...listingIds, to, from]));
  const blocks = norm(await q("SELECT listing_id, start_date, end_date FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id IN (" + ph + ") AND start_date<? AND end_date>=? ORDER BY start_date", [workspaceId, projectId, ...listingIds, to, from]));
  const bucket = (id) => { if (!out.has(id)) out.set(id, { stays: [], blocks: [] }); return out.get(id); };
  for (const r of stays) bucket(Number(r.listing_id)).stays.push(r);
  for (const r of blocks) bucket(Number(r.listing_id)).blocks.push(r);
  return out;
}
const mergeNights = (nights) => nights.reduce((spans, n) => {
  const last = spans[spans.length - 1];
  if (last && last.end === n.day) { last.end = addDay(n.day, 1); last.blocked = last.blocked || n.blocked; } else spans.push({ start: n.day, end: addDay(n.day, 1), blocked: n.blocked });
  return spans;
}, []);
// The public page's "Nights not available". Units off: every stay and block as before. Units on: a night is listed only when every unit is taken or it is blocked.
export async function unavailableSpans(listing, from, to) {
  if (!unitsOn()) return bookedStays(listing, from, to);
  const f = validDay(from, 'From'); const t = validDay(to, 'To');
  const d = (await spansFor(listing.workspace_id, listing.project_id, [Number(listing.id)], f, t)).get(Number(listing.id)) || { stays: [], blocks: [] };
  const units = Math.max(1, Number(listing.units || 1));
  return mergeNights(nightTable(d.stays, f, t, d.blocks).filter((n) => n.blocked || n.taken >= units));
}

export async function bookedStays(listing, from, to) {
  const f = validDay(from, 'From'); const t = validDay(to, 'To');
  if (listing.project_id == null) throw new Error('bookedStays needs the listing project');
  const rows = await q("SELECT start_date, end_date FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND start_date<? AND end_date>? ORDER BY start_date", [listing.workspace_id, listing.project_id, listing.id, t, f]);
  const blocks = await q('SELECT start_date, end_date FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id=? AND start_date<? AND end_date>=? ORDER BY start_date', [listing.workspace_id, listing.project_id, listing.id, t, f]);
  return [...rows.map((r) => ({ start: r.start_date, end: r.end_date })), ...blocks.map((b) => ({ start: b.start_date, end: addDay(b.end_date, 1), blocked: true }))].sort((a, b) => (a.start < b.start ? -1 : 1));
}
export async function quoteFor(listing, input) {
  const addonIds = idList(input.addon_ids, 'Add-on');
  if (rateUnitsOn() && listing.rate_unit === 'hour') return P.priceHourly(listing, { date: input.start, start_time: input.start_time, end_time: input.end_time, guests: input.guests ?? 1, addonIds, variant_id: variantsOn() ? input.variant_id : undefined });
  return P.priceStay(listing, { start: input.start, end: input.end, guests: input.guests ?? 1, addonIds, variant_id: variantsOn() ? input.variant_id : undefined });
}

const summary = (b, listing = null) => ({
  id: Number(b.id), listing_id: Number(b.listing_id), contact_id: Number(b.contact_id), start: b.start_date, end: b.end_date, guests: Number(b.guests), status: b.status, total_cents: Number(b.total_cents), lines: parseJsonList(b.price_lines),
  tax_cents: Number(b.tax_cents || 0), deposit_cents: Number(b.deposit_cents || 0),
  ...(b.variant_id ? { variant_id: b.variant_id, variant_name: b.variant_name || '' } : {}), // Batch R2 D-A2-094
  ...(b.start_time ? { start_time: b.start_time, end_time: b.end_time } : {}), // Batch R2 D-A2-099
  ...(listing && Number(listing.cancel_days) > 0 && b.cancel_secret && b.status === 'confirmed' ? { cancel_path: P.stayPath(listing.token, b.id, b.cancel_secret) } : {}),
});
// W3.3 D-A2-094 (units on): a listing is taken for the nights once its confirmed stays that overlap them reach its unit count. Called under the listing row lock.
// Refused only when some night in [start, end) already has every unit taken. Called under the listing row lock.
async function unitsTaken(db, workspaceId, listing, start, end, exceptId) {
  const stays = norm(await db.all("SELECT listing_id, start_date, end_date FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND id<>? AND start_date<? AND end_date>?", [workspaceId, listing.project_id, listing.id, exceptId, end, start]));
  const busiest = Math.max(0, ...nightTable(stays, start, end).map((n) => n.taken));
  return busiest >= Math.max(1, Number(listing.units || 1));
}
// W3.3 review fix: lowering units below what is booked is refused, naming the first night over the new count.
async function checkUnitsFit(db, scope, listing, units) {
  const from = today();
  const stays = norm(await db.all("SELECT listing_id, start_date, end_date FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND end_date>?", [scope.workspaceId, scope.projectId, listing.id, from]));
  if (!stays.length) return;
  const to = stays.reduce((m, s) => (s.end_date > m ? s.end_date : m), from);
  const over = nightTable(stays, from, to).find((n) => n.taken > units);
  if (over) fail(409, `Night of ${over.day} already has ${over.taken} stays booked, more than ${units} unit${units === 1 ? '' : 's'}. Move or cancel a stay first, then lower the units.`);
}
async function blockedBy(db, workspaceId, projectId, listingId, start, end) {
  return !!await db.get('SELECT 1 AS x FROM crm_rental_blocks WHERE workspace_id=? AND project_id=? AND listing_id=? AND start_date<? AND end_date>=? LIMIT 1', [workspaceId, projectId, listingId, end, start]);
}
// Batch R2 D-A2-094: a variant is taken once its confirmed stays that overlap reach the variant's own count. A stay that picked no
// variant (booked before variants, or on a listing that gained them later) counts against every variant. Under the listing row lock.
async function variantTaken(db, workspaceId, listing, variant, start, end, exceptId) {
  const n = Number((await db.get("SELECT COUNT(*) AS n FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND id<>? AND start_date<? AND end_date>? AND (variant_id=? OR variant_id IS NULL)", [workspaceId, listing.project_id, listing.id, exceptId, end, start, variant.id])).n);
  return n >= Math.max(1, Number(variant.units || 1));
}
// Batch R2 D-A2-099: hour-level overlap on an hourly listing, in minutes from a fixed epoch day. A stay with no times holds its days whole.
const spanOf = (date, st, et) => { const s = P.timeMinutes(st, 'Start time'); let e = P.timeMinutes(et, 'End time'); if (e <= s) e += 1440; const base = Date.parse(`${date}T00:00:00Z`) / 60000; return [base + s, base + e]; };
async function hourClash(db, workspaceId, listing, date, startTime, endTime, exceptId) {
  const [s, e] = spanOf(date, startTime, endTime);
  const rows = await db.all("SELECT start_date, start_time, end_time FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND id<>? AND start_date<? AND end_date>?", [workspaceId, listing.project_id, listing.id, exceptId, addDay(date, 2), addDay(date, -1)]);
  for (const r of rows) {
    if (!r.start_time) return true;
    const [rs, re] = spanOf(ymd(r.start_date), r.start_time, r.end_time);
    if (s < re && rs < e) return true;
  }
  return false;
}

// Books a stay. Staff pass contact_id; the public passes name, email, phone. The listing row is locked so two bookings for
// the same nights can never both succeed; the same request_key returns the same booking.
async function bookTx(scope, listingId, input, isPublic) {
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing booking key');
  const start = validDay(input.start, 'Check-in'); const end = input.end ? validDay(input.end, 'Check-out') : start; // an hourly booking names one day; its end comes from its times
  const addonIds = idList(input.addon_ids, 'Add-on');
  const guests = Number(input.guests ?? 1);
  return tx(async (db) => {
    const listing = await db.get('SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [listingId, scope.workspaceId, scope.projectId]);
    if (!listing || (isPublic && !listing.active)) fail(404, 'This listing is unavailable');
    const who = isPublic
      ? { name: str(input.name, { max: 160, min: 1, label: 'Name' }), email: String(input.email || '').trim().toLowerCase(), phone: str(input.phone, { max: 40, label: 'Phone' }) }
      : { contact_id: idOf(input.contact_id, 'Contact') };
    if (isPublic && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(who.email)) fail(400, 'Enter a valid email');
    const notes = str(input.notes, { max: 1000, label: 'Notes' });
    // Lane B D-A2-029: the listing's form is answered on the public page and checked by the form's own rules (CRM_RENTAL_FORMS only).
    let formRow = null; let formAnswers = null;
    if (isPublic && formsOn() && listing.form_id != null) {
      formRow = await db.get('SELECT * FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [listing.form_id, listing.workspace_id, listing.project_id]);
      if (formRow) formAnswers = validateAnswers(formRow, input.form_answers && typeof input.form_answers === 'object' && !Array.isArray(input.form_answers) ? input.form_answers : {});
    }
    // Batch R2: the variant a stay picks (D-A2-094) and hourly stays (D-A2-099), each behind its own flag; both off, a booking is as before.
    const isHourly = rateUnitsOn() && listing.rate_unit === 'hour';
    let variant = null;
    if (variantsOn() && parseJsonList(listing.variants).length) {
      if (!input.variant_id) fail(400, 'Choose a variant');
      variant = P.findVariant(listing, input.variant_id);
      if (!variant) fail(400, 'That variant is not offered on this listing');
    }
    const startTime = isHourly ? String(input.start_time || '') : '';
    const endTime = isHourly ? String(input.end_time || '') : '';
    const hash = digest(JSON.stringify({ who, start, end, guests, addonIds, notes, ...(formAnswers ? { formAnswers } : {}), ...(variant ? { variant: variant.id } : {}), ...(isHourly ? { startTime, endTime } : {}) }));
    const prev = await db.get('SELECT * FROM crm_rental_bookings WHERE listing_id=? AND request_key=? AND workspace_id=? AND project_id=?', [listing.id, input.request_key, scope.workspaceId, listing.project_id]);
    if (prev) {
      if (prev.payload_hash !== hash) fail(409, 'This booking key was already used for a different stay');
      return summary(prev, listing);
    }
    let quote; let outEnd = end;
    if (isHourly) {
      quote = P.priceHourly(listing, { date: start, start_time: startTime, end_time: endTime, guests, addonIds, variant_id: variant?.id });
      outEnd = addDay(start, quote.crosses_midnight ? 2 : 1); // the stay holds the day it starts, and the next day too when it runs past midnight
    } else {
      quote = P.priceStay(listing, { start, end, guests, addonIds, variant_id: variant?.id });
      if (quote.nights > MAX_STAY_NIGHTS) fail(400, 'A stay can be up to 365 nights');
    }
    if (start < today()) fail(409, 'Check-in cannot be in the past');
    const clash = isHourly ? await hourClash(db, scope.workspaceId, listing, start, startTime, endTime, 0)
      : variant ? await variantTaken(db, scope.workspaceId, listing, variant, start, end, 0)
      : unitsOn() ? await unitsTaken(db, scope.workspaceId, listing, start, end, 0) : await db.get("SELECT 1 AS x FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND start_date<? AND end_date>? LIMIT 1", [scope.workspaceId, listing.project_id, listing.id, end, start]);
    if (clash || await blockedBy(db, scope.workspaceId, scope.projectId, listing.id, start, outEnd)) fail(409, 'Those nights are no longer available');
    let contactId;
    const s = { workspaceId: listing.workspace_id, projectId: listing.project_id, userId: scope.userId ?? null };
    if (isPublic) {
      const match = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND merged_into_id IS NULL', [listing.project_id, listing.workspace_id, who.email]);
      contactId = match?.id || (await createContact(db, s, { name: who.name, email: who.email, phone: who.phone, source: 'rental' })).id;
    } else {
      const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [who.contact_id, listing.workspace_id, listing.project_id]);
      if (!c) fail(404, 'Contact not found');
      contactId = c.id;
    }
    const r = await db.run("INSERT INTO crm_rental_bookings (workspace_id, project_id, listing_id, contact_id, start_date, end_date, guests, addon_ids, price_lines, total_cents, status, source, notes, request_key, payload_hash, tax_cents, deposit_cents, cancel_secret, variant_id, variant_name, start_time, end_time) VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed',?,?,?,?,?,?,?,?,?,?,?)",
      [listing.workspace_id, listing.project_id, listing.id, contactId, start, outEnd, quote.guests, addonIds.length ? addonIds.join(',') : null, JSON.stringify(quote.lines), quote.total_cents, isPublic ? 'public' : 'manual', notes, input.request_key, hash, quote.tax_cents || 0, quote.deposit_cents || 0, P.newStaySecret(), variant?.id ?? null, variant?.name ?? '', startTime, endTime]);
    await activity(db, s, 'rental.booked', r.insertId, `${listing.name}: ${start} to ${outEnd}`);
    if (formRow) {
      const sub = await db.run('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, answers) VALUES (?,?,?,?,?,?,NULL,?)', [formRow.id, listing.workspace_id, listing.project_id, input.request_key, hash, contactId, JSON.stringify(formAnswers)]);
      await db.run('UPDATE crm_rental_bookings SET form_submission_id=? WHERE id=? AND workspace_id=? AND project_id=?', [sub.insertId, r.insertId, listing.workspace_id, listing.project_id]);
      await activity(db, s, 'form.submitted', sub.insertId, `${formRow.title} (rental booking)`);
    }
    // The workflow trigger is rental_booking (TRIGGER_FILTERS, workflow-ingest INGEST); its property filter reads the listing name.
    await emitEvent(db, s, 'rental_booking', contactId, { property: listing.name, check_in: start, check_out: outEnd, source: isPublic ? 'public' : 'manual', booking_id: r.insertId, listing_id: Number(listing.id) });
    await queueRentalNotices(db, s, r.insertId, 'booked', 'booked'); // W3.2 D-A2-100: only the messages switched on; every send passes the usual consent gates
    return summary(await db.get('SELECT * FROM crm_rental_bookings WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, listing.workspace_id, listing.project_id]), listing);
  });
}
async function withRetry(fn) { try { return await fn(); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return fn(); throw e; } }
export async function bookStay(scope, input) {
  const listing = await ownedListing({ get: one }, scope, input.listing_id);
  return withRetry(() => bookTx(scope, Number(listing.id), input, false));
}
export async function bookStayPublic(listing, input) {
  return withRetry(() => bookTx({ workspaceId: listing.workspace_id, projectId: listing.project_id, userId: null }, Number(listing.id), input, true));
}
async function cancelTx(db, scope, b, by) {
  await db.run("UPDATE crm_rental_bookings SET status='cancelled', cancelled_at=CURRENT_TIMESTAMP(3), cancelled_by=? WHERE id=? AND workspace_id=? AND project_id=?", [by, b.id, scope.workspaceId, scope.projectId]);
  await activity(db, scope, by === 'guest' ? 'rental.cancelled_by_guest' : 'rental.cancelled', b.id, `${b.start_date} to ${b.end_date}`);
  await queueRentalNotices(db, scope, b.id, 'cancelled', 'cancelled');
}
export async function cancelStay(scope, input) {
  return tx(async (db) => {
    const b = await db.get('SELECT * FROM crm_rental_bookings WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.booking_id, 'Booking'), scope.workspaceId, scope.projectId]);
    if (!b) fail(404, 'Booking not found');
    if (b.status === 'cancelled') return summary(b);
    await cancelTx(db, scope, b, 'staff');
    return { ...summary(b), status: 'cancelled' };
  });
}
// Changing a stay: new dates, guests, add-ons or notes. The price is worked out again from the listing's current rates; the stay never overlaps another or a blocked date.
export async function changeStay(scope, input) {
  return tx(async (db) => {
    const b = await db.get('SELECT * FROM crm_rental_bookings WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.booking_id, 'Booking'), scope.workspaceId, scope.projectId]);
    if (!b) fail(404, 'Booking not found');
    if (b.status !== 'confirmed') fail(409, 'A cancelled stay cannot be changed');
    const listing = await db.get('SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [b.listing_id, scope.workspaceId, scope.projectId]);
    const has = (k) => input[k] !== undefined && input[k] !== '';
    const start = has('start') ? validDay(input.start, 'Check-in') : b.start_date; const end = has('end') ? validDay(input.end, 'Check-out') : b.end_date;
    const guests = has('guests') ? Number(input.guests) : Number(b.guests);
    const addonIds = input.addon_ids !== undefined ? idList(input.addon_ids, 'Add-on') : (b.addon_ids ? b.addon_ids.split(',').map(Number) : []);
    const notes = input.notes !== undefined ? str(input.notes, { max: 1000, label: 'Notes' }) : b.notes;
    if (start !== b.start_date && start < today()) fail(409, 'Check-in cannot be in the past');
    // Batch R2: a change keeps (or moves) the stay's variant and, on an hourly listing, its times.
    const isHourly = rateUnitsOn() && listing.rate_unit === 'hour';
    const variantId = variantsOn() ? (input.variant_id !== undefined ? input.variant_id : b.variant_id) : null;
    const variant = variantId ? P.findVariant(listing, variantId) : null;
    if (variantId && !variant) fail(400, 'That variant is not offered on this listing');
    const startTime = isHourly ? String(input.start_time ?? b.start_time ?? '') : '';
    const endTime = isHourly ? String(input.end_time ?? b.end_time ?? '') : '';
    let quote; let outEnd = end;
    if (isHourly) {
      const startDay = ymd(start);
      quote = P.priceHourly(listing, { date: startDay, start_time: startTime, end_time: endTime, guests, addonIds, variant_id: variant?.id });
      outEnd = addDay(startDay, quote.crosses_midnight ? 2 : 1);
    } else {
      quote = P.priceStay(listing, { start, end, guests, addonIds, variant_id: variant?.id });
      if (quote.nights > MAX_STAY_NIGHTS) fail(400, 'A stay can be up to 365 nights');
    }
    const clash = isHourly ? await hourClash(db, scope.workspaceId, listing, ymd(start), startTime, endTime, b.id)
      : variant ? await variantTaken(db, scope.workspaceId, listing, variant, start, end, b.id)
      : unitsOn() ? await unitsTaken(db, scope.workspaceId, listing, start, end, b.id) : await db.get("SELECT 1 AS x FROM crm_rental_bookings WHERE workspace_id=? AND project_id=? AND listing_id=? AND status='confirmed' AND id<>? AND start_date<? AND end_date>? LIMIT 1", [scope.workspaceId, scope.projectId, listing.id, b.id, end, start]);
    if (clash || await blockedBy(db, scope.workspaceId, scope.projectId, listing.id, start, outEnd)) fail(409, 'Those nights are not available');
    await db.run('UPDATE crm_rental_bookings SET start_date=?, end_date=?, guests=?, addon_ids=?, price_lines=?, total_cents=?, tax_cents=?, deposit_cents=?, notes=?, variant_id=?, variant_name=?, start_time=?, end_time=? WHERE id=? AND workspace_id=? AND project_id=?',
      [start, outEnd, quote.guests, addonIds.length ? addonIds.join(',') : null, JSON.stringify(quote.lines), quote.total_cents, quote.tax_cents || 0, quote.deposit_cents || 0, notes, variant?.id ?? null, variant?.name ?? '', startTime, endTime, b.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'rental.changed', b.id, `${listing.name}: ${start} to ${outEnd}`);
    await queueRentalNotices(db, scope, b.id, 'changed', `changed:${start}:${outEnd}:${quote.total_cents}`);
    return summary(await db.get('SELECT * FROM crm_rental_bookings WHERE id=? AND workspace_id=? AND project_id=?', [b.id, scope.workspaceId, scope.projectId]), listing);
  });
}

// ---------- the guest's own cancel link (D-A2-040) ----------
// The link carries an HMAC of the booking's own secret; a wrong or malformed one is a plain "unavailable", the same as a booking that does not exist.
export async function publicStay(listing, bookingId, token) {
  const id = Number(bookingId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const b = await one('SELECT * FROM crm_rental_bookings WHERE id=? AND listing_id=? AND workspace_id=? AND project_id=?', [id, listing.id, listing.workspace_id, listing.project_id]);
  if (!b || !P.stayTokenOk(b.cancel_secret, b.id, token)) return null;
  return { ...summary(b), listing_name: listing.name, cancel_days: Number(listing.cancel_days), cancel_problem: b.status === 'cancelled' ? null : P.cancelProblem(listing.cancel_days, b.start_date, today()) };
}
export async function cancelStayPublic(listing, bookingId, token) {
  const id = Number(bookingId);
  return tx(async (db) => {
    const b = Number.isSafeInteger(id) && id > 0 ? await db.get('SELECT * FROM crm_rental_bookings WHERE id=? AND listing_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, listing.id, listing.workspace_id, listing.project_id]) : null;
    if (!b || !P.stayTokenOk(b.cancel_secret, b.id, token)) fail(404, 'This stay link is unavailable');
    if (b.status === 'cancelled') return { ...summary(b), status: 'cancelled' };
    const problem = P.cancelProblem(listing.cancel_days, b.start_date, today());
    if (problem) fail(409, problem);
    await cancelTx(db, { workspaceId: listing.workspace_id, projectId: listing.project_id, userId: null }, b, 'guest');
    return { ...summary(b), status: 'cancelled' };
  });
}

export async function listStays(scope, { listingId = null, from = null, to = null, includeCancelled = false } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let where = 'b.workspace_id=? AND b.project_id=?';
  if (listingId) { where += ' AND b.listing_id=?'; args.push(idOf(listingId, 'Listing')); }
  if (from) { where += ' AND b.end_date>?'; args.push(validDay(from, 'From')); }
  if (to) { where += ' AND b.start_date<?'; args.push(validDay(to, 'To')); }
  if (!includeCancelled) where += " AND b.status='confirmed'";
  const rows = await q(`SELECT b.*, l.name AS listing_name, l.token AS listing_token, l.cancel_days AS listing_cancel_days, c.name AS contact_name FROM crm_rental_bookings b JOIN crm_rental_listings l ON l.id=b.listing_id AND l.workspace_id=b.workspace_id
    JOIN crm_contacts c ON c.id=b.contact_id AND c.workspace_id=b.workspace_id WHERE ${where} ORDER BY b.start_date, b.id LIMIT 500`, args);
  const out = rows.map((b) => ({ ...summary(b, { token: b.listing_token, cancel_days: b.listing_cancel_days }), listing_name: b.listing_name, contact_name: b.contact_name, notes: b.notes, source: b.source, cancelled_by: b.cancelled_by || null }));
  if (!formsOn()) return out;
  // Lane B D-A2-029: the guest's answers to the listing's form, as [{label, value}] in the form's field order.
  const subIds = [...new Set(rows.map((b) => Number(b.form_submission_id)).filter(Boolean))];
  if (!subIds.length) return out;
  const subs = await q(`SELECT s.id, s.answers, f.fields, f.title FROM crm_submissions s JOIN crm_forms f ON f.id=s.form_id AND f.workspace_id=s.workspace_id WHERE s.workspace_id=? AND s.project_id=? AND s.id IN (${subIds.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...subIds]);
  const by = new Map(subs.map((s) => [Number(s.id), s]));
  return out.map((st, i) => {
    const s = by.get(Number(rows[i].form_submission_id));
    if (!s) return st;
    const given = (() => { try { const x = typeof s.answers === 'string' ? JSON.parse(s.answers || '{}') : s.answers; return x && typeof x === 'object' && !Array.isArray(x) ? x : {}; } catch { return {}; } })();
    return { ...st, form_title: s.title, form_answers: formFields(s).filter((f) => given[f.key] !== undefined && given[f.key] !== '').map((f) => ({ label: f.label, value: typeof given[f.key] === 'boolean' ? (given[f.key] ? 'Yes' : 'No') : typeof given[f.key] === 'object' ? Object.values(given[f.key]).filter(Boolean).join(', ') : String(given[f.key]) })) };
  });
}
// Lane B D-A2-029: the forms of this project a listing can carry, and a listing's form as a guest sees it (no hidden fields).
export async function formChoices(scope) {
  return (await q('SELECT id, title, active FROM crm_forms WHERE workspace_id=? AND project_id=? ORDER BY title, id LIMIT 200', [scope.workspaceId, scope.projectId])).map((f) => ({ id: Number(f.id), title: f.title, active: !!Number(f.active) }));
}
export async function guestForm(listing) {
  if (!formsOn() || listing?.form_id == null) return null;
  const f = await one('SELECT id, title, fields FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [listing.form_id, listing.workspace_id, listing.project_id]);
  if (!f) return null;
  return { id: Number(f.id), title: f.title, fields: formFields(f).filter((x) => x.type !== 'hidden').map((x) => ({ key: x.key, label: x.label, type: x.type, required: !!x.required, options: Array.isArray(x.options) ? x.options : [], ...(x.min !== undefined ? { min: x.min } : {}), ...(x.max !== undefined ? { max: x.max } : {}) })) };
}
// W3.3 D-A2-097: the listings against the nights, read only (CRM_RENTAL_GRID). A cell is a night: booked (with the count of units taken, when
// units are on), blocked, or free. Guest names are never in the grid, so a person who sees the page sees only what the listing is booked for.
export async function rentalGrid(scope, input = {}) {
  const from = input.from ? validDay(input.from, 'From') : today();
  const days = Math.min(Math.max(Number(input.days) || 14, 1), 31);
  const dates = Array.from({ length: days }, (_, i) => addDay(from, i));
  const to = addDay(from, days);
  const listings = await listListings(scope);
  const data = await spansFor(scope.workspaceId, scope.projectId, listings.map((l) => Number(l.id)), from, to);
  const rows = listings.map((l) => {
    const d = data.get(Number(l.id)) || { stays: [], blocks: [] };
    const cells = nightTable(d.stays, from, to, d.blocks).map((n) => ({ day: n.day, blocked: n.blocked, taken: n.taken }));
    return { id: Number(l.id), name: l.name, units: Number(l.units || 1), active: l.active, cells };
  });
  return { from, days, dates, rows };
}
export { stayOverlaps };
