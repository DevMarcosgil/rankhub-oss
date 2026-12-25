// WhatsApp over Meta's Cloud API (GHL parity GHL-030 connect a WhatsApp Business number, GHL-031/546 templates, S-399 the
// Settings > WhatsApp quick start; 2026-10-31). Before this, "whatsapp" was only Twilio's WhatsApp sender behind the Phone
// System. Now a project can connect its own Meta WhatsApp Business account (phone number ID, WABA ID, a system-user access
// token, the app secret for webhook signatures); the inbox then sends and receives through Meta instead of Twilio.
//
// What stays the same: a WhatsApp message is a row in crm_messages on a crm_conversations thread (channel 'whatsapp'), it is a
// draft until every gate is open (CRM_WHATSAPP_ENABLED=1 for the operator, CRM_SEND_ENABLED=1, the workspace's "WhatsApp live"
// switch, consent / do-not-disturb, quiet hours, the daily cap: all in src/crm/phone/messages.js deliverText), and a blocked draft
// keeps its plain reason. Meta's own rule is added: a free-form text goes only within 24 hours of the contact's last message;
// outside that window the draft needs an approved template (wa_template on the row).
//
// Secrets: the access token and app secret are sealed into project_connections (kind 'whatsapp', src/vault.js) and never
// rendered or logged. The non-secret part (ids, verified name, the webhook token) lives in crm_whatsapp_settings.
// Inbound: Meta POSTs to /hooks/whatsapp/<32 hex token> signed with the app secret (X-Hub-Signature-256); the GET handshake
// echoes hub.challenge when hub.verify_token is that token (src/routes/whatsapp-hooks.js).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { tx, activity, fail } from './store.js';
import { emitEvent } from './events.js';
import { touch, notifyReceived } from './messaging.js';
import { findOrCreateByPhone, conversationFor, applyKeyword } from './phone/messages.js';
import { switches } from './phone/store.js';
import * as R from './phone/rules.js';
import { messageBody } from './wa-rules-w24.js';

export const GRAPH = 'https://graph.facebook.com/v21.0';
export const TOKEN = /^[a-f0-9]{32}$/;
export const MAX_BODY = 262144; // Meta batches changes; 256 KB
export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const KIND = 'whatsapp';
const aad = (workspaceId, projectId) => `${workspaceId}:${projectId}:${KIND}`;
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const digits = (e164) => String(e164 || '').replace(/\D/g, '');

// ---------- pure rules ----------
export function withinWindow(lastInboundAt, now = new Date()) {
  if (!lastInboundAt) return false;
  const t = new Date(lastInboundAt).getTime();
  return Number.isFinite(t) && now.getTime() - t <= WINDOW_MS;
}

export function gate({ whatsappEnabled, sendEnabled = true, switches: sw = {}, connected }) {
  if (!sendEnabled) return { on: false, reason: 'Sending is off. Messages are saved as drafts. Check CRM_SEND_ENABLED.' };
  if (!whatsappEnabled) return { on: false, reason: 'WhatsApp is off (CRM_WHATSAPP_ENABLED is not set)' };
  if (!connected) return { on: false, reason: 'No WhatsApp Business account connected for this project (Settings > WhatsApp)' };
  if (!Number(sw.whatsapp_live)) return { on: false, reason: 'WhatsApp is not live for this workspace (Phone > Switches)' };
  return { on: true, reason: '' };
}

export function signatureOk(appSecret, rawBody, header) {
  if (!appSecret || typeof header !== 'string' || !header) return false;
  const want = Buffer.from(`sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`);
  const got = Buffer.from(header);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

const bodyOf = (m) => {
  switch (m.type) {
    case 'text': return String(m.text?.body ?? '');
    case 'button': return String(m.button?.text ?? '');
    case 'interactive': return String(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? (m.interactive?.type === 'nfm_reply' ? 'Form answers' : ''));
    case 'image': case 'video': case 'document': case 'audio': case 'sticker': return String(m[m.type]?.caption ?? '') || `[${m.type}]`;
    case 'location': return `[location ${m.location?.latitude ?? ''},${m.location?.longitude ?? ''}]`;
    case 'contacts': return '[contact card]';
    default: return `[${String(m.type || 'message')}]`;
  }
};

// Meta supplies this referral on the incoming text sent via an ad. A Status ad can omit the click ID.
function adReferralOf(referral) {
  if (referral?.source_type !== 'ad' || typeof referral.source_id !== 'string' || !/^\d{1,80}$/.test(referral.source_id)) return null;
  const raw = referral.source_url;
  const url = typeof raw === 'string' && raw.length <= 500 ? URL.parse(raw) : null;
  const sourceUrl = url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 500 ? url.href : '';
  return { ad_id: referral.source_id, campaign: '', source_url: sourceUrl };
}

/** Meta's webhook payload -> { messages, statuses } across every entry and change. Pure. */
export function parseWebhook(payload) {
  const out = { messages: [], statuses: [] };
  if (!payload || payload.object !== 'whatsapp_business_account' && !Array.isArray(payload.entry)) return out;
  for (const entry of (Array.isArray(payload.entry) ? payload.entry : []).slice(0, 50)) {
    for (const ch of (Array.isArray(entry.changes) ? entry.changes : []).slice(0, 50)) {
      const v = ch.value || {};
      const phoneNumberId = String(v.metadata?.phone_number_id || '');
      const names = new Map((Array.isArray(v.contacts) ? v.contacts : []).map((c) => [String(c.wa_id || c.user_id || ''), String(c.profile?.name || '')]));
      const ids = new Map((Array.isArray(v.contacts) ? v.contacts : []).map((c) => [String(c.wa_id || c.user_id || ''), { userId: String(c.user_id || ''), username: String(c.profile?.username || '') }])); // W2.4 D-A2-128: business-scoped user id and username
      for (const m of (Array.isArray(v.messages) ? v.messages : []).slice(0, 100)) {
        const media = ['image', 'video', 'document', 'audio', 'sticker'].includes(m.type) ? m[m.type] || {} : {};
        const who = ids.get(String(m.from || '')) || ids.get(String(m.from_user_id || '')) || {};
        const adReferral = adReferralOf(m.referral);
        out.messages.push({ phoneNumberId, id: String(m.id || ''), from: R.toE164(`+${digits(m.from)}`), name: names.get(String(m.from || '')) || names.get(String(m.from_user_id || '')) || '', type: String(m.type || ''), body: bodyOf(m).slice(0, 10000), mediaId: String(media.id || ''), mime: String(media.mime_type || ''), at: Number(m.timestamp) ? Number(m.timestamp) * 1000 : Date.now(),
          ...(adReferral ? { adReferral } : {}),
          ...(m.from_user_id || who.userId ? { userId: String(m.from_user_id || who.userId) } : {}), ...(who.username ? { username: who.username } : {}), // W2.4: only present when Meta sent them
          ...(m.type === 'interactive' || m.type === 'button' ? { raw: { type: m.type, interactive: m.interactive, button: m.button } } : {}) });
      }
      for (const s of (Array.isArray(v.statuses) ? v.statuses : []).slice(0, 100)) {
        const err = Array.isArray(s.errors) && s.errors[0] ? s.errors[0] : {};
        out.statuses.push({ phoneNumberId, id: String(s.id || ''), status: String(s.status || '').toLowerCase(), recipient: R.toE164(`+${digits(s.recipient_id)}`), errorCode: err.code ? String(err.code) : '', errorTitle: String(err.title || err.message || '').slice(0, 200) });
      }
    }
  }
  return out;
}

const CATEGORY = { utility: 'utility', marketing: 'marketing', authentication: 'auth', auth: 'auth' };
const STATUS = { approved: 'approved', pending: 'pending', rejected: 'rejected', paused: 'rejected', disabled: 'rejected', in_appeal: 'pending', pending_deletion: 'rejected' };
/** One Meta template record -> our crm_whatsapp_templates row. Pure. */
export function templateFromMeta(t) {
  const body = (Array.isArray(t.components) ? t.components : []).find((c) => String(c.type).toUpperCase() === 'BODY');
  return { remote_id: String(t.id || ''), name: String(t.name || '').slice(0, 80), language: String(t.language || 'en_US').slice(0, 10), category: CATEGORY[String(t.category || '').toLowerCase()] || 'utility', status: STATUS[String(t.status || '').toLowerCase()] || 'rejected', body: String(body?.text || '').slice(0, 1024) };
}

/** The connect form, checked. Throws a CRM error (fail) with a plain message. */
export function cleanConnection(input = {}) {
  const phone_number_id = String(input.phone_number_id || '').trim();
  const waba_id = String(input.waba_id || '').trim();
  const access_token = String(input.access_token || '').trim();
  const app_secret = String(input.app_secret || '').trim();
  if (!/^\d{5,32}$/.test(phone_number_id)) fail(400, 'The phone number ID is the number Meta shows under WhatsApp > API setup');
  if (!/^\d{5,32}$/.test(waba_id)) fail(400, 'The WhatsApp Business account ID is the number Meta shows under WhatsApp > API setup');
  if (!/^[A-Za-z0-9._-]{20,1024}$/.test(access_token)) fail(400, 'Paste the access token (a system user token with whatsapp_business_messaging)');
  if (app_secret && !/^[A-Za-z0-9]{16,64}$/.test(app_secret)) fail(400, 'The app secret is the 32-character value under App settings > Basic');
  return { phone_number_id, waba_id, access_token, app_secret };
}

// ---------- Cloud API client ----------
export function createClient({ accessToken, phoneNumberId, wabaId, http = fetch }) {
  async function graph(path, { method = 'GET', body } = {}) {
    const res = await http(`${GRAPH}${path}`, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${accessToken}` }, body: method === 'GET' ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) throw new Error(`Meta ${res.status}: ${json.error?.message || 'request failed'}${json.error?.code ? ` (${json.error.code})` : ''}`);
    return json;
  }
  const to = (e164) => { const d = digits(e164); if (d.length < 8 || d.length > 15) throw new Error('Not a valid WhatsApp number'); return d; };
  return {
    name: 'meta-whatsapp',
    async sendText({ to: dest, body, mediaUrls = [] }) {
      const link = (mediaUrls || []).find((u) => /^https:\/\//.test(String(u)));
      const msg = link
        ? { messaging_product: 'whatsapp', recipient_type: 'individual', to: to(dest), type: 'image', image: { link, caption: String(body || '').slice(0, 1024) } }
        : { messaging_product: 'whatsapp', recipient_type: 'individual', to: to(dest), type: 'text', text: { body: String(body || '').slice(0, 4096), preview_url: false } };
      const r = await graph(`/${phoneNumberId}/messages`, { method: 'POST', body: msg });
      return { id: String(r.messages?.[0]?.id || '') };
    },
    async sendTemplate({ to: dest, name, language = 'en_US', components }) {
      const template = { name, language: { code: language } };
      if (Array.isArray(components) && components.length) template.components = components;
      const r = await graph(`/${phoneNumberId}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', to: to(dest), type: 'template', template } });
      return { id: String(r.messages?.[0]?.id || '') };
    },
    /** W2.4: one prepared body (template components, media, interactive). Marketing templates use Meta's lighter marketing endpoint when CRM_WA_MM_LITE is on. */
    async sendRaw(body, { marketing = false } = {}) {
      const path = marketing && config.crm?.waMmLite ? 'marketing_messages' : 'messages';
      const r = await graph(`/${phoneNumberId}/${path}`, { method: 'POST', body });
      return { id: String(r.messages?.[0]?.id || '') };
    },
    async listTemplates() {
      const r = await graph(`/${wabaId}/message_templates?fields=${encodeURIComponent('id,name,language,category,status,components')}&limit=200`);
      return (Array.isArray(r.data) ? r.data : []).map(templateFromMeta);
    },
    async phoneInfo() {
      const r = await graph(`/${phoneNumberId}?fields=${encodeURIComponent('display_phone_number,verified_name,quality_rating')}`);
      return { display_phone_number: String(r.display_phone_number || ''), verified_name: String(r.verified_name || ''), quality_rating: String(r.quality_rating || '') };
    },
  };
}

// ---------- connection (sealed) + settings (plain) ----------
export async function getConnection(workspaceId, projectId) {
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='whatsapp'", [workspaceId, projectId]);
  if (!row) return null;
  try {
    const c = unseal(row.encrypted_config, aad(workspaceId, projectId));
    if (!c || !c.access_token || !c.phone_number_id) return null;
    const s = await one('SELECT display_number, verified_name FROM crm_whatsapp_settings WHERE workspace_id=? AND project_id=?', [workspaceId, projectId]);
    return { ...c, display_number: s?.display_number || '', verified_name: s?.verified_name || '' };
  } catch { return null; }
}
export const connected = async (scope) => !!(await getConnection(scope.workspaceId, scope.projectId));
export const clientFor = (c, http) => createClient({ accessToken: c.access_token, phoneNumberId: c.phone_number_id, wabaId: c.waba_id, http: http || httpFor() });
let testHttp = null; // tests: setHttp(fakeFetch) so no send or read reaches Meta
export function setHttp(fn) { testHttp = fn || null; }
export const httpFor = () => testHttp || fetch;

async function ensureSettings(scope) {
  await q('INSERT IGNORE INTO crm_whatsapp_settings (project_id, workspace_id) VALUES (?,?)', [scope.projectId, scope.workspaceId]);
  const row = await one('SELECT * FROM crm_whatsapp_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!row.hook_token) {
    row.hook_token = crypto.randomBytes(16).toString('hex');
    await q('UPDATE crm_whatsapp_settings SET hook_token=? WHERE project_id=? AND workspace_id=? AND hook_token IS NULL', [row.hook_token, scope.projectId, scope.workspaceId]);
    const again = await one('SELECT hook_token FROM crm_whatsapp_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    row.hook_token = again.hook_token;
  }
  return row;
}
export const hookUrl = (token) => `${String(config.appUrl || '').replace(/\/+$/, '')}/hooks/whatsapp/${token}`;

/** Save the Meta credentials for a project after one live read of the number (verified name). */
export async function saveConnection(scope, input, { http } = {}) {
  const v = cleanConnection(input);
  const info = await clientFor(v, http).phoneInfo().catch((e) => { fail(400, `Meta did not accept these details: ${String(e.message).replace(/^Meta \d+: /, '')}`); });
  await q('INSERT INTO project_connections (workspace_id,project_id,kind,encrypted_config) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE encrypted_config=VALUES(encrypted_config)', [scope.workspaceId, scope.projectId, KIND, JSON.stringify(seal(v, aad(scope.workspaceId, scope.projectId)))]);
  const row = await ensureSettings(scope);
  const display = R.toE164(info.display_phone_number) || row.display_number || info.display_phone_number.slice(0, 40);
  await q("UPDATE crm_whatsapp_settings SET enabled=1, provider_status='connected', phone_number_id=?, waba_id=?, verified_name=?, display_number=?, business_name=IF(business_name='', ?, business_name) WHERE project_id=? AND workspace_id=?",
    [v.phone_number_id, v.waba_id, info.verified_name.slice(0, 120), display, info.verified_name.slice(0, 120), scope.projectId, scope.workspaceId]);
  await tx((db) => activity(db, scope, 'whatsapp.connected', scope.projectId, `WhatsApp Business ${info.verified_name || v.phone_number_id} connected`));
  return { connected: true, verified_name: info.verified_name, display_number: display, quality_rating: info.quality_rating, hook_token: row.hook_token };
}

export async function disconnect(scope) {
  await q("DELETE FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='whatsapp'", [scope.workspaceId, scope.projectId]);
  await q("UPDATE crm_whatsapp_settings SET provider_status='not_connected', phone_number_id='', waba_id='', verified_name='' WHERE project_id=? AND workspace_id=?", [scope.projectId, scope.workspaceId]);
  return { connected: false };
}

/** What the Settings > WhatsApp page shows. Never the token or secret. */
export async function status(scope) {
  const row = await ensureSettings(scope);
  const c = await getConnection(scope.workspaceId, scope.projectId);
  const sw = await switches(scope.workspaceId);
  const g = gate({ whatsappEnabled: !!config.crm?.whatsappEnabled, sendEnabled: !!config.crm?.sendEnabled, switches: sw, connected: !!c });
  const t = await one("SELECT COUNT(*) AS n, SUM(status='approved') AS approved FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=?", [scope.workspaceId, scope.projectId]);
  return {
    connected: !!c, provider_status: c ? 'connected' : 'not_connected', phone_number_id: row.phone_number_id ? `…${String(row.phone_number_id).slice(-4)}` : '', waba_id: row.waba_id ? `…${String(row.waba_id).slice(-4)}` : '',
    verified_name: row.verified_name || '', display_number: row.display_number || '', business_name: row.business_name || '', enabled: Number(row.enabled || 0), has_app_secret: !!(c && c.app_secret),
    hook_token: row.hook_token, hook_url: hookUrl(row.hook_token), operator_enabled: !!config.crm?.whatsappEnabled, send_enabled: !!config.crm?.sendEnabled, live: Number(sw.whatsapp_live || 0), gate: g,
    templates: Number(t?.n || 0), approved_templates: Number(t?.approved || 0), last_sync_at: row.last_sync_at || null,
  };
}

/** Pull the WABA's templates into crm_whatsapp_templates (name + language is the key). */
export async function syncTemplates(scope, { http } = {}) {
  const c = await getConnection(scope.workspaceId, scope.projectId);
  if (!c) fail(400, 'Connect a WhatsApp Business account first');
  const rows = await clientFor(c, http).listTemplates().catch((e) => { fail(400, `Meta did not return the templates: ${String(e.message).replace(/^Meta \d+: /, '')}`); });
  for (const t of rows) {
    if (!t.name) continue;
    await q('INSERT INTO crm_whatsapp_templates (workspace_id, project_id, name, language, category, body, status, remote_id, synced_at) VALUES (?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE category=VALUES(category), body=VALUES(body), status=VALUES(status), remote_id=VALUES(remote_id), synced_at=VALUES(synced_at)',
      [scope.workspaceId, scope.projectId, t.name, t.language, t.category, t.body, t.status, t.remote_id]);
  }
  await q('UPDATE crm_whatsapp_settings SET last_sync_at=CURRENT_TIMESTAMP(3) WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return { synced: rows.length, approved: rows.filter((t) => t.status === 'approved').length };
}
export const approvedTemplates = (scope) => q("SELECT id, name, language, category, body FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=? AND status='approved' ORDER BY name LIMIT 200", [scope.workspaceId, scope.projectId]);

// ---------- outbound (called by src/crm/phone/messages.js deliverText) ----------
export async function lastInboundAt(db, scope, conversationId) {
  const r = await db.get("SELECT MAX(created_at) AS at FROM crm_messages WHERE workspace_id=? AND conversation_id=? AND direction='inbound' AND channel='whatsapp'", [scope.workspaceId, conversationId]);
  return r?.at || null;
}
/** One send through Meta: a template when the draft names one, else text (first https attachment becomes an image). */
export async function sendFor(conn, { to, body, media, template, payload }, { http } = {}) {
  const client = clientFor(conn, http);
  if (payload && (payload.components || payload.media || payload.interactive || payload.recipient || payload.marketing)) { // W2.4: components, media, interactive, username recipient
    if ((payload.media || payload.interactive || payload.recipient) && !config.crm?.waAdvanced) throw new Error('WhatsApp advanced messages are off (CRM_WA_ADVANCED is not set)');
    const who = payload.recipient ? { recipient: String(payload.recipient) } : { to: digits(to) };
    if (!payload.recipient && (who.to.length < 8 || who.to.length > 15)) throw new Error('Not a valid WhatsApp number');
    let tpl = null;
    if (template) { const [name, language = 'en_US'] = String(template).split(':'); tpl = { name, language, components: payload.components }; }
    const msg = messageBody(who, payload, { template: tpl, flowToken: payload.flowToken, text: body });
    if (msg) { const r = await client.sendRaw(msg, { marketing: !!(tpl && payload.marketing) }); return { sid: r.id, status: 'accepted', segments: 1 }; }
  }
  if (template) {
    const [name, language = 'en_US'] = String(template).split(':');
    const r = await client.sendTemplate({ to, name, language });
    return { sid: r.id, status: 'accepted', segments: 1 };
  }
  const r = await client.sendText({ to, body, mediaUrls: media });
  return { sid: r.id, status: 'accepted', segments: 1 };
}

// ---------- inbound webhook ----------
async function loadByToken(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const row = await one('SELECT * FROM crm_whatsapp_settings WHERE hook_token=? AND workspace_id>0', [token]); // public path: the unique token is the scope (same shape as crm/phone/webhooks.js)
  if (!row) return null;
  const c = await getConnection(row.workspace_id, row.project_id);
  return { row, conn: c };
}
const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Batch R2 D-A2-123: media a customer sends in is downloaded from Meta and filed in the media library, linked to the
// contact when contact files are on. Two GETs (the media id resolves to a short-lived URL, then the bytes), both with
// the connection's token. A failure here never fails the webhook: the message row already carries the [type] body.
const WA_MEDIA_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'application/pdf': 'pdf' };
let waMediaHttp = null;
export function setWaMediaHttp(fn) { waMediaHttp = fn; }
export async function fetchInboundMedia(conn, mediaId, { http } = {}) {
  const call = http || waMediaHttp || ((url, opts) => fetch(url, opts));
  const meta = await call(`${GRAPH}/${encodeURIComponent(mediaId)}`, { headers: { Authorization: `Bearer ${conn.access_token}` } });
  const j = await meta.json().catch(() => ({}));
  if (!meta.ok || !j.url) return null;
  const file = await call(j.url, { headers: { Authorization: `Bearer ${conn.access_token}` } });
  if (!file.ok) return null;
  const buf = Buffer.from(await file.arrayBuffer());
  return buf.length ? buf : null;
}
async function storeInboundMedia(scope, conn, m, contactId) {
  const ext = WA_MEDIA_EXT[String(m.mime || '').split(';')[0].trim()];
  if (!ext || !contactId) return;
  try {
    const buf = await fetchInboundMedia(conn, m.mediaId);
    if (!buf) return;
    const ml = await import('./media-library.js');
    const saved = await ml.saveUpload(scope, { filename: `whatsapp-${String(m.id).slice(0, 24)}.${ext}`, buffer: buf, source: 'client' });
    const mp = await import('./media-plus.js');
    await mp.linkContact(scope, { contact_id: contactId, media_id: saved.id }).catch(() => null); // linked only when contact files are on; the library copy stands either way
  } catch { /* a download or filing failure never fails the webhook */ }
}

/** Meta's GET handshake: echo hub.challenge when hub.verify_token is this project's token. */
export async function handshake(token, query = {}) {
  const h = await loadByToken(token);
  if (!h || query['hub.mode'] !== 'subscribe' || !safeEqual(query['hub.verify_token'] || '', token)) return { status: 403, body: 'forbidden' };
  return { status: 200, body: String(query['hub.challenge'] || '') };
}

/** One signed Meta POST. Messages become inbound rows (idempotent on the message id); statuses update our sent rows. */
export async function receive(token, rawBody, signature) {
  const h = await loadByToken(token);
  if (!h) return { status: 404, body: { error: 'not_found' } };
  if (!h.conn?.app_secret) return { status: 503, body: { error: 'needs_app_secret' } };
  if (!signatureOk(h.conn.app_secret, rawBody, signature)) return { status: 403, body: { error: 'bad_signature' } };
  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { error: 'Send JSON' } }; }
  const scope = { workspaceId: h.row.workspace_id, projectId: h.row.project_id, userId: null };
  const parsed = parseWebhook(payload);
  const out = { received: 0, duplicate: 0, statuses: 0, ignored: 0 };
  const W24 = await import('./wa-w24.js'); // W2.4: button taps, Flow answers, usernames (loaded here because wa-w24.js imports this file)
  for (const m of parsed.messages) {
    if (h.row.phone_number_id && m.phoneNumberId && m.phoneNumberId !== String(h.row.phone_number_id)) { out.ignored++; continue; }
    if (!m.id || (!m.from && !(m.userId && W24.advancedOn()))) { out.ignored++; continue; }
    let savedContactId = null;
    const r = await tx(async (db) => {
      try { await db.run("INSERT INTO crm_phone_events (workspace_id, event_key, kind) VALUES (?,?,'message')", [scope.workspaceId, `wa:${m.id}`.slice(0, 120)]); }
      catch (e) { if (e.errno === 1062) return 'duplicate'; throw e; }
      let contact;
      if (m.from) {
        ({ contact } = await findOrCreateByPhone(db, scope, m.from, { name: m.name, source: 'whatsapp' }));
        if (m.userId) await W24.rememberIdentity(db, scope, contact.id, { userId: m.userId, username: m.username, at: m.at });
      } else { // a sender known only by username or business-scoped user id (W2.4 D-A2-128)
        contact = await W24.contactForUserId(db, scope, { userId: m.userId, username: m.username, name: m.name });
        await W24.rememberIdentity(db, scope, contact.id, { userId: m.userId, username: m.username, at: m.at });
      }
      const conv = await conversationFor(db, scope, contact.id, 'whatsapp');
      savedContactId = contact.id;
      const body = m.body || `[${m.type}]`;
      const ins = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, provider_message_id, created_at) VALUES (?,?,?,'whatsapp','inbound',?,?,'received',?,?)",
        [scope.workspaceId, scope.projectId, conv.id, m.from || m.userId, body, m.id.slice(0, 255), toMysql(m.at)]);
      await touch(db, conv, ins.insertId, body);
      await activity(db, scope, 'message.received', ins.insertId, 'whatsapp from the contact');
      const rep = m.raw ? await W24.handleReply(db, scope, contact, m) : { extra: {}, optout: false };
      const keyword = rep.optout ? 'stop' : m.raw ? null : R.keywordOf(m.body); // a tap on a button or list row is never read as a STOP word; only the opt-out button's own payload is
      if (keyword === 'stop' || keyword === 'start') await applyKeyword(db, scope, contact, 'whatsapp', keyword, m.from || m.userId);
      await emitEvent(db, scope, 'customer_replied', contact.id, { channel: 'whatsapp', conversation_id: conv.id, body: String(m.body || '').slice(0, 500), ...rep.extra });
      if (config.crm.waAdReferrals && m.adReferral && m.phoneNumberId && m.phoneNumberId === String(h.row.phone_number_id)) {
        await emitEvent(db, scope, 'click_to_whatsapp_ads', contact.id, m.adReferral);
      }
      await notifyReceived(db, scope, conv, body);
      return 'received';
    });
    if (r === 'received' && m.mediaId) await storeInboundMedia(scope, h.conn, m, savedContactId); // Batch R2 D-A2-123: after commit, never inside it
    out[r]++;
  }
  for (const s of parsed.statuses) {
    if (!s.id || !s.status) { out.ignored++; continue; }
    const m = await one("SELECT id FROM crm_messages WHERE workspace_id=? AND project_id=? AND provider_message_id=? AND direction='outbound' AND channel='whatsapp'", [scope.workspaceId, scope.projectId, s.id]);
    if (!m) { out.ignored++; continue; }
    if (s.status === 'failed') await q("UPDATE crm_messages SET status='failed', delivery_error=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [`Meta ${s.status}${s.errorCode ? ` (error ${s.errorCode})` : ''}${s.errorTitle ? `: ${s.errorTitle}` : ''}`.slice(0, 255), m.id, scope.workspaceId]);
    else if (['sent', 'delivered', 'read'].includes(s.status)) await q("UPDATE crm_messages SET provider_response=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND status='sent'", [s.status, m.id, scope.workspaceId]);
    out.statuses++;
  }
  await q('UPDATE crm_whatsapp_settings SET last_received_at=CURRENT_TIMESTAMP(3) WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return { status: 200, body: out };
}
