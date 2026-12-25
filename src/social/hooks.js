// Network webhooks (GHL parity wave 2, lane 13), the same shape as the inbound hooks in src/crm/inbound-hooks.js: a public
// URL /hooks/social/<32 hex token>, no session, the token names the project and the hook kind decides what is checked.
//   meta         Facebook / Instagram comments and lead-ad leads. Meta signs every POST with the app secret
//                (X-Hub-Signature-256 = sha256 HMAC of the raw body). No app secret saved = the hook refuses with 503.
//   google_lead  Google Ads lead form webhook. Google sends the key you typed into the form as `google_key` in the body.
// A comment becomes a row in the comments inbox and raises facebook_comment_s_on_a_post / instagram_comment_s_on_a_post.
// A Google lead finds or creates the contact and raises google_lead_form_submitted. Secrets are sealed with the vault.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, tx, createContact } from '../crm/store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from '../crm/placeholder-email.js';
import { emitEvent } from '../crm/events.js';
import { withContext } from '../context.js';
import { seal, unseal } from '../vault.js';
import * as meta from '../integrations/meta.js';
import { recordComment } from './inbox.js';
import { parseMessaging } from './dm-rules-w24.js';
import { recordInbound as recordDm } from './dm-w24.js'; // W2.4 GHL-028: Messenger and Instagram direct messages
import * as leadSync from '../ads/lead-sync.js'; // Batch T D-A5-050: lead-form field mapping + received-leads log
import { saveValuesTx } from '../crm/depth.js';

export const TOKEN = /^[a-f0-9]{32}$/;
export const MAX_BODY = 262144; // Meta batches changes; 256 KB
export const KINDS = ['meta', 'google_lead'];
const aad = (workspaceId, projectId, token) => `${workspaceId}:${projectId}:social_hook:${token}`;

export async function listHooks(scope) {
  return q('SELECT id, token, kind, name, active, received_count, last_received_at, created_at, (secret_sealed IS NOT NULL) AS has_secret FROM social_hooks WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 20', [scope.workspaceId, scope.projectId]);
}

/** meta needs the app secret you paste; google_lead mints a key to paste into Google. The key is shown once, never stored in plain text. */
export async function createHook(scope, input) {
  const kind = String(input.kind || '');
  if (!KINDS.includes(kind)) fail(400, 'Choose Meta or Google lead form');
  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) fail(400, 'Name this webhook');
  const n = Number((await one('SELECT COUNT(*) AS n FROM social_hooks WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n >= 10) fail(400, 'Use up to 10 webhooks per project');
  const token = crypto.randomBytes(16).toString('hex');
  let secret; let shown = null;
  if (kind === 'meta') {
    const appSecret = String(input.appSecret || '').trim();
    if (!/^[A-Za-z0-9]{16,64}$/.test(appSecret)) fail(400, 'Paste the Meta app secret (App settings > Basic)');
    secret = { appSecret };
  } else {
    shown = crypto.randomBytes(18).toString('base64url');
    secret = { googleKey: shown };
  }
  const r = await q('INSERT INTO social_hooks (workspace_id, project_id, token, kind, name, secret_sealed) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, token, kind, name, JSON.stringify(seal(secret, aad(scope.workspaceId, scope.projectId, token)))]);
  return { id: r.insertId, token, googleKey: shown };
}

export async function setHook(scope, id, active) {
  const r = await q('UPDATE social_hooks SET active=? WHERE id=? AND workspace_id=? AND project_id=?', [active ? 1 : 0, Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Webhook not found');
  return { id: Number(id) };
}

const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// The one lookup by token: the 32-hex token is the credential, and the row then supplies workspace_id and project_id for
// everything after it (the same shape as src/crm/inbound-hooks.js).
async function loadByToken(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const hook = await one('SELECT * FROM social_hooks WHERE token=? AND active=1', [token]);
  if (!hook) return null;
  let secret = {};
  try { secret = hook.secret_sealed ? unseal(hook.secret_sealed, aad(hook.workspace_id, hook.project_id, hook.token)) : {}; } catch { secret = {}; }
  return { hook, secret };
}
const load = async (token, kind) => { const h = await loadByToken(token); return h && h.hook.kind === kind ? h : null; };

/** Routes one public POST to the handler for its hook kind. */
export async function receive(token, rawBody, signature) {
  const h = await loadByToken(token);
  if (!h) return { status: 404, body: { error: 'not_found' } };
  if (h.hook.kind === 'meta') return receiveMeta(token, rawBody, signature, h);
  let body;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { error: 'Send JSON' } }; }
  return receiveGoogleLead(token, body, h);
}

/** Meta's GET handshake: echo hub.challenge when hub.verify_token is this hook's token. */
export async function metaHandshake(token, query = {}) {
  const h = await load(token, 'meta');
  if (!h || query['hub.mode'] !== 'subscribe' || !safeEqual(query['hub.verify_token'] || '', token)) return { status: 403, body: 'forbidden' };
  return { status: 200, body: String(query['hub.challenge'] || '') };
}

export function metaSignatureOk(appSecret, rawBody, header) {
  if (!appSecret || !header) return false;
  return safeEqual(header, `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`);
}

const leadValue = (cols, ...ids) => { for (const id of ids) { const c = (cols || []).find((x) => String(x.column_id).toUpperCase() === id); if (c && (c.string_value ?? c.value)) return String(c.string_value ?? c.value); } return ''; };
const emailLike = (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim()) ? String(v).trim().toLowerCase().slice(0, 254) : '');

async function contactForLead(db, scope, { name, email, phone, source }) {
  const classified = classifyEmail(email);
  const stored = classified.email || '';
  let c = null;
  if (stored) c = await db.get('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, stored]);
  if (c) return { contact: c, created: false };
  const label = String(name || '').trim().slice(0, 160);
  if (!stored && !phone && !isPlaceholderReason(classified.reason)) return { contact: null, created: false };
  const made = await createContact(db, scope, { name: label || stored || phone || 'Website lead', email: stored || null, phone: String(phone || '').slice(0, 40), source });
  if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scope, made.id, classified, email);
  return { contact: made, created: true };
}

/** One Google Ads lead form post. Returns { status, body }. A test post (is_test) is acknowledged and stores nothing. */
export async function receiveGoogleLead(token, body, loaded = null) {
  const h = loaded || await load(token, 'google_lead');
  if (!h) return { status: 404, body: { error: 'not_found' } };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'Send a JSON object' } };
  if (!h.secret.googleKey || !safeEqual(body.google_key || '', h.secret.googleKey)) return { status: 403, body: { error: 'bad_key' } };
  const scope = { workspaceId: h.hook.workspace_id, projectId: h.hook.project_id, userId: null };
  await q('UPDATE social_hooks SET received_count=received_count+1, last_received_at=NOW() WHERE id=? AND workspace_id=?', [h.hook.id, h.hook.workspace_id]);
  if (body.is_test) return { status: 200, body: { received: true, test: true } };
  const cols = Array.isArray(body.user_column_data) ? body.user_column_data : [];
  const email = emailLike(leadValue(cols, 'EMAIL'));
  const phone = leadValue(cols, 'PHONE_NUMBER', 'PHONE').replace(/[^\d+]/g, '').slice(0, 20);
  const name = leadValue(cols, 'FULL_NAME') || [leadValue(cols, 'FIRST_NAME'), leadValue(cols, 'LAST_NAME')].filter(Boolean).join(' ');
  const answers = {};
  for (const c of cols.slice(0, 40)) answers[String(c.column_id || c.column_name || '').slice(0, 60)] = String(c.string_value ?? c.value ?? '').slice(0, 300);
  return tx(async (db) => {
    const { contact, created } = await contactForLead(db, scope, { name, email, phone, source: 'google_ads' });
    const payload = { lead_id: String(body.lead_id || '').slice(0, 120), form_id: String(body.form_id || '').slice(0, 60), campaign_id: String(body.campaign_id || '').slice(0, 60), gclid: String(body.gcl_id || body.gclid || '').slice(0, 255), answers };
    const event = await emitEvent(db, scope, 'google_lead_form_submitted', contact ? contact.id : null, payload);
    return { status: 200, body: { received: true, contact_id: contact ? contact.id : null, contact_created: created, event, note: contact ? undefined : 'The lead has no email or phone; no contact was made.' } };
  });
}

/** One signed Meta post (comments, lead ads). Returns { status, body }. */
export async function receiveMeta(token, rawBody, signature, loaded = null) {
  const h = loaded || await load(token, 'meta');
  if (!h) return { status: 404, body: { error: 'not_found' } };
  if (!h.secret.appSecret) return { status: 503, body: { error: 'needs_app_secret' } };
  if (!metaSignatureOk(h.secret.appSecret, rawBody, signature)) return { status: 403, body: { error: 'bad_signature' } };
  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); } catch { return { status: 400, body: { error: 'Send JSON' } }; }
  const scope = { workspaceId: h.hook.workspace_id, projectId: h.hook.project_id, userId: null };
  await q('UPDATE social_hooks SET received_count=received_count+1, last_received_at=NOW() WHERE id=? AND workspace_id=?', [h.hook.id, h.hook.workspace_id]);
  const out = { comments: 0, leads: 0, messages: 0, ignored: 0 };
  let retry = false;
  await withContext({ workspaceId: scope.workspaceId, projectId: scope.projectId }, async () => {
    const selfIds = [meta.pageId()].filter(Boolean);
    for (const ev of parseMessaging(payload)) { // W2.4: direct messages (off unless CRM_SOCIAL_DM=1)
      const r = await recordDm(scope, ev, { selfIds: [...selfIds, ...(Array.isArray(payload.entry) ? payload.entry.map((e) => String(e.id || '')) : [])] });
      if (r === 'received') out.messages++; else out.ignored++;
    }
    for (const entry of Array.isArray(payload.entry) ? payload.entry.slice(0, 50) : []) {
      selfIds.push(String(entry.id || ''));
      for (const ch of Array.isArray(entry.changes) ? entry.changes.slice(0, 100) : []) {
        const v = ch.value || {};
        if (ch.field === 'feed' && v.item === 'comment' && v.verb === 'add') {
          const r = await recordComment(scope, { network: 'facebook', postExternalId: v.post_id, externalId: v.comment_id, authorId: v.from?.id, authorName: v.from?.name, text: v.message, at: v.created_time ? Number(v.created_time) * 1000 : null }, { selfIds });
          if (r.stored) out.comments++; else out.ignored++;
        } else if (ch.field === 'comments' && v.id) {
          const r = await recordComment(scope, { network: 'instagram', postExternalId: v.media?.id, externalId: v.id, authorId: v.from?.id, authorName: v.from?.username, text: v.text, at: null }, { selfIds });
          if (r.stored) out.comments++; else out.ignored++;
        } else if (ch.field === 'leadgen' && v.leadgen_id) {
          if (!meta.isConfigured()) { retry = true; continue; } // 503 below: Meta retries, the lead is not lost
          const lead = await meta.leadById(String(v.leadgen_id)).catch(() => null);
          if (!lead) { retry = true; continue; }
          let leadContactId = null;
          await tx(async (db) => {
            const f = lead.fields;
            const { contact } = await contactForLead(db, scope, { name: f.full_name || [f.first_name, f.last_name].filter(Boolean).join(' '), email: emailLike(f.email), phone: String(f.phone_number || f.phone || '').replace(/[^\d+]/g, '').slice(0, 20), source: 'facebook_ads' });
            leadContactId = contact?.id ?? null;
            if (leadSync.leadSyncOn()) { // Batch T D-A5-050: apply the form's field mapping, and log the lead either way
              let reason = '';
              if (contact) {
                const { values, skipped } = await leadSync.mappedValues(scope, lead);
                if (Object.keys(values).length) await saveValuesTx(db, scope, 'contact', contact.id, values).catch((e) => { reason = `Mapping not applied: ${String(e.message).slice(0, 160)}`; });
                if (skipped.length) reason = [reason, `Skipped: ${skipped.join('; ')}`].filter(Boolean).join(' ');
              }
              await leadSync.logLead(db, scope, { lead_id: lead.id, form_id: lead.formId, contact_id: contact?.id ?? null, status: contact ? 'imported' : 'skipped', reason: reason || (contact ? '' : 'No contact could be made from the lead') });
            }
            await emitEvent(db, scope, 'facebook_lead_form_submitted', contact ? contact.id : null, { lead_id: lead.id, form_id: lead.formId, ad_id: lead.adId });
          });
          // Batch R2 D-A2-105: the form's booking link, left as a draft for a person to send (never auto-sent). A failure here never fails the webhook.
          if (leadContactId) await leadSync.draftBookingLink(scope, leadContactId, lead.formId).catch(() => null);
          out.leads++;
        } else out.ignored++;
      }
    }
  });
  if (retry) return { status: 503, body: { error: 'needs_credentials', ...out } };
  return { status: 200, body: { received: true, ...out } };
}
