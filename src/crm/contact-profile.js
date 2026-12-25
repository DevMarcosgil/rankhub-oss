// src/crm/contact-profile.js — lane F (2026-10-30): reads and writes the contact profile rows (migration 327).
// Rules live in contact-rules.js (pure). Scope always comes from the session; the contact must belong to it.
// A contact with no profile row is a Customer with no label, which is what every contact imported before this was.
import { q, one } from '../db.js';
import { tx, fail, activity } from './store.js';
import * as rules from './contact-rules.js';
import { contactOwnSql, requireContactOwn } from '../field/job-access.js'; // W1.7 D-A1-129

const reader = { all: q, get: one, run: q };

async function ownedContact(db, scope, id) {
  const c = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  await requireContactOwn(scope, c.id, db);
  return c;
}

export async function listTypes(scope, db = reader) {
  const rows = await db.all('SELECT name FROM crm_contact_types WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
  return { system: rules.SYSTEM_TYPES, custom: rows.map(r => r.name) };
}
export async function addType(scope, input) {
  return tx(async db => {
    const have = (await listTypes(scope, db)).custom;
    const t = rules.customTypeName(input.name, have);
    if (t.error) fail(400, t.error);
    await db.run('INSERT INTO crm_contact_types (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, t.name]);
    await activity(db, scope, 'contact_type.created', null, t.name);
    return { name: t.name };
  });
}

// What stops this contact from changing type, read from our own rows. Crew and supplier records are separate tables
// with no link to a contact, and RankHub has no QuickBooks link, so those facts are not read.
export async function typeFacts(db, scope, contact) {
  const mail = [contact.email].filter(Boolean);
  const prof = await db.get('SELECT email2 FROM crm_contact_profile WHERE contact_id=? AND workspace_id=?', [contact.id, scope.workspaceId]);
  if (prof?.email2) mail.push(prof.email2);
  const jobs = await db.all('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND contact_id=? AND archived_at IS NULL AND deleted_at IS NULL', [scope.workspaceId, scope.projectId, contact.id]);
  const ids = jobs.map(j => j.id);
  const inv = ids.length ? await db.get(`SELECT COUNT(*) AS n FROM field_ar WHERE workspace_id=? AND project_id=? AND job_id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]) : { n: 0 };
  const co = mail.length ? await db.get(`SELECT COUNT(*) AS n FROM field_proposals WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND LOWER(cosigner_email) IN (${mail.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...mail.map(m => m.toLowerCase())]) : { n: 0 };
  return { jobs: ids, invoices: Number(inv.n), cosigns: Number(co.n) };
}

export async function getProfile(scope, contactId, db = reader) {
  const c = await ownedContact(db, scope, contactId);
  const p = await db.get('SELECT * FROM crm_contact_profile WHERE contact_id=? AND workspace_id=?', [c.id, scope.workspaceId]) || {};
  const f = await typeFacts(db, scope, c);
  const consentRows = await db.all(`SELECT k.id, k.channel, k.state, k.source, k.created_at, u.name AS author_name FROM crm_contact_consents k
    LEFT JOIN users u ON u.id=k.author_id AND u.workspace_id=k.workspace_id WHERE k.workspace_id=? AND k.contact_id=? ORDER BY k.id`, [scope.workspaceId, c.id]);
  const paid = f.jobs.length ? await db.all(`SELECT COALESCE(SUM(paid_cents),0) AS paid_cents FROM field_ar WHERE workspace_id=? AND project_id=? AND job_id IN (${f.jobs.map(() => '?').join(',')}) GROUP BY job_id`, [scope.workspaceId, scope.projectId, ...f.jobs]) : [];
  return {
    contact_id: c.id, contact_type: p.contact_type || rules.DEFAULT_TYPE, label_role: p.label_role || '', email2: p.email2 || '',
    phone_ext: p.phone_ext || '', phone2: p.phone2 || '', phone2_ext: p.phone2_ext || '',
    flags: rules.profileFlags({ jobs: f.jobs, invoices: f.invoices, primaryJobIds: f.jobs, cosigns: f.cosigns }),
    consents: rules.latestConsents(consentRows), lifetime: rules.lifetimeValue(paid.map(r => ({ paid_cents: Number(r.paid_cents) }))),
    types: await listTypes(scope, db),
  };
}

// W1.1 (D-A1-045): set only the contact type, with the same rules as the profile form (a known type, and the blockers when a contact
// is already a customer with jobs or invoices). Returns { contact_id, contact_type, changed }.
export async function setType(scope, contactId, type, db = null) {
  const run = async (d) => {
    const c = await ownedContact(d, scope, contactId);
    const types = await listTypes(scope, d);
    const r = rules.resolveType(type, types.custom);
    if (r.error) fail(400, r.error);
    const cur = await d.get('SELECT contact_type FROM crm_contact_profile WHERE contact_id=? AND workspace_id=?', [c.id, scope.workspaceId]);
    const from = cur?.contact_type || rules.DEFAULT_TYPE;
    if (from === r.type) return { contact_id: c.id, contact_type: r.type, changed: false };
    const f = await typeFacts(d, scope, c);
    const blockers = rules.typeChangeBlockers(from, r.type, { is_primary_on_job: f.jobs.length > 0, has_invoices: f.invoices > 0, is_cosigner: f.cosigns > 0 });
    if (blockers.length) fail(409, `Type not changed. ${blockers.join(' ')}`);
    await d.run(`INSERT INTO crm_contact_profile (contact_id, workspace_id, project_id, contact_type) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE contact_type=VALUES(contact_type)`, [c.id, scope.workspaceId, scope.projectId, r.type]);
    await activity(d, scope, 'contact.profile', c.id, `${c.name}: ${r.type}`);
    return { contact_id: c.id, contact_type: r.type, changed: true };
  };
  return db ? run(db) : tx(run);
}

export async function saveProfile(scope, input) {
  return tx(async db => {
    const c = await ownedContact(db, scope, input.contact_id);
    const types = await listTypes(scope, db);
    const v = rules.validateProfile(input, { email: c.email, customs: types.custom });
    if (v.error) fail(400, v.error);
    const cur = await db.get('SELECT contact_type FROM crm_contact_profile WHERE contact_id=? AND workspace_id=?', [c.id, scope.workspaceId]);
    const from = cur?.contact_type || rules.DEFAULT_TYPE;
    if (from !== v.value.contact_type) {
      const f = await typeFacts(db, scope, c);
      const blockers = rules.typeChangeBlockers(from, v.value.contact_type, { is_primary_on_job: f.jobs.length > 0, has_invoices: f.invoices > 0, is_cosigner: f.cosigns > 0 });
      if (blockers.length) fail(409, `Type not changed. ${blockers.join(' ')}`);
    }
    const x = v.value;
    await db.run(`INSERT INTO crm_contact_profile (contact_id, workspace_id, project_id, contact_type, label_role, email2, phone_ext, phone2, phone2_ext) VALUES (?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE contact_type=VALUES(contact_type), label_role=VALUES(label_role), email2=VALUES(email2), phone_ext=VALUES(phone_ext), phone2=VALUES(phone2), phone2_ext=VALUES(phone2_ext)`,
    [c.id, scope.workspaceId, scope.projectId, x.contact_type, x.label_role, x.email2, x.phone_ext, x.phone2, x.phone2_ext]);
    await activity(db, scope, 'contact.profile', c.id, `${c.name}: ${x.contact_type}${x.label_role ? ` (${x.label_role})` : ''}`);
    return { contact_id: c.id, ...x };
  });
}

export async function recordConsent(scope, input) {
  const e = rules.consentEntry({ channel: input.channel, state: input.state, source: input.source || 'staff', author: scope.userId });
  if (e.error) fail(400, e.error);
  return tx(async db => {
    const c = await ownedContact(db, scope, input.contact_id);
    await db.run('INSERT INTO crm_contact_consents (workspace_id, contact_id, channel, state, source, author_id) VALUES (?,?,?,?,?,?)', [scope.workspaceId, c.id, e.value.channel, e.value.state, e.value.source, scope.userId]);
    await activity(db, scope, 'contact.consent', c.id, `${e.value.channel}: ${e.value.state} (${e.value.source})`);
    return { contact_id: c.id, ...e.value };
  });
}

// Contacts with their type, label and latest job, for the list and both exports. type and search filter in SQL-free JS (the list is capped).
export async function listForView(scope, { type = '', search = '', limit = 500 } = {}) {
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129
  const rows = await q(`SELECT c.id, c.name, c.email, c.phone, c.created_at, p.contact_type, p.label_role, p.email2, p.phone_ext, p.phone2, p.phone2_ext,
      (SELECT j.id FROM field_jobs j WHERE j.contact_id=c.id AND j.workspace_id=c.workspace_id AND j.archived_at IS NULL AND j.deleted_at IS NULL ORDER BY j.id DESC LIMIT 1) AS latest_job_id,
      (SELECT j.job_code FROM field_jobs j WHERE j.contact_id=c.id AND j.workspace_id=c.workspace_id AND j.archived_at IS NULL AND j.deleted_at IS NULL ORDER BY j.id DESC LIMIT 1) AS latest_job_code
    FROM crm_contacts c LEFT JOIN crm_contact_profile p ON p.contact_id=c.id AND p.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL${mine.sql} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`,
  [scope.workspaceId, scope.projectId, ...mine.args, Math.min(2000, Math.max(1, Number(limit) || 500))]);
  return rules.listRows(rows, { type, search });
}
