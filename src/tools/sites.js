// Website Builder WB-2 — harness tools (WEBSITE_BUILDER only; this module
// loads only while the flag is on, and the ia.js toolkit block exists only
// then too, so flag-off these tools do not exist and dispatch answers 404
// unknown_tool). Project-scoped: the project is the credential's project
// context (ctx.project), never a parameter that could cross projects.
// Every write goes through the sites store's snapshot path, so harness/AI
// edits are versioned and undoable exactly like in-app chat edits (§3.2).
import { registerTool } from './registry.js';
import { config } from '../config.js';
import * as S from '../webbuilder/store.js';

const ok = (extra) => ({ state: 'ok', ...extra });
const noProject = () => ({ state: 'empty', statusCode: 404, message: 'Sites belong to a project — no project is in scope for this credential.' });
const notFound = () => ({ state: 'empty', statusCode: 404, message: 'That site does not exist in this project.' });
const field = (ctx, k) => ctx.input?.params?.[k] ?? ctx.input?.[k] ?? ctx.req?.body?.[k] ?? ctx.req?.query?.[k];
// The tool runner flattens args through toQuery(): an array of objects
// arrives as one JSON string in the query. Parse it back, from any source.
const opsOf = (ctx) => {
  let ops = field(ctx, 'ops');
  if (typeof ops === 'string') { try { ops = JSON.parse(ops); } catch { return null; } }
  return Array.isArray(ops) ? ops : null;
};
const scope = (ctx) => ({ ws: ctx.workspace.id, project: ctx.project?.id });

async function listTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const sites = await S.listSites(ws, project);
  return ok({
    title: 'Sites — Website Builder',
    kpis: [{ label: 'Sites', value: sites.length }, { label: 'Templates', value: S.listTemplates().length }],
    tables: [
      { title: 'Your sites', columns: [{ key: 'name', label: 'Site' }, { key: 'template', label: 'Template' }, { key: 'status', label: 'Status' }, { key: 'draft', label: 'Draft', align: 'right' }, { key: 'live', label: 'Live', align: 'right' }], rows: sites.map((s) => ({ name: s.name, template: s.template_slug, status: s.status, draft: `v${s.head_seq}`, live: s.live_seq ? `v${s.live_seq}` : '—' })) },
      { title: 'Template catalog', columns: [{ key: 'name', label: 'Template' }, { key: 'category', label: 'Category' }, { key: 'pages', label: 'Pages', align: 'right' }], rows: S.listTemplates().map((t) => ({ name: t.name, category: t.category, pages: t.page_count })) },
    ],
    extra: { sites, templates: S.listTemplates() },
  });
}

async function getTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const site = await S.getSite(ws, project, field(ctx, 'site_id') ?? field(ctx, 'slug'));
  if (!site) return notFound();
  const draft = await S.getDraft(site);
  const hist = await S.history(ws, project, site.id);
  return ok({ title: `Site — ${site.name}`, extra: { site, draft: draft?.snapshot ?? null, versions: hist.length } });
}

async function createTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  try {
    const { site, snapshot } = await S.createSite(ws, project, { template_slug: field(ctx, 'template_slug'), name: field(ctx, 'name'), business_name: field(ctx, 'business_name'), study_category: field(ctx, 'study_category') }, 'harness', ctx.user?.id ?? null);
    return ok({ title: 'Site created', flash: `${site.name} created from ${site.template_slug} — draft v1. Edit it with sites/chat-style apply_edit, then sites/publish.`, extra: { site, snapshot } });
  } catch (e) { return { state: 'empty', statusCode: e.statusCode || 400, message: e.message }; }
}

async function applyEditTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const ops = opsOf(ctx);
  if (!ops || !ops.length) return { state: 'empty', statusCode: 400, message: 'ops must be a non-empty array of structured edits (set_token, set_text, add_section, remove_section, move_section, set_business_name).' };
  try {
    const out = await S.applyEdit(ws, project, field(ctx, 'site_id'), ops, { actor: 'harness', summary: field(ctx, 'summary') || undefined });
    if (!out) return notFound();
    return ok({ title: 'Edit applied', flash: `Draft is now v${out.seq}: ${out.summaries.join('; ')}`, extra: { seq: out.seq, summaries: out.summaries } });
  } catch (e) { return { state: 'empty', statusCode: 400, message: e.message }; }
}

async function updatePageTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const ops = opsOf(ctx);
  if (!ops || !ops.length) return { state: 'empty', statusCode: 400, message: 'Provide ops[] — the structured page edits to apply (same ops as sites/apply_edit).' };
  try {
    const out = await S.applyEdit(ws, project, field(ctx, 'site_id'), ops, { actor: 'harness' });
    if (!out) return notFound();
    return ok({ title: 'Page updated', flash: `Draft is now v${out.seq}.`, extra: { seq: out.seq, summaries: out.summaries } });
  } catch (e) { return { state: 'empty', statusCode: 400, message: e.message }; }
}

async function publishTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const site = await S.publish(ws, project, field(ctx, 'site_id'), 'harness');
  if (!site) return notFound();
  return ok({ title: 'Site published', flash: `${site.name} is live at /wb/${site.slug} (v${site.live_seq}).`, extra: { site } });
}

async function undoTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const v = await S.undo(ws, project, field(ctx, 'site_id'), 'harness');
  if (v === null) {
    const site = await S.getSite(ws, project, field(ctx, 'site_id'));
    return site ? ok({ title: 'Nothing to undo', flash: 'The draft is at its first version.', extra: {} }) : notFound();
  }
  return ok({ title: 'Undone', flash: `Draft is back to v${v.seq}: ${v.summary}`, extra: { version: { seq: v.seq, summary: v.summary } } });
}

async function redoTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const v = await S.redo(ws, project, field(ctx, 'site_id'), 'harness');
  if (v === null) {
    const site = await S.getSite(ws, project, field(ctx, 'site_id'));
    return site ? ok({ title: 'Nothing to redo', flash: 'The draft is at its newest version.', extra: {} }) : notFound();
  }
  return ok({ title: 'Redone', flash: `Draft is at v${v.seq}: ${v.summary}`, extra: { version: { seq: v.seq, summary: v.summary } } });
}

async function historyTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const hist = await S.history(ws, project, field(ctx, 'site_id'));
  if (!hist) return notFound();
  return ok({
    title: 'Site history',
    tables: [{ title: 'Versions (newest first)', columns: [{ key: 'seq', label: 'v', align: 'right' }, { key: 'summary', label: 'Change' }, { key: 'actor', label: 'By' }, { key: 'state', label: 'State' }], rows: hist.map((h) => ({ seq: h.seq, summary: h.summary, actor: h.actor, state: [h.is_head ? 'draft' : '', h.is_live ? 'LIVE' : '', h.checkpoint_name ? `⚑ ${h.checkpoint_name}` : ''].filter(Boolean).join(' · ') })) }],
    extra: { history: hist },
  });
}

async function restoreTool(ctx) {
  const { ws, project } = scope(ctx); if (!project) return noProject();
  const out = await S.restoreVersion(ws, project, field(ctx, 'site_id'), Number(field(ctx, 'seq')), 'harness');
  if (!out) return notFound();
  return ok({ title: 'Version restored', flash: `Restored — the restored snapshot is draft v${out.seq} (undoable). Publish to make it live.`, extra: { seq: out.seq } });
}

registerTool('sites/list', listTool);
registerTool('sites/get', getTool);
registerTool('sites/create_from_template', createTool);
registerTool('sites/update_page', updatePageTool);
registerTool('sites/apply_edit', applyEditTool);
registerTool('sites/publish', publishTool);
registerTool('sites/undo', undoTool);
registerTool('sites/redo', redoTool);
registerTool('sites/history', historyTool);
registerTool('sites/restore_version', restoreTool);

// Study-First stage (STUDY_FIRST): registered ONLY while the flag is on —
// with it off these handlers do not exist and dispatch answers 404
// unknown_tool, exactly as if the stage had never been built. The corpus
// store is workspace-scoped with the system seed as fallback; a re-study
// is the only action that spends (Firecrawl), and it is explicit.
if (config.websites?.studyFirst) {
  const SS = await import('../webbuilder/study-store.js');
  const briefOf = (row) => (row ? { category: row.category, label: row.label, source: row.source, site_count: row.site_count, cost_usd: Number(row.cost_usd || 0), updated_at: row.updated_at } : null);

  registerTool('sites/study_categories', async (ctx) => {
    const { ws, project } = scope(ctx); if (!project) return noProject();
    const corpora = await SS.listCorpora(ws);
    return ok({
      title: 'Study-First — Categories',
      kpis: [{ label: 'Categories', value: corpora.length }, { label: 'Sites studied', value: corpora.reduce((a, c) => a + Number(c.site_count || 0), 0) }],
      tables: [{ title: 'Reference corpora', columns: [{ key: 'label', label: 'Category' }, { key: 'sites', label: 'Sites', align: 'right' }, { key: 'source', label: 'Source' }, { key: 'cost', label: 'Last study cost', align: 'right' }], rows: corpora.map((c) => ({ label: c.label || c.category, sites: c.site_count, source: c.source, cost: `$${Number(c.cost_usd || 0).toFixed(4)}` })) }],
      extra: { corpora: corpora.map(briefOf) },
    });
  });

  registerTool('sites/study_brief', async (ctx) => {
    const { ws, project } = scope(ctx); if (!project) return noProject();
    const row = await SS.getCorpus(ws, field(ctx, 'category'));
    if (!row) return { state: 'empty', statusCode: 404, message: 'No studied corpus for that category.' };
    return ok({ title: `Study-First brief — ${row.label || row.category}`, extra: { category: row.category, brief_md: row.brief_md, brief_json: row.brief_json, ...briefOf(row) } });
  });

  registerTool('sites/study_update_brief', async (ctx) => {
    const { ws, project } = scope(ctx); if (!project) return noProject();
    try {
      const row = await SS.updateBrief(ws, field(ctx, 'category'), field(ctx, 'brief_md'), ctx.user?.id ?? null);
      return ok({ title: 'Brief saved', flash: `The ${row.label || row.category} pattern brief is saved for this workspace (the seed and other workspaces keep theirs).`, extra: briefOf(row) });
    } catch (e) { return { state: 'empty', statusCode: e.statusCode || 400, message: e.message }; }
  });

  registerTool('sites/study_restudy', async (ctx) => {
    const { ws, project } = scope(ctx); if (!project) return noProject();
    let urls = field(ctx, 'urls');
    if (typeof urls === 'string') { try { urls = JSON.parse(urls); } catch { urls = urls.split(/[\s,]+/); } }
    try {
      const out = await SS.restudyCategory(ws, field(ctx, 'category'), urls, { userId: ctx.user?.id ?? null });
      if (!out.row) return { state: 'empty', statusCode: 502, message: `Every scrape failed (${out.failed.length} tried) — nothing was stored and nothing was charged beyond the attempts.` };
      return ok({
        title: 'Re-study complete',
        flash: `Studied ${out.siteCount} site(s) for ${out.row.label || out.row.category}; the fresh brief is stored for this workspace. Capture cost ≈ $${out.costUsd.toFixed(4)} (Firecrawl scrapes, estimate).${out.failed.length ? ` Failed: ${out.failed.join(', ')}` : ''}`,
        extra: { site_count: out.siteCount, failed: out.failed, cost_usd: out.costUsd, ...briefOf(out.row) },
      });
    } catch (e) { return { state: 'empty', statusCode: e.statusCode || 400, message: e.message }; }
  });
}
