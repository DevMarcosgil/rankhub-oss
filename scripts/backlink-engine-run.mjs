#!/usr/bin/env node
// Live run of the backlink engine from the command line (same code as the queue jobs).
//   node scripts/backlink-engine-run.mjs --db mysql://root:rankhub@127.0.0.1:3318/rankhub_bl \
//     --sites acmeroofing.example,acmeproperty.example --competitors thomasqualityconstruction.com=Thomas Quality Construction \
//     --cap 3.00 [--cc A:/JARVIS/scratch/commoncrawl/<release>-inbound.json] [--sample 5] [--out dir]
// Spend: checks GET /v3/appendix/user_data before and after; stops before any call that would cross --cap.
// Credentials: ~/.openclaw/secrets.env, parsed line by line (never sourced, never printed).
import fs from 'node:fs';
import path from 'node:path';
import { loadSecrets } from './lib/secrets.mjs';

const args = process.argv.slice(2);
const arg = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
process.env.DATABASE_URL = arg('--db', process.env.DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3318/rankhub_bl');
loadSecrets({ names: ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'BING_WEBMASTER_API_KEY'] });

const { migrate, closePool, q } = await import('../src/db.js');
const dfsMod = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const store = await import('../src/backlinks/store.js');
const engine = await import('../src/backlinks/engine.js');
const { bingInbound } = await import('../src/backlinks/sources.js');
const { runSearch } = await import('../src/backlinks/discover.js');
const { loadCompetitorData } = await import('../src/backlinks/intersect.js');

const WS = Number(arg('--workspace', 1));
const CAP = Math.min(Number(arg('--cap', 3)), 3);
const sites = String(arg('--sites', 'acmeroofing.example,acmeproperty.example,acmerepair.example,acmefacilities.example')).split(',').map((s) => s.trim()).filter(Boolean);
const competitors = String(arg('--competitors', '')).split(',').map((s) => s.trim()).filter(Boolean).map((s) => { const [d, ...l] = s.split('='); return { domain: d.trim(), label: l.join('=').trim() || null }; });
const SAMPLE = Number(arg('--sample', 5));
const CC = arg('--cc');
const OUT = arg('--out', 'A:/JARVIS/scratch/backlink-live');
const skipDiscover = args.includes('--verify-only');
fs.mkdirSync(OUT, { recursive: true });
const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

await migrate();
const dfs = dfsMod.makeClient({ workspaceId: WS, workspace: { plan: 'internal' }, plan: PLANS.internal });
const b0 = await dfsMod.balance();
log(`DataForSEO balance before: $${b0.balance}`);
let spent = 0;
const report = { started: new Date().toISOString(), balanceBefore: b0.balance, cap: CAP, sites: {}, competitors: {}, intersect: {} };

async function discover(domain, kind, profile) {
  if (skipDiscover) return null;
  const left = CAP - spent;
  if (left <= 0.01) { log(`[${domain}] skipped discovery: cap reached`); return null; }
  const r = await engine.discoverTarget({ workspaceId: WS, target: domain, kind, profile, dfs, budgetUsd: CAP, spent, depth: 100, seed: kind === 'competitor', seedLimit: 500, competitors: kind === 'own' ? engine.intersectCompetitors(domain) : [], log });
  spent += r.cost;
  return r;
}

const PROFILES = {};
for (const d of sites) {
  await store.addTarget({ workspaceId: WS, domain: d, kind: 'own', seededFrom: 'cli' });
  const profile = await engine.buildProfile(d);
  PROFILES[d] = profile;
  const rep = { profile: { brands: profile.brands, phones: profile.phones.length } };
  try { const rows = await bingInbound(d); rep.bing = rows.length; await store.addCandidates(WS, d, rows); } catch (e) { rep.bing = `error: ${e.message.replace(/apikey=[^&\s]+/g, 'apikey=***')}`; }
  if (CC) rep.commoncrawl = await engine.importCommonCrawl(WS, d, CC);
  const r = await discover(d, 'own', profile);
  if (r) rep.discover = { calls: r.calls, cost: r.cost, created: r.created, byOrigin: r.summary.byOrigin, errors: r.summary.errors.length };
  report.sites[d] = rep;
}
for (const c of competitors) {
  const data = loadCompetitorData();
  const vert = Object.entries(data.verticals).find(([, v]) => v.competitors[c.domain])?.[0] || null;
  await store.addTarget({ workspaceId: WS, domain: c.domain, kind: 'competitor', label: c.label, vertical: vert, seededFrom: 'cli' });
  const seeds = vert ? data.verticals[vert].competitors[c.domain].refdomains : [];
  await store.addCandidates(WS, c.domain, seeds.map((d) => ({ sourceUrl: store.domainSeedUrl(d), origin: 'semrush_top10' })));
  const row = (await store.listTargets(WS)).find((t) => t.domain === c.domain);
  const profile = await engine.buildProfile(c.domain, { row });
  PROFILES[c.domain] = profile;
  const rep = { vertical: vert, profile: { brands: profile.brands, phones: profile.phones.length }, semrushSeeds: seeds.length };
  if (CC) rep.commoncrawl = await engine.importCommonCrawl(WS, c.domain, CC);
  const r = await discover(c.domain, 'competitor', profile);
  if (r) rep.discover = { calls: r.calls, cost: r.cost, created: r.created, byOrigin: r.summary.byOrigin, dfsTotal: r.summary.dfsTotal, errors: r.summary.errors };
  report.competitors[c.domain] = rep;
}

// Verify everything (free). Full limits: 4 hosts, 2 req/s/host, 20 s, 2 retries, 5 redirects.
for (const d of [...sites, ...competitors.map((c) => c.domain)]) {
  let pass = 0; let r;
  do { r = await engine.verifyTarget({ workspaceId: WS, target: d, profile: PROFILES[d], limit: 1000, log }); pass++; } while (r.remaining > 0 && pass < 5);
}

// Intersect + a verified sample: search site:<refdomain> "<competitor>" (depth 10), then crawl those pages for
// the competitor link (target = competitor) and for ours (target = our site).
for (const d of sites) {
  const ix = await engine.intersectFor(WS, d);
  const sample = [];
  for (const o of ix.rows.slice(0, SAMPLE)) {
    const comp = o.competitors[0];
    if (spent + 0.002 > CAP) break;
    const s = await runSearch(dfs, [{ q: `site:${o.domain} "${comp}"`, kind: 'intersect' }], { target: comp, engines: ['google'], depth: 10, budgetUsd: CAP, spent });
    spent += s.cost;
    const urls = s.candidates.slice(0, 3).map((c) => ({ ...c, origin: 'intersect' }));
    await store.addCandidates(WS, comp, urls);
    await store.addCandidates(WS, d, urls);
    sample.push({ domain: o.domain, competitor: comp, pages: urls.map((u) => u.sourceUrl) });
  }
  report.intersect[d] = { opportunities: ix.rows.length, competitors: ix.competitors, top: ix.rows.slice(0, 15), sample };
}
const compsInSample = [...new Set(Object.values(report.intersect).flatMap((x) => x.sample.map((s) => s.competitor)))];
for (const d of [...new Set([...sites, ...compsInSample])]) {
  const prof = PROFILES[d] || await engine.buildProfile(d);
  await engine.verifyTarget({ workspaceId: WS, target: d, profile: prof, limit: 200, log });
}
for (const [d, x] of Object.entries(report.intersect)) {
  for (const s of x.sample) {
    s.results = [];
    for (const u of s.pages) {
      const theirs = (await q('SELECT status, rel FROM backlinks WHERE workspace_id = ? AND target = ? AND url_hash = ?', [WS, s.competitor, store.urlHash(u)]))[0];
      const ours = (await q('SELECT status FROM backlinks WHERE workspace_id = ? AND target = ? AND url_hash = ?', [WS, d, store.urlHash(u)]))[0];
      s.results.push({ url: u, competitorLink: theirs?.status || null, ourLink: ours?.status || null });
    }
  }
}

// Final counts per target.
for (const d of [...sites, ...competitors.map((c) => c.domain)]) {
  const c = await store.counts(WS, d);
  const live = await store.listBacklinks(WS, d, { status: ['live'] });
  const mentions = await store.listBacklinks(WS, d, { status: ['mention-only'] });
  const bucket = report.sites[d] || report.competitors[d];
  bucket.counts = c;
  bucket.live = live.map((r) => ({ url: r.source_url, anchor: r.anchor, rel: r.rel, class: r.class, why: r.class_reason }));
  bucket.mentions = mentions.map((r) => ({ url: r.source_url, class: r.class, note: r.note, title: r.title }));
}
const b1 = await dfsMod.balance();
report.balanceAfter = b1.balance;
report.spentByLedger = Math.round(spent * 10000) / 10000;
report.spentByBalance = Math.round((b0.balance - b1.balance) * 10000) / 10000;
report.finished = new Date().toISOString();
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(report, null, 1));
log(`DataForSEO balance after: $${b1.balance} (spent $${report.spentByBalance} by balance, $${report.spentByLedger} by response cost)`);
for (const [d, x] of Object.entries({ ...report.sites, ...report.competitors })) log(`${d}: ${JSON.stringify(x.counts.byStatus)} live by class ${JSON.stringify(x.counts.liveByClass)}`);
log(`wrote ${path.join(OUT, 'summary.json')}`);
await closePool();
