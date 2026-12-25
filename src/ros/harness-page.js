import { one } from '../db.js';
import { config } from '../config.js';
import { humanOwner } from '../harness/approval-identity.js';

const escapeTitle = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Only trusted, already escaped panel markup belongs in inner.
export function harnessPage(projectId, title, inner, { ros = false, home = false } = {}) {
  const project = '?project=' + Number(projectId);
  const parent = config.harness.tab && !home ? (ros ? '/ros/harness' : '/harness') : (ros ? '/ros/today' : '/overview');
  const label = parent.endsWith('/harness') ? 'Harness' : (ros ? 'Today' : 'Overview');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeTitle(title)}</title><link rel="stylesheet" href="/static/harness-pages.css"></head>
<body class="rh-harness-body"><header class="rh-harness-header"><nav aria-label="Breadcrumb">
<a href="${parent}${project}">← ${label}</a> <span aria-hidden="true">/</span> 
<strong>${escapeTitle(title)}</strong></nav></header>
<main class="rh-harness-page">${inner}</main></body></html>`;
}

export async function ownerPageScope(req, enabled) {
  if (!enabled) return null;
  const auth = req.auth || req.session?.auth;
  const workspaceId = auth?.workspace?.id;
  if (!humanOwner(auth, workspaceId)) return null;
  const query = req.query || {};
  const body = req.body || {};
  const id = query.project ?? body.project;
  if (Object.keys({ ...query, ...body }).some(key => /^project/i.test(key) && key !== 'project') ||
      !['string','number'].includes(typeof id) || !/^[1-9]\d*$/.test(String(id)) ||
      !Number.isSafeInteger(Number(id)) || (body.project != null && String(body.project) !== String(id))) return null;
  const projectId = Number(id);
  if (!await one('SELECT id FROM projects WHERE workspace_id = ? AND id = ?', [workspaceId, projectId])) return null;
  return { workspaceId, projectId, userId: auth.user.id, auth };
}
