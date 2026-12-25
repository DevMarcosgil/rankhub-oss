import { learnLinks, learnSearch } from './learn-links.js';
import { strategyCards, growSections } from './strategy-navigation.js';
/**
 * RankHub ROS — Core Hub & Dispatch Native Pages Plugin (Wave 3, Gemini, 2026-12-11)
 * Base: live main 45a35687996f670eb4c8755bda123aa15a828bd2
 *
 * Completes the 10-App ROS native surface using 100% existing, verified
 * ros-store-adapter.js reads/writes and existing engines on main.
 * Strictly behind ROS_FULL_SUITE; zero migrations; Classic untouched.
 *
 * Routes registered (all GET routes answer ?format=json):
 *   1. GET  /ros/today                — Today Command Center (getTodayData)
 *   2. GET  /ros/settings             — Native Business Settings & Switcher (getSettingsData)
 *      POST /ros/settings/business    — Rename active business (renameBusiness)
 *      POST /ros/settings/business-visibility — Hide/unhide a business (setProjectHidden, migration 926)
 *   3. GET  /ros/ask                  — Global Search / Ask Hub (getAskData)
 *   4. GET  /ros/grow                 — Grow Hub (getGrowData)
 *   5. GET  /ros/jobs/:id/portal      — Customer Job Portal Preview (getPortalJobData)
 *   6. GET  /ros/schedule/dispatch    — Morning Dispatch Sheet (getScheduleData)
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';
import { isWorkspaceOwner } from './work-pages.js';
import { translator } from '../i18n.js';
import { buildTodayBriefViewModel } from './ros-today-engine.js';
import { buildSettingsAdminViewModel } from './ros-settings-engine.js';
import { buildAskSearchViewModel } from './ros-ask-engine.js';
import { showJourney } from './business-journey-routes.js';
import { canLaunch } from './launch-routes.js';
import { licenseOwner } from './ros-license-routes.js';
import { buildGrowHubViewModel } from './ros-grow-engine.js';
import { directOwner } from '../launch/feature-panel.js';
import { readAgencyReport } from '../seo/agency-report.js';
import { config } from '../config.js';
import { registerTwinStudio } from '../twin/routes.js';
import { marketOwner } from './ros-market-routes.js';
import { buildCustomerPortalViewModel } from './ros-customer-portal-engine.js';
import { buildMorningDispatchSheet } from './ros-dispatch-sheet-engine.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';

export function registerRosHubPagesRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];

  const projectIdOf = (req) =>
    Number(req.query?.project || req.body?.project || req.activeProject?.id || 0) || null;

  const settingsOf = async (projectId) => {
    if (!projectId || !store?.getSettingsData) return { project: { id: projectId, name: 'RankHub' }, projects: [] };
    try {
      return (await store.getSettingsData({ projectId })) || { project: { id: projectId, name: 'RankHub' }, projects: [] };
    } catch {
      return { project: { id: projectId, name: 'RankHub' }, projects: [] };
    }
  };

  const page = async (req, reply, template, locals, jsonPayload, backHref) => {
    if (req.query?.format === 'json') return jsonPayload;
    if (typeof reply.view !== 'function') return jsonPayload;
    const settings = await settingsOf(locals.projectId);
    const shellLocals = buildRosNativeShellLocals(req, settings, {
      projectId: locals.projectId,
      backHref,
    });
    return reply.view(template, {
      ...shellLocals,
      ...locals,
    });
  };

  // ================================================================
  // 1. TODAY COMMAND CENTER — /ros/today
  // ================================================================
  app.get('/ros/today', async (req, reply) => {
    const projectId = projectIdOf(req);
    const data = store?.getTodayData
      ? await store.getTodayData({ projectId })
      : { project: null, jobs: [], appointments: [], invoices: [], calls: [], unattachedDrafts: [] };

    const vm = buildTodayBriefViewModel({ ...data, projectId, tr: translator(req.query?.format === 'json' ? 'en' : req.lang) });
    const qSuffix = `?project=${encodeURIComponent(String(projectId || ''))}`;
    const nativeKpiHref = {
      money_waiting: `/ros/money/invoices${qSuffix}`,
      jobs_today: `/ros/schedule${qSuffix}`,
      missed_calls: `/ros/calls${qSuffix}`,
      unattached_drafts: `/ros/capture${qSuffix}`,
    };
    const kpis = (vm.kpis || []).map((k) => ({
      ...k,
      // Tasks overhaul: the tasks KPI already carries its filtered /ros/tasks href; just add the project.
      href: k.id === 'tasks_today' ? `${k.href}&project=${encodeURIComponent(String(projectId || ''))}` : (nativeKpiHref[k.id] || k.href),
    }));

    const view = { ...vm, kpis, showWorkLog: isWorkspaceOwner(req) && req.canOpenRelated?.('/ros/work-log') };
    // Day 1 (Dec 20, 2026): a zero-data tenant gets a setup / first-job CTA
    // instead of the "all caught up" dead end, and an unfinished wizard gets
    // its resume banner. Owner/admin only (the wizard guard's roles); fails
    // soft so Today never breaks over setup state.
    let setupBanner = null, setupCta = false;
    try {
      if (projectId && req.auth?.workspace?.id && ['owner', 'admin'].includes(req.auth.user?.role)) {
        const { getWizard, setupBanner: bannerFor } = await import('../saas/onboarding-wizard.js');
        const wiz = await getWizard({ workspaceId: req.auth.workspace.id, projectId });
        if (wiz) setupBanner = bannerFor(wiz); else setupCta = true;
        const zeroData = !(data.jobs?.length || data.invoices?.length || data.calls?.length || data.appointments?.length);
        if (zeroData && !setupBanner) setupCta = true;
        view.zeroData = zeroData;
      }
    } catch { /* setup CTA is best-effort */ }
    return page(req, reply, 'ros/page-today.ejs', { projectId, view, setupBanner, setupCta, ...learnLinks(req,projectId) }, view, null);
  });
  routes.push('GET /ros/today');

  // ================================================================
  // 2. SETTINGS & BUSINESS SWITCHER — /ros/settings
  // ================================================================
  app.get('/ros/settings', async (req, reply) => {
    const projectId = projectIdOf(req);
    const data = store?.getSettingsData
      ? await store.getSettingsData({ projectId })
      : { project: null, projects: [] };

    const vm = buildSettingsAdminViewModel({
      project: data.project || null,
      projects: data.projects || [],
      allProjects: data.allProjects || null,
    });

    const view = {
      ...vm,
      project_id: projectId,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
    };
    return page(req, reply, 'ros/page-settings.ejs', { projectId, view }, view, `/ros/today?project=${projectId || ''}`);
  });
  routes.push('GET /ros/settings');

  app.post('/ros/settings/business', async (req, reply) => {
    const projectId = projectIdOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = sanitizeContractorCopy(body.name || '').trim().slice(0, 120);
    if (!projectId || !name) {
      return reply.code(400).send({ error: 'Business name and project are required.' });
    }
    if (!store?.renameBusiness) {
      return reply.code(501).send({ error: 'Business rename is not configured.' });
    }
    try {
      const updated = await store.renameBusiness({ projectId, name });
      if (req.query?.format === 'json' || String(req.headers?.accept || '').includes('application/json')) {
        return { ok: true, business: updated };
      }
      return reply.redirect(`/ros/settings?project=${projectId}&saved=${encodeURIComponent('Business name saved.')}`, 303);
    } catch (err) {
      return reply.code(400).send({ error: sanitizeContractorCopy(err?.message || 'Could not update business name.') });
    }
  });
  routes.push('POST /ros/settings/business');

  // Migration 926: hide/unhide a business from the ROS Settings manager. The body names the
  // TARGET project (not the active one) and the state it should end in; hiding deletes nothing
  // and the project stays addressable by id. Mirrors the Classic Settings > Projects control.
  app.post('/ros/settings/business-visibility', async (req, reply) => {
    const projectId = projectIdOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const targetProjectId = Number(body.target ?? body.target_project ?? 0) || null;
    const rawHidden = body.hidden;
    if (!projectId || !targetProjectId || !['1', '0', 1, 0, true, false].includes(rawHidden)) {
      return reply.code(400).send({ error: 'A target business and hidden=1 or hidden=0 are required.' });
    }
    if (!store?.setProjectHidden) {
      return reply.code(501).send({ error: 'Business visibility is not configured.' });
    }
    try {
      const updated = await store.setProjectHidden({ projectId, targetProjectId, hidden: rawHidden === '1' || rawHidden === 1 || rawHidden === true });
      if (req.query?.format === 'json' || String(req.headers?.accept || '').includes('application/json')) {
        return { ok: true, business: updated };
      }
      return reply.redirect(`/ros/settings?project=${projectId}&saved=${encodeURIComponent(updated.hidden ? 'Business hidden.' : 'Business visible again.')}`, 303);
    } catch (err) {
      return reply.code(err?.statusCode || 400).send({ error: sanitizeContractorCopy(err?.message || 'Could not change business visibility.') });
    }
  });
  routes.push('POST /ros/settings/business-visibility');

  // ================================================================
  // 3. ASK / GLOBAL SEARCH — /ros/ask
  // ================================================================
  app.get('/ros/ask', async (req, reply) => {
    const projectId = projectIdOf(req);
    const query = String(req.query?.q || '').trim().slice(0, 120);
    const data = store?.getAskData
      ? await store.getAskData({ projectId })
      : { jobs: [], contacts: [], invoices: [], tools: [] };

    const vm = buildAskSearchViewModel({
      query,
      jobs: data.jobs || [],
      contacts: data.contacts || [],
      invoices: data.invoices || [],
      tools: data.tools || [],
      projectId,
    });

    const qSuffix = `?project=${encodeURIComponent(String(projectId || ''))}`;
    const view = {
      ...vm,
      results: {
        jobs: (vm.results?.jobs || []).map((j) => ({
          ...j,
          href: `/ros/jobs/${encodeURIComponent(String(j.id))}${qSuffix}`,
        })),
        contacts: (vm.results?.contacts || []).map((c) => ({
          ...c,
          href: `/ros/customers/${encodeURIComponent(String(c.id))}${qSuffix}`,
        })),
        invoices: (vm.results?.invoices || []).map((i) => ({
          ...i,
          href: `/ros/money/invoices${qSuffix}`,
        })),
        tools: vm.results?.tools || [],
      },
    };

    const links=learnSearch(learnLinks(req,projectId),query);
    if(query && (links.learnHref || links.marketHref)) {
      view.results.training=[
        {label:'Play & Learn',href:links.learnHref},
        {label:'Market Campaign',href:links.marketHref},
      ].filter(link=>link.href);
      view.total_matches+=view.results.training.length;
      view.empty_state=null;
    }
    return page(req, reply, 'ros/page-ask.ejs', { projectId, view, ...links }, view, `/ros/today${qSuffix}`);
  });
  routes.push('GET /ros/ask');

  // ================================================================
  // 4. GROW HUB — /ros/grow
  // ================================================================
  app.get('/ros/grow', async (req, reply) => {
    const projectId = projectIdOf(req);
    const canTrack = showJourney(req);
    const data = store?.getGrowData ? await store.getGrowData({ projectId }) : { advancedTools: [] };
    const view = buildGrowHubViewModel({ projectId, advancedTools: data.advancedTools || [] });
    if (config.rosFullSuite.twin && directOwner(req.auth) && req.canOpenRelated?.('/ros/grow/twin')) {
      view.primary_doors = [...view.primary_doors, {
        id: 'owner-video', title: 'AI Twin studio', subtitle: 'Prepare a narrated video and review it privately before sharing.',
        href: '/ros/grow/twin', cta_label: 'Open studio',
      }];
    }
    if (licenseOwner(req.auth) && req.packScope?.projectId) {
      const { licensePulse } = await import('./license-store.js');
      view.licenseSummary = await licensePulse(req.packScope, req.auth.workspace.timezone);
    }
    if (directOwner(req.auth)) view.report_href = '/ros/grow/report?project=' + projectId;
    view.strategyCards = strategyCards(req, projectId);
    const health = view.strategyCards.find(card => card.key === 'website-health');
    if (health && req.packScope?.projectId) {
      const { websitePulse } = await import('../seo/website-actions.js');
      const pulse = await websitePulse(req.packScope);
      if (pulse.open) health.description = pulse.open + ' open · ' + pulse.overdue + ' overdue. Review fixes and check the latest evidence.';
    }
    const marketCard = view.strategyCards.find(card => card.key === 'market');
    if (marketOwner(req.auth) && marketCard && req.packScope?.projectId) {
      const { marketPulse } = await import('../seo/market-history.js');
      view.marketReports = await marketPulse(req.packScope.workspaceId, req.packScope.projectId);
      marketCard.description = view.marketReports.message;
    }
    const groups = growSections(view, projectId, { canTrack, launch: canLaunch(req) });
    return page(req, reply, 'ros/page-grow.ejs', { projectId, view, groups, ...learnLinks(req,projectId) }, view, `/ros/today?project=${projectId || ''}`);
  });
  routes.push('GET /ros/grow');
  if (config.rosFullSuite.twin) registerTwinStudio(app, routes, settingsOf);

  app.get('/ros/grow/report', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    const { workspaceId, projectId } = req.packScope;
    const report = await readAgencyReport({ workspaceId, projectId });
    if (!report) return reply.code(404).send({ error: 'project_not_found' });
    if (req.query?.format === 'json') return report;
    const settings = await store.getSettingsData({ projectId });
    return reply.view('ros/page-agency-report.ejs', {
      report, projectId, uiShell: 'ros',
      showLaunch: app.hasRoute({ method: 'GET', url: '/ros/grow/launch' }),
      showMarket: app.hasRoute({ method: 'GET', url: '/ros/grow/market' }),
      ...buildRosNativeShellLocals(req, settings, {
        projectId, classicHref: report.tools.tracker, backHref: '/ros/grow?project=' + projectId, backLabel: 'Grow',
      }),
    });
  });
  routes.push('GET /ros/grow/report');

  // ================================================================
  // 5. CUSTOMER JOB PORTAL PREVIEW — /ros/jobs/:id/portal
  // ================================================================
  app.get('/ros/jobs/:id/portal', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    if (!jobId) return reply.code(404).send({ error: 'Job not found.' });

    const data = store?.getPortalJobData
      ? await store.getPortalJobData({ projectId, jobId })
      : null;

    if (!data || !data.job) {
      return reply.code(404).send({ error: 'Job not found.' });
    }

    const portal = buildCustomerPortalViewModel({
      companyProfile: data.companyProfile || { name: data.project?.name || '' },
      customer: data.customer || {},
      job: data.job,
      invoices: data.invoices || [],
      projectId,
    });

    const view = { project_id: projectId, job_id: jobId, portal };
    return page(
      req,
      reply,
      'ros/page-job-portal.ejs',
      { projectId, jobId, portal, view },
      view,
      `/ros/jobs/${encodeURIComponent(String(jobId))}?project=${projectId || ''}`
    );
  });
  routes.push('GET /ros/jobs/:id/portal');

  // ================================================================
  // 6. MORNING DISPATCH SHEET — /ros/schedule/dispatch
  // ================================================================
  app.get('/ros/schedule/dispatch', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawDate = String(req.query?.date || '').trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : new Date().toISOString().slice(0, 10);

    const data = store?.getScheduleData
      ? await store.getScheduleData({ projectId })
      : { events: [], jobs: [] };

    const sheet = buildMorningDispatchSheet({
      events: data.events || [],
      date,
      projectId,
    });

    const stops = (sheet.stops || []).map((s) => ({
      ...s,
      job_href: s.job_id ? `/ros/jobs/${encodeURIComponent(String(s.job_id))}?project=${projectId || ''}` : null,
    }));

    const view = { ...sheet, stops };
    return page(
      req,
      reply,
      'ros/page-dispatch.ejs',
      { projectId, date: view.date, view },
      view,
      `/ros/schedule?project=${projectId || ''}`
    );
  });
  routes.push('GET /ros/schedule/dispatch');

  // ================================================================
  // 7. OPERATIONS HUB — /ros/operations
  // ================================================================
  app.get('/ros/operations', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${encodeURIComponent(String(projectId))}` : '';
    const canSee = (routePath) => (typeof req.canOpenRelated === 'function' ? req.canOpenRelated(routePath) : true);
    const buildGroup = (title, rawItems) => ({
      title,
      items: rawItems
        .filter((it) => it.enabled !== false && canSee(it.routePath))
        .map((it) => ({
          label: it.label,
          subtitle: it.subtitle,
          href: `${it.routePath}${qs}`,
          allowClassic: Boolean(it.allowClassic),
        })),
    });

    const merchOn = Boolean(config.merchEnabled || config.merch?.enabled || process.env.MERCH === '1');
    const groups = [
      buildGroup('Fleet, Equipment & Stock', [
        { routePath: '/ros/grow/fleet', label: 'Fleet Readiness', subtitle: 'Vehicles, renewals, service intervals, and downtime.' },
        { routePath: '/ros/equipment', label: 'Trucks, Tools & Gear', subtitle: 'Track vans, ladders, saws, and upcoming maintenance.' },
        { routePath: '/ros/grow/stock', label: 'Stock Room', subtitle: 'Inventory reorder forecasts and material shortages.' },
      ]),
      buildGroup('Shelf & Merchandising', [
        { routePath: '/ros/merch', label: 'Shelf Home', subtitle: 'Merchandising, inventory, and pricing for goods you sell.', enabled: merchOn },
        { routePath: '/ros/shelf/scan', label: 'Phone Barcode Scan', subtitle: 'Scan items on the floor for counts, lookup, or checkout.', enabled: merchOn },
        { routePath: '/ros/shelf/checkout', label: 'POS Scan Checkout', subtitle: 'Ring up counter sales with live per-sale margin.', enabled: merchOn },
        { routePath: '/ros/merch/receive', label: 'PO Receiving', subtitle: 'Check in vendor shipments and log damaged items.', enabled: merchOn },
        { routePath: '/ros/shelf/orders', label: 'Draft Purchase Orders', subtitle: 'Reorder low stock with manager approval.', enabled: merchOn },
        { routePath: '/ros/shelf/labels', label: 'Barcode & Shelf Labels', subtitle: 'Print item barcode and shelf-edge price labels.', enabled: merchOn },
        { routePath: '/ros/shelf/counts', label: 'Inventory Count Sessions', subtitle: 'Cycle counts with live variance dollars.', enabled: merchOn },
        { routePath: '/ros/shelf/reports', label: 'Department Margin Reports', subtitle: 'Margin, sell-through, GMROI, and dead-stock aging.', enabled: merchOn },
      ]),
      buildGroup('Team, Capacity & Compliance', [
        { routePath: '/ros/grow/resources', label: 'Resource Board', subtitle: 'Crew, gear, and supply coverage across jobs.' },
        { routePath: '/ros/grow/production', label: 'Production Efficiency Review', subtitle: 'Compare job pace, hours, and crew output.' },
        { routePath: '/ros/grow/hiring', label: 'Hiring Forecast & Training Matrix', subtitle: 'Crew staffing vs booked work, certificates, and backup coverage.' },
        { routePath: '/ros/grow/licenses', label: 'Licenses & Permit Renewals', subtitle: 'State and city contractor licensing deadlines and calendar export.' },
      ]),
    ].filter((g) => g.items.length > 0);

    const view = { groups, totalItems: groups.reduce((n, g) => n + g.items.length, 0) };
    return page(req, reply, 'ros/page-operations.ejs', { projectId, view }, view, '/library');
  });
  routes.push('GET /ros/operations');

  // ================================================================
  // 8. OFFICE & AI HUB — /ros/office-ai
  // ================================================================
  app.get('/ros/office-ai', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${encodeURIComponent(String(projectId))}` : '';
    const canSee = (routePath) => (typeof req.canOpenRelated === 'function' ? req.canOpenRelated(routePath) : true);
    const buildGroup = (title, rawItems) => ({
      title,
      items: rawItems
        .filter((it) => it.enabled !== false && canSee(it.routePath))
        .map((it) => ({
          label: it.label,
          subtitle: it.subtitle,
          href: `${it.routePath}${qs}`,
          allowClassic: Boolean(it.allowClassic),
        })),
    });

    const flowsOn = config.flows?.enabled !== false;
    const harnessOn = Boolean(config.harness?.tab || process.env.HARNESS_TAB === '1');
    const harnessBriefOn = Boolean(config.harness?.brief || process.env.HARNESS_BRIEF === '1');
    const harnessPolicyOn = Boolean(config.harness?.policy || process.env.HARNESS_POLICY === '1');
    const harnessBrainOn = Boolean(config.harness?.brain || process.env.HARNESS_BRAIN === '1');
    const harnessSopsOn = Boolean(config.harness?.sops || process.env.HARNESS_SOPS === '1');
    const harnessCustomToolsOn = Boolean(config.harness?.customTools || process.env.HARNESS_CUSTOM_TOOLS === '1');
    const harnessWorklogOn = Boolean(config.harness?.worklog || process.env.HARNESS_WORKLOG === '1');
    const harnessSeatsOn = Boolean(config.harness?.seats || process.env.HARNESS_SEATS === '1');
    const agentsOn = Boolean(config.agentLibrary || config.agents?.library || process.env.AGENT_LIBRARY === '1');
    const netLifeOn = Boolean(config.netlife?.enabled || config.netLife?.enabled || process.env.NET_LIFE === '1');
    const emailWizardOn = Boolean(config.emailWizardEnabled || process.env.EMAIL_WIZARD === '1');

    const groups = [
      buildGroup('Office Documents & Automations', [
        { routePath: '/ros/office', label: 'Office Document Library', subtitle: 'Write documents, manage templates, and print clean PDFs.' },
        { routePath: '/ros/flows', label: 'Flows & Automations', subtitle: 'Build automated follow-ups, reminders, and review workflows.', enabled: flowsOn },
        { routePath: '/ros/notes', label: 'Notebook & Job Notes', subtitle: 'Personal notebook and jobsite notes.' },
      ]),
      buildGroup('AI Team & Harness Controls', [
        { routePath: '/ros/agents', label: 'Agent Library', subtitle: 'Save reusable AI roles once and hire them into any project.', enabled: agentsOn },
        { routePath: '/ros/harness', label: 'Harness Control Center', subtitle: 'Unified AI brief, approvals, work log, and agent organization.', enabled: harnessOn },
        { routePath: '/ros/settings/harness', label: 'Business Constitution & Owner Profile', subtitle: 'How you want AI decisions presented and guardrails enforced.', enabled: harnessOn && harnessBriefOn },
        { routePath: '/ros/settings/ai-permissions', label: 'AI Approvals & Policy', subtitle: 'Approve, reject, or set spending caps on AI actions.', enabled: harnessOn && harnessPolicyOn },
        { routePath: '/ros/settings/brain', label: 'The Brain — Business Knowledge', subtitle: 'Searchable manuals, price sheets, and SOPs with provenance.', enabled: harnessOn && harnessBrainOn },
        { routePath: '/ros/settings/sops', label: 'Standard Operating Procedures', subtitle: 'Draft, approve, and publish step-by-step SOPs.', enabled: harnessOn && harnessSopsOn },
        { routePath: '/ros/settings/custom-tools', label: 'Custom AI Tools', subtitle: 'Package, export, and govern custom workspace tools.', enabled: harnessOn && harnessCustomToolsOn },
        { routePath: '/ros/work-log/ai-activity', label: 'AI Activity Work Log', subtitle: 'Audit every tool call, approval, and draft made by AI.', enabled: harnessWorklogOn },
        { routePath: '/ros/settings/seat', label: 'My Seat Profile', subtitle: 'Your personal role scope and workspace permissions.', enabled: harnessOn && harnessSeatsOn },
      ]),
      buildGroup('Personal & Learning', [
        { routePath: '/ros/net-life', label: 'Net Life (Personal Layer)', subtitle: 'Private net worth, wheel of life, debt board, goals, and habits.', enabled: netLifeOn },
        { routePath: '/ros/learn', label: 'Play & Learn', subtitle: 'Interactive contractor business games and quick challenges.' },
      ]),
      buildGroup('Setup & Connectors', [
        { routePath: '/ros/settings/email-wizard', label: 'Guided Email Connect Wizard', subtitle: 'Connect Gmail, Outlook, or SMTP step by step.', enabled: emailWizardOn },
        { routePath: '/ros/settings/api-mcp', label: 'API Keys & MCP Servers', subtitle: 'Manage scoped API keys and MCP integrations.' },
        { routePath: '/ros/settings/profile', label: 'Public Business Profile', subtitle: 'Manage your public profile page, phone, and service area.' },
        { routePath: '/ros/settings/plan', label: 'Plan & AI Usage', subtitle: 'Review plan entitlements and recent AI activity.', enabled: Boolean(config.harnessPackagingEnabled || process.env.HARNESS_PACKAGING === '1') },
      ]),
    ].filter((g) => g.items.length > 0);

    const view = { groups, totalItems: groups.reduce((n, g) => n + g.items.length, 0) };
    return page(req, reply, 'ros/page-office-ai.ejs', { projectId, view }, view, '/library');
  });
  routes.push('GET /ros/office-ai');

  return { mounted: true, routes };
}

export default registerRosHubPagesRoutes;
