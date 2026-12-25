// Conversations inbox, W2.1 (GHL parity), pure part: filter groups, sorting, bulk actions, CC/BCC, attachment limits per
// channel, snippet access, signed upload links and message source labels. Nothing here reads the database or the clock
// unless a caller hands the time in.
import crypto from 'node:crypto';

// ---------- filter groups (GHL-039) ----------
export const COND_FIELDS = ['channel', 'assigned', 'tag', 'status', 'unread', 'starred', 'direction', 'follower', 'mention'];
export const MAX_CONDS = 6;
export const SORTS = ['newest', 'oldest', 'name'];
export const DIRECTIONS = ['in', 'out'];
const CHANNELS = ['email', 'sms', 'chat', 'whatsapp', 'call', 'fb', 'ig'];

function condOk(f, v) {
  switch (f) {
    case 'channel': return CHANNELS.includes(v);
    case 'assigned': return v === 'me' || v === 'none' || (/^\d{1,10}$/.test(v) && Number(v) > 0);
    case 'tag': return v.length > 0 && v.length <= 50;
    case 'status': return v === 'open' || v === 'closed';
    case 'unread': case 'starred': return v === '1';
    case 'direction': return DIRECTIONS.includes(v);
    case 'follower': case 'mention': return v === 'me';
    default: return false;
  }
}
// "channel:sms;tag:hot" or [{ f, v }] -> a clean list. Unknown fields and bad values are dropped, repeats removed.
export function cleanConds(input) {
  let list = [];
  if (Array.isArray(input)) list = input.map((c) => [String(c?.f ?? ''), String(c?.v ?? '')]);
  else if (typeof input === 'string') list = input.split(';').map((p) => { const i = p.indexOf(':'); return i < 0 ? ['', ''] : [p.slice(0, i), p.slice(i + 1)]; });
  const out = [];
  for (const [f0, v0] of list) {
    const f = f0.trim().toLowerCase();
    const v = v0.trim().toLowerCase().slice(0, 50);
    if (!COND_FIELDS.includes(f) || !condOk(f, v)) continue;
    if (out.some((c) => c.f === f && c.v === v)) continue;
    out.push({ f, v });
    if (out.length >= MAX_CONDS) break;
  }
  return out;
}
export const condsToText = (conds) => conds.map((c) => `${c.f}:${c.v}`).join(';');
export const cleanMatch = (v) => (String(v) === 'any' ? 'any' : 'all');
export const cleanSort = (v) => (SORTS.includes(v) ? v : 'newest');
export const cleanDirection = (v) => (DIRECTIONS.includes(v) ? v : '');

// Extra filters a saved view and the inbox page may hold (merged into view-rules.cleanFilters).
export function cleanW21Filters(input = {}) {
  const out = {};
  const conds = cleanConds(input.conds);
  if (conds.length) { out.conds = condsToText(conds); out.match = cleanMatch(input.match); }
  if (cleanDirection(input.direction)) out.direction = input.direction;
  if (input.follower === 'me') out.follower = 'me';
  if (input.mention === 'me') out.mention = 'me';
  if (cleanSort(input.sort) !== 'newest') out.sort = input.sort;
  return out;
}
export function describeW21(f) {
  const bits = [];
  if (f.direction) bits.push(f.direction === 'in' ? 'last message from the contact' : 'last message from us');
  if (f.follower) bits.push('I follow');
  if (f.mention) bits.push('I am mentioned');
  if (f.conds) bits.push(`${cleanMatch(f.match) === 'any' ? 'any' : 'all'} of: ${cleanConds(f.conds).map((c) => `${c.f} ${c.v}`).join(', ')}`);
  if (f.sort) bits.push(`sorted ${f.sort === 'oldest' ? 'oldest first' : 'by name'}`);
  return bits;
}

// ---------- bulk actions (GHL-039) ----------
export const BULK_OPS = ['read', 'unread', 'assign', 'close', 'reopen', 'delete', 'restore', 'follow', 'unfollow'];
export const MAX_BULK = 200;
export function cleanBulk(input) {
  const op = String(input?.op ?? '').trim();
  if (!BULK_OPS.includes(op)) return { error: `Choose what to do: ${BULK_OPS.join(', ')}` };
  const raw = Array.isArray(input.ids) ? input.ids : String(input.ids ?? '').split(/[\s,]+/);
  const ids = [...new Set(raw.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return { error: 'Tick at least one conversation' };
  if (ids.length > MAX_BULK) return { error: `Pick up to ${MAX_BULK} conversations at a time` };
  let assignee;
  if (op === 'assign') {
    const a = input.assigned_to;
    if (a === '' || a === null || a === undefined || a === 'none') assignee = null;
    else if (/^\d{1,10}$/.test(String(a)) && Number(a) > 0) assignee = Number(a);
    else return { error: 'Choose who to assign them to' };
  }
  return { value: { op, ids, assignee } };
}

// ---------- CC / BCC (GHL-027) ----------
export const MAX_CC = 10;
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
// "a@x.com, B@x.com; c@y.com" -> ['a@x.com','b@x.com','c@y.com']; a bad address refuses the whole field so nothing is silently dropped.
export function parseAddressList(text, label = 'CC') {
  const parts = String(text ?? '').split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const out = [];
  for (const p of parts) { if (!EMAIL.test(p) || p.length > 254) return { error: `${label}: "${p.slice(0, 40)}" is not an email address` }; if (!out.includes(p)) out.push(p); }
  if (out.length > MAX_CC) return { error: `${label}: up to ${MAX_CC} addresses` };
  return { value: out };
}

// ---------- attachments (D-A2-002, D-A2-051) ----------
// Our own limits. email goes over SMTP (attachments in the message); sms and whatsapp send a link to the file, so they
// take pictures and PDFs only and a smaller size. Chat takes none: the visitor's widget shows text.
export const ATTACH_LIMITS = {
  email: { files: 10, fileBytes: 20 * 1024 * 1024, totalBytes: 20 * 1024 * 1024, kinds: 'any' },
  sms: { files: 5, fileBytes: 5 * 1024 * 1024, totalBytes: 10 * 1024 * 1024, kinds: 'media' },
  whatsapp: { files: 5, fileBytes: 16 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, kinds: 'media' },
};
const MEDIA_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf']);
const mb = (n) => `${Math.round((n / 1048576) * 10) / 10} MB`;
// files: [{ name, size }]. Returns an error sentence or null.
export function attachmentError(channel, files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return null;
  const lim = ATTACH_LIMITS[channel];
  if (!lim) return channel === 'chat' ? 'Website chat replies are text only' : 'This channel takes no attachments';
  if (list.length > lim.files) return `${channel === 'email' ? 'An email' : 'A text'} takes up to ${lim.files} attachments`;
  let total = 0;
  for (const f of list) {
    const size = Number(f.size) || 0;
    if (size <= 0) return `${f.name || 'A file'} is empty`;
    if (size > lim.fileBytes) return `${f.name || 'A file'} is ${mb(size)}; ${channel === 'email' ? 'email' : 'text'} attachments are up to ${mb(lim.fileBytes)} each`;
    const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(String(f.name || '')) || [])[1]?.toLowerCase() || '';
    if (lim.kinds === 'media' && !MEDIA_EXT.has(ext)) return `${f.name || 'A file'}: texts take pictures (png, jpg, gif, webp) and PDFs only`;
    total += size;
  }
  if (total > lim.totalBytes) return `Together the files are ${mb(total)}; the limit is ${mb(lim.totalBytes)}`;
  return null;
}

// ---------- signed links ----------
// token = <id>.<exp seconds>.<hmac> : proves the holder was given this exact file id until exp. kind keeps an upload link
// from working as a download link.
export function signLink(secret, kind, id, expSec) {
  const mac = crypto.createHmac('sha256', String(secret)).update(`${kind}.${id}.${expSec}`).digest('base64url');
  return `${id}.${expSec}.${mac}`;
}
export function verifyLink(secret, kind, token, nowMs = Date.now()) {
  const m = /^(\d{1,15})\.(\d{9,12})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!m) return { ok: false, status: 401 };
  const want = crypto.createHmac('sha256', String(secret)).update(`${kind}.${m[1]}.${m[2]}`).digest();
  const got = Buffer.from(m[3], 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { ok: false, status: 401 };
  if (Number(m[2]) * 1000 < nowMs) return { ok: false, status: 410 };
  return { ok: true, id: Number(m[1]), exp: Number(m[2]) };
}

// ---------- message source (D-A2-050) ----------
export const SOURCE_TYPES = ['person', 'workflow', 'campaign', 'api', 'widget', 'webhook', 'mailbox', 'import', 'sequence', 'calendar', 'rental'];
export function sourceLabel(m) {
  const name = String(m.source_name || '').trim();
  switch (m.source_type) {
    case 'workflow': return name ? `Sent by workflow "${name}"` : 'Sent by a workflow';
    case 'campaign': return name ? `Sent by campaign "${name}"` : 'Sent by a campaign';
    case 'api': return name ? `Added through the API (${name})` : 'Added through the API';
    case 'widget': return name ? `Website chat "${name}"` : 'Website chat';
    case 'webhook': return name ? `Added by inbound webhook "${name}"` : 'Added by an inbound webhook';
    case 'sequence': return name ? `Sent by sequence "${name}"` : 'Sent by a sequence'; // W2.2
    case 'calendar': return name ? `Sent by calendar "${name}"` : 'Sent by a calendar'; // W3.1
    case 'rental': return name ? `Sent by rental "${name}"` : 'Sent by a rental listing'; // W3.2
    case 'mailbox': return name ? `Read from mailbox ${name}` : 'Read from a connected mailbox';
    case 'import': return 'Imported';
    default: return m.campaign_id ? 'Sent by a campaign' : '';
  }
}
export const cleanSource = (type, name) => ({ source_type: SOURCE_TYPES.includes(type) ? type : '', source_name: String(name ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, 120) });

// ---------- snippets (GHL-035, F-127) ----------
export const MAX_FOLDERS = 50;
// A snippet is visible to its author, to anyone when shared, and to an owner or admin always.
export const snippetVisible = (t, userId, role) => Number(t.shared) !== 0 || Number(t.owner_id) === Number(userId) || role === 'owner' || role === 'admin';
export const canEditSnippet = (t, userId, role) => role === 'owner' || role === 'admin' || (t.owner_id != null && Number(t.owner_id) === Number(userId));
export function snippetMatches(t, term) {
  const s = String(term || '').trim().toLowerCase();
  if (!s) return true;
  return [t.name, t.subject, t.body].some((x) => String(x || '').toLowerCase().includes(s));
}

// ---------- keyboard shortcuts (D-A2-004) ----------
// key -> what it does; public/crm-inbox.js binds these, the help panel lists them.
export const SHORTCUTS = [
  { key: 'j', does: 'Next conversation' }, { key: 'k', does: 'Previous conversation' }, { key: 'r', does: 'Reply (focus the message box)' },
  { key: 'u', does: 'Mark unread' }, { key: 'e', does: 'Close the conversation' }, { key: 's', does: 'Star or unstar' }, { key: '/', does: 'Search' }, { key: '?', does: 'Show this list' },
];

// ---------- first unread (D-A2-049) ----------
// messages: rows in id order; lastReadId: the person's read position BEFORE this view. The first inbound message after it.
export function firstUnreadId(messages, lastReadId) {
  const m = (messages || []).find((x) => Number(x.id) > Number(lastReadId || 0) && x.direction === 'inbound');
  return m ? Number(m.id) : null;
}

// ---------- team chat (GHL-038) ----------
export const MAX_CHAT_BODY = 4000;
export const MAX_GROUP_MEMBERS = 30;
export const pairKey = (a, b) => [Number(a), Number(b)].sort((x, y) => x - y).join('-');
export function cleanChatBody(v) {
  const s = String(v ?? '').replace(new RegExp('[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]', 'g'), '').replace(/\r\n?/g, '\n').trim();
  if (!s) return { error: 'Type a message first' };
  if (s.length > MAX_CHAT_BODY) return { error: `Keep messages under ${MAX_CHAT_BODY} characters` };
  return { value: s };
}
export function cleanMemberIds(input, selfId) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/);
  const ids = [...new Set(raw.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(selfId)))];
  if (!ids.length) return { error: 'Pick at least one teammate' };
  if (ids.length + 1 > MAX_GROUP_MEMBERS) return { error: `A group holds up to ${MAX_GROUP_MEMBERS} people` };
  return { value: ids };
}
