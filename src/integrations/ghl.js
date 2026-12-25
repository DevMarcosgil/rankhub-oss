// GoHighLevel v2. Silent no-op (logged) when GHL_PIT / GHL_LOCATION_ID are missing.
// LeadConnector sits behind Cloudflare and answers 1010 to default fetch/urllib user
// agents, so every call carries a browser User-Agent.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q, one } from '../db.js';
import { applyBillingEvent } from '../billing.js';
import { currentContext } from '../context.js';
import { connectionFor } from '../connections.js';
import { PLANS } from '../plans.js';

const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const PLAN_TAGS = Object.keys(PLANS).map((p) => `rankhub-plan-${p}`);

export function isConfigured() {
  const connection = ghlConnection();
  return !!(connection?.token && connection?.locationId);
}

function ghlConnection() {
  return currentContext().workspaceId ? connectionFor('ghl') : { token: config.ghl.pit, locationId: config.ghl.locationId };
}

export function planTag(plan) {
  return `rankhub-plan-${plan}`;
}

async function ghlFetch(path, { method = 'GET', body, http = fetch } = {}) {
  const connection = ghlConnection();
  if (!connection?.token) throw new Error('Connect GoHighLevel for this project before continuing.');
  const res = await http(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${connection.token}`, Version: VERSION, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GHL ${res.status}: ${json.message || JSON.stringify(json).slice(0, 200)}`);
  return json;
}

// Upsert a contact with tags (rankhub-signup, rankhub-plan-<plan>). Returns null when not configured.
export async function upsertContact({ email, name, tags = [], http } = {}) {
  if (!isConfigured()) return null;
  const [firstName, ...rest] = String(name || '').trim().split(/\s+/);
  return ghlFetch('/contacts/upsert', {
    method: 'POST',
    http,
    body: { locationId: ghlConnection().locationId, email, firstName: firstName || undefined, lastName: rest.join(' ') || undefined, tags, source: 'RankHub' },
  });
}

export async function findContactByEmail(email, { http } = {}) {
  if (!isConfigured()) return null;
  const json = await ghlFetch(`/contacts/?locationId=${encodeURIComponent(ghlConnection().locationId)}&query=${encodeURIComponent(email)}&limit=5`, { http });
  const list = json.contacts || [];
  return list.find((c) => String(c.email || '').toLowerCase() === String(email).toLowerCase()) || null;
}

export async function addTags(contactId, tags, { http } = {}) {
  if (!isConfigured()) return null;
  return ghlFetch(`/contacts/${contactId}/tags`, { method: 'POST', body: { tags }, http });
}

export async function removeTags(contactId, tags, { http } = {}) {
  if (!isConfigured()) return null;
  return ghlFetch(`/contacts/${contactId}/tags`, { method: 'DELETE', body: { tags }, http });
}

// Replaces any rankhub-plan-* tag with the one for `plan`. Best effort, never throws.
export async function setPlanTags({ email, name, plan, http } = {}) {
  if (!isConfigured()) return { skipped: 'ghl not configured' };
  try {
    const c = await upsertContact({ email, name, tags: [planTag(plan)], http });
    const id = c?.contact?.id;
    const others = PLAN_TAGS.filter((t) => t !== planTag(plan));
    if (id && others.length) await removeTags(id, others, { http }).catch(() => {});
    return { contactId: id || null };
  } catch (e) {
    return { error: e.message };
  }
}

// One-time login link. Token is returned to the caller for delivery; only its hash is stored.
export async function createMagicLink(userId, { days = 7 } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await q('INSERT INTO login_tokens (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))', [hash, userId, days]);
  return { token, url: `${config.appUrl}/auth/magic/${token}` };
}

// Consumes a magic token. Returns the user row or null.
// 262: only kind='magic' rows; device and handoff tokens (src/devices.js) share the table and are never a magic link.
export async function consumeMagicLink(token) {
  const hash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  const row = await one("SELECT id, user_id FROM login_tokens WHERE token_hash = ? AND kind = 'magic' AND used_at IS NULL AND expires_at > NOW()", [hash]);
  if (!row) return null;
  const upd = await q('UPDATE login_tokens SET used_at = NOW() WHERE id = ? AND used_at IS NULL', [row.id]);
  if (!upd.affectedRows) return null;
  const user = await one('SELECT * FROM users WHERE id = ?', [row.user_id]);
  if (user) await q('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
  return user;
}

// Only authenticated provider events reach this function. Entitlement changes are
// durable before best-effort CRM/email work; replays never generate sign-in tokens.
export async function handleWebhook(input = {}, { http, mail } = {}) {
  const result = await applyBillingEvent(input);
  if (result.duplicate || result.ignored) {
    const { userId, email, ...summary } = result;
    return { ...summary, magicLink: 'not_requested' };
  }
  const tags = await setPlanTags({ email: result.email, name: input.name, plan: result.plan, http });
  let magicLink = 'not_requested';
  if (result.created && result.status === 'active') {
    const sender = mail || (await import('./mail.js'));
    if (sender.isConfigured && !sender.isConfigured()) magicLink = 'email_not_configured';
    else {
      const link = await createMagicLink(result.userId, { days: 1 });
      try {
        const sent = await sender.sendMail({ to: result.email, subject: `Your ${config.appName} sign-in link`, text: `Sign in to ${config.appName} with this one-time link (valid 24 hours):\n\n${link.url}\n` });
        magicLink = sent.sent ? 'sent' : 'delivery_failed';
      } catch { magicLink = 'delivery_failed'; }
    }
  }
  // Never return or log a bearer sign-in link, including when SMTP is absent.
  const { userId, email, ...summary } = result;
  return { ...summary, tags, magicLink };
}

// Instant Estimator leads (CRR). Off unless ESTIMATOR_GHL is on. Uses the Acme Roofing location
// (Legacy Services Group when that pair is set, otherwise the main location). Never the realty location.
export function estimatorGhlEnabled(env = process.env) {
  const v = String(env.ESTIMATOR_GHL ?? '').trim().toLowerCase();
  return v === '1' || v === 'on' || v === 'true';
}
export function estimatorLocation(cfg = config.ghl) {
  if (cfg.pitWsg && cfg.locationIdWsg) return { token: cfg.pitWsg, locationId: cfg.locationIdWsg, name: 'wsg' };
  if (cfg.pit && cfg.locationId) return { token: cfg.pit, locationId: cfg.locationId, name: 'main' };
  return null;
}
export async function pushEstimatorLead({ email, name, phone, address, http = fetch } = {}) {
  if (!estimatorGhlEnabled()) return { skipped: 'off' };
  const loc = estimatorLocation();
  if (!loc) return { skipped: 'not_configured' };
  const [firstName, ...rest] = String(name || '').trim().split(/\s+/);
  try {
    const res = await http(`${BASE}/contacts/upsert`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${loc.token}`, Version: VERSION, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
      body: JSON.stringify({
        locationId: loc.locationId, email, firstName: firstName || undefined, lastName: rest.join(' ') || undefined,
        phone: phone || undefined, address1: address || undefined, tags: ['instant estimator'], source: 'RankHub instant estimator',
      }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { error: `GHL ${res.status}` };
    return { ok: true, location: loc.name, contactId: json?.contact?.id || null };
  } catch {
    return { error: 'GoHighLevel did not accept the lead' };
  }
}
