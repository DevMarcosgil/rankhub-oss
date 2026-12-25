// Social comments inbox, post sync, statistics, review-to-post and AI drafting (GHL parity wave 2, lane 13).
// Reads use the tokens RankHub already holds (the Facebook Page connection); Instagram and LinkedIn reads go through
// src/social/networks.js and say what they need when there is no credential. The only call that posts anything public
// from here is sendReply, and the tool only offers it to an owner or admin after they press "Send reply".
import { q, one } from '../db.js';
import { fail, tx, createContact } from '../crm/store.js';
import { getToggles } from '../crm/account-w16.js'; // W1.6 D-A1-102
import { emitEvent } from '../crm/events.js';
import * as meta from '../integrations/meta.js';
import * as claude from '../integrations/claude.js';
import * as nets from './networks.js';
import { compose, CHANNEL_KEYS } from './planner.js';

export const COMMENT_NETWORKS = ['facebook', 'instagram'];
export const COMMENT_EVENT = { facebook: 'facebook_comment_s_on_a_post', instagram: 'instagram_comment_s_on_a_post' };

const clip = (v, n) => String(v ?? '').slice(0, n);
const dateOf = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

/**
 * Stores one network comment once (unique per project + network + comment id). A new comment finds or creates the
 * commenter's contact and raises the workflow event for the network. `selfIds` are our own page/account ids: a comment
 * from them (our reply) is stored as handled and raises nothing.
 */
export async function recordComment(scope, c, { selfIds = [] } = {}) {
  const network = String(c.network || '');
  if (!COMMENT_NETWORKS.includes(network)) fail(400, 'Unknown network');
  const externalId = clip(c.externalId, 191);
  const body = clip(c.text, 4000).trim();
  if (!externalId || !body) return { stored: false, reason: 'empty' };
  const own = selfIds.map(String).includes(String(c.authorId || ''));
  return tx(async (db) => {
    const ins = await db.run('INSERT IGNORE INTO social_comments (workspace_id, project_id, network, post_external_id, external_id, author_id, author_name, body, commented_at, status) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, network, clip(c.postExternalId, 191), externalId, clip(c.authorId, 191), clip(c.authorName, 160), body, dateOf(c.at), own ? 'handled' : 'new']);
    if (!ins.affectedRows) return { stored: false, duplicate: true };
    if (own) return { stored: true, id: ins.insertId, own: true };
    let contactId = null;
    if (c.authorId) {
      const prev = await db.get('SELECT contact_id FROM social_comments WHERE workspace_id=? AND project_id=? AND network=? AND author_id=? AND contact_id IS NOT NULL ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId, network, clip(c.authorId, 191)]);
      if (prev) {
        const live = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [prev.contact_id, scope.workspaceId, scope.projectId]);
        if (live) contactId = live.id;
      }
    }
    if (!contactId && network === 'facebook' && clip(c.authorName, 160).trim() && (await getToggles(scope.workspaceId, db)).merge_facebook_by_name) {
      // W1.6 D-A1-102: with "merge Facebook contacts by name" on, a commenter whose full name matches exactly one live contact joins that contact.
      const same = await db.all('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND LOWER(name)=LOWER(?) AND merged_into_id IS NULL AND deleted_at IS NULL AND is_sample=0 LIMIT 2', [scope.workspaceId, scope.projectId, clip(c.authorName, 160).trim()]);
      if (same.length === 1) contactId = same[0].id;
    }
    if (!contactId) {
      const made = await createContact(db, scope, { name: clip(c.authorName, 160).trim() || `${network === 'facebook' ? 'Facebook' : 'Instagram'} commenter`, source: network });
      contactId = made.id;
    }
    await db.run('UPDATE social_comments SET contact_id=? WHERE id=? AND workspace_id=?', [contactId, ins.insertId, scope.workspaceId]);
    await emitEvent(db, scope, COMMENT_EVENT[network], contactId, { network, post_id: clip(c.postExternalId, 191), comment_id: externalId, text: body.slice(0, 1000), keyword: body.toLowerCase().slice(0, 1000), author_name: clip(c.authorName, 160) });
    return { stored: true, id: ins.insertId, contactId };
  });
}

/** Facebook comments through the Page token already connected. */
export async function pullFacebookComments(scope, { http } = {}) {
  if (!meta.isConfigured()) throw Object.assign(new Error('Connect a Facebook Page first.'), { code: 'needs_credentials', needs: meta.needs() });
  const rows = await meta.pageComments({ limit: 10, http });
  let stored = 0;
  for (const c of rows) {
    const r = await recordComment(scope, { network: 'facebook', postExternalId: c.postId, externalId: c.id, authorId: c.authorId, authorName: c.authorName, text: c.text, at: c.at }, { selfIds: [meta.pageId()] });
    if (r.stored) stored++;
  }
  return { read: rows.length, stored };
}

/** Instagram comments of the account's newest posts (needs the Instagram credential). */
export async function pullInstagramComments(scope, { http } = {}) {
  const media = await nets.instagramMedia({ http, limit: 10 });
  let read = 0; let stored = 0;
  for (const m of media) {
    const comments = await nets.instagramComments(m.id, { http });
    for (const c of comments) {
      read++;
      const r = await recordComment(scope, { network: 'instagram', postExternalId: m.id, externalId: c.id, authorId: c.authorId, authorName: c.authorName, text: c.text, at: c.at });
      if (r.stored) stored++;
    }
  }
  return { read, stored };
}

export async function listComments(scope, { status = '' } = {}) {
  const where = ['workspace_id=?', 'project_id=?']; const args = [scope.workspaceId, scope.projectId];
  if (['new', 'handled'].includes(status)) { where.push('status=?'); args.push(status); }
  return q(`SELECT id, network, post_external_id, author_name, body, commented_at, contact_id, status, reply_draft, replied_at FROM social_comments WHERE ${where.join(' AND ')} ORDER BY COALESCE(commented_at, created_at) DESC, id DESC LIMIT 200`, args);
}

export async function saveReplyDraft(scope, id, text) {
  const body = clip(text, 1500).trim();
  if (!body) fail(400, 'Write the reply');
  const r = await q('UPDATE social_comments SET reply_draft=? WHERE id=? AND workspace_id=? AND project_id=?', [body, Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Comment not found');
  return { id: Number(id) };
}

export async function markHandled(scope, id) {
  const r = await q('UPDATE social_comments SET status="handled" WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Comment not found');
  return { id: Number(id) };
}

/** Posts the saved reply draft publicly under the comment (Facebook only). The caller has already checked owner/admin. */
export async function sendReply(scope, id, { http } = {}) {
  const c = await one('SELECT id, network, external_id, reply_draft, replied_at FROM social_comments WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Comment not found');
  if (c.replied_at) fail(409, 'This comment was already answered');
  if (!c.reply_draft) fail(400, 'Save a reply draft first');
  if (c.network !== 'facebook') fail(400, 'Replies are sent for Facebook comments only; answer Instagram in the app');
  if (!meta.isConfigured()) fail(409, 'Connect a Facebook Page first');
  // Claim the row before the network call so a double press cannot post twice.
  const claim = await q('UPDATE social_comments SET replied_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND replied_at IS NULL', [c.id, scope.workspaceId, scope.projectId]);
  if (!claim.affectedRows) fail(409, 'This comment was already answered');
  try { await meta.replyToComment(c.external_id, c.reply_draft, { http }); } catch (e) {
    await q('UPDATE social_comments SET replied_at=NULL WHERE id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId]);
    throw e;
  }
  await q('UPDATE social_comments SET status="handled" WHERE id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId]);
  return { id: c.id };
}

// ---------- post sync ----------

/** Imports the Page's / account's existing posts into the planner as published rows (once each). Nothing is posted. */
export async function syncPosts(scope, { http } = {}) {
  const found = [];
  const notes = [];
  if (meta.isConfigured()) { for (const p of await meta.publishedPosts({ limit: 25, http })) found.push({ channel: 'facebook', id: p.id, text: p.text, at: p.at, url: p.url }); } else notes.push('Facebook: connect a Page');
  if (nets.isConnected('instagram')) { for (const m of await nets.instagramMedia({ http, limit: 25 })) found.push({ channel: 'instagram', id: m.id, text: m.text, at: m.at, url: m.url }); } else notes.push(`Instagram: needs ${nets.NETWORKS.instagram.env.join(', ')}`);
  let imported = 0;
  for (const p of found) {
    const have = await one('SELECT id FROM social_posts WHERE project_id=? AND channel=? AND external_id=?', [scope.projectId, p.channel, p.id]);
    if (have) continue;
    await q('INSERT INTO social_posts (project_id, channel, body, status, external_id, post_url, published_at, scheduled_at, created_by) VALUES (?,?,?,"published",?,?,?,?,?)', [scope.projectId, p.channel, clip(p.text, 5000) || '(no text)', p.id, clip(p.url, 500) || null, dateOf(p.at), dateOf(p.at), scope.userId ?? null]);
    imported++;
  }
  return { imported, seen: found.length, notes };
}

// ---------- statistics ----------

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'object' && v ? Object.values(v).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0) : null);

async function saveStats(scope, network, scopeKind, ref, metrics) {
  let n = 0;
  for (const [metric, value] of Object.entries(metrics)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    await q('INSERT INTO social_stats (workspace_id, project_id, network, scope, ref, metric, value) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, network, scopeKind, clip(ref, 191), clip(metric, 80), value]);
    n++;
  }
  return n;
}

/** Reads the networks' own numbers and stores one snapshot. Returns what was stored and what could not be read. */
export async function refreshStats(scope, { http } = {}) {
  const out = { stored: 0, notes: [] };
  if (meta.isConfigured()) {
    try {
      const page = await meta.pageInsights({ http });
      const m = {};
      for (const d of page.data || []) { const last = (d.values || []).at(-1); const v = num(last?.value); if (v != null) m[d.name] = v; }
      out.stored += await saveStats(scope, 'facebook', 'page', '', m);
      for (const u of page.unavailable || []) out.notes.push(`Facebook ${u.metric}: not available from Meta`);
    } catch (e) { out.notes.push(`Facebook page: ${String(e.message).slice(0, 160)}`); }
    try {
      const posts = await meta.pagePosts({ limit: 10, http });
      for (const p of posts.data || []) {
        const m = {};
        for (const d of p.insights?.data || []) { const v = num((d.values || [])[0]?.value); if (v != null) m[d.name] = v; }
        out.stored += await saveStats(scope, 'facebook', 'post', p.id, m);
      }
    } catch (e) { out.notes.push(`Facebook posts: ${String(e.message).slice(0, 160)}`); }
  } else out.notes.push('Facebook: connect a Page');
  if (nets.isConnected('instagram')) {
    try {
      const media = await nets.instagramMedia({ http, limit: 25 });
      for (const m of media) out.stored += await saveStats(scope, 'instagram', 'post', m.id, { likes: m.likes, comments: m.comments });
    } catch (e) { out.notes.push(`Instagram: ${String(e.message).slice(0, 160)}`); }
  } else out.notes.push(`Instagram: needs ${nets.NETWORKS.instagram.env.join(', ')}`);
  if (nets.isConnected('linkedin')) {
    try { out.stored += await saveStats(scope, 'linkedin', 'page', '', await nets.linkedinStats({ http })); } catch (e) { out.notes.push(`LinkedIn: ${String(e.message).slice(0, 160)}`); }
  } else out.notes.push(`LinkedIn: needs ${nets.NETWORKS.linkedin.env.join(', ')} (company Pages only)`);
  return out;
}

/** Newest stored value per (network, scope, ref, metric). */
export async function latestStats(scope) {
  return q(`SELECT s.network, s.scope, s.ref, s.metric, s.value, s.fetched_at FROM social_stats s
    WHERE s.workspace_id=? AND s.project_id=? AND s.fetched_at = (SELECT MAX(t.fetched_at) FROM social_stats t WHERE t.workspace_id=s.workspace_id AND t.project_id=s.project_id AND t.network=s.network AND t.scope=s.scope AND t.ref=s.ref AND t.metric=s.metric)
    ORDER BY s.network, s.scope, s.ref, s.metric LIMIT 500`, [scope.workspaceId, scope.projectId]);
}

// ---------- review to post ----------

const firstNameInitial = (name) => { const p = String(name || '').trim().split(/\s+/).filter(Boolean); return p.length > 1 ? `${p[0]} ${p.at(-1)[0].toUpperCase()}.` : p[0] || 'A customer'; };
const SOURCE_LABEL = { google: 'Google', facebook: 'Facebook', manual: 'customer', import: 'customer' };

/**
 * Draft a post from a recorded review. Only 4 and 5 star reviews are used, the reviewer is shown as first name and last
 * initial, and the post waits for approval: nothing is scheduled. Words come from the review as written.
 */
export async function postFromReview(scope, reviewId, { channels = ['facebook'] } = {}) {
  const r = await one('SELECT id, source, author, rating, body FROM crm_reviews WHERE id=? AND workspace_id=? AND project_id=?', [Number(reviewId), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Review not found');
  if (Number(r.rating) < 4) fail(400, 'Only 4 and 5 star reviews are turned into posts');
  const quote = String(r.body).replace(/\s+/g, ' ').trim();
  if (!quote) fail(400, 'This review has no text');
  const cut = quote.length > 420 ? `${quote.slice(0, 417).replace(/\s+\S*$/, '')}...` : quote;
  const text = `"${cut}"\n${firstNameInitial(r.author)}, ${SOURCE_LABEL[r.source] || 'customer'} review, ${Number(r.rating)} stars`;
  const c = await compose(scope, { text, channels, requireApproval: true });
  return { reviewId: r.id, ...c };
}

// ---------- AI draft ----------

/** Drafts post text sized to a network with the existing Claude helper. Returns text only; nothing is saved or posted. */
export async function draftWithAi(scope, { topic, network = 'facebook', tone = 'friendly and plain' } = {}, { complete = claude.complete } = {}) {
  const subject = clip(topic, 600).trim();
  if (!subject) fail(400, 'Say what the post is about');
  if (!CHANNEL_KEYS.includes(network)) fail(400, 'Unknown channel');
  if (!claude.isConfigured() && complete === claude.complete) throw Object.assign(new Error('Claude is not configured (ANTHROPIC_API_KEY).'), { code: 'needs_credentials', needs: claude.needsClaude() });
  const limit = Math.min(nets.NETWORKS[network]?.max || 1500, 1500);
  const r = await complete({ system: `You write one social media post for a small local business. Plain words, no emojis, no hashtags unless asked, no invented prices, numbers, reviews or claims, no phone numbers. Maximum ${limit} characters. Reply with the post text only.`, user: `Network: ${nets.NETWORKS[network]?.label || network}\nTone: ${clip(tone, 80)}\nAbout: ${subject}`, maxTokens: 600 });
  const text = clip(String(r.text || '').trim(), limit);
  if (!text) fail(502, 'The model returned no text');
  return { text, network, model: r.model || null };
}
