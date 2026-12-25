// Site Audit page additions for lane S1, called from src/tools/seo-audit.js: settings (schedule, email, JS render),
// share link, issue -> CRM task, issue -> outgoing webhook (S5), per-page Core Web Vitals, and the page-content diff on Compare. Kept out of
// seo-audit.js so that file only wires them in. Every write is a POST with run=1 (a GET never changes anything) and,
// except sending an issue to a task, owner/admin only.
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { config } from '../config.js';
import { createAuditShare, revokeAuditShare, activeAuditShare } from '../engines/audit-share.js';
import { createAuditTask, openAuditTasks } from '../engines/audit-tasks.js';
import * as auditHooks from '../engines/audit-webhooks.js'; // lane S5: signed outgoing webhook for an issue (registers its delivery job)
import { projectSettings } from '../engines/audit-alerts.js';
import { ruleById } from '../engines/rules.js';
import { psiKey } from '../integrations/psi.js';

export const SCHEDULES = ['off', 'daily', 'weekly'];
export const PSI_PAGES_MAX = 10;
export const canManageAudit = (user) => !user || ['owner', 'admin'].includes(user.role);
const on = (v) => v === true || v === '1' || v === 'on' || v === 'true' || v === 'yes';

export function settingsOf(project, workspacePlan) {
  const s = projectSettings(project);
  return {
    schedule: SCHEDULES.includes(s.audit_schedule) ? s.audit_schedule : (workspacePlan === 'internal' ? 'weekly' : 'off'),
    email: s.audit_email === true,
    jsRender: s.audit_js_render === true,
  };
}

// POST actions that need no crawl. Returns a flash string, or undefined when the action is not ours.
export async function handleAuditAction({ project, workspace, user, req, input }) {
  const act = String(req.query.action || '');
  if (!project || !input.run) return undefined;
  if (act === 'audit_settings') {
    if (!canManageAudit(user)) return 'Only owners and admins can change audit settings.';
    const schedule = String(req.query.schedule || 'off');
    if (!SCHEDULES.includes(schedule)) return 'Choose off, daily or weekly.';
    const s = projectSettings(project);
    const next = { ...s, audit_schedule: schedule, audit_email: on(req.query.email), audit_js_render: on(req.query.js_render) };
    await q('UPDATE projects SET settings = ? WHERE id = ? AND workspace_id = ?', [JSON.stringify(next), project.id, workspace.id]);
    project.settings = JSON.stringify(next);
    return `Audit settings saved: re-crawl ${schedule}, email alerts ${next.audit_email ? 'on' : 'off'}, JavaScript-rendered check ${next.audit_js_render ? 'available' : 'off'}.`;
  }
  if (act === 'share_create') {
    if (!canManageAudit(user)) return 'Only owners and admins can create a share link.';
    const crawl = await one('SELECT id FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [workspace.id, project.id]);
    if (!crawl) return 'Run a crawl first; there is nothing to share yet.';
    const link = await createAuditShare(workspace.id, project.id, user?.id ?? null);
    return `Share link created. Copy it now, it is not shown again: ${config.appUrl}${link.path}`;
  }
  if (act === 'share_revoke') {
    if (!canManageAudit(user)) return 'Only owners and admins can revoke a share link.';
    const n = await revokeAuditShare(workspace.id, project.id);
    return n ? 'Share link revoked. The old address now answers "not valid".' : 'There was no active share link.';
  }
  if (act === 'audit_task') {
    if (req.apps && !req.apps.has('crm')) return 'Sending an issue to a task needs the CRM app on this plan.';
    try {
      const out = await createAuditTask({ workspaceId: workspace.id, projectId: project.id, userId: user?.id ?? null }, { ruleId: String(req.query.rule || ''), url: req.query.issue_url ? String(req.query.issue_url) : null, assigneeId: req.query.assignee ? Number(req.query.assignee) : null });
      return out.existing ? `That issue already has an open task (#${out.taskId}) in CRM > Tasks.` : `Task #${out.taskId} created in CRM > Tasks: "${ruleById(String(req.query.rule))?.title}".`;
    } catch (e) { if (e.status) return e.message; throw e; }
  }
  if (act.startsWith('webhook_')) {
    if (!canManageAudit(user)) return 'Only owners and admins can manage or use Site Audit webhooks.';
    const scope = { workspaceId: workspace.id, projectId: project.id, userId: user?.id ?? null };
    try {
      if (act === 'webhook_add') {
        const out = await auditHooks.createEndpoint(scope, { name: req.query.name, url: req.query.url });
        return `Webhook "${out.name}" added. Copy the signing secret now, it is not shown again: ${out.secret} (RankHub signs every body with it: header X-RankHub-Signature = sha256= plus the HMAC-SHA256 of the raw body).`;
      }
      if (act === 'webhook_toggle') { await auditHooks.setActive(scope, req.query.webhook_id, on(req.query.active)); return on(req.query.active) ? 'Webhook turned on.' : 'Webhook turned off. Nothing is sent to it.'; }
      if (act === 'webhook_rotate') { const out = await auditHooks.rotateSecret(scope, req.query.webhook_id); return `New signing secret (copy it now, it is not shown again): ${out.secret}`; }
      if (act === 'webhook_remove') { await auditHooks.removeEndpoint(scope, req.query.webhook_id); return 'Webhook removed.'; }
      if (act === 'webhook_test') { await auditHooks.sendTest(scope, req.query.webhook_id); return 'Test delivery queued. It is sent within a minute; the result shows under Recent deliveries.'; }
      if (act === 'webhook_send') {
        const out = await auditHooks.sendIssue(scope, { ruleId: String(req.query.rule || ''), url: req.query.issue_url ? String(req.query.issue_url) : null });
        return `Sent "${out.rule.title}" to ${out.sent} webhook${out.sent === 1 ? '' : 's'}. Delivery is queued; the result shows under Recent deliveries.`;
      }
    } catch (e) { if (e.status) return e.message; throw e; }
    return undefined;
  }
  return undefined;
}

export async function auditPanel({ project, workspace, user, req }) {
  const set = settingsOf(project, workspace.plan);
  const share = await activeAuditShare(workspace.id, project.id);
  const lastScheduled = await one('SELECT id, started_at FROM crawls WHERE workspace_id = ? AND project_id = ? AND trigger_kind = "scheduled" ORDER BY id DESC LIMIT 1', [workspace.id, project.id]);
  return {
    ...set,
    canManage: canManageAudit(user),
    hasCrm: !req.apps || req.apps.has('crm'),
    share: share ? { hint: share.token_hint, createdAt: share.created_at, views: Number(share.views) } : null,
    pdfHref: `/x/audit/pdf?project=${project.id}`,
    lastScheduledAt: lastScheduled?.started_at || null,
    webhooks: canManageAudit(user) ? { list: await auditHooks.listEndpoints({ workspaceId: workspace.id, projectId: project.id }), deliveries: await auditHooks.recentDeliveries({ workspaceId: workspace.id, projectId: project.id }, 10), max: auditHooks.MAX_ENDPOINTS } : null,
    toolPath: `/seo/site-audit`,
  };
}

// How many active webhooks the project has (the Issues tab shows "Send to webhook" only when it is above 0).
export async function activeWebhookCount(workspaceId, projectId) {
  try { return (await auditHooks.listEndpoints({ workspaceId, projectId })).filter((e) => e.active).length; } catch { return 0; }
}

export async function taskBadges(workspaceId, projectId) {
  try { return await openAuditTasks(workspaceId, projectId); } catch { return new Map(); }
}

// ---- per-page Core Web Vitals (spec row #5) ----
export function psiSample(pages, n) {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error && !p.noindex);
  return ok.sort((a, b) => a.depth - b.depth || b.wordCount - a.wordCount || a.url.localeCompare(b.url)).slice(0, Math.max(1, Math.min(PSI_PAGES_MAX, n))).map((p) => p.url);
}

export async function psiPagesBlock({ crawl, pages, req, input, project, workspace, base }) {
  const n = Math.max(1, Math.min(PSI_PAGES_MAX, Number(req.query.sample) || 5));
  const sample = psiSample(pages, n);
  let flash;
  const active = await one('SELECT id FROM jobs WHERE type = "site_audit_psi" AND state IN ("queued", "running") AND workspace_id <=> ? AND JSON_EXTRACT(payload, "$.crawlId") = ? LIMIT 1', [workspace.id, crawl.id]);
  if (input.run && req.query.action === 'psi_pages' && psiKey()) {
    if (!sample.length) flash = 'No indexable pages in this crawl to measure.';
    else if (active) flash = 'A Core Web Vitals run is already in progress for this crawl.';
    else {
      await q('DELETE FROM audit_psi_pages WHERE crawl_id = ?', [crawl.id]);
      await enqueue('site_audit_psi', { key: `psi:${crawl.id}`, crawlId: crawl.id, projectId: project.id, urls: sample }, { workspaceId: workspace.id, dedupe: true });
      flash = `Queued PageSpeed Insights for ${sample.length} page(s), ${sample.length * 2} calls. Refresh in a minute or two; results appear below.`;
    }
  }
  const stored = await q('SELECT url, strategy, result, error, fetched_at FROM audit_psi_pages WHERE crawl_id = ? ORDER BY id', [crawl.id]);
  const byUrl = new Map();
  for (const r of stored) {
    const row = byUrl.get(r.url) || { url: r.url };
    let res = r.result; if (typeof res === 'string') { try { res = JSON.parse(res); } catch { res = null; } }
    const fmt = (m, unit = '') => (m && m.value != null ? `${m.value}${unit}${m.category ? ` (${m.category})` : ''}` : 'no field data');
    row[`${r.strategy}Lab`] = res ? (res.lab?.score ?? '—') : 'error';
    row[`${r.strategy}Lcp`] = res ? fmt(res.lcp, ' ms') : (r.error || 'error');
    row[`${r.strategy}Inp`] = res ? fmt(res.inp, ' ms') : '—';
    row[`${r.strategy}Cls`] = res ? fmt(res.cls) : '—';
    byUrl.set(r.url, row);
  }
  const rows = [...byUrl.values()];
  const fetchedAt = stored.length ? stored[stored.length - 1].fetched_at : null;
  return {
    flash,
    active: !!active,
    tables: [{
      title: `Core Web Vitals by page (${rows.length} of ${sample.length} measured${active ? ', run in progress' : ''})`,
      columns: [{ key: 'url', label: 'Page' }, { key: 'mobileLab', label: 'Mobile lab score', align: 'right' }, { key: 'mobileLcp', label: 'Mobile LCP (field)' }, { key: 'mobileInp', label: 'Mobile INP (field)' }, { key: 'mobileCls', label: 'Mobile CLS (field)' }, { key: 'desktopLab', label: 'Desktop lab score', align: 'right' }, { key: 'desktopLcp', label: 'Desktop LCP (field)' }],
      rows,
      note: rows.length ? `Fetched ${fetchedAt ? new Date(fetchedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''} from the Google PageSpeed Insights API. "No field data" means too little Chrome traffic for that URL.` : `Not measured yet. The sample is the home page and the most content-rich shallow pages (up to ${PSI_PAGES_MAX}). Quote: ${sample.length} page(s) x 2 devices = ${sample.length * 2} PageSpeed Insights calls, $0 from RankHub; the key's request quota is Google's.`,
    }],
    actions: sample.length ? [{ label: `Run per-page Core Web Vitals (${sample.length * 2} calls, free)`, href: `${base}&tab=vitals&action=psi_pages&sample=${sample.length}&run=1`, method: 'post' }] : [],
  };
}
