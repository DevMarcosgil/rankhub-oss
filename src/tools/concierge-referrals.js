// src/tools/concierge-referrals.js — Concierge partner referrals, Classic surface (/concierge/<slug>).
// The cross-workspace referral record (src/concierge/referrals.js, migration 809): a partner refers a client,
// the record carries the client snapshot, the transaction dates, the referrer (partner credit + co-branding)
// and a journey status the partner reads through a token link. The ROS surface for the same record is
// src/ros/concierge-referral-routes.js; both call the one store, so the two surfaces cannot drift.
// Writes are POSTs with an `action`, like the other Concierge pages; the workspace role must allow write.
// The partner token's raw value is shown exactly once, on the create / rotate result. Nothing here sends.
import { registerTool } from './registry.js';
import * as referrals from '../concierge/referrals.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub Concierge (own records)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. A referral is owned by the business doing the work.', source: src() });
const DONE = { create: 'Referral created. Copy the partner status link now — it is shown once.', advance: 'Journey status saved.', revoke: 'Partner link revoked.', rotate: 'New partner link minted. Copy it now — it is shown once.' };

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.';
    if (done.result?.partner_raw_token) vm.created_token = done.result.partner_raw_token;
    if (back) vm.redirect = typeof back === 'function' ? back(done.result, done.action) : back;
  }
  return vm;
}
const failed = (e) => ({ state: 'error', statusCode: e.statusCode, message: e.message, source: src() });
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };

registerTool('concierge/referrals', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  let rows;
  try { rows = await referrals.listReferrals(s, { status: String(param(ctx, 'status') || '') }); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  return {
    state: 'ok', view: 'concierge-referrals', source: src(),
    extra: { rows, statuses: referrals.JOURNEY_STATUSES, status_labels: referrals.JOURNEY_LABELS, status: String(param(ctx, 'status') || '') },
    tables: [{
      title: 'Partner referrals', columns: [
        { key: 'client_name', label: 'Client', link: 'href' }, { key: 'client_role_label', label: 'Role' },
        { key: 'property_city', label: 'City' }, { key: 'journey_label', label: 'Journey' },
        { key: 'referrer_company', label: 'Partner' }, { key: 'closing_date', label: 'Closing' }, { key: 'possession_date', label: 'Possession' },
      ],
      rows: rows.map((r) => ({ ...r, href: `/concierge/referral?project=${pid}&id=${r.id}` })),
    }],
  };
}, { cost: 'local' });

registerTool('concierge/referral-new', async (ctx) => {
  if (!ctx.project) return noProject();
  const pid = ctx.project.id;
  const done = await perform(ctx, { create: (b, s) => referrals.createReferral(s, b) });
  const vm = { state: 'ok', view: 'concierge-referral-new', source: src(), extra: { roles: referrals.CLIENT_ROLES, role_labels: referrals.CLIENT_ROLE_LABELS, date_labels: referrals.DATE_LABELS } };
  // On create, stay on the page: the result carries the one-time partner token, which a redirect would lose.
  if (done.action && !done.statusCode) { vm.created = done.result; return finish(vm, done); }
  return finish(vm, done, done.result?.referral ? `/concierge/referral?project=${pid}&id=${done.result.referral.id}` : null);
}, { cost: 'local' });

registerTool('concierge/referral', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const done = await perform(ctx, {
    advance: (b, sc) => referrals.advanceReferralStatus(sc, b.id, b.journey_status),
    revoke: (b, sc) => referrals.revokePartnerToken(sc, b.id),
    rotate: (b, sc) => referrals.rotatePartnerToken(sc, b.id),
  });
  const id = param(ctx, 'id', 'referral_id') || done.result?.referral?.id || done.result?.id;
  if (!id) return finish({ state: 'empty', message: 'Open a referral from Partner Referrals.', source: src() }, done);
  let referral;
  try { referral = await referrals.readReferral(s, id); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const vm = {
    state: 'ok', view: 'concierge-referral', source: src(),
    extra: { referral, statuses: referrals.JOURNEY_STATUSES, status_labels: referrals.JOURNEY_LABELS, date_labels: referrals.DATE_LABELS, terminal: referrals.TERMINAL_STATUSES.includes(referral.journey_status) },
  };
  // Advance/revoke redirect back to the refreshed detail; rotate stays so the one-time token can be copied.
  if (done.action === 'rotate' && !done.statusCode) return finish(vm, done);
  return finish(vm, done, `/concierge/referral?project=${pid}&id=${referral.id}&saved=${done.action || ''}`);
}, { cost: 'local' });
