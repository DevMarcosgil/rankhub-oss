// A form submitted inside a site page counts as that page's lead (lane 11). The form iframe is loaded with ?rhs=<site>.<page>.<variant>;
// the browser sends that address back as the Referer of the form POST, and src/routes/crm.js hands the request here after the
// submission was saved. The ids are checked against the form's own project, so a made-up value records nothing.
import { one } from '../db.js';
import { recordEvent, visitorHash, deviceOf, isBot } from './analytics.js';

export async function recordFormLead(form, req) {
  if (!form || isBot(req.headers['user-agent'])) return false;
  let m;
  try { m = /^(\d{1,15})\.(\d{1,15})\.([A-D])$/.exec(new URL(String(req.headers.referer || '')).searchParams.get('rhs') || ''); } catch { m = null; }
  if (!m) return false;
  const site = await one('SELECT id, workspace_id, project_id FROM site_sites WHERE id=? AND workspace_id=? AND project_id=? AND status=\'published\'', [Number(m[1]), form.workspace_id, form.project_id]);
  if (!site) return false;
  const page = await one('SELECT id FROM site_pages WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [Number(m[2]), site.id, site.workspace_id, site.project_id]);
  if (!page) return false;
  return recordEvent(site, { pageId: page.id, variant: m[3], kind: 'lead', visitor: visitorHash(req.ip, req.headers['user-agent'] || ''), device: deviceOf(req.headers['user-agent']) });
}
