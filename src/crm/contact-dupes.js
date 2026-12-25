// src/crm/contact-dupes.js — GoHighLevel parity W1.1: the duplicate finder with the project's match rules (D-A1-012), "not a duplicate"
// pairs and field-by-field review (D-A1-051), and merging more than two contacts at once (GHL-083), keeping every email and phone
// either contact held (D-A1-050).
//
// Everything here names workspace_id and project_id from the session scope. A contact id from another workspace or project is
// 404, never read and never changed.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import * as cfg from './contact-config.js';

const reader = { all: q, get: one, run: q };
const MAX_MERGE = 10;
const lower = (s) => String(s || '').trim().toLowerCase();

// The keys a contact answers to, by match rule: email (primary and other emails), phone (all numbers, last 10 digits), name + company.
export function keysOf(c, fields) {
  const keys = [];
  if (fields.includes('email')) {
    for (const e of [c.email, ...cfg.emailsText(c.extra_emails)]) if (lower(e)) keys.push(`email:${lower(e)}`);
  }
  if (fields.includes('phone')) {
    for (const p of [c.phone, c.phone_mobile, c.phone_work, c.phone_other, ...cfg.readExtraList(c.extra_phones).map((x) => x.value)]) {
      const d = cfg.digits(p); if (d.length === 10) keys.push(`phone:${d}`);
    }
  }
  if (fields.includes('name_company')) {
    const nm = String(c.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (nm.length >= 3) keys.push(`name:${nm}|${lower(c.company)}`);
  }
  return [...new Set(keys)];
}
const REASON = { email: 'Same email', phone: 'Same phone number', name: 'Same name and company' };
const pairKey = (a, b) => (Number(a) < Number(b) ? `${a}:${b}` : `${b}:${a}`);

export async function rejectedPairs(scope, db = reader) {
  const rows = await db.all('SELECT lo_id, hi_id FROM crm_dup_rejects WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return new Set(rows.map((r) => `${r.lo_id}:${r.hi_id}`));
}
// Groups of contacts that look like the same person under the project's rules. A pair marked "not a duplicate" is cut apart.
export async function findDuplicates(scope, { fields = null } = {}) {
  const conf = await cfg.projectConfig(scope);
  const use = fields || conf.dup_fields;
  const rows = await q(`SELECT id, name, email, phone, phone_mobile, phone_work, phone_other, company, extra_emails, extra_phones, created_at FROM crm_contacts
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 5000`, [scope.workspaceId, scope.projectId]);
  const rejected = await rejectedPairs(scope);
  const byKey = new Map();
  for (const r of rows) for (const k of keysOf(r, use)) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(r); }
  // Union the contacts that share a key, but never across a rejected pair.
  const parent = new Map(rows.map((r) => [r.id, r.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const reasons = new Map();
  for (const [k, list] of byKey) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (rejected.has(pairKey(list[i].id, list[j].id))) continue;
      parent.set(find(list[i].id), find(list[j].id));
      const kind = REASON[k.split(':')[0]];
      for (const id of [list[i].id, list[j].id]) { const set = reasons.get(id) || new Set(); set.add(kind); reasons.set(id, set); }
    }
  }
  const groups = new Map();
  for (const r of rows) { const root = find(r.id); if (!groups.has(root)) groups.set(root, []); groups.get(root).push(r); }
  return [...groups.values()].filter((g) => g.length > 1).map((g) => ({
    reason: [...new Set(g.flatMap((c) => [...(reasons.get(c.id) || [])]))].join(' and ') || 'Possible duplicate',
    contacts: g.map((c) => ({ id: c.id, name: c.name, email: c.email, phone: c.phone, company: c.company, created_at: c.created_at })),
  })).slice(0, 200);
}

// Is there already a contact (not this one) that the rules call the same person? Used to refuse a new contact when the project
// turned "Do not allow duplicates" on. Email is always unique per project in the database, so this adds the phone rule.
export async function findMatch(db, scope, { email, phones = [], exceptId = 0 }, fields) {
  if (fields.includes('email') && email) {
    const hit = await db.get(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id<>? AND deleted_at IS NULL AND merged_into_id IS NULL AND (email=? OR extra_emails LIKE ?) LIMIT 1`, [scope.workspaceId, scope.projectId, exceptId, lower(email), `%"${lower(email).replace(/[\\%_]/g, '\\$&')}"%`]);
    if (hit) return { id: hit.id, field: 'email' };
  }
  if (fields.includes('phone')) {
    const want = [...new Set(phones.map(cfg.digits).filter((d) => d.length === 10))];
    if (want.length) {
      const rows = await db.all(`SELECT id, phone, phone_mobile, phone_work, phone_other, extra_phones FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id<>? AND deleted_at IS NULL AND merged_into_id IS NULL AND archived_at IS NULL`, [scope.workspaceId, scope.projectId, exceptId]);
      for (const r of rows) {
        const mine = [r.phone, r.phone_mobile, r.phone_work, r.phone_other, ...cfg.readExtraList(r.extra_phones).map((x) => x.value)].map(cfg.digits);
        if (want.some((d) => mine.includes(d))) return { id: r.id, field: 'phone' };
      }
    }
  }
  return null;
}
export async function refuseDuplicate(db, scope, probe) {
  const conf = await cfg.projectConfig(scope, db);
  if (!conf.dup_block) return;
  const hit = await findMatch(db, scope, probe, conf.dup_fields);
  if (hit) fail(409, `Another contact already has that ${hit.field === 'email' ? 'email address' : 'phone number'}. Duplicates are turned off for this project.`);
}

// ---------- "not a duplicate" ----------
async function two(db, scope, a, b) {
  const x = idOf(a, 'Contact'); const y = idOf(b, 'Contact');
  if (x === y) fail(400, 'Choose two different contacts');
  const rows = await db.all('SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (?,?)', [scope.workspaceId, scope.projectId, x, y]);
  if (rows.length !== 2) fail(404, 'Contact not found');
  return { lo: Math.min(x, y), hi: Math.max(x, y), rows };
}
export async function rejectPair(scope, input) {
  return tx(async (db) => {
    const p = await two(db, scope, input.contact_id, input.other_id);
    await db.run('INSERT IGNORE INTO crm_dup_rejects (workspace_id, project_id, lo_id, hi_id, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.lo, p.hi, scope.userId ?? null]);
    await activity(db, scope, 'contact.not_duplicate', p.lo, `${p.rows.map((r) => r.name).join(' and ')} marked as not duplicates`);
    return { lo_id: p.lo, hi_id: p.hi, rejected: true };
  });
}
export async function unrejectPair(scope, input) {
  return tx(async (db) => {
    const p = await two(db, scope, input.contact_id, input.other_id);
    const r = await db.run('DELETE FROM crm_dup_rejects WHERE workspace_id=? AND project_id=? AND lo_id=? AND hi_id=?', [scope.workspaceId, scope.projectId, p.lo, p.hi]);
    return { lo_id: p.lo, hi_id: p.hi, rejected: false, removed: Number(r.affectedRows) };
  });
}
export async function listRejected(scope) {
  return q(`SELECT r.id, r.lo_id, r.hi_id, a.name AS lo_name, b.name AS hi_name, r.created_at FROM crm_dup_rejects r
    JOIN crm_contacts a ON a.id=r.lo_id AND a.workspace_id=r.workspace_id JOIN crm_contacts b ON b.id=r.hi_id AND b.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
}

// ---------- field-by-field review ----------
// The fields whose winning value can be picked. Each: how to read it from a row, and whether blank counts as no value.
export const MERGE_FIELDS = ['name', 'email', 'phone', 'phone_mobile', 'phone_work', 'phone_other', 'company', 'source', 'birthday', 'owner_id', 'address_line1', 'address_line2', 'city', 'state', 'postal', 'description'];
const show = (f, v) => (v == null ? '' : f === 'birthday' && v instanceof Date ? v.toISOString().slice(0, 10) : String(v));
async function loadMany(db, scope, ids, lock = false) {
  const list = [...new Set(ids.map((x) => idOf(x, 'Contact')))];
  if (list.length < 2) fail(400, 'Choose at least two contacts');
  if (list.length > MAX_MERGE) fail(400, `Merge up to ${MAX_MERGE} contacts at a time`);
  const rows = await db.all(`SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (${list.map(() => '?').join(',')})${lock ? ' FOR UPDATE' : ''}`, [scope.workspaceId, scope.projectId, ...list]);
  if (rows.length !== list.length) fail(404, 'Contact not found');
  if (rows.some((r) => r.merged_into_id)) fail(409, 'One of these contacts was already merged');
  return list.map((id) => rows.find((r) => Number(r.id) === id)); // the caller's order
}
// For the review page: each field with its value in every contact, and whether they disagree.
export async function compareContacts(scope, input) {
  const ids = [].concat(input.ids ?? input.contact_ids ?? []).map(Number).filter(Boolean);
  const rows = await loadMany(reader, scope, ids);
  const fields = MERGE_FIELDS.map((f) => {
    const values = rows.map((r) => ({ contact_id: r.id, value: show(f, r[f]) }));
    const filled = new Set(values.map((v) => v.value).filter(Boolean));
    return { field: f, values, conflict: filled.size > 1 };
  });
  return { contacts: rows.map((r) => ({ id: r.id, name: r.name, created_at: r.created_at })), fields };
}

// ---------- merging ----------
// Merge every contact in merge_ids into keep_id. By default the kept contact's values stay and its blanks are filled from the others
// (first come, first used). choices = { field: contact_id } picks the winning value for a field, from any contact in the merge. Tags,
// notes, deals, tasks, form receipts, jobs, custom values and a profile picture move across; the other contacts are archived with a pointer.
// Every email and phone number any of them held ends up on the kept contact, as its main value or as an other email/phone.
export async function mergeContacts(scope, input) {
  const keepId = idOf(input.keep_id, 'Contact to keep');
  const dropIds = [].concat(input.merge_ids ?? input.merge_id ?? []).flatMap((x) => String(x).split(',')).map((x) => idOf(x.trim(), 'Contact to merge'));
  if (!dropIds.length) fail(400, 'Choose a contact to merge');
  if (dropIds.includes(keepId)) fail(400, 'Choose two different contacts');
  const choices = typeof input.choices === 'string' ? (() => { try { return JSON.parse(input.choices); } catch { return fail(400, 'The choices are not valid JSON'); } })() : (input.choices || pickFromForm(input));
  return tx(async (db) => {
    const all = await loadMany(db, scope, [keepId, ...dropIds], true);
    const keep = all[0]; const drops = all.slice(1);
    const W = scope.workspaceId;
    const mine = { ...keep };
    for (const d of drops) for (const f of MERGE_FIELDS) if (mine[f] == null || mine[f] === '') mine[f] = d[f];
    for (const [field, from] of Object.entries(choices || {})) {
      if (!MERGE_FIELDS.includes(field)) fail(400, `${String(field).slice(0, 30)} cannot be picked`);
      const src = all.find((r) => Number(r.id) === Number(from));
      if (!src) fail(400, 'Pick a value from one of the contacts being merged');
      mine[field] = src[field];
    }
    // Every address and number any of them held.
    const emails = [mine.email, keep.email, ...cfg.emailsText(keep.extra_emails), ...drops.flatMap((d) => [d.email, ...cfg.emailsText(d.extra_emails)])];
    const primary = lower(mine.email) || lower(emails.find(Boolean));
    const extraEmails = [...new Set(emails.map(lower).filter((e) => e && e !== primary))].slice(0, cfg.EXTRA_MAX);
    const phoneVals = [mine.phone, keep.phone, ...cfg.readExtraList(keep.extra_phones).map((x) => x), ...drops.flatMap((d) => [d.phone, d.phone_mobile, d.phone_work, d.phone_other, ...cfg.readExtraList(d.extra_phones)])];
    const mainPhone = mine.phone || phoneVals.map((x) => (typeof x === 'object' && x ? x.value : x)).find(Boolean) || '';
    const seen = new Set([cfg.digits(mainPhone), cfg.digits(mine.phone_mobile), cfg.digits(mine.phone_work), cfg.digits(mine.phone_other)].filter(Boolean));
    const extraPhones = [];
    for (const x of phoneVals) {
      const value = String(typeof x === 'object' && x ? x.value : x || '').trim(); const label = typeof x === 'object' && x ? x.label : undefined;
      const d = cfg.digits(value);
      if (!value || d.length < 7 || seen.has(d)) continue;
      seen.add(d); extraPhones.push(label ? { label, value } : { value });
    }
    for (const d of drops) {
      await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) SELECT workspace_id, ?, tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [keep.id, d.id, W]);
      await db.run('DELETE FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [d.id, W]);
      for (const t of ['crm_notes', 'crm_opportunities', 'crm_tasks', 'crm_submissions', 'field_jobs', 'crm_contact_files']) await db.run(`UPDATE ${t} SET contact_id=? WHERE contact_id=? AND workspace_id=?`, [keep.id, d.id, W]);
      await db.run(`INSERT IGNORE INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text)
        SELECT v.field_id, ?, v.workspace_id, v.project_id, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id
        WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='contact'`, [keep.id, d.id, W]);
      await db.run(`DELETE v FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='contact'`, [d.id, W]);
      if (!await db.get('SELECT 1 AS x FROM crm_contact_photos WHERE contact_id=? AND workspace_id=?', [keep.id, W])) await db.run('UPDATE crm_contact_photos SET contact_id=? WHERE contact_id=? AND workspace_id=? AND project_id=?', [keep.id, d.id, W, scope.projectId]);
      await db.run('DELETE FROM crm_contact_photos WHERE contact_id=? AND workspace_id=?', [d.id, W]);
      await db.run('DELETE FROM crm_dup_rejects WHERE workspace_id=? AND project_id=? AND (lo_id=? OR hi_id=?)', [W, scope.projectId, d.id, d.id]);
      // The dropped contact releases its email first so the unique (project, email) key lets the kept one take it.
      await db.run('UPDATE crm_contacts SET email=NULL, archived_at=NOW(), merged_into_id=?, revision=revision+1 WHERE id=? AND workspace_id=?', [keep.id, d.id, W]);
    }
    const owner = mine.owner_id ?? null;
    await db.run(`UPDATE crm_contacts SET name=?, email=?, phone=?, phone_mobile=?, phone_work=?, phone_other=?, company=?, source=?, birthday=?, owner_id=?, address_line1=?, address_line2=?, city=?, state=?, postal=?, description=?,
        company_id=?, extra_emails=?, extra_phones=?, revision=revision+1 WHERE id=? AND workspace_id=?`,
    [mine.name, primary || null, mainPhone, mine.phone_mobile || '', mine.phone_work || '', mine.phone_other || '', mine.company || '', mine.source || 'manual', mine.birthday || null, owner, mine.address_line1 || '', mine.address_line2 || '', mine.city || '', mine.state || '', mine.postal || '', mine.description ?? null,
      keep.company_id ?? drops.map((d) => d.company_id).find(Boolean) ?? null, extraEmails.length ? JSON.stringify(extraEmails) : null, extraPhones.length ? JSON.stringify(extraPhones) : null, keep.id, W]);
    await activity(db, scope, 'contact.merged', keep.id, `${drops.map((d) => `${d.name} (#${d.id})`).join(', ')} merged into ${keep.name}`);
    return { id: keep.id, merged: drops.length === 1 ? drops[0].id : drops.map((d) => d.id), merged_ids: drops.map((d) => d.id) };
  });
}
// The review page posts pick_<field>=<contact id>.
function pickFromForm(input) {
  const out = {};
  for (const [k, v] of Object.entries(input)) if (k.startsWith('pick_') && v !== '') out[k.slice(5)] = v;
  return out;
}
