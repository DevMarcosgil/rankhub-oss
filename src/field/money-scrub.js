// src/field/money-scrub.js — the JSON/CSV money net for the Jobs (field) toolkit (#83, PR #101).
// The field toolkit is exempt from scrubPrices (src/simple/prices.js) because money.view governs it, and each handler
// gates its own money. This catches what a handler forgot, on every machine-readable reply: ?format=json and
// Accept: application/json on a tool page, ?format=csv, and the REST/MCP runTool path (src/api/tools.js).
//   moneyView false (a role without money.view, including a custom role holding 'admin' but no money.*):
//     every *_cents field, cost, price, amount, view_cost, cost_per_lookup, cost_usd, estimate_usd, hourly_rate,
//     margin_pct and unit_price_text (a catalog price as dollar text) goes to null at any depth (source.cost included); money KPIs and money table columns go; amounts
//     in messages, flashes and notices are masked.
//   prices false (Simple mode, not the owner; src/simple/prices.js showPrices): our own API cost fields go
//     (source.cost, view_cost, cost_per_lookup, cost_usd, estimate_usd) even for a role that may see job money.
import { MONEY_KPIS, MONEY_COLUMN, maskMoneyText, can } from './team.js';
import { showPrices } from '../simple/prices.js';

const MONEY_KEY = /_cents$|^(?:cost|price|amount|view_cost|cost_per_lookup|cost_usd|estimate_usd|hourly_rate|margin_pct|total_cost|gross_profit|unit_price_text)$/;
const API_COST_KEY = /^(?:view_cost|cost_per_lookup|cost_usd|estimate_usd)$/;

function nullKeys(v, test, seen = new Set()) {
  if (!v || typeof v !== 'object' || v instanceof Date || Buffer.isBuffer(v) || seen.has(v)) return;
  seen.add(v);
  if (Array.isArray(v)) { v.forEach(x => nullKeys(x, test, seen)); return; }
  for (const k of Object.keys(v)) { if (test.test(k)) v[k] = null; else nullKeys(v[k], test, seen); }
}

export function scrubFieldMoney(vm, { moneyView = true, prices = true } = {}) {
  if (!vm || typeof vm !== 'object') return vm;
  if (!prices || !moneyView) {
    vm.source = { ...(vm.source && typeof vm.source === 'object' ? vm.source : {}), cost: null }; // also a denied page with no source: the API's default cost_usd 0 becomes null
    nullKeys(vm.extra, API_COST_KEY);
  }
  if (moneyView) return vm;
  for (const k of Object.keys(vm)) if (k !== 'source') nullKeys(vm[k], MONEY_KEY);
  if (Array.isArray(vm.tables)) {
    for (const t of vm.tables) {
      if (!t || !Array.isArray(t.columns)) continue;
      const drop = t.columns.filter(c => c && (MONEY_COLUMN(c) || c.kind === 'usd')).map(c => c.key);
      t.columns = t.columns.filter(c => !(c && drop.includes(c.key)));
      for (const r of Array.isArray(t.rows) ? t.rows : []) if (r && typeof r === 'object') for (const k of drop) delete r[k];
      if (Array.isArray(t.totals)) t.totals = t.totals.filter(x => !(x && (x.kind === 'usd' || /\$/.test(String(x.value ?? '')))));
    }
  }
  if (Array.isArray(vm.kpis)) vm.kpis = vm.kpis.filter(k => !(k && (MONEY_KPIS.has(String(k.label)) || (typeof k.value === 'string' && /\$/.test(k.value)))));
  for (const k of ['message', 'flash', 'computed']) if (typeof vm[k] === 'string') vm[k] = maskMoneyText(vm[k]);
  for (const n of Array.isArray(vm.extra?.notices) ? vm.extra.notices : []) if (n && typeof n.text === 'string') n.text = maskMoneyText(n.text);
  if (vm.extra && typeof vm.extra === 'object') vm.extra.money_hidden = true;
  return vm;
}

// The net for one reply: resolves money.view for this login in this workspace (team.can) and the Simple-mode price
// rule (showPrices), then scrubs. No login (anonymous) sees neither.
export async function fieldMoneyNet(vm, auth, { workspaceId, projectId = null } = {}) {
  const userId = auth?.user?.id;
  const moneyView = userId && workspaceId ? await can({ workspaceId, projectId, userId }, 'money.view') : false;
  return scrubFieldMoney(vm, { moneyView, prices: showPrices(auth) });
}
