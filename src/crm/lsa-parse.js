// src/crm/lsa-parse.js: Google Local Services Ads lead notifications -> one lead object. Pure (no database, no network).
//
// What Google actually sends (read 2026-10-06 from the owner's mailbox; fixtures in test/fixtures/lsa/ keep the
// structure with fake people):
//   * Calls     From localservices-noreply@google.com, subject "New call from a potential customer". The body carries
//               the LSA account ("Your Customer ID: 123-456-7890") and "A potential customer called you on MM/DD/YYYY
//               at h:mm AM|PM." (the advertiser's local time). No caller name, number, email, job type, lead id or
//               charge status: those sit behind the "View Details" link. lead_id is a stable hash of the message id.
//   * Messages  From customer-request-<conversation id>@awexpress.google.com, subject "<Name>'s new request". Labeled
//               blocks "- Name", "- Location" (a city), "- Service type", "- Message". "Potential Customer" is Google's
//               placeholder when the customer hid their name. No phone or email. lead_id = awx-<conversation id>.
//   * Follow-up A later email in the same conversation: "<Name> sent you a message" then the text. kind message_reply,
//               parent_lead_id = the conversation's lead id; the importer adds it as a note on that lead.
//   * Booking   Not seen in the mailbox yet. Any notice whose headline says "booking" is kind 'booking'; the labeled
//               blocks (Name, Phone, Email, Location, Service type, Message) are read the same way if Google sends them.
//   * Everything else from that sender (verification, tips, budget nudges) is not a lead: parse returns null.
import crypto from 'node:crypto';

export const LSA_SOURCE = 'google_lsa';
export const LSA_KINDS = ['phone', 'message', 'message_reply', 'booking'];
// The Gmail search narrows the mailbox; it also matches display names, so it is never the check. The check is
// isLsaSender (the From header's real address) plus verifyLsaSender (Google's DKIM pass) before a message is parsed.
export const GMAIL_QUERY = 'from:(localservices-noreply@google.com OR awexpress.google.com)';
const LSA_NOREPLY = 'localservices-noreply@google.com';
const AWX_ADDR = /^customer-request-(\d{1,30})@awexpress\.google\.com$/;

// Review of #145 (spoofable sender): the address in a From header, never its display name. Linear walk: quoted
// strings are skipped (a display name may hold any address it likes); outside them the header must be either one bare
// addr-spec or "name <addr-spec>" with exactly one <...> at the end. A comment "( )", a group, a second mailbox
// (comma) or anything after the > makes it unreadable: null.
export function senderAddress(fromHeader) {
  const s = String(fromHeader || '').slice(0, 1000);
  let outside = ''; let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuote) { if (c === '\\') i++; else if (c === '"') inQuote = false; continue; }
    if (c === '"') { inQuote = true; outside += ' '; continue; }
    outside += c;
  }
  if (inQuote || /[(),;:]/.test(outside)) return null;
  const lt = outside.indexOf('<'); const gt = outside.indexOf('>');
  let addr;
  if (lt < 0 && gt < 0) addr = outside.trim();
  else {
    if (lt < 0 || gt < lt || outside.indexOf('<', lt + 1) >= 0 || outside.indexOf('>', gt + 1) >= 0 || outside.slice(gt + 1).trim()) return null;
    addr = outside.slice(lt + 1, gt).trim();
  }
  return /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,253}$/i.test(addr) ? addr.toLowerCase() : null;
}
// Exactly Google's two LSA senders: localservices-noreply@google.com, customer-request-<digits>@awexpress.google.com.
export function isLsaSender(fromHeader) {
  const a = senderAddress(fromHeader);
  return !!a && (a === LSA_NOREPLY || AWX_ADDR.test(a));
}
const isGoogleDomain = (d) => { const x = String(d || '').toLowerCase().replace(/^@/, '').replace(/\.$/, ''); return x === 'google.com' || x.endsWith('.google.com'); };
// One Authentication-Results value -> did it record a DKIM pass for google.com? "header.d=google.com" (or Gmail's own
// "header.i=@google.com"; a Google subdomain counts, every one of them is Google's).
function dkimPassGoogle(value) {
  for (const part of String(value || '').slice(0, 4000).split(';')) {
    const words = part.trim().split(/\s+/);
    if (!/^dkim=pass$/i.test(words[0] || '')) continue;
    for (const w of words.slice(1)) {
      const m = /^header\.(d|i)=(.+)$/i.exec(w);
      if (m && isGoogleDomain(m[1].toLowerCase() === 'i' ? m[2].split('@').pop() : m[2])) return true;
    }
  }
  return false;
}
// The message as Gmail delivered it: exactly one From header, its real address one of Google's LSA senders, and
// Gmail's authentication result a DKIM pass for google.com. Gmail's own Authentication-Results is the topmost one (a
// sender can add more below it, so only the first counts); without it, the first ARC-Authentication-Results.
// Review of #147: no authentication header at all fails. Gmail stamps every message its MX accepts, so a message
// without one did not arrive as mail from Google (and the From line alone is the sender's to write).
// input: { from, headers: [{ name, value }] in message order }.
export function verifyLsaSender(input = {}) {
  if (!isLsaSender(input.from)) return false;
  const hs = Array.isArray(input.headers) ? input.headers : [];
  const named = (n) => hs.filter(h => String(h?.name || '').toLowerCase() === n);
  if (named('from').length > 1) return false; // two From lines: which one a reader shows is not ours to guess
  const ar = named('authentication-results')[0] || named('arc-authentication-results')[0];
  return ar ? dkimPassGoogle(ar.value) : false;
}
const TZ = 'America/New_York'; // LSA prints times in the advertiser's zone; both live accounts are in Kentucky (Eastern)
const PLACEHOLDER_NAMES = new Set(['potential customer', 'a potential customer', 'customer']);

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// ReDoS (review of #145): everything here runs on untrusted mail or a 900 KB paste on the shared web process, so
// every pattern is linear: no quantifier that rescans the rest of the input from each start position. The old
// [ \t]+\n, \s*\n\s*, <[^>]+>, <(script|style)[\s\S]*?<\/\1>, ^-\s*(.+?)\s*$ and reply regexes took minutes on 900 KB
// of spaces or "<". test/crm.lsa.redos.test.js holds each shape to a time budget. A real notice is about 3 KB.
const MAX_BODY = 256 * 1024;
const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v' || c === ' ';
function trimEndWhere(s, pred) { let e = s.length; while (e > 0 && pred(s[e - 1])) e--; return s.slice(0, e); }
// "a \n\n  b" -> "a b": lines trimmed, blank lines dropped, joined by one space.
const oneLine = (s) => String(s || '').split('\n').map(x => x.trim()).filter(Boolean).join(' ');
// <script>...</script> and <style>...</style> removed in one pass (an unclosed one drops the rest).
function dropScriptStyle(h) {
  const low = h.toLowerCase(); let out = ''; let i = 0; let a = -2; let b = -2;
  for (;;) {
    if (a !== -1 && a < i) a = low.indexOf('<script', i);
    if (b !== -1 && b < i) b = low.indexOf('<style', i);
    const at = a < 0 ? b : b < 0 ? a : Math.min(a, b);
    if (at < 0) return out + h.slice(i);
    const tag = at === a ? 'script' : 'style';
    const end = low.indexOf(`</${tag}>`, at);
    out += `${h.slice(i, at)} `;
    if (end < 0) return out;
    i = end + tag.length + 3;
  }
}

// Plain text out of either body: tracking links <https://c.gle/...> removed, HTML tags stripped, entities decoded.
export function plainOf({ text = '', html = '' } = {}) {
  let t = String(text || '').slice(0, MAX_BODY);
  if (!t.trim() && html) {
    t = dropScriptStyle(String(html).slice(0, MAX_BODY)).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d|table)>/gi, '\n').replace(/<[^<>]+>/g, ' ');
  }
  t = t.replace(/&lt;https?:\/\/[^\s&]*&gt;/gi, '').replace(/<https?:\/\/[^<>\s]*>/gi, '')
    .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\r\n?/g, '\n');
  return t.split('\n').map(l => trimEndWhere(l, c => c === ' ' || c === '\t')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// "09/19/2026" + "1:39 PM" in America/New_York -> ISO string (UTC). null when the parts do not form a date.
export function localToIso(mdY, hm) {
  const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(mdY || '').trim());
  const t = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(String(hm || '').trim());
  if (!d || !t) return null;
  let h = Number(t[1]) % 12; if (/pm/i.test(t[3])) h += 12;
  const guess = Date.UTC(Number(d[3]), Number(d[1]) - 1, Number(d[2]), h, Number(t[2]));
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).map(p => [p.type, p.value]));
  const asLocal = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute));
  const out = new Date(guess - (asLocal - guess));
  return Number.isNaN(out.getTime()) ? null : out.toISOString();
}

// "- Label\nvalue lines" blocks. Values run until the next "- Label" line or the "To connect" footer.
const LABELS = { name: /^name$/i, phone: /^(phone|phone number)$/i, email: /^(email|email address)$/i, location: /^(location|city|zip|zip code|address)$/i, job_type: /^(service type|job type|service|category)$/i, message: /^(message|details|job details)$/i };
function labeledBlocks(text) {
  const out = {};
  const lines = text.split('\n');
  let key = null; let buf = [];
  const flush = () => { if (key && out[key] == null) { const v = buf.join('\n').trim(); if (v) out[key] = v; } key = null; buf = []; };
  for (const raw of lines) {
    const line = raw.trim();
    const name = line.startsWith('-') ? line.slice(1).trim() : '';
    const label = name && Object.entries(LABELS).find(([, re]) => re.test(name));
    if (label) { flush(); key = label[0]; continue; }
    if (/^(-\s*)?to connect with this customer/i.test(line) || /^(-\s*)?reply to this email/i.test(line) || /^need help\?/i.test(line)) { flush(); continue; }
    if (key) buf.push(raw);
  }
  flush();
  return out;
}

const digits = (s) => String(s || '').replace(/\D/g, '');
export function normPhone(s) {
  const d = digits(s);
  if (d.length === 11 && d.startsWith('1')) return d.slice(1);
  return d.length >= 7 && d.length <= 15 ? d : '';
}
function splitLocation(loc) {
  const s = String(loc || '').trim().slice(0, 200);
  if (!s) return { city: null, zip: null };
  const zip = (/\b(\d{5})(?:-\d{4})?\b/.exec(s) || [])[1] || null;
  const city = trimEndWhere(s.replace(/\b\d{5}(?:-\d{4})?\b/, ''), c => c === ',' || isWs(c)).replace(/^[,\s]+/, '').trim() || null;
  return { city, zip };
}

// "<Name> sent you a message", then the text up to the "To connect with this customer" footer, read line by line.
// Returns [whole, name, body] like the regex it replaced, or null.
const SENT_RE = /^(.+?) sent you a message$/i;
const FOOTER_RE = /^(?:-\s*)?To connect with this customer/i;
function replyOf(text) {
  const lines = text.split('\n');
  const i = lines.findIndex(l => SENT_RE.test(l.trim()));
  if (i < 0) return null;
  const j = lines.findIndex((l, k) => k > i && FOOTER_RE.test(l.trim()));
  if (j < 0) return null;
  return [null, SENT_RE.exec(lines[i].trim())[1], lines.slice(i + 1, j).join('\n')];
}

// One email -> lead | null. input: { from, subject, text, html, messageId, date (RFC 2822 or ISO), threadId, pasted }.
export function parseLsaEmail(input = {}) {
  const from = String(input.from || '');
  const subject = String(input.subject || '').trim();
  const text = plainOf(input);
  if (!text) return null;
  // The sender is the From header's real address. Only a paste (an owner copying the email in by hand, the headers
  // often lost) may fall back to Google's masthead in the text.
  const addr = senderAddress(from);
  const awx = (addr && AWX_ADDR.exec(addr)) || (input.pasted ? /customer-request-(\d+)@awexpress\.google\.com/i.exec(text) : null);
  const fromLsa = isLsaSender(from) || (input.pasted === true && /Local Services By Google/i.test(text));
  if (!fromLsa) return null;
  const customerId = (/Customer ID:\s*([\d-]{10,14})/i.exec(text) || [])[1] || null;
  const fallbackAt = input.date ? new Date(input.date) : null;
  const fallbackIso = fallbackAt && !Number.isNaN(fallbackAt.getTime()) ? fallbackAt.toISOString() : null;
  const msgKey = input.messageId ? `mid:${String(input.messageId).trim()}` : `txt:${from}|${subject}|${input.date || ''}|${text}`;
  const base = { source: LSA_SOURCE, lead_id: null, parent_lead_id: null, kind: null, name: null, phone: null, email: null, job_type: null, city: null, zip: null, message: null, received_at: fallbackIso, lsa_customer_id: customerId, charged: null, message_id: input.messageId ? String(input.messageId) : null };

  const call = /called you on\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+at\s+(\d{1,2}:\d{2}\s*[AP]M)/i.exec(text);
  if (call || /new call from a potential customer/i.test(subject) || /new call from a potential customer/i.test(text)) {
    const missed = /missed call/i.test(subject) || /missed call/i.test(text);
    const at = call && localToIso(call[1], call[2]);
    // The same call read from Gmail, from a paste or from the backfill file gets the same id: account + call minute.
    // Only when the notice has no call time does the id fall back to the message id (or the text) hash.
    const key = at ? `call:${customerId || ''}:${at}` : msgKey;
    return { ...base, kind: 'phone', lead_id: `call-${sha(key).slice(0, 24)}`, received_at: at || fallbackIso, message: missed ? 'Missed call' : null };
  }

  const blocks = labeledBlocks(text);
  const when = /(?:received this request|booked|requested) on\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+at\s+(\d{1,2}:\d{2}\s*[AP]M)/i.exec(text);
  const receivedAt = (when && localToIso(when[1], when[2])) || fallbackIso;
  const nameOf = (v) => { const s = String(v || '').replace(/'s$/i, '').trim(); return s && !PLACEHOLDER_NAMES.has(s.toLowerCase()) ? s.slice(0, 160) : null; };
  const { city, zip } = splitLocation(blocks.location);
  const fields = { name: nameOf(blocks.name), phone: normPhone(blocks.phone) || null, email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(blocks.email || '').trim()) ? String(blocks.email).trim().toLowerCase() : null, job_type: blocks.job_type ? blocks.job_type.split('\n')[0].trim().slice(0, 160) : null, city, zip, message: blocks.message ? oneLine(blocks.message).slice(0, 4000) || null : null };

  // A lead notice carries labeled blocks; promos ("get more bookings") and follow-ups do not.
  const hasBlocks = !!(blocks.name || blocks.phone || blocks.email || blocks.message || blocks.job_type);
  if (/sent you a new request/i.test(text) && hasBlocks) {
    const id = awx ? `awx-${awx[1]}` : `req-${sha(msgKey).slice(0, 24)}`;
    return { ...base, ...fields, kind: 'message', lead_id: id, received_at: receivedAt };
  }
  const reply = replyOf(text);
  if (reply) {
    const parent = awx ? `awx-${awx[1]}` : null;
    const body = oneLine(reply[2]).slice(0, 4000) || null;
    const key = parent && body ? `reply:${parent}:${body}` : msgKey; // same reply from Gmail, paste or file = same id
    return { ...base, kind: 'message_reply', lead_id: `${parent || 'reply'}-m${sha(key).slice(0, 16)}`, parent_lead_id: parent, name: nameOf(reply[1]), message: body };
  }
  if (hasBlocks && (/booking/i.test(subject) || /new booking|booked|booking request/i.test(text.slice(0, 600)))) {
    const id = awx ? `awx-${awx[1]}` : `book-${sha(msgKey).slice(0, 24)}`;
    return { ...base, ...fields, kind: 'booking', lead_id: id, received_at: receivedAt };
  }
  if (hasBlocks && /new request/i.test(subject)) {
    const id = awx ? `awx-${awx[1]}` : `req-${sha(msgKey).slice(0, 24)}`;
    return { ...base, ...fields, kind: 'message', lead_id: id, received_at: receivedAt };
  }
  return null; // verification, tips, budget and photo nudges: not leads
}

// Pasted text: one or more notification emails copied from Gmail. Split on each "Local Services By Google" masthead;
// a chunk's own "From:" / "Subject:" / "Date:" lines are used when the paste kept them. Chunks that are not leads drop.
export function parseLsaPaste(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n');
  const starts = [];
  // A paste that kept the headers splits on each "From:" line (the headers come before the masthead); else on mastheads.
  const re = /^From:[^\n]*google\.com/im.test(text) ? /(^|\n)(?=From:[^\n]*google\.com)/gi : /(^|\n)(?=[^\n]*Local Services By\s*\n?\s*Google)/g;
  let m; while ((m = re.exec(text))) { starts.push(m.index + m[1].length); if (re.lastIndex === m.index) re.lastIndex++; }
  if (!starts.length) starts.push(0);
  const chunks = starts.map((s, i) => text.slice(i === 0 ? 0 : s, starts[i + 1] ?? text.length)).filter(c => c.trim());
  // Pasted text has no Message-ID: a call's id is a hash of its own chunk, so the same paste twice dedupes.
  const out = [];
  for (const chunk of chunks) {
    const head = (k) => (new RegExp(`^${k}:\\s*(.+)$`, 'im').exec(chunk) || [])[1]?.trim() || '';
    const from = head('From') || (/customer-request-\d+@awexpress\.google\.com/i.exec(chunk) || [''])[0] || 'localservices-noreply@google.com';
    const lead = parseLsaEmail({ from, subject: head('Subject'), text: chunk, date: head('Date') || null, messageId: head('Message-ID') || null, pasted: true });
    if (lead) out.push(lead);
  }
  return out;
}

// A parsed lead from a JSON file (the backfill, or someone's export): every field re-checked, unknown keys dropped.
// Returns { lead } or { error }.
export function normalizeLead(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return { error: 'not an object' };
  const s = (v, max) => (v == null || v === '' ? null : String(v).trim().slice(0, max) || null);
  const kind = String(x.kind || '');
  if (!LSA_KINDS.includes(kind)) return { error: `unknown kind ${kind.slice(0, 20) || '(blank)'}` };
  const leadId = s(x.lead_id, 120);
  if (!leadId || !/^[A-Za-z0-9._:-]+$/.test(leadId)) return { error: 'lead_id missing or not a plain id' };
  const at = x.received_at ? new Date(x.received_at) : null;
  const email = s(x.email, 254);
  return { lead: {
    source: LSA_SOURCE, lead_id: leadId, parent_lead_id: s(x.parent_lead_id, 120), kind,
    name: s(x.name, 160), phone: normPhone(x.phone) || null, email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email.toLowerCase() : null,
    job_type: s(x.job_type, 160), city: s(x.city, 80), zip: s(x.zip, 10), message: s(x.message, 4000),
    received_at: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null, lsa_customer_id: s(x.lsa_customer_id, 20),
    charged: x.charged === true || x.charged === false ? x.charged : null, message_id: s(x.message_id, 250),
  } };
}

// Text or JSON from the import page -> { leads, errors }. JSON: an array, or { leads: [...] }.
export function parseImportInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return { leads: [], errors: ['Paste the email text or a JSON file of leads'] };
  if (s.startsWith('[') || s.startsWith('{')) {
    let data;
    try { data = JSON.parse(s); } catch { return { leads: [], errors: ['That JSON does not parse'] }; }
    const arr = Array.isArray(data) ? data : Array.isArray(data?.leads) ? data.leads : null;
    if (!arr) return { leads: [], errors: ['JSON must be an array of leads or { "leads": [...] }'] };
    if (arr.length > 2000) return { leads: [], errors: ['At most 2,000 leads per import'] };
    const leads = []; const errors = [];
    arr.forEach((x, i) => { const r = normalizeLead(x); if (r.lead) leads.push(r.lead); else errors.push(`Row ${i + 1}: ${r.error}`); });
    return { leads, errors };
  }
  return { leads: parseLsaPaste(s), errors: [] };
}
