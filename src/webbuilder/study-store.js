// Website Builder — Study-First corpus store (STUDY_FIRST, under
// WEBSITE_BUILDER). Per-category reference corpora + pattern briefs,
// server-side. workspace_id = 0 is the system seed (the trial's roofing
// corpus), planted lazily by ensureSeed() and visible to every workspace
// as the fallback; a workspace's own row (from a re-study or a brief edit)
// shadows the seed for that category. Every read is workspace-scoped with
// the seed fallback; every write lands on the workspace's own row — the
// seed is never overwritten by tenant work.
import { q, one } from '../db.js';
import { distillBrief, normalizeScrape } from './study-first.js';
import { scrapeSite, SCRAPE_COST_USD } from './study-capture.js';
import { ROOFING_SEED } from './study-seed-roofing.js';

const parseJson = (v, fallback) => { if (v == null) return fallback; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return fallback; } };
export const normCategory = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

// Plant the system seed (idempotent): the trial's roofing corpus + brief.
// The brief_json is distilled from the shipped records at plant time, so
// the stored brief is always exactly what the distiller produces from the
// stored corpus.
export async function ensureSeed() {
  const existing = await one('SELECT id FROM wb_study_corpora WHERE workspace_id=0 AND category=?', [ROOFING_SEED.category]);
  if (existing) return existing;
  const { briefJson } = distillBrief(ROOFING_SEED.records, { category: ROOFING_SEED.category, label: ROOFING_SEED.label, studiedAt: '2026-12-23' });
  await q(`INSERT IGNORE INTO wb_study_corpora (workspace_id, category, label, source, site_count, corpus, brief_md, brief_json, cost_usd)
    VALUES (0,?,?,?,?,?,?,?,0)`,
    [ROOFING_SEED.category, ROOFING_SEED.label, 'seed', ROOFING_SEED.records.length, JSON.stringify(ROOFING_SEED.records), ROOFING_SEED.briefMd, JSON.stringify(briefJson)]);
  return one('SELECT id FROM wb_study_corpora WHERE workspace_id=0 AND category=?', [ROOFING_SEED.category]);
}

// The merged view a workspace sees: its own rows shadow the seed per
// category; seed categories it has not touched still show.
export async function listCorpora(ws) {
  await ensureSeed();
  const rows = await q('SELECT * FROM wb_study_corpora WHERE workspace_id IN (0,?) ORDER BY category, workspace_id', [Number(ws)]);
  const byCat = new Map();
  for (const r of rows) byCat.set(r.category, r); // workspace row (higher workspace_id, later) wins
  return [...byCat.values()].map((r) => ({ ...r, corpus: parseJson(r.corpus, []), brief_json: parseJson(r.brief_json, null) }));
}

export async function getCorpus(ws, category) {
  await ensureSeed();
  const cat = normCategory(category);
  if (!cat) return null;
  const own = await one('SELECT * FROM wb_study_corpora WHERE workspace_id=? AND category=?', [Number(ws), cat]);
  const row = own || await one('SELECT * FROM wb_study_corpora WHERE workspace_id=0 AND category=?', [cat]);
  return row ? { ...row, corpus: parseJson(row.corpus, []), brief_json: parseJson(row.brief_json, null) } : null;
}

async function upsertCorpus(ws, { category, label, source, records, briefMd, briefJson, costUsd = 0, createdBy = null }) {
  const cat = normCategory(category);
  await q(`INSERT INTO wb_study_corpora (workspace_id, category, label, source, site_count, corpus, brief_md, brief_json, cost_usd, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE label=VALUES(label), source=VALUES(source), site_count=VALUES(site_count), corpus=VALUES(corpus),
      brief_md=VALUES(brief_md), brief_json=VALUES(brief_json), cost_usd=VALUES(cost_usd), created_by=VALUES(created_by)`,
    [Number(ws), cat, String(label || cat).slice(0, 160), source, records.length, JSON.stringify(records), briefMd, JSON.stringify(briefJson), costUsd, createdBy]);
  return getCorpus(ws, cat);
}

// Save an edited brief for a category: copy-on-write over whatever the
// workspace currently reads (seed included), so the seed and every other
// workspace keep the original. The corpus rides along unchanged.
export async function updateBrief(ws, category, briefMd, createdBy = null) {
  const cur = await getCorpus(ws, category);
  if (!cur) throw Object.assign(new Error(`No studied corpus for category: ${category}`), { statusCode: 400 });
  const text = String(briefMd || '').slice(0, 60000);
  if (!text.trim()) throw Object.assign(new Error('The brief cannot be empty.'), { statusCode: 400 });
  if (Number(cur.workspace_id) === Number(ws)) {
    await q('UPDATE wb_study_corpora SET brief_md=?, source=?, created_by=? WHERE id=? AND workspace_id=?', [text, 'manual', createdBy, cur.id, Number(ws)]);
    return getCorpus(ws, category);
  }
  return upsertCorpus(ws, { category: cur.category, label: cur.label, source: 'manual', records: cur.corpus || [], briefMd: text, briefJson: cur.brief_json, costUsd: Number(cur.cost_usd || 0), createdBy });
}

// The explicit re-study: capture each URL once (Firecrawl), normalize,
// distill a fresh brief, store it as the workspace's corpus for the
// category. Cost = successful scrapes x the per-scrape rate (estimate).
// Failed scrapes are reported, never fatal; zero successes stores nothing.
export async function restudyCategory(ws, category, urls, { scrape = scrapeSite, userId = null } = {}) {
  const cat = normCategory(category);
  if (!cat) throw Object.assign(new Error('A category is required.'), { statusCode: 400 });
  const list = [...new Set((Array.isArray(urls) ? urls : []).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 50);
  if (!list.length) throw Object.assign(new Error('Give at least one http(s) URL to study.'), { statusCode: 400 });
  const records = [];
  const failed = [];
  for (const url of list) {
    const got = await scrape(url);
    if (got?.ok && got.markdown) records.push(normalizeScrape({ ...got, url }));
    else failed.push(url);
  }
  const costUsd = Math.round(records.length * SCRAPE_COST_USD * 10000) / 10000;
  if (!records.length) return { siteCount: 0, failed, costUsd: 0, row: null };
  const label = cat.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const { briefJson, briefMd } = distillBrief(records, { category: cat, label, studiedAt: new Date().toISOString().slice(0, 10) });
  const row = await upsertCorpus(ws, { category: cat, label, source: 'restudy', records, briefMd, briefJson, costUsd, createdBy: userId });
  return { siteCount: records.length, failed, costUsd, row };
}
