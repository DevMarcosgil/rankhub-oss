#!/usr/bin/env node
// Read-only live smoke of the realty integration functions against the official FlexMLS MCP server (no DB, no REST).
// Token: FLEXMLS_MCP_TOKEN, else the flexmls MCP server header in ~/.claude.json (or --claude-json <path>).
// The token is never printed, logged or written. Full JSON goes to tmp/flexmls-smoke-<date>.json (gitignored).
//   node scripts/flexmls-smoke.mjs [--mls 26025260] [--city "Richmond KY"]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callFlexmls, closeFlexmlsClients, normalizeToken } from '../src/integrations/flexmls-mcp.js';
import * as flex from '../src/realty/flexmls.js';

const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };

function tokenFromClaudeJson(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const servers = [j.mcpServers, ...Object.values(j.projects || {}).map((p) => p?.mcpServers)].filter(Boolean);
    for (const s of servers) { const h = s.flexmls?.headers?.Authorization || s.flexmls?.headers?.authorization; if (h) return normalizeToken(h); }
  } catch { /* no file */ }
  return null;
}

const token = normalizeToken(process.env.FLEXMLS_MCP_TOKEN) || tokenFromClaudeJson(arg('claude-json', path.join(os.homedir(), '.claude.json')));
if (!token) { console.error('No FlexMLS token (FLEXMLS_MCP_TOKEN or ~/.claude.json mcpServers.flexmls).'); process.exit(2); }
const call = (tool, args) => callFlexmls(token, tool, args);
const mls = arg('mls', '26025260');
const city = arg('city', 'Richmond KY');

const out = { ran_at: new Date().toISOString() };
const brief = (r) => (r?.error ? `ERROR ${r.error}: ${r.message}` : null);
try {
  out.search = await flex.search(call, { query: `active single family homes in ${city} under 300000`, limit: 5 });
  console.log('flexmls_search:', brief(out.search) || `${out.search.total} matches; filter ${JSON.stringify(out.search.filter_used)}`);
  for (const r of out.search.rows || []) console.log(`  ${r.ListingId} | ${r.UnparsedAddress} | $${r.ListPrice} | ${r.MlsStatus} | ${r.BedsTotal}bd ${r.BathsTotal}ba ${r.BuildingAreaTotal}sf`);

  out.market_stats = await flex.marketStats(call, { location: city });
  console.log('flexmls_market_stats:', brief(out.market_stats) || `${JSON.stringify(out.market_stats.market)}; ${out.market_stats.table.rows.length} months; errors ${out.market_stats.errors.length}`);
  for (const r of (out.market_stats.table?.rows || []).slice(0, 3)) console.log('  ', JSON.stringify(r));
  if (out.market_stats.table) console.log('  summary:', flex.reportSummary(out.market_stats.table).join(' | '));

  for (const [label, opts] of [['default (1 mi, 6 mo)', {}], ['wider (10 mi, 12 mo)', { radius_miles: 10, months: 12 }]]) {
    const r = await flex.cma(call, { mls_number: mls, ...opts });
    out[`cma_${label}`] = r;
    console.log(`realty_cma ${mls} ${label}:`, brief(r) || `${r.comps_total} comps (${r.rows.length} shown); $/sqft ${JSON.stringify(r.price_per_sqft)}; implied ${JSON.stringify(r.implied_range)}; fields ${JSON.stringify(r.close_fields)}`);
    if (!r.error) { console.log('  subject:', JSON.stringify(r.subject)); for (const n of r.notes) console.log('  note:', n); for (const c of r.rows.slice(0, 5)) console.log(`  comp ${c.ListingId} | ${c.address} | $${c.close_price} | ${c.close_date} | ${c.sqft}sf | $${c.price_per_sqft}/sf | ${c.distance_miles} mi`); }
  }
} finally {
  closeFlexmlsClients();
  fs.mkdirSync('tmp', { recursive: true });
  const file = path.join('tmp', `flexmls-smoke-${new Date().toISOString().slice(0, 10)}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 1));
  console.log('full output:', file);
}
