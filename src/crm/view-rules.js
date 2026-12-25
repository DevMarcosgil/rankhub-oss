// Saved inbox views (GHL parity lane 2, GHL-040), pure part: which filters a view may hold and how a stored view is
// turned back into the inbox query. Nothing here reads the database.
import { cleanW21Filters, describeW21 } from './inbox-rules-w21.js'; // W2.1 GHL-039: filter groups, follower / mention / direction, sort

export const INBOX_FILTERS = ['unread', 'all', 'recent', 'starred', 'mine', 'closed', 'deleted'];
export const INBOX_CHANNELS = ['email', 'sms', 'chat', 'whatsapp', 'call', 'fb', 'ig']; // lane 16: WhatsApp threads and the call log (voicemail, missed calls)
export const SLA_FILTERS = ['overdue', 'due_soon'];

// Whitelist. Unknown keys and bad values are dropped, never stored. Empty values are left out.
export function cleanFilters(input = {}) {
  const out = { filter: INBOX_FILTERS.includes(input.filter) ? input.filter : 'all' };
  if (INBOX_CHANNELS.includes(input.channel)) out.channel = input.channel;
  const a = String(input.assigned ?? '').trim().toLowerCase();
  if (a === 'me' || a === 'none') out.assigned = a;
  else if (/^\d{1,10}$/.test(a) && Number(a) > 0) out.assigned = a;
  const tag = typeof input.tag === 'string' ? input.tag.trim().toLowerCase().slice(0, 50) : '';
  if (tag) out.tag = tag;
  if (SLA_FILTERS.includes(input.sla)) out.sla = input.sla;
  const search = typeof input.search === 'string' ? input.search.trim().slice(0, 120) : '';
  if (search) out.search = search;
  Object.assign(out, cleanW21Filters(input));
  return out;
}

export function parseStoredFilters(text) {
  try { const v = JSON.parse(String(text || '{}')); return cleanFilters(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); }
  catch { return cleanFilters({}); }
}

// A short human summary shown next to a view: "Unread, SMS, assigned to me, tag: hot".
export function describeFilters(f) {
  const bits = [{ unread: 'Unread', all: 'All', recent: 'Recent', starred: 'Starred', mine: 'Mine', closed: 'Closed', deleted: 'Deleted' }[f.filter] || 'All'];
  if (f.channel) bits.push(f.channel === 'sms' ? 'SMS' : f.channel === 'chat' ? 'Chat' : 'Email');
  if (f.assigned) bits.push(f.assigned === 'me' ? 'assigned to me' : f.assigned === 'none' ? 'unassigned' : 'assigned to a teammate');
  if (f.tag) bits.push(`tag: ${f.tag}`);
  if (f.sla) bits.push(f.sla === 'overdue' ? 'overdue' : 'due soon');
  if (f.search) bits.push(`search: ${f.search}`);
  bits.push(...describeW21(f));
  return bits.join(', ');
}

export const MAX_PRIVATE_VIEWS = 50; // per person
export const MAX_SHARED_VIEWS = 50; // per workspace
export const canEditView = (view, userId, role) => Number(view.owner_user_id) === Number(userId) || role === 'owner' || role === 'admin';
