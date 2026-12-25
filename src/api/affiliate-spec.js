// GHL parity W8.6 D-A5-082: the Affiliate Manager's READ-ONLY REST and MCP surface, as plain data (no database). src/api/affiliate-api.js
// runs it; src/api/mcp-tools.js lists the MCP tools from here. Behind CRM_AFFILIATE_API (default off).
// No write is listed here. Affiliate changes (campaigns, affiliates, commissions, payouts) are owner or admin in the session UI only.
import { config } from '../config.js';

const S = { type: 'string' };
const I = { type: 'integer' };
const PROJECT = { project: { type: 'integer', description: 'RankHub project id. Default: the first project of the workspace.' } };

// key, method, path, money permission, MCP name, description, MCP props, required props
export const AFFILIATE_SPEC = [
  ['campaigns', 'GET', '/api/v1/affiliates/campaigns', 'money.view', 'affiliate_campaigns', 'Affiliate campaigns of one project (the programs affiliates earn from): name, event, commission, cookie days, affiliates enrolled, leads, sales and money earned.', { ...PROJECT }, []],
  ['affiliates', 'GET', '/api/v1/affiliates/affiliates', 'money.view', 'affiliate_affiliates', 'Affiliates of one project with their code, status, clicks, leads, customers and money pending or owed. Contact email and payout notes show to an owner or admin only.', { ...PROJECT }, []],
  ['affiliate', 'GET', '/api/v1/affiliates/affiliates/:id', 'money.view', 'affiliate_affiliate', 'One affiliate of one project: contact, code, links and enrolments. Another project answers 404. Contact email, phone and payout notes show to an owner or admin only.', { ...PROJECT, id: I }, ['id']],
  ['commissions', 'GET', '/api/v1/affiliates/commissions', 'money.view', 'affiliate_commissions', 'Commission ledger of one project: status (pending, approved, denied, paid), affiliate_id to narrow it. Newest 500.', { ...PROJECT, status: S, affiliate_id: I }, []],
  ['dashboard', 'GET', '/api/v1/affiliates/dashboard', 'money.view', 'affiliate_dashboard', 'Affiliate totals for one project over the last days (default 30): clicks, leads, owed (approved) and paid out.', { ...PROJECT, days: I }, []],
];

const qs = (o) => { const u = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)])).toString(); return u ? `?${u}` : ''; };
export const AFFILIATE_MCP_TOOLS = AFFILIATE_SPEC.map(([, , url, perm, name, description, props, required]) => ({
  name,
  description: `${description} (read; money permission ${perm})`,
  inputSchema: { type: 'object', properties: props, required, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _url: url,
}));
// One MCP tool call -> one REST GET on /api/v1/affiliates (or null for a name that is not an affiliate tool).
export function affiliateRestCall(name, args = {}) {
  const t = AFFILIATE_MCP_TOOLS.find((x) => x.name === name);
  if (!t) return null;
  const { id, ...rest } = args;
  const path = t._url.replace(':id', encodeURIComponent(String(Number(id) || 0)));
  return { method: 'GET', path: `${path}${qs(rest)}` };
}
export const affiliateToolsEnabled = () => config.crm.affiliateApi === true;
