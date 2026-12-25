// GHL parity lane B (D-A2-135, D-A2-048), migration 445: customer job requests. A request comes from the public request page
// (/jr/<token>, CRM_FIELD_REQUEST_PAGE) or is typed by staff; it waits in Jobs > Requests until someone turns it into a job (the
// normal job create: customer matched by email or made, the project's first status, the Job Log line) or archives it with one of
// the project's reasons. An archived request can be opened again; nothing is deleted. Nothing is sent to the person who asked by this code (a contact_created or deal workflow the owner built still runs, as for New job): the
// public page shows its own thank-you text, and the team gets an in-app alert (kind lead_new, off until each person turns it on).
// Every query is scoped by workspace and project. Behind CRM_FIELD_REQUESTS (default off).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, createContact } from '../crm/store.js';
import { config } from '../config.js';
import { createJob } from './store.js';
import * as team from './team.js';
import { isAssignedOnly, crmOwnerOnly } from './job-access.js';
import { notify, managers } from '../crm/notifications.js';
import * as R from './request-rules.js';

export const requestsOn = () => config.crm?.fieldRequests === true;
export const pageOn = () => requestsOn() && config.crm?.fieldRequestPage === true;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_OPEN = 5000;
const ALERTS_PER_HOUR = 10;

// A login limited to its own jobs (jobs.assigned_only) or its own contacts (crm.assigned_only) does not work the queue: a request is an
// unassigned customer with a name, phone, email and address, and the job it becomes would not be one that login could open.
export async function restricted(scope) { return (await isAssignedOnly(scope)) || (await crmOwnerOnly(scope)) != null; }
export const RESTRICTED_TEXT = 'Job requests hold every customer\'s contact details, so they are hidden for a role limited to its own jobs or contacts (jobs.assigned_only, crm.assigned_only). Ask the workspace owner to change your role on Team.';
async function mustEdit(scope) {
  if (!(await team.can(scope, 'jobs.edit'))) fail(403, 'Your role cannot work job requests (jobs.edit).');
  if (await restricted(scope)) fail(403, RESTRICTED_TEXT);
}
async function mustAdmin(scope) { if (!(await team.can(scope, 'admin'))) fail(403, 'Only the owner or a role with the admin permission changes the request page and the archive reasons.'); }

function presentSettings(row) {
  const d = R.DEFAULT_PAGE;
  if (!row) return { ...d, token: null, path: null, archive_reasons: [...R.DEFAULT_REASONS] };
  return {
    token: row.token, path: `/jr/${row.token}`, page_on: !!Number(row.page_on), heading: row.heading || d.heading, intro: row.intro || '', accent: row.accent || '',
    button_text: row.button_text || d.button_text, thanks_text: row.thanks_text || d.thanks_text, services: R.parseList(row.services, []), sections: R.parseList(row.sections, [...R.SECTIONS]).filter((k) => R.SECTIONS.includes(k)),
    archive_reasons: R.parseList(row.archive_reasons, [...R.DEFAULT_REASONS]),
  };
}
export async function getSettings(scope, db = { get: one }) {
  return presentSettings(await db.get('SELECT * FROM field_request_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]));
}
// The page editor and the archive reasons (owner or admin). The first save makes the page's token.
export async function saveSettings(scope, input = {}) {
  await mustAdmin(scope);
  return tx(async (db) => {
    const row = await db.get('SELECT * FROM field_request_settings WHERE project_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const cur = presentSettings(row);
    const page = R.cleanPage(input, cur);
    const reasons = input.archive_reasons !== undefined ? R.cleanReasons(input.archive_reasons) : cur.archive_reasons;
    const vals = [page.page_on ? 1 : 0, page.heading, page.intro, page.accent || null, page.button_text, page.thanks_text, JSON.stringify(page.services), JSON.stringify(page.sections), JSON.stringify(reasons), scope.userId ?? null];
    let token = row?.token;
    if (row) await db.run('UPDATE field_request_settings SET page_on=?, heading=?, intro=?, accent=?, button_text=?, thanks_text=?, services=?, sections=?, archive_reasons=?, updated_by=?, updated_at=CURRENT_TIMESTAMP(3) WHERE project_id=? AND workspace_id=?', [...vals, scope.projectId, scope.workspaceId]);
    else {
      token = crypto.randomBytes(16).toString('hex');
      await db.run('INSERT INTO field_request_settings (page_on, heading, intro, accent, button_text, thanks_text, services, sections, archive_reasons, updated_by, project_id, workspace_id, token) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [...vals, scope.projectId, scope.workspaceId, token]);
    }
    await activity(db, scope, 'field.request_page.saved', null, page.page_on ? 'request page on' : 'request page off');
    return { saved: true, path: `/jr/${token}`, page_on: page.page_on };
  });
}

const present = (r) => ({
  id: Number(r.id), source: r.source, status: r.status, status_label: R.STATUS_LABEL[r.status] || r.status, name: r.name, email: r.email || '', phone: r.phone || '', address: r.address || '', service: r.service || '',
  details: r.details || '', preferred_times: r.preferred_times || '', contact_id: r.contact_id != null ? Number(r.contact_id) : null, job_id: r.job_id != null ? Number(r.job_id) : null, job_code: r.job_code || null,
  archive_reason: r.archive_reason || '', archive_note: r.archive_note || '', handled_by: r.handler_name || '', handled_at: r.handled_at ? new Date(r.handled_at).toISOString() : null, created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
});
// The queue: open requests oldest first (the one waiting longest on top); converted and archived newest first.
export async function listRequests(scope, { status = 'open', search = '' } = {}) {
  await mustEdit(scope);
  const st = R.STATUSES.includes(status) ? status : 'open';
  const args = [scope.workspaceId, scope.projectId, st];
  let where = '';
  const s = String(search || '').trim().slice(0, 80);
  if (s) { where = ' AND (r.name LIKE ? OR r.email LIKE ? OR r.phone LIKE ? OR r.address LIKE ? OR r.service LIKE ?)'; const like = `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`; args.push(like, like, like, like, like); }
  const rows = await q(`SELECT r.*, j.job_code, u.name AS handler_name FROM field_requests r LEFT JOIN field_jobs j ON j.id=r.job_id AND j.workspace_id=r.workspace_id AND j.project_id=r.project_id LEFT JOIN users u ON u.id=r.handled_by AND u.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.status=?${where} ORDER BY r.created_at ${st === 'open' ? 'ASC' : 'DESC'}, r.id LIMIT 200`, args);
  const out = rows.map(present);
  if (st === 'open' && out.length) { const m = await contactMatches(scope, out); for (const r of out) r.matches = m.get(r.id) || []; }
  return out;
}
export async function counts(scope) {
  await mustEdit(scope);
  const rows = await q('SELECT status, COUNT(*) AS n FROM field_requests WHERE workspace_id=? AND project_id=? GROUP BY status', [scope.workspaceId, scope.projectId]);
  return Object.fromEntries(R.STATUSES.map((k) => [k, Number(rows.find((r) => r.status === k)?.n || 0)]));
}

// Contacts that may be the person who asked (same email, same phone number, or the same name), for the Make a job choice. Archived ones are
// listed (so staff see why an email is taken) but cannot be picked; merged and deleted ones are left out. Never matched on name alone by
// Make a job itself: a name is only offered here for staff to pick.
const tail = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 7 ? d.slice(-10) : ''; };
async function contactMatches(scope, rows) {
  const emails = [...new Set(rows.map((r) => String(r.email || '').toLowerCase()).filter(Boolean))];
  const phones = [...new Set(rows.map((r) => tail(r.phone)).filter(Boolean))];
  const names = [...new Set(rows.map((r) => String(r.name || '').toLowerCase()).filter(Boolean))];
  const conds = []; const args = [scope.workspaceId, scope.projectId];
  const ph = (a) => a.map(() => '?').join(',');
  if (emails.length) { conds.push(`c.email IN (${ph(emails)})`); args.push(...emails); }
  if (phones.length) { conds.push(`RIGHT(REGEXP_REPLACE(c.phone,'[^0-9]',''),10) IN (${ph(phones)})`); args.push(...phones); }
  if (names.length) { conds.push(`c.name IN (${ph(names)})`); args.push(...names); }
  const out = new Map();
  if (!conds.length) return out;
  const cs = await q(`SELECT c.id, c.name, c.email, c.phone, c.archived_at FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL AND (${conds.join(' OR ')}) ORDER BY c.id LIMIT 1000`, args);
  for (const r of rows) {
    const e = String(r.email || '').toLowerCase(); const t = tail(r.phone); const n = String(r.name || '').toLowerCase();
    const hits = [];
    for (const c of cs) {
      const why = e && c.email === e ? 'same email' : t && tail(c.phone) === t ? 'same phone' : String(c.name || '').toLowerCase() === n ? 'same name' : '';
      if (why) hits.push({ id: Number(c.id), name: c.name, email: c.email || '', phone: c.phone || '', archived: !!c.archived_at, why });
    }
    const rank = { 'same email': 0, 'same phone': 1, 'same name': 2 };
    out.set(r.id, hits.sort((a, b) => rank[a.why] - rank[b.why] || a.id - b.id).slice(0, 5));
  }
  return out;
}

async function insertRequest(db, scope, v, { source, requestKey = null, createdBy = null }) {
  const open = Number((await db.get("SELECT COUNT(*) AS n FROM field_requests WHERE workspace_id=? AND project_id=? AND status='open'", [scope.workspaceId, scope.projectId])).n);
  if (open >= MAX_OPEN) fail(409, source === 'page' ? 'We cannot take new requests right now. Please try again later or call us.' : 'This queue is full. Turn some requests into jobs or archive them first.');
  const r = await db.run('INSERT INTO field_requests (workspace_id, project_id, source, status, name, email, phone, address, service, details, preferred_times, request_key, created_by) VALUES (?,?,?,\'open\',?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, source, v.name, v.email || null, v.phone || null, v.address || null, v.service || null, v.details || null, v.preferred_times || null, requestKey, createdBy]);
  await activity(db, scope, 'field.request.created', r.insertId, `${source}: ${v.name}`);
  return Number(r.insertId);
}
// Staff type a request they took by phone or in person.
export async function createRequest(scope, input = {}) {
  await mustEdit(scope);
  const v = R.cleanRequest(input);
  const key = UUID.test(String(input.request_key || '')) ? String(input.request_key) : null; // the form's key: a double click stores one row
  return tx(async (db) => {
    const prev = key ? await db.get('SELECT id FROM field_requests WHERE project_id=? AND workspace_id=? AND request_key=?', [scope.projectId, scope.workspaceId, key]) : null;
    return prev ? { id: Number(prev.id), again: true } : { id: await insertRequest(db, scope, v, { source: 'staff', requestKey: key, createdBy: scope.userId ?? null }) };
  });
}

// ---------- the public page ----------
export async function publicPage(token) {
  if (!pageOn() || !/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  const row = await one('SELECT * FROM field_request_settings WHERE token=? AND page_on=1 AND workspace_id>0', [token]); // the token alone names the page; workspace_id>0 only satisfies the scope gate
  if (!row) return null;
  return { ...presentSettings(row), workspace_id: Number(row.workspace_id), project_id: Number(row.project_id) };
}
// A visitor's request. The same request_key twice stores one row (a double click, a refresh); the team is alerted once.
export async function submitPublic(page, input = {}) {
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'This form expired. Reload the page and send it again.');
  const v = R.cleanRequest(input, { services: page.services, fromPage: true, sections: page.sections });
  const scope = { workspaceId: page.workspace_id, projectId: page.project_id, userId: null };
  const run = () => tx(async (db) => {
    const prev = await db.get('SELECT id FROM field_requests WHERE project_id=? AND workspace_id=? AND request_key=?', [scope.projectId, scope.workspaceId, input.request_key]);
    if (prev) return { id: Number(prev.id), again: true };
    const id = await insertRequest(db, scope, v, { source: 'page', requestKey: input.request_key });
    // A burst of page posts (a bot) alerts the managers for the first ALERTS_PER_HOUR only; every request still lands in the queue.
    const recent = Number((await db.get("SELECT COUNT(*) AS n FROM field_requests WHERE workspace_id=? AND project_id=? AND source='page' AND created_at > DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 HOUR)", [scope.workspaceId, scope.projectId])).n);
    if (recent <= ALERTS_PER_HOUR) await notify(scope, await managers(scope.workspaceId, db), { kind: 'lead_new', title: `New job request from ${v.name}`, body: [v.service, v.address].filter(Boolean).join(' · '), url: `/field/requests?project=${scope.projectId}` }, { db });
    return { id, again: false };
  });
  try { return await run(); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return run(); throw e; }
}

// ---------- turn into a job, archive, open again ----------
async function lockOpen(db, scope, id) {
  const r = await db.get('SELECT * FROM field_requests WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Request'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Request not found');
  return r;
}
// Who the job is for. contact_id, when sent, picks that contact (it must be live: not archived, merged or deleted). Otherwise the contact with
// the request's email, else the one contact with its phone number, else a new contact is made. A name alone never matches: two people can share
// one. An email that belongs to an archived contact stops here with the reason, so the job never lands on the wrong person.
async function customerFor(db, scope, r, contactId) {
  const live = (c) => {
    if (c.deleted_at || c.merged_into_id) fail(409, `${c.name || 'That contact'} was removed or merged into another contact. Pick the current one.`);
    if (c.archived_at) fail(409, `${c.name || 'That contact'} is archived. Restore them on Contacts first, then make the job.`);
  };
  const cols = 'id, name, email, phone, archived_at, deleted_at, merged_into_id';
  if (contactId !== undefined && String(contactId).trim() !== '') {
    const c = await db.get(`SELECT ${cols} FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(contactId, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    live(c);
    return { id: Number(c.id), how: 'picked' };
  }
  const email = String(r.email || '').toLowerCase();
  if (email) {
    const c = await db.get(`SELECT ${cols} FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? ORDER BY id LIMIT 1`, [scope.workspaceId, scope.projectId, email]);
    if (c) { live(c); return { id: Number(c.id), how: 'same email' }; }
  }
  const t = tail(r.phone);
  if (t) {
    const found = await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL AND RIGHT(REGEXP_REPLACE(phone,'[^0-9]',''),10)=? ORDER BY id LIMIT 2`, [scope.workspaceId, scope.projectId, t]);
    if (found.length === 1) return { id: Number(found[0].id), how: 'same phone' };
  }
  const made = await createContact(db, scope, { name: r.name, email, phone: r.phone || '', source: 'field' });
  return { id: Number(made.id), how: 'new contact' };
}
// The job is made the same way as from the New job form (its first status, its Job Log line, and the same contact and deal automations
// a New job runs: a new contact fires contact_created, the job's deal is made, the address is geocoded when that is on). Nothing is sent
// to the person who asked by this code; a workflow the owner built on those events may.
export async function convertRequest(scope, input = {}) {
  await mustEdit(scope);
  return tx(async (db) => {
    const r = await lockOpen(db, scope, input.request_id);
    if (r.status === 'converted') return { id: Number(r.id), job_id: Number(r.job_id), again: true };
    if (r.status !== 'open') fail(409, 'Only an open request can become a job. Open it again first.');
    const who = await customerFor(db, scope, r, input.contact_id);
    const job = await createJob(db, scope, {
      contact_id: who.id, address: r.address || '', description: R.jobDescription(r), source: 'app', creation_source: r.source === 'page' ? 'website' : 'user', // the public request page is the website form
      said: `New job from request #${r.id} (${r.name}); customer: ${who.how === 'new contact' ? 'new contact' : `${who.how} contact #${who.id}`}`,
    });
    await db.run("UPDATE field_requests SET status='converted', job_id=?, contact_id=?, handled_by=?, handled_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [job.id, job.contact_id, scope.userId ?? null, r.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.request.converted', r.id, job.job_code);
    return { id: Number(r.id), job_id: Number(job.id), job_code: job.job_code };
  });
}
export async function archiveRequest(scope, input = {}) {
  await mustEdit(scope);
  const settings = await getSettings(scope);
  const a = R.cleanArchive(input, settings.archive_reasons);
  return tx(async (db) => {
    const r = await lockOpen(db, scope, input.request_id);
    if (r.status !== 'open') fail(409, 'Only an open request can be archived.');
    await db.run("UPDATE field_requests SET status='archived', archive_reason=?, archive_note=?, handled_by=?, handled_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [a.reason, a.note || null, scope.userId ?? null, r.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.request.archived', r.id, a.reason);
    return { id: Number(r.id), status: 'archived', reason: a.reason };
  });
}
export async function reopenRequest(scope, input = {}) {
  await mustEdit(scope);
  return tx(async (db) => {
    const r = await lockOpen(db, scope, input.request_id);
    if (r.status !== 'archived') fail(409, 'Only an archived request can be opened again.');
    // The earlier archive reason and note stay on the row (archiving again replaces them); only the status changes back.
    await db.run("UPDATE field_requests SET status='open', handled_by=NULL, handled_at=NULL WHERE id=? AND workspace_id=? AND project_id=?", [r.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.request.reopened', r.id, r.name);
    return { id: Number(r.id), status: 'open' };
  });
}
