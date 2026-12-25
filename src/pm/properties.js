// src/pm/properties.js — realty field RF1: properties, units, owners and their shares, contacts by role, and the link
// from a Field job to a property and unit. Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-
// design.md (Data model 210-212, routes 1-3, Decisions 3, 4 and 8). Same rules as src/field/store.js: every function takes
// a scope { workspaceId, projectId, userId }; money is cents; a blank approval limit is NULL ("always ask the owner");
// every change lands in field_log (kind 'property', no amounts in the text) and crm_activity. The pages check the
// permission keys (src/tools/field-pm.js); the listed-properties restriction (src/pm/access.js) is checked here on every
// read and lock, so REST and MCP, which run the same handlers, cannot reach an unlisted property either.
import { rentalContact as contactOf,newRentalContact } from './contacts.js';
import crypto from 'node:crypto';
import {requireBedEdit,rentalUnitSql} from './beds-access.js';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, centsOf, dateOf, fmtDate, businessDay, retryTx, createJob } from '../field/store.js';
import { pinOf } from '../field/jobs-org.js';
import { requireJobAccess, jobFilterSql } from '../field/job-access.js';
import { requirePropertyAccess, propertyFilterSql, hasPropertyRestriction } from './access.js';

export const KINDS = ['residential', 'commercial', 'association'];
export const STATUSES = ['managed', 'listing', 'both', 'inactive'];
export const UNIT_STATUSES = ['vacant', 'occupied', 'notice', 'turn', 'offline'];
export const CONTACT_ROLES = ['owner', 'tenant', 'cosigner', 'occupant', 'seller', 'buyer', 'vendor'];
export const SINGLE_UNIT = 'Main';
const LOG = 'property';
const MAX_UNITS = 500;

// ---------- input helpers ----------
const num = (v) => (v == null ? null : Number(v));
const blank = (v) => v == null || String(v).trim() === '';
const has = (input, k) => input[k] !== undefined;
function pickOf(v, list, label, dflt) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return dflt;
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}
function stateOf(v) {
  const s = String(v ?? '').trim().toUpperCase();
  if (s && !/^[A-Z]{2}$/.test(s)) fail(400, 'State must be two letters like KY');
  return s;
}
function postalOf(v) {
  const s = String(v ?? '').trim();
  if (s && !/^\d{5}(-\d{4})?$/.test(s)) fail(400, 'ZIP must look like 40475 or 40475-1234');
  return s;
}
function intOf(v, label, max) {
  if (blank(v)) return null;
  const n = Number(String(v).trim());
  if (!Number.isInteger(n) || n < 0 || n > max) fail(400, `${label} must be a whole number from 0 to ${max}`);
  return n;
}
function bathsOf(v) {
  if (blank(v)) return null;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n) || n < 0 || n > 99.5 || n * 2 !== Math.round(n * 2)) fail(400, 'Baths must be a number like 1, 1.5 or 2');
  return n;
}
// A share typed as a percent ("50", "33.33", "40%") -> basis points (10000 = 100%).
export function pctBpOf(v) {
  const s = String(v ?? '').trim().replace(/%$/, '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) fail(400, 'Share must be a percent like 50 or 33.33');
  const bp = Math.round(Number(s) * 100);
  if (bp <= 0 || bp > 10000) fail(400, 'Share must be more than 0 and at most 100 percent');
  return bp;
}
export const pctText = (bp) => `${(Number(bp) / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const newQr = () => crypto.randomBytes(16).toString('hex'); // the shape of src/field/share.js newToken
const checkRev = (row, input, what) => {
  if (!blank(input.revision) && Number(input.revision) !== Number(row.revision)) fail(409, `This ${what} changed since the page loaded. Reload it and try again.`);
};
// "A, B, 101" or one per line -> distinct labels in any case; blank = a single home with one unit Main.
function unitLabelsOf(v) {
  const seen = new Map();
  for (const raw of Array.isArray(v) ? v : String(v ?? '').split(/[\r\n,]+/)) {
    const s = String(raw).trim();
    if (!s) continue;
    if (s.length > 40) fail(400, `Unit "${s.slice(0, 40)}" is longer than 40 characters`);
    if (!seen.has(s.toLowerCase())) seen.set(s.toLowerCase(), s);
  }
  if (seen.size > MAX_UNITS) fail(400, `A property holds at most ${MAX_UNITS} units`);
  return seen.size ? [...seen.values()] : [SINGLE_UNIT];
}
function propertyFields(input, base = {}) {
  const f = {
    name: has(input, 'name') ? str(input.name, { max: 160, min: 1, label: 'Property name' }) : base.name,
    kind: has(input, 'kind') ? pickOf(input.kind, KINDS, 'Kind', 'residential') : (base.kind || 'residential'),
    address_line1: has(input, 'address_line1') ? str(input.address_line1, { max: 255, label: 'Address' }) : (base.address_line1 || ''),
    city: has(input, 'city') ? str(input.city, { max: 80, label: 'City' }) : (base.city || ''),
    state: has(input, 'state') ? stateOf(input.state) : (base.state || ''),
    postal: has(input, 'postal') ? postalOf(input.postal) : (base.postal || ''),
    status: has(input, 'status') ? pickOf(input.status, STATUSES, 'Status', 'managed') : (base.status || 'managed'),
    approval_limit_cents: has(input, 'approval_limit') ? centsOf(input.approval_limit, 'Approval limit') : num(base.approval_limit_cents),
    reserve_cents: has(input, 'reserve') ? (centsOf(input.reserve, 'Reserve') ?? 0) : Number(base.reserve_cents || 0),
    notes: has(input, 'notes') ? (str(input.notes, { max: 5000, label: 'Notes' }) || null) : (base.notes ?? null),
  };
  if (!f.name) fail(400, 'Property name is required');
  return f;
}
function unitFields(input, base = {}) {
  return {
    label: has(input, 'label') ? str(input.label, { max: 40, min: 1, label: 'Unit' }) : base.label,
    beds: has(input, 'beds') ? intOf(input.beds, 'Beds', 50) : num(base.beds),
    baths: has(input, 'baths') ? bathsOf(input.baths) : num(base.baths),
    sqft: has(input, 'sqft') ? intOf(input.sqft, 'Square feet', 10000000) : num(base.sqft),
    market_rent_cents: has(input, 'market_rent') ? centsOf(input.market_rent, 'Market rent') : num(base.market_rent_cents),
    status: has(input, 'status') ? pickOf(input.status, UNIT_STATUSES, 'Unit status', 'vacant') : (base.status || 'vacant'),
  };
}

// ---------- shapes ----------
function shapeProperty(p) {
  return {
    id: Number(p.id), name: p.name, kind: p.kind, address_line1: p.address_line1, city: p.city, state: p.state, postal: p.postal,
    lat: num(p.lat), lng: num(p.lng), status: p.status, approval_limit_cents: num(p.approval_limit_cents), reserve_cents: Number(p.reserve_cents || 0),
    mgmt_document_id: num(p.mgmt_document_id), notes: p.notes || '', archived_at: p.archived_at || null, revision: Number(p.revision),
  };
}
function shapeUnit(u) {
  return {
    id: Number(u.id), property_id: Number(u.property_id), property_name: u.property_name ?? null, label: u.label, beds: num(u.beds), baths: num(u.baths),
    sqft: num(u.sqft), market_rent_cents: num(u.market_rent_cents), status: u.status, qr_token: u.qr_token, revision: Number(u.revision), jobs: Number(u.jobs || 0),
  };
}

// ---------- locks ----------
async function lockProperty(db, scope, id, { live = true } = {}) {
  const pid = idOf(id, 'Property');
  await requirePropertyAccess(scope, pid);
  const row = await db.get('SELECT * FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [pid, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Property not found');
  if (live && row.archived_at) fail(409, 'This property is archived. Restore it first.');
  return row;
}
async function lockUnit(db, scope, id) {
  const u = await db.get('SELECT * FROM pm_units WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Unit'), scope.workspaceId, scope.projectId]);
  if (!u) fail(404, 'Unit not found');
  await requirePropertyAccess(scope, u.property_id, 'Unit not found');
  const p = await db.get('SELECT name, archived_at FROM pm_properties WHERE id=?', [u.property_id]);
  if (p?.archived_at) fail(409, 'This property is archived. Restore it first.');
  return { ...u, property_name: p?.name ?? '' };
}
async function unitOn(db, property, unitId) {
  if (blank(unitId)) return null;
  const u = await db.get('SELECT id, label FROM pm_units WHERE id=? AND property_id=? AND workspace_id=? AND project_id=?', [idOf(unitId, 'Unit'), property.id, property.workspace_id, property.project_id]);
  if (!u) fail(404, 'Unit not found on this property');
  return u;
}
async function documentOf(db, scope, v) {
  if (blank(v)) return null;
  const d = await db.get('SELECT id FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(v, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  return Number(d.id);
}
export async function insertUnit(db, scope, propertyId, input) {
  const u = unitFields(input);
  if (!u.label) fail(400, 'Unit is required');
  try {
    const r = await db.run('INSERT INTO pm_units (workspace_id, project_id, property_id, label, beds, baths, sqft, market_rent_cents, status, qr_token) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, propertyId, u.label, u.beds, u.baths, u.sqft, u.market_rent_cents, u.status, newQr()]);
    return { id: Number(r.insertId), label: u.label };
  } catch (e) {
    if (e.errno === 1062) fail(409, `Unit ${u.label} is already on this property`);
    throw e;
  }
}

// ---------- properties ----------
export async function createProperty(scope, input) {
  const f = propertyFields(input);
  const pin = pinOf(input);
  const labels = unitLabelsOf(input.unit_labels);
  return tx(async (db) => {
    f.mgmt_document_id = await documentOf(db, scope, input.mgmt_document_id);
    const cols = Object.keys(f);
    const r = await db.run(`INSERT INTO pm_properties (workspace_id, project_id, lat, lng, ${cols.join(', ')}) VALUES (?,?,?,?,${cols.map(() => '?').join(',')})`,
      [scope.workspaceId, scope.projectId, pin?.lat ?? null, pin?.lng ?? null, ...cols.map((c) => f[c])]);
    for (const label of labels) await insertUnit(db, scope, r.insertId, { label });
    await writeLog(db, scope, null, LOG, `Property "${f.name}" added with ${labels.length} unit${labels.length === 1 ? '' : 's'} (${labels.join(', ')})`);
    await activity(db, scope, 'pm.property.created', r.insertId, f.name);
    return { id: Number(r.insertId), name: f.name, units: labels.length };
  });
}

export async function updateProperty(scope, input) {
  return tx(async (db) => {
    const row = await lockProperty(db, scope, input.property_id || input.id);
    checkRev(row, input, 'property');
    const f = propertyFields(input, row);
    if (has(input, 'mgmt_document_id')) f.mgmt_document_id = await documentOf(db, scope, input.mgmt_document_id);
    const before = (k) => (['approval_limit_cents', 'reserve_cents', 'mgmt_document_id'].includes(k) ? num(row[k]) : row[k]);
    const changed = Object.keys(f).filter((k) => String(f[k] ?? '') !== String(before(k) ?? ''));
    const sets = Object.keys(f).map((c) => `${c}=?`);
    const args = Object.keys(f).map((c) => f[c]);
    if (has(input, 'lat') || has(input, 'lng')) {
      const pin = pinOf(input);
      if (String(pin?.lat ?? '') !== String(num(row.lat) ?? '') || String(pin?.lng ?? '') !== String(num(row.lng) ?? '')) changed.push('location');
      sets.push('lat=?', 'lng=?');
      args.push(pin?.lat ?? null, pin?.lng ?? null);
    }
    await db.run(`UPDATE pm_properties SET ${sets.join(', ')}, revision=revision+1 WHERE id=?`, [...args, row.id]);
    if (changed.length) await writeLog(db, scope, null, LOG, `Property "${f.name}" changed: ${changed.join(', ')}`);
    await activity(db, scope, 'pm.property.updated', row.id, f.name);
    return { id: Number(row.id), revision: Number(row.revision) + 1, changed };
  });
}

export async function archiveProperty(scope, input) {
  const restore = !blank(input.restore) && /^(1|true|on|yes)$/i.test(String(input.restore));
  return tx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id || input.id, { live: false });
    if (restore ? !p.archived_at : p.archived_at) return { id: Number(p.id), archived: !restore, unchanged: true };
    await db.run(`UPDATE pm_properties SET archived_at=${restore ? 'NULL' : 'NOW()'}, revision=revision+1 WHERE id=?`, [p.id]);
    await writeLog(db, scope, null, LOG, `Property "${p.name}" ${restore ? 'restored' : 'archived'}`);
    await activity(db, scope, restore ? 'pm.property.restored' : 'pm.property.archived', p.id, p.name);
    return { id: Number(p.id), archived: !restore };
  });
}

// Owners of the given properties, live shares first (largest first), then ended ones. all=false: live shares only.
async function ownersOf(scope, ids, { all = false } = {}) {
  if (!ids.length) return [];
  const rows = await q(`SELECT o.id, o.property_id, o.contact_id, o.company_id, o.pct_bp, o.from_on, o.to_on, COALESCE(c.name, co.name) AS name
    FROM pm_ownerships o LEFT JOIN crm_contacts c ON c.id=o.contact_id LEFT JOIN crm_companies co ON co.id=o.company_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.property_id IN (?)${all ? '' : ' AND o.to_on IS NULL'}
    ORDER BY o.to_on IS NOT NULL, o.pct_bp DESC, o.id`, [scope.workspaceId, scope.projectId, ids]);
  return rows.map((o) => ({
    id: Number(o.id), property_id: Number(o.property_id), contact_id: Number(o.contact_id), company_id: Number(o.company_id), name: o.name || '(removed)',
    pct_bp: Number(o.pct_bp), share: pctText(o.pct_bp), from_on: fmtDate(o.from_on), to_on: fmtDate(o.to_on), active: o.to_on == null,
  }));
}

export async function listProperties(scope, input = {}) {
  const vis = await propertyFilterSql(scope, 'p.id');
  const args = [scope.workspaceId, scope.projectId];
  let where = `p.workspace_id=? AND p.project_id=? AND p.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'}`;
  const search = String(input.search ?? '').trim();
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where += ' AND (p.name LIKE ? OR p.address_line1 LIKE ? OR p.city LIKE ?)';
    args.push(like, like, like);
  }
  const rows = await q(`SELECT p.*,
      (SELECT COUNT(*) FROM pm_units u WHERE u.workspace_id=p.workspace_id AND u.project_id=p.project_id AND u.property_id=p.id AND ${rentalUnitSql}) AS units,
      (SELECT COUNT(*) FROM pm_units u WHERE u.workspace_id=p.workspace_id AND u.project_id=p.project_id AND u.property_id=p.id AND u.status='vacant' AND ${rentalUnitSql}) AS vacant,
      (SELECT COUNT(*) FROM field_jobs j WHERE j.project_id=p.project_id AND j.property_id=p.id AND j.archived_at IS NULL AND j.deleted_at IS NULL) AS jobs,
      (SELECT COUNT(*) FROM pm_requests r WHERE r.project_id=p.project_id AND r.property_id=p.id AND r.status IN ('new', 'triaged', 'scheduled', 'waiting_owner')) AS requests
    FROM pm_properties p WHERE ${where}${vis.sql} ORDER BY p.name, p.id LIMIT 500`, [...args, ...vis.args]);
  const owners = await ownersOf(scope, rows.map((r) => Number(r.id)));
  return rows.map((r) => ({ ...shapeProperty(r), units: Number(r.units), vacant: Number(r.vacant), jobs: Number(r.jobs), requests: Number(r.requests), owners: owners.filter((o) => o.property_id === Number(r.id)) }));
}

export async function readProperty(scope, id) {
  const pid = idOf(id, 'Property');
  await requirePropertyAccess(scope, pid);
  const p = await one('SELECT * FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Property not found');
  const units = await q(`SELECT u.*, (SELECT COUNT(*) FROM field_jobs j WHERE j.unit_id=u.id AND j.archived_at IS NULL AND j.deleted_at IS NULL) AS jobs
    FROM pm_units u WHERE u.property_id=? AND u.workspace_id=? AND u.project_id=? ORDER BY u.label, u.id`, [pid, scope.workspaceId, scope.projectId]);
  const people = await q(`SELECT r.id, r.contact_id, r.role, r.unit_id, c.name, u.label AS unit_label FROM pm_contact_roles r
    JOIN crm_contacts c ON c.id=r.contact_id LEFT JOIN pm_units u ON u.id=r.unit_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.property_id=? ORDER BY c.name, r.role, r.id`, [scope.workspaceId, scope.projectId, pid]);
  const only = await jobFilterSql(scope, 'j.id');
  const jobs = await q(`SELECT j.id, j.job_code, j.type, j.status, j.unit_id, u.label AS unit_label FROM field_jobs j LEFT JOIN pm_units u ON u.id=j.unit_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.property_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL${only.sql}
    ORDER BY j.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, pid, ...only.args]);
  const doc = p.mgmt_document_id ? await one('SELECT id, name FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [p.mgmt_document_id, scope.workspaceId, scope.projectId]) : null;
  return {
    property: shapeProperty(p),
    units: units.map(shapeUnit),
    owners: await ownersOf(scope, [pid], { all: true }),
    people: people.map((x) => ({ id: Number(x.id), contact_id: Number(x.contact_id), role: x.role, unit_id: Number(x.unit_id) || null, unit_label: x.unit_label ?? null, name: x.name })),
    jobs: jobs.map((j) => ({ id: Number(j.id), job_code: j.job_code, type: j.type, status: j.status, unit_id: num(j.unit_id), unit_label: j.unit_label ?? null })),
    mgmt_document: doc ? { id: Number(doc.id), name: doc.name } : null,
  };
}

// ---------- units ----------
export async function createUnit(scope, input) {
  return tx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id);
    const n = await db.get('SELECT COUNT(*) AS n FROM pm_units WHERE property_id=?', [p.id]);
    if (Number(n.n) >= MAX_UNITS) fail(409, `A property holds at most ${MAX_UNITS} units`);
    const u = await insertUnit(db, scope, p.id, input);
    await writeLog(db, scope, null, LOG, `Unit ${u.label} added to "${p.name}"`);
    await activity(db, scope, 'pm.unit.created', u.id, `${p.name}: ${u.label}`);
    return { id: u.id, property_id: Number(p.id), label: u.label };
  });
}

export async function updateUnit(scope, input) {
  return tx(async (db) => {
    const row = await lockUnit(db, scope, input.unit_id || input.id);
    checkRev(row, input, 'unit');
    const f = unitFields(input, row);
    await requireBedEdit(db,scope,row,f);
    const before = (k) => (k === 'label' || k === 'status' ? row[k] : num(row[k]));
    const changed = Object.keys(f).filter((k) => String(f[k] ?? '') !== String(before(k) ?? ''));
    try {
      await db.run('UPDATE pm_units SET label=?, beds=?, baths=?, sqft=?, market_rent_cents=?, status=?, revision=revision+1 WHERE id=?', [f.label, f.beds, f.baths, f.sqft, f.market_rent_cents, f.status, row.id]);
    } catch (e) {
      if (e.errno === 1062) fail(409, `Unit ${f.label} is already on this property`);
      throw e;
    }
    if (changed.length) await writeLog(db, scope, null, LOG, `Unit ${f.label} of "${row.property_name}" changed: ${changed.join(', ')}`);
    await activity(db, scope, 'pm.unit.updated', row.id, f.label);
    return { id: Number(row.id), revision: Number(row.revision) + 1, changed };
  });
}

export async function listUnits(scope, input = {}) {
  const vis = await propertyFilterSql(scope, 'u.property_id');
  const args = [scope.workspaceId, scope.projectId];
  let where = 'u.workspace_id=? AND u.project_id=? AND p.archived_at IS NULL';
  if (!blank(input.property_id)) { where += ' AND u.property_id=?'; args.push(idOf(input.property_id, 'Property')); }
  if (!blank(input.status)) { where += ' AND u.status=?'; args.push(pickOf(input.status, UNIT_STATUSES, 'Unit status', '')); }
  const rows = await q(`SELECT u.*, p.name AS property_name, (SELECT COUNT(*) FROM field_jobs j WHERE j.unit_id=u.id AND j.archived_at IS NULL AND j.deleted_at IS NULL) AS jobs
    FROM pm_units u JOIN pm_properties p ON p.id=u.property_id WHERE ${where}${vis.sql} ORDER BY p.name, u.label, u.id LIMIT 2000`, [...args, ...vis.args]);
  return rows.map(shapeUnit);
}

export async function readUnit(scope, id) {
  const uid = idOf(id, 'Unit');
  const u = await one('SELECT u.*, p.name AS property_name, p.archived_at AS property_archived_at FROM pm_units u JOIN pm_properties p ON p.id=u.property_id WHERE u.id=? AND u.workspace_id=? AND u.project_id=?', [uid, scope.workspaceId, scope.projectId]);
  if (!u) fail(404, 'Unit not found');
  await requirePropertyAccess(scope, u.property_id, 'Unit not found');
  const people = await q(`SELECT r.id, r.contact_id, r.role, c.name FROM pm_contact_roles r JOIN crm_contacts c ON c.id=r.contact_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.unit_id=? ORDER BY c.name, r.role, r.id`, [scope.workspaceId, scope.projectId, uid]);
  const only = await jobFilterSql(scope, 'j.id');
  const jobs = await q(`SELECT j.id, j.job_code, j.type, j.status FROM field_jobs j
    WHERE j.workspace_id=? AND j.project_id=? AND j.unit_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL${only.sql} ORDER BY j.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, uid, ...only.args]);
  return {
    unit: { ...shapeUnit(u), property_archived: !!u.property_archived_at },
    people: people.map((x) => ({ id: Number(x.id), contact_id: Number(x.contact_id), role: x.role, name: x.name })),
    jobs: jobs.map((j) => ({ id: Number(j.id), job_code: j.job_code, type: j.type, status: j.status })),
  };
}

// ---------- owners ----------
export async function addOwner(scope, input) {
  const pct = pctBpOf(input.pct);
  const from = dateOf(input.from_on, 'Owner since') || businessDay().date;
  return tx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id);
    let contactId = 0; let companyId = 0; let name;
    const added=await newRentalContact(db,scope,input);
    if(added) { contactId=added.id; name=added.name; }
    else if (!blank(input.contact_id)) { const c = await contactOf(db, scope, input.contact_id); contactId = Number(c.id); name = c.name; }
    else if (!blank(input.company_id)) {
      const co = await db.get('SELECT id, name FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.company_id, 'Company'), scope.workspaceId, scope.projectId]);
      if (!co) fail(404, 'Company not found');
      companyId = Number(co.id); name = co.name;
    } else fail(400, 'Pick the owner: a contact or a company');
    if (await db.get('SELECT id FROM pm_ownerships WHERE property_id=? AND contact_id=? AND company_id=? AND to_on IS NULL', [p.id, contactId, companyId])) fail(409, `${name} already holds a share of this property. End it first to record a new one.`);
    const { held } = await db.get('SELECT COALESCE(SUM(pct_bp), 0) AS held FROM pm_ownerships WHERE property_id=? AND to_on IS NULL', [p.id]);
    if (Number(held) + pct > 10000) fail(400, `The owners would hold ${pctText(Number(held) + pct)}; a property's live shares add up to at most 100%`);
    let r;
    try {
      r = await db.run('INSERT INTO pm_ownerships (workspace_id, project_id, property_id, contact_id, company_id, pct_bp, from_on) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, contactId, companyId, pct, from]);
    } catch (e) {
      if (e.errno === 1062) fail(409, `${name} already has a share starting ${from}`);
      throw e;
    }
    if (contactId) await db.run("INSERT IGNORE INTO pm_contact_roles (workspace_id, project_id, contact_id, role, property_id, unit_id, created_by) VALUES (?,?,?,'owner',?,0,?)", [scope.workspaceId, scope.projectId, contactId, p.id, scope.userId ?? null]);
    if (contactId) await (await import('./approvals.js')).ownerAdded(db, scope, p); // a price left waiting on nobody is asked of the new owner
    await writeLog(db, scope, null, LOG, `${name} owns ${pctText(pct)} of "${p.name}" from ${from}`);
    await activity(db, scope, 'pm.owner.added', r.insertId, `${p.name}: ${name}`);
    return { id: Number(r.insertId), pct_bp: pct };
  });
}

export async function endOwnership(scope, input) {
  const oid = idOf(input.ownership_id, 'Owner share');
  const found = await one('SELECT property_id FROM pm_ownerships WHERE id=? AND workspace_id=? AND project_id=?', [oid, scope.workspaceId, scope.projectId]);
  if (!found) fail(404, 'Owner share not found');
  return tx(async (db) => {
    const p = await lockProperty(db, scope, found.property_id); // property first, the same order as addOwner
    const o = await db.get('SELECT * FROM pm_ownerships WHERE id=? FOR UPDATE', [oid]);
    if (o.to_on) fail(409, 'This share has already ended');
    const to = dateOf(input.to_on, 'Ended on') || businessDay().date;
    if (to < fmtDate(o.from_on)) fail(400, 'A share cannot end before it started');
    await db.run('UPDATE pm_ownerships SET to_on=?, revision=revision+1 WHERE id=?', [to, o.id]);
    if (Number(o.contact_id) && !(await db.get('SELECT id FROM pm_ownerships WHERE property_id=? AND contact_id=? AND to_on IS NULL', [p.id, o.contact_id]))) {
      await db.run("DELETE FROM pm_contact_roles WHERE workspace_id=? AND project_id=? AND contact_id=? AND role='owner' AND property_id=? AND unit_id=0", [scope.workspaceId, scope.projectId, o.contact_id, p.id]);
      // The former owner's pending price approvals expire with the share (RF3 review). Imported here: approvals.js
      // reaches this module through requests.js.
      await (await import('./approvals.js')).ownerShareEnded(db, scope, p, o.contact_id);
    }
    await writeLog(db, scope, null, LOG, `A ${pctText(o.pct_bp)} share of "${p.name}" ended on ${to}`);
    await activity(db, scope, 'pm.owner.ended', o.id, p.name);
    return { id: Number(o.id), to_on: to };
  });
}

// ---------- people by role ----------
export async function addContactRole(scope, input) {
  const role = pickOf(input.role, CONTACT_ROLES, 'Role', '');
  if (!role) fail(400, 'Pick a role');
  if (role === 'owner') fail(400, 'Add an owner with a share under Owners, so the percentage is recorded');
  return tx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id);
    const c = await contactOf(db, scope, input.contact_id);
    const unit = await unitOn(db, p, input.unit_id);
    const r = await db.run('INSERT IGNORE INTO pm_contact_roles (workspace_id, project_id, contact_id, role, property_id, unit_id, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, role, p.id, unit ? unit.id : 0, scope.userId ?? null]);
    if (!r.affectedRows) fail(409, `${c.name} is already ${role} here`);
    await writeLog(db, scope, null, LOG, `${c.name} added as ${role} of "${p.name}"${unit ? `, unit ${unit.label}` : ''}`);
    await activity(db, scope, 'pm.person.added', r.insertId, `${p.name}: ${c.name} (${role})`);
    return { id: Number(r.insertId), role };
  });
}

export async function removeContactRole(scope, input) {
  const id = idOf(input.person_id, 'Person');
  const found = await one('SELECT property_id FROM pm_contact_roles WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!found) fail(404, 'Person not found');
  return tx(async (db) => {
    const p = await lockProperty(db, scope, found.property_id);
    const r = await db.get('SELECT r.*, c.name FROM pm_contact_roles r JOIN crm_contacts c ON c.id=r.contact_id WHERE r.id=? FOR UPDATE', [id]);
    if (!r) fail(404, 'Person not found');
    if (r.role === 'owner') fail(409, 'End the owner share instead; the owner role follows the share');
    await db.run('DELETE FROM pm_contact_roles WHERE id=?', [r.id]);
    await writeLog(db, scope, null, LOG, `${r.name} is no longer ${r.role} of "${p.name}"`);
    await activity(db, scope, 'pm.person.removed', r.id, `${p.name}: ${r.name} (${r.role})`);
    return { id: Number(r.id) };
  });
}

// ---------- job links ----------
async function lockLinkJob(db, scope, jobId) {
  const job = await db.get('SELECT id, job_code, property_id, unit_id, deleted_at, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  if (job.deleted_at) fail(409, 'This job is in the trash. Restore it first.');
  if (job.archived_at) fail(409, 'This job is archived.');
  return job;
}
export async function linkJob(scope, input) {
  return tx(async (db) => {
    const p = await lockProperty(db, scope, input.property_id);
    const unit = await unitOn(db, p, input.unit_id);
    const job = await lockLinkJob(db, scope, input.job_id);
    if (job.property_id && Number(job.property_id) !== Number(p.id)) await requirePropertyAccess(scope, job.property_id); // moving a job off a property needs that property too
    await db.run('UPDATE field_jobs SET property_id=?, unit_id=? WHERE id=?', [p.id, unit ? unit.id : null, job.id]);
    await writeLog(db, scope, job.id, LOG, `Job ${job.job_code} is on property "${p.name}"${unit ? `, unit ${unit.label}` : ''}`);
    await activity(db, scope, 'pm.job.linked', job.id, `${job.job_code} -> ${p.name}`);
    return { id: Number(job.id), property_id: Number(p.id), unit_id: unit ? Number(unit.id) : null };
  });
}
export async function unlinkJob(scope, input) {
  const jid = idOf(input.job_id, 'Job');
  const found = await one('SELECT property_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jid, scope.workspaceId, scope.projectId]);
  if (!found) fail(404, 'Job not found');
  if (!found.property_id) fail(409, 'This job is not on a property');
  return tx(async (db) => {
    const p = await lockProperty(db, scope, found.property_id, { live: false }); // property first, the same order as linkJob
    const job = await lockLinkJob(db, scope, jid);
    if (Number(job.property_id) !== Number(p.id)) fail(409, 'This job moved to another property. Reload the page.');
    await db.run('UPDATE field_jobs SET property_id=NULL, unit_id=NULL WHERE id=?', [job.id]);
    await writeLog(db, scope, job.id, LOG, `Job ${job.job_code} is no longer on property "${p.name}"`);
    await activity(db, scope, 'pm.job.unlinked', job.id, `${job.job_code} x ${p.name}`);
    return { id: Number(job.id) };
  });
}
// A new Field job on a property (and unit): the customer is the picked contact, else the largest live contact owner;
// with neither the call is refused (no contact is ever invented). The job takes the property pin, so it is not geocoded.
export async function createPropertyJob(scope, input) {
  return retryTx((db) => createPropertyJobIn(db, scope, input));
}
export async function createPropertyJobIn(db, scope, input, { allowOpportunity = false } = {}) {
  const p = await lockProperty(db, scope, input.property_id);
  const unit = await unitOn(db, p, input.unit_id);
  const contractDate = dateOf(input.date_contract, 'Contract date');
  const anchorOn = dateOf(input.anchor_on, 'Anchor date');
  if (!allowOpportunity && !blank(input.opportunity_id)) fail(400, 'CRM opportunities can only be attached when a transaction is started');
  let contactId = blank(input.contact_id) ? null : Number((await contactOf(db, scope, input.contact_id)).id);
  if (!contactId) {
    const o = await db.get('SELECT contact_id FROM pm_ownerships WHERE property_id=? AND contact_id<>0 AND to_on IS NULL ORDER BY pct_bp DESC, id LIMIT 1', [p.id]);
    contactId = o ? Number(o.contact_id) : null;
  }
  if (!contactId) fail(400, 'Add an owner to this property first, or pick the contact the job is for');
  const address = [p.address_line1, unit && unit.label !== SINGLE_UNIT ? `Unit ${unit.label}` : '', p.city, p.state].filter(Boolean).join(', ');
  const job = await createJob(db, scope, {
    contact_id: contactId, opportunity_id: allowOpportunity ? (input.opportunity_id || undefined) : undefined, type: input.type ?? '', description: input.description ?? '', address,
    date_contract: contractDate || undefined,
    ...(p.lat != null && p.lng != null ? { lat: Number(p.lat), lng: Number(p.lng) } : {}),
  });
  await db.run('UPDATE field_jobs SET property_id=?, unit_id=?, anchor_on=? WHERE id=? AND workspace_id=? AND project_id=?', [p.id, unit ? unit.id : null, anchorOn, job.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, job.id, LOG, `Job ${job.job_code} started on property "${p.name}"${unit ? `, unit ${unit.label}` : ''}`);
  return { id: Number(job.id), job_code: job.job_code, status: job.status, type: job.type, property_id: Number(p.id), unit_id: unit ? Number(unit.id) : null, date_contract: contractDate, anchor_on: anchorOn };
}

// ---------- listed properties (properties.assigned_only) ----------
export async function setRoleProperties(scope, input) {
  const roleId = idOf(input.role_id, 'Role');
  const ids = [...new Set([].concat(input.property_ids ?? []).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean).map((v) => idOf(v, 'Property')))];
  return tx(async (db) => {
    const role = await db.get('SELECT id, name FROM field_roles WHERE id=? AND workspace_id=? FOR UPDATE', [roleId, scope.workspaceId]);
    if (!role) fail(404, 'Role not found');
    const rows = ids.length ? await db.all('SELECT id, name FROM pm_properties WHERE workspace_id=? AND project_id=? AND id IN (?)', [scope.workspaceId, scope.projectId, ids]) : [];
    if (rows.length !== ids.length) fail(404, 'Property not found');
    await db.run('DELETE FROM pm_role_properties WHERE workspace_id=? AND project_id=? AND role_id=?', [scope.workspaceId, scope.projectId, role.id]);
    for (const p of rows) await db.run('INSERT INTO pm_role_properties (workspace_id, project_id, role_id, property_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, role.id, p.id]);
    await writeLog(db, scope, null, 'role', rows.length ? `Role "${role.name}" limited to ${rows.map((p) => `"${p.name}"`).join(', ')}` : `Role "${role.name}" has no listed property`);
    await activity(db, scope, 'pm.role.properties', role.id, `${role.name}: ${rows.length}`);
    return { role_id: Number(role.id), property_ids: rows.map((p) => Number(p.id)) };
  });
}
export async function restrictedRoles(scope) {
  const roles = (await q('SELECT id, name, permissions FROM field_roles WHERE workspace_id=? ORDER BY name, id LIMIT 200', [scope.workspaceId])).filter((r) => hasPropertyRestriction(r.permissions));
  const links = roles.length ? await q('SELECT role_id, property_id FROM pm_role_properties WHERE workspace_id=? AND project_id=? AND role_id IN (?)', [scope.workspaceId, scope.projectId, roles.map((r) => r.id)]) : [];
  return roles.map((r) => ({ id: Number(r.id), name: r.name, property_ids: links.filter((l) => Number(l.role_id) === Number(r.id)).map((l) => Number(l.property_id)) }));
}
