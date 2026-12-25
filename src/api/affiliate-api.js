// GHL parity W8.6 D-A5-082 (flag CRM_AFFILIATE_API, default off): READ-ONLY Affiliate Manager routes under /api/v1/affiliates.
// Registered only when the flag is on (src/api/v1.js), so with the flag off the API is exactly as before.
// There are no affiliate write routes here. Main's rule (PR #449): an affiliate change needs owner or admin in the session UI, and an
// API key never holds admin, so a key cannot change an affiliate, a commission or a payout. Reads need money.view. Payout notes and
// contact email and phone go out only to an owner or admin (session); an API key and a viewer never see them.
// Every call is scoped by workspace and by project. The surface itself is data in src/api/affiliate-spec.js.
import { one } from '../db.js';
import * as aff from '../crm/affiliates.js';
import * as team from '../field/team.js';
import { can } from '../security.js';
import { AFFILIATE_SPEC } from './affiliate-spec.js';

const fail = (statusCode, message) => { const e = new Error(message); e.crm = true; e.statusCode = statusCode; throw e; };

// What each route does, by key. (params, scope) -> the JSON answer.
const RUN = {
  campaigns: (p, s) => aff.listCampaigns(s),
  affiliates: (p, s) => aff.listAffiliates(s),
  affiliate: (p, s) => aff.readAffiliate(s, p.id),
  commissions: (p, s) => aff.listCommissions(s, { status: p.status, affiliate_id: p.affiliate_id ?? '' }),
  dashboard: (p, s) => aff.dashboard(s, { days: p.days }),
};

// Fields that only an owner or admin may see: the affiliate's payout note, a payout's note, and contact email and phone.
const STAFF_ONLY_KEYS = ['payout_note', 'contact_email', 'contact_phone'];
const withoutStaffOnly = (row) => {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const k of STAFF_ONLY_KEYS) delete out[k];
  return out;
};
// readAffiliate answers { affiliate, payouts, ... }: the affiliate row and the payout list are both staff-only in part.
const forCaller = (out, isOwnerOrAdmin) => {
  if (isOwnerOrAdmin) return out;
  if (Array.isArray(out)) return out.map(withoutStaffOnly);
  if (!out || typeof out !== 'object') return out;
  const o = { ...out };
  if (o.affiliate) o.affiliate = withoutStaffOnly(o.affiliate);
  if (Array.isArray(o.payouts)) o.payouts = o.payouts.map((p) => { const { note, ...rest } = p; return rest; });
  return o;
};

// The project of a call: body.project or query.project, else the workspace's first project. Another workspace's project is 404.
async function scopeFor(req) {
  const ws = req.auth.workspace;
  const raw = req.body?.project ?? req.query?.project;
  const p = raw == null || raw === '' ? await one('SELECT id FROM projects WHERE workspace_id=? ORDER BY id LIMIT 1', [ws.id]) : await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(raw) || 0, ws.id]);
  if (!p) fail(404, 'No such project in this workspace.');
  return { workspaceId: ws.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, role: req.auth.user?.role ?? null };
}

export function affiliateRoutes(app, { sendError }) {
  for (const [key, , url, perm] of AFFILIATE_SPEC) {
    app.route({
      method: 'GET', url, config: { permission: 'read' },
      handler: async (req, reply) => {
        try {
          const scope = await scopeFor(req);
          if (!(await team.can(scope, perm))) return sendError(reply, 403, 'permission_denied', `Affiliate reads need the ${perm} permission on this project.`);
          const params = { ...(req.query || {}), ...(req.params || {}) };
          const out = await RUN[key](params, scope);
          return reply.send(forCaller(out, can(req.auth, 'admin')));
        } catch (e) {
          if (e.crm) return sendError(reply, e.statusCode || 400, 'affiliate_error', e.message);
          throw e;
        }
      },
    });
  }
}
