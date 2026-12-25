// Unified contact timeline (KW Wave 1, F4): one chronological stream for a
// contact — record changes, notes, messages, tasks, appointments, job log
// lines, deals and their stage moves, proposals, invoices, form
// submissions, contracts and manual actions. The union itself is
// contacts-extra's contactFeed (the same one the Classic record page
// renders as its Timeline section, stage moves included); this module adds
// the cursor paging the tool action promises. Newest first; the cursor is
// the (time, kind:id) key of the last item of the previous page, so pages
// never overlap or skip.
import { one } from '../db.js';
import { fail } from './store.js';
import { contactFeed, FEED_KINDS } from './contacts-extra.js';

const keyOf = (item) => `${item.kind}:${item.id}`;
const encodeCursor = (item) => Buffer.from(JSON.stringify({ at: item.atMs, key: keyOf(item) }), 'utf8').toString('base64url');
function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!Number.isFinite(c.at) || typeof c.key !== 'string') return null;
    return c;
  } catch { return null; }
}

export async function contactTimeline(scope, contactId, { limit = 50, cursor = '', kind = '', hideMoney = false } = {}) {
  const id = Number(contactId);
  const contact = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [id, scope.workspaceId, scope.projectId]);
  if (!contact) fail(404, 'Contact not found');
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  const wantKind = FEED_KINDS.includes(kind) ? kind : '';
  const feed = await contactFeed(scope, id, { kind: wantKind, limit: 500, hideMoney });
  const items = feed.map((f) => ({ kind: f.kind, id: String(f.id), at: f.at, title: f.title, detail: f.text || '', who: f.who || '' }));
  for (const it of items) { it.atMs = it.at ? new Date(it.at).getTime() : 0; it.at = it.atMs ? new Date(it.atMs).toISOString() : null; }
  items.sort((a, b) => (b.atMs - a.atMs) || (keyOf(a) < keyOf(b) ? 1 : -1));
  const cur = decodeCursor(cursor);
  const after = cur ? items.filter((it) => it.atMs < cur.at || (it.atMs === cur.at && keyOf(it) < cur.key)) : items;
  const page = after.slice(0, lim);
  return {
    contact_id: id,
    items: page.map(({ atMs, ...rest }) => rest),
    next_cursor: after.length > lim && page.length ? encodeCursor(page[page.length - 1]) : null,
  };
}
