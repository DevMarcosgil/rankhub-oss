// src/tools/grow-territory.js — Territory Board, Market Benchmark and Company Profiles:
// the Classic twins of /ros/grow/territories, /ros/grow/benchmark and /ros/grow/companies.
// Every read and write runs through the SAME service modules the ROS routes call
// (territory-store.js, company-profiles.js, campaign-store.js, strategy-turns.js,
// strategy-resources.js, market-benchmark.js) — no duplicate logic. Gating mirrors the
// ROS routes: directOwner + the seo app gate (the grow toolkit's app in src/ia.js).
// POST forms carry the writes (a GET never spends, app.js rule); mutations redirect back
// to the page with saved=1, exactly like the ROS 303s.
import { registerTool } from './registry.js';
import { directOwner } from '../launch/feature-panel.js';
import { readTerritories, playTurn } from '../ros/territory-store.js';
import { campaignBook } from '../ros/campaign-store.js';
import { getSeason } from '../ros/strategy-turns.js';
import { readStrategyResources } from '../ros/strategy-resources.js';
import { companyBoard, profileMap, readProfile, changeProfile, categories } from '../ros/company-profiles.js';
import { readRealtySales } from '../ros/realty-sales.js';
import { compareNeighborhoods } from '../ros/realty-board.js';
import { priorMonth } from '../ros/territory-board.js';
import { benchmarkCriteria, runBenchmark, benchmarkFields, benchmarkFormat, benchmarkErrors } from '../ros/market-benchmark.js';
import { metrics, channels, departments, cityCenters, trades, metricHeader, permitHeader } from '../seo/company-observations.js';
import { PERMIT_CAVEAT, PERMIT_CITIES } from '../seo/permit-evidence.js';
import { marketDomain } from '../seo/market-evidence.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. Grow pages run on the selected project.', source: src() });
const ownerOnly = () => ({ statusCode: 403, state: 'error', message: 'Only the business owner can use this page.', source: src() });
const scope = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });
const gate = (ctx) => (!ctx.project ? noProject() : (!directOwner(ctx.req.auth) ? ownerOnly() : null));
const crmFail = (e) => ({ statusCode: e.statusCode || 400, state: 'error', message: e.message, source: src() });
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(ctx.req.query?.action || '') : '');

// ------------------------------------------------------------------ Territories
async function loadTerritories(ctx) {
  const s = scope(ctx);
  const q = ctx.req.query || {};
  if (q.vertical === 'realty') {
    const today = new Date().toISOString().slice(0, 10);
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(q.month || '')) ? String(q.month) : today.slice(0, 7);
    const { previous = [], ...sales } = await readRealtySales(s, month, priorMonth(month));
    const data = { ...sales, ...compareNeighborhoods(sales.areas, previous) };
    const [campaigns, season] = await Promise.all([campaignBook(s, 'realty'), getSeason(s, 'realty')]);
    return { state: 'ok', view: 'grow-territories', source: src(), extra: { mode: 'realty', data, campaigns, season, month, projectId: s.projectId, saved: q.saved === '1', error: '' } };
  }
  const roster = await readStrategyResources(s).catch(() => null);
  const data = await readTerritories(s, { month: q.month, term: q.term }, { field: true, resources: roster?.territories ?? null });
  data.companies = await profileMap(s, data.month);
  const [campaigns, signals, season] = await Promise.all([campaignBook(s, 'services'), companyBoard(s, data.month), getSeason(s, 'services')]);
  const ranked = new Set(data.movement.companies.map((c) => c.domain));
  const companies = signals.companies.filter((c) => c.metrics.length || c.permits.length || c.roles)
    .sort((a, b) => Number(ranked.has(b.domain)) - Number(ranked.has(a.domain)) ||
      String(b.lastObservedOn || '').localeCompare(String(a.lastObservedOn || '')) || a.domain.localeCompare(b.domain));
  const movements = { companies: companies.slice(0, 30), limited: signals.limited || companies.length > 30 };
  for (const a of data.areas) {
    a.campaign = campaigns.campaigns.find((c) => c.area === a.id);
    a.roster = (roster?.allocations || []).filter((r) => r.territory.trim().normalize('NFC').toLowerCase() === a.name.trim().normalize('NFC').toLowerCase());
  }
  return { state: 'ok', view: 'grow-territories', source: src(), extra: { mode: 'services', data, campaigns, movements, season, selected: Number(q.area) || 0, saved: q.saved === '1', error: '', projectId: s.projectId } };
}

registerTool('grow/territories', async (ctx) => {
  const blocked = gate(ctx); if (blocked) return blocked;
  const action = actionOf(ctx);
  if (action) {
    try {
      const result = await playTurn(scope(ctx), { ...(ctx.req.query || {}) });
      return { redirect: `/grow/territories?project=${ctx.project.id}&saved=1${result.id ? `&area=${result.id}` : ''}` };
    } catch (e) {
      if (!e.crm) throw e;
      return crmFail(e);
    }
  }
  try {
    return await loadTerritories(ctx);
  } catch (e) {
    if (!e.crm) throw e;
    return crmFail(e);
  }
});

// ------------------------------------------------------------------ Benchmark
registerTool('grow/benchmark', async (ctx) => {
  const blocked = gate(ctx); if (blocked) return blocked;
  const base = { view: 'grow-benchmark', source: src(), extra: { report: null, rows: [], issue: '', projectId: ctx.project.id } };
  if (actionOf(ctx) !== 'run') return { state: 'ok', ...base };
  const current = new Date().toISOString().slice(0, 7);
  try {
    const input = benchmarkCriteria({ ...(ctx.req.query || {}) }, current);
    const report = await runBenchmark(scope(ctx), input, current);
    const rows = Object.keys(benchmarkFields).map((key) => ({
      key, label: benchmarkFields[key][0],
      values: report.markets.map((m) => benchmarkFormat(m.rows[0]?.[key], key)),
      diff: report.comparison[key] == null ? '—' : benchmarkFormat(report.comparison[key], key, true),
    }));
    return { state: 'ok', view: 'grow-benchmark', source: src(), extra: { report, rows, issue: '', projectId: ctx.project.id } };
  } catch (e) {
    const code = Object.hasOwn(benchmarkErrors, e?.benchmark) ? e.benchmark : 'provider';
    const [status, message] = benchmarkErrors[code];
    return { statusCode: status, state: 'error', message, source: src() };
  }
});

// ------------------------------------------------------------------ Companies
async function loadCompanies(ctx, preview = null, error = '') {
  const s = scope(ctx);
  const q = ctx.req.query || {};
  const selected = ctx.req.method === 'POST' ? q.domain : q.domain;
  const data = await readProfile(s, error ? marketDomain(selected) : selected, error ? {} : q);
  return {
    state: 'ok', view: 'grow-companies', source: src(),
    extra: {
      data, categories, error, preview, review: preview ? q : null,
      saved: !error && q.saved === '1', today: new Date().toISOString().slice(0, 10),
      permitCaveat: PERMIT_CAVEAT, cities: PERMIT_CITIES, metrics, channels, departments, cityCenters, trades,
      projectId: s.projectId,
    },
  };
}

registerTool('grow/companies', async (ctx) => {
  const blocked = gate(ctx); if (blocked) return blocked;
  const q = ctx.req.query || {};
  if (ctx.req.method === 'GET' && ['metrics', 'permits'].includes(String(q.template || ''))) {
    const header = (q.template === 'permits' ? permitHeader : metricHeader).trim().split(',');
    return { state: 'ok', source: src(), tables: [{ title: q.template === 'permits' ? 'Permit import template' : 'Metric import template', columns: header.map((h) => ({ key: h, label: h })), rows: [] }] };
  }
  if (ctx.req.method === 'POST') {
    try {
      const result = await changeProfile(scope(ctx), { ...(q || {}) });
      if (result.batches || result.observations) return await loadCompanies(ctx, result);
      const params = new URLSearchParams({ project: String(ctx.project.id), domain: result.domain, saved: '1' });
      if (result.month) params.set('month', result.month);
      return { redirect: `/grow/companies?${params}` };
    } catch (e) {
      if (!e.crm) throw e;
      if (e.statusCode === 404) return crmFail(e);
      try { return await loadCompanies(ctx, null, e.message); } catch { return crmFail(e); }
    }
  }
  try {
    return await loadCompanies(ctx);
  } catch (e) {
    if (!e.crm) throw e;
    return crmFail(e);
  }
});
