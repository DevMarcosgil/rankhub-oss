// G-06 Research-query content engine (Dec 27, 2026): content/research-engine — mines
// FAQ / cost / "what happens next" topics from the project's Brain SOPs + tracked
// keywords, drafts pages from the SOPs' own (pricing-scrubbed) words, and holds them in
// an owner review queue. Registered ONLY while CONTENT_ENGINE=1 (config.seo.contentEngine;
// the ia.js catalog entry is gated the same way, so flag-off the tool does not exist).
//
// THE NO-PUBLISH RULE: this module contains no publish call and writes no published
// content anywhere. Approval (owner/admin only) materializes the draft through the sites
// store's importContent, which inserts site_pages.content with published_content NULL —
// an unpublished draft page. Putting it live is the existing site publish flow's job
// (owner/admin in Sites), exactly like a hand-imported page. The pure + DB tests assert
// this file never references the publish path.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { can } from '../security.js';
import { mineTopics, generatePage, scrubInternalPricing, pageToSections, classifyQuery } from '../seo/content-engine.js';
import * as SiteStore from '../sites/store.js';

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const field = (ctx, k) => ctx.input?.params?.[k] ?? ctx.input?.[k] ?? ctx.req?.body?.[k] ?? ctx.req?.query?.[k];

// ---------- store ----------
export async function listQueue(workspaceId, projectId) {
  const rows = await q('SELECT * FROM content_engine_pages WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 200', [workspaceId, projectId]).catch(() => []);
  return rows.map(rowOut);
}
export async function getQueued(workspaceId, projectId, id) {
  const r = await one('SELECT * FROM content_engine_pages WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, Number(id)]);
  return rowOut(r);
}
function rowOut(r) {
  if (!r) return null;
  return {
    id: Number(r.id), kind: r.kind, topic: r.topic, target_query: r.target_query, query_class: r.query_class,
    slug: r.slug, title: r.title, excerpt: r.excerpt, body_md: r.body_md, meta_title: r.meta_title,
    meta_description: r.meta_description, source_doc_ids: parseJson(r.source_doc_ids) || [],
    source_summary: r.source_summary, guard_report: parseJson(r.guard_report) || null,
    status: r.status, site_id: r.site_id == null ? null : Number(r.site_id),
    site_page_id: r.site_page_id == null ? null : Number(r.site_page_id),
    review_note: r.review_note || '', created_at: r.created_at, reviewed_at: r.reviewed_at || null,
  };
}

export async function loadSources(workspaceId, projectId) {
  const procedures = await q(
    "SELECT id, title, body_md FROM brain_documents WHERE workspace_id = ? AND collection = 'procedures' AND status = 'current' AND (project_id = ? OR project_id IS NULL) ORDER BY id LIMIT 100",
    [workspaceId, projectId],
  ).catch(() => []);
  const keywords = await q('SELECT keyword, volume FROM keywords WHERE project_id = ? ORDER BY volume DESC LIMIT 200', [projectId]).catch(() => []);
  return { procedures, keywords };
}

// Mine + generate + queue drafts. Idempotent per slug: a slug already queued in any
// non-rejected state is skipped, so a second run adds only new topics.
export async function generateDrafts(workspaceId, projectId, userId, { businessName = '' } = {}) {
  const { procedures, keywords } = await loadSources(workspaceId, projectId);
  const topics = mineTopics({ procedures, keywords });
  const existing = new Set((await q("SELECT slug FROM content_engine_pages WHERE workspace_id = ? AND project_id = ? AND status != 'rejected'", [workspaceId, projectId]).catch(() => [])).map((r) => r.slug));
  let created = 0;
  const made = [];
  for (const t of topics) {
    if (existing.has(t.slug)) continue;
    const page = generatePage(t, { businessName });
    const docTitles = procedures.filter((d) => t.sourceDocIds.includes(Number(d.id))).map((d) => d.title);
    const summary = [...docTitles.map((x) => `Brain SOP: ${x}`), ...(t.volume ? [`Keyword: ${t.targetQuery} (${t.volume}/mo)`] : [])].join('; ').slice(0, 500);
    const r = await q(
      'INSERT INTO content_engine_pages (workspace_id, project_id, kind, topic, target_query, query_class, slug, title, excerpt, body_md, meta_title, meta_description, source_doc_ids, source_summary, guard_report, status, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,\'draft\',?)',
      [workspaceId, projectId, t.kind, t.topic, t.targetQuery, t.queryClass, page.slug, page.title, page.excerpt, page.bodyMd, page.metaTitle, page.metaDescription, JSON.stringify(t.sourceDocIds), summary, JSON.stringify(page.guard), userId ?? null],
    );
    created++; made.push(Number(r.insertId));
  }
  return { topics, created, made, procedureCount: procedures.length, keywordCount: keywords.length };
}

// Owner edit of a draft. The pricing guard re-runs on edited copy too: an owner (or an
// agent drafting for them) cannot put an internal figure into a queued page by editing.
export async function editDraft(workspaceId, projectId, id, { title, body_md }) {
  const row = await getQueued(workspaceId, projectId, id);
  if (!row) return null;
  if (row.status !== 'draft') throw Object.assign(new Error('Only a draft still in the queue can be edited — approved pages are edited in the site builder.'), { statusCode: 409 });
  const scrubbed = scrubInternalPricing(String(body_md ?? row.body_md));
  await q('UPDATE content_engine_pages SET title = ?, body_md = ?, guard_report = ? WHERE workspace_id = ? AND project_id = ? AND id = ?',
    [String(title ?? row.title).slice(0, 200), scrubbed.text, JSON.stringify({ ...(row.guard_report || {}), editScrub: { removedCount: scrubbed.removedCount, removedKinds: scrubbed.removedKinds } }), workspaceId, projectId, row.id]);
  return getQueued(workspaceId, projectId, id);
}

// Approve = materialize as an UNPUBLISHED native site page (importContent leaves
// published_content NULL). Reject = queue-only. Neither touches any live surface.
export async function reviewDraft(workspaceId, project, user, id, { decision, site_id, note = '' }) {
  const row = await getQueued(workspaceId, project.id, id);
  if (!row) return null;
  if (row.status !== 'draft') throw Object.assign(new Error(`That page is already ${row.status}.`), { statusCode: 409 });
  if (decision === 'reject') {
    await q("UPDATE content_engine_pages SET status = 'rejected', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP(3), review_note = ? WHERE workspace_id = ? AND project_id = ? AND id = ?",
      [user?.id ?? null, String(note).slice(0, 300), workspaceId, project.id, row.id]);
    return { ...row, status: 'rejected' };
  }
  if (decision !== 'approve') throw Object.assign(new Error('decision must be approve or reject'), { statusCode: 400 });
  const siteId = Number(site_id || row.site_id || 0);
  if (!siteId) throw Object.assign(new Error('Pick the site this page belongs to (site_id) — approval files the draft onto that site, unpublished.'), { statusCode: 400 });
  const scope = { workspaceId, projectId: project.id, userId: user?.id ?? null, admin: true };
  const made = await SiteStore.importContent(scope, { site_id: siteId, title: row.title, step_kind: 'page', slug: row.slug, content: pageToSections(row.body_md) });
  await q("UPDATE content_engine_pages SET status = 'approved', site_id = ?, site_page_id = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP(3), review_note = ? WHERE workspace_id = ? AND project_id = ? AND id = ?",
    [siteId, Number(made.id), user?.id ?? null, String(note).slice(0, 300), workspaceId, project.id, row.id]);
  return { ...row, status: 'approved', site_id: siteId, site_page_id: Number(made.id), site_slug: made.slug };
}

// ---------- tool ----------
registerTool('content/research-engine', async (ctx) => {
  const { workspace, project, user } = ctx;
  if (!project) return { state: 'empty', message: 'Create a project first. The content engine drafts pages per business (project).', actions: [{ label: 'New project', href: '/projects/new' }] };
  const query = ctx.req?.query || {};
  const action = String(field(ctx, 'action') || query.action || '');
  let notice = null;

  if (ctx.input?.run && action) {
    try {
      if (action === 'generate') {
        const out = await generateDrafts(workspace.id, project.id, user?.id, { businessName: project.name || '' });
        notice = out.created
          ? `Drafted ${out.created} new page(s) into the review queue from ${out.procedureCount} Brain SOP(s) and ${out.keywordCount} tracked keyword(s). Nothing is published — every page waits for owner approval below.`
          : `No new drafts: ${out.topics.length} topic(s) mined from ${out.procedureCount} Brain SOP(s) and ${out.keywordCount} tracked keyword(s), all already in the queue. Add SOPs to the Brain or track more research keywords to grow the list.`;
      } else if (action === 'edit') {
        const saved = await editDraft(workspace.id, project.id, field(ctx, 'page_id'), { title: field(ctx, 'title'), body_md: field(ctx, 'draft') });
        notice = saved ? `Draft #${saved.id} saved (the pricing guard re-ran on the edit).` : 'That draft was not found in this project.';
      } else if (action === 'approve' || action === 'reject') {
        if (!can(ctx.req?.auth, 'admin')) return { state: 'empty', statusCode: 403, message: 'Only an owner or admin can approve or reject a generated page.' };
        const done = await reviewDraft(workspace.id, project, user, field(ctx, 'page_id'), { decision: action, site_id: field(ctx, 'site_id'), note: field(ctx, 'note') || '' });
        notice = !done ? 'That draft was not found in this project.'
          : action === 'reject' ? `Draft #${done.id} rejected. Nothing was filed anywhere.`
            : `Draft #${done.id} approved and filed as an UNPUBLISHED page (/${done.site_slug}) on site ${done.site_id}. It is not live — publish it from Sites when you are ready.`;
      } else {
        notice = `Unknown action "${action}". Actions: generate, edit, approve, reject.`;
      }
    } catch (e) { notice = `${action} failed: ${e.message}`; }
  }

  const queue = await listQueue(workspace.id, project.id);
  const drafts = queue.filter((p) => p.status === 'draft');
  const approved = queue.filter((p) => p.status === 'approved');
  const rejected = queue.filter((p) => p.status === 'rejected');
  const { procedures, keywords } = await loadSources(workspace.id, project.id);
  const topics = mineTopics({ procedures, keywords });
  const queuedSlugs = new Set(queue.filter((p) => p.status !== 'rejected').map((p) => p.slug));
  const freshTopics = topics.filter((t) => !queuedSlugs.has(t.slug));
  const scrubbedTotal = queue.reduce((s, p) => s + Number(p.guard_report?.removedCount || 0), 0);

  const tables = [];
  if (drafts.length) tables.push({
    title: 'Review queue — drafts waiting for the owner (approve files an unpublished page; nothing here is live)',
    columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'kind', label: 'Kind' }, { key: 'title', label: 'Draft page' }, { key: 'query', label: 'Target query' }, { key: 'class', label: 'Query class' }, { key: 'source', label: 'Built from' }, { key: 'guard', label: 'Pricing lines removed', align: 'right' }],
    rows: drafts.map((p) => ({ id: p.id, kind: p.kind, title: p.title, query: p.target_query, class: p.query_class, source: p.source_summary || '—', guard: p.guard_report?.removedCount ?? 0 })),
    note: 'Approve: POST ?run=1&action=approve with page_id + site_id. Edit: ?run=1&action=edit with page_id + draft (full markdown). Reject: ?run=1&action=reject with page_id. Approve/reject are owner/admin only.',
  });
  if (freshTopics.length) tables.push({
    title: 'Topics mined but not yet drafted (run action=generate)',
    columns: [{ key: 'kind', label: 'Kind' }, { key: 'topic', label: 'Topic' }, { key: 'query', label: 'Target query' }, { key: 'class', label: 'Query class' }],
    rows: freshTopics.map((t) => ({ kind: t.kind, topic: t.topic, query: t.targetQuery, class: t.queryClass })),
  });
  if (approved.length) tables.push({
    title: 'Approved — filed as unpublished site pages (publish from Sites, not here)',
    columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'title', label: 'Page' }, { key: 'slug', label: 'Slug' }, { key: 'site', label: 'Site', align: 'right' }],
    rows: approved.map((p) => ({ id: p.id, title: p.title, slug: p.slug, site: p.site_id ?? '—' })),
  });
  if (rejected.length) tables.push({
    title: 'Rejected',
    columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'title', label: 'Page' }, { key: 'note', label: 'Note' }],
    rows: rejected.map((p) => ({ id: p.id, title: p.title, note: p.review_note || '—' })),
  });

  return {
    state: queue.length || topics.length ? 'ok' : 'empty',
    message: notice || (queue.length ? undefined : 'No drafts yet. The engine mines topics from this project\'s Brain SOPs (procedures) and tracked keywords — run action=generate to draft the first batch into the review queue.'),
    kpis: [
      { label: 'Drafts awaiting review', value: drafts.length },
      { label: 'Approved (unpublished pages)', value: approved.length },
      { label: 'Topics mined', value: topics.length },
      { label: 'Internal-pricing lines removed', value: scrubbedTotal },
    ],
    tables,
    view: 'content-research-engine',
    extra: { queue, topics: freshTopics },
    source: { name: 'RankHub database (brain_documents procedures + keywords + content_engine_pages)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: 'Research-query engine (G-06): AI Overviews appear on 92% of informational / 97% of hybrid queries but only 15% of pure local-intent queries (Whitespark), so topic mining keeps informational + hybrid queries and skips pure local ones. Topics come from Brain SOP headings (question headings -> FAQ, cost headings -> cost pages, process headings -> what-happens-next) + the SOP itself as a process page + tracked keywords. Drafts are assembled from the SOPs\' own scrubbed sentences: scrubInternalPricing drops any sentence with a currency figure, per-unit rate, margin figure or rate-card language before assembly and again after (guard report stores labels + counts only, never the figures). Copy doctrine: benefits lead, price late — the only price-shaped line is the closing written-quote CTA, with no figures. NOTHING PUBLISHES: approval (owner/admin) files the draft as an unpublished native site page via the sites store import path (published_content stays NULL); going live remains the existing Sites publish flow.',
  };
});
