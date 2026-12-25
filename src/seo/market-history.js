import { q, one } from '../db.js';
import { companySiteSignals } from './company-site-signals.js';
import { txRetry, activity, fail } from '../crm/store.js';
import { firecrawlConfigured } from '../backlinks/firecrawl.js';
import { decode, monthKey, samples, marketDomain, evidenceFor } from './market-evidence.js';

export const RENDER_CAP = 3;
export const watchlist = async (w, p) => {
  const rows = await q(`SELECT c.domain FROM competitor_watch c JOIN projects p ON p.id=c.project_id
    WHERE p.workspace_id=? AND p.id=? ORDER BY c.domain LIMIT 101`, [w, p]);
  return [...new Set(rows.map(r => marketDomain(r.domain)).filter(Boolean))].slice(0, 100);
};

export async function canRender(w, p, env = process.env) {
  if (env.MARKET_FIRECRAWL !== '1' || !firecrawlConfigured(env)) return false;
  const row = await one(`SELECT is_enabled,staging_verified FROM launch_dark_flags
    WHERE workspace_id=? AND project_id=? AND flag_key='firecrawl_live'`, [w, p]);
  return row?.is_enabled === 1 && row.staging_verified === 1;
}

export async function saveMarketSchedule(scope, body, env = process.env) {
  const { workspaceId: w, projectId: p, userId: u } = scope;
  if (!['schedule', 'pause'].includes(body.action)) fail(400, 'Choose a schedule action.');
  const enabled = body.action === 'schedule';
  const domains = enabled ? await watchlist(w, p) : [];
  if (enabled && !domains.length) fail(400, 'Add a public competitor domain first.');
  const render = enabled && body.render === '1';
  if (render && !(await canRender(w, p, env))) fail(409, 'Public page rendering is unavailable.');
  if (render && body.confirm !== 'yes') fail(400, 'Confirm the monthly Firecrawl limit.');
  const selected = !render ? [] : Array.isArray(body.domains) ? body.domains : [body.domains];
  if (render && (!selected.length || selected.length > RENDER_CAP || new Set(selected).size !== selected.length)) {
    fail(400, 'Choose up to three distinct public domains.');
  }
  // Never auto-substitute a new watchlist entry for a site the owner approved.
  if (selected.some(name => !domains.includes(name))) fail(409, 'The watchlist changed. Review the domains again.');
  return txRetry(async db => {
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', [w, p])) fail(404, 'Business not found.');
    if (!await db.get("SELECT id FROM users WHERE workspace_id=? AND id=? AND role='owner' AND deactivated_at IS NULL FOR UPDATE", [w, u])) {
      fail(403, 'Owner access required.');
    }
    const row = await db.get('SELECT revision FROM market_schedules WHERE workspace_id=? AND project_id=? FOR UPDATE', [w, p]);
    if (String(row?.revision ?? 0) !== String(body.revision)) fail(409, 'Schedule changed. Reload this page.');
    await db.run(`INSERT INTO market_schedules(workspace_id,project_id,owner_id,enabled,render_domains)
      VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE owner_id=VALUES(owner_id),enabled=VALUES(enabled),
      render_domains=VALUES(render_domains),revision=revision+1`, [w, p, u, enabled ? 1 : 0, JSON.stringify(selected)]);
    await activity(db, scope, 'market.' + body.action, p, enabled ?
      'Monthly market reports enabled. Public renders allowed for ' + selected.length + ' sites.' : 'Monthly market reports paused.');
  });
}

async function ranked(w, p, start, end) {
  // Limit after taking the most recent run per keyword. A daily schedule must not crowd out weekly searches.
  const rows = await q(`SELECT r.keyword_id,r.keyword,r.run_date,r.location_code,r.loc_name,r.device,r.position,r.top10
    FROM rank_runs r JOIN projects p ON p.id=r.project_id
    JOIN (SELECT keyword_id,MAX(run_date) AS last_day FROM rank_runs
      WHERE project_id=? AND run_date>=? AND run_date<? AND JSON_LENGTH(top10)>0 GROUP BY keyword_id) x
      ON r.keyword_id=x.keyword_id AND r.run_date=x.last_day
    WHERE p.workspace_id=? AND r.project_id=? ORDER BY r.keyword_id LIMIT 2000`, [p, start, end, w, p]);
  return samples(rows);
}

export async function marketRows(w, p, month) {
  const domains = await watchlist(w, p);
  if (!domains.length) return [];
  const start = month + '-01';
  const prior = monthKey(new Date(start), -1);
  const end = monthKey(new Date(start), 1) + '-01';
  const [current, previous, estimates, pages] = await Promise.all([
    ranked(w, p, start, end), ranked(w, p, prior + '-01', start),
    q(`SELECT s.domain,s.month,s.organic_etv,s.organic_count,s.fetched_at FROM competitor_snapshots s
      JOIN projects p ON p.id=s.project_id WHERE p.workspace_id=? AND p.id=? AND s.month IN (?,?)`, [w, p, month, prior]),
    q(`SELECT c.domain,c.url,c.kind,c.first_seen FROM competitor_pages c JOIN projects p ON p.id=c.project_id
      WHERE p.workspace_id=? AND p.id=? AND c.baseline=0 AND c.first_seen>=? AND c.first_seen<?
      ORDER BY c.first_seen DESC,c.id DESC LIMIT 300`, [w, p, start, end]),
  ]);
  for (const row of [...pages, ...estimates]) row.domain = marketDomain(row.domain);
  return domains.map(d => evidenceFor(d, month, current, previous, estimates, pages));
}

// Shared with the territory map. Only measured locations count. A page path is not proof of service coverage.
export async function readMarketStrength(workspaceId, projectId) {
  const now = new Date();
  const current = await marketRows(workspaceId, projectId, monthKey(now));
  if (!current.length || current.some(row => row.keywords)) return current;
  const prior = await marketRows(workspaceId, projectId, monthKey(now, -1));
  if (prior.some(row => row.keywords)) return prior;
  return current.some(row => row.observedAt) ? current : prior;
}

export async function storedReport(w, p, month) {
  const saved = await one(`SELECT m.report_json FROM market_reports m JOIN projects p
    ON p.id=m.project_id AND p.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.report_month=?`, [w, p, month]);
  return saved ? decode(saved.report_json) : null;
}

export const marketJobKey = (w, p, month, revision) => ['market', w, p, month, revision].join(':');

export async function marketPulse(w, p) {
  const closed = monthKey(new Date(), -1);
  const info = await one(`SELECT s.enabled,s.revision,
    (SELECT MAX(r.report_month) FROM market_reports r WHERE r.workspace_id=p.workspace_id AND r.project_id=p.id) AS latest
    FROM projects p LEFT JOIN market_schedules s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    WHERE p.workspace_id=? AND p.id=?`, [w, p]);
  const latest = info?.latest || null;
  let status = info?.enabled ? 'waiting' : 'off';
  if (info?.enabled && latest === closed) status = 'saved';
  if (status === 'waiting') {
    const job = await one(`SELECT state FROM jobs WHERE workspace_id=? AND type='market_month'
      AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.key'))=? ORDER BY id DESC LIMIT 1`,
      [w, marketJobKey(w, p, closed, info.revision)]);
    if (job) status = job.state === 'done' ? 'skipped' : job.state;
  }
  const messages = {
    off: latest ? 'Paused. Last report saved for ' + latest + '.' : 'Compare local search coverage and save monthly reports.',
    waiting: 'Waiting for the next worker run.', queued: 'Monthly report queued.', running: 'Preparing monthly report.',
    failed: 'Report failed. Check the watchlist and save the schedule again to retry.',
    skipped: 'Report skipped. Check site access and schedule settings before retrying.',
    saved: 'Report saved for ' + latest + '.',
  };
  return { latest, status, message: messages[status] || messages.waiting };
}

export async function readMarketPage(w, p, month) {
  const [schedule, archives, domains, renderReady, pulse] = await Promise.all([
    one('SELECT enabled,revision,render_domains FROM market_schedules WHERE workspace_id=? AND project_id=?', [w, p]),
    q('SELECT report_month FROM market_reports WHERE workspace_id=? AND project_id=? ORDER BY report_month DESC LIMIT 60', [w, p]),
    watchlist(w, p), canRender(w, p), marketPulse(w, p),
  ]);
  const saved = archives.map(r => r.report_month);
  const target = month || saved[0];
  const current = monthKey(), closed = monthKey(new Date(), -1);
  if (target && target !== 'preview' && target !== 'current' && !saved.includes(target)) fail(404, 'Report not found.');
  const preview = !target || ['preview', 'current'].includes(target);
  const period = target === 'current' ? current : closed;
  const report = preview ? { month: period, rows: await marketRows(w, p, period) } : await storedReport(w, p, target);
  if (!report) fail(404, 'Report not found.');
  for (const row of report.rows) {
    if (row.page?.status !== 'observed') continue;
    row.siteSignals = companySiteSignals(row.domain, row.page, row.changes);
    // Only display the normalized evidence. The saved projection stays private.
    delete row.page.business;
  }
  return {
    report, saved, preview, closed, current, domains, renderReady, pulse,
    renderCap: RENDER_CAP, revision: schedule?.revision ?? 0,
    enabled: !!schedule?.enabled, renderDomains: decode(schedule?.render_domains) || [],
  };
}

// Only completed snapshots count. A reservation or partial capture is not a
// report and is never returned. Require both the owned project and its watch.
export async function readCompanySiteSignals(scope, rawDomain) {
  const domain = marketDomain(rawDomain);
  const { workspaceId: w, projectId: p } = scope || {};
  if (!domain || ![w, p].every(id => Number.isSafeInteger(id) && id > 0)) return [];
  const rows = await q(`SELECT JSON_EXTRACT(r.report_json,
      REPLACE(JSON_UNQUOTE(JSON_SEARCH(r.report_json,'one',?,NULL,'$.rows[*].domain')),'.domain','')) AS entry
    FROM market_reports r
    JOIN projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=?
      AND EXISTS (SELECT 1 FROM competitor_watch c WHERE c.project_id=p.id AND c.domain IN (?,?))
    ORDER BY r.report_month DESC LIMIT 12`, [domain, w, p, domain, 'www.' + domain]);
  for (const row of rows) {
    const entry = decode(row.entry);
    if (entry?.domain !== domain || entry.page?.status !== 'observed') continue;
    return companySiteSignals(domain, entry.page, entry.changes);
  }
  return [];
}
