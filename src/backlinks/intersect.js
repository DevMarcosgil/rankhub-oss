// Competitor link-intersect: referring domains that link to 2+ competitors in a vertical but not to us.
// Input: data/backlinks/competitor-refdomains.json (built by scripts/backlink-intersect-import.mjs from the
// competitor branches), plus competitor targets the user added with live/seeded rows in `backlinks`.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { classifyDomain, SEARCH_HOSTS } from './classify.js';
import { normHost } from './extract.js';
import { rootDomain } from '../data/bridge.js';

export const DATA_FILE = path.join(config.root, 'data', 'backlinks', 'competitor-refdomains.json');

let cached = null;
export function loadCompetitorData(file = DATA_FILE) {
  if (cached && cached.file === file) return cached.data;
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { verticals: {} };
  cached = { file, data };
  return data;
}

// Which vertical(s) a site of ours belongs to.
export function verticalsFor(domain, data = loadCompetitorData()) {
  const d = normHost(domain);
  return Object.entries(data.verticals || {}).filter(([, v]) => (v.ourSites || []).includes(d)).map(([k]) => k);
}

// intersect({ competitors: { 'a.com': ['x.org', ...] }, ours: Set(root domains), min: 2 })
//   -> [{ domain, competitors: [...], count, class, reason }] most-shared first. Spam is dropped, review kept.
export function intersect({ competitors, ours = new Set(), min = 2, exclude = [] }) {
  const by = new Map();
  const compRoots = new Set(Object.keys(competitors).map((c) => rootDomain(normHost(c))));
  const skip = new Set([...exclude, ...SEARCH_HOSTS.filter((h) => h.split('.').length === 2)].map((x) => rootDomain(normHost(x))));
  const oursRoots = new Set([...ours].map((x) => rootDomain(normHost(x))));
  for (const [comp, refs] of Object.entries(competitors)) {
    for (const r of new Set((refs || []).map((x) => rootDomain(normHost(x))).filter(Boolean))) {
      if (compRoots.has(r) || skip.has(r)) continue;
      if (!by.has(r)) by.set(r, new Set());
      by.get(r).add(normHost(comp));
    }
  }
  const out = [];
  for (const [domain, comps] of by) {
    if (comps.size < min || oursRoots.has(domain)) continue;
    const cls = classifyDomain(domain);
    if (cls.class === 'spam') continue;
    out.push({ domain, competitors: [...comps].sort(), count: comps.size, class: cls.class, reason: cls.reason });
  }
  return out.sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}

// Competitor -> referring domains for one of our sites, from the branch data plus any added competitors.
export function competitorMap(ourDomain, { data = loadCompetitorData(), extra = {} } = {}) {
  const map = {};
  for (const v of verticalsFor(ourDomain, data)) {
    for (const [comp, info] of Object.entries(data.verticals[v].competitors || {})) {
      map[comp] = [...new Set([...(map[comp] || []), ...(info.refdomains || [])])];
    }
  }
  for (const [comp, refs] of Object.entries(extra)) map[comp] = [...new Set([...(map[comp] || []), ...refs])];
  return map;
}
