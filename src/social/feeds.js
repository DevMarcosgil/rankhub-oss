// RSS / Atom auto-posting (GHL parity wave 2, lane 13). A feed is polled; each NEW item becomes a post for the chosen
// channels. The first poll only records what is already in the feed (no back-posting). A new item is written as a
// draft that waits for approval (default), or scheduled for the next 15-minute slot when the feed is set to skip
// approval; either way it goes through schedulePost, so the publish gate and the daily caps still apply.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { safeFetch } from '../util/safe-fetch.js';
import { compose, channelList, CHANNEL_KEYS } from './planner.js';

const MAX_FEEDS = 10;
const PER_POLL = 5; // new items drafted per poll per feed; a feed that burst-publishes 40 items does not flood the queue

const decode = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&')
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tag = (block, name) => { const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block); return m ? decode(m[1]) : ''; };

/** Pure. RSS 2.0 <item> and Atom <entry> -> [{ guid, title, link, at }]. Items without a title or link are dropped. */
export function parseFeed(xml) {
  const text = String(xml || '');
  const items = [];
  for (const m of text.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const link = tag(b, 'link');
    items.push({ guid: tag(b, 'guid') || link, title: tag(b, 'title'), link, at: tag(b, 'pubDate') });
  }
  for (const m of text.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) {
    const b = m[1];
    const hrefs = [...b.matchAll(/<link\b([^>]*)>/gi)].map((x) => ({ href: /href=["']([^"']+)["']/i.exec(x[1])?.[1] || '', rel: /rel=["']([^"']+)["']/i.exec(x[1])?.[1] || 'alternate' }));
    const link = (hrefs.find((h) => h.rel === 'alternate') || hrefs[0] || {}).href || '';
    items.push({ guid: tag(b, 'id') || link, title: tag(b, 'title'), link: decode(link), at: tag(b, 'updated') || tag(b, 'published') });
  }
  return items.filter((i) => i.title && /^https?:\/\//i.test(i.link) && i.guid);
}

const hashOf = (guid) => crypto.createHash('sha256').update(String(guid)).digest('hex');

export async function listFeeds(scope) {
  return q('SELECT * FROM social_rss_feeds WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 50', [scope.workspaceId, scope.projectId]);
}

export async function addFeed(scope, input) {
  let url;
  try { url = new URL(String(input.url || '').trim()); } catch { fail(400, 'Enter the feed address, starting with https://'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(400, 'Enter the feed address, starting with https://');
  const channels = channelList(input.channels);
  if (channels.length !== 1) fail(400, 'A feed posts to one network. Add the feed again for the next network (the publish gate blocks identical text on two profiles).');
  if (!CHANNEL_KEYS.includes(channels[0])) fail(400, `Unknown channel ${String(channels[0]).slice(0, 20)}`);
  const n = Number((await one('SELECT COUNT(*) AS n FROM social_rss_feeds WHERE workspace_id=? AND project_id=? AND active=1', [scope.workspaceId, scope.projectId])).n);
  if (n >= MAX_FEEDS) fail(400, `Use up to ${MAX_FEEDS} feeds per project`);
  const approval = input.needsApproval === undefined ? 1 : (input.needsApproval === true || input.needsApproval === '1' || input.needsApproval === 'on' || input.needsApproval === 1) ? 1 : 0;
  const r = await q('INSERT INTO social_rss_feeds (workspace_id, project_id, url, channels, needs_approval) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, url.toString().slice(0, 1000), channels.join(','), approval]);
  return { id: r.insertId };
}

export async function removeFeed(scope, id) {
  const r = await q('UPDATE social_rss_feeds SET active=0 WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Feed not found');
  return { id: Number(id) };
}

/** Polls one feed row. `fetchImpl` is injectable; the default only reaches public hosts (safeFetch). */
export async function pollFeed(feed, { fetchImpl = safeFetch, now = new Date() } = {}) {
  const scope = { workspaceId: feed.workspace_id, projectId: feed.project_id, userId: null };
  let xml;
  try {
    const res = await fetchImpl(feed.url, { maxBytes: 2 * 1024 * 1024, timeoutMs: 15000, headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' } });
    if (!res.ok) throw new Error(`the feed answered ${res.status}`);
    xml = await res.text();
  } catch (e) {
    await q('UPDATE social_rss_feeds SET last_checked_at=?, last_error=? WHERE id=? AND workspace_id=?', [now, String(e.message).slice(0, 290), feed.id, feed.workspace_id]);
    return { drafted: 0, error: e.message };
  }
  const items = parseFeed(xml);
  if (!items.length) {
    await q('UPDATE social_rss_feeds SET last_checked_at=?, last_error=? WHERE id=? AND workspace_id=?', [now, 'no items found in the feed', feed.id, feed.workspace_id]);
    return { drafted: 0, error: 'no items found in the feed' };
  }
  let drafted = 0; let recorded = 0;
  const fresh = [];
  for (const it of items) {
    const ins = await q('INSERT IGNORE INTO social_rss_seen (feed_id, workspace_id, seen_hash) VALUES (?,?,?)', [feed.id, feed.workspace_id, hashOf(it.guid)]);
    if (ins.affectedRows) { recorded++; fresh.push(it); }
  }
  if (feed.baselined) {
    for (const it of fresh.slice(0, PER_POLL)) {
      const slot = new Date(Math.ceil((now.getTime() + 60000) / 900000) * 900000);
      const c = await compose(scope, { text: `${it.title}\n${it.link}`, link: it.link, channels: feed.channels, requireApproval: !!feed.needs_approval, scheduledAt: slot.toISOString() }, { extra: { rssFeedId: feed.id } });
      drafted += c.results.filter((r) => r.id).length; // a post the gate blocked is still kept, as a draft with the failing rule ids
    }
  }
  await q('UPDATE social_rss_feeds SET baselined=1, last_checked_at=?, last_error=NULL WHERE id=? AND workspace_id=?', [now, feed.id, feed.workspace_id]);
  return { drafted, recorded, baseline: !feed.baselined };
}

/** Worker sweep: every active feed not checked in the last 30 minutes. */
export async function pollDueFeeds(opts = {}) {
  const feeds = await q('SELECT f.* FROM social_rss_feeds f JOIN projects p ON p.id = f.project_id AND p.workspace_id = f.workspace_id WHERE f.active=1 AND (f.last_checked_at IS NULL OR f.last_checked_at < NOW() - INTERVAL 30 MINUTE) ORDER BY f.id LIMIT 50');
  let drafted = 0;
  for (const f of feeds) drafted += (await pollFeed(f, opts)).drafted;
  return { feeds: feeds.length, drafted };
}
