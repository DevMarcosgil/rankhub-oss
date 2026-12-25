// asset_health job (lane B): every night, check every asset in /assets for STATUS ONLY (HTTP status, title,
// response time). No audit, no paid call. Websites go through assets.checkStatus (same cache row the
// Assets page reads); profile URLs (Facebook, LinkedIn, Instagram, ...) get a plain status probe recorded
// as a status check with a note, because those platforms often block bots. Fenced and retired assets are never
// touched. The job re-queues itself for the next 03:30 UTC, so it survives restarts; ensureAssetHealth() is
// called from the server tick and is a no-op when a job is already queued.
import { registerJob, enqueue } from '../jobs.js';
import { one } from '../db.js';
import * as assets from '../harvest/assets.js';
import { getPage, titleOf, pool } from '../harvest/fetcher.js';

export const deps = { fetch: undefined };

export function nextNightly(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), 3, 30, 0));
  if (d.getTime() <= from.getTime()) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

const probeable = (a) => a.type !== 'website' && a.status_flag !== 'fenced' && a.status_flag !== 'retired' && /^https?:\/\//i.test(a.url || '');

export async function runAssetHealth({ fetch: f = deps.fetch } = {}) {
  const all = await assets.listAssets();
  const sites = all.filter(assets.canFetch);
  const profiles = all.filter(probeable);
  const out = { checked: 0, ok: 0, down: 0, skipped: all.length - sites.length - profiles.length, down_names: [] };
  const siteRes = await pool(sites, 6, async (a) => ({ a, r: await assets.checkStatus(a, { fetch: f, force: true }) }));
  const profRes = await pool(profiles, 4, async (a) => {
    const page = await getPage(a.url, { fetch: f, timeoutMs: 9000 });
    const result = { status: page.status, title: page.error ? null : titleOf(page.html), error: page.error, finalUrl: page.finalUrl, ms: page.ms, redirected: page.redirected, note: 'profile URL probe; social sites often answer bots with 4xx or a login wall' };
    await assets.recordCheck(a.id, 'status', result);
    return { a, r: result };
  });
  for (const { a, r } of [...siteRes, ...profRes]) {
    out.checked++;
    if (r.error || !(r.status >= 200 && r.status < 400)) { out.down++; out.down_names.push(a.name); } else out.ok++;
  }
  return out;
}

registerJob('asset_health', async (job) => {
  const result = await runAssetHealth();
  return { done: false, payload: { ...(job.payload || {}), last: { ...result, at: new Date().toISOString() } }, next: nextNightly() };
});

export async function ensureAssetHealth() {
  const existing = await one('SELECT id FROM jobs WHERE type = "asset_health" AND state IN ("queued","running") LIMIT 1');
  if (existing) return existing.id;
  return enqueue('asset_health', { key: 'asset-health' }, { runAfter: nextNightly(), dedupe: true });
}
