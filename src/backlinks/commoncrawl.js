// Common Crawl host-level web graph, read without downloading it (docs/BACKLINK-ENGINE.md, "Common Crawl verdict").
//
// Vertices: 48 gzip parts of "id \t reversed.host", sorted by reversed host, ids in the same order.
//   -> range-read the first 64 KB of every part (first id + first host), pick the one part that can hold a
//      host, stream only that part through gunzip. Nothing is written to disk.
// Edges: 192 gzip parts of "from_id \t to_id", sorted by from_id. Inbound links to one host need ALL parts
//   streamed (12.98 GB for cc-main-2026-jul-aug-sep); scanInbound() does that as a stream, keeping matches only.
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import readline from 'node:readline';

export const DATA = 'https://data.commoncrawl.org/';
export const GRAPH_INDEX = 'https://index.commoncrawl.org/graphinfo.json';

export const revHost = (h) => String(h).toLowerCase().replace(/^www\./, '').split('.').reverse().join('.');
export const fwdHost = (r) => String(r).split('.').reverse().join('.');

export async function latestRelease({ http = fetch } = {}) {
  const list = await (await http(GRAPH_INDEX)).json();
  return list[0];
}

async function pathsFile(release, kind, { http = fetch } = {}) {
  const url = `${DATA}projects/hyperlinkgraph/${release}/host/${release}-host-${kind}.paths.gz`;
  const buf = Buffer.from(await (await http(url)).arrayBuffer());
  return zlib.gunzipSync(buf).toString('utf8').split(/\r?\n/).filter(Boolean);
}

// Decompress as much of a truncated gzip prefix as possible.
function gunzipPrefix(buf) {
  return new Promise((resolve) => {
    const chunks = [];
    const z = zlib.createGunzip();
    z.on('data', (c) => chunks.push(c));
    const done = () => resolve(Buffer.concat(chunks).toString('utf8'));
    z.on('error', done);
    z.on('end', done);
    z.end(buf);
  });
}

// First line of each vertex part via a 64 KB range read. Returns [{ path, firstId, firstRev }].
export async function vertexPartHeads(release, { http = fetch, bytes = 65536 } = {}) {
  const paths = await pathsFile(release, 'vertices', { http });
  const heads = [];
  for (const p of paths) {
    const res = await http(DATA + p, { headers: { Range: `bytes=0-${bytes - 1}` } });
    const text = await gunzipPrefix(Buffer.from(await res.arrayBuffer()));
    const [id, rev] = text.split('\n')[0].split('\t');
    heads.push({ path: p, firstId: Number(id), firstRev: rev });
  }
  return heads;
}

export function partFor(heads, rev) {
  let pick = null;
  for (const h of heads) { if (h.firstRev <= rev) pick = h; else break; }
  return pick;
}

async function* gzLines(url, { http = fetch } = {}) {
  const res = await http(url);
  if (!res.ok) throw new Error(`Common Crawl ${res.status} for ${url}`);
  const stream = Readable.fromWeb(res.body).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) yield line;
}

// lookupHosts(['acmeroofing.example'], { release }) -> { release, found: { host: [{ id, rev }] }, bytesRead }
// Matches the host and its www. form (the graph keeps hosts, not domains).
export async function lookupHosts(hosts, { release, http = fetch, heads = null } = {}) {
  const rel = release || (await latestRelease({ http })).id;
  const hd = heads || await vertexPartHeads(rel, { http });
  const want = new Map();
  for (const h of hosts) { const r = revHost(h); want.set(r, h); want.set(`${r}.www`, h); }
  const byPart = new Map();
  for (const r of want.keys()) { const p = partFor(hd, r); if (p) { if (!byPart.has(p.path)) byPart.set(p.path, []); byPart.get(p.path).push(r); } }
  const found = Object.fromEntries(hosts.map((h) => [h, []]));
  for (const [p, revs] of byPart) {
    const set = new Set(revs);
    let left = set.size;
    for await (const line of gzLines(DATA + p, { http })) {
      const tab = line.indexOf('\t');
      const rev = line.slice(tab + 1);
      if (set.has(rev)) { found[want.get(rev)].push({ id: Number(line.slice(0, tab)), rev }); if (--left === 0) break; }
      if (rev > revs.reduce((a, b) => (a > b ? a : b)) + '￿') break;
    }
  }
  return { release: rel, found, heads: hd };
}

// Streams every edge part and keeps edges whose to_id is in `ids`. Opt-in (12.98 GB for 2026-jul-aug-sep).
// onPart(i, n, matchesSoFar) lets the CLI report progress. Returns Map(to_id -> Set(from_id)).
export async function scanInbound(ids, { release, http = fetch, concurrency = 4, onPart = () => {}, parts = null } = {}) {
  const want = new Set(ids.map(Number));
  const list = parts || await pathsFile(release, 'edges', { http });
  const hits = new Map([...want].map((i) => [i, new Set()]));
  let next = 0; let done = 0;
  const worker = async () => {
    while (next < list.length) {
      const p = list[next++];
      for await (const line of gzLines(DATA + p, { http })) {
        const tab = line.indexOf('\t');
        const to = Number(line.slice(tab + 1));
        if (want.has(to)) hits.get(to).add(Number(line.slice(0, tab)));
      }
      done++;
      onPart(done, list.length, [...hits.values()].reduce((n, s) => n + s.size, 0));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return hits;
}

// Resolve vertex ids to hosts, streaming only the parts whose id range holds them.
export async function resolveIds(ids, { heads, http = fetch } = {}) {
  const sorted = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  const out = new Map();
  const byPart = new Map();
  for (const id of sorted) {
    let pick = null;
    for (const h of heads) { if (h.firstId <= id) pick = h; else break; }
    if (pick) { if (!byPart.has(pick.path)) byPart.set(pick.path, new Set()); byPart.get(pick.path).add(id); }
  }
  for (const [p, set] of byPart) {
    const max = Math.max(...set);
    for await (const line of gzLines(DATA + p, { http })) {
      const tab = line.indexOf('\t');
      const id = Number(line.slice(0, tab));
      if (set.has(id)) out.set(id, fwdHost(line.slice(tab + 1)));
      if (id >= max) break;
    }
  }
  return out;
}
