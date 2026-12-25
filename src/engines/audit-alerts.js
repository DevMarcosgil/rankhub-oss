// "New errors since the last crawl" alert (lane S1). Runs once when a crawl finishes and a previous crawl exists.
// In-app by default: a bell notification (kind report_alert) to the workspace owners and admins. Email is an
// opt-in per project (projects.settings.audit_email === true), default OFF, and goes to those same people only.
// Nothing is sent when no new error or warning appeared.
import { q } from '../db.js';
import { notify, managers } from '../crm/notifications.js';
import { sendMail } from '../integrations/mail.js';
import { config } from '../config.js';
import { ruleById } from './rules.js';

// Tests swap the mailer; production uses SMTP and returns { sent:false } when SMTP is not configured.
export const alertDeps = { mailer: sendMail };

export function summariseNew(added) {
  const by = { error: 0, warning: 0, notice: 0 };
  const rules = new Map();
  for (const i of added) {
    by[i.severity] = (by[i.severity] || 0) + 1;
    if (i.severity === 'error' || i.severity === 'warning') rules.set(i.ruleId, (rules.get(i.ruleId) || 0) + 1);
  }
  const top = [...rules].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id, n]) => `${n} x ${ruleById(id)?.title || id}`);
  return { counts: by, top };
}

export function projectSettings(project) {
  let s = project?.settings;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
  return s && typeof s === 'object' ? s : {};
}

export async function alertNewIssues({ project, crawlId, previous, added, score, previousScore }) {
  const { counts, top } = summariseNew(added);
  await q('UPDATE crawls SET new_errors = ?, new_warnings = ? WHERE id = ? AND project_id = ?', [counts.error, counts.warning, crawlId, project.id]);
  if (!previous || (counts.error === 0 && counts.warning === 0)) return { notified: 0, emailed: 0, counts };
  const delta = previousScore != null && score != null ? ` Health ${score} (was ${previousScore}).` : '';
  const title = `Site Audit: ${counts.error} new error${counts.error === 1 ? '' : 's'}, ${counts.warning} new warning${counts.warning === 1 ? '' : 's'} on ${project.domain}`;
  const body = `${top.join('; ') || 'See the Compare tab.'}${delta}`;
  const url = `/seo/site-audit?project=${project.id}&tab=compare`;
  const scope = { workspaceId: project.workspace_id, projectId: project.id };
  const ids = await managers(project.workspace_id);
  const n = await notify(scope, ids, { kind: 'report_alert', title, body, url });
  let emailed = 0;
  if (projectSettings(project).audit_email === true && ids.length) {
    const users = await q(`SELECT email FROM users WHERE workspace_id = ? AND deactivated_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [project.workspace_id, ...ids]);
    const base = String(config.appUrl || process.env.APP_URL || '').replace(/\/$/, '');
    for (const u of users) {
      if (!u.email) continue;
      const r = await alertDeps.mailer({ to: u.email, subject: title, text: `${body}\n\nOpen the audit: ${base}${url}\n\nYou get this email because Site Audit email alerts are switched on for this project. Switch them off on the Site Audit page.` });
      if (r?.sent) emailed++;
    }
  }
  return { notified: n.notified, emailed, counts };
}
