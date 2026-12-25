// src/tools/realty.js — FlexMLS Classic surface (/realty/search, /realty/listing, /realty/hot-sheet,
// /realty/market, /realty/cma, /realty/help), Office v1 pattern: the Classic twin of an existing
// service. Every call runs through runRealtyEndpoint (src/api/realty.js) — the same dispatch the
// REST routes and the MCP tools use, over the same service layer (src/realty/flexmls.js,
// src/integrations/spark.js, src/realty/crm.js) — so the pages cannot drift from the agent tools.
// Exists only while FLEXMLS_UI=1 (src/tools/index.js gates the import; src/ia.js gates the toolkit).
// Reads and writes arrive by POST forms (a GET never spends, app.js rule); the two writes
// (share link, listing -> CRM) keep the service layer's confirm=true gate.
import { registerTool } from './registry.js';
import { runRealtyEndpoint } from '../api/realty.js';
import { internalHeaders } from '../auth.js';

/** MCP tool name -> the Classic page that carries it. */
export const UI_MAP = {
  flexmls_search: { page: 'realty/search', label: 'MLS Search' },
  flexmls_my_listings: { page: 'realty/search', label: 'MLS Search (My listings)' },
  flexmls_listing: { page: 'realty/listing', label: 'Listing' },
  flexmls_share_link: { page: 'realty/listing', label: 'Listing (Create share link)' },
  realty_listing_to_crm: { page: 'realty/listing', label: 'Listing (Save to CRM)' },
  realty_listing_post_draft: { page: 'realty/listing', label: 'Listing (Social draft)' },
  flexmls_hot_sheet: { page: 'realty/hot-sheet', label: 'Hot Sheet' },
  flexmls_market_stats: { page: 'realty/market', label: 'Market Report (Statistics)' },
  realty_market_report: { page: 'realty/market', label: 'Market Report' },
  realty_cma: { page: 'realty/cma', label: 'CMA' },
  flexmls_help: { page: 'realty/help', label: 'FlexMLS Help' },
};

/** Tools with no Classic page, and why — stated here and on the Search page, never faked. */
export const AGENT_ONLY = {
  flexmls_contacts: { reason: 'Spark-only. No Spark key exists or can be had (Marcos, 2026-10-11); the route stays dormant behind REALTY_SPARK_TOOLS.' },
  flexmls_saved_searches: { reason: 'Spark-only (saved searches live in Spark). No Spark key exists; see flexmls_contacts.' },
  flexmls_collections: { reason: 'Spark-only (listing collections / carts). No Spark key exists; see flexmls_contacts.' },
  flexmls_messages: { reason: 'Spark-only (legacy /messages). No Spark key exists; see flexmls_contacts.' },
  flexmls_reverse_prospecting: { reason: 'Spark-only (matches contacts\' saved searches to a listing). No Spark key exists; see flexmls_contacts.' },
  flexmls_roster: { reason: 'Spark-only (member roster). No Spark key exists; see flexmls_contacts.' },
};

const src = () => ({ name: 'FlexMLS (your MLS connection)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. FlexMLS pages run on the project whose MLS connection they use.', source: src() });
const needsFlexmls = () => ({ state: 'needs', message: 'No FlexMLS connection for this project yet.', needs: { what: 'FlexMLS MCP token for this project', how: 'Settings > Connections > FlexMLS' }, source: src() });
const failed = (out) => ({ state: 'error', message: out?.message || out?.error || 'FlexMLS did not answer.', source: src() });
const isErr = (r) => !!(r && typeof r === 'object' && !Array.isArray(r) && r.error);
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(ctx.req.query?.action || '') : '');

/** The CRM write re-enters the app exactly like the REST route does (caller's identity, signed). */
function restFor(ctx) {
  const server = ctx.req.server;
  if (!server?.inject) return null;
  const auth = { user: ctx.user, workspace: ctx.workspace };
  return async ({ method, path, body }) => {
    const r = await server.inject({ method, url: path, headers: { ...internalHeaders(auth), 'content-type': 'application/json' }, payload: JSON.stringify(body || {}) });
    let json; try { json = r.json(); } catch { json = { text: String(r.body || '').slice(0, 2000) }; }
    return { status: r.statusCode, body: json };
  };
}

/** Run one endpoint and fold the discriminated result into a page outcome. */
async function run(ctx, key, body) {
  const r = await runRealtyEndpoint(key, body, { rest: restFor(ctx) });
  if (r.kind === 'not_connected') return { blocked: needsFlexmls() };
  if (r.kind === 'spark_missing') return { blocked: { state: 'needs', message: 'That tool needs a Spark key, and no Spark key exists for this workspace.', needs: { what: 'Spark API key', how: 'Spark tools stay agent-side until a key exists (Settings > Connections > Spark).' }, source: src() } };
  if (r.kind === 'confirm_required') return { confirm: r.message };
  if (r.kind === 'crm') return { crm: r };
  if (isErr(r.out)) return { blocked: failed(r.out) };
  return { out: r.out };
}

// ------------------------------------------------------------------ Search + My listings
registerTool('realty/search', async (ctx) => {
  if (!ctx.project) return noProject();
  const pid = ctx.project.id;
  const base = { view: 'realty-search', source: src(), extra: { mode: '', rows: [], agentOnly: AGENT_ONLY } };
  const action = actionOf(ctx);
  if (!action) return { state: 'ok', ...base };
  if (action === 'search') {
    const q = String(param(ctx, 'q', 'query') || '');
    const page = Math.max(1, Number(param(ctx, 'page')) || 1);
    const r = await run(ctx, 'search', { query: q, page, limit: 25 });
    if (r.blocked) return r.blocked;
    return { state: 'ok', ...base, extra: { ...base.extra, mode: 'search', q, rows: r.out.rows || [], total: r.out.total ?? null, page: r.out.page || page, pages: r.out.pages ?? null, filter: r.out.filter_used || null } };
  }
  if (action === 'mine') {
    const page = Math.max(1, Number(param(ctx, 'page')) || 1);
    const r = await run(ctx, 'my_listings', { page, limit: 25 });
    if (r.blocked) return r.blocked;
    return { state: 'ok', ...base, extra: { ...base.extra, mode: 'mine', rows: r.out.rows || [], total: r.out.total ?? null, page, pages: null } };
  }
  return { state: 'error', message: 'Unknown action.', source: src() };
}, { cost: 'local' });

// ------------------------------------------------------------------ Listing detail + writes + draft
registerTool('realty/listing', async (ctx) => {
  if (!ctx.project) return noProject();
  const pid = ctx.project.id;
  const mls = String(param(ctx, 'mls_number', 'mls') || '');
  const base = { view: 'realty-listing', source: src(), extra: { mls } };
  const action = actionOf(ctx);
  if (!action) return { state: 'ok', ...base };
  if (!mls) return { state: 'error', message: 'Send an MLS number.', source: src() };

  if (action === 'share') {
    if (param(ctx, 'confirm') !== '1') return { state: 'ok', ...base, flash: 'Tick the confirm box first — a share link is public. Nothing was created.' };
    const r = await run(ctx, 'share_link', { mls_numbers: [mls], confirm: true, type: param(ctx, 'type') === 'Indirect' ? 'Indirect' : 'Direct' });
    if (r.blocked) return r.blocked;
    const detail = await run(ctx, 'listing', { mls_number: mls });
    return { state: 'ok', ...base, flash: 'Share link created.', extra: { ...base.extra, ...(detail.out ? { listing: detail.out.listing, photos: detail.out.photos, open_houses: detail.out.open_houses } : {}), share: r.out.link } };
  }
  if (action === 'to-crm') {
    if (param(ctx, 'confirm') !== '1') return { state: 'ok', ...base, flash: 'Tick the confirm box first — saving to the CRM writes a contact. Nothing was saved.' };
    const r = await run(ctx, 'listing_to_crm', { mls_number: mls, confirm: true, project: pid, role: param(ctx, 'role') === 'buyer' ? 'buyer' : 'seller', contact: { name: String(param(ctx, 'name') || ''), email: String(param(ctx, 'email') || ''), phone: String(param(ctx, 'phone') || '') } });
    if (r.blocked) return r.blocked;
    if (r.crm.status >= 400) return { state: 'error', message: r.crm.body?.message || 'The CRM did not take the contact.', source: src() };
    const detail = await run(ctx, 'listing', { mls_number: mls });
    return { state: 'ok', ...base, flash: `Saved to the CRM (contact ${r.crm.body.contact_id}, tag ${r.crm.body.tag}).`, extra: { ...base.extra, ...(detail.out ? { listing: detail.out.listing, photos: detail.out.photos, open_houses: detail.out.open_houses } : {}), crm: r.crm.body } };
  }
  if (action === 'draft') {
    const r = await run(ctx, 'post_draft', { mls_number: mls });
    if (r.blocked) return r.blocked;
    const detail = await run(ctx, 'listing', { mls_number: mls });
    return { state: 'ok', ...base, extra: { ...base.extra, ...(detail.out ? { listing: detail.out.listing, photos: detail.out.photos, open_houses: detail.out.open_houses } : {}), draft: r.out } };
  }
  // action === 'load' (and any other read): the detail itself.
  const r = await run(ctx, 'listing', { mls_number: mls });
  if (r.blocked) return r.blocked;
  return { state: 'ok', ...base, extra: { ...base.extra, listing: r.out.listing, photos: r.out.photos, open_houses: r.out.open_houses } };
}, { cost: 'local' });

// ------------------------------------------------------------------ Hot sheet
registerTool('realty/hot-sheet', async (ctx) => {
  if (!ctx.project) return noProject();
  const base = { view: 'realty-hot-sheet', source: src(), extra: { rows: [] } };
  if (actionOf(ctx) !== 'run') return { state: 'ok', ...base };
  const days = Math.min(30, Math.max(1, Number(param(ctx, 'days')) || 1));
  const location = String(param(ctx, 'location') || '');
  const r = await run(ctx, 'hot_sheet', { days, ...(location ? { location } : {}), limit: 25 });
  if (r.blocked) return r.blocked;
  return { state: 'ok', ...base, extra: { rows: r.out.rows || [], days: r.out.days || days, total: r.out.total ?? null, via: r.out.via || null, note: r.out.note || null } };
}, { cost: 'local' });

// ------------------------------------------------------------------ Market report + statistics
registerTool('realty/market', async (ctx) => {
  if (!ctx.project) return noProject();
  const base = { view: 'realty-market', source: src(), extra: {} };
  const action = actionOf(ctx);
  if (!action) return { state: 'ok', ...base };
  const location = String(param(ctx, 'location') || '');
  if (!location) return { state: 'error', message: 'Send a city, zip or county.', source: src() };
  if (action === 'stats') {
    const r = await run(ctx, 'market_stats', { location });
    if (r.blocked) return r.blocked;
    return { state: 'ok', ...base, extra: { stats: r.out } };
  }
  const r = await run(ctx, 'market_report', { location });
  if (r.blocked) return r.blocked;
  return { state: 'ok', ...base, extra: { report: r.out } };
}, { cost: 'local' });

// ------------------------------------------------------------------ CMA
registerTool('realty/cma', async (ctx) => {
  if (!ctx.project) return noProject();
  const base = { view: 'realty-cma', source: src(), extra: {} };
  if (actionOf(ctx) !== 'run') return { state: 'ok', ...base };
  const body = {};
  const mls = param(ctx, 'mls_number'); if (mls) body.mls_number = String(mls);
  const address = param(ctx, 'address'); if (address) body.address = String(address);
  const radius = Number(param(ctx, 'radius_miles')); if (radius) body.radius_miles = radius;
  const months = Number(param(ctx, 'months')); if (months) body.months = months;
  const r = await run(ctx, 'cma', body);
  if (r.blocked) return r.blocked;
  return { state: 'ok', ...base, extra: { cma: r.out } };
}, { cost: 'local' });

// ------------------------------------------------------------------ FlexMLS help
registerTool('realty/help', async (ctx) => {
  if (!ctx.project) return noProject();
  const base = { view: 'realty-help', source: src(), extra: { results: [] } };
  if (actionOf(ctx) !== 'search') return { state: 'ok', ...base };
  const q = String(param(ctx, 'q', 'query') || '');
  const r = await run(ctx, 'help', { query: q });
  if (r.blocked) return r.blocked;
  return { state: 'ok', ...base, extra: { results: r.out.results || [], q } };
}, { cost: 'local' });
