// src/crm/companies-w13.js — W1.3 companies: owner and tags, filters (S-056), sort / columns / search across custom fields (D-A1-033),
// smart lists with share levels (D-A1-034), CSV export of the filtered or ticked rows (F-060) and CSV import with preview (S-055).
// Every query carries workspace and project; an id from another project is simply not found. Assigned-only logins use the same
// "jobs.view" gate as the page (the route / tool checks it); nothing here reads another project's rows.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { domainKey } from './depth.js';
import { parseCsv, formulaSafe } from '../util/csv.js';

const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const bool = v => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const TAG_MAX = 20;
export const LIST_MAX = 100;
export const SHARES = ['private', 'view', 'edit'];
export const MAX_ROWS = 2000;
const isAdmin = (scope) => ['owner', 'admin'].includes(scope.role);

// ---------- columns and sorting ----------
export const COMPANY_COLUMNS = [['website', 'Website'], ['phone', 'Phone'], ['address', 'Address'], ['contacts', 'Contacts'], ['owner', 'Owner'], ['tags', 'Tags'], ['added', 'Added']];
export const DEFAULT_COLUMNS = ['website', 'phone', 'contacts', 'added'];
const SORTS = { name: 'co.name', website: 'co.domain', phone: 'co.phone', address: 'co.address', contacts: 'contacts', owner: 'ou.name', added: 'co.created_at' };
const cfKey = (k) => /^cf:[a-z][a-z0-9_]{0,39}$/.test(String(k));

export async function fieldChoices(scope) {
  return (await q("SELECT field_key, label FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='company' AND archived_at IS NULL ORDER BY label", [scope.workspaceId, scope.projectId])).map(f => ({ key: `cf:${f.field_key}`, label: f.label }));
}
export async function companyColumns(scope) {
  const r = await one("SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k='co_cols'", [scope.workspaceId, scope.projectId, scope.userId ?? 0]);
  let list = null; try { list = r ? JSON.parse(r.v) : null; } catch { list = null; }
  const ok = new Set([...COMPANY_COLUMNS.map(c => c[0]), ...(await fieldChoices(scope)).map(f => f.key)]);
  return Array.isArray(list) && list.length ? list.filter(c => ok.has(c)) : DEFAULT_COLUMNS;
}
export async function saveCompanyColumns(scope, input) {
  const want = arr(input.columns ?? input['columns[]']).map(String);
  const ok = new Set([...COMPANY_COLUMNS.map(c => c[0]), ...(await fieldChoices(scope)).map(f => f.key)]);
  if (want.some(c => !ok.has(c))) fail(400, 'Unknown column');
  return tx(async db => {
    if (bool(input.reset) || !want.length) await db.run("DELETE FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k='co_cols'", [scope.workspaceId, scope.projectId, scope.userId ?? 0]);
    else await db.run("INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,?,'co_cols',?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [scope.workspaceId, scope.projectId, scope.userId ?? 0, JSON.stringify([...new Set(want)])]);
    return { columns: want };
  });
}

// ---------- filters ----------
export const FILTER_KEYS = ['search', 'archived', 'owner', 'tags_all', 'tags_none', 'created_from', 'created_to', 'field_key', 'field_op', 'field_value'];
export function normalizeFilters(input = {}) {
  const f = typeof input === 'string' ? JSON.parse(input || '{}') : input;
  const out = {};
  if (f.search) out.search = String(f.search).trim().slice(0, 160);
  if (bool(f.archived)) out.archived = true;
  if (f.owner) { const o = String(f.owner); if (o !== 'none' && !/^\d{1,12}$/.test(o)) fail(400, 'Choose an owner'); out.owner = o; }
  const all = arr(f.tags_all ?? f.tag).map(t => String(t).trim().toLowerCase()).filter(Boolean);
  if (all.length) out.tags_all = [...new Set(all)].slice(0, 10);
  const none = arr(f.tags_none).map(t => String(t).trim().toLowerCase()).filter(Boolean);
  if (none.length) out.tags_none = [...new Set(none)].slice(0, 10);
  for (const k of ['created_from', 'created_to']) if (f[k]) { if (!DAY.test(String(f[k])) || Number.isNaN(Date.parse(`${f[k]}T00:00:00Z`))) fail(400, 'Dates use YYYY-MM-DD'); out[k] = String(f[k]); }
  if (out.created_from && out.created_to && out.created_from > out.created_to) fail(400, 'The start date is after the end date');
  if (f.field_key) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(String(f.field_key))) fail(400, 'Unknown field');
    out.field_key = String(f.field_key);
    out.field_op = ['eq', 'contains', 'empty', 'not_empty'].includes(f.field_op) ? f.field_op : 'eq';
    out.field_value = String(f.field_value ?? '').slice(0, 500);
  }
  return out;
}
const esc = (s) => String(s).replace(/[\\%_]/g, '\\$&');
function filterSql(scope, f, ids) {
  let where = ` co.workspace_id=? AND co.project_id=? AND co.archived_at IS ${f.archived ? 'NOT ' : ''}NULL`; const args = [scope.workspaceId, scope.projectId];
  if (ids && ids.length) { where += ` AND co.id IN (${ids.map(() => '?').join(',')})`; args.push(...ids); }
  if (f.search) {
    const like = `%${esc(f.search)}%`;
    where += ` AND (co.name LIKE ? OR co.domain LIKE ? OR co.phone LIKE ? OR co.address LIKE ? OR EXISTS (SELECT 1 FROM crm_custom_field_values sv JOIN crm_custom_fields sf ON sf.id=sv.field_id AND sf.workspace_id=sv.workspace_id WHERE sv.record_id=co.id AND sv.workspace_id=co.workspace_id AND sv.project_id=co.project_id AND sf.object_type='company' AND sv.value_text LIKE ?))`;
    args.push(like, like, like, like, like);
  }
  if (f.owner === 'none') where += ' AND co.owner_id IS NULL'; else if (f.owner) { where += ' AND co.owner_id=?'; args.push(Number(f.owner)); }
  for (const t of f.tags_all || []) { where += ' AND EXISTS (SELECT 1 FROM crm_company_tags tg WHERE tg.company_id=co.id AND tg.workspace_id=co.workspace_id AND tg.tag=?)'; args.push(t); }
  for (const t of f.tags_none || []) { where += ' AND NOT EXISTS (SELECT 1 FROM crm_company_tags tg WHERE tg.company_id=co.id AND tg.workspace_id=co.workspace_id AND tg.tag=?)'; args.push(t); }
  if (f.created_from) { where += ' AND co.created_at >= ?'; args.push(new Date(`${f.created_from}T00:00:00Z`)); }
  if (f.created_to) { where += ' AND co.created_at < ?'; args.push(new Date(Date.parse(`${f.created_to}T00:00:00Z`) + 86400000)); }
  if (f.field_key) {
    const base = "SELECT 1 FROM crm_custom_field_values v JOIN crm_custom_fields cf ON cf.id=v.field_id AND cf.workspace_id=v.workspace_id WHERE v.record_id=co.id AND v.workspace_id=co.workspace_id AND v.project_id=co.project_id AND cf.object_type='company' AND cf.field_key=?";
    if (f.field_op === 'empty') { where += ` AND NOT EXISTS (${base} AND v.value_text<>'')`; args.push(f.field_key); }
    else if (f.field_op === 'not_empty') { where += ` AND EXISTS (${base} AND v.value_text<>'')`; args.push(f.field_key); }
    else if (f.field_op === 'contains') { where += ` AND EXISTS (${base} AND v.value_text LIKE ?)`; args.push(f.field_key, `%${esc(f.field_value)}%`); }
    else { where += ` AND EXISTS (${base} AND v.value_text=?)`; args.push(f.field_key, f.field_value); }
  }
  return { where, args };
}

// input: filters (or the filter keys at top level), sort ("name", "contacts", "cf:<key>"…), dir (asc|desc), ids (a fixed set), limit.
export async function queryCompanies(scope, input = {}) {
  const f = normalizeFilters(input.filters ?? input);
  const ids = arr(input.ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0).slice(0, 1000);
  const { where, args } = filterSql(scope, f, ids);
  const dir = String(input.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sortKey = String(input.sort || 'name');
  let order; const orderArgs = [];
  if (cfKey(sortKey)) { order = `(SELECT sv.value_text FROM crm_custom_field_values sv JOIN crm_custom_fields sf ON sf.id=sv.field_id AND sf.workspace_id=sv.workspace_id WHERE sv.record_id=co.id AND sv.workspace_id=co.workspace_id AND sf.object_type='company' AND sf.field_key=? LIMIT 1) ${dir}, co.name ASC`; orderArgs.push(sortKey.slice(3)); }
  else order = `${Object.hasOwn(SORTS, sortKey) ? SORTS[sortKey] : SORTS.name} ${dir}, co.name ASC`;
  const limit = Math.min(Math.max(Number(input.limit) || 200, 1), 5000);
  const rows = await q(`SELECT co.*, ou.name AS owner_name, (SELECT COUNT(*) FROM crm_contacts c WHERE c.workspace_id=co.workspace_id AND c.company_id=co.id AND c.archived_at IS NULL) AS contacts
    FROM crm_companies co LEFT JOIN users ou ON ou.id=co.owner_id AND ou.workspace_id=co.workspace_id WHERE${where} ORDER BY ${order} LIMIT ${limit}`, [...args, ...orderArgs]);
  const idsOut = rows.map(r => Number(r.id));
  const tags = new Map(); const values = new Map();
  if (idsOut.length) {
    const ph = idsOut.map(() => '?').join(',');
    for (const t of await q(`SELECT company_id, tag FROM crm_company_tags WHERE workspace_id=? AND project_id=? AND company_id IN (${ph}) ORDER BY tag`, [scope.workspaceId, scope.projectId, ...idsOut])) (tags.get(Number(t.company_id)) || tags.set(Number(t.company_id), []).get(Number(t.company_id))).push(t.tag);
    for (const v of await q(`SELECT v.record_id, f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id WHERE v.workspace_id=? AND v.project_id=? AND f.object_type='company' AND v.record_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...idsOut])) (values.get(Number(v.record_id)) || values.set(Number(v.record_id), {}).get(Number(v.record_id)))[v.field_key] = v.value_text;
  }
  return { filters: f, sort: cfKey(sortKey) || Object.hasOwn(SORTS, sortKey) ? sortKey : 'name', dir: dir.toLowerCase(), items: rows.map(r => ({ ...r, id: Number(r.id), contacts: Number(r.contacts), tags: tags.get(Number(r.id)) || [], fields: values.get(Number(r.id)) || {} })) };
}

// ---------- owner and tags ----------
export async function allTags(scope) {
  return (await q('SELECT tag, COUNT(*) AS n FROM crm_company_tags WHERE workspace_id=? AND project_id=? GROUP BY tag ORDER BY tag', [scope.workspaceId, scope.projectId])).map(r => ({ tag: r.tag, companies: Number(r.n) }));
}
const cleanTags = (v) => [...new Set(arr(v).map(t => String(t).trim().toLowerCase()).filter(Boolean))].map(t => { if (t.length > 50) fail(400, 'A tag is up to 50 characters'); return t; });
// input: company_id, owner_id ('' or 'none' = nobody), tags (list or comma text; replaces the company's tags)
export async function saveCompanyMeta(scope, input) {
  return tx(async db => {
    const co = await db.get('SELECT id, name, owner_id FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.company_id, 'Company'), scope.workspaceId, scope.projectId]);
    if (!co) fail(404, 'Company not found');
    if (input.owner_id !== undefined) {
      let owner = null;
      if (String(input.owner_id) !== '' && String(input.owner_id) !== 'none') {
        owner = idOf(input.owner_id, 'Owner');
        if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [owner, scope.workspaceId])) fail(400, 'The owner must be a member of this workspace');
      }
      await db.run('UPDATE crm_companies SET owner_id=? WHERE id=? AND workspace_id=?', [owner, co.id, scope.workspaceId]);
    }
    if (input.tags !== undefined) {
      const tags = cleanTags(input.tags);
      if (tags.length > TAG_MAX) fail(400, `A company takes up to ${TAG_MAX} tags`);
      await db.run('DELETE FROM crm_company_tags WHERE company_id=? AND workspace_id=?', [co.id, scope.workspaceId]);
      for (const t of tags) await db.run('INSERT INTO crm_company_tags (company_id, workspace_id, project_id, tag) VALUES (?,?,?,?)', [co.id, scope.workspaceId, scope.projectId, t]);
    }
    await activity(db, scope, 'company.meta', co.id, co.name);
    return { id: co.id };
  });
}

// ---------- CSV export (all, filtered, or the ticked ids) ----------
const cell = v => { const s = formulaSafe(String(v ?? '')); return `"${s.replaceAll('"', '""')}"`; };
const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
export async function exportCompaniesCsv(scope, input = {}) {
  const out = await queryCompanies(scope, { ...input, limit: 5000 });
  const cols = arr(input.columns).length ? arr(input.columns).map(String) : null;
  const head = ['name', 'domain', 'phone', 'address', 'contacts', 'owner', 'tags', 'added'];
  const extra = (await fieldChoices(scope)).filter(f => !cols || cols.includes(f.key));
  const header = [...head, ...extra.map(f => f.key.slice(3))];
  const body = out.items.map(r => [r.name, r.domain, r.phone, r.address, r.contacts, r.owner_name || '', r.tags.join(';'), day(r.created_at), ...extra.map(f => r.fields[f.key.slice(3)] ?? '')].map(cell).join(','));
  return { filename: 'companies.csv', csv: [header.map(cell).join(','), ...body].join('\r\n'), count: out.items.length };
}

// ---------- smart lists (saved views with a share level) ----------
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const listOf = (r, scope) => ({ id: Number(r.id), name: r.name, filters: parse(r.filters), sort: r.sort_key, dir: r.sort_dir, columns: r.columns ? parse(r.columns) : null, share: r.share, created_by: r.created_by == null ? null : Number(r.created_by), mine: r.created_by != null && Number(r.created_by) === Number(scope.userId), can_edit: isAdmin(scope) || (r.created_by != null && Number(r.created_by) === Number(scope.userId)) || r.share === 'edit' });
export async function listCompanyLists(scope) {
  const rows = await q('SELECT * FROM crm_company_lists WHERE workspace_id=? AND project_id=? AND (share<>? OR created_by=? OR ?) ORDER BY name', [scope.workspaceId, scope.projectId, 'private', scope.userId ?? 0, isAdmin(scope) ? 1 : 0]);
  return rows.map(r => listOf(r, scope));
}
export async function readCompanyList(scope, id) {
  const r = await one('SELECT * FROM crm_company_lists WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Company list'), scope.workspaceId, scope.projectId]);
  if (!r || (r.share === 'private' && !isAdmin(scope) && Number(r.created_by) !== Number(scope.userId))) fail(404, 'Company list not found');
  return listOf(r, scope);
}
// input: list_id (to update), name, filters / filter keys, sort, dir, columns, share.
export async function saveCompanyList(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const filters = normalizeFilters(input.filters ?? input);
  const sort = cfKey(input.sort) || Object.hasOwn(SORTS, input.sort) ? input.sort : 'name';
  const dir = String(input.dir).toLowerCase() === 'desc' ? 'desc' : 'asc';
  const share = SHARES.includes(input.share) ? input.share : 'private';
  const ok = new Set([...COMPANY_COLUMNS.map(c => c[0]), ...(await fieldChoices(scope)).map(f => f.key)]);
  const cols = arr(input.columns ?? input['columns[]']).map(String);
  if (cols.some(c => !ok.has(c))) fail(400, 'Unknown column');
  return tx(async db => {
    if (input.list_id) {
      const cur = await db.get('SELECT * FROM crm_company_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'Company list'), scope.workspaceId, scope.projectId]);
      if (!cur || (cur.share === 'private' && !isAdmin(scope) && Number(cur.created_by) !== Number(scope.userId))) fail(404, 'Company list not found');
      const mine = isAdmin(scope) || Number(cur.created_by) === Number(scope.userId);
      if (!mine && cur.share !== 'edit') fail(403, 'You can use this list but not change it.');
      // Only its maker (or an owner or admin) changes who it is shared with.
      await db.run('UPDATE crm_company_lists SET name=?, filters=?, sort_key=?, sort_dir=?, columns=?, share=? WHERE id=? AND workspace_id=?', [name, JSON.stringify(filters), sort, dir, cols.length ? JSON.stringify(cols) : null, mine ? share : cur.share, cur.id, scope.workspaceId]);
      await activity(db, scope, 'company_list.updated', cur.id, name);
      return { id: Number(cur.id) };
    }
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_company_lists WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= LIST_MAX) fail(409, `Use up to ${LIST_MAX} company lists per project`);
    if (await db.get('SELECT id FROM crm_company_lists WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, 'A company list with that name exists');
    const r = await db.run('INSERT INTO crm_company_lists (workspace_id, project_id, name, filters, sort_key, sort_dir, columns, share, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(filters), sort, dir, cols.length ? JSON.stringify(cols) : null, share, scope.userId ?? null]);
    await activity(db, scope, 'company_list.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}
export async function deleteCompanyList(scope, input) {
  return tx(async db => {
    const cur = await db.get('SELECT * FROM crm_company_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'Company list'), scope.workspaceId, scope.projectId]);
    if (!cur || (cur.share === 'private' && !isAdmin(scope) && Number(cur.created_by) !== Number(scope.userId))) fail(404, 'Company list not found');
    if (!isAdmin(scope) && Number(cur.created_by) !== Number(scope.userId)) fail(403, 'Only its maker, an owner or an admin can delete this list.');
    await db.run('DELETE FROM crm_company_lists WHERE id=? AND workspace_id=?', [cur.id, scope.workspaceId]);
    await activity(db, scope, 'company_list.deleted', cur.id, cur.name);
    return { deleted: true };
  });
}

// ---------- CSV import with a preview (S-055) ----------
export const IMPORT_FIELDS = ['name', 'website', 'phone', 'address', 'owner', 'tags'];
const ALIASES = { name: ['name', 'company', 'company name'], website: ['website', 'domain', 'url', 'web'], phone: ['phone', 'phone number'], address: ['address'], owner: ['owner', 'owner email'], tags: ['tags', 'tag'] };
export const IMPORT_MODES = ['create', 'update', 'create_update'];
export function parseCompanyCsv(csv, mapping = {}) {
  if (typeof csv !== 'string' || !csv.trim()) fail(400, 'Paste CSV text');
  if (Buffer.byteLength(csv, 'utf8') > 512000) fail(400, 'Import must be smaller than 500 KB');
  let rows; try { rows = parseCsv(csv, { maxBytes: 512000, strictQuotes: true }); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2 || rows.length > MAX_ROWS + 1) fail(400, `Provide a header and 1-${MAX_ROWS} company rows`);
  const headers = rows.shift().map(x => x.replace(/^﻿/, '').trim().toLowerCase());
  if (new Set(headers).size !== headers.length) fail(400, 'Column names must be unique');
  const col = {};
  for (const f of IMPORT_FIELDS) {
    const asked = mapping[f] ? String(mapping[f]).trim().toLowerCase() : '';
    const i = asked ? headers.indexOf(asked) : headers.findIndex(h => ALIASES[f].includes(h));
    if (asked && i < 0) fail(400, `There is no column "${asked.slice(0, 40)}" to use for ${f}`);
    if (i >= 0) col[f] = i;
  }
  if (col.name === undefined) fail(400, 'The file needs a company name column (name or company)');
  return { mapped: Object.fromEntries(Object.entries(col).map(([f, i]) => [f, headers[i]])), rows: rows.map((cells, index) => {
    const v = {}; for (const f of IMPORT_FIELDS) v[f] = col[f] === undefined ? undefined : String(cells[col[f]] ?? '').trim();
    let error = cells.length !== headers.length ? 'Column count differs from the header' : !v.name || v.name.length > 160 ? 'Name is required, up to 160 characters' : null;
    if (!error && v.phone && v.phone.length > 40) error = 'Phone is too long';
    if (!error && v.address && v.address.length > 300) error = 'Address is too long';
    if (!error && v.website) v.website = v.website.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
    if (!error && v.website && v.website.length > 190) error = 'Website is too long';
    return { row: index + 2, value: v, error };
  }) };
}
async function plan(db, scope, rows, mode, updateEmpty) {
  const users = new Map((await db.all('SELECT id, email FROM users WHERE workspace_id=?', [scope.workspaceId])).map(u => [String(u.email).toLowerCase(), Number(u.id)]));
  const existing = await db.all('SELECT id, name, domain, phone, address, owner_id FROM crm_companies WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId]);
  const byName = new Map(existing.map(c => [c.name.toLowerCase(), c])); const byDomain = new Map(existing.filter(c => domainKey(c.domain)).map(c => [domainKey(c.domain), c]));
  const seenName = new Set(); const seenDomain = new Set(); const out = [];
  for (const r of rows) {
    if (r.error) { out.push({ ...r, disposition: 'rejected', reason: r.error }); continue; }
    const v = r.value; const nameKey = v.name.toLowerCase(); const dk = domainKey(v.website);
    if (seenName.has(nameKey) || (dk && seenDomain.has(dk))) { out.push({ ...r, disposition: 'duplicate', reason: 'Appears twice in the file' }); continue; }
    seenName.add(nameKey); if (dk) seenDomain.add(dk);
    let owner; if (v.owner) { owner = users.get(v.owner.toLowerCase()); if (!owner) { out.push({ ...r, disposition: 'rejected', reason: 'The owner email is not a member of this workspace' }); continue; } }
    const hit = (dk && byDomain.get(dk)) || byName.get(nameKey);
    if (!hit) { out.push({ ...r, disposition: mode === 'update' ? 'skipped' : 'create', reason: mode === 'update' ? 'No company to update' : '', owner_id: owner }); continue; }
    if (mode === 'create') { out.push({ ...r, disposition: 'duplicate', reason: `Already there: ${hit.name}`, match_id: Number(hit.id) }); continue; }
    const set = {}; // update: a blank cell changes nothing unless "update empty values" is on
    for (const [f, col] of [['website', 'domain'], ['phone', 'phone'], ['address', 'address']]) if (v[f] !== undefined && (v[f] !== '' || updateEmpty) && v[f] !== hit[col]) set[col] = v[f];
    if (v.name !== hit.name) set.name = v.name;
    if (v.owner !== undefined && (v.owner !== '' || updateEmpty)) { const o = v.owner === '' ? null : owner; if ((hit.owner_id ?? null) !== o) set.owner_id = o; }
    out.push({ ...r, disposition: Object.keys(set).length || (v.tags !== undefined && (v.tags !== '' || updateEmpty)) ? 'update' : 'unchanged', set, match_id: Number(hit.id), owner_id: owner });
  }
  return out;
}
const countsOf = (rows) => Object.fromEntries(['create', 'update', 'unchanged', 'duplicate', 'skipped', 'rejected'].map(k => [k, rows.filter(x => x.disposition === k).length]));
export async function previewCompanyImport(scope, input) {
  const mode = IMPORT_MODES.includes(input.mode) ? input.mode : 'create';
  const updateEmpty = bool(input.update_empty);
  const parsed = parseCompanyCsv(input.csv, input.mapping && typeof input.mapping === 'object' ? input.mapping : Object.fromEntries(IMPORT_FIELDS.filter(f => input[`map_${f}`]).map(f => [f, input[`map_${f}`]])));
  const rows = await plan({ all: q, get: one }, scope, parsed.rows, mode, updateEmpty);
  const r = await q("INSERT INTO crm_import_batches (workspace_id, project_id, created_by, rows_json, kind, row_count) VALUES (?,?,?,?,'companies',?)", [scope.workspaceId, scope.projectId, scope.userId ?? 0, JSON.stringify({ company: true, mode, update_empty: updateEmpty, rows: parsed.rows }), parsed.rows.length]);
  return { id: Number(r.insertId), mode, mapped: parsed.mapped, counts: countsOf(rows), rows: rows.slice(0, 100).map(x => ({ row: x.row, name: x.value.name, disposition: x.disposition, reason: x.reason || '' })) };
}
export async function applyCompanyImport(scope, input) {
  if (!bool(input.confirm)) fail(400, 'Confirm the import');
  return tx(async db => {
    const batch = await db.get('SELECT * FROM crm_import_batches WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.batch_id, 'Import'), scope.workspaceId, scope.projectId]);
    let saved; try { saved = batch && JSON.parse(batch.rows_json); } catch { saved = null; }
    if (!batch || !saved || saved.company !== true) fail(404, 'Import not found');
    if (batch.status === 'applied') return JSON.parse(batch.result_json);
    if (batch.status !== 'preview') fail(409, 'Import is no longer available');
    const rows = await plan(db, scope, saved.rows, saved.mode, saved.update_empty);
    const result = { created: 0, updated: 0, unchanged: 0, duplicate: 0, skipped: 0, rejected: 0 };
    for (const r of rows) {
      const v = r.value;
      if (r.disposition === 'create') {
        const ins = await db.run('INSERT INTO crm_companies (workspace_id, project_id, name, domain, phone, address, owner_id) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.name, v.website || '', v.phone || '', v.address || '', r.owner_id ?? null]);
        await setTagsIn(db, scope, ins.insertId, v.tags, true);
        result.created++;
      } else if (r.disposition === 'update') {
        const keys = Object.keys(r.set || {});
        if (keys.length) await db.run(`UPDATE crm_companies SET ${keys.map(k => `${k}=?`).join(', ')}, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`, [...keys.map(k => r.set[k]), r.match_id, scope.workspaceId, scope.projectId]);
        if (v.tags !== undefined && (v.tags !== '' || saved.update_empty)) await setTagsIn(db, scope, r.match_id, v.tags, true);
        result.updated++;
      } else result[r.disposition === 'unchanged' ? 'unchanged' : r.disposition === 'duplicate' ? 'duplicate' : r.disposition === 'skipped' ? 'skipped' : 'rejected']++;
    }
    await db.run("UPDATE crm_import_batches SET status='applied', result_json=? WHERE id=? AND workspace_id=? AND project_id=?", [JSON.stringify(result), batch.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'companies.imported', batch.id, `${result.created} created; ${result.updated} updated; ${result.duplicate} duplicates; ${result.rejected} rejected`);
    return result;
  });
}
async function setTagsIn(db, scope, companyId, text, replace) {
  if (text === undefined) return;
  const tags = cleanTags(String(text).replace(/;/g, ','));
  if (tags.length > TAG_MAX) fail(400, `A company takes up to ${TAG_MAX} tags`);
  if (replace) await db.run('DELETE FROM crm_company_tags WHERE company_id=? AND workspace_id=?', [companyId, scope.workspaceId]);
  for (const t of tags) await db.run('INSERT INTO crm_company_tags (company_id, workspace_id, project_id, tag) VALUES (?,?,?,?)', [companyId, scope.workspaceId, scope.projectId, t]);
}
