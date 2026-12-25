// GHL parity Batch R1 (W4.3/W4.4/W4.5/W4.6 workflow rows, 2026-11-30): the pieces the workflow engine gains in this
// batch. Everything here is inert until its own default-off CRM_* flag is on (src/config.js crm.workflow*), and every
// send-shaped path still passes the existing gates (CRM_SEND_ENABLED, the social DM gates, the Meta gate), so with
// those closed a step records a blocked draft and sends nothing — the tests assert exactly that.
//
//   D-A3-001/002  several triggers on one workflow, each with its own filters and start step (migration 532 index)
//   D-A3-003/004  a parallel branch starts a child run; a test run follows the branch's default path instead
//   D-A3-009/006  the free canvas: step and sticky positions are kept, Tidy up lays the steps out on a grid
//   D-A3-035      'in smart list / not in smart list' in If/Else, Router and the condition wait
//   GHL-407       the smart-list test as a trigger filter, beside a contact-field filter group
//   D-A3-061      files on the workflow Send Email step + 'Send test to me'
//   D-A3-062      the Send SMS media field also takes media-library files (media:<id>)
//   GHL-548       the Custom Webhook step retries a failed request and can use a saved credential
//   GHL-536/537   Messenger / Instagram DM steps get real executors (through the DM machinery and its gates)
//   GHL-543/544   interactive Messenger / Instagram steps: buttons and quick replies the run then waits on
//   GHL-545       Reply in Comments gets a real executor (through the Meta gate)
//   D-A3-048      the comment recipes gain the interactive and reply-in-comments steps
//   D-A3-060      the Call step gains voicemail detection and a routing choice
//   D-A3-052      a Verify Email step (the repo's own address checks; a paid vendor hook stays stubbed and off)
//   D-A3-055      a Generate Marketing Audit Report step (queues the site audit, writes link + score back)
//   D-A3-065      the Google Sheets step gains append many / update many / look up many / delete row
//   GHL-403       per-workflow time zone, sender name/address/number, mark the conversation read
//   GHL-401       per-workflow message counts for the last 30 days (sent/delivered/opened/clicked/replied)
//   D-A3-051      router rule values may use merge fields; a rule may carry a third check
// GHL-387 is the umbrella row over D-A3-001/002/003/004/006/009 and carries no code of its own.
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { validateAddress } from './email-rules.js';
import { readSmartList, queryContacts } from './depth.js';
import { putBytes } from '../field/files.js';

export const r1On = (key) => config.crm?.[key] === true;
const txt = (v, n = 200) => String(v ?? '').slice(0, n);

// ---------- D-A3-001/002: several triggers ----------
// The primary trigger stays on def.trigger (type + filters + start step = the first step), exactly as before this
// batch. Extra triggers live on def.triggers: [{ name, type, filters, start_step }], at most 4 extra.
export const MAX_EXTRA_TRIGGERS = 4;
export function cleanTriggers(def, stepIds, { kept = false } = {}) {
  const raw = Array.isArray(def?.triggers) ? def.triggers : [];
  const out = [];
  for (const t of raw.slice(0, MAX_EXTRA_TRIGGERS)) {
    if (!t || typeof t !== 'object') continue;
    const type = txt(t.type, 48).trim();
    if (!/^[a-z0-9_.-]+$/i.test(type)) continue;
    const filters = {};
    if (t.filters && typeof t.filters === 'object') for (const [k, v] of Object.entries(t.filters)) {
      const key = txt(k, 40).trim(); if (!key) continue;
      filters[key] = Array.isArray(v) ? v.map((x) => txt(x, 120)).slice(0, 10) : txt(v, 300);
    }
    const start = txt(t.start_step, 40).trim();
    out.push({ name: txt(t.name, 60).trim(), type, filters, start_step: start && stepIds.has(start) ? start : '' });
  }
  // Flag off: a stored list is kept untouched (the kept-sets rule), a new one is dropped.
  if (!r1On('workflowMultiTriggers')) return kept && raw.length ? raw : (out.length && kept ? raw : []);
  return out;
}
export const triggerEntries = (def) => {
  const list = [{ name: '', type: def?.trigger?.type || '', filters: def?.trigger?.filters || {}, start_step: '' }];
  if (r1On('workflowMultiTriggers')) for (const t of (Array.isArray(def?.triggers) ? def.triggers : [])) list.push(t);
  return list;
};
// At publish: one index row per distinct trigger type of the definition (migration 532), replacing the last publish's.
export async function indexWorkflowTriggers(db, scope, workflowId, def) {
  await db.run('DELETE FROM crm_workflow_trigger_index WHERE workflow_id=? AND workspace_id=?', [workflowId, scope.workspaceId]);
  const types = [...new Set(triggerEntries(def).map((t) => t.type).filter(Boolean))];
  for (const type of types) await db.run('INSERT IGNORE INTO crm_workflow_trigger_index (workspace_id, project_id, workflow_id, trigger_type) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, workflowId, type]);
  return types.length;
}

// ---------- D-A3-003/004: parallel branches ----------
// A step whose config says parallel: 'yes' is a branch point: the steps after it (its `next`) are the shared path, the
// detached chain starting at config.branch_to runs beside it in a child run, and config.default_to names the step a
// TEST run follows instead (a test run never spawns children).
export const isBranchStep = (step) => r1On('workflowParallelBranches') && step?.config?.parallel === 'yes' && !!txt(step.config.branch_to, 40).trim();
export const branchChildKey = (runId, stepId) => `b:${runId}:${stepId}`;

// ---------- D-A3-009/006: the free canvas ----------
export function cleanPosition(v) {
  if (!v || typeof v !== 'object') return null;
  const x = Math.round(Number(v.x)); const y = Math.round(Number(v.y));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.min(4000, Math.max(0, x)), y: Math.min(4000, Math.max(0, y)) };
}
// Tidy up: a plain grid in step order, three across. Deterministic, so a test can pin it.
export function tidyLayout(steps) {
  const out = {};
  (Array.isArray(steps) ? steps : []).forEach((s, i) => { out[s.id] = { x: 40 + (i % 3) * 300, y: 40 + Math.floor(i / 3) * 160 }; });
  return out;
}

// ---------- D-A3-035 / GHL-407: the smart-list test ----------
// One contact against one list: the list's own filters with the contact pinned by id (the same ids filter the smart
// list query itself honours), so the answer is the list's real membership, not a re-implementation of its rules.
export async function contactInSmartList(scope, contactId, listId) {
  const list = await readSmartList(scope, Number(listId) || 0).catch(() => null);
  if (!list) return { known: false, member: false };
  const res = await queryContacts(scope, { ...(list.filters || {}), ids: [Number(contactId)] }, { limit: 1 });
  return { known: true, member: Number(res?.total || 0) > 0 };
}

// ---------- D-A3-061: email attachments on the step ----------
// One per line: an https link (checked like a text attachment when the mail goes out) or media:<id> for a file in the
// project's media library. Returns { list: [{kind:'url',url} | {kind:'media',id}], error }.
export function parseAttachments(text) {
  const lines = String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean).slice(0, 5);
  const list = [];
  for (const line of lines) {
    const m = /^media:(\d+)$/.exec(line);
    if (m && Number(m[1]) > 0) { list.push({ kind: 'media', id: Number(m[1]) }); continue; }
    if (/^https:\/\/[^\s"'<>]{1,500}$/.test(line)) { list.push({ kind: 'url', url: line }); continue; }
    return { list: [], error: `Attachment "${line.slice(0, 60)}" is not an https link or a media file (media:<id>)` };
  }
  return { list, error: '' };
}

// Download one https attachment for a workflow email (the URL is the workflow author's own config, like the Custom
// Webhook step's own URL). https only, no credentials in the URL, no redirects, 10 MB and 10 seconds at most.
export async function downloadUrlAttachment(url, { fetchFn = fetch, maxBytes = 10 * 1024 * 1024 } = {}) {
  let u; try { u = new URL(String(url)); } catch { return { error: 'The attachment link is not a link' }; }
  if (u.protocol !== 'https:' || u.username || u.password) return { error: 'An attachment link must be https with no sign-in in it' };
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetchFn(u.toString(), { redirect: 'manual', signal: ctl.signal });
    if (!res.ok) return { error: `The attachment link answered ${res.status}` };
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > maxBytes) return { error: 'The attachment is over 10 MB' };
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) return { error: 'The attachment is over 10 MB' };
    if (!buffer.length) return { error: 'The attachment link returned an empty file' };
    const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'attachment').slice(0, 120) || 'attachment';
    return { name, mime: String(res.headers.get('content-type') || 'application/octet-stream').split(';')[0].slice(0, 100), buffer };
  } catch (e) { return { error: `The attachment could not be downloaded (${String(e.message || e).slice(0, 80)})` }; } finally { clearTimeout(timer); }
}
// Put the step's attachments on the drafted (or queued) message: library files are copied from the library's stored
// bytes; links are downloaded once and stored. email-out reads crm_message_files when the mail goes out.
export async function attachEmailFiles(db, scope, messageId, attachments, { fetchFn } = {}) {
  let attached = 0;
  for (const a of attachments || []) {
    if (a.kind === 'media') {
      const f = await db.get('SELECT filename, mime, bytes, storage_key FROM crm_media WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [a.id, scope.workspaceId, scope.projectId]);
      if (!f) return { attached, error: `Media file ${a.id} was not found in this project's library` };
      await db.run("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel, created_by) VALUES (?,?,?,?,?,?,?,'ready','email',?)",
        [scope.workspaceId, scope.projectId, messageId, f.filename, f.mime, f.bytes, f.storage_key, scope.userId ?? null]);
      attached++;
    } else {
      const d = await downloadUrlAttachment(a.url, { fetchFn });
      if (d.error) return { attached, error: d.error };
      const stored = await putBytes(scope, d.buffer);
      await db.run("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel, created_by) VALUES (?,?,?,?,?,?,?,'ready','email',?)",
        [scope.workspaceId, scope.projectId, messageId, d.name, d.mime, stored.size_bytes, stored.storage_key, scope.userId ?? null]);
      attached++;
    }
  }
  return { attached, error: '' };
}

// ---------- D-A3-062: media-library files in the text media field ----------
// Entries are plain https links (as before) or media:<id>. A library file is checked here, when the text is drafted:
// it must be in this project, a JPEG/PNG/GIF and at most 5 MB — the same rules the send applies to a link.
export const SMS_MEDIA_MIMES = ['image/jpeg', 'image/png', 'image/gif'];
export async function checkMediaEntries(db, scope, entries) {
  const out = [];
  for (const e of entries || []) {
    if (!/^media:\d+$/.test(String(e))) { out.push(String(e)); continue; }
    const id = Number(String(e).slice(6));
    const f = await db.get('SELECT id, mime, bytes FROM crm_media WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
    if (!f) return { list: [], error: `Media file ${id} was not found in this project's library` };
    if (!SMS_MEDIA_MIMES.includes(String(f.mime || '').toLowerCase())) return { list: [], error: `Media file ${id} is not a JPEG, PNG or GIF` };
    if (Number(f.bytes) > 5 * 1024 * 1024) return { list: [], error: `Media file ${id} is over 5 MB` };
    out.push(`media:${id}`);
  }
  return { list: out, error: '' };
}

// ---------- GHL-548: saved credentials for the Custom Webhook step ----------
export const CRED_KINDS = ['bearer', 'basic', 'apikey'];
export function credentialMask(kind, secret) {
  const s = String(secret || '');
  if (kind === 'basic') { const user = s.split(':')[0] || ''; return `${user.slice(0, 20)}:••••`; }
  return s.length > 4 ? `••••${s.slice(-4)}` : '••••';
}
export function credentialHeader(kind, secret, headerName = '') {
  const s = String(secret || '');
  if (kind === 'bearer') return { name: 'Authorization', value: `Bearer ${s}` };
  if (kind === 'basic') return { name: 'Authorization', value: `Basic ${Buffer.from(s, 'utf8').toString('base64')}` };
  return { name: txt(headerName, 60).trim() || 'X-API-Key', value: s };
}
export async function saveCredential(db, scope, input = {}) {
  const name = txt(input.name, 80).trim();
  const kind = CRED_KINDS.includes(input.kind) ? input.kind : '';
  const secret = String(input.secret || '');
  if (!name) return { error: 'Give the credential a name' };
  if (!kind) return { error: 'Pick the credential kind: bearer, basic or API key' };
  if (!secret) return { error: 'Type the secret value' };
  if (kind === 'basic' && !secret.includes(':')) return { error: 'A basic credential is typed as user:password' };
  const sealed = JSON.stringify(seal(secret, `crm-wf-cred:${scope.workspaceId}:${scope.projectId}`)); // seal() returns the envelope object; the column stores its JSON, like every other seal() caller
  const mask = credentialMask(kind, secret);
  await db.run(`INSERT INTO crm_workflow_credentials (workspace_id, project_id, name, kind, sealed, mask, created_by) VALUES (?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE kind=VALUES(kind), sealed=VALUES(sealed), mask=VALUES(mask)`,
    [scope.workspaceId, scope.projectId, name, kind, sealed, mask, scope.userId ?? null]);
  return { ok: true, name, kind, mask };
}
export async function listCredentials(db, scope) {
  const rows = await db.all('SELECT id, name, kind, mask FROM crm_workflow_credentials WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, mask: r.mask })); // the secret itself never leaves
}
export async function credentialForStep(db, scope, id) {
  const row = await db.get('SELECT * FROM crm_workflow_credentials WHERE id=? AND workspace_id=? AND project_id=?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!row) return null;
  const secret = unseal(row.sealed, `crm-wf-cred:${scope.workspaceId}:${scope.projectId}`);
  return secret == null ? null : { id: row.id, name: row.name, kind: row.kind, secret };
}

// ---------- GHL-543/544: interactive message buttons ----------
// One per line: Label | button id | go-to step. The id defaults to a slug of the label; the step is where the run
// goes when that button is tapped (empty = carry on). Returns { options: [{title, payload}], targets: {payload: step} }.
export function parseInteractiveButtons(text) {
  const options = []; const targets = {};
  for (const line of String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 3)) {
    const [labelRaw, idRaw, stepRaw] = line.split('|').map((s) => (s || '').trim());
    const title = (labelRaw || '').slice(0, 20);
    if (!title) continue;
    const payload = (idRaw || title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')).slice(0, 60) || 'choice';
    options.push({ title, payload });
    if (stepRaw) targets[payload] = stepRaw.slice(0, 40);
  }
  return { options, targets };
}

// ---------- GHL-401: per-workflow message counts ----------
// From the messages this workflow's runs sent (workflow_run_id is stamped on them while this flag is on; the stop-on-
// reply link stamps them too). Replied = an inbound message in the same conversation after the outbound one.
export async function workflowMessageStats(db, scope, workflowId) {
  const row = await db.get(`SELECT
      COUNT(*) AS sent,
      SUM(CASE WHEN m.status IN ('sent','delivered') THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN m.opened_at IS NOT NULL THEN 1 ELSE 0 END) AS opened,
      SUM(CASE WHEN m.clicked_at IS NOT NULL THEN 1 ELSE 0 END) AS clicked,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM crm_messages r WHERE r.conversation_id=m.conversation_id AND r.direction='inbound' AND r.id>m.id) THEN 1 ELSE 0 END) AS replied
    FROM crm_messages m JOIN crm_workflow_runs run ON run.id=m.workflow_run_id
    WHERE run.workflow_id=? AND run.workspace_id=? AND run.project_id=? AND m.direction='outbound' AND m.created_at >= NOW() - INTERVAL 30 DAY`,
    [Number(workflowId) || 0, scope.workspaceId, scope.projectId]);
  const n = (v) => Number(v || 0);
  return { sent: n(row?.sent), delivered: n(row?.delivered), opened: n(row?.opened), clicked: n(row?.clicked), replied: n(row?.replied) };
}

// ---------- D-A3-052: Verify Email ----------
// The repo's own checks (syntax, domain shape, disposable and role addresses). A paid vendor could deepen it later;
// that hook is a stub that stays off — the step never calls out.
export async function verifyEmailVerdict(address) {
  const addr = String(address || '').trim();
  if (!addr) return { verdict: 'missing', reason: 'The contact has no email address' };
  const v = await validateAddress(addr); // no MX lookup: the step never calls out
  if (v.result === 'valid') return { verdict: 'valid', reason: '' };
  if (v.result === 'risky') return { verdict: 'risky', reason: v.reason || 'The address looks risky' };
  return { verdict: 'invalid', reason: v.reason || 'The address failed the checks' };
}

// ---------- D-A3-051: router rules with merge values and a third check ----------
// Rules are read from the step config as r<n>_field/_op/_value (+ _field2.. and _join/_join2), the same flat shape the
// two-check rules use today. The third check is honoured only while CRM_WORKFLOW_ROUTER_MERGE is on; while off it is
// kept in the saved config but not matched (the kept-sets rule).
export function routerRuleChecks(cfg, n) {
  const checks = [];
  for (let i = 1; i <= 3; i++) {
    const suf = i === 1 ? '' : String(i);
    const field = txt(cfg[`r${n}_field${suf}`], 60).trim();
    if (!field) continue;
    checks.push({ field, op: txt(cfg[`r${n}_op${suf}`], 20).trim() || 'is', value: txt(cfg[`r${n}_value${suf}`], 300), join: i === 1 ? '' : (txt(cfg[`r${n}_join${i}`], 4).trim() === 'or' ? 'or' : 'and') });
  }
  return r1On('workflowRouterMerge') ? checks : checks.slice(0, 2);
}
