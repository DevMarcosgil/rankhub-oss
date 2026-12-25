// Messenger and Instagram direct messages, W2.4 (GHL-028, GHL-029). Pure: no database, no network. The live calls are in dm-w24.js.
export const NETWORKS = { facebook: 'fb', instagram: 'ig' }; // crm_conversations.channel is 8 characters wide
export const CHANNEL_LABEL = { fb: 'Messenger', ig: 'Instagram' };
export const DM_CHANNELS = Object.values(NETWORKS);
export const WINDOW_MS = 24 * 60 * 60 * 1000; // Meta: a reply is allowed for 24 hours after the person's last message
export const LIMITS = { text: 2000, quickReplies: 13, title: 20, payload: 1000, prompt: 640, name: 60 };
const clean = (v, n) => String(v ?? '').replace(/[\r\t]+/g, ' ').trim().slice(0, n);

export function withinWindow(lastInboundAt, now = new Date()) {
  const t = lastInboundAt ? new Date(lastInboundAt).getTime() : NaN;
  return Number.isFinite(t) && now.getTime() - t <= WINDOW_MS;
}

/** Meta's page or instagram webhook -> flat message events. Echoes (our own sends) are marked, never treated as inbound. Pure. */
export function parseMessaging(payload) {
  const out = [];
  const network = payload?.object === 'instagram' ? 'instagram' : payload?.object === 'page' ? 'facebook' : '';
  if (!network) return out;
  for (const entry of (Array.isArray(payload.entry) ? payload.entry : []).slice(0, 50)) {
    for (const ev of (Array.isArray(entry.messaging) ? entry.messaging : []).slice(0, 100)) {
      const m = ev.message; const pb = ev.postback;
      if (!m && !pb) continue; // reads, deliveries, reactions
      const quick = m?.quick_reply?.payload ?? pb?.payload ?? '';
      const att = Array.isArray(m?.attachments) ? m.attachments.map((a) => String(a.type || 'file')).slice(0, 5) : [];
      out.push({
        network, pageId: String(entry.id || ''), senderId: String(ev.sender?.id || ''), recipientId: String(ev.recipient?.id || ''), echo: !!m?.is_echo,
        mid: String(m?.mid || pb?.mid || `${ev.sender?.id}.${ev.timestamp}`).slice(0, 160), at: Number(ev.timestamp) || Date.now(),
        text: clean(m?.text ?? pb?.title ?? '', LIMITS.text), quickPayload: clean(quick, LIMITS.payload), attachments: att,
      });
    }
  }
  return out;
}
export const bodyOf = (ev) => ev.text || (ev.attachments.length ? `[${ev.attachments[0]}]` : '[message]');

/** Quick-reply options: 1 to 13 buttons, text up to 20 characters. Accepts a list or lines like "Yes" or "Yes|yes_payload". */
export function cleanOptions(input) {
  const raw = (Array.isArray(input) ? input : String(input ?? '').split(/\r?\n/)).map((o) => (typeof o === 'string' ? { title: o.split('|')[0], payload: o.split('|')[1] } : o)).filter((o) => clean(o?.title, 99));
  if (!raw.length) return { error: 'Add at least one quick-reply button' };
  if (raw.length > LIMITS.quickReplies) return { error: 'Use up to 13 quick-reply buttons' };
  const out = [];
  for (const o of raw) {
    const title = clean(o.title, 99);
    if (title.length > LIMITS.title) return { error: `"${title.slice(0, 24)}" is too long; a button can have up to 20 characters` };
    out.push({ title, payload: clean(o.payload, LIMITS.payload) || title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'choice' });
  }
  if (new Set(out.map((o) => o.title.toLowerCase())).size !== out.length) return { error: 'Give each button its own text' };
  return { value: out };
}

/** The body for POST /me/messages. */
export function sendBody(recipientId, text, options = []) {
  const message = { text: clean(text, LIMITS.text) };
  if (options.length) message.quick_replies = options.map((o) => ({ content_type: 'text', title: o.title, payload: o.payload }));
  return { recipient: { id: String(recipientId) }, messaging_type: 'RESPONSE', message };
}
