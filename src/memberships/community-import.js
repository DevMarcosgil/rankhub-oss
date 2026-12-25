// src/memberships/community-import.js - Skool import by CSV (GHL parity wave 8, D-A4-121): members and posts from a Skool export
// go into one community group. Off unless CRM_COMMUNITY_IMPORT=1. Staff owner or admin only (src/tools/crm-memberships.js).
//   members CSV  header row with email and name. Each row is a member of the project (made from its contact when new) and joins the group.
//   posts CSV    header row with author_email, body, and optionally title and created_at (ISO date). The post goes into the group's
//                first open channel, as a visible post, with no points and no notice. created_at keeps the original time when given.
// Two steps: a preview and an apply. Both run the same plan(), so the preview lists exactly what apply will refuse. The preview writes
// nothing. Apply runs with skipAutomations (src/context.js): the contacts and joins it makes start no workflow, no event is emitted, and
// nothing is sent. Consent: the import writes no crm_consent row, so an imported contact has no consent record until someone records one.
// Refused, with the line number: a blocked member, a membership that was revoked (never re-activated), an email that belongs to a
// deleted or merged contact, an author who is not an active member of the community.
// Re-running apply is safe: an existing active member is reused, and a post with the same author, title and body that an earlier import
// made (imported_from = 'skool-csv') is skipped. Every query names workspace_id and project_id.
import { tx } from '../crm/store.js';
import { withFlags } from '../context.js';
import { parseCsv } from '../util/csv.js';
import { addMember } from './members.js';
import { joinGroup, groupOf } from './groups-core.js';
import { idOf, bad, clip } from './util.js';

export const IMPORT_MAX_ROWS = 2000;   // per file
export const IMPORT_SOURCE = 'skool-csv';
const own = (scope) => [scope.workspaceId, scope.projectId];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Only an explicit yes applies. A string "0", "false" or "no" is a preview.
export const isApply = (v) => v === true || v === 1 || v === '1' || v === 'yes';

function table(text, label) {
  if (!String(text || '').trim()) return { header: null, rows: [] };
  const all = parseCsv(String(text), { maxBytes: 1000000 });
  if (!all.length) return { header: null, rows: [] };   // only commas or blank lines: no rows, not an error
  if (all.length - 1 > IMPORT_MAX_ROWS) bad(`${label} has more than ${IMPORT_MAX_ROWS} rows; split the file`, 400);
  const header = all[0].map((h) => String(h).trim().toLowerCase());
  return { header, rows: all.slice(1).map((cells, i) => ({ line: i + 2, cells })) };
}
const col = (header, name) => (header ? header.indexOf(name) : -1);
const cell = (row, i) => (i >= 0 ? String(row.cells[i] ?? '').trim() : '');

export function parseMembers(text) {
  const t = table(text, 'Members file');
  const out = { rows: [], errors: [] };
  if (!t.header) return out;
  const iEmail = col(t.header, 'email'); const iName = col(t.header, 'name');
  if (iEmail < 0) bad('Members file needs an email column', 400);
  for (const r of t.rows) {
    const email = cell(r, iEmail).toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) { out.errors.push({ line: r.line, reason: 'Email is not valid' }); continue; }
    const name = clip(cell(r, iName) || email.split('@')[0], 120, 'Name', { min: 1 });
    out.rows.push({ line: r.line, email, name });
  }
  return out;
}

export function parsePosts(text) {
  const t = table(text, 'Posts file');
  const out = { rows: [], errors: [] };
  if (!t.header) return out;
  const iAuthor = col(t.header, 'author_email'); const iBody = col(t.header, 'body');
  const iTitle = col(t.header, 'title'); const iAt = col(t.header, 'created_at');
  if (iAuthor < 0 || iBody < 0) bad('Posts file needs author_email and body columns', 400);
  for (const r of t.rows) {
    const author = cell(r, iAuthor).toLowerCase();
    const body = cell(r, iBody);
    if (!EMAIL_RE.test(author)) { out.errors.push({ line: r.line, reason: 'author_email is not valid' }); continue; }
    if (!body) { out.errors.push({ line: r.line, reason: 'Post body is empty' }); continue; }
    if (body.length > 5000) { out.errors.push({ line: r.line, reason: 'Post body is longer than 5000 characters' }); continue; }
    const raw = cell(r, iAt);
    let createdAt = null;
    if (raw) {
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) { out.errors.push({ line: r.line, reason: 'created_at is not a date' }); continue; }
      createdAt = d;
    }
    out.rows.push({ line: r.line, author, title: clip(cell(r, iTitle), 160, 'Title') || null, body, createdAt });
  }
  return out;
}

// The decisions, read-only: the accepted members, the refused rows with line numbers, the accepted posts, and the member id each
// accepted author already has (null for a member the apply step creates).
async function plan(db, scope, groupId, members, posts) {
  const refused = { members: [...members.errors], posts: [...posts.errors] };
  const accepted = []; const seen = new Set();
  for (const m of members.rows) {
    if (seen.has(m.email)) continue;   // the same email twice in one file counts once
    seen.add(m.email);
    const live = await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL', [...own(scope), m.email]);
    if (!live) {
      const dead = await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=?', [...own(scope), m.email]);
      if (dead) { refused.members.push({ line: m.line, reason: 'This email belongs to a deleted or merged contact' }); continue; }
      accepted.push({ ...m, memberId: null }); continue;
    }
    const mem = await db.get('SELECT id, status FROM mem_members WHERE workspace_id=? AND project_id=? AND contact_id=?', [...own(scope), live.id]);
    if (mem && mem.status !== 'active') { refused.members.push({ line: m.line, reason: 'This member is blocked; not re-activated' }); continue; }
    if (mem) {
      const gm = await db.get('SELECT status FROM mem_group_members WHERE workspace_id=? AND project_id=? AND group_id=? AND member_id=?', [...own(scope), groupId, mem.id]);
      if (gm && gm.status !== 'active') { refused.members.push({ line: m.line, reason: 'Membership in this community was revoked; not re-activated' }); continue; }
    }
    accepted.push({ ...m, memberId: mem ? Number(mem.id) : null });
  }
  const byEmail = new Map(accepted.map((m) => [m.email, m]));
  const acceptedPosts = [];
  for (const p of posts.rows) {
    if (byEmail.has(p.author)) { acceptedPosts.push({ ...p, memberId: byEmail.get(p.author).memberId }); continue; }
    // Not in the members file: the author must already be an active member of this community.
    const mem = await db.get(`SELECT m.id FROM mem_members m JOIN mem_group_members gm ON gm.member_id=m.id AND gm.workspace_id=m.workspace_id AND gm.project_id=m.project_id
      WHERE m.workspace_id=? AND m.project_id=? AND m.status='active' AND gm.group_id=? AND gm.status='active' AND LOWER(m.email)=? LIMIT 1`, [...own(scope), groupId, p.author]);
    if (!mem) { refused.posts.push({ line: p.line, reason: 'Author is not an active member of this community' }); continue; }
    acceptedPosts.push({ ...p, memberId: Number(mem.id) });
  }
  return { members: accepted, posts: acceptedPosts, refused };
}

export async function importSkool(scope, input = {}) {
  const groupId = idOf(input.group_id, 'Group');
  const members = parseMembers(input.members_csv);
  const posts = parsePosts(input.posts_csv);
  if (!isApply(input.apply)) {
    const pl = await tx(async (db) => {
      const group = await groupOf(db, scope, groupId);
      if (group.status !== 'active') bad('That group is archived', 409);
      return plan(db, scope, groupId, members, posts);
    });
    return {
      mode: 'preview', group_id: groupId,
      preview: { members: { valid: pl.members.length, refused: pl.refused.members }, posts: { valid: pl.posts.length, refused: pl.refused.posts } },
    };
  }
  // Apply: no workflow starts, no event fires, nothing is sent (see the header).
  return withFlags({ skipAutomations: true }, () => tx(async (db) => {
    const group = await groupOf(db, scope, groupId);
    if (group.status !== 'active') bad('That group is archived', 409);
    const channel = await db.get('SELECT id FROM mem_channels WHERE group_id=? AND workspace_id=? AND project_id=? AND private=0 AND archived_at IS NULL ORDER BY position, id LIMIT 1', [groupId, ...own(scope)]);
    const pl = await plan(db, scope, groupId, members, posts);
    if (pl.posts.length && !channel) bad('This community has no open channel for the posts. Add one first.', 409);
    const result = { mode: 'applied', group_id: groupId, members_added: 0, members_existing: 0, joined: 0, posts_added: 0, posts_skipped: 0, refused: [...pl.refused.members, ...pl.refused.posts] };
    const idByEmail = new Map();
    for (const m of pl.members) {
      // A duplicate-email 409 raised meanwhile (a contact made since the plan) refuses this row; the import goes on.
      try {
        const row = await addMember(scope, { email: m.email, name: m.name }, db);
        idByEmail.set(m.email, row.id);
        if (row.existed) result.members_existing += 1; else result.members_added += 1;
        const j = await joinGroup(db, scope, row.id, groupId, { role: 'member', source: 'import' });
        if (j.joined) result.joined += 1;
      } catch (e) {
        if (e.statusCode !== 409) throw e;
        result.refused.push({ line: m.line, reason: e.message });
      }
    }
    for (const p of pl.posts) {
      const memberId = idByEmail.get(p.author) ?? p.memberId;
      if (!memberId) { result.refused.push({ line: p.line, reason: 'Author is not an active member of this community' }); continue; }
      const dup = await db.get("SELECT id FROM mem_posts WHERE workspace_id=? AND project_id=? AND group_id=? AND member_id=? AND imported_from=? AND body=? AND COALESCE(title,'')=?",
        [...own(scope), groupId, memberId, IMPORT_SOURCE, p.body, p.title || '']);
      if (dup) { result.posts_skipped += 1; continue; }
      await db.run('INSERT INTO mem_posts (workspace_id, project_id, group_id, channel_id, member_id, title, body, status, imported_from, created_at) VALUES (?,?,?,?,?,?,?,?,?,COALESCE(?, CURRENT_TIMESTAMP(3)))',
        [...own(scope), groupId, channel.id, memberId, p.title, p.body, 'visible', IMPORT_SOURCE, p.createdAt]);
      result.posts_added += 1;
    }
    return result;
  }));
}
