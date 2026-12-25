// GHL parity W4.3: options on the workflow steps and the wait modes that the engine reads. Pure rules: no database, no network, so
// the tests run them directly. src/crm/workflows.js calls these from the step runner and from publish-time checks; the network
// parts (the custom webhook POST and the attachment check) live in src/crm/custom-webhook.js.
//
// Every behaviour here is behind a flag in config.crm (CRM_CUSTOM_WEBHOOK, CRM_WORKFLOW_REMOVE_MANY, CRM_WORKFLOW_EVENT_START,
// CRM_WORKFLOW_EMAIL_OPTIONS, CRM_WORKFLOW_SMS_MEDIA, CRM_WORKFLOW_ORDER_PRODUCTS; the two wait modes use
// CRM_WORKFLOW_RECURRING_WAIT and CRM_WORKFLOW_CONDITION_WAIT). Off, each one behaves as it did before W4.3.
import { config } from '../config.js';
import { checkUrl } from './webhooks.js';
import { zonedWallToUtc, addDays, DEFAULT_TIME_OF_DAY } from './workflow-waits.js';

export const w43On = (key) => config.crm?.[key] === true;

// ---------- Cc and Bcc (D-A3-061) ----------
export const MAX_CC = 5;
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
// "a@x.com, b@y.org" -> { list }. At most MAX_CC addresses; each must look like an address. Empty text is an empty list.
export function parseAddressList(text, { max = MAX_CC, label = 'Cc' } = {}) {
  const raw = String(text ?? '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const list = [...new Set(raw)];
  if (list.length > max) return { error: `${label}: use at most ${max} addresses` };
  const bad = list.find((a) => !EMAIL.test(a) || a.length > 200);
  if (bad) return { error: `${label}: ${bad.slice(0, 80)} is not an email address` };
  return { list };
}

// ---------- attachment URLs on a text (D-A3-062) ----------
export const MAX_MEDIA = 10;
// "https://a.example/x.jpg, https://b.example/y.png" -> { list }. https only, the same host rules as an endpoint (no private or local
// host names). Whether each file exists, is small enough and is an allowed type is checked when the text is sent (src/crm/custom-webhook.js checkMediaUrl).
export function parseMediaUrls(text) {
  const raw = String(text ?? '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  if (raw.length > MAX_MEDIA) return { error: `Attachments: use at most ${MAX_MEDIA} URLs` };
  for (const r of raw) {
    if (!/^https:\/\//i.test(r)) return { error: 'Attachments: each one must start with https://' };
    try { checkUrl(r); } catch (e) { return { error: `Attachments: ${String(e.message || 'that URL is not allowed').slice(0, 120)}` }; }
  }
  return { list: [...new Set(raw)] };
}

// ---------- products on a Shopify order (D-A3-066) ----------
// "Shirt x2\nCap x1": one line per product on the order, at most 10 (the webhook payload keeps 10 too). Titles come from Shopify.
export function productsText(lineItems) {
  const items = (Array.isArray(lineItems) ? lineItems : []).slice(0, 10);
  return items.map((i) => {
    const title = String(i?.title ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const qty = Math.max(1, Math.min(999, Number.parseInt(i?.quantity, 10) || 1));
    return title ? `${title} x${qty}` : '';
  }).filter(Boolean).join('\n');
}

// ---------- Set Event Start (D-A3-054) ----------
// "2026-11-20" (09:00 local) or "2026-11-20 14:30" in the workspace zone -> the instant (ms). null when it is not a real date and time.
export function eventStartAt(text, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi] = m[4] ? [Number(m[4]), Number(m[5])] : DEFAULT_TIME_OF_DAY.split(':').map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const back = addDays(`${m[1]}-${m[2]}-${m[3]}`, 0); // the calendar date must exist (Feb 30 does not)
  if (back !== `${m[1]}-${m[2]}-${m[3]}`) return null;
  return zonedWallToUtc(y, mo, d, h, mi, tz);
}

// ---------- custom webhook headers on a copy that leaves the workspace (snapshots, agency exports) ----------
// Header values are the owner's secrets. A copy made for anyone who is not an owner or admin keeps the names out and the values
// out: the step is marked headers_pending, so publishing it asks for the headers to be typed again.
export function stripCustomHeaders(def) {
  return { ...def, steps: (def?.steps || []).map((s) => {
    if (s?.type !== 'webhook_custom_webhook') return s;
    const c = s.config || {};
    if (!['url', 'headers', 'query', 'body'].some((k) => String(c[k] ?? '').trim())) return s;
    // the URL is a secret too: it leaves with the rest, and the step cannot run until an owner sets it up again
    return { ...s, config: { ...c, url: '', headers: '', query: '', body: '', headers_pending: 'yes', own_url_pending: String(c.url || '').trim() ? 'yes' : (c.own_url_pending || '') } };
  }) };
}

// An imported copy (agency snapshot) never carries a webhook's own request: the URL, method, headers, query and body are cleared
// and the step is marked as needing an owner or admin to set it up again. Publishing and running refuse it until then.
export const OWN_REQUEST_FIELDS = ['url', 'method', 'headers', 'query', 'body'];
export function clearOwnUrl(def) {
  return { ...def, steps: (def?.steps || []).map((s) => {
    if (s?.type !== 'webhook_custom_webhook') return s;
    const c = s.config || {};
    if (!OWN_REQUEST_FIELDS.some((k) => String(c[k] ?? '').trim())) return s;
    return { ...s, config: { ...c, url: '', method: '', headers: '', query: '', body: '', own_url_pending: 'yes' } };
  }) };
}

// ---------- remove from workflow (GHL-557) ----------
export const REMOVE_MODES = ['one', 'several', 'all', 'all_but_current'];
// What a Remove from Workflow step touches. Flag off, or no mode set, it is the original step: this one or the one chosen.
export function removeScope(cfg = {}, enabled = false) {
  const mode = enabled && REMOVE_MODES.includes(cfg.scope) ? cfg.scope : 'one';
  if (mode === 'several') {
    const ids = [...new Set(String(cfg.workflow_ids ?? '').split(/[|,\s]+/).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    return { mode, ids };
  }
  return { mode, ids: [] };
}

