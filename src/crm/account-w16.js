// src/crm/account-w16.js — W1.6 account settings: the three account switches (D-A1-102), a person's own email signature (D-A1-121), in-app
// feedback with a screenshot (D-A1-133) and flagged sample data (D-A1-038). Each function takes a scope { workspaceId, projectId, userId } from the
// signed-in session. Who may change what is checked here, in the function every path calls, from the database (never the request's role field).
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { assertManager } from './access-w15.js';

// ---------------------------------------------------------------- D-A1-102 account switches
export const TOGGLES = {
  merge_facebook_by_name: { label: 'Merge Facebook contacts by name', help: 'A new Facebook commenter with the same full name as exactly one existing contact is added to that contact instead of creating another.' },
  disable_contact_timezone: { label: 'Do not use the contact time zone', help: 'Quiet hours and send windows follow the workspace time zone, not the time zone saved on each contact.' },
  bot_detection: { label: 'Bot detection for email opens and clicks', help: 'Opens and clicks from security scanners and mail-privacy robots are not counted and do not start workflows.' },
};
const kvKey = (k) => `account.${k}`;
export async function getToggles(workspaceId, db = null) {
  const rows = await (db ? db.all : q)("SELECT k, v FROM field_workspace_kv WHERE workspace_id=? AND k LIKE 'account.%'", [workspaceId]).catch(() => []);
  const on = new Map(rows.map((r) => [r.k, r.v === '1']));
  return Object.fromEntries(Object.keys(TOGGLES).map((k) => [k, on.get(kvKey(k)) === true]));
}
// input: { merge_facebook_by_name: '1' | '0' | true | false, ... }. Only the names sent change. Owner or admin.
export async function saveToggles(scope, input) {
  await assertManager(scope, 'change the account switches');
  const changes = Object.keys(TOGGLES).filter((k) => input[k] !== undefined);
  if (!changes.length) fail(400, 'Choose a switch to change');
  return tx(async (db) => {
    await assertManager(scope, 'change the account switches', db);
    for (const k of changes) {
      const raw = Array.isArray(input[k]) ? input[k][input[k].length - 1] : input[k]; // a checkbox form sends the hidden 0 and then the ticked 1
      const on = ['1', 'true', 'on', true, 1].includes(raw);
      await db.run('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [scope.workspaceId, kvKey(k), on ? '1' : '0']);
      await activity(db, scope, 'settings.account_switch', null, `${TOGGLES[k].label}: ${on ? 'on' : 'off'}`);
    }
    return getToggles(scope.workspaceId, db);
  });
}
// The time zone quiet hours are judged in: the contact's own when it is valid and the switch is off, otherwise the workspace's.
export const zoneFor = (contactZone, toggles, workspaceZone, valid) => (!toggles.disable_contact_timezone && valid(contactZone) ? contactZone : workspaceZone);
// Bot detection: a known scanner or mail-privacy agent, or a "click" that lands within three seconds of the send (a scanner opening the mail).
const BOT_AGENT = /(bot|crawler|spider|scanner|preview|headlesschrome|python-requests|curl\/|wget|go-http-client|java\/|okhttp|libwww|googleimageproxy|barracuda|proofpoint|mimecast|symantec|trendmicro|forcepoint|sophos|safelinks|appleimageproxy|yahoomailproxy)/i;
export function looksLikeBot({ userAgent = '', sentAt = null, now = Date.now() } = {}) {
  if (!String(userAgent).trim() || BOT_AGENT.test(String(userAgent))) return true;
  if (sentAt && now - new Date(sentAt).getTime() < 3000) return true;
  return false;
}

// ---------------------------------------------------------------- D-A1-121 personal email signature
export const SIGNATURE_MODES = { all: 'New emails and replies', new: 'New emails only', reply: 'Replies only', off: 'Never add it' };
export async function readSignature(scope, userId = scope.userId) {
  const r = await one('SELECT body, mode, updated_at FROM user_email_signatures WHERE workspace_id=? AND user_id=?', [scope.workspaceId, Number(userId)]);
  return r ? { body: r.body, mode: r.mode, updated_at: r.updated_at } : { body: '', mode: 'all', updated_at: null };
}
// A person sets their own signature, never another person's: the user comes from the session.
export async function saveSignature(scope, input) {
  if (scope.userId == null) fail(403, 'Sign in to save your signature');
  const body = str(input.body, { max: 1500, label: 'Signature' });
  const mode = input.mode === undefined ? 'all' : String(input.mode);
  if (!(mode in SIGNATURE_MODES)) fail(400, `Choose ${Object.keys(SIGNATURE_MODES).join(', ')}`);
  if (/<\s*script|javascript:/i.test(body)) fail(400, 'A signature is plain text');
  await q('INSERT INTO user_email_signatures (user_id, workspace_id, body, mode) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE body=VALUES(body), mode=VALUES(mode), workspace_id=VALUES(workspace_id)', [scope.userId, scope.workspaceId, body, mode]);
  return { body, mode };
}
// Appends the signature of scope.userId to a new email draft's text. `isReply`: the thread already has a message from the contact.
// Nothing is added for a draft with no author (a workflow), when the mode excludes this kind of email, or when it is already there.
export async function withSignature(db, scope, text, { isReply = false } = {}) {
  if (scope.userId == null) return text;
  const s = await db.get('SELECT body, mode FROM user_email_signatures WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
  if (!s || !String(s.body).trim() || s.mode === 'off' || (s.mode === 'new' && isReply) || (s.mode === 'reply' && !isReply)) return text;
  if (String(text).includes(String(s.body).trim())) return text;
  return `${String(text).replace(/\s+$/, '')}\n\n-- \n${String(s.body).trim()}`.slice(0, 12000);
}

// ---------------------------------------------------------------- D-A1-133 feedback and bug reports
// Stored only in our own database. Nothing is sent to an outside service, and nothing is emailed.
export const FEEDBACK_KINDS = ['bug', 'idea', 'question'];
const MAX_SHOT = 2 * 1024 * 1024;
const MAGIC = [['image/png', Buffer.from('89504e47', 'hex')], ['image/jpeg', Buffer.from('ffd8ff', 'hex')]];
export function parseScreenshot(dataUrlOrBase64) {
  if (dataUrlOrBase64 == null || dataUrlOrBase64 === '') return null;
  const s = String(dataUrlOrBase64);
  const b64 = s.replace(/^data:image\/(?:png|jpeg);base64,/i, '');
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) fail(400, 'The screenshot is not a valid image');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > MAX_SHOT) fail(400, 'The screenshot is too large (2 MB at most)');
  const hit = MAGIC.find(([, m]) => buf.subarray(0, m.length).equals(m));
  if (!hit) fail(400, 'The screenshot must be a PNG or JPEG image');
  return { buf, type: hit[0] };
}
export async function submitFeedback(scope, input, { userAgent = '' } = {}) {
  if (scope.userId == null) fail(403, 'Sign in to send feedback');
  const kind = input.kind === undefined ? 'bug' : String(input.kind);
  if (!FEEDBACK_KINDS.includes(kind)) fail(400, `Choose ${FEEDBACK_KINDS.join(', ')}`);
  const message = str(input.message, { max: 4000, min: 3, label: 'Message' });
  const page = str(input.page_url, { max: 500, label: 'Page' });
  const shot = parseScreenshot(input.screenshot);
  const r = await q('INSERT INTO app_feedback (workspace_id, user_id, kind, message, page_url, user_agent, screenshot, screenshot_type) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.userId, kind, message, page, String(userAgent).slice(0, 300), shot?.buf ?? null, shot?.type ?? null]);
  return { id: Number(r.insertId), has_screenshot: !!shot };
}
// The workspace's owner and admins read the reports; anyone else sees only their own.
export async function listFeedback(scope) {
  const r = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  const all = r && ['owner', 'admin'].includes(r.role);
  const rows = await q(`SELECT f.id, f.kind, f.message, f.page_url, f.status, f.created_at, f.user_id, u.email AS user_email, (f.screenshot IS NOT NULL) AS has_screenshot
    FROM app_feedback f LEFT JOIN users u ON u.id=f.user_id WHERE f.workspace_id=?${all ? '' : ' AND f.user_id=?'} ORDER BY f.id DESC LIMIT 200`, all ? [scope.workspaceId] : [scope.workspaceId, scope.userId]);
  return rows.map((f) => ({ ...f, id: Number(f.id), has_screenshot: !!Number(f.has_screenshot) }));
}
export async function readFeedbackShot(scope, id) {
  const r = await one('SELECT f.user_id, f.screenshot, f.screenshot_type FROM app_feedback f WHERE f.id=? AND f.workspace_id=?', [idOf(id, 'Report'), scope.workspaceId]);
  if (!r || !r.screenshot) fail(404, 'Screenshot not found');
  const me = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!me || (!['owner', 'admin'].includes(me.role) && Number(r.user_id) !== Number(scope.userId))) fail(404, 'Screenshot not found');
  return { buffer: r.screenshot, type: r.screenshot_type };
}
export async function setFeedbackStatus(scope, input) {
  await assertManager(scope, 'update a report');
  const status = ['new', 'seen', 'done'].includes(input.status) ? input.status : fail(400, 'Choose new, seen or done');
  const r = await q('UPDATE app_feedback SET status=? WHERE id=? AND workspace_id=?', [status, idOf(input.id, 'Report'), scope.workspaceId]);
  if (!r.affectedRows) fail(404, 'Report not found');
  return { status };
}

// ---------------------------------------------------------------- D-A1-038 sample data
// A few clearly marked records so a new workspace is not empty: every name starts with "Sample", every address is @example.com, every phone is
// a 555-01xx number, and every row carries is_sample=1. Nothing here raises a workflow event, drafts or sends a message, and messaging.js refuses
// to send to a sample contact (eligibility). One click removes everything attached to the sample contacts.
const SAMPLE_PEOPLE = [
  ['Sample - Jordan Rivera', 'sample.jordan@example.com', '+1 555 010 0101'],
  ['Sample - Casey Morgan', 'sample.casey@example.com', '+1 555 010 0102'],
  ['Sample - Riley Hart', 'sample.riley@example.com', '+1 555 010 0103'],
  ['Sample - Avery Lane', 'sample.avery@example.com', '+1 555 010 0104'],
];
export async function sampleStatus(scope) {
  const n = async (t) => Number((await one(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id=? AND project_id=? AND is_sample=1`, [scope.workspaceId, scope.projectId])).n);
  const [contacts, companies, deals, tasks] = await Promise.all([n('crm_contacts'), n('crm_companies'), n('crm_opportunities'), n('crm_tasks')]);
  return { present: contacts + companies + deals + tasks > 0, contacts, companies, deals, tasks };
}
export async function addSampleData(scope) {
  await assertManager(scope, 'add sample data');
  return tx(async (db) => {
    await assertManager(scope, 'add sample data', db);
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND project_id=? AND is_sample=1', [scope.workspaceId, scope.projectId])).n)) fail(409, 'Sample data is already here. Remove it first to add it again.');
    const stage = await db.get('SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.workspace_id=? AND p.project_id=? ORDER BY p.id, s.position, s.id LIMIT 1', [scope.workspaceId, scope.projectId]).catch(() => null);
    if (!stage) fail(409, 'Add a pipeline first (Opportunities), then sample deals can be placed in it.');
    const co = await db.run("INSERT INTO crm_companies (workspace_id, project_id, name, domain, is_sample) VALUES (?,?,?,?,1)", [scope.workspaceId, scope.projectId, 'Sample - Maple Street Properties', 'example.com']);
    const ids = [];
    for (const [name, email, phone] of SAMPLE_PEOPLE) {
      const c = await db.run("INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source, company_id, is_sample) VALUES (?,?,?,?,?,?,?,1)", [scope.workspaceId, scope.projectId, name, email, phone, 'sample', ids.length < 2 ? co.insertId : null]);
      ids.push(Number(c.insertId));
      await db.run('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,?,?)', [scope.workspaceId, c.insertId, 'Sample note. Remove the sample data from Settings > Company when you are done looking around.', scope.userId ?? null]);
    }
    for (const [i, title] of ['Sample - Roof inspection', 'Sample - Gutter repair', 'Sample - Storm check'].entries()) {
      await db.run("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, is_sample) VALUES (?,?,?,?,?,?,1)", [scope.workspaceId, scope.projectId, ids[i], stage.id, title, 120000 + i * 35000]);
    }
    for (const [i, title] of ['Sample - Call back about the estimate', 'Sample - Send the photos', 'Sample - Book the follow-up visit'].entries()) {
      await db.run("INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, is_sample) VALUES (?,?,?,?,DATE_ADD(NOW(), INTERVAL ? DAY),1)", [scope.workspaceId, scope.projectId, ids[i], title, i + 1]);
    }
    await activity(db, scope, 'sample.added', null, `${ids.length} contacts, 1 company, 3 deals, 3 tasks`);
    return { contacts: ids.length, companies: 1, deals: 3, tasks: 3 };
  });
}
export async function removeSampleData(scope) {
  await assertManager(scope, 'remove sample data');
  return tx(async (db) => {
    await assertManager(scope, 'remove sample data', db);
    const ids = (await db.all('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND is_sample=1 FOR UPDATE', [scope.workspaceId, scope.projectId])).map((r) => Number(r.id));
    let removed = ids.length;
    for (const t of ['crm_opportunities', 'crm_tasks', 'crm_companies']) removed += Number((await db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id=? AND project_id=? AND is_sample=1`, [scope.workspaceId, scope.projectId])).n);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const convs = (await db.all(`SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...ids])).map((r) => Number(r.id));
      if (convs.length) await db.run(`DELETE FROM crm_messages WHERE workspace_id=? AND conversation_id IN (${convs.map(() => '?').join(',')})`, [scope.workspaceId, ...convs]);
      const tables = await db.all("SELECT DISTINCT table_name AS t FROM information_schema.columns WHERE table_schema=DATABASE() AND column_name='contact_id' AND table_name IN (SELECT table_name FROM information_schema.columns WHERE table_schema=DATABASE() AND column_name='workspace_id') AND table_name NOT IN ('crm_contacts')");
      for (const { t } of tables) {
        const hasProject = (await db.get("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name='project_id'", [t])).n > 0;
        await db.run(`DELETE FROM \`${t}\` WHERE workspace_id=?${hasProject ? ' AND project_id=?' : ''} AND contact_id IN (${ph})`, [scope.workspaceId, ...(hasProject ? [scope.projectId] : []), ...ids]);
      }
    }
    for (const t of ['crm_opportunities', 'crm_tasks']) await db.run(`DELETE FROM ${t} WHERE workspace_id=? AND project_id=? AND is_sample=1`, [scope.workspaceId, scope.projectId]);
    if (ids.length) await db.run('DELETE FROM crm_contacts WHERE workspace_id=? AND project_id=? AND is_sample=1', [scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_companies WHERE workspace_id=? AND project_id=? AND is_sample=1', [scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'sample.removed', null, `${removed} sample records removed`);
    return { removed };
  });
}
