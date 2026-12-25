// rank_check job: one SERP call per tracked keyword (its own location + device), stored in
// rank_runs for the run date. Payload { key: 'rank:<projectId>:<yyyy-mm-dd>', projectId, runDate, cursor }.
// Chunked: each step handles as many keywords as fit in the tick deadline, then requeues with
// the cursor (last keyword id) so a restart never double-pays. Calls go through the DataForSEO
// adapter with the workspace id, so the plan cap and usage ledger apply and a same-day repeat
// hits the cache (ttlDays 1) at $0.
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { call as dfsCall } from '../data/dataforseo.js';
import { planFor } from '../plans.js';
import { LANGUAGE, locationByCode } from '../data/locations.js';
import { writeRankAlerts } from '../engines/rank-alerts.js';
import { parsePositions, ownOrganic } from '../engines/ranktrack.js';
import { resolveGotoUrlsFor } from '../data/goto-links.js';
import { parseOwnership } from '../engines/serp-ownership.js';
import { DEFAULT_DEPTH, rankSettings, ENGINE_CHOICES } from '../engines/rank-settings.js';
import { writeFeatureAlerts } from '../engines/rank-feature-alerts.js';
import { storeSerpRows, recordRankFollowUp } from '../seo/research-store.js';
import * as mail from '../integrations/mail.js';

// Lane S2: the regular endpoint carries no AI Overview or local pack elements, so a project with ownership tracking on
// (the default; a per-project setting, see engines/rank-settings.js) uses the advanced endpoint. Same live price per SERP
// page ($0.002, dataforseo.com price page read 2026-10-17). SERP_ENDPOINT stays the regular one for callers that only
// need positions (on-page campaigns and the price quotes for them).
export const SERP_ENDPOINT = 'serp/google/organic/live/regular';
export const SERP_ENDPOINT_ADVANCED = 'serp/google/organic/live/advanced';
// Semrush tracks to position 100. Depth is billed per 10 results ($0.002 each on the live queue),
// so the default is 30 (top 3 pages); RANKHUB_SERP_DEPTH or the project's own depth setting raises it up to 100.
export const SERP_DEPTH = DEFAULT_DEPTH;

// Test seam: tests replace `call` with a fake that returns a SERP-shaped object, and `gotoFetch` with a fake fetch for
// the goto resolver (undefined = the global fetch).
export const rankCheckDeps = { call: dfsCall, mail: undefined, gotoFetch: undefined };

// ---------- ranking-moves digest (Batch Q d, E144) ----------
// After a run finishes, compare each keyword's position with the previous stored run and email the moves to the
// alert_settings recipient (Alerts & Digests page) through the SMTP sender in integrations/mail.js.
// Daily frequency: compared with the latest earlier run. Weekly: only on Mondays (UTC), compared with the latest
// run at least 7 days earlier. A move = position changed by MOVE_MIN or more, or the keyword entered / left the
// top 100 we track. Nothing moves -> no email. No extra API call: rank_runs only.
export const MOVE_MIN = 3;

export function rankMoves(current, previous, { min = MOVE_MIN } = {}) {
  const prev = new Map(previous.map((r) => [Number(r.keyword_id), r]));
  const out = [];
  for (const c of current) {
    const p = prev.get(Number(c.keyword_id));
    if (!p) continue;
    const a = p.position == null ? null : Number(p.position);
    const b = c.position == null ? null : Number(c.position);
    if (a == null && b == null) continue;
    if (a == null || b == null) { out.push({ keyword: c.keyword, from: a, to: b, delta: null, kind: b == null ? 'lost' : 'new' }); continue; }
    const d = a - b; // positive = moved up
    if (Math.abs(d) >= min) out.push({ keyword: c.keyword, from: a, to: b, delta: d, kind: d > 0 ? 'up' : 'down' });
  }
  const order = { new: 0, up: 1, down: 2, lost: 3 };
  return out.sort((x, y) => order[x.kind] - order[y.kind] || Math.abs(y.delta || 0) - Math.abs(x.delta || 0));
}

const fmtPos = (n) => (n == null ? 'not in top 100' : `#${n}`);
export function digestText(project, moves, { runDate, baseDate }) {
  const line = (m) => `- ${m.keyword}: ${fmtPos(m.from)} -> ${fmtPos(m.to)}${m.delta ? ` (${m.delta > 0 ? '+' : ''}${m.delta})` : ''}`;
  const groups = [['new', 'Entered the tracked range'], ['up', 'Moved up'], ['down', 'Moved down'], ['lost', 'Dropped out']];
  const parts = [`Ranking moves for ${project.name} (${project.domain}), ${baseDate} -> ${runDate}. Moves of ${MOVE_MIN}+ positions only.`];
  for (const [k, title] of groups) { const g = moves.filter((m) => m.kind === k); if (g.length) parts.push(`\n${title} (${g.length}):\n${g.map(line).join('\n')}`); }
  parts.push('\nSource: RankHub position tracking (DataForSEO Google organic SERP, stored in rank_runs).');
  return parts.join('\n');
}

export async function sendRankDigest(project, runDate, { now = new Date(), sender } = {}) {
  const alert = await one('SELECT * FROM alert_settings WHERE project_id = ?', [project.id]);
  if (!alert?.email || !alert.include_ranks || alert.frequency === 'none') return { sent: false, reason: 'no recipient or ranking moves turned off' };
  const weekly = alert.frequency === 'weekly';
  if (weekly && now.getUTCDay() !== 1) return { sent: false, reason: 'weekly digest goes out on Mondays' };
  const base = await one(
    weekly ? 'SELECT MAX(run_date) AS d FROM rank_runs WHERE project_id = ? AND run_date <= DATE_SUB(?, INTERVAL 7 DAY)' : 'SELECT MAX(run_date) AS d FROM rank_runs WHERE project_id = ? AND run_date < ?',
    [project.id, runDate],
  );
  if (!base?.d) return { sent: false, reason: 'no earlier run to compare with' };
  const baseDate = typeof base.d === 'string' ? base.d.slice(0, 10) : new Date(base.d).toISOString().slice(0, 10);
  const current = await q('SELECT keyword_id, keyword, position FROM rank_runs WHERE project_id = ? AND run_date = ?', [project.id, runDate]);
  const previous = await q('SELECT keyword_id, keyword, position FROM rank_runs WHERE project_id = ? AND run_date = ?', [project.id, baseDate]);
  const moves = rankMoves(current, previous);
  if (!moves.length) return { sent: false, reason: 'no moves', baseDate };
  const s = sender || rankCheckDeps.mail || mail;
  const up = moves.filter((m) => m.kind === 'up' || m.kind === 'new').length;
  const r = await s.sendMail({ to: alert.email, subject: `${project.name}: ${moves.length} ranking move${moves.length === 1 ? '' : 's'} (${up} up)`, text: digestText(project, moves, { runDate, baseDate }) });
  if (r.sent) await q('UPDATE alert_settings SET last_sent_at = NOW() WHERE project_id = ?', [project.id]);
  return { sent: !!r.sent, reason: r.sent ? undefined : r.reason, moves: moves.length, baseDate };
}

export function todayUtc(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

export function serpTask(keyword, { depth = SERP_DEPTH, aioLoad = false } = {}) {
  // r13-seo: a keyword tracked from a ZIP or service-area city carries a DataForSEO location_name instead of a code.
  const where = keyword.loc_name ? { location_name: String(keyword.loc_name) } : { location_code: Number(keyword.location_code) || 2840 };
  return {
    keyword: keyword.keyword,
    ...where,
    language_code: LANGUAGE,
    device: keyword.device === 'mobile' ? 'mobile' : 'desktop',
    os: keyword.device === 'mobile' ? 'android' : 'windows',
    depth,
    // Lane S2: ask the vendor to load the asynchronous AI Overview block (+1 base price, returned when there is none).
    ...(aioLoad ? { load_async_ai_overview: true } : {}),
  };
}

// Runs one keyword and stores the row. Returns { position, cost, cached }.
export async function checkKeyword({ project, keyword, runDate, workspace, plan, call = rankCheckDeps.call, settings = rankSettings(project, { workspacePlan: workspace?.plan }) }) {
  const endpoint = settings.ownership ? SERP_ENDPOINT_ADVANCED : SERP_ENDPOINT;
  const res = await call(endpoint, serpTask(keyword, { depth: settings.depth, aioLoad: settings.aioLoad }), { workspaceId: project.workspace_id, workspace, plan, ttlDays: 1 });
  const result = res.result?.[0] || null;
  // D-473: when Google wrapped our result in a goto link, the item holds only our site root. One request to the goto
  // link gives the exact page (stored in rank_runs.url). Only our own hit is resolved, never the other results.
  // When it does not resolve, the position is kept but no page is claimed: rank_runs.url stays NULL, and
  // serp_features carries url_exact = false and site_url = our site root (cannibalization reads it). Every reader of
  // rank_runs.url (Pages tab, on-page import, striking-distance work, internal-link ideas, Looker) then skips the row
  // instead of treating our home page as the page that ranks.
  await resolveGotoUrlsFor([ownOrganic(result, project.domain)].filter(Boolean), { limit: 1, fetchImpl: rankCheckDeps.gotoFetch });
  const parsed = parsePositions(result, project.domain);
  const features = { ...parsed.featureFlags, featured: parsed.featured, rank_absolute: parsed.rankAbsolute, organic_count: parsed.organicCount, no_results: !!res.noResults };
  if (parsed.url) features.url_exact = true;
  else if (parsed.siteUrl) { features.url_exact = false; features.site_url = parsed.siteUrl.slice(0, 300); }
  // r13-seo: paid items of the same response (no extra call) and the location the check was asked from.
  features.paid_position = parsed.paidPosition;
  features.paid_url = parsed.paidUrl;
  features.paid_top = parsed.paidTop;
  // Lane S2: our AI Overview citation and local-pack slot, from the same response (advanced endpoint only).
  const own = settings.ownership && result ? parseOwnership(result, project) : null;
  const locUsed = keyword.loc_name ? String(keyword.loc_name).slice(0, 160) : (locationByCode(keyword.location_code)?.name || `location_code ${Number(keyword.location_code) || 2840}`);
  const earlier = await one('SELECT position FROM rank_runs WHERE project_id = ? AND keyword_id = ? AND run_date < ? ORDER BY run_date DESC LIMIT 1', [project.id, keyword.id, runDate]);
  await q(
    `REPLACE INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, rank_absolute, url, serp_features, top10, cost_usd, cached, checked_at, loc_name, paid_position, aio_cited, pack_position, own_serp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?)`,
    [project.id, runDate, keyword.id, keyword.keyword, keyword.location_code, keyword.device, parsed.position, parsed.rankAbsolute, parsed.url ? parsed.url.slice(0, 1024) : null, JSON.stringify(features), JSON.stringify(parsed.top10), res.cost || 0, res.cached ? 1 : 0, locUsed, parsed.paidPosition, own ? own.aioCited : null, own ? own.packPosition : null, own ? JSON.stringify(own.stored) : null],
  );
  await storeSerpRows({ project, keyword, runDate, rows: parsed.rows });
  await recordRankFollowUp({
    project, keyword, position: parsed.position, url: parsed.url, previousPosition: earlier?.position ?? null, runDate, volume: keyword.volume,
  });
  return { position: parsed.position, cost: res.cost || 0, cached: !!res.cached, rows: parsed.rows?.length || 0 };
}

// Lane S2: an extra engine (Bing) for the same keyword, location and device. Stored in rank_engine_runs; Google's rank_runs
// and everything that reads it are untouched. Same response shape as Google's advanced result (docs: serp/bing/organic).
export async function checkKeywordEngine({ project, keyword, runDate, engine, settings, call = rankCheckDeps.call, workspace, plan }) {
  const def = ENGINE_CHOICES[engine];
  if (!def) throw new Error(`unknown engine ${engine}`);
  const res = await call(def.endpoint, serpTask(keyword, { depth: settings.depth }), { workspaceId: project.workspace_id, workspace, plan, ttlDays: 1 });
  const result = res.result?.[0] || null;
  const parsed = parsePositions(result, project.domain);
  const own = result ? parseOwnership(result, project) : null;
  const features = { ...parsed.featureFlags, featured: parsed.featured, organic_count: parsed.organicCount, no_results: !!res.noResults };
  await q(
    `REPLACE INTO rank_engine_runs (workspace_id, project_id, keyword_id, run_date, engine, keyword, location_code, loc_name, device, position, rank_absolute, url, aio_cited, pack_position, serp_features, top10, cost_usd, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [project.workspace_id, project.id, keyword.id, runDate, engine, keyword.keyword, keyword.location_code, keyword.loc_name ? String(keyword.loc_name).slice(0, 160) : null, keyword.device, parsed.position, parsed.rankAbsolute, parsed.url ? parsed.url.slice(0, 1024) : null, own ? own.aioCited : null, own ? own.packPosition : null, JSON.stringify(features), JSON.stringify(parsed.top10), res.cost || 0],
  );
  return { position: parsed.position, cost: res.cost || 0, cached: !!res.cached };
}

registerJob('rank_check', async (job, ctx) => {
  const { projectId } = job.payload;
  const runDate = job.payload.runDate || todayUtc();
  const project = await one('SELECT * FROM projects WHERE id = ?', [projectId]);
  if (!project) return { done: true, result: { skipped: 'project gone' } };
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [project.workspace_id]);
  const plan = planFor(workspace);
  const stats = { ...(job.payload.stats || { checked: 0, cost: 0, cached: 0, errors: 0 }) };
  const settings = rankSettings(project, { workspacePlan: workspace?.plan });
  let cursor = Number(job.payload.cursor || 0);
  const deadline = ctx.deadline || Date.now() + 20000;

  for (;;) {
    if (Date.now() > deadline - 3000) return { done: false, payload: { ...job.payload, runDate, cursor, stats } };
    const kws = await q('SELECT * FROM keywords WHERE project_id = ? AND id > ? ORDER BY id LIMIT 5', [projectId, cursor]);
    if (!kws.length) break;
    for (const kw of kws) {
      try {
        const r = await checkKeyword({ project, keyword: kw, runDate, workspace, plan, settings });
        stats.checked++;
        stats.cost = Math.round((stats.cost + r.cost) * 100000) / 100000;
        if (r.cached) stats.cached++;
        for (const engine of settings.engines) {
          try {
            const b = await checkKeywordEngine({ project, keyword: kw, runDate, engine, settings, workspace, plan });
            stats.cost = Math.round((stats.cost + b.cost) * 100000) / 100000;
            stats[engine] = (stats[engine] || 0) + 1;
          } catch (e2) {
            if (e2.code === 'cap_reached' || e2.code === 'needs_credentials') throw e2;
            stats.errors++;
            ctx.log?.('warn', `rank_check ${engine} kw ${kw.id}: ${e2.message}`);
          }
        }
      } catch (e) {
        // A cap or credential wall stops the whole run: nothing else would succeed either.
        if (e.code === 'cap_reached' || e.code === 'needs_credentials') throw e;
        stats.errors++;
        ctx.log?.('warn', `rank_check kw ${kw.id}: ${e.message}`);
      }
      cursor = kw.id;
    }
  }
  let digest = null;
  try {
    const d = await sendRankDigest(project, runDate);
    digest = d.sent ? `sent (${d.moves} moves vs ${d.baseDate})` : `not sent: ${d.reason}`;
  } catch (e) {
    digest = `not sent: ${e.message}`;
    ctx.log?.('warn', `rank_check digest ${projectId}: ${e.message}`);
  }
  // ---- r13-seo ----
  // In-app rank-move alerts (rank_alerts, listed on /pr/alerts). Stored data only; never emailed from here.
  let alerts = null;
  try { const a = await writeRankAlerts(project, runDate); alerts = a.skipped || `${a.written} alert row(s)`; } catch (e) { alerts = `not written: ${e.message}`; ctx.log?.('warn', `rank_check alerts ${projectId}: ${e.message}`); }
  // Lane S2: in-app AI Overview / local-pack change rows. Stored data only; never emailed from here.
  let featureAlerts = null;
  try { const a = await writeFeatureAlerts(project, runDate); featureAlerts = a.skipped || `${a.written} feature alert row(s)`; } catch (e) { featureAlerts = `not written: ${e.message}`; ctx.log?.('warn', `rank_check feature alerts ${projectId}: ${e.message}`); }
  // ---- end r13-seo ----
  return { done: true, result: { runDate, ...stats, digest, alerts, featureAlerts } };
});
