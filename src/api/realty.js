// Realty / FlexMLS REST routes under /api/v1/realty (registered inside src/api/v1.js, so the v1 auth + per-key rate
// limit hook applies). Each route is one MCP tool (src/realty/tools.js). Credentials come from the project's sealed
// connection (kinds flexmls, spark) or, for the internal workspace only, FLEXMLS_MCP_TOKEN / SPARK_ACCESS_TOKEN
// (src/connections.js connectionFor). Values are never returned or logged.
import { REALTY_ENDPOINTS } from '../realty/tools.js';
import * as flex from '../realty/flexmls.js';
import { listingToCrm } from '../realty/crm.js';
import { callFlexmls, NOT_CONNECTED } from '../integrations/flexmls-mcp.js';
import * as spark from '../integrations/spark.js';
import { connectionFor } from '../connections.js';
import { internalHeaders } from '../auth.js';

const isErr = (r) => !!(r && typeof r === 'object' && !Array.isArray(r) && r.error);
const STATUS = { flexmls_not_connected: 409, spark_key_missing: 409, flexmls_token_expired: 401, spark_unauthorized: 401, bad_request: 400, not_found: 404, location_not_found: 404, confirm_required: 400, flexmls_timeout: 504, spark_timeout: 504, spark_endpoint_unavailable: 404 };
const statusOf = (r) => STATUS[r.error] || 502;

const flexToken = () => connectionFor('flexmls')?.token || null;
const sparkToken = () => connectionFor('spark')?.token || null;
const flexCall = (token) => (tool, args) => callFlexmls(token, tool, args);

/** Route handlers by REALTY_ENDPOINTS key: (b, ctx) -> JSON or { error }. */
const HANDLERS = {
  search: (b, { call }) => flex.search(call, b),
  my_listings: (b, { call }) => flex.myListings(call, b),
  listing: (b, { call }) => flex.listing(call, b),
  market_stats: (b, { call }) => flex.marketStats(call, b),
  help: (b, { call }) => flex.help(call, b),
  share_link: (b, { call }) => flex.shareLink(call, b),
  cma: (b, { call }) => flex.cma(call, b),
  market_report: (b, { call }) => flex.marketReport(call, b),
  post_draft: (b, { call }) => flex.postDraft(call, b),
  hot_sheet: async (b, { call, sparkKey, flexKey }) => {
    if (sparkKey) {
      const r = await spark.hotSheet(sparkKey, { days: b.days, limit: b.limit, page: b.page });
      if (!isErr(r)) return { via: 'spark', days: Number(b.days) || 1, ...r };
      if (!flexKey) return r;
    }
    if (!flexKey) return { ...NOT_CONNECTED, also: spark.SPARK_KEY_MISSING.how_to };
    return flex.hotSheetViaMcp(call, b);
  },
  contacts: (b, { sparkKey }) => spark.contacts(sparkKey, { id: b.id, filter: b.filter, limit: b.limit, page: b.page }),
  saved_searches: (b, { sparkKey }) => spark.savedSearches(sparkKey, { contactId: b.contact_id, limit: b.limit, page: b.page }),
  collections: (b, { sparkKey }) => spark.listingCarts(sparkKey, { id: b.id, limit: b.limit, page: b.page }),
  messages: (b, { sparkKey }) => (b.kind === 'notifications' ? spark.notifications : spark.messages)(sparkKey, { limit: b.limit, page: b.page }),
  roster: (b, { sparkKey }) => spark.accounts(sparkKey, { officeId: b.office_id, me: b.me === true, limit: b.limit, page: b.page }),
  reverse_prospecting: (b, { sparkKey }) => spark.reverseProspect(sparkKey, { listingId: b.mls_number }),
};

/** Run one realty endpoint against the current request context (the project's sealed connections,
 * via connectionFor — so REST routes and the Classic pages in src/tools/realty.js share this exact
 * dispatch: confirm gates, connection checks, handler table). `rest` re-enters the app for the CRM
 * write; callers build it from their own request (app.inject + internalHeaders).
 * Returns a discriminated result:
 *   { kind: 'confirm_required', message } | { kind: 'not_connected' } | { kind: 'spark_missing' }
 *   | { kind: 'crm', status, body } | { kind: 'result', out }  (out may itself carry { error }). */
export async function runRealtyEndpoint(key, b = {}, { rest } = {}) {
  const [, , , needs] = REALTY_ENDPOINTS[key] || [];
  if (key === 'share_link' && b.confirm !== true) return { kind: 'confirm_required', message: 'Creating a public FlexMLS link requires confirm=true.' };
  if (key === 'listing_to_crm' && b.confirm !== true) return { kind: 'confirm_required', message: 'realty_listing_to_crm writes to the CRM: send confirm=true.' };
  const flexKey = flexToken();
  const sparkKey = sparkToken();
  if (needs === 'flexmls' && !flexKey) return { kind: 'not_connected' };
  if (needs === 'spark' && !sparkKey) return { kind: 'spark_missing' };
  const call = flexCall(flexKey);
  if (key === 'listing_to_crm') {
    if (!rest) return { kind: 'result', out: { error: 'crm_failed', message: 'The CRM write is not available from this surface.' } };
    const out = await listingToCrm({ call, rest, args: b });
    return { kind: 'crm', status: out.status, body: out.body };
  }
  return { kind: 'result', out: await HANDLERS[key](b, { call, flexKey, sparkKey }) };
}

export function realtyRoutes(app, { sendError }) {
  for (const [key, [method, path, permission]] of Object.entries(REALTY_ENDPOINTS)) {
    app.route({
      method, url: path, config: { permission },
      handler: async (req, reply) => {
        const b = req.body && typeof req.body === 'object' ? req.body : { ...req.query };
        reply.header('Cache-Control','private, no-store');
        const rest = async ({ method: m, path: p, body }) => {
          const r = await app.inject({ method: m, url: p, headers: { ...internalHeaders(req.auth), 'content-type': 'application/json' }, payload: JSON.stringify(body || {}) });
          let json; try { json = r.json(); } catch { json = { text: r.body.slice(0, 2000) }; }
          return { status: r.statusCode, body: json };
        };
        const r = await runRealtyEndpoint(key, b, { rest });
        if (r.kind === 'confirm_required') return sendError(reply, 400, 'confirm_required', r.message);
        if (r.kind === 'not_connected') return reply.code(409).send({ ...NOT_CONNECTED });
        if (r.kind === 'spark_missing') return reply.code(409).send({ ...spark.SPARK_KEY_MISSING });
        if (r.kind === 'crm') return reply.code(r.status).send(r.body);
        const out = r.out;
        if (isErr(out)) return sendError(reply, statusOf(out), out.error, out.message || out.error, Object.fromEntries(Object.entries(out).filter(([k]) => !['error', 'message'].includes(k))));
        return out;
      },
    });
  }
  app.get('/api/v1/realty', async () => ({
    toolkit: 'realty', routes: Object.entries(REALTY_ENDPOINTS).map(([key, [method, path, permission, needs, mcp]]) => ({ key, method, path, permission, needs, mcp })),
    connections: { flexmls: !!flexToken(), spark: !!sparkToken() }, note: 'Presence only; values are never returned.',
  }));
}
