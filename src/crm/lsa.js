// src/crm/lsa.js: Google Local Services Ads leads -> the CRM (lsa-leads-2026-10-06).
// Three ways in, one upsert:
//   1. the Import page (/crm/lsa): pasted notification emails or a JSON file of parsed leads, preview then Import;
//   2. the Gmail sync job (crm_lsa_gmail_sync, every 15 minutes per project that turned it on) reading the
//      workspace's Google connection with gmail.readonly. Without that scope it does nothing at all;
//   3. later, the Google Ads API LocalServicesLead resource (src/crm/lsa-ads-api.js, a disabled stub).
// Every lead runs in its own transaction under skipAutomations (like the journey back-fill): the contact, deal and note
// raise no workflow events, so no published workflow starts and nothing is ever sent from an import.
import { q, one, withAdvisoryLock } from '../db.js';
import { withFlags } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { tx, fail, createContact, createOpportunity, insertNote, activity } from './store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';
import { journeyPipelineIn } from '../journey-sync.js';
import { getSetting, setSetting } from '../field/settings.js';
import { parseLsaEmail, verifyLsaSender, GMAIL_QUERY, LSA_KINDS } from './lsa-parse.js';
import * as google from '../integrations/google.js';

export const LSA_SOURCE_NAME = 'Google LSA';
export const LSA_TAG = 'lsa'; // tags are stored lower-case everywhere (setTags, the tag filter); shown as "LSA"
export const LSA_SYNC_JOB = 'crm_lsa_gmail_sync';
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const SYNC_MINUTES = 15;
const KIND_WORDS = { phone: 'call', message: 'message', message_reply: 'message', booking: 'booking' };

// ---------- settings (field_workspace_kv; keys end in .project.<id> so project purge removes them) ----------
const onKey = (pid) => `lsa.project.${Number(pid)}`;
const idsKey = (pid) => `lsa_ids.project.${Number(pid)}`;
const syncKey = (pid) => `lsa_sync.project.${Number(pid)}`; // JSON { through_ms, last_run_at, last_result }
const CUSTOMER_ID = /^\d{3}-\d{3}-\d{4}$/;

export async function lsaSettings(workspaceId, projectId) {
  const enabled = String(await getSetting(workspaceId, onKey(projectId), '0')) === '1';
  const ids = String(await getSetting(workspaceId, idsKey(projectId), '') || '').split(',').map(s => s.trim()).filter(Boolean);
  let sync = {}; try { sync = JSON.parse(await getSetting(workspaceId, syncKey(projectId), '{}') || '{}') || {}; } catch { sync = {}; }
  return { enabled, customer_ids: ids, sync };
}
// The caller has checked owner/admin. customer_ids: comma-separated LSA Customer IDs (123-456-7890) this project takes.
// Review of #145 (duplicate imports): two brands share one mailbox, and two projects with no IDs both imported every
// lead. So each LSA account goes to exactly one project: the Gmail sync needs at least one ID before it can be turned
// on, and an ID another project of the workspace already holds is refused. (The manual import still takes every lead
// when the project has no IDs: the owner picks the project by hand there.)
export async function saveLsaSettings(scope, input = {}) {
  const p = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(scope.projectId) || 0, scope.workspaceId]);
  if (!p) fail(404, 'Project not found');
  const ids = [...new Set(String(input.customer_ids || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
  const bad = ids.find(x => !CUSTOMER_ID.test(x));
  if (bad) fail(400, 'LSA Customer IDs look like 123-456-7890');
  if (ids.length > 10) fail(400, 'At most 10 Customer IDs');
  const on = ['1', 'on', 'true', true, 1].includes(input.enabled);
  if (on && !ids.length) fail(400, "Add this project's LSA Customer ID before turning on the Gmail sync: each LSA account goes to exactly one project.");
  // Review of #147 (race): the "is this ID free" check and the write run under one workspace lock, so two projects
  // saved at the same moment cannot both take the same ID.
  const locked = await withAdvisoryLock(`lsa_ids:${Number(scope.workspaceId)}`, async () => {
    if (ids.length) {
      const others = await q("SELECT k, v FROM field_workspace_kv WHERE workspace_id=? AND k LIKE 'lsa_ids.project.%' AND k<>?", [scope.workspaceId, idsKey(p.id)]);
      for (const r of others) {
        const taken = String(r.v || '').split(',').map(x => x.trim()).find(x => ids.includes(x));
        if (taken) fail(409, `LSA Customer ID ${taken} already belongs to another project. Each LSA account goes to exactly one project.`);
      }
    }
    await setSetting(scope.workspaceId, onKey(p.id), on ? '1' : '0');
    await setSetting(scope.workspaceId, idsKey(p.id), ids.join(','));
  }, { waitSeconds: 10 });
  if (!locked.acquired) fail(409, 'Another change to the LSA settings is being saved. Try again.');
  return { project_id: p.id, enabled: on, customer_ids: ids };
}
async function saveSync(workspaceId, projectId, patch) {
  const cur = (await lsaSettings(workspaceId, projectId)).sync;
  await setSetting(workspaceId, syncKey(projectId), JSON.stringify({ ...cur, ...patch }));
}
// Any project of the workspace turned LSA on: /connect/google then also asks for gmail.readonly.
export async function workspaceWantsGmail(workspaceId) {
  const r = await one("SELECT 1 AS x FROM field_workspace_kv WHERE workspace_id=? AND k LIKE 'lsa.project.%' AND v='1' LIMIT 1", [workspaceId]).catch(() => null);
  return !!r;
}
export function hasGmailScope(connector) {
  return String(connector?.scope || '').split(/\s+/).includes(GMAIL_SCOPE);
}
// Review of #145 (scope never revoked): "Disconnect Gmail" drops the stored Gmail grant and stops the sync. It never
// calls Google's /revoke: that kills every refresh token of the OAuth client (Analytics and Search Console included,
// for every workspace). The refresh token stays for Analytics / Search Console; RankHub simply stops treating it as
// able to read mail (hasGmailScope is false, so the job is never queued and a running one does nothing). The owner
// can also remove the access at myaccount.google.com -> Security -> Third-party access.
// Review of #147: the owner's Disconnect also turns the Gmail sync off for every project of the workspace. Otherwise a
// later plain Analytics reconnect (include_granted_scopes hands the old Gmail grant back) would keep it, because a
// project still wanted Gmail, and the mailbox would be read again without anyone asking for it.
export async function dropGmailGrant(workspaceId, { stopJobs = true, turnOffSync = stopJobs } = {}) {
  if (turnOffSync) await q("UPDATE field_workspace_kv SET v='0' WHERE workspace_id=? AND k LIKE 'lsa.project.%' AND v='1'", [workspaceId]);
  const c = await google.getConnector(workspaceId).catch(() => null);
  let dropped = false;
  if (c && hasGmailScope(c)) {
    const next = { ...c, scope: String(c.scope || '').split(/\s+/).filter(x => x && x !== GMAIL_SCOPE).join(' ') };
    const status = next.status || 'connected';
    for (const k of ['status', 'updatedAt', 'projectId', 'propertyId', 'siteUrl']) delete next[k]; // per-project overlay, not connector state
    await google.saveConnector(workspaceId, next, status);
    dropped = true;
  }
  if (stopJobs) await q(`UPDATE jobs SET state='done', active_dedupe_key=NULL, result=? WHERE type=? AND workspace_id=? AND state='queued'`, [JSON.stringify({ skipped: 'gmail_disconnected' }), LSA_SYNC_JOB, workspaceId]);
  return dropped;
}
export async function gmailGranted(workspaceId) {
  const c = await google.getConnector(workspaceId).catch(() => null);
  return !!c?.refresh_token && hasGmailScope(c);
}
// What the settings page shows: 'off' | 'needs_google' (no OAuth client) | 'needs_connect' | 'needs_gmail' | 'ready'.
export async function gmailState(workspaceId) {
  if (!google.isConfigured()) return 'needs_google';
  const c = await google.getConnector(workspaceId).catch(() => null);
  if (!c?.refresh_token) return 'needs_connect';
  return hasGmailScope(c) ? 'ready' : 'needs_gmail';
}

// ---------- the upsert ----------
const digitsOf = (v) => String(v || '').replace(/\D/g, '').slice(-15);
async function matchContact(db, scope, email, phone) {
  if (email) {
    const c = await db.get('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, email]);
    if (c) return c;
  }
  const d = digitsOf(phone);
  if (d.length >= 7) {
    const rows = await db.all('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND phone LIKE ? ORDER BY id LIMIT 50', [scope.workspaceId, scope.projectId, `%${d.slice(-4)}`]);
    return rows.find((c) => digitsOf(c.phone).slice(-10) === d.slice(-10)) || null;
  }
  return null;
}
const shortWhen = (iso) => {
  if (!iso) return '';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso)); } catch { return ''; }
};
// A name for a contact Google gave us no name for: "LSA call 10/1, 5:13 PM" / "LSA message (Berea)".
export function fallbackName(lead) {
  const w = KIND_WORDS[lead.kind] || 'lead';
  const where = lead.city ? ` (${lead.city})` : '';
  const when = shortWhen(lead.received_at);
  return `LSA ${w}${where}${when ? ` ${when}` : ''}`.slice(0, 160);
}
export function noteFor(lead) {
  const head = [`Google Local Services ${KIND_WORDS[lead.kind] || 'lead'}`];
  if (lead.job_type) head.push(lead.job_type);
  if (lead.city || lead.zip) head.push([lead.city, lead.zip].filter(Boolean).join(' '));
  if (lead.received_at) head.push(`received ${shortWhen(lead.received_at)} ET`);
  if (lead.lsa_customer_id) head.push(`LSA account ${lead.lsa_customer_id}`);
  const lines = [head.join(' · ')];
  if (lead.kind === 'phone') lines.push('Caller details (number, recording, charge) are in the Local Services app: Leads.');
  if (lead.charged != null) lines.push(lead.charged ? 'Google charged for this lead.' : 'Google did not charge for this lead.');
  if (lead.message) lines.push('', lead.message);
  return lines.join('\n').slice(0, 4000);
}

// One lead into one project. Returns { status: 'created' | 'note' | 'duplicate' | 'skipped', ... }.
// The dedupe row is claimed first (unique project_id + lead_id): a second import of the same lead, even one racing in
// another transaction, gets ER_DUP_ENTRY and makes nothing.
export function upsertLsaLead(scope, lead, { via = 'import' } = {}) {
  if (!lead || !LSA_KINDS.includes(lead.kind) || !lead.lead_id) return Promise.resolve({ status: 'skipped', reason: 'not a lead' });
  return withFlags({ skipAutomations: true }, () => tx(async (db) => {
    let rowId;
    try {
      rowId = (await db.run('INSERT INTO crm_lsa_leads (workspace_id, project_id, lead_id, kind, lsa_customer_id, received_at, via, created_by, parent_lead_id) VALUES (?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, lead.lead_id, lead.kind, lead.lsa_customer_id || null, lead.received_at ? new Date(lead.received_at) : null, String(via).slice(0, 20), scope.userId ?? null, lead.parent_lead_id ? String(lead.parent_lead_id).slice(0, 120) : null])).insertId;
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return { status: 'duplicate', lead_id: lead.lead_id };
      throw e;
    }
    // Review of #145 (orphan replies): a message in a conversation we already have becomes a note on that lead's
    // contact, no new deal. The conversation is found by its id (awx-<conversation id>) on the first message's row or
    // on any follow-up's parent_lead_id: so a follow-up that arrived before (or without) the first message created the
    // lead once, and every later message of that conversation, the first one included, attaches to it.
    const conversation = lead.kind === 'message_reply' ? lead.parent_lead_id : (/^awx-\d+$/.test(lead.lead_id) ? lead.lead_id : null);
    if (conversation) {
      const known = await db.all('SELECT contact_id, opportunity_id FROM crm_lsa_leads WHERE project_id=? AND id<>? AND (lead_id=? OR parent_lead_id=?) AND contact_id IS NOT NULL ORDER BY id LIMIT 20', [scope.projectId, rowId, conversation, conversation]);
      for (const parent of known) {
        const alive = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [parent.contact_id, scope.workspaceId, scope.projectId]);
        if (!alive) continue;
        await insertNote(db, scope, parent.contact_id, noteFor(lead), { note_type: 'general' });
        await db.run('UPDATE crm_lsa_leads SET contact_id=?, opportunity_id=? WHERE id=?', [parent.contact_id, parent.opportunity_id, rowId]);
        return { status: 'note', lead_id: lead.lead_id, contact_id: parent.contact_id, opportunity_id: parent.opportunity_id };
      }
    }
    const classified = classifyEmail(lead.email);
    const email = classified.email || null;
    let contact = await matchContact(db, scope, email, lead.phone);
    const contactCreated = !contact;
    if (!contact) {
      contact = await createContact(db, scope, { name: lead.name || fallbackName(lead), email, phone: lead.phone || '', source: LSA_SOURCE_NAME });
      if (lead.city || lead.zip) await db.run('UPDATE crm_contacts SET city=?, postal=? WHERE id=?', [String(lead.city || '').slice(0, 80), String(lead.zip || '').slice(0, 12), contact.id]);
    }
    if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scope, contact.id, classified, lead.email);
    await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, contact.id, LSA_TAG]);
    await db.run('INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, LSA_SOURCE_NAME]);
    const pipe = await journeyPipelineIn(db, scope);
    const stage = await db.get("SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step='new_lead' ORDER BY position, id LIMIT 1", [scope.workspaceId, pipe.id]);
    if (!stage) fail(409, 'The Customer journey has no New lead step');
    const title = (lead.job_type || (lead.kind === 'phone' ? 'Google LSA call' : 'Google LSA lead')).slice(0, 160);
    const deal = await createOpportunity(db, scope, { contact_id: contact.id, stage_id: stage.id, title, amount_cents: 0 });
    await insertNote(db, scope, contact.id, noteFor(lead), { note_type: lead.kind === 'phone' ? 'call' : 'general' });
    await activity(db, scope, 'lsa.imported', deal.id, `Google LSA ${KIND_WORDS[lead.kind]} imported (${via})`);
    await db.run('UPDATE crm_lsa_leads SET contact_id=?, opportunity_id=? WHERE id=?', [contact.id, deal.id, rowId]);
    return { status: 'created', lead_id: lead.lead_id, contact_id: contact.id, opportunity_id: deal.id, contact_created: contactCreated };
  }));
}

// Leads this project takes: with Customer IDs set, only those accounts' leads (a lead with no id is kept out).
export function forProject(leads, customerIds = []) {
  if (!customerIds.length) return { keep: leads, other_account: 0 };
  const keep = leads.filter(l => l.lsa_customer_id && customerIds.includes(l.lsa_customer_id));
  return { keep, other_account: leads.length - keep.length };
}

// Preview: counts only, nothing written. Duplicates = already imported into this project (or repeated in the input).
export async function previewLsaLeads(scope, leads, { customerIds = [] } = {}) {
  const { keep, other_account } = forProject(leads, customerIds);
  const ids = [...new Set(keep.map(l => l.lead_id))];
  const known = new Set();
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const rows = await q(`SELECT lead_id FROM crm_lsa_leads WHERE workspace_id=? AND project_id=? AND lead_id IN (${part.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...part]);
    for (const r of rows) known.add(r.lead_id);
  }
  const seen = new Set();
  const out = { total: leads.length, other_account, new: 0, duplicates: 0, by_kind: {}, with_phone: 0, with_email: 0, replies: 0 };
  for (const l of keep) {
    if (known.has(l.lead_id) || seen.has(l.lead_id)) { out.duplicates++; continue; }
    seen.add(l.lead_id);
    out.new++;
    out.by_kind[l.kind] = (out.by_kind[l.kind] || 0) + 1;
    if (l.phone) out.with_phone++;
    if (l.email) out.with_email++;
    if (l.kind === 'message_reply') out.replies++;
  }
  return out;
}

// Why a lead could not be imported, as a short fixed phrase: never the error text, which may quote the customer's email
// or phone. The CRM's own refusals carry a status; database errors a code.
export function failureReason(e) {
  if (e?.crm) return e.statusCode === 409 ? 'CRM refused it: conflicts with an existing record (409)' : `CRM refused it (${Number(e.statusCode) || 400})`;
  if (e?.code && /^ER_[A-Z0-9_]{1,60}$/.test(String(e.code))) return `database error ${e.code}`.slice(0, 120);
  return 'unexpected error';
}
// The failed lead keeps its dedupe row (lead id, kind, account, time; no name, phone, email or message) with the
// reason: the next sync skips it as already seen, and /crm/lsa lists it under "Needs attention". If the row cannot be
// written either (the database is down), the original error goes up and the sync does not move its cursor.
async function recordFailedLead(scope, lead, err, via) {
  const reason = failureReason(err);
  try {
    await q('INSERT IGNORE INTO crm_lsa_leads (workspace_id, project_id, lead_id, kind, lsa_customer_id, received_at, via, created_by, parent_lead_id, failed_reason) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, lead.lead_id, lead.kind, lead.lsa_customer_id || null, lead.received_at ? new Date(lead.received_at) : null, String(via).slice(0, 20), scope.userId ?? null, lead.parent_lead_id ? String(lead.parent_lead_id).slice(0, 120) : null, reason]);
  } catch { throw err; }
  console.warn(`[lsa] project ${Number(scope.projectId)}: 1 lead not imported (${reason})`);
  return { status: 'failed', lead_id: lead.lead_id, reason };
}
// "Needs attention" on /crm/lsa: the leads that could not be imported (ids and reasons only).
export async function failedLsaLeads(scope, { limit = 50 } = {}) {
  return q(`SELECT lead_id, kind, lsa_customer_id, received_at, failed_reason, created_at FROM crm_lsa_leads WHERE workspace_id=? AND project_id=? AND failed_reason IS NOT NULL ORDER BY id DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 50))}`, [scope.workspaceId, scope.projectId]);
}

// Import in time order (a conversation's first message before its replies). One transaction per lead.
export async function importLsaLeads(scope, leads, { via = 'import', customerIds = [] } = {}) {
  const { keep, other_account } = forProject(leads, customerIds);
  const order = { phone: 0, message: 0, booking: 0, message_reply: 1 };
  const sorted = [...keep].sort((a, b) => (order[a.kind] - order[b.kind]) || String(a.received_at || '').localeCompare(String(b.received_at || '')));
  const out = { created: 0, notes: 0, duplicates: 0, skipped: 0, failed: 0, other_account, contacts_created: 0, contacts_matched: 0 };
  for (const lead of sorted) {
    // Review of #145 (one bad lead stops the run): a lead that fails (a 409 from createContact, a missing journey
    // step, anything) is recorded and the import goes on with the next one.
    let r;
    try { r = await upsertLsaLead(scope, lead, { via }); } catch (e) { r = await recordFailedLead(scope, lead, e, via); }
    if (r.status === 'failed') out.failed++;
    else if (r.status === 'created') { out.created++; if (r.contact_created) out.contacts_created++; else out.contacts_matched++; }
    else if (r.status === 'note') out.notes++;
    else if (r.status === 'duplicate') out.duplicates++;
    else out.skipped++;
  }
  return out;
}

// ---------- Gmail sync ----------
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const b64 = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
// Gmail API message (format=full) -> parser input. messageId = the Gmail id (stable per mailbox).
export function gmailToInput(msg) {
  const headers = Object.fromEntries((msg?.payload?.headers || []).map(h => [String(h.name).toLowerCase(), h.value]));
  let text = ''; let html = '';
  const walk = (p) => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body?.data && !text) text = b64(p.body.data);
    else if (p.mimeType === 'text/html' && p.body?.data && !html) html = b64(p.body.data);
    for (const c of p.parts || []) walk(c);
  };
  walk(msg?.payload);
  // headers: every header in message order, for verifyLsaSender (Gmail's own Authentication-Results is the topmost).
  return { from: headers.from || '', subject: headers.subject || '', date: msg?.internalDate ? new Date(Number(msg.internalDate)).toISOString() : headers.date || null, messageId: msg?.id || null, text, html,
    headers: (msg?.payload?.headers || []).map(h => ({ name: String(h.name || ''), value: String(h.value || '') })) };
}

async function gmailGet(token, path, http) {
  const res = await http(`${GMAIL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Gmail API ${res.status}: ${json.error?.message || 'error'}`), { status: Number(res.status) || 0 });
  return json;
}

const OVERLAP_MS = 3600 * 1000; // each search starts one hour before the cursor (late delivery); seen ids skip the overlap
const LIST_PAGE = 500; // Gmail's largest page of message ids
const MAX_LIST_PAGES = 400; // 200,000 ids: a loop guard, not a cap any LSA mailbox reaches
const MAX_SEEN = 2000;

// One project's sync. A no-op (no network call) when LSA is off for the project, the project has no LSA Customer ID,
// or the Google connection lacks gmail.readonly. Review of #145:
//   * lost backlog: the search pages through every matching message (the first run: 60 days back), then reads them
//     oldest-first, at most maxMessages per run. The cursor (through_ms) moves only past messages it read and handled;
//     what is left, or a message Gmail failed to return, is read on the next run. Ids already handled inside the
//     one-hour overlap are remembered (seen) so the overlap is never fetched twice.
//   * spoofable sender: a message is parsed only when its real From address is one of Google's LSA senders and, when
//     Gmail recorded one, its Authentication-Results show dkim=pass for google.com. Anything else is dropped; only the
//     count is kept (no sender, no subject).
//   * one bad lead: importLsaLeads records a failed lead and goes on, so the cursor is always saved.
export async function syncLsaGmail(scope, { http = fetch, now = Date.now(), maxMessages = 200 } = {}) {
  const st = await lsaSettings(scope.workspaceId, scope.projectId);
  if (!st.enabled) return { skipped: 'off' };
  if (!st.customer_ids.length) { await saveSync(scope.workspaceId, scope.projectId, { last_run_at: new Date(now).toISOString(), last_result: 'needs_customer_id' }); return { skipped: 'needs_customer_id' }; }
  const c = await google.getConnector(scope.workspaceId).catch(() => null);
  if (!c?.refresh_token || !hasGmailScope(c)) { await saveSync(scope.workspaceId, scope.projectId, { last_run_at: new Date(now).toISOString(), last_result: 'needs_gmail' }); return { skipped: 'needs_gmail' }; }
  const token = await google.accessToken(scope.workspaceId, { http });
  if (!token) return { skipped: 'needs_gmail' };
  const through = Number(st.sync.through_ms) || 0;
  const seen = new Map((Array.isArray(st.sync.seen) ? st.sync.seen : []).filter(x => Array.isArray(x) && x.length === 2).map(([id, ms]) => [String(id), Number(ms) || 0]));
  const after = through ? `after:${Math.floor((through - OVERLAP_MS) / 1000)}` : 'newer_than:60d';
  const listed = []; let pageToken = ''; let pages = 0;
  try {
    do {
      const page = await gmailGet(token, `/messages?q=${encodeURIComponent(`${GMAIL_QUERY} ${after}`)}&maxResults=${LIST_PAGE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, http);
      for (const m of page.messages || []) if (m?.id) listed.push(String(m.id));
      pageToken = page.nextPageToken || '';
    } while (pageToken && ++pages < MAX_LIST_PAGES);
  } catch (e) {
    await saveSync(scope.workspaceId, scope.projectId, { last_run_at: new Date(now).toISOString(), last_result: `Gmail search failed (${String(e.message || 'error').slice(0, 80)}); nothing read, will retry` });
    return { error: 'gmail_list', emails: 0 };
  }
  // Gmail lists newest first: reverse for oldest-first, drop ids already handled.
  const queue = [...new Set(listed)].reverse().filter(id => !seen.has(id));
  const leads = []; let maxMs = through; let read = 0; let rejected = 0; let unreadable = 0; let stopped = null; let handled = 0;
  for (const id of queue.slice(0, Math.max(1, maxMessages))) {
    let msg;
    try { msg = await gmailGet(token, `/messages/${encodeURIComponent(id)}?format=full`, http); } catch (e) {
      // Deleted between the search and the read (404): gone for good, so it is passed over, not waited on.
      if (e.status === 404) { handled++; continue; }
      stopped = String(e.message || 'error').slice(0, 80); break;
    }
    read++;
    const ms = Number(msg?.internalDate) || 0;
    // Review of #147 (poison message): a message that cannot be read or parsed is dropped like a foreign one, never
    // thrown: a throw here would leave the cursor in place and the same message would stop every later run.
    try {
      const input = gmailToInput(msg);
      if (!verifyLsaSender(input)) rejected++;
      else { const lead = parseLsaEmail(input); if (lead) leads.push(lead); }
    } catch { unreadable++; }
    handled++;
    seen.set(id, ms);
    maxMs = Math.max(maxMs, ms);
  }
  // If this throws (the database is gone), nothing below runs: the cursor stays and the same mail is read again.
  const result = await importLsaLeads(scope, leads, { via: 'gmail', customerIds: st.customer_ids });
  const remaining = queue.length - handled;
  const keepSeen = [...seen].filter(([, ms]) => ms >= maxMs - OVERLAP_MS - 60000).sort((a, b) => b[1] - a[1]).slice(0, MAX_SEEN);
  if (rejected) console.warn(`[lsa] project ${Number(scope.projectId)}: ${rejected} email${rejected === 1 ? '' : 's'} not from Google's LSA senders dropped`);
  const parts = [`read ${read} emails, ${result.created} new leads, ${result.notes} replies, ${result.duplicates} already in`];
  if (result.failed) parts.push(`${result.failed} need attention`);
  if (rejected) parts.push(`${rejected} not from Google (dropped)`);
  if (unreadable) parts.push(`${unreadable} unreadable (dropped)`);
  if (remaining) parts.push(`${remaining} more next run`);
  await saveSync(scope.workspaceId, scope.projectId, { through_ms: maxMs, seen: keepSeen, last_run_at: new Date(now).toISOString(), last_result: `${parts.join(', ')}${stopped ? `; stopped early (${stopped}), will retry` : ''}` });
  return { emails: read, leads: leads.length, rejected_sender: rejected, unreadable, remaining, ...(stopped ? { error: 'gmail_get' } : {}), ...result };
}

registerJob(LSA_SYNC_JOB, async (job) => {
  const scope = { workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null };
  const r = await withAdvisoryLock(`lsa-sync:${scope.projectId}`, () => syncLsaGmail(scope), { waitSeconds: 0 });
  return { done: true, result: r.acquired ? r.value : { skipped: 'busy' } };
});

// Scheduler (src/worker.js, once a minute): one deduped job per enabled project every 15 minutes. A project whose
// workspace has no gmail.readonly grant, or that has no LSA Customer ID of its own, is not queued at all.
export async function ensureLsaSyncJobs({ now = Date.now() } = {}) {
  const rows = await q("SELECT workspace_id, k FROM field_workspace_kv WHERE k LIKE 'lsa.project.%' AND v='1'").catch(() => []);
  let queued = 0;
  for (const r of rows) {
    const projectId = Number(String(r.k).split('.').pop());
    if (!projectId || !await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [projectId, r.workspace_id])) continue;
    if (await gmailState(r.workspace_id) !== 'ready') continue;
    const st = await lsaSettings(r.workspace_id, projectId);
    if (!st.customer_ids.length) continue; // one LSA account = one project: no Customer ID, no sync (review of #145)
    const last = st.sync.queued_at ? Date.parse(st.sync.queued_at) : 0;
    if (last && now - last < SYNC_MINUTES * 60000) continue;
    await enqueue(LSA_SYNC_JOB, { key: `lsa:${projectId}`, projectId }, { workspaceId: r.workspace_id, dedupe: true });
    await saveSync(r.workspace_id, projectId, { queued_at: new Date(now).toISOString() });
    queued++;
  }
  return queued;
}
export async function queueLsaSyncNow(scope) {
  return enqueue(LSA_SYNC_JOB, { key: `lsa:${scope.projectId}`, projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
}
