import { config } from '../config.js';
import { directOwner } from '../launch/feature-panel.js';
import { ownedProject } from '../connections.js';
import { fail } from '../crm/store.js';
import { DAYS, DAY_LABELS, VOICES } from '../field/receptionist.js';
import { canSetUp, googleStatus, startGoogle } from '../saas/contractor-google.js';
import { getSetup, basicBusiness, addWebsite, startBusiness, readBusiness, firstJob, firstConsultation, configureReceptionist, confirmPhone, kits } from '../saas/contractor-setup.js';

const base = '/onboarding/contractor';
const notices = {
  denied: 'Google access was declined. Continue setup or reconnect later.',
  incomplete: 'Google needs both Calendar permissions and offline access. Please reconnect.',
  calendar: 'Google did not return a usable calendar. Check Calendar settings.',
  profile: 'Calendar connected. Google did not confirm Business Profile access.',
  unavailable: 'Google access is unavailable. Ask your operator about the connection.',
  syncing: 'Pause calendar sync before changing your account.',
  error: 'The Google connection did not finish. Please try again.',
};

function projectId(value) {
  if (!['number', 'string'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    fail(400, 'Select a business.');
  }
  return Number(value);
}

function scopeOf(req, id) {
  return { workspaceId: req.auth.workspace.id, projectId: id, userId: req.auth.user.id };
}

export async function onboarding(req, reply, page, { explicit = false, error = null, input = {} } = {}) {
  const owner = config.contractorOnboarding && directOwner(req.auth);
  const available = owner && await canSetUp(req.auth);
  if (!explicit && (!owner || req.query.mode === 'website' || (!available && page.project?.domain))) {
    const setupUrl = owner && (available || !page.project?.domain) ? base + (page.project ? '?project=' + page.project.id : '') : null;
    return reply.page('saas/onboarding.ejs', { ...page, setupUrl, startFree: !available });
  }
  if (!owner) return reply.code(config.contractorOnboarding ? 403 : 404).send('Business setup is unavailable.');
  const requested = req.body?.project ?? req.query.project;
  if (requested !== undefined && projectId(requested) !== Number(page.project?.id)) return reply.code(404).send('Business not found.');
  const scope = scopeOf(req, page.project?.id);
  const setup = available && scope.projectId ? await getSetup(scope) : null;
  if (!explicit && page.project && !setup && page.project.domain) {
    return reply.page('saas/onboarding.ejs', { ...page, setupUrl: base + '?project=' + page.project.id, startFree: false });
  }
  const business = setup ? await readBusiness(scope, page.project, setup) : null;
  const google = setup ? await googleStatus(scope, setup) : null;
  const notice = Object.hasOwn(notices, req.query.google) ? notices[req.query.google] : null;
  reply.header('Cache-Control', 'private, no-store');
  return reply.page('saas/contractor.ejs', {
    ...page, contractorForm: true, business, google, notice, kits, error, input, available,
    jobReviews: !!(business?.kit.slug === 'roofing' && config.rosFullSuite.enabled &&
      req.server.hasRoute({method:'GET',url:'/ros/jobs/:id/review'})),
    launch: !!(req.server.hasRoute({method:'GET',url:'/ros/grow/launch'}) && page.project && config.rosFullSuite.enabled && req.apps?.has('seo')),
    days: DAYS, labels: DAY_LABELS, voices: VOICES, verify: config.isProd() && !req.auth.user.email_verified_at,
  });
}

export function registerContractorSetup(app, { data, webUrl }) {
  const page = req => data(req, 'Set up your business');
  async function guard(req, reply) {
    if (!config.contractorOnboarding) return reply.code(404).send('Not found');
    if (!await canSetUp(req.auth)) return reply.code(403).send('A signed-in business owner with Field and CRM is required.');
  }
  async function ownerOnly(req, reply) {
    if (!config.contractorOnboarding) return reply.code(404).send('Not found');
    if (!directOwner(req.auth)) return reply.code(403).send('A signed-in business owner is required.');
  }
  app.get('/onboarding/contractor', { preHandler: ownerOnly }, async (req, reply) => onboarding(req, reply, await page(req), { explicit: true }));
  function write(action, anchor) {
    return async (req, reply) => {
      const input = req.body || {};
      try {
        const project = (action === startBusiness || action === basicBusiness) && input.project === undefined ? null : projectId(input.project);
        if (req.query.project !== undefined && projectId(req.query.project) !== project) fail(400, 'Business selection changed. Reload this page.');
        const scope = scopeOf(req, project);
        if (project) await ownedProject(scope.workspaceId, project);
        if (action === startGoogle) return reply.redirect(await startGoogle(scope, input, req, reply), 303);
        let id = project;
        if (action === startBusiness || action === basicBusiness || action === addWebsite) {
          let domain = '';
          if ((!project || action === addWebsite) && input.domain) {
            const raw = String(input.domain).trim();
            try { domain = webUrl(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).hostname.toLowerCase().replace(/^www\./, ''); }
            catch { fail(400, 'Enter a public website or leave it blank.'); }
            if (domain.length > 191) fail(400, 'The website name is too long.');
          }
          if (action === addWebsite) {
            await addWebsite(scope, domain);
            return reply.redirect('/onboarding?project=' + project + '&mode=website', 303);
          }
          id = await action(scope, input, domain);
          reply.setCookie('rh_project', String(id), { path: '/', sameSite: 'lax', httpOnly: true });
        } else await action(scope, input);
        return reply.redirect(base + '?project=' + id + '#' + anchor, 303);
      } catch (e) {
        if (!e.crm || ![400, 409].includes(e.statusCode)) throw e;
        reply.code(e.statusCode);
        return onboarding(req, reply, await page(req), { explicit: true, error: e.message, input: e.statusCode === 400 ? input : {} });
      }
    };
  }
  app.post('/onboarding/contractor/business', { preHandler: ownerOnly }, write(basicBusiness, 'business'));
  app.post('/onboarding/contractor/website', { preHandler: ownerOnly }, write(addWebsite, 'business'));
  app.post('/onboarding/contractor/start', { preHandler: guard }, write(startBusiness, 'receptionist'));
  app.post('/onboarding/contractor/receptionist', { preHandler: guard }, write(configureReceptionist, 'google'));
  app.post('/onboarding/contractor/google', { preHandler: guard }, write(startGoogle, 'google'));
  app.post('/onboarding/contractor/phone', { preHandler: guard }, write(confirmPhone, 'phone'));
  app.post('/onboarding/contractor/lead', { preHandler: guard }, write(firstConsultation, 'job'));
  app.post('/onboarding/contractor/job', { preHandler: guard }, write(firstJob, 'job'));
}
