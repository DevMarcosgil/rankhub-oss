// D-A5-033 (GHL parity W9.4, Batch T): custom and lookalike audiences. A customer-list audience is built from a CRM
// smart list: contact emails and phones are hashed with the exact normalisation the conversion uploader uses
// (src/ads/conversions.js) and counted — the hashed rows themselves are never stored or sent from here. Uploading
// the list to Meta (or creating the lookalike there) needs the ads credential and stays a separate, explicit step;
// what is stored is the audience record, its size and, once a person uploads it, the external id they paste back.
// Behind CRM_ADS_AUDIENCES.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';
import { hashEmail, hashPhone } from './conversions.js';
import { readSmartList, queryContacts } from '../crm/depth.js';

export const audiencesOn = () => config.crm?.adsAudiences === true;
const need = () => { if (!audiencesOn()) fail(404, 'Not available on this server.', 'not_found'); };

/** Pure: the hashed member set of a contact list (deduped). Exported for tests; the hashes never leave this module
 *  except into an explicit upload call. */
export function hashMembers(contacts = []) {
  const emails = new Set(); const phones = new Set();
  for (const c of contacts) {
    const e = hashEmail(c.email); if (e) emails.add(e);
    const p = hashPhone(c.phone); if (p) phones.add(p);
  }
  return { emails: [...emails], phones: [...phones], members: new Set([...emails, ...phones]).size };
}

export async function buildFromSmartList(scope, { name, smart_list_id } = {}) {
  need();
  const label = String(name || '').trim().slice(0, 120);
  if (!label) fail(400, 'Name the audience.');
  const list = await readSmartList(scope, smart_list_id);
  if (!list) fail(404, 'Smart list not found');
  // queryContacts pages (it caps a page at 1000 and returns { items, total }): walk the pages so a big list
  // still builds from every matching contact, up to the 5000 this builder has always aimed at.
  const contacts = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const page = await queryContacts(scope, list.filters || {}, { limit: 1000, offset });
    contacts.push(...page.items);
    if (contacts.length >= page.total || !page.items.length) break;
  }
  const { members } = hashMembers(contacts);
  if (!members) fail(400, 'That smart list has no contacts with an email or a phone to build an audience from.');
  const prior = await one('SELECT id FROM ad_audiences WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, label]);
  const note = `From smart list "${list.name}". Hashed locally; upload to Meta is a separate step.`;
  if (prior) {
    await q('UPDATE ad_audiences SET kind="smart_list", source_ref=?, contact_count=?, matched_count=0, status="draft", note=? WHERE id=? AND workspace_id=? AND project_id=?', [String(list.id), contacts.length, note, prior.id, scope.workspaceId, scope.projectId]);
    return { id: Number(prior.id), name: label, contacts: contacts.length, members, updated: true };
  }
  const r = await q('INSERT INTO ad_audiences (workspace_id, project_id, name, kind, source_ref, contact_count, note, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, label, 'smart_list', String(list.id), contacts.length, note, scope.userId ?? null]);
  return { id: r.insertId, name: label, contacts: contacts.length, members };
}

/** A lookalike starts from an existing audience record: same size basis, kind lookalike, ratio recorded. Creating it
 *  at Meta needs the credential; the record is what the Ad Manager targets by id once it exists there. */
export async function buildLookalike(scope, { name, audience_id, ratio_pct = 1 } = {}) {
  need();
  const label = String(name || '').trim().slice(0, 120);
  if (!label) fail(400, 'Name the audience.');
  const src = await one('SELECT * FROM ad_audiences WHERE id=? AND workspace_id=? AND project_id=?', [Number(audience_id), scope.workspaceId, scope.projectId]);
  if (!src) fail(404, 'Audience not found');
  const ratio = Math.min(10, Math.max(1, Math.round(Number(ratio_pct) || 1)));
  const r = await q('INSERT INTO ad_audiences (workspace_id, project_id, name, kind, source_ref, contact_count, note, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, label, 'lookalike', String(src.id), Number(src.contact_count || 0), `Lookalike (${ratio}%) of "${src.name}". Created at Meta as a separate step.`, scope.userId ?? null]);
  return { id: r.insertId, name: label, ratio_pct: ratio };
}

export async function listAudiences(scope) {
  need();
  return q('SELECT id, name, kind, source_ref, status, external_id, contact_count, matched_count, note, created_at FROM ad_audiences WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}

/** Record the external id after a person uploads/creates the audience at Meta, and its matched size there. */
export async function markUploaded(scope, id, { external_id, matched_count } = {}) {
  need();
  const ext = String(external_id || '').trim().slice(0, 120);
  if (!ext) fail(400, 'Paste the audience id from Meta.');
  const r = await q('UPDATE ad_audiences SET external_id=?, matched_count=?, status="ready" WHERE id=? AND workspace_id=? AND project_id=?', [ext, Math.max(0, Math.round(Number(matched_count) || 0)), Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Audience not found');
  return { id: Number(id), external_id: ext };
}

export async function removeAudience(scope, id) {
  need();
  const r = await q('DELETE FROM ad_audiences WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Audience not found');
  return { id: Number(id) };
}
