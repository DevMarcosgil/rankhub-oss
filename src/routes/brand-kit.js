// Brand Kit routes (Dec 20, 2026): the permanent Brand section in BOTH shells.
// Classic: /settings/brand (under Company Settings, next to the Branding tab).
// ROS: /ros/settings/brand (a Brand tile target in workspace settings).
// Same record, same draft/approve flow as the setup wizard's brand step and
// the MCP/API brand_kit toolset -- three write doors, one record (D6).
// Every write is owner/admin session only; forms ride the app CSRF hook
// (rh_csrf cookie + _csrf field appended by public/app.js like every form).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { currentContext } from '../context.js';
import { fail } from '../crm/store.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import * as bk from '../brand-kit.js';
import { brandKitFor } from '../brand-kit.js';

const guard = async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  const auth = req.auth;
  if (!auth) return reply.redirect('/login?next=' + encodeURIComponent(req.url));
  if (auth.kind !== 'session' || auth.support || auth.impersonator || auth.internal || !['owner', 'admin'].includes(auth.user.role))
    return reply.code(403).send('Only an owner or admin can change the brand kit. Ask an owner or admin to make this change.');
  if (!config.brandKit) return reply.code(404).send('Not found');
};

async function scopeOf(req) {
  const workspaceId = req.auth.workspace.id;
  const supplied = [req.query?.project, req.body?.project].filter((v) => v !== undefined);
  if (supplied.some((v) => !/^[1-9]\d*$/.test(String(v)))) fail(400, 'Choose one business for this request.');
  const projects = await q('SELECT id, name, domain, brand_key FROM projects WHERE workspace_id=? ORDER BY id', [workspaceId]);
  const wanted = Number(supplied[0] || currentContext()?.projectId);
  const project = projects.find((p) => p.id === wanted) || projects[0] || null;
  if (!project) fail(404, 'Business not found.');
  return { workspaceId, projectId: project.id, project, projects, userId: req.auth.user.id, role: req.auth.user.role };
}

async function viewModel(req, scope, base, problem = null, extra = {}) {
  const ros = base.startsWith('/ros');
  const kits = await bk.getKits(scope);
  const resolved = await brandKitFor(scope.workspaceId, scope.projectId);
  const shown = kits.draft || kits.approved;
  const accentWarn = shown ? bk.accentWarning(shown) : null;
  const missingDark = shown && shown.logo_light_bg && !shown.logo_dark_bg;
  return {
    scope, kits, shown, resolved, accentWarn, missingDark,
    assets: await bk.listAssets(scope),
    presets: bk.TRADE_PRESETS,
    conflicts: extra.conflicts || [], extracted: extra.extracted || null,
    flash: problem ? null : (req.query?.saved ? 'Saved as a draft. Nothing is live until an owner or admin approves it.' : req.query?.approved ? 'Brand kit approved and live for this project.' : req.query?.extracted ? 'Draft made from your website. Review every field — nothing was applied.' : null),
    error: problem?.message || null,
    title: 'Brand kit', auth: req.auth, project: scope.project, projects: scope.projects, projectId: scope.projectId,
    qs: '?project=' + scope.projectId, base, ros, embed: false, brandKey: 'default',
  };
}

async function render(req, reply, base, scope, problem = null, extra = {}) {
  const vm = await viewModel(req, scope, base, problem, extra);
  if (problem) reply.code(problem.statusCode);
  if (!vm.ros) return reply.page('brand-kit/page.ejs', vm);
  const shell = buildRosNativeShellLocals(req, scope, { projectId: scope.projectId, classicHref: '/settings/brand' + vm.qs, backHref: '/ros/settings' + vm.qs, backLabel: 'Settings' });
  return reply.view('ros/page-brand-kit.ejs', { ...vm, ...shell });
}

async function handle(req, reply) {
  const base = req.url.startsWith('/ros/') ? '/ros/settings/brand' : '/settings/brand';
  let scope;
  try {
    scope = await scopeOf(req);
    if (req.method === 'GET') return await render(req, reply, base, scope);
    const body = req.body || {};
    const action = String(body.action || '');
    const s = { workspaceId: scope.workspaceId, projectId: scope.projectId, userId: scope.userId };
    if (action === 'extract') {
      const r = await bk.proposeExtraction(s, body.website_url || scope.project.domain || '');
      return render(req, reply, base, scope, null, { conflicts: r.conflicts, extracted: r.extracted });
    }
    if (action === 'save-draft') { await bk.saveDraft(s, body); return reply.redirect(base + '?project=' + scope.projectId + '&saved=1', 303); }
    if (action === 'approve') { await bk.approveKit(s, { canApprove: ['owner', 'admin'].includes(scope.role) }); return reply.redirect(base + '?project=' + scope.projectId + '&approved=1', 303); }
    if (action === 'swap-logo') { await bk.swapLogo(s, body); return reply.redirect(base + '?project=' + scope.projectId + '&saved=1', 303); }
    if (action === 'add-asset') { await bk.addAsset(s, body); return reply.redirect(base + '?project=' + scope.projectId + '&saved=1', 303); }
    if (action === 'delete-asset') { await bk.deleteAsset(s, body.asset_id); return reply.redirect(base + '?project=' + scope.projectId + '&saved=1', 303); }
    fail(400, 'Choose an action.');
  } catch (e) {
    if (!e.crm) throw e;
    if (req.method !== 'POST' || !scope) return reply.code(e.statusCode).send(e.message);
    return render(req, reply, base, scope, e);
  }
}

export default async function brandKitRoutes(app) {
  const g = { preHandler: guard };
  app.get('/settings/brand', g, handle);
  app.post('/settings/brand', g, handle);
  app.get('/ros/settings/brand', g, handle);
  app.post('/ros/settings/brand', g, handle);
}
