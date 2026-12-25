// GHL-327 (GHL parity W9.4, Batch T): ad campaign templates. An owner saves any campaign (or any spec) as a named
// template — spec only, never external ids or status — and starts a new draft from it. Behind CRM_ADS_TEMPLATES.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';
import { validate, saveDraft, read as readCampaign } from './manager.js';

export const templatesOn = () => config.crm?.adsTemplates === true;
const need = () => { if (!templatesOn()) fail(404, 'Not available on this server.', 'not_found'); };
const cleanSpec = (spec) => { const s = JSON.parse(JSON.stringify(spec || {})); delete s.external_ids; delete s.externalIds; return s; };

export async function saveTemplate(scope, { name, platform = 'meta', spec = null, campaign_id = null } = {}) {
  need();
  const label = String(name || '').trim().slice(0, 120);
  if (!label) fail(400, 'Name the template.');
  let plat = platform === 'google' ? 'google' : 'meta';
  let useSpec = spec;
  if (campaign_id) { const c = await readCampaign(scope, campaign_id); plat = c.platform; useSpec = c.spec; }
  if (!useSpec) fail(400, 'Give a campaign or a spec to save.');
  const v = validate(plat, useSpec);
  const text = JSON.stringify(cleanSpec(v.spec));
  if (text.length > 400000) fail(400, 'This template is too large');
  const prior = await one('SELECT id FROM ad_campaign_templates WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, label]);
  if (prior) { await q('UPDATE ad_campaign_templates SET platform=?, spec=? WHERE id=? AND workspace_id=? AND project_id=?', [plat, text, prior.id, scope.workspaceId, scope.projectId]); return { id: Number(prior.id), name: label, updated: true }; }
  const n = Number((await one('SELECT COUNT(*) AS n FROM ad_campaign_templates WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n >= 100) fail(400, 'Use up to 100 templates per project');
  const r = await q('INSERT INTO ad_campaign_templates (workspace_id, project_id, name, platform, spec, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, label, plat, text, scope.userId ?? null]);
  return { id: r.insertId, name: label };
}

export async function listTemplates(scope) {
  need();
  return q('SELECT id, name, platform, created_at FROM ad_campaign_templates WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT 100', [scope.workspaceId, scope.projectId]);
}

export async function readTemplate(scope, id) {
  need();
  const r = await one('SELECT * FROM ad_campaign_templates WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Template not found');
  return { ...r, spec: JSON.parse(r.spec) };
}

/** Start a new draft from a template. The draft carries the template's spec with a fresh name; nothing is submitted. */
export async function draftFromTemplate(scope, id, { name = '' } = {}) {
  const t = await readTemplate(scope, id);
  const spec = { ...t.spec, name: String(name || '').trim() || t.spec.name || t.name };
  const saved = await saveDraft(scope, t.platform, spec);
  return { id: saved.id, template: t.name, errors: saved.errors };
}

export async function removeTemplate(scope, id) {
  need();
  const r = await q('DELETE FROM ad_campaign_templates WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Template not found');
  return { id: Number(id) };
}
