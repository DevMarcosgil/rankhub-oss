// W6.3 taxes, the database side (the rules are in src/crm/tax-w63.js). Tax categories on products (D-A6-003), the project's own rate table
// and Automatic tax (GHL-09), and the two switches on the payment settings: "prices include tax" (GHL-169) and "Automatic tax".
// Every read and write carries the workspace and the project. Nothing here calls an outside tax service.
// Who: the Payments page gates these by the pay.taxes key (src/crm/pay-perm-w61.js ACTION_AREA); a role with no pay.* key needs an owner or admin.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { CATEGORY_KINDS, percentToBp, lookupRate, parseRateCsv, zipOf } from './tax-w63.js';

const yes = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
const LIMIT = 500;

// ---------- tax categories ----------
export async function listCategories(scope, { archived = false } = {}) {
  return q(`SELECT * FROM crm_tax_categories WHERE workspace_id=? AND project_id=?${archived ? '' : ' AND archived_at IS NULL'} ORDER BY archived_at IS NOT NULL, name LIMIT 100`, [scope.workspaceId, scope.projectId]);
}
export async function saveCategory(scope, input) {
  const name = str(input.name, { max: 60, min: 1, label: 'Category name' });
  const kind = CATEGORY_KINDS.includes(input.kind) ? input.kind : fail(400, 'Choose taxable, exempt or its own rate');
  const bp = kind === 'rate' ? percentToBp(input.rate, 'Category rate') : null;
  const archive = yes(input.archived);
  try {
    return await tx(async (db) => {
      if (input.category_id) {
        const c = await db.get('SELECT id, archived_at FROM crm_tax_categories WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.category_id, 'Category'), scope.workspaceId, scope.projectId]);
        if (!c) fail(404, 'Tax category not found');
        await db.run('UPDATE crm_tax_categories SET name=?, kind=?, rate_bp=?, archived_at=? WHERE id=? AND workspace_id=? AND project_id=?', [name, kind, bp, archive ? (c.archived_at || new Date()) : null, c.id, scope.workspaceId, scope.projectId]);
        await activity(db, scope, 'tax_category.saved', c.id, `${name} (${kind})${archive ? ' archived' : ''}`);
        return { id: Number(c.id), kind, rate_bp: bp, archived: !!archive };
      }
      const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_tax_categories WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
      if (n >= 100) fail(400, 'Use up to 100 tax categories');
      const r = await db.run('INSERT INTO crm_tax_categories (workspace_id, project_id, name, kind, rate_bp) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, kind, bp]);
      await activity(db, scope, 'tax_category.saved', r.insertId, `${name} (${kind})`);
      return { id: Number(r.insertId), kind, rate_bp: bp, archived: false };
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, 'A tax category with this name exists');
    throw e;
  }
}
// A category id for a product: blank = none; otherwise a live category of THIS project or a 404 (never another project's).
export async function categoryIdFor(db, scope, raw) {
  if (raw === undefined || raw === null || raw === '' || raw === '0' || raw === 0) return null;
  const c = await db.get('SELECT id FROM crm_tax_categories WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(raw, 'Tax category'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Tax category not found');
  return Number(c.id);
}

// ---------- the project's own rate table ----------
export async function listLocations(scope, { limit = LIMIT } = {}) {
  return q('SELECT * FROM crm_tax_locations WHERE workspace_id=? AND project_id=? ORDER BY country, state, county, city, zip LIMIT ?', [scope.workspaceId, scope.projectId, Math.min(Number(limit) || LIMIT, 2000)]);
}
const placeOf = (input) => ({
  country: String(input.country || 'US').trim().toUpperCase(), state: String(input.state || '').trim().toUpperCase(),
  county: str(input.county, { max: 80, label: 'County' }), city: str(input.city, { max: 80, label: 'City' }), zip: String(input.zip || '').trim() ? (zipOf(input.zip) || fail(400, 'ZIP must be five digits')) : '',
  label: str(input.label, { max: 80, label: 'Label' }),
});
export async function saveLocation(scope, input) {
  const p = placeOf(input);
  if (!/^[A-Z]{2}$/.test(p.country)) fail(400, 'Country is a two-letter code');
  if (p.state && !/^[A-Z0-9-]{1,10}$/.test(p.state)) fail(400, 'State is a region code like KY');
  if (!p.state && !p.zip) fail(400, 'Give a state or a ZIP');
  const bp = percentToBp(input.rate, 'Rate');
  const active = input.active === undefined ? 1 : yes(input.active);
  try {
    if (input.location_id) {
      const r = await q('UPDATE crm_tax_locations SET country=?, state=?, county=?, city=?, zip=?, label=?, rate_bp=?, active=? WHERE id=? AND workspace_id=? AND project_id=?', [p.country, p.state, p.county, p.city, p.zip, p.label, bp, active, idOf(input.location_id, 'Rate row'), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Rate row not found');
      return { id: Number(input.location_id), rate_bp: bp };
    }
    const n = Number((await one('SELECT COUNT(*) AS n FROM crm_tax_locations WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 5000) fail(400, 'Use up to 5000 rate rows');
    const r = await q('INSERT INTO crm_tax_locations (workspace_id, project_id, country, state, county, city, zip, label, rate_bp, active) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.country, p.state, p.county, p.city, p.zip, p.label, bp, active]);
    return { id: Number(r.insertId), rate_bp: bp };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, 'That place is already in the table. Edit its row instead.');
    throw e;
  }
}
export async function removeLocation(scope, input) {
  const r = await q('DELETE FROM crm_tax_locations WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.location_id, 'Rate row'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Rate row not found');
  return { removed: true };
}
// CSV import: all-or-nothing. A bad line refuses the whole file and names the line. A place already in the table is updated, not doubled.
export async function importLocations(scope, input) {
  const { rows, errors } = parseRateCsv(input.csv ?? input.text ?? '');
  if (errors.length) fail(400, errors.slice(0, 5).join('. ') + (errors.length > 5 ? `. And ${errors.length - 5} more.` : ''));
  if (!rows.length) fail(400, 'The file has no rate rows');
  return tx(async (db) => {
    const have = Number((await db.get('SELECT COUNT(*) AS n FROM crm_tax_locations WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    let added = 0; let updated = 0;
    for (const r of rows) {
      const ex = await db.get('SELECT id FROM crm_tax_locations WHERE project_id=? AND country=? AND state=? AND county=? AND city=? AND zip=?', [scope.projectId, r.country, r.state, r.county, r.city, r.zip]);
      if (ex) { await db.run('UPDATE crm_tax_locations SET rate_bp=?, label=?, active=1 WHERE id=? AND workspace_id=?', [r.rate_bp, r.label, ex.id, scope.workspaceId]); updated++; continue; }
      if (have + added >= 5000) fail(400, 'Use up to 5000 rate rows');
      await db.run('INSERT INTO crm_tax_locations (workspace_id, project_id, country, state, county, city, zip, label, rate_bp, active) VALUES (?,?,?,?,?,?,?,?,?,1)', [scope.workspaceId, scope.projectId, r.country, r.state, r.county, r.city, r.zip, r.label, r.rate_bp]);
      added++;
    }
    await activity(db, scope, 'tax_locations.imported', 0, `${added} added, ${updated} updated`);
    return { added, updated };
  });
}

// ---------- Automatic tax ----------
// The rate row for an address from this project's own table, or null (no match: the document keeps the project's rate). db is a handle with .all.
export async function autoRateFor(db, scope, addr) {
  const rows = await db.all("SELECT id, country, state, county, city, zip, rate_bp, active FROM crm_tax_locations WHERE workspace_id=? AND project_id=? AND active=1 AND country=?", [scope.workspaceId, scope.projectId, String(addr?.country || 'US').toUpperCase() || 'US']);
  const hit = lookupRate(rows, addr ? { country: addr.country, state: addr.state, county: addr.county, city: addr.city, zip: addr.postal ?? addr.zip } : {});
  return hit ? { id: Number(hit.id), rate_bp: Number(hit.rate_bp) } : null;
}
// Picks the rate again for a DRAFT document from its customer's address (after the address changed). Returns the new figures.
export async function applyAutoTax(scope, input) {
  const pay = await import('./payments.js');
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (!pay.editable(d)) fail(409, 'Only drafts can be edited');
    const s = await db.get('SELECT auto_tax FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    if (Number(s?.auto_tax) !== 1) fail(409, 'Turn on Automatic tax in the payment settings first.');
    const c = await db.get('SELECT city, state, postal, country FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [d.contact_id, scope.workspaceId, scope.projectId]);
    const hit = c ? await autoRateFor(db, scope, c) : null;
    if (!hit) fail(404, 'No rate in your table matches this customer\'s address. Add the place to the rate table or set the rate by hand.');
    await db.run('UPDATE crm_documents SET tax_rate_bp=?, tax_location_id=?, tax_rate_id=NULL WHERE id=? AND workspace_id=? AND project_id=?', [hit.rate_bp, hit.id, d.id, scope.workspaceId, scope.projectId]);
    const t = await pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]));
    return { id: Number(d.id), tax_rate_bp: hit.rate_bp, tax_cents: Number(t.tax), total_cents: Number(t.total) };
  });
}
// The two switches. Absent = keep.
export async function saveTaxOptions(scope, input) {
  const hasT = input.tax_inclusive !== undefined; const hasA = input.auto_tax !== undefined;
  if (!hasT && !hasA) fail(400, 'Say what to change: tax_inclusive or auto_tax');
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_inclusive, auto_tax) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE tax_inclusive=IF(?, VALUES(tax_inclusive), tax_inclusive), auto_tax=IF(?, VALUES(auto_tax), auto_tax), updated_at=CURRENT_TIMESTAMP(3)',
    [scope.projectId, scope.workspaceId, yes(input.tax_inclusive), yes(input.auto_tax), hasT ? 1 : 0, hasA ? 1 : 0]);
  const s = await one('SELECT tax_inclusive, auto_tax FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return { tax_inclusive: Number(s.tax_inclusive), auto_tax: Number(s.auto_tax) };
}
