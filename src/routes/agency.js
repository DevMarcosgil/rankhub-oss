// Agency tools (GHL parity wave 2, lane 15; migrations 304-305). One page, /agency, with tabs; every action is a POST that
// answers JSON to an API-style caller and redirects back with a message to a browser form.
//
// Access: every route here declares permission 'admin' (src/security.js permissionFor reads route config), which API keys,
// device tokens and OAuth tokens can never hold, so only a signed-in owner or admin session gets in. requireAgency() then also
// requires agency mode on this workspace. Sub-account ids always pass through ownSub(), which checks the child belongs to the
// CALLER's agency; a foreign id answers the same 404 as a missing one.
//
// Public pages (no session needed): the affiliate's own token page (/affiliate/<token>) and a shared snapshot's preview
// (/share/snapshot/<token>); loading a shared snapshot still needs a signed-in owner/admin and a CSRF token.
import { activate, setupView, agencyAccess, operator } from '../agency/self-serve.js';
import { q, one } from '../db.js';
import { wantsJson, consumeRateLimit } from '../security.js';
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import * as core from '../agency/core.js';
import * as snaps from '../agency/snapshots.js';
import * as saas from '../agency/saas.js';
import * as rebill from '../agency/rebilling.js';
import * as aff from '../agency/affiliates.js';
import * as subExport from '../agency/sub-export.js';
import { mountAgencyLaunch } from './agency-launch.js';
import * as ops from '../agency/ops.js';
import { AgencyError, periodOf, positiveInt } from '../agency/util.js';

const ADMIN = { config: { permission: 'admin' } };
export const TABS = ['sub-accounts', 'snapshots', 'plans', 'rebilling', 'affiliates', 'brand', 'reports'];
const list = (v) => (Array.isArray(v) ? v : v === undefined || v === '' ? [] : String(v).split(','));

export default async function agencyRoutes(app) {
  mountAgencyLaunch(app);
  const back = (reply, tab, kind, text) => reply.redirect(`/agency?${new URLSearchParams({ tab, [kind]: text })}`, 303);

  // Runs an action. AgencyError -> JSON {error} with its status, or a redirect with the message for a form.
  const act = (tab, fn, { ownerOnly = false } = {}) => async (req, reply) => {
    try {
      const ctx = await core.requireAgency(req.auth, { ownerOnly });
      const out = await fn(ctx, req, reply);
      if (reply.sent) return reply;
      if (wantsJson(req) || req.query.format === 'json') return out ?? { ok: true };
      return back(reply, tab, 'message', out?.message || 'Saved.');
    } catch (e) {
      if (!(e instanceof AgencyError)) throw e;
      if (wantsJson(req) || req.query.format === 'json') return reply.code(e.status).send({ error: e.code, message: e.message });
      return back(reply, tab, 'error', e.message);
    }
  };

  // Renders the page with data for one tab. `extra` carries a secret shown once (never put in a redirect URL).
  async function page(req, reply, tab, extra = {}) {
    const ws = await core.agencyRow(req.auth.workspace.id);
    const isAgency = !!Number(ws.is_agency);
    const data = { title: 'Agency', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'agency', title: 'Agency' }, tab, TABS, isAgency, ws, isOwner: req.auth.user.role === 'owner', eligible: core.planAllowsAgency(ws.plan), isSub: !!ws.parent_workspace_id,
      opsOn: !!config.crm?.agencyOps, checklist: null, filters: {}, audit: [], auditTypes: ops.AUDIT_TYPES, auditType: '',
      message: String(req.query.message || ''), error: String(req.query.error || ''), period: String(req.query.period || periodOf()), shown: extra, fmtMoney: (c) => `$${(Number(c || 0) / 100).toFixed(2)}`, CATEGORY_LABELS: rebill.CATEGORY_LABELS, CATEGORIES: rebill.CATEGORIES, SECTIONS: snaps.SECTIONS, SECTION_LABELS: snaps.SECTION_LABELS, appUrl: config.appUrl };
    const opsOn = !!config.crm?.agencyOps;
    data.opsOn = opsOn;
    if (isAgency) {
      const id = ws.id;
      // W10.1 D-A6-051: the filters apply only with the flag on; with it off the list is the one it always was.
      const filters = opsOn ? { plan_id: req.query.plan_id, status: req.query.status, active_days: req.query.active_days, idle_days: req.query.idle_days, sort: req.query.sort, dir: req.query.dir } : {};
      data.filters = filters;
      data.subs = await core.listSubAccounts(id, filters);
      if (opsOn && tab === 'sub-accounts') data.checklist = await ops.setupChecklist(id);
      if (tab === 'sub-accounts') {
        data.plans = await saas.listPlans(id, { includeInactive: false });
        data.snapshots = await snaps.listSnapshots(id);
        data.affiliates = (await aff.affiliateDashboard(id, data.period)).affiliates;
        data.staff = await core.listStaff(id);
        data.transfers = await q("SELECT t.id, t.sub_workspace_id, w.name, t.status, t.expires_at FROM agency_transfers t JOIN workspaces w ON w.id = t.sub_workspace_id WHERE t.workspace_id = ? ORDER BY t.id DESC LIMIT 20", [id]);
      }
      if (tab === 'snapshots') {
        data.snapshots = await snaps.listSnapshots(id);
        data.perms = await snaps.listPerms(id);
        data.projectsAll = await q('SELECT p.id, p.name, p.workspace_id, w.name AS workspace FROM projects p JOIN workspaces w ON w.id = p.workspace_id WHERE p.workspace_id = ? OR w.parent_workspace_id = ? ORDER BY w.name, p.name LIMIT 1000', [id, id]);
        data.loads = {}; data.links = {};
        for (const s of data.snapshots.slice(0, 20)) { data.loads[s.id] = await snaps.listLoads(id, s.id); data.links[s.id] = await snaps.listLinks(id, s.id); }
        // W10.3 (flags off by default): the version history panel (D-A6-054) and the link type fields (GHL-803)
        data.historyOn = snaps.historyOn(); data.linkTypesOn = snaps.linkTypesOn(); data.history = {};
        data.canCreate = await snaps.snapshotAllowed(id, req.auth.user, 'create'); data.canShare = await snaps.snapshotAllowed(id, req.auth.user, 'share'); data.canLoad = await snaps.snapshotAllowed(id, req.auth.user, 'load');
        // The history is shown only to someone who may share or create snapshots (an admin needs the tick; the owner always can).
        if (data.historyOn && (data.canCreate || data.canShare)) for (const s of data.snapshots.slice(0, 20)) data.history[s.id] = await snaps.snapshotVersions(id, s.id, req.auth.user);
      }
      if (tab === 'plans') {
        data.plans = await saas.listPlans(id);
        data.snapshots = await snaps.listSnapshots(id);
        data.analytics = await saas.saasAnalytics(id);
        data.provider = !!(await import('../agency/providers.js')).catalogProvider();
      }
      if (tab === 'rebilling') {
        data.rules = await rebill.listRules(id);
        data.summary = await rebill.ledgerSummary(id, data.period);
        data.wallets = await rebill.walletBalances(id);
        const provider = (await import('../agency/providers.js')).chargeProvider();
        data.chargeReady = provider?.enabledFor ? provider.enabledFor(id) : !!provider;
        data.requestOnly = provider?.name === 'stripe-approval';
      }
      if (tab === 'affiliates') data.dash = await aff.affiliateDashboard(id, data.period);
      if (tab === 'brand') { data.brand = await core.getBrand(id); data.domains = await core.listDomains(id); }
      if (tab === 'reports') { data.report = await core.locationReport(id); data.analytics = await saas.saasAnalytics(id); data.summary = await rebill.ledgerSummary(id, data.period); }
      if (tab === 'reports' && config.crm?.agencyRollupTotals) { data.rollupOn = true; data.rollupTotal = core.rollupTotalsRow(data.report); } // GHL parity lane D GHL-382
      // W10.1 D-A6-047: the agency audit log, on the reports tab, behind the flag.
      if (opsOn && tab === 'reports') { data.auditTypes = ops.AUDIT_TYPES; data.auditType = ops.AUDIT_TYPES.includes(req.query.audit_type) ? req.query.audit_type : ''; data.audit = await ops.agencyAuditLog(id, { type: data.auditType }); }
    }
    if (wantsJson(req) || req.query.format === 'json') {
      const { auth, TABS: _t, fmtMoney, CATEGORY_LABELS, SECTION_LABELS, ...rest } = data;
      // With the flag off the JSON is the one main returns: none of the W10.1 keys.
      if (!opsOn) for (const k of ['opsOn', 'checklist', 'filters', 'audit', 'auditTypes', 'auditType']) delete rest[k];
      return reply.send(rest);
    }
    return reply.page('agency/index.ejs', {...data,selfServe:config.agencySelfServe});
  }

  if (config.agencySelfServe) {
    app.addHook('preHandler',async (req,reply)=>{
      const route=req.routeOptions.url;
      if (!(route==='/agency' || route?.startsWith('/agency/')) || route==='/agency/enable' || route==='/agency/setup') return;
      try {
        await operator(req.auth,false);
        const ws=await core.agencyRow(req.auth.workspace.id);
        if (Number(ws?.is_agency) && !await agencyAccess(ws.id)) return reply.code(402).send({error:'agency_plan_required'});
      } catch (e) {
        if (!(e instanceof AgencyError)) throw e;
        return reply.code(e.status).send({error:e.code});
      }
    });
    app.get('/agency/setup',ADMIN,async (req,reply)=>{
      reply.header('Cache-Control','private, no-store');
      try {
        return reply.view('agency/setup.ejs',{...await setupView(req.auth,req.query.before),trust:config.publicTrustCenter});
      } catch (e) {
        if (!(e instanceof AgencyError)) throw e;
        return reply.code(e.status).type('text/plain').send(e.message);
      }
    });
  }
  app.get('/agency', ADMIN, async (req, reply) => page(req, reply, TABS.includes(req.query.tab) ? req.query.tab : 'sub-accounts'));

  app.post('/agency/enable', ADMIN, async (req, reply) => {
    try {
      if (config.agencySelfServe) {
        const result=await activate(req.auth,req.body);
        return wantsJson(req) ? result : reply.redirect('/agency/setup',303);
      }
      await core.enableAgency(req.auth);
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : reply.redirect(`/agency?${new URLSearchParams({ error: e.message })}`, 303); }
    return wantsJson(req) ? { ok: true } : reply.redirect('/agency', 303);
  });

  // ------------------------------------------------------------------ sub-accounts
  // GHL parity W7.2 (D-A5-069): the sub-account list as CSV, optional name filter. Owner or admin of the agency only.
  app.get('/agency/sub-accounts.csv', ADMIN, async (req, reply) => {
    try {
      const { agency } = await core.requireAgency(req.auth);
      const csv = await subExport.exportSubAccountsCsv(agency.id, { name: String(req.query.name || '').slice(0, 191) });
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="sub-accounts.csv"').header('Cache-Control', 'private, no-store').send(csv);
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return reply.code(e.status).send({ error: e.code, message: e.message }); }
  });
  // GHL parity W7.2 D-A5-069 (CRM_AGENCY_SUB_JSON, read when the app starts): the same rows as the CSV, as JSON for scripts.
  if (config.crm.agencySubJson) {
    app.get('/agency/sub-accounts.json', ADMIN, async (req, reply) => {
      try {
        const { agency } = await core.requireAgency(req.auth);
        const rows = subExport.subAccountRows(subExport.filterSubs(await core.listSubAccounts(agency.id), { name: String(req.query.name || '').slice(0, 191) }));
        return reply.header('Cache-Control', 'private, no-store').send({ columns: subExport.SUB_EXPORT_COLUMNS.map((c) => c.key), rows });
      } catch (e) { if (!(e instanceof AgencyError)) throw e; return reply.code(e.status).send({ error: e.code, message: e.message }); }
    });
  }
  app.post('/agency/sub-accounts', ADMIN, act('sub-accounts', async ({ agency, user }, req) => {
    const b = req.body || {};
    const r = await core.createSubAccount(agency, user, b, {
      loadSnapshot: (ag, actor, sid, target, o) => snaps.loadSnapshot(ag, actor, sid, target, o),
      recordReferral: (aid, sub, affId) => aff.recordReferral(aid, sub, affId),
    });
    return { ...r, message: `Created ${r.name}.${r.snapshot && r.snapshot.ok === false ? ` The snapshot did not load: ${r.snapshot.error}` : ''}${r.invite && r.invite.ok === false ? ` The owner invitation was not sent: ${r.invite.error}` : ''}` };
  }));
  app.post('/agency/sub-accounts/:id/eject', ADMIN, act('sub-accounts', async ({ agency, user }, req) => {
    await core.ejectSub(agency.id, req.params.id);
    if (config.crm?.agencyOps) await ops.logAgencyEvent(agency.id, user.id, 'agency.sub.eject', `Detached account ${req.params.id}`, Number(req.params.id) || null);
    return { ok: true, message: 'The account is now stand-alone.' };
  }, { ownerOnly: true }));
  // W10.1 D-A6-066: mark or unmark an agency-owned account. Owner only, behind the flag.
  // Marking needs the flag. Unmarking works whenever an account is marked, so turning the flag off never leaves one stuck.
  app.post('/agency/sub-accounts/:id/agency-owned', ADMIN, async (req, reply) => {
    const on = String(req.body?.on ?? '1') === '1';
    if (on && !config.crm?.agencyOps) return reply.code(404).send({ error: 'not_found', message: 'Not found.' });
    return act('sub-accounts', async ({ agency, user }, req2) => {
      const r = await ops.setAgencyOwned(agency.id, req2.params.id, on);
      if (config.crm?.agencyOps) await ops.logAgencyEvent(agency.id, user.id, 'agency.sub.owned', `${r.agency_owned ? 'Marked' : 'Unmarked'} account ${r.id} as agency-owned`, r.id);
      return r;
    }, { ownerOnly: true })(req, reply);
  });
  // W10.1 D-A6-057: one transfer request for several sub-accounts. Owner only, behind the flag. The token is shown once.
  app.post('/agency/sub-accounts/transfer-bulk', ADMIN, async (req, reply) => {
    if (!config.crm?.agencyOps) return reply.code(404).send({ error: 'not_found', message: 'Not found.' });
    try {
      const { agency, user } = await core.requireAgency(req.auth, { ownerOnly: true });
      const r = await core.offerTransferBatch(agency.id, user.id, list(req.body?.sub_ids), req.body?.to_agency_id);
      await ops.logAgencyEvent(agency.id, user.id, 'agency.transfer.offer', `Offered ${r.count} account(s) to another agency`, null);
      if (wantsJson(req)) return { ok: true, count: r.count, token: r.token };
      return page(req, reply, 'sub-accounts', { transferToken: r.token, transferCount: r.count });
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : back(reply, 'sub-accounts', 'error', e.message); }
  });
  app.post('/agency/sub-accounts/:id/staff', ADMIN, act('sub-accounts', async ({ agency }, req) => core.setStaffAccess(agency.id, req.params.id, req.body?.user_id, String(req.body?.action || ''), String(req.body?.role || 'member'))));
  app.post('/agency/sub-accounts/:id/transfer', ADMIN, async (req, reply) => {
    try {
      const { agency, user } = await core.requireAgency(req.auth, { ownerOnly: true });
      const r = await core.offerTransfer(agency.id, user.id, req.params.id, req.body?.to_agency_id);
      if (wantsJson(req)) return r;
      return page(req, reply, 'sub-accounts', { transferToken: r.token });
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : back(reply, 'sub-accounts', 'error', e.message); }
  });
  // Two steps (W10.1 review): without confirm=1 nothing moves. The first press shows the names and what accepting does; the
  // second press, with confirm=1, moves the accounts.
  app.post('/agency/transfers/accept', ADMIN, act('sub-accounts', async ({ agency, user }, req, reply) => {
    if (user.role !== 'owner') throw new AgencyError(403, 'Only the workspace owner can accept a transfer.', 'owner_required');
    if (req.body?.confirm !== '1') {
      const preview = await core.previewTransfer(agency, req.body?.token);
      if (wantsJson(req) || req.query.format === 'json') return { ok: false, confirm_required: true, moved: [], ...preview };
      return page(req, reply, 'sub-accounts', { transferPreview: { ...preview, token: String(req.body?.token || '') } });
    }
    const r = await core.acceptTransfer(agency, user, req.body?.token);
    if (config.crm?.agencyOps) await ops.logAgencyEvent(agency.id, user.id, 'agency.transfer.accept', `Accepted ${r.moved.length} account(s)${r.skipped.length ? `, ${r.skipped.length} kept by the sender` : ''}`, r.moved[0] || null);
    const skipNote = r.skipped.length ? ` Not moved, kept by the sending agency after the offer: ${r.skipped.map((s) => s.name).join(', ')}.` : '';
    return { ...r, message: `Moved ${r.moved_names.join(', ')}.${skipNote}` };
  }));
  // W10.1 D-A6-057: the receiving owner rejects a single or a bulk offer. Nothing moves. Owner only, behind the flag.
  app.post('/agency/transfers/reject', ADMIN, async (req, reply) => {
    if (!config.crm?.agencyOps) return reply.code(404).send({ error: 'not_found', message: 'Not found.' });
    return act('sub-accounts', async ({ agency, user }, req2) => {
      if (user.role !== 'owner') throw new AgencyError(403, 'Only the workspace owner can reject a transfer.', 'owner_required');
      const r = await core.rejectTransfer(agency, req2.body?.token);
      await ops.logAgencyEvent(agency.id, user.id, 'agency.transfer.reject', `Rejected ${r.rejected} offered account(s)`, null);
      return { ...r, message: `Rejected ${r.rejected} offered account(s). Nothing moved.` };
    })(req, reply);
  });

  // ------------------------------------------------------------------ snapshots
  app.post('/agency/snapshots', ADMIN, act('snapshots', async ({ agency, user }, req) => {
    const b = req.body || {};
    const r = await snaps.createSnapshot(agency, user, { name: b.name, description: b.description, source_workspace_id: b.source_workspace_id || null, project_id: b.project_id, sections: list(b.sections) });
    return { ...r, message: `Snapshot saved.${r.redacted ? ` ${r.redacted} secret value${r.redacted === 1 ? '' : 's'} blanked.` : ''}` };
  }));
  app.post('/agency/snapshots/:id/refresh', ADMIN, act('snapshots', async ({ agency, user }, req) => ({ ...(await snaps.refreshSnapshot(agency, user, req.params.id)), message: 'Snapshot updated to a new version.' })));
  app.post('/agency/snapshots/:id/delete', ADMIN, act('snapshots', async ({ agency, user }, req) => { await snaps.deleteSnapshot(agency, user, req.params.id); return { ok: true, message: 'Snapshot deleted.' }; }));
  app.post('/agency/snapshots/:id/load', ADMIN, act('snapshots', async ({ agency, user }, req) => {
    const b = req.body || {};
    const r = await snaps.loadSnapshot(agency, user, req.params.id, { workspaceId: positiveInt(b.target_workspace_id, 'Account'), projectId: b.project_id }, { sections: list(b.sections).length ? list(b.sections) : undefined });
    const made = Object.values(r.created).reduce((a, n) => a + n, 0);
    return { ...r, message: `Loaded: ${made} added, ${Object.values(r.skipped).reduce((a, n) => a + n, 0)} already there.${r.warnings.length ? ` ${r.warnings.length} warning(s).` : ''}` };
  }));
  app.post('/agency/snapshots/:id/push', ADMIN, act('snapshots', async ({ agency, user }, req) => { const r = await snaps.pushUpdate(agency, user, req.params.id); return { ...r, message: `Pushed to ${r.targets.filter((t) => t.ok).length} of ${r.targets.length} account(s).` }; }));
  app.post('/agency/snapshots/:id/links', ADMIN, async (req, reply) => {
    try {
      const { agency, user } = await core.requireAgency(req.auth);
      const r = await snaps.createLink(agency, user, req.params.id, { sections: list(req.body?.sections), max_uses: req.body?.max_uses, expires_days: req.body?.expires_days, audience: req.body?.audience, email: req.body?.email });
      if (wantsJson(req)) return { ...r, url: `${config.appUrl}/share/snapshot/${r.token}` };
      return page(req, reply, 'snapshots', { shareUrl: `${config.appUrl}/share/snapshot/${r.token}` });
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : back(reply, 'snapshots', 'error', e.message); }
  });
  app.post('/agency/snapshot-links/:id/revoke', ADMIN, act('snapshots', async ({ agency, user }, req) => ({ ...(await snaps.revokeLink(agency, user, req.params.id)), message: 'Link revoked.' })));
  app.post('/agency/snapshot-perms', ADMIN, act('snapshots', async ({ agency, user }, req) => {
    if (user.role !== 'owner') throw new AgencyError(403, 'Only the workspace owner sets who can use snapshots.', 'owner_required');
    return snaps.setPerms(agency.id, req.body?.user_id, { can_create: req.body?.can_create, can_share: req.body?.can_share, can_load: req.body?.can_load });
  }));

  // ------------------------------------------------------------------ plans (SaaS)
  app.post('/agency/plans', ADMIN, act('plans', async ({ agency }, req) => ({ ...(await saas.savePlan(agency.id, req.body || {}, req.body?.plan_id ? Number(req.body.plan_id) : null)), message: 'Plan saved.' })));
  app.post('/agency/plans/:id/active', ADMIN, act('plans', async ({ agency }, req) => saas.setPlanActive(agency.id, req.params.id, String(req.body?.active) === '1')));
  app.post('/agency/plans/import', ADMIN, act('plans', async ({ agency }, req) => {
    let products;
    if (req.body?.source === 'provider') {
      const r = await saas.providerProducts(agency.id);
      if (!r.ok) throw new AgencyError(r.needsKey ? 501 : 502, r.error, r.needsKey ? 'needs_key' : 'provider_error');
      products = r.products;
    } else {
      try { products = JSON.parse(String(req.body?.products || '[]')); } catch { throw new AgencyError(400, 'Paste a JSON list of products: [{"name":"...","price_cents":0,"interval_months":1}].'); }
    }
    const r = await saas.importPlans(agency.id, products);
    return { ...r, message: `Imported ${r.created.length}; skipped ${r.skipped.length}.` };
  }));
  app.post('/agency/sub-accounts/:id/plan', ADMIN, act('sub-accounts', async ({ agency, user }, req) => {
    const b = req.body || {};
    const sp = b.special_price === undefined || b.special_price === '' ? undefined : (await import('../agency/util.js')).dollarsToCents(b.special_price, { label: 'Special price' });
    return { ...(await saas.assignPlan(agency, user, req.params.id, b.plan_id, { specialPriceCents: sp, specialNote: b.special_note })), message: 'Plan set.' };
  }));
  app.post('/agency/sub-accounts/:id/special-price', ADMIN, act('sub-accounts', async ({ agency, user }, req) => {
    const b = req.body || {};
    const sp = b.special_price === undefined || b.special_price === '' ? null : (await import('../agency/util.js')).dollarsToCents(b.special_price, { label: 'Special price' });
    return saas.setSpecialPrice(agency, user, req.params.id, sp, b.special_note);
  }));
  app.post('/agency/sub-accounts/:id/plan/cancel', ADMIN, act('sub-accounts', async ({ agency, user }, req) => ({ ...(await saas.cancelSubscription(agency, user, req.params.id)), message: 'Plan canceled. The account is on the free plan; its data is untouched.' })));
  app.post('/agency/plans/bulk', ADMIN, act('plans', async ({ agency, user }, req) => { const r = await saas.bulkAssign(agency, user, list(req.body?.sub_ids), req.body?.plan_id); return { ...r, message: `Plan set on ${r.done} account(s); ${r.failed} failed.` }; }));

  // ------------------------------------------------------------------ rebilling, wallets
  app.post('/agency/rebilling/rules', ADMIN, act('rebilling', async ({ agency }, req) => {
    const b = req.body || {};
    const rule = { category: b.category, markup_pct: b.markup_pct || 0, fixed_unit_cents: b.fixed_unit_cents === '' ? null : b.fixed_unit_cents, enabled: b.enabled !== '0' };
    if (list(b.sub_ids).length) { const r = await rebill.bulkRules(agency.id, list(b.sub_ids), rule); return { ...r, message: `Rule set on ${r.done} account(s); ${r.failed} failed.` }; }
    return { ...(await rebill.saveRule(agency.id, { ...rule, sub_workspace_id: b.sub_workspace_id || null })), message: 'Rule saved.' };
  }));
  app.post('/agency/rebilling/usage', ADMIN, act('rebilling', async ({ agency }, req) => {
    const b = req.body || {};
    return { ...(await rebill.recordUsage(agency.id, { subWorkspaceId: b.sub_workspace_id, category: b.category, period: b.period || periodOf(), units: b.units || 0, costCents: b.cost_cents, sourceRef: b.source_ref })), message: 'Usage recorded.' };
  }));
  app.post('/agency/rebilling/sync', ADMIN, act('rebilling', async ({ agency }, req) => { const r = await rebill.syncDataUsage(agency.id, req.body?.period || periodOf()); return { ...r, message: `Synced SEO data usage for ${r.accounts} account(s).` }; }));
  app.post('/agency/rebilling/overage', ADMIN, act('rebilling', async ({ agency }, req) => {
    const { sub_workspace_id, category, period, included } = req.body || {};
    const line = await rebill.syncOverage(agency.id, { subWorkspaceId: sub_workspace_id, category, period, included });
    return { ...line, message: `${period} ${category} · ${line.note}. Recorded for review. No payment requested.` };
  }, { ownerOnly: true }));
  app.post('/agency/rebilling/charge', ADMIN, act('rebilling', async ({ agency, user }, req) => {
    const r = await rebill.chargeLedger(agency, user, req.body?.period || periodOf(), req.body?.sub_workspace_id || null);
    if (!r.ok) throw new AgencyError(501, r.error, 'needs_key');
    return { ...r, message: r.requested ? `Requested payment for ${r.requested} lines. ${r.failed} failed. The client approves each payment in Billing.` : `Charged ${r.charged}. ${r.failed} failed.` };
  }));
  app.post('/agency/wallets/:id/entry', ADMIN, act('rebilling', async ({ agency, user }, req) => ({ ...(await rebill.addWalletEntry(agency, user, req.params.id, { kind: req.body?.kind, amount_cents: req.body?.amount_cents, note: req.body?.note })), message: 'Wallet entry recorded.' })));
  app.post('/agency/wallets/:id/topup', ADMIN, act('rebilling', async ({ agency, user }, req) => {
    const r = await rebill.requestTopup(agency, user, req.params.id, req.body?.amount_cents);
    if (!r.ok) throw new AgencyError(r.needsKey ? 501 : 402, r.error, r.needsKey ? 'needs_key' : 'declined');
    return { ...r, message: 'Top-up charged.' };
  }));
  app.post('/agency/wallets/:id/settle', ADMIN, act('rebilling', async ({ agency, user }, req) => { const r = await rebill.settleFromWallet(agency, user, req.params.id, req.body?.period || periodOf()); return { ...r, message: `Settled ${r.settled} line(s) from the wallet.` }; }));

  // ------------------------------------------------------------------ affiliates
  app.post('/agency/affiliates/program', ADMIN, act('affiliates', async ({ agency }, req) => ({ ...(await aff.saveProgram(agency.id, req.body || {})), message: 'Program saved.' })));
  app.post('/agency/affiliates', ADMIN, async (req, reply) => {
    try {
      const { agency } = await core.requireAgency(req.auth);
      const r = await aff.addAffiliate(agency.id, req.body || {});
      if (wantsJson(req)) return { ...r, url: `${config.appUrl}/affiliate/${r.portal_token}` };
      return page(req, reply, 'affiliates', { portalUrl: `${config.appUrl}/affiliate/${r.portal_token}` });
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : back(reply, 'affiliates', 'error', e.message); }
  });
  app.post('/agency/affiliates/:id/portal', ADMIN, async (req, reply) => {
    try {
      const { agency } = await core.requireAgency(req.auth);
      const r = await aff.resetPortal(agency.id, req.params.id);
      if (wantsJson(req)) return { ...r, url: `${config.appUrl}/affiliate/${r.portal_token}` };
      return page(req, reply, 'affiliates', { portalUrl: `${config.appUrl}/affiliate/${r.portal_token}` });
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : back(reply, 'affiliates', 'error', e.message); }
  });
  app.post('/agency/affiliates/:id/status', ADMIN, act('affiliates', async ({ agency }, req) => aff.setAffiliateStatus(agency.id, req.params.id, String(req.body?.status || ''))));
  app.post('/agency/affiliates/referral', ADMIN, act('affiliates', async ({ agency }, req) => ({ ...(await aff.recordReferral(agency.id, req.body?.sub_workspace_id, req.body?.affiliate_id, req.body?.upgrade_affiliate_id || null)), message: 'Referral recorded.' })));
  app.post('/agency/affiliates/accrue', ADMIN, act('affiliates', async ({ agency }, req) => { const r = await aff.accrue(agency.id, req.body?.period || periodOf()); return { ...r, message: `Accrued ${r.lines} line(s) for ${r.period}.` }; }));
  app.post('/agency/affiliates/paid', ADMIN, act('affiliates', async ({ agency }, req) => { const r = await aff.markPaid(agency.id, list(req.body?.ids)); return { ...r, message: `Marked ${r.paid} line(s) paid.` }; }));

  // ------------------------------------------------------------------ brand, domains
  app.post('/agency/brand', ADMIN, act('brand', async ({ agency, user }, req) => ({ ...(await core.saveBrand(agency.id, user.id, req.body || {})), message: 'Brand saved.' })));
  app.post('/agency/domains', ADMIN, async (req, reply) => {
    try {
      const { agency, user } = await core.requireAgency(req.auth);
      const r = await core.addDomain(agency.id, user.id, req.body || {});
      return wantsJson(req) ? r : page(req, reply, 'brand', { newDomain: r });
    } catch (e) { if (!(e instanceof AgencyError)) throw e; return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : back(reply, 'brand', 'error', e.message); }
  });
  app.post('/agency/domains/:id/verify', ADMIN, act('brand', async ({ agency }, req) => { const r = await core.verifyDomain(agency.id, req.params.id); return { ...r, message: r.note }; }));
  app.post('/agency/domains/:id/delete', ADMIN, act('brand', async ({ agency }, req) => { await core.removeDomain(agency.id, req.params.id); return { ok: true, message: 'Domain removed.' }; }));

  // ------------------------------------------------------------------ public pages
  // GET /affiliate/<rha_ token> is served by affiliatePortalPage (below), called from src/routes/lane12.js: one route, two kinds of affiliate link.

  app.get('/share/snapshot/:token', async (req, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    const info = await snaps.previewLink(req.params.token);
    if (!info) return reply.code(404).type('text/plain').send('This link is not valid any more.');
    const ok = req.auth?.kind === 'session' && ['owner', 'admin'].includes(req.auth.user.role);
    const projects = ok ? await q('SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY name LIMIT 200', [req.auth.workspace.id]) : [];
    if (wantsJson(req)) return { ...info, can_load: ok, projects };
    return reply.view('agency/snapshot-share.ejs', { title: 'Shared setup', info, ok, projects, token: req.params.token, SECTION_LABELS: snaps.SECTION_LABELS, message: String(req.query.message || ''), error: String(req.query.error || '') }, { layout: 'layout-public.ejs' });
  });
  app.post('/share/snapshot/:token/load', async (req, reply) => {
    try {
      // Attempts count before the token is checked, so guessing costs the same as a real try. 30 per IP and 20 per link in 15 minutes.
      const tokenKey = createHash('sha256').update(String(req.params.token || '')).digest('hex');
      const ipOk = await consumeRateLimit('snapshot-load-ip:' + req.ip, { limit: 30, seconds: 900 });
      const tokenOk = await consumeRateLimit('snapshot-load-token:' + tokenKey, { limit: 20, seconds: 900 });
      if (!ipOk || !tokenOk) {
        const msg = 'Too many attempts. Wait a few minutes and try again.';
        return wantsJson(req) ? reply.code(429).send({ error: 'rate_limited', message: msg }) : reply.redirect(`/share/snapshot/${req.params.token}?${new URLSearchParams({ error: msg })}`, 303);
      }
      const r = await snaps.redeemLink(req.params.token, req.auth, req.body?.project_id);
      if (wantsJson(req)) return r;
      const n = Object.values(r.created).reduce((a, x) => a + x, 0);
      return reply.redirect(`/share/snapshot/${req.params.token}?${new URLSearchParams({ message: `Loaded: ${n} added.` })}`, 303);
    } catch (e) {
      if (!(e instanceof AgencyError)) throw e;
      return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : reply.redirect(`/share/snapshot/${req.params.token}?${new URLSearchParams({ error: e.message })}`, 303);
    }
  });

  // The mobile app and any client read the white-label brand of the signed-in workspace here (GHL-822, server side only).
  app.get('/api/v1/brand', async (req) => {
    const b = await core.brandFor(req.auth.workspace.id);
    return { brand: b ? { name: b.brand_name || null, logo_url: b.logo_url || null, primary_color: b.primary_color || null, accent_color: b.accent_color || null, support_email: b.support_email || null } : null };
  });
}
// The agency affiliate's own page. Lane 12 registers GET /affiliate/:token for CRM affiliates and hands the agency kind (rha_ tokens) here.
export async function affiliatePortalPage(req, reply) {
  const data = await aff.portalData(req.params.token);
  reply.header('X-Robots-Tag', 'noindex, nofollow').header('Cache-Control', 'private, no-store');
  if (!data) return reply.code(404).type('text/plain').send('This link is not valid.');
  if (wantsJson(req)) return data;
  return reply.view('agency/affiliate-portal.ejs', { title: 'Affiliate', data, fmtMoney: (c) => `$${(Number(c || 0) / 100).toFixed(2)}` }, { layout: 'layout-public.ejs' });
}
