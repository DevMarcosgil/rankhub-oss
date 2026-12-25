// The two presentation routes share project selection, writes and the checklist.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { currentContext } from '../context.js';
import { createInvitation } from '../accounts.js';
import { seatState } from '../agency/seats.js';
import { directOwner } from '../launch/feature-panel.js';
import { webUrl } from './saas.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { kits, getSetup } from '../saas/contractor-setup.js';
import { canSetUp } from '../saas/contractor-google.js';
import { fail } from '../crm/store.js';
import { tabEnabled } from '../harness/tab.js';
import {
  WIZARD_STEPS, STEP_KEYS, SEAT_ROLES, validateStepInput, wizardProgress,
  ensureWizard, saveStep, dismissWizard, resumeBanner, seatSummary, recordWizardEvent,
} from '../saas/onboarding-wizard.js';
import { createJobTx } from '../field/store.js';
import { starterReportEnabled, starterBrainEmpty } from '../harness/starter-brain-report.js';
import * as brandKit from '../brand-kit.js';
import { setWorkspaceApps } from '../entitlements.js';
import { PLAN_ENTITLEMENTS } from '../saas/onboarding-engine.js';

const ownerAdmin = async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  const auth = req.auth;
  if (!auth) return reply.redirect('/login?next=' + encodeURIComponent(req.url));
  if (auth.kind !== 'session' || auth.support || auth.impersonator || auth.internal || !['owner', 'admin'].includes(auth.user.role))
    return reply.code(403).send('Sign in directly as a workspace owner or admin to run setup.');
};

async function scopeOf(req) {
  const workspaceId = req.auth.workspace.id;
  const supplied = [req.query?.project, req.body?.project].filter(v => v !== undefined);
  if (supplied.some(v => !['number', 'string'].includes(typeof v) || !/^[1-9]\d*$/.test(String(v)) ||
      !Number.isSafeInteger(Number(v)) || Number(v) !== Number(supplied[0]))) fail(400, 'Choose one business for this request.');
  const projects = await q('SELECT id, name, domain, brand_key FROM projects WHERE workspace_id=? ORDER BY id', [workspaceId]);
  const wanted = Number(supplied[0] || currentContext()?.projectId);
  const selected = projects.find(p => p.id === wanted);
  if (supplied.length && !selected) fail(404, 'Business not found.');
  if (!supplied.length && req.method === 'POST' && projects.length) fail(409, 'A business already exists. Reopen setup and select it.');
  const project = selected || projects[0] || null;
  return { workspaceId, projectId: project?.id || null, project, projects, userId: req.auth.user.id };
}

async function viewModel(req, scope, base, stepKey, problem) {
  const ros = base === '/ros/setup';
  const { projectId, project, projects, workspaceId } = scope;
  const qs = projectId ? '?project=' + projectId : '';
  const wiz = projectId ? await ensureWizard(scope, scope.userId) : null;
  const steps = wiz?.steps || null;
  const progress = steps ? wizardProgress(steps) : null;
  const members = !wiz ? [] : await q(
    `SELECT u.email, u.name, m.role FROM workspace_members m JOIN users u ON u.id=m.user_id
     WHERE m.workspace_id=? ORDER BY (m.role='owner') DESC, u.email LIMIT 50`, [workspaceId]);
  const pendingInvites = !wiz ? [] : await q(
    `SELECT email, role FROM workspace_invitations WHERE workspace_id=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() ORDER BY id LIMIT 50`,
    [workspaceId]);
  let seats = null;
  if (wiz) {
    const st = await seatState(workspaceId);
    const usage = st.limit != null ? st : {
      members: (await one('SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id=?', [workspaceId])).n,
      pending: (await one(`SELECT COUNT(*) AS n FROM workspace_invitations WHERE workspace_id=?
        AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`, [workspaceId])).n,
    };
    seats = seatSummary({ planTier:wiz.plan_tier, planLimit:st.limit, used:Number(usage.used ?? usage.members), pending:Number(usage.pending) });
  }
  let brandState = null;
  if (stepKey === 'brand' && projectId && config.brandKit) {
    try { brandState = { kits: await brandKit.getKits(scope), resolved: await brandKit.brandKitFor(workspaceId, projectId) }; } catch { brandState = null; }
  }
  // Starter Brain Report (STARTER_BRAIN_REPORT, Dec 22, 2026): the Day-1
  // wizard's final step carries the button in BOTH shells (this view model
  // feeds the shared wizard-step template). Owner-only (matching the PDF
  // routes), so non-owner admins never see a dead-end link. Empty brain ->
  // the template renders the button disabled with the reason on it.
  const owner = directOwner(req.auth);
  let starterReport = null;
  if (stepKey === 'first_job' && projectId && owner && starterReportEnabled() && config.harness?.brain) {
    try {
      const { brainStatus } = await import('../harness/brain/search.js');
      const status = await brainStatus(workspaceId, { projectId });
      starterReport = {
        empty: starterBrainEmpty(status),
        href: (ros ? '/ros/settings/brain/starter-report.pdf' : '/harness/brain/starter-report.pdf') + qs,
      };
    } catch { starterReport = null; }
  }
  const contractorAvailable = await canSetUp(req.auth);
  const contractor = projectId && contractorAvailable ? await getSetup(scope) : null;
  const canField = !!req.apps?.has('field');
  const hasJob = !!(projectId && stepKey === 'first_job' &&
    await one('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL LIMIT 1', [workspaceId,projectId]));
  const saved = steps?.[stepKey]?.data || {};
  const input = problem?.statusCode === 400 ? req.body : null;
  const restore = (key, initial = '') => typeof input?.[key] === 'string' ? input[key] : saved[key] ?? initial;
  const checked = method => input ? input['pay_' + method] === '1' : saved.pay_methods?.includes(method);
  const shellBase = ros && canField && projectId && config.rosFullSuite?.enabled ? '/ros/today' : '/overview';
  const harness = owner && tabEnabled() ? (ros && config.rosFullSuite?.enabled ? '/ros/harness' : '/harness') + qs + '#models' : null;
  return {
    scope, wiz, steps, progress, seats, members, pendingInvites, contractor, contractorAvailable, canField, hasJob, starterReport,
    brandState, brandPresets: brandKit.TRADE_PRESETS, brandKitOn: !!config.brandKit, verifyFirst:config.isProd() && !req.auth.user.email_verified_at, harness, canCrm:req.apps?.has('crm'), canSeo:req.apps?.has('seo'), ros, base, qs, restore, checked,
    step: WIZARD_STEPS.find(s => s.key === stepKey), stepKey, kits, seatRoles: SEAT_ROLES.filter(r => owner || r.value !== 'admin'),
    tiers: Object.values(PLAN_ENTITLEMENTS), allSteps: WIZARD_STEPS, resume: wiz ? resumeBanner(wiz) : null,
    flash: problem ? null : req.query?.saved ? 'Saved.' : req.query?.skipped ? 'Continued without changes.' : null,
    error: problem?.message || null, title:'Set up RankHub', auth:req.auth, project, projects, projectId,
    embed:false, brandKey:'default', exitHref:shellBase + qs,
  };
}

async function render(req, reply, base, scope, step, problem = null) {
  const vm = await viewModel(req, scope, base, step, problem);
  if (problem) reply.code(problem.statusCode);
  if (!vm.ros) return reply.page(step ? 'setup/wizard-step.ejs' : 'setup/wizard.ejs', vm);
  const shell = buildRosNativeShellLocals(req, scope, {
    projectId:scope.projectId, classicHref:'/setup' + (step ? '/' + step : '') + vm.qs,
    backHref:step ? base + vm.qs : vm.exitHref, backLabel:step ? 'Setup' : 'Home',
  });
  shell.nativeNav.switchPath = base + (step ? '/' + step : '');
  return reply.view('ros/page-setup-wizard.ejs', { ...vm, ...shell });
}

function normalizeWebsite(raw) {
  if (!raw) return '';
  try {
    const domain = webUrl(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).hostname.toLowerCase().replace(/^www\./, '');
    if (domain.length <= 191) return domain;
  } catch { /* Display a correctable field error below. */ }
  fail(400, 'Enter a public website or leave it blank.');
}

// Send only after the explicit opt-in and draft commit. An invitation is
// never retried by the database transaction or when a stale form is posted.
async function sendBatch(scope, user, invites) {
  const results = [];
  for (const { email, role } of invites) {
    let note;
    if (email === user.email.toLowerCase()) note = 'You already have a login.';
    else if (await one(`SELECT id FROM workspace_invitations WHERE workspace_id=? AND email=?
      AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`, [scope.workspaceId, email])) note = 'Invitation already pending. Review in Team.';
    else {
      const result = await createInvitation({ workspaceId:scope.workspaceId, invitedBy:scope.userId, email, role })
        .catch(() => ({ ok:false, error:'Check Team for delivery status before retrying.' }));
      if (result.ok) { results.push({ email, ok:true, note:'Invitation sent' }); continue; }
      note = result.error;
    }
    results.push({ email, ok:false, note });
  }
  return results;
}

async function handleSave(req, reply, base, scope, key) {
  const body = req.body || {};
  const action = key === 'dismiss' ? 'finish' : body.action;
  if (action === 'finish') {
    if (scope.projectId) { await dismissWizard(scope); await recordWizardEvent(scope, { step: key === 'dismiss' ? null : key, event: 'dismiss', shell: base === '/ros/setup' ? 'ros' : 'classic' }); }
    const home = base === '/ros/setup' && scope.projectId && req.apps?.has('field') && config.rosFullSuite?.enabled ? '/ros/today' : '/overview';
    return reply.redirect(home + (scope.projectId ? '?project=' + scope.projectId : ''), 303);
  }
  if (key === 'brand' && body.brand_action === 'import') {
    if (!config.brandKit) fail(404, 'The Brand Kit is not turned on for this server.');
    if (!scope.projectId) fail(400, 'Add a business first.');
    await brandKit.proposeExtraction(scope, body.website_url || scope.project?.domain || '');
    return reply.redirect(base + '/brand?project=' + scope.projectId + '&saved=1', 303);
  }
  if (!['save', 'skip'].includes(action)) fail(400, 'Choose Save or Skip.');
  if (!scope.projectId && action === 'skip') return reply.redirect(base, 303);
  let data = action === 'skip' ? null : validateStepInput(key, body);
  if (data && key === 'business') {
    if (!data.name) fail(400, 'Business name is required.');
    data.domain = normalizeWebsite(data.domain);
  }
  if (data && key === 'first_job') {
    // Day 1 fix (Dec 20, 2026): this step creates the job itself instead of
    // sending a new tenant elsewhere. If the workspace's plan never granted
    // Field, grant it here (owner setup grant, recorded in workspace_apps)
    // so the step can never 409 a brand-new workspace.
    if (!req.apps?.has('field')) {
      await setWorkspaceApps(scope.workspaceId, ['field'], { source: 'owner' });
      req.apps?.add('field');
    }
    const existing = await one('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId]);
    if (!existing) {
      if (!data.customer_name) fail(400, 'Name the customer for your first job, or skip this step.');
      const job = await createJobTx(
        { workspaceId: scope.workspaceId, projectId: scope.projectId, userId: scope.userId },
        { customer_name: data.customer_name, address: data.address || '', description: data.job_title || '' });
      data = { ...data, job_id: job.id };
    }
  }
  if (data && key === 'team' && body.role === 'admin' && !directOwner(req.auth)) fail(403, 'Only the owner may invite administrators.');
  const send = data && key === 'team' && body.send_invites === 'yes';
  if (send && (!body.revision || !data.invites.length)) fail(400, 'Reopen Team and enter the addresses to invite.');
  if (data && key === 'brand' && config.brandKit) {
    // The wizard brand step writes the ONE kit record as a DRAFT (never
    // approved from the wizard data alone -- approval happens on the review
    // screen / Brand section). A preset fills any colour left blank.
    const preset = brandKit.TRADE_PRESETS.find((p) => p.key === data.preset);
    const fields = {};
    for (const f of ['primary', 'accent', 'background', 'surface', 'text']) fields[f] = data[f] || (preset ? preset[f] : '');
    for (const f of ['font_heading', 'font_body', 'font_utility', 'logo_light_bg', 'voice']) if (data[f]) fields[f] = data[f];
    if (Object.values(fields).some(Boolean)) await brandKit.saveDraft(scope, fields);
  }
  const result = await saveStep(scope, key, data ? 'done' : 'skipped', data, scope.userId, body.revision);
  await recordWizardEvent({ ...scope, projectId: result.projectId }, { step: key, event: data ? 'done' : 'skipped', shell: base === '/ros/setup' ? 'ros' : 'classic' });
  const qs = '?project=' + result.projectId;
  if (!scope.projectId) reply.setCookie('rh_project', String(result.projectId), { path:'/', sameSite:'lax', httpOnly:true });
  if (send) {
    const invite_results = await sendBatch(scope, req.auth.user, data.invites);
    await saveStep(scope, key, 'done', { ...data, invite_results }, scope.userId, result.steps.team.at);
    return reply.redirect(base + '/team' + qs + '&saved=1#delivery', 303);
  }
  return reply.redirect(base + (result.next ? '/' + result.next : '') + qs + (data ? '&saved=1' : '&skipped=1'), 303);
}

async function wizard(req, reply) {
  const base = req.url.startsWith('/ros/') ? '/ros/setup' : '/setup';
  const key = req.params?.step || (req.routeOptions.url.endsWith('/dismiss') ? 'dismiss' : null);
  const post = req.method === 'POST';
  if (key && !STEP_KEYS.includes(key) && !(post && key === 'dismiss')) return reply.code(404).send('Unknown setup step.');
  let scope;
  try {
    scope = await scopeOf(req);
    if (!scope.projectId && key && !['business','dismiss'].includes(key)) return reply.redirect(base + '/business', 303);
    if (post) return await handleSave(req, reply, base, scope, key);
    if (scope.projectId) await recordWizardEvent(scope, { step: key, event: 'view', shell: base === '/ros/setup' ? 'ros' : 'classic' });
    return await render(req, reply, base, scope, key);
  } catch (e) {
    if (!e.crm) throw e;
    if (!scope || !post || ![400,409].includes(e.statusCode)) return reply.code(e.statusCode).send(e.message);
    return render(req, reply, base, scope, key, e);
  }
}

export default async function setupWizardRoutes(app) {
  const guard = { preHandler:ownerAdmin };
  app.get('/setup', guard, wizard);
  app.get('/setup/:step', guard, wizard);
  app.post('/setup/:step', guard, wizard);
  app.post('/setup/dismiss', guard, wizard);
  app.get('/ros/setup', guard, wizard);
  app.get('/ros/setup/:step', guard, wizard);
  app.post('/ros/setup/:step', guard, wizard);
  app.post('/ros/setup/dismiss', guard, wizard);
}
