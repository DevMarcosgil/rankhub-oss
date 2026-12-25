// Lane S2: in-app alerts for AI Overview citation and local-pack changes between two stored rank runs (spec row #1).
// Same contract as rank-alerts.js: stored data only, no API call, and NOTHING is emailed from here. They follow the
// project's existing rank alert rule (rank_alert_rules.enabled, default on); the rows are listed on /pr/alerts and on the
// Position Tracking "AI Overview & local pack" tab.
import { q } from '../db.js';
import { featureChanges } from './serp-ownership.js';
import { ruleFor } from './rank-alerts.js';
import { locLabel } from './ranktrack.js';
import { locationName } from '../data/locations.js';

const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));

// Writes the feature alert rows of one finished run (idempotent per keyword, run date and kind). Returns { written, rows }.
export async function writeFeatureAlerts(project, runDate) {
  const rule = await ruleFor(project.id);
  if (!rule.enabled) return { written: 0, rows: [], skipped: 'alerts off for this project' };
  const current = await q('SELECT keyword_id, keyword, aio_cited, pack_position, location_code, loc_name, device FROM rank_runs WHERE project_id = ? AND run_date = ? AND (aio_cited IS NOT NULL OR pack_position IS NOT NULL)', [project.id, runDate]);
  if (!current.length) return { written: 0, rows: [] };
  const previous = await q(
    `SELECT r.keyword_id, r.keyword, r.aio_cited, r.pack_position, r.run_date FROM rank_runs r
       JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id = ? AND run_date < ? GROUP BY keyword_id) m ON m.keyword_id = r.keyword_id AND m.d = r.run_date
      WHERE r.project_id = ?`,
    [project.id, runDate, project.id],
  );
  const baseOf = new Map(previous.map((p) => [Number(p.keyword_id), day(p.run_date)]));
  const rows = featureChanges(current, previous);
  const byId = new Map(current.map((c) => [Number(c.keyword_id), c]));
  // A re-run of the same day replaces that day's rows, so a change that disappeared on the re-run leaves no stale alert.
  await q('DELETE FROM rank_feature_alerts WHERE workspace_id = ? AND project_id = ? AND run_date = ?', [project.workspace_id, project.id, runDate]);
  for (const a of rows) {
    const c = byId.get(a.keyword_id) || {};
    const where = c.loc_name ? locLabel(c.loc_name) : locationName(c.location_code);
    await q(
      `INSERT INTO rank_feature_alerts (workspace_id, project_id, keyword_id, keyword, location, device, kind, from_val, to_val, run_date, base_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE location = VALUES(location), from_val = VALUES(from_val), to_val = VALUES(to_val), base_date = VALUES(base_date)`,
      [project.workspace_id, project.id, a.keyword_id, String(a.keyword).slice(0, 255), where ? String(where).slice(0, 160) : null, c.device || 'desktop', a.kind, a.from, a.to, runDate, baseOf.get(a.keyword_id) || day(runDate)],
    );
  }
  return { written: rows.length, rows };
}

export async function listFeatureAlerts(workspaceId, projectId, { days = 30, limit = 200 } = {}) {
  const d = Math.max(1, Math.min(365, Number(days) || 30));
  return q(`SELECT id, keyword_id, keyword, location, device, kind, from_val, to_val, run_date, base_date, created_at FROM rank_feature_alerts WHERE workspace_id = ? AND project_id = ? AND run_date >= DATE_SUB(CURDATE(), INTERVAL ${d} DAY) ORDER BY run_date DESC, FIELD(kind, 'aio_lost', 'pack_lost', 'aio_gained', 'pack_gained', 'pack_moved'), id DESC LIMIT ${Math.max(1, Math.min(1000, Number(limit) || 200))}`, [workspaceId, projectId]).catch(() => []);
}
