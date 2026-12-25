// r13-seo (API backlog #10): position-tracking notifications as in-app rows. A finished rank check compares each
// keyword with its latest earlier stored run and writes one rank_alerts row per move past the project's thresholds
// (rank_alert_rules; default on, 3 places either way). /pr/alerts lists them under "Rankings". Stored data only: no
// API call and nothing is emailed from here (the separate SMTP digest in jobs/rank_check.js is unchanged).
import { q, one } from '../db.js';
import { rankAlertRows } from './pt-summary.js';
import { locLabel } from './ranktrack.js';
import { locationName } from '../data/locations.js';

export const DEFAULT_RULE = { enabled: 1, drop_threshold: 3, gain_threshold: 3 };
export const THRESHOLD_MAX = 50;

export async function ruleFor(projectId) {
  const r = await one('SELECT enabled, drop_threshold, gain_threshold, updated_at FROM rank_alert_rules WHERE project_id = ?', [projectId]).catch(() => null);
  return r ? { enabled: Number(r.enabled), drop_threshold: Number(r.drop_threshold), gain_threshold: Number(r.gain_threshold), updated_at: r.updated_at, saved: true } : { ...DEFAULT_RULE, saved: false };
}

export function cleanRule(body = {}) {
  const n = (v, d) => { const x = Math.round(Number(v)); return Number.isFinite(x) && x >= 1 ? Math.min(THRESHOLD_MAX, x) : d; };
  // The form sends a hidden "0" before the checkbox, so a ticked box arrives as ['0', '1']: the last value wins.
  const on = Array.isArray(body.enabled) ? body.enabled[body.enabled.length - 1] : body.enabled;
  return { enabled: on === undefined ? 1 : ['1', 1, true, 'on', 'true'].includes(on) ? 1 : 0, drop_threshold: n(body.drop_threshold, DEFAULT_RULE.drop_threshold), gain_threshold: n(body.gain_threshold, DEFAULT_RULE.gain_threshold) };
}

export async function saveRule(project, rule, userId = null) {
  await q('INSERT INTO rank_alert_rules (project_id, workspace_id, enabled, drop_threshold, gain_threshold, updated_by) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), drop_threshold = VALUES(drop_threshold), gain_threshold = VALUES(gain_threshold), updated_by = VALUES(updated_by)', [project.id, project.workspace_id, rule.enabled, rule.drop_threshold, rule.gain_threshold, userId]);
}

const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));

// Writes the alert rows of one finished run (idempotent per keyword and run date). Returns { written, rows }.
export async function writeRankAlerts(project, runDate) {
  const rule = await ruleFor(project.id);
  if (!rule.enabled) return { written: 0, rows: [], skipped: 'alerts off for this project' };
  const current = await q('SELECT keyword_id, keyword, position, location_code, loc_name, device FROM rank_runs WHERE project_id = ? AND run_date = ?', [project.id, runDate]);
  if (!current.length) return { written: 0, rows: [] };
  // Per keyword, its latest stored run before this one.
  const previous = await q(
    `SELECT r.keyword_id, r.keyword, r.position, r.run_date FROM rank_runs r
       JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id = ? AND run_date < ? GROUP BY keyword_id) m ON m.keyword_id = r.keyword_id AND m.d = r.run_date
      WHERE r.project_id = ?`,
    [project.id, runDate, project.id],
  );
  const rows = rankAlertRows(current, previous, rule);
  const byId = new Map(current.map((c) => [Number(c.keyword_id), c]));
  for (const a of rows) {
    const c = byId.get(a.keyword_id) || {};
    const where = c.loc_name ? locLabel(c.loc_name) : locationName(c.location_code);
    await q(
      `INSERT INTO rank_alerts (workspace_id, project_id, keyword_id, keyword, location, device, kind, from_pos, to_pos, delta, run_date, base_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE kind = VALUES(kind), from_pos = VALUES(from_pos), to_pos = VALUES(to_pos), delta = VALUES(delta), base_date = VALUES(base_date)`,
      [project.workspace_id, project.id, a.keyword_id, String(a.keyword).slice(0, 255), where ? String(where).slice(0, 160) : null, c.device || 'desktop', a.kind, a.from, a.to, a.delta, runDate, a.base_date || day(runDate)],
    );
  }
  // A re-run of the same day that no longer crosses a threshold drops its stale row.
  const keep = rows.map((a) => a.keyword_id);
  await q(`DELETE FROM rank_alerts WHERE project_id = ? AND run_date = ?${keep.length ? ` AND keyword_id NOT IN (${keep.map(() => '?').join(',')})` : ''}`, [project.id, runDate, ...keep]);
  return { written: rows.length, rows };
}

export async function listRankAlerts(workspaceId, projectId, { days = 30, limit = 200 } = {}) {
  const d = Math.max(1, Math.min(365, Number(days) || 30));
  return q(`SELECT id, keyword_id, keyword, location, device, kind, from_pos, to_pos, delta, run_date, base_date, created_at FROM rank_alerts WHERE workspace_id = ? AND project_id = ? AND run_date >= DATE_SUB(CURDATE(), INTERVAL ${d} DAY) ORDER BY run_date DESC, FIELD(kind, 'drop', 'lost', 'gain', 'new'), ABS(COALESCE(delta, 0)) DESC, id DESC LIMIT ${Math.max(1, Math.min(1000, Number(limit) || 200))}`, [workspaceId, projectId]).catch(() => []);
}
