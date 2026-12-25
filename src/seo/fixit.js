// SEO Fix-it (2026-11-30, migration 581, behind SEO_FIXIT=1): the executable half of the SEO
// Optimizer. The optimizer's queue is computed per page load and was draft-only — the owner's
// direction is data plus action, so each queue action gets a stable fingerprint, a delivery
// channel, and a row in seo_fix_actions that carries its state across loads.
//
// Channels (by the queue fix's kind):
//   title-meta-draft        -> wp-title-meta: apply the drafted title (+ Rank Math meta) to the
//                              existing WordPress post/page, then read it back.
//   internal-link-insertions-> wp-internal-links: append the drafted link paragraph to each
//                              donor post/page, then read each one back.
//   content-brief / answer-block -> wp-content-draft: deliver the brief to WordPress as a draft
//                              post (createDraft verifies it by read-back; nothing is published —
//                              the writing itself still happens in WordPress).
//   consolidation-plan / audit-fix / anything else -> draft-only, with the reason on the row.
// An item is marked applied_verified ONLY when the change reads back from the live site; a
// partial read-back is applied_unverified with the gap spelled out, a definitive refusal is
// failed (nothing was created, retry is safe), and an unknown outcome is uncertain (never
// auto-retried). Applying is always a human tap — nothing here runs on a schedule.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { safeFetch } from '../util/safe-fetch.js';
import { createDraft, findBySlug, getObject, updateObject, WordPressError } from '../integrations/wordpress.js';

export const fixitDeps = { fetch: safeFetch };

export const STATE_LABELS = {
  proposed: 'proposed — not applied',
  applying: 'applying…',
  applied_verified: 'done — verified on the live site',
  applied_unverified: 'partly applied — see the note',
  failed: 'failed — nothing was created',
  uncertain: 'unconfirmed — check the site',
  draft_only: 'draft only',
};

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- pure planning (no DB, no network) ----------

function fixDigest(fix) {
  if (!fix) return '';
  if (fix.kind === 'title-meta-draft') return `${fix.draftTitles?.[0] || ''}|${fix.draftMeta || ''}`;
  return String(fix.draft || '');
}

export function fingerprint(projectId, action) {
  const fix = action?.fix || {};
  return crypto.createHash('sha256')
    .update(JSON.stringify([projectId, action?.type || '', action?.page || '', action?.query || '', fix.kind || '', fixDigest(fix)]))
    .digest('hex');
}

export function channelFor(action) {
  const kind = action?.fix?.kind || '';
  switch (kind) {
    case 'title-meta-draft':
      return { channel: 'wp-title-meta', label: 'WordPress — apply the title & meta to the page', draftOnlyReason: null };
    case 'internal-link-insertions':
      return { channel: 'wp-internal-links', label: 'WordPress — add the internal links on the donor pages', draftOnlyReason: null };
    case 'content-brief':
    case 'answer-block':
      return { channel: 'wp-content-draft', label: 'WordPress — deliver as a draft post (never published from here)', draftOnlyReason: null };
    case 'consolidation-plan':
      return { channel: 'draft-only', label: 'Draft only', draftOnlyReason: 'Merging pages needs a redirect and a retitle decision per page inside WordPress; there is no safe automatic channel for it yet.' };
    case 'audit-fix':
      return { channel: 'draft-only', label: 'Draft only', draftOnlyReason: 'Audit fixes are page-specific edits worked from the Site Audit detail for each page; there is no single WordPress channel for them yet.' };
    default:
      return { channel: 'draft-only', label: 'Draft only', draftOnlyReason: `No delivery channel exists for "${kind || 'unknown'}" fixes yet.` };
  }
}

export function parseInsertions(fix) {
  const out = [];
  for (const line of String(fix?.draft || '').split('\n')) {
    const m = line.match(/^On (\S+): link to (\S+) with anchor "(.+)"\.?$/);
    if (m) out.push({ donor: m[1], target: m[2], anchor: m[3] });
  }
  return out;
}

export function planFor(action) {
  const fix = action?.fix || {};
  if (fix.kind === 'title-meta-draft') {
    return {
      before: [
        `Title: ${fix.currentTitle || '(no title found in the latest crawl)'}`,
        `Meta description: ${fix.currentMeta || '(none found)'}`,
      ],
      after: [
        `Title: ${fix.draftTitles?.[0] || ''}`,
        `Meta description: ${fix.draftMeta || ''}`,
        ...((fix.draftTitles || []).length > 1 ? [`Alternate drafted titles (the first is applied): ${fix.draftTitles.slice(1).join(' | ')}`] : []),
      ],
    };
  }
  if (fix.kind === 'internal-link-insertions') {
    const insertions = parseInsertions(fix);
    if (insertions.length) {
      return {
        before: insertions.map((i) => `${i.donor} — no link to ${i.target}`),
        after: insertions.map((i) => `${i.donor} — add a link to ${i.target} with anchor "${i.anchor}"`),
      };
    }
  }
  if (fix.kind === 'content-brief' || fix.kind === 'answer-block') {
    return {
      before: ['Nothing in WordPress for this fix yet.'],
      after: String(fix.draft || '').split('\n'),
    };
  }
  return { before: [], after: String(fix.draft || '').split('\n').filter(Boolean) };
}

export function slugOf(pageUrl) {
  try {
    const seg = new URL(pageUrl).pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop();
    return seg ? decodeURIComponent(seg) : '';
  } catch { return ''; }
}

// ---------- the register ----------

export async function syncFixActions(workspaceId, projectId, actions, userId) {
  const items = [];
  for (const action of actions || []) {
    const fp = fingerprint(projectId, action);
    const ch = channelFor(action);
    const plan = planFor(action);
    const payload = JSON.stringify({ action: { type: action.type, page: action.page, query: action.query || null, title: action.title, fix: action.fix }, plan });
    await q(
      `INSERT INTO seo_fix_actions (workspace_id, project_id, fingerprint, action_type, kind, channel, page_url, title, payload, state, detail, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE
         channel = IF(state IN ('proposed','draft_only'), VALUES(channel), channel),
         state = IF(state = 'draft_only' AND VALUES(channel) <> 'draft-only', 'proposed', state),
         title = IF(state IN ('proposed','draft_only'), VALUES(title), title),
         payload = IF(state IN ('proposed','draft_only'), VALUES(payload), payload),
         detail = IF(state = 'draft_only', VALUES(detail), detail)`,
      [workspaceId, projectId, fp, action.type || '', action.fix?.kind || '', ch.channel,
        String(action.page || '').slice(0, 512), String(action.title || '').slice(0, 300), payload,
        ch.channel === 'draft-only' ? 'draft_only' : 'proposed', ch.draftOnlyReason || null, userId || null],
    );
    const row = await one('SELECT * FROM seo_fix_actions WHERE workspace_id=? AND project_id=? AND fingerprint=?', [workspaceId, projectId, fp]);
    items.push({ action, fp, channel: ch, plan, row });
  }
  return items;
}

export async function getFixAction(workspaceId, projectId, fp) {
  return one('SELECT * FROM seo_fix_actions WHERE workspace_id=? AND project_id=? AND fingerprint=?', [workspaceId, projectId, String(fp || '')]);
}

// ---------- applying (one human tap = approve + apply + verify) ----------

async function applyTitleMeta(connection, action, fetchImpl) {
  const fix = action.fix || {};
  const slug = slugOf(action.page);
  if (!slug) throw new WordPressError('This is the home page — it has no slug to look up in WordPress, so its title cannot be applied from here. Set it in WordPress directly.', { definitive: true });
  const newTitle = fix.draftTitles?.[0] || '';
  const newMeta = fix.draftMeta || '';
  if (!newTitle) throw new WordPressError('The queue item carries no drafted title to apply.', { definitive: true });
  const found = await findBySlug(connection, slug, fetchImpl);
  if (!found) throw new WordPressError(`No WordPress post or page with slug "${slug}" exists on ${connection.url}, so there is nothing to apply the title to. The page may live outside WordPress (a static file or another builder).`, { definitive: true });
  const what = found.type === 'pages' ? 'page' : 'post';
  await updateObject(connection, found.type, found.object.id, { title: newTitle, meta: { rank_math_title: newTitle, rank_math_description: newMeta } }, fetchImpl);
  const back = await getObject(connection, found.type, found.object.id, fetchImpl);
  const titleNow = back?.title?.raw ?? back?.title?.rendered ?? '';
  const rmTitle = back?.meta?.rank_math_title || '';
  const rmDesc = back?.meta?.rank_math_description || '';
  const titleOk = titleNow === newTitle || rmTitle === newTitle;
  const metaOk = !newMeta || rmDesc === newMeta;
  if (titleOk && metaOk) {
    return { state: 'applied_verified', externalId: String(found.object.id), detail: `Title${newMeta ? ' and meta description' : ''} applied to ${what} #${found.object.id} and read back from the live site: "${newTitle}".` };
  }
  if (titleOk) {
    return { state: 'applied_unverified', externalId: String(found.object.id), detail: `The title was applied to ${what} #${found.object.id} and read back ("${newTitle}"), but the meta description did not read back — this site does not expose Rank Math meta over the REST API, so paste the description into the page's Rank Math box in WordPress: "${newMeta}". The item stays open until the description reads back.` };
  }
  throw new WordPressError(`The update was accepted but the read-back still shows the old title ("${titleNow || rmTitle || 'none'}"), so the change did not take. The item stays open.`, { definitive: false });
}

async function applyInternalLinks(connection, action, fetchImpl) {
  const insertions = parseInsertions(action.fix);
  if (!insertions.length) throw new WordPressError('The drafted insertions could not be read as donor → target links, so nothing was applied.', { definitive: true });
  const done = [];
  const problems = [];
  for (const ins of insertions) {
    const slug = slugOf(ins.donor);
    if (!slug) { problems.push({ text: `${ins.donor}: the home page has no slug to edit from here`, missing: true }); continue; }
    const found = await findBySlug(connection, slug, fetchImpl);
    if (!found) { problems.push({ text: `${ins.donor}: no WordPress post or page with slug "${slug}"`, missing: true }); continue; }
    const current = String(found.object?.content?.raw || '');
    if (current.includes(ins.target)) { done.push(`${ins.donor} already links to the target`); continue; }
    const block = `\n<!-- wp:paragraph --><p><a href="${esc(ins.target)}">${esc(ins.anchor)}</a></p><!-- /wp:paragraph -->`;
    await updateObject(connection, found.type, found.object.id, { content: current + block }, fetchImpl);
    const back = await getObject(connection, found.type, found.object.id, fetchImpl);
    if (String(back?.content?.raw || '').includes(ins.target)) done.push(`${ins.donor}: link added and read back`);
    else problems.push({ text: `${ins.donor}: the update was accepted but the link did not read back`, missing: false });
  }
  if (!problems.length) return { state: 'applied_verified', externalId: null, detail: `Internal links applied and verified on the live site — ${done.join('; ')}.` };
  if (done.length) return { state: 'applied_unverified', externalId: null, detail: `Partly applied — ${done.join('; ')}. Still open: ${problems.map((p) => p.text).join('; ')}.` };
  throw new WordPressError(`No insertion could be applied: ${problems.map((p) => p.text).join('; ')}`, { definitive: problems.every((p) => p.missing) });
}

async function applyContentDraft(connection, action, fetchImpl) {
  const draftText = String(action.fix?.draft || '');
  if (!draftText.trim()) throw new WordPressError('The queue item carries no draft text to deliver.', { definitive: true });
  const html = draftText.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('\n');
  const post = await createDraft(connection, { title: String(action.title || 'SEO fix brief').slice(0, 300), content: html }, fetchImpl);
  return { state: 'applied_verified', externalId: String(post.id), detail: `Delivered to WordPress as draft #${post.id} and read back there (status: draft — nothing was published). The writing itself happens in WordPress: open the draft, do the work on the target page, then publish there.` };
}

async function applyViaChannel(connection, row, action, fetchImpl) {
  switch (row.channel) {
    case 'wp-title-meta': return applyTitleMeta(connection, action, fetchImpl);
    case 'wp-internal-links': return applyInternalLinks(connection, action, fetchImpl);
    case 'wp-content-draft': return applyContentDraft(connection, action, fetchImpl);
    default: throw new WordPressError(`Channel "${row.channel}" has no apply path.`, { definitive: true });
  }
}

export async function applyFixAction({ workspaceId, projectId, fp, connection, userId }) {
  const row = await getFixAction(workspaceId, projectId, fp);
  if (!row) return { ok: false, state: null, message: 'That fix is no longer in the queue — reload the page.' };
  if (row.state === 'applied_verified') return { ok: false, state: row.state, message: `Already done — verified in WordPress${row.external_id ? ` (#${row.external_id})` : ''}. ${row.detail || ''}` };
  if (row.state === 'draft_only') return { ok: false, state: row.state, message: `Draft only — ${row.detail || 'no delivery channel exists for this fix yet.'}` };
  if (row.state==='uncertain' || row.state==='applied_unverified') {
    return {ok:false,state:row.state,message:'Check WordPress before making another change. This request was not repeated.'};
  }
  if (!connection) return { ok: false, state: row.state, message: 'WordPress is not connected for this project (Settings → Connections), so this fix cannot be applied yet. It stays a draft.' };
  const claim = await q("UPDATE seo_fix_actions SET state='applying', applied_by=? WHERE id=? AND workspace_id=? AND project_id=? AND state IN ('proposed','failed')", [userId || null, row.id, workspaceId,projectId]);
  if (!claim.affectedRows) return { ok: false, state: row.state, message: 'That fix is already being applied — reload the page.' };
  const payload = typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : (row.payload || {});
  try {
    const result = await applyViaChannel(connection, row, payload.action || {}, fixitDeps.fetch);
    await q('UPDATE seo_fix_actions SET state=?, external_id=?, detail=? WHERE id=? AND workspace_id=?', [result.state, result.externalId || null, String(result.detail).slice(0, 500), row.id, workspaceId]);
    return { ok: result.state === 'applied_verified', state: result.state, message: result.detail };
  } catch (e) {
    const state = e?.definitive ? 'failed' : 'uncertain';
    const detail = e?.definitive
      ? `Not applied: ${e.message}`
      : `The apply could not be confirmed: ${e?.message || e} The item stays open — check the site before trying again.`;
    await q('UPDATE seo_fix_actions SET state=?, detail=? WHERE id=? AND workspace_id=?', [state, detail.slice(0, 500), row.id, workspaceId]);
    return { ok: false, state, message: detail };
  }
}
