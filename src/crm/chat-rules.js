// Website chat widget (GHL parity lane 2, GHL-033/034), pure part: validation of everything a stranger on the internet
// can send us. No database, no network. Every cleaner returns { value } or { error }.

export const TOKEN_RE = /^[a-f0-9]{32}$/;
export const MAX_MESSAGE = 2000;
export const MAX_BODY_BYTES = 8192;
export const MAX_ORIGINS = 10;

// Control characters (except newline and tab) never belong in a chat line. Angle brackets are dropped from names so a
// name can never carry markup into an email subject or a notification.
const CTRL = new RegExp('[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');

export function cleanMessage(v) {
  if (typeof v !== 'string') return { error: 'Type a message first' };
  const s = v.replace(CTRL, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!s) return { error: 'Type a message first' };
  if (s.length > MAX_MESSAGE) return { error: `Keep messages under ${MAX_MESSAGE} characters` };
  return { value: s };
}
export function cleanName(v) {
  if (v == null || v === '') return { value: '' };
  if (typeof v !== 'string') return { error: 'Name must be text' };
  const s = v.replace(CTRL, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 80 ? { error: 'Name is too long' } : { value: s };
}
export function cleanEmail(v) {
  if (v == null || v === '') return { value: '' };
  if (typeof v !== 'string') return { error: 'Email must be text' };
  const s = v.trim().toLowerCase();
  return s.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s) ? { value: s } : { error: 'That email does not look right' };
}
export function cleanPhone(v) {
  if (v == null || v === '') return { value: '' };
  if (typeof v !== 'string') return { error: 'Phone must be text' };
  const s = v.trim();
  return /^[0-9+().\-\s]{7,24}$/.test(s) ? { value: s } : { error: 'That phone number does not look right' };
}
// The page the visitor is on is useful context, but a query string or fragment can hold personal data. Keep origin + path only.
export function cleanPage(v) {
  if (typeof v !== 'string' || !v) return '';
  try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? `${u.origin}${u.pathname}`.slice(0, 200) : ''; } catch { return ''; }
}
export const cleanColor = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()) ? { value: v.trim().toLowerCase() } : { error: 'Color must look like #1f6feb' });
export function cleanGreeting(v) {
  if (typeof v !== 'string') return { error: 'Greeting must be text' };
  const s = v.replace(CTRL, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return s && s.length <= 200 ? { value: s } : { error: 'Greeting is required and under 200 characters' };
}

const HOST_RE = /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?::\d{1,5})?$/;
// "example.com, https://www.example.com/x" -> ['example.com', 'www.example.com']. Empty text = any site may embed it.
export function parseOrigins(text) {
  const parts = String(text ?? '').split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const hosts = [];
  for (const p of parts) {
    let h = p;
    if (/^https?:\/\//.test(p)) { try { h = new URL(p).host; } catch { return { error: `"${p.slice(0, 60)}" is not a valid site` }; } }
    if (!HOST_RE.test(h)) return { error: `"${p.slice(0, 60)}" is not a valid site` };
    if (!hosts.includes(h)) hosts.push(h);
  }
  if (hosts.length > MAX_ORIGINS) return { error: `List up to ${MAX_ORIGINS} sites` };
  return { value: hosts };
}
// allowed = stored comma list. No list = any site. A list = the request's Origin host must be on it (browsers set the
// Origin header and a page script cannot change it; the rate limits cover everything else).
export function originAllowed(allowed, origin) {
  const list = String(allowed || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!list.length) return true;
  if (typeof origin !== 'string' || !origin || origin === 'null') return false;
  try { return list.includes(new URL(origin).host.toLowerCase()); } catch { return false; }
}

// ---- wave 2 lane 11: widget variants (GHL-716 to 720) ----
export const WIDGET_MODES = ['chat', 'email_sms', 'all_in_one'];
export const cleanMode = (v) => (v == null || v === '' ? { value: 'chat' } : WIDGET_MODES.includes(v) ? { value: v } : { error: 'Choose chat, email and text form, or all in one' });
export const cleanPosition = (v) => (v == null || v === '' || v === 'right' ? { value: 'right' } : v === 'left' ? { value: 'left' } : { error: 'Position is left or right' });
export function cleanLabel(v) {
  if (v == null || v === '') return { value: '' };
  if (typeof v !== 'string') return { error: 'Button label must be text' };
  const s = v.replace(CTRL, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return s.length <= 30 ? { value: s } : { error: 'Button label is up to 30 characters' };
}
// booking address (https only), call number, and a short note shown above the contact form. Voice is never stored: it needs a provider key.
export function cleanExtra(input) {
  const i = input && typeof input === 'object' ? input : {};
  const out = { booking_url: '', phone: '', note: '' };
  const b = String(i.booking_url ?? '').trim();
  if (b) { try { const u = new URL(b); if (u.protocol !== 'https:' || u.username || u.password || b.length > 500) return { error: 'The booking address must start with https://' }; out.booking_url = u.toString(); } catch { return { error: 'The booking address must start with https://' }; } }
  const p = String(i.phone ?? '').trim();
  if (p) { if (!/^\+?[0-9().\-\s]{7,24}$/.test(p)) return { error: 'That call number does not look right' }; out.phone = p; }
  const n = String(i.note ?? '').replace(CTRL, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (n.length > 200) return { error: 'The note is up to 200 characters' };
  out.note = n;
  return { value: out };
}
export const parseExtra = (s) => { try { const o = JSON.parse(s || '{}'); return cleanExtra(o).value || { booking_url: '', phone: '', note: '' }; } catch { return { booking_url: '', phone: '', note: '' }; } };
