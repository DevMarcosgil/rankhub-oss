// src/ros/concierge-referral-routes.js — Concierge partner referrals, ROS surface (/ros/concierge/referrals).
// Same record, same store (src/concierge/referrals.js) as the Classic tool pages
// (src/tools/concierge-referrals.js): list, create, detail, journey advance, partner-token mint/revoke.
// Mounted with the other ROS native mounts in src/app.js (rosFullSuite). Guard: a signed-in session whose
// workspace carries the Concierge app, on its own project — anything else is 403/404, never a leak.
import { ownerGrowShell } from './strategy-navigation.js';
import * as referrals from '../concierge/referrals.js';

const LIST = '/ros/concierge/referrals';
const NEW = '/ros/concierge/referrals/new';
const DETAIL = '/ros/concierge/referrals/detail';

export function mountConciergeReferrals(app) {
  const guard = async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!req.auth || req.auth.kind !== 'session') return reply.code(403).send({ error: 'sign_in_required' });
    if (!req.apps?.has('concierge')) return reply.code(403).send({ error: 'concierge_not_entitled' });
    const scope = req.packScope;
    if (!scope?.projectId || (req.query.project !== undefined && String(req.query.project) !== String(scope.projectId))) return reply.code(404).send({ error: 'project_not_found' });
  };
  const scopeOf = (req) => ({ workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId, userId: req.auth.user.id });
  const link = (req, path, extra = '') => `${path}?project=${req.packScope.projectId}${extra}`;

  async function listPage(req, reply, error = '') {
    const s = scopeOf(req);
    const rows = await referrals.listReferrals(s, { status: String(req.query.status || '') });
    return reply.view('ros/concierge-referrals.ejs', {
      rows, statuses: referrals.JOURNEY_STATUSES, statusLabels: referrals.JOURNEY_LABELS,
      status: String(req.query.status || ''), saved: req.query.saved === '1' && !error, error,
      projectId: s.projectId, listPath: LIST, newPath: NEW, detailPath: DETAIL,
      ...await ownerGrowShell(req, s.projectId, '/concierge/referrals'),
    });
  }
  async function newPage(req, reply, error = '', created = null) {
    const s = scopeOf(req);
    return reply.view('ros/concierge-referral-new.ejs', {
      roles: referrals.CLIENT_ROLES, roleLabels: referrals.CLIENT_ROLE_LABELS, dateLabels: referrals.DATE_LABELS,
      error, created, projectId: s.projectId, listPath: LIST, newPath: NEW, detailPath: DETAIL,
      ...await ownerGrowShell(req, s.projectId, '/concierge/referral-new'),
    });
  }
  async function detailPage(req, reply, error = '', createdToken = '') {
    const s = scopeOf(req);
    const referral = await referrals.readReferral(s, req.query.id);
    return reply.view('ros/concierge-referral-detail.ejs', {
      referral, statuses: referrals.JOURNEY_STATUSES, statusLabels: referrals.JOURNEY_LABELS,
      dateLabels: referrals.DATE_LABELS, terminal: referrals.TERMINAL_STATUSES.includes(referral.journey_status),
      error, createdToken, saved: req.query.saved === '1' && !error,
      projectId: s.projectId, listPath: LIST, newPath: NEW, detailPath: DETAIL,
      ...await ownerGrowShell(req, s.projectId, '/concierge/referral'),
    });
  }
  const crmFail = async (req, reply, e, page) => {
    if (!e.crm) throw e;
    reply.code(e.statusCode);
    return page(req, reply, e.message);
  };

  app.get(LIST, { preHandler: guard }, async (req, reply) => {
    try { return await listPage(req, reply); } catch (e) { return crmFail(req, reply, e, listPage); }
  });
  app.get(NEW, { preHandler: guard }, async (req, reply) => newPage(req, reply));
  app.post(NEW, { preHandler: guard }, async (req, reply) => {
    try {
      const created = await referrals.createReferral(scopeOf(req), req.body || {});
      // Stay on the page: the created result carries the one-time partner token, which a redirect would lose.
      return newPage(req, reply, '', created);
    } catch (e) { return crmFail(req, reply, e, newPage); }
  });
  app.get(DETAIL, { preHandler: guard }, async (req, reply) => {
    try { return await detailPage(req, reply); } catch (e) { if (!e.crm) throw e; reply.code(e.statusCode); return listPage(req, reply, e.message); }
  });
  app.post(DETAIL, { preHandler: guard }, async (req, reply) => {
    const body = req.body || {};
    const s = scopeOf(req);
    try {
      if (body.action === 'advance') {
        await referrals.advanceReferralStatus(s, body.id, body.journey_status);
        return reply.redirect(link(req, DETAIL, `&id=${Number(body.id) || ''}&saved=1`), 303);
      }
      if (body.action === 'revoke') {
        await referrals.revokePartnerToken(s, body.id);
        return reply.redirect(link(req, DETAIL, `&id=${Number(body.id) || ''}&saved=1`), 303);
      }
      if (body.action === 'rotate') {
        const rotated = await referrals.rotatePartnerToken(s, body.id);
        return detailPage(req, reply, '', rotated.partner_raw_token);
      }
      reply.code(400);
      return detailPage(req, reply, 'Unknown action');
    } catch (e) { return crmFail(req, reply, e, detailPage); }
  });
}
