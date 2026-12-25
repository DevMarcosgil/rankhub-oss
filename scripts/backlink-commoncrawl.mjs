#!/usr/bin/env node
// Common Crawl host graph CLI for the backlink engine (opt-in; not on the weekly schedule).
//   node scripts/backlink-commoncrawl.mjs --hosts a.com,b.com            vertex lookup only (about 3 MB + one part)
//   node scripts/backlink-commoncrawl.mjs --hosts a.com,b.com --scan     + stream all edge parts (12.98 GB for
//                                                                        cc-main-2026-jul-aug-sep), keep matches
// Output: JSON to --out (default A:/JARVIS/scratch/commoncrawl/<release>-inbound.json). Never writes graph data.
import fs from 'node:fs';
import path from 'node:path';
import { latestRelease, lookupHosts, scanInbound, resolveIds } from '../src/backlinks/commoncrawl.js';

const args = process.argv.slice(2);
const arg = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const hosts = String(arg('--hosts', '')).split(',').map((s) => s.trim()).filter(Boolean);
if (!hosts.length) { console.error('usage: --hosts a.com,b.com [--scan] [--release id] [--concurrency 4] [--out file]'); process.exit(2); }
const release = arg('--release') || (await latestRelease()).id;
const out = arg('--out') || `A:/JARVIS/scratch/commoncrawl/${release}-inbound.json`;
fs.mkdirSync(path.dirname(out), { recursive: true });

const t0 = Date.now();
const look = await lookupHosts(hosts, { release });
const result = { release, hosts: {}, scanned: false, secs: null };
for (const h of hosts) result.hosts[h] = { vertices: look.found[h], inbound: [] };
console.log(`[cc] ${release}: ${hosts.map((h) => `${h}=${look.found[h].length ? look.found[h].map((v) => v.id).join('/') : 'not in graph'}`).join(' ')}`);

if (args.includes('--scan')) {
  const ids = hosts.flatMap((h) => look.found[h].map((v) => v.id));
  if (ids.length) {
    const hits = await scanInbound(ids, { release, concurrency: Number(arg('--concurrency', 4)), onPart: (i, n, m) => { if (i % 8 === 0 || i === n) console.log(`[cc] edges ${i}/${n} parts, ${m} matches, ${((Date.now() - t0) / 60000).toFixed(1)} min`); } });
    const fromIds = [...hits.values()].flatMap((s) => [...s]);
    const names = await resolveIds(fromIds, { heads: look.heads });
    for (const h of hosts) {
      const set = new Set();
      for (const v of look.found[h]) for (const f of hits.get(v.id) || []) set.add(names.get(f) || `id:${f}`);
      result.hosts[h].inbound = [...set].sort();
    }
    result.scanned = true;
  }
}
result.secs = Math.round((Date.now() - t0) / 1000);
fs.writeFileSync(out, JSON.stringify(result, null, 1));
console.log(`[cc] wrote ${out} (${result.secs}s)`);
