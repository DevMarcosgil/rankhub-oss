// src/crm/bulk-w12.js — W1.2 bulk actions beyond the contact tag/task/company/archive set (GHL-075, GHL-079, D-A1-007, D-A1-029, D-A1-030),
// and bulk tags (F-245, D-A1-046). A bulk email makes a DRAFT campaign for the chosen people and sends nothing: the campaign goes out
// through the normal Campaigns screen, with its consent, quiet-hours and unsubscribe rules. Every run is logged in crm_bulk_runs.
// Every query carries workspace and project.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, confirmDelete, deletedActivity, quoted, deleteContactRow } from './store.js';
import * as depth from './depth.js';
import { saveCampaign } from './messaging.js';
import { enrollManual } from './workflows.js';
import { colorKey } from './field-rules.js';
import { config } from '../config.js';
import { BULK_CONTACT_TRASH_KIND } from './bulk-contact-restore.js';
import { logRun, logFailure, trashPut, insertRow, restoreEntry, listTrash } from './bulk-runs.js';
import { TRASH_HANDLERS as DEAL_HANDLERS } from './deals-w12.js';
import { TRASH_HANDLERS as TASK_HANDLERS } from './tasks-w12.js';

const MAX = 1000;
const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const idsOf = (v, max = MAX) => { const a = [...new Set(arr(v).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]; if (!a.length) fail(400, 'Select at least one'); if (a.length > max) fail(400, `Select up to ${max} at a time`); return a; };
const ph = a => a.map(() => '?').join(',');
const yes = v => ['1', 'true', 'yes', true, 1].includes(v);

// ---------- a draft email for chosen contacts (GHL-079) ----------
// The people are frozen as a smart list (filter ids), the campaign points at it and stays a draft.
export async function draftEmailFor(scope, contactIds, input, { source = 'selection' } = {}) {
  const subject = str(input.subject, { max: 200, min: 1, label: 'Subject' });
  const body = str(input.body, { max: 10000, min: 1, label: 'Message' });
  const ids = [...new Set(contactIds)].slice(0, MAX);
  if (!ids.length) fail(400, 'None of the chosen records has a contact to email');
  const name = `Bulk ${source} ${new Date().toISOString().slice(0, 16).replace('T', ' ')} #${Math.random().toString(36).slice(2, 6)}`.slice(0, 80);
  const list = await depth.saveSmartList(scope, { name, filters: { ids } });
  const camp = await saveCampaign(scope, { name: `Email: ${subject}`.slice(0, 120), channel: 'email', subject, body, list_id: list.id });
  return { campaign_id: Number(camp.id), list_id: Number(list.id), contacts: ids.length };
}
export async function bulkEmailContacts(scope, input) {
  try {
    const rows = await q(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND id IN (${ph(idsOf(input.ids ?? input['ids[]']))})`, [scope.workspaceId, scope.projectId, ...idsOf(input.ids ?? input['ids[]'])]);
    if (rows.length !== idsOf(input.ids ?? input['ids[]']).length) fail(404, 'Some selected contacts were not found');
    const out = await draftEmailFor(scope, rows.map(r => r.id), input);
    await logRun({ run: q }, scope, { kind: 'contact', op: 'email', detail: `draft campaign ${out.campaign_id}`, matched: rows.length, changed: rows.length });
    return { op: 'email', matched: rows.length, changed: rows.length, ...out };
  } catch (e) { await logFailure(scope, 'contact', 'email', e); throw e; }
}

// ---------- bulk delete of contacts (GHL-075) ----------
// A contact that cannot be deleted (it has an invoice, a job, ...) is skipped and named; the rest are deleted. Restore is the existing
// Restore tab. Needs confirm=1, and the caller checks the login may delete.
export async function bulkDeleteContacts(scope, input) {
  confirmDelete(input);
  const ids = idsOf(input.ids ?? input['ids[]']);
  const trackRestore = config.crm?.bulkJobs === true;
  try {
    return await tx(async db => {
      const rows = await db.all(`SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids]);
      if (rows.length !== ids.length) fail(404, 'Some selected contacts were not found');
      const removed = []; const skipped = [];
      for (const c of rows) {
        try { await deleteContactRow(db, scope, c.id); removed.push(c.id); }
        catch (e) { if (!e.crm) throw e; skipped.push(c.name); }
      }
      const changed = removed.length;
      const runId = await logRun(db, scope, { kind: 'contact', op: 'delete', detail: skipped.length ? `skipped: ${skipped.join(', ')}` : '', matched: rows.length, changed, status: skipped.length && !changed ? 'failed' : skipped.length ? 'partial' : 'done' });
      if (trackRestore && changed) {
        const deleted = await db.all(`SELECT id, revision FROM crm_contacts WHERE workspace_id=? AND project_id=?
          AND deleted_at IS NOT NULL AND id IN (${ph(removed)})`, [scope.workspaceId, scope.projectId, ...removed]);
        await trashPut(db, scope, BULK_CONTACT_TRASH_KIND, runId, '', {
          version: 1, contacts: deleted.map(({ id, revision }) => ({ id: Number(id), revision: Number(revision) })),
        });
      }
      await activity(db, scope, 'bulk.delete', null, `${changed} of ${rows.length} contact(s)`);
      return { op: 'delete', matched: rows.length, changed, skipped, ...(trackRestore && changed ? { restore_run_id: runId } : {}) };
    });
  } catch (e) { await logFailure(scope, 'contact', 'delete', e, ids.length); throw e; }
}

// ---------- companies and records (D-A1-007, D-A1-029, D-A1-030) ----------
const KIND_SQL = {
  company: { table: 'crm_companies', label: 'Company' },
  record: { table: 'crm_object_records', label: 'Record' },
};
async function linkedContacts(db, scope, kind, ids) {
  if (kind === 'company') return (await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND company_id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids])).map(r => r.id);
  return (await db.all(`SELECT DISTINCT c.id FROM crm_object_links l JOIN crm_contacts c ON c.id=l.target_id AND c.workspace_id=l.workspace_id WHERE l.workspace_id=? AND l.project_id=? AND l.target_kind='contact' AND c.project_id=? AND c.deleted_at IS NULL AND c.merged_into_id IS NULL AND l.record_id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, scope.projectId, ...ids])).map(r => r.id);
}
export const BULK_OBJECT_OPS = ['delete', 'email', 'workflow'];
export async function bulkObjects(scope, kind, input) {
  const k = KIND_SQL[kind] || fail(400, 'Choose companies or records');
  const op = BULK_OBJECT_OPS.includes(input.op) ? input.op : fail(400, 'Choose delete, email or add to workflow');
  const ids = idsOf(input.ids ?? input['ids[]']);
  if (op === 'delete') confirmDelete(input);
  try {
    const rows = await q(`SELECT * FROM ${k.table} WHERE workspace_id=? AND project_id=? AND id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids]);
    if (rows.length !== ids.length) fail(404, `Some selected ${kind === 'company' ? 'companies' : 'records'} were not found`);
    if (op === 'email' || op === 'workflow') {
      const contacts = await linkedContacts({ all: q }, scope, kind, ids);
      if (!contacts.length) fail(409, 'None of the chosen ones has a contact linked to it');
      let result;
      if (op === 'email') result = await draftEmailFor(scope, contacts, input, { source: kind });
      else { const r = await enrollManual(scope, { workflow_id: input.workflow_id, contact_ids: contacts.slice(0, MAX), source: 'bulk' }); result = { enrolled: r.enrolled }; }
      await logRun({ run: q }, scope, { kind, op, detail: `${contacts.length} linked contact(s)`, matched: rows.length, changed: op === 'email' ? contacts.length : result.enrolled });
      return { op, matched: rows.length, contacts: contacts.length, ...result };
    }
    return await tx(async db => {
      let changed = 0;
      for (const r of rows) {
        if (kind === 'company') {
          const contactIds = (await db.all('SELECT id FROM crm_contacts WHERE workspace_id=? AND company_id=?', [scope.workspaceId, r.id])).map(x => x.id);
          const values = await db.all("SELECT v.* FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='company'", [r.id, scope.workspaceId]);
          await trashPut(db, scope, 'company', r.id, r.name, { row: r, contactIds, values });
          await db.run('UPDATE crm_contacts SET company_id=NULL, revision=revision+1 WHERE workspace_id=? AND company_id=?', [scope.workspaceId, r.id]);
          await db.run("DELETE v FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='company'", [r.id, scope.workspaceId]);
          await db.run('DELETE FROM crm_companies WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
        } else {
          const links = await db.all('SELECT * FROM crm_object_links WHERE record_id=? AND workspace_id=?', [r.id, scope.workspaceId]);
          const values = await db.all('SELECT v.* FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type=?', [r.id, scope.workspaceId, `o${r.type_id}`]);
          await trashPut(db, scope, 'record', r.id, r.name, { row: r, links, values });
          await db.run('DELETE FROM crm_object_links WHERE record_id=? AND workspace_id=?', [r.id, scope.workspaceId]);
          await db.run('DELETE v FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type=?', [r.id, scope.workspaceId, `o${r.type_id}`]);
          await db.run('DELETE FROM crm_record_links WHERE workspace_id=? AND project_id=? AND (record_a=? OR record_b=?)', [scope.workspaceId, scope.projectId, r.id, r.id]); // lane E D-A3-064: no link to a record that is gone
          await db.run('DELETE FROM crm_object_records WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
        }
        await deletedActivity(db, scope, `${kind}.deleted`, r.id, `${kind} ${quoted(r.name)} (bulk)`);
        changed++;
      }
      await logRun(db, scope, { kind, op, matched: rows.length, changed });
      return { op, matched: rows.length, changed };
    });
  } catch (e) { await logFailure(scope, kind, op, e, ids.length); throw e; }
}
export const TRASH_HANDLERS = {
  async company(db, scope, p) {
    const c = p.row;
    if (c.workspace_id !== scope.workspaceId || c.project_id !== scope.projectId) fail(409, 'This deleted item cannot be restored');
    if (await db.get('SELECT id FROM crm_companies WHERE id=? AND workspace_id=?', [c.id, scope.workspaceId])) fail(409, 'That company already exists');
    if (await db.get('SELECT id FROM crm_companies WHERE project_id=? AND name=?', [scope.projectId, c.name])) fail(409, `Another company is now called ${quoted(c.name)}; rename it first`);
    await insertRow(db, 'crm_companies', c);
    if (p.contactIds.length) await db.run(`UPDATE crm_contacts SET company_id=?, revision=revision+1 WHERE workspace_id=? AND company_id IS NULL AND id IN (${ph(p.contactIds)})`, [c.id, scope.workspaceId, ...p.contactIds]);
    for (const v of p.values) if (await db.get('SELECT id FROM crm_custom_fields WHERE id=? AND workspace_id=?', [v.field_id, scope.workspaceId])) await db.run('INSERT IGNORE INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [v.field_id, v.record_id, v.workspace_id, v.project_id, v.value_text]);
  },
  async record(db, scope, p) {
    const r = p.row;
    if (r.workspace_id !== scope.workspaceId || r.project_id !== scope.projectId) fail(409, 'This deleted item cannot be restored');
    if (await db.get('SELECT id FROM crm_object_records WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId])) fail(409, 'That record already exists');
    if (!await db.get('SELECT id FROM crm_object_types WHERE id=? AND workspace_id=? AND project_id=?', [r.type_id, scope.workspaceId, scope.projectId])) fail(409, 'The record type was removed; restore it first');
    // W1.5 D-A1-010: a value or name taken by another record since the delete stops the restore, so a unique field stays unique.
    const ty = await db.get('SELECT name_unique FROM crm_object_types WHERE id=? AND workspace_id=?', [r.type_id, scope.workspaceId]);
    if (Number(ty?.name_unique) && await db.get('SELECT id FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND name=? LIMIT 1', [scope.workspaceId, scope.projectId, r.type_id, r.name])) fail(409, `Another record is now called ${quoted(r.name)}; rename it first`);
    for (const v of p.values) {
      const uf = await db.get('SELECT label FROM crm_custom_fields WHERE id=? AND workspace_id=? AND is_unique=1', [v.field_id, scope.workspaceId]);
      if (uf && await db.get('SELECT record_id FROM crm_custom_field_values WHERE field_id=? AND workspace_id=? AND value_text=? LIMIT 1', [v.field_id, scope.workspaceId, v.value_text])) fail(409, `Another record now has the same ${uf.label}; change it first`);
    }
    await insertRow(db, 'crm_object_records', r);
    for (const l of p.links) await db.run('INSERT IGNORE INTO crm_object_links (workspace_id, project_id, record_id, target_kind, target_id, def_id) VALUES (?,?,?,?,?,?)', [l.workspace_id, l.project_id, l.record_id, l.target_kind, l.target_id, l.def_id ?? null]);
    for (const v of p.values) if (await db.get('SELECT id FROM crm_custom_fields WHERE id=? AND workspace_id=?', [v.field_id, scope.workspaceId])) await db.run('INSERT IGNORE INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [v.field_id, v.record_id, v.workspace_id, v.project_id, v.value_text]);
  },
};
export const listDeleted = (scope, kind) => listTrash(scope, kind);
// One restore for everything a bulk delete keeps: companies, records, tasks, deals and pipelines.
export async function restoreDeleted(scope, input) { return tx(db => restoreEntry(db, scope, input.trash_id, { ...TASK_HANDLERS, ...DEAL_HANDLERS, ...TRASH_HANDLERS })); }

// ---------- tags in bulk (F-245, D-A1-046) ----------
export const HEX = /^#[0-9a-f]{6}$/;
export const colorOf = (v) => { const raw = String(v ?? '').trim().toLowerCase(); if (raw === '') return null; return colorKey(raw) || (HEX.test(raw) ? raw : fail(400, 'Choose a color from the list or a hex color like #1a73e8')); };
export const BULK_TAG_MAX = 100;
const tagOf = v => { const t = String(v || '').trim().toLowerCase(); if (!t || t.length > 50) fail(400, 'Tags are 1-50 characters'); return t; };
export async function bulkTags(scope, input) {
  const tags = [...new Set(arr(input.tags ?? input['tags[]']).map(tagOf))];
  if (!tags.length) fail(400, 'Tick at least one tag');
  if (tags.length > BULK_TAG_MAX) fail(400, `Pick up to ${BULK_TAG_MAX} tags at a time`);
  const op = ['delete', 'merge', 'color'].includes(input.op) ? input.op : fail(400, 'Choose delete, merge or color');
  if (op === 'delete') confirmDelete(input);
  const into = op === 'merge' ? tagOf(input.into) : null;
  const color = op === 'color' ? colorOf(input.color) : null;
  try {
    return await tx(async db => {
      const W = scope.workspaceId; const P = scope.projectId; let changed = 0;
      const known = async (t) => await db.get('SELECT 1 AS x FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND c.project_id=? AND t.tag=? LIMIT 1', [W, P, t])
        || await db.get('SELECT 1 AS x FROM crm_tags WHERE workspace_id=? AND project_id=? AND tag=?', [W, P, t]) || await db.get('SELECT 1 AS x FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [W, P, t]);
      for (const t of tags) if (!await known(t)) fail(404, `Tag ${quoted(t)} was not found`);
      for (const t of tags) {
        if (op === 'color') {
          if (!color) await db.run('DELETE FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [W, P, t]);
          else await db.run('INSERT INTO crm_tag_colors (workspace_id, project_id, tag, color) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE color=VALUES(color), updated_at=CURRENT_TIMESTAMP(3)', [W, P, t, color]);
          changed++; continue;
        }
        if (op === 'merge') {
          if (t === into) continue;
          const ids = (await db.all('SELECT t.contact_id FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND c.project_id=? AND t.tag=?', [W, P, t])).map(r => r.contact_id);
          for (const id of ids) { await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [W, id, into]); await db.run('DELETE FROM crm_contact_tags WHERE contact_id=? AND workspace_id=? AND tag=?', [id, W, t]); }
        } else {
          await db.run('DELETE t FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND c.project_id=? AND t.tag=?', [W, P, t]);
        }
        await db.run('DELETE FROM crm_tag_colors WHERE workspace_id=? AND project_id=? AND tag=?', [W, P, t]);
        await db.run('DELETE FROM crm_tags WHERE workspace_id=? AND project_id=? AND tag=?', [W, P, t]);
        changed++;
      }
      if (op === 'merge') await db.run('INSERT IGNORE INTO crm_tags (workspace_id, project_id, tag, created_by) VALUES (?,?,?,?)', [W, P, into, scope.userId ?? null]);
      await logRun(db, scope, { kind: 'tag', op, detail: op === 'merge' ? `into ${into}` : op === 'color' ? `color ${color || 'none'}` : '', matched: tags.length, changed });
      await activity(db, scope, `bulk.tags.${op}`, null, `${changed} tag(s)${into ? ` into ${into}` : ''}`);
      return { op, matched: tags.length, changed };
    });
  } catch (e) { await logFailure(scope, 'tag', op, e, tags.length); throw e; }
}
