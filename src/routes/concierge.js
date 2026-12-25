// src/routes/concierge.js — Concierge routes toolPage cannot serve.
// Plan A: GET /concierge/moves/new (three segments) redirects to the /concierge/refer tool page, behind the
// same entitlement gate: requireApp('concierge') answers a workspace without the app with the locked page
// (403) or 403 JSON.
// TrnKey parity (2026-12-14): the public side of the referral record (src/concierge/referrals.js).
//   GET  /concierge                 the public role-picker landing (parity row "Get-started modal")
//   GET  /concierge/intake          the intake form for one provider workspace + project (?ws=&project=)
//   POST /concierge/intake          creates a referral in that workspace (honeypot; the workspace must carry
//                                   the Concierge app or the answer is the same 404 as a bad link)
//   GET  /share/referral/<token>    the partner status page: journey step, dates and partner credit only,
//                                   fail-closed 404 on a bad, expired or revoked token
// Nothing here sends email or SMS.
import { requireApp, appsFor } from '../entitlements.js';
import { one } from '../db.js';
import * as referrals from '../concierge/referrals.js';

const ROLE_BLURBS = {
  buyer: 'Utilities, services and repairs around your new home.',
  seller: 'Get the home market-ready and hand over cleanly.',
  renter: 'Set up services for your new rental.',
  resident: 'Repairs and services for the home you live in.',
  investor: 'Turnover, repairs and services for a property you own.',
  commercial: 'Services for a business property.',
};
const roleList = () => referrals.CLIENT_ROLES.map((key) => ({ key, label: referrals.CLIENT_ROLE_LABELS[key], blurb: ROLE_BLURBS[key] }));

// The intake target: a workspace that carries the Concierge app and a project that belongs to it.
// Anything else is a 404 — the public page never confirms which workspaces exist.
async function intakeTarget(req) {
  const workspaceId = Number(req.query.ws ?? req.body?.ws) || 0;
  const projectId = Number(req.query.project ?? req.body?.project) || 0;
  if (!workspaceId || !projectId) return null;
  const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [projectId, workspaceId]);
  if (!project) return null;
  if (!(await appsFor(workspaceId)).has('concierge')) return null;
  return { workspaceId, projectId };
}

export default async function conciergeRoutes(app) {
  const auth = async (req, reply) => {
    if (!req.auth) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
  };
  app.get('/concierge/moves/new', { preHandler: [auth, requireApp('concierge')] }, async (req, reply) => {
    const url = String(req.url);
    const at = url.indexOf('?');
    return reply.redirect(`/concierge/refer${at >= 0 ? url.slice(at) : ''}`);
  });

  app.get('/concierge', async (req, reply) => {
    // Signed-in visitors keep the app gate's answer (the shipped behaviour for this URL): entitled
    // workspaces go to Concierge Home, the rest get the locked 403. Only anonymous visitors — the
    // clients and partners the parity page is for — see the public role picker.
    if (req.auth) {
      if ((await appsFor(req.auth.workspace.id)).has('concierge')) return reply.redirect('/concierge/home');
      return reply.code(403).send({ error: 'app_not_enabled', app: 'concierge' });
    }
    return reply.view('public/concierge.ejs', {
      title: 'Concierge', roles: roleList(),
      ws: Number(req.query.ws) || '', project: Number(req.query.project) || '',
    });
  });

  app.get('/concierge/intake', async (req, reply) => {
    const target = await intakeTarget(req);
    if (!target) return reply.code(404).view('public/concierge-intake.ejs', { title: 'Concierge', error: 'This intake link is not active.', done: false, roles: roleList(), ws: '', project: '', values: {} });
    return reply.view('public/concierge-intake.ejs', {
      title: 'Concierge', error: '', done: false, roles: roleList(),
      ws: target.workspaceId, project: target.projectId,
      values: { client_role: referrals.CLIENT_ROLES.includes(req.query.role) ? req.query.role : 'buyer' },
    });
  });

  app.post('/concierge/intake', async (req, reply) => {
    const body = req.body || {};
    const render = (error, done, values = body) => reply.view('public/concierge-intake.ejs', {
      title: 'Concierge', error, done, roles: roleList(),
      ws: Number(body.ws) || '', project: Number(body.project) || '', values,
    });
    // Honeypot: a filled hidden field is a bot; answer like a success and store nothing.
    if (String(body.website || '')) { reply.code(200); return render('', true); }
    const target = await intakeTarget(req);
    if (!target) { reply.code(404); return render('This intake link is not active.', false); }
    try {
      await referrals.createPublicReferral(target, body);
      return render('', true);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      return render(e.message, false);
    }
  });

  app.get('/share/referral/:token', async (req, reply) => {
    const view = await referrals.partnerViewByToken(req.params.token);
    if (!view) return reply.code(404).view('errors/404.ejs', { title: 'Not found', auth: null, projects: [], project: null, embed: false });
    return reply.view('public/referral-status.ejs', { title: 'Referral status', view });
  });
}
