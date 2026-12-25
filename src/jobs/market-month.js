// Owner opt-in. The worker runs as soon as a month closes, or on the first tick
// after setup. Public page evidence is dated when collected, never backdated.
import { enqueue, registerJob } from '../jobs.js';
import { q, one } from '../db.js';
import { appsFor } from '../entitlements.js';
import { config } from '../config.js';
import { canRender, marketRows, storedReport, RENDER_CAP, marketJobKey } from '../seo/market-history.js';
import { decode, monthKey } from '../seo/market-evidence.js';
import { captureHomepage, pageChanges } from '../seo/market-render.js';

const jobName = 'market_month';
const closedMonth = () => monthKey(new Date(), -1);
const activeSql = `FROM market_schedules s
  JOIN projects p ON p.id=s.project_id AND p.workspace_id=s.workspace_id
  JOIN workspaces w ON w.id=s.workspace_id AND w.delete_requested_at IS NULL
  JOIN users u ON u.id=s.owner_id AND u.workspace_id=s.workspace_id AND u.role='owner' AND u.deactivated_at IS NULL`;

async function consent(w, p) {
  if (!config.rosFullSuite.enabled || !(await appsFor(w)).has('seo')) return null;
  return one(`SELECT s.revision,s.render_domains ${activeSql}
    WHERE s.workspace_id=? AND s.project_id=? AND s.enabled=1`, [w, p]);
}

export async function enqueueMarketReports() {
  if (!config.rosFullSuite.enabled) return [];
  const month = closedMonth();
  const pending = await q(`SELECT s.workspace_id AS w,s.project_id AS p,s.revision ${activeSql}
    LEFT JOIN market_reports r ON r.workspace_id=s.workspace_id AND r.project_id=s.project_id AND r.report_month=?
    WHERE s.enabled=1 AND r.report_month IS NULL
      AND EXISTS (SELECT 1 FROM competitor_watch c WHERE c.project_id=p.id)
    ORDER BY s.workspace_id,s.project_id`, [month]);
  const ids = [];
  for (const { w, p, revision } of pending) {
    if (!(await appsFor(w)).has('seo')) continue;
    const key = marketJobKey(w, p, month, revision);
    // Exhausted jobs need review or fresh consent, not an infinite retry loop.
    if (await one(`SELECT id FROM jobs WHERE workspace_id=? AND type=? AND state IN ('failed','done')
      AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.key'))=? LIMIT 1`, [w, jobName, key])) continue;
    ids.push(await enqueue(jobName, { key, projectId: p, month, revision }, { workspaceId: w, dedupe: true }));
  }
  return ids;
}

async function capture(w, p, revision, domain, slot, opts) {
  const { env = process.env, signal, shutdown } = opts;
  const authorized = async () => {
    if (signal?.aborted || shutdown?.aborted || !await canRender(w, p, env)) return false;
    const current = await consent(w, p);
    return current?.revision === revision && decode(current.render_domains)[slot] === domain &&
      !!await one(`SELECT c.id FROM competitor_watch c JOIN projects p ON p.id=c.project_id
        WHERE p.workspace_id=? AND p.id=? AND c.domain IN (?,?)`, [w, p, domain, 'www.' + domain]);
  };
  if (!await authorized()) return { status: 'disabled' };
  const month = monthKey();
  const ids = [w, p, month, slot, domain];
  const result = await q(`INSERT IGNORE INTO market_render_slots
    (workspace_id,project_id,capture_month,slot,domain) VALUES (?,?,?,?,?)`, ids);
  if (!result.affectedRows) {
    const pending = await one('SELECT capture_json FROM market_render_slots WHERE workspace_id=? AND project_id=? AND capture_month=? AND slot=? AND domain=?', ids);
    return decode(pending?.capture_json) || { status: 'reserved' };
  }
  const page = await captureHomepage(domain, { ...opts, env, authorized });
  await q('UPDATE market_render_slots SET capture_json=? WHERE workspace_id=? AND project_id=? AND capture_month=? AND slot=? AND domain=?', [JSON.stringify(page), ...ids]);
  return page;
}

export async function runMarketReport(w, p, month, opts = {}) {
  const schedule = await consent(w, p);
  if (!schedule || month !== closedMonth() || (opts.revision && schedule.revision !== opts.revision)) return { status: 'disabled' };
  if (await storedReport(w, p, month)) return { status: 'saved' };
  const rows = await marketRows(w, p, month);
  if (!rows.length) return { status: 'empty' };
  const previous = await storedReport(w, p, monthKey(new Date(month + '-01'), -1));
  const domains = decode(schedule.render_domains).slice(0, RENDER_CAP);
  for (const row of rows) {
    const slot = domains.indexOf(row.domain);
    if (slot < 0) continue;
    if (opts.signal?.aborted || opts.shutdown?.aborted) throw new Error('Market report interrupted.');
    row.page = await capture(w, p, schedule.revision, row.domain, slot, opts);
    row.changes = pageChanges(row.page, previous?.rows.find(r => r.domain === row.domain)?.page);
  }
  if ((await consent(w, p))?.revision !== schedule.revision || month !== closedMonth()) return { status: 'disabled' };
  const report = { month, generatedAt: new Date().toISOString(), rows };
  // Conditional, immutable insert. A concurrent pause or stale queue item cannot create a report.
  const result = await q(`INSERT INTO market_reports(workspace_id,project_id,report_month,report_json)
    SELECT s.workspace_id,s.project_id,?,? ${activeSql}
    WHERE s.workspace_id=? AND s.project_id=? AND s.enabled=1 AND s.revision=?
    ON DUPLICATE KEY UPDATE report_month=VALUES(report_month)`,
    [month, JSON.stringify(report), w, p, schedule.revision]);
  return { status: result.affectedRows ? 'saved' : 'unchanged', month, count: rows.length };
}

registerJob(jobName, async (job, ctx) => {
  const { projectId, month, revision } = job.payload;
  const result = await runMarketReport(job.workspace_id, projectId, month, { ...ctx, revision });
  return { done: true, result };
});
