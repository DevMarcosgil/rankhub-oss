// Field > Sub bids (migration 246, src/field/sub-bids.js): scope packages on a job, the sub directory, invites by trade and radius,
// the bid leveling matrix and the one-click award. GET /field/sub-bids?job=<id> lists a job's packages, ?pkg=<id> opens one,
// ?tab=directory is the sub directory. POST actions need jobs.edit; award also needs money.view. Reading prices needs money.view.
// Invites are mailed only when the workspace's outbound_email switch is ON (src/crm/doc-email.js); the one-time links are shown here either way.
import { registerTool } from './registry.js';
import { q } from '../db.js';
import * as team from '../field/team.js';
import * as sb from '../field/sub-bids.js';
import { listJobs } from '../field/store.js';
import { jobPhotos } from '../field/share-pages.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Sub bids belong to a project (one per brand or business).' };
const edit = (fn, what) => team.guard('jobs.edit', fn, what);
const DONE = {
  'create-package': 'Package created. Pick subs to invite below.', 'update-package': 'Package saved.', 'set-status': 'Status saved.', 'revoke-invite': 'Link turned off.',
  'save-sub': 'Subcontractor saved.', 'archive-sub': 'Subcontractor removed from the directory.', award: 'Awarded. A draft work order was made for the sub (no price on it).',
  invite: 'Invites made. Links are shown once, below.', 'regen-link': 'New link made. The old one no longer works.',
};
const ACTIONS = {
  'create-package': edit((b, s) => sb.createPackage(s, b), 'Making a scope package'),
  'update-package': edit((b, s) => sb.updatePackage(s, b), 'Changing a scope package'),
  'set-status': edit((b, s) => sb.setPackageStatus(s, b), 'Opening or closing a package'),
  invite: edit((b, s) => sb.inviteSubs(s, { package_id: b.package_id, sub_ids: b.sub_ids }), 'Inviting subcontractors'),
  'regen-link': edit((b, s) => sb.regenerateLink(s, { invite_id: b.invite_id, send: b.send }), 'Making a new bid link'),
  'revoke-invite': edit((b, s) => sb.revokeInvite(s, b), 'Turning off a bid link'),
  'save-sub': edit((b, s) => sb.saveSub(s, b), 'Saving a subcontractor'),
  'archive-sub': edit((b, s) => sb.archiveSub(s, { id: b.id }), 'Removing a subcontractor'),
  award: async (b, s) => {
    await team.requirePerm(s, 'jobs.edit', 'Awarding a sub bid');
    await team.requirePerm(s, 'money.view', 'Awarding a sub bid (it compares prices)');
    return sb.awardBid(s, { package_id: b.package_id, bid_id: b.bid_id, override_compliance: b.override_compliance });
  },
};
const ONE_TIME = new Set(['invite', 'regen-link']); // the result carries links shown once: no redirect

registerTool('field/sub-bids', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const req = ctx.req; const qy = req.query; const pid = ctx.project.id;
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Sub bids');
  const [canEdit, moneyView] = await Promise.all([team.can(s, 'jobs.edit'), team.can(s, 'money.view')]);
  let done = {};
  if (req.method === 'POST') {
    const action = String(qy.action || '');
    if (!ACTIONS[action]) done = { error: 'Unknown action', statusCode: 400 };
    else {
      try { done = { action, result: await ACTIONS[action](qy, s) }; } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
  }
  const mask = (t) => (moneyView ? t : team.maskMoneyText(t));
  const pkgId = Number(qy.pkg || (ONE_TIME.has(done.action) ? qy.package_id : 0) || (done.action === 'create-package' && !done.statusCode ? done.result?.id : 0) || 0) || null;
  const jobId = Number(qy.job || 0) || null;
  const tab = qy.tab === 'directory' ? 'directory' : pkgId ? 'package' : jobId ? 'job' : 'home';
  let extra = { tab, can_edit: canEdit, money_view: moneyView, statuses: sb.PACKAGE_STATUSES, invite_labels: sb.INVITE_LABELS };
  const kpis = [];
  try {
    if (tab === 'package') {
      const pkg = await sb.readPackage(s, pkgId, { money: moneyView });
      for (const k of ['title', 'description', 'how_to', 'terms']) pkg[k] = mask(pkg[k]);
      pkg.items.forEach((i) => { i.label = mask(i.label); });
      const suggest = canEdit && ['draft', 'open'].includes(pkg.status) ? await sb.suggestSubs(s, pkgId, { radius_mi: qy.radius }) : null;
      const job = (await listJobs(s, {}).catch(() => [])).find((j) => Number(j.id) === pkg.job_id);
      extra = { ...extra, pkg, suggest, radius: qy.radius || '', job_code: job ? job.job_code : '', links: ONE_TIME.has(done.action) && !done.statusCode ? done.result : null };
      kpis.push({ label: 'Invited', value: pkg.invites.filter((i) => !i.revoked).length }, { label: 'Will bid or bid in', value: pkg.invites.filter((i) => ['will_bid', 'bid_in'].includes(i.status)).length },
        { label: 'Declined', value: pkg.invites.filter((i) => i.status === 'declined').length }, { label: 'Bids in', value: pkg.invites.filter((i) => i.bid_id).length });
    } else if (tab === 'directory') {
      const subs = await sb.listSubs(s, { trade: qy.trade || '' });
      const vendors = canEdit ? await q('SELECT id, name FROM books_vendors WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name LIMIT 500', [s.workspaceId, s.projectId]) : [];
      extra = { ...extra, subs, vendors, trade: qy.trade || '', edit_id: Number(qy.edit || 0) || null };
      kpis.push({ label: 'Subs in the directory', value: subs.length }, { label: 'Insurance and W-9 OK', value: subs.filter((x) => x.compliance.ok).length }, { label: 'Not cleared', value: subs.filter((x) => !x.compliance.ok).length });
    } else if (tab === 'job') {
      const packages = await sb.listPackages(s, { job_id: jobId });
      const jobs = (await listJobs(s, {}).catch(() => [])).slice(0, 300);
      const job = jobs.find((j) => Number(j.id) === jobId);
      const photos = canEdit ? (await jobPhotos(s, jobId, { limit: 60 }).catch(() => [])).map((p) => ({ id: Number(p.id), caption: p.caption || '', stage: p.stage })) : [];
      const docs = canEdit && (await team.can(s, 'documents.view')) ? await q('SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 60', [s.workspaceId, s.projectId, jobId]) : [];
      packages.forEach((p) => { p.title = mask(p.title); });
      extra = { ...extra, job_id: jobId, job_code: job ? job.job_code : '', address: job ? job.address || '' : '', packages, photos, documents: docs.map((d) => ({ id: Number(d.id), name: d.name })) };
      kpis.push({ label: 'Packages', value: packages.length }, { label: 'Open', value: packages.filter((p) => p.status === 'open').length }, { label: 'Awarded', value: packages.filter((p) => p.status === 'awarded').length });
    } else {
      extra = { ...extra, jobs: (await listJobs(s, {}).catch(() => [])).slice(0, 300).map((j) => ({ id: j.id, job_code: j.job_code, address: j.address || '' })) };
    }
  } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, error: e.message, statusCode: e.statusCode }; }
  const vm = {
    state: 'ok', view: 'field-sub-bids', kpis,
    source: { name: 'RankHub sub bids (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { ...extra, note: 'Invites go out by email only when Outbound email is ON in Email settings; otherwise copy the link and send it yourself. A link is shown once. Prices are visible only with money.view and never reach the work order or the crew pages.' },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.';
    if (!ONE_TIME.has(done.action)) {
      const back = { project: String(pid), saved: done.action };
      if (done.action === 'create-package') back.pkg = String(done.result.id);
      else if (['update-package', 'set-status', 'revoke-invite', 'award'].includes(done.action) && (qy.package_id || qy.id)) back.pkg = String(qy.package_id || qy.id);
      else if (qy.tab === 'directory' || ['save-sub', 'archive-sub'].includes(done.action)) back.tab = 'directory';
      else if (qy.job) back.job = String(qy.job);
      vm.redirect = `/field/sub-bids?${new URLSearchParams(back)}`;
    }
  }
  return vm;
}, { cost: 'local' });
