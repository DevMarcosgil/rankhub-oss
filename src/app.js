// Builds the Fastify app. server.js listens; tests import buildApp() and use inject().
import { icon, TOOLKIT_ICONS } from './ui/icons.js';
import { getPrefs as getUiPrefs, resolveView as resolveUiView, libraryMode, libraryModel } from './ui/library.js';
import { toolForPath, destinationById, destinationOf } from './ui/workspaces.js';
import { ensureModeToggleLocals, normalizeRosDockLinks } from './ui/ux-55yo-helpers.js'; // Defect #5: Classic -> ROS escape bar locals; Defect #4: dock link remap
import { swapNativeApp, buildRosDock } from './routes/library.js';
import { rosContext, toolGate, gateDecision } from './ui/roles.js';
import { mobileNav } from './ui/mobile-nav.js';
import { automationsTab, harnessTab, classicToolVisible, classicToolkits, classicWorkflows } from './ui/classic-nav.js';
import { canUseNotes } from './routes/notes.js';
import path from 'node:path';
import fs from 'node:fs';
import * as purge from './project-purge.js';
import Fastify from 'fastify';
import fastifyView from '@fastify/view';
import fastifyStatic from '@fastify/static';
import fastifyFormbody from '@fastify/formbody';
import fastifyMultipart from '@fastify/multipart'; // documents lane (2026-10-04): file uploads on the Jobs pages
import fastifyCookie from '@fastify/cookie';
import ejs from 'ejs';
import { agentRoute, mcpNamedCount, mcpNamedSessionCount } from './api/mcp-catalog.js';
import { toolCounts } from './api/tools.js';
import { writeEntry as writeRouteEntry } from './harness/worklog.js';
import { config, connectorStatus, buildInfo } from './config.js';
import { PRODUCT_NAME } from './marketing/product.js';
import { asset, ASSET_VERSION } from './assets.js'; // fix-static-cachebust: /static/x?v=<version> in every view
import { ping, q, one, getPool, dbServerVersion } from './db.js';
import { currentUser, setSessionCookie, clearSessionCookie, createWorkspaceWithOwner, findUserByEmail, verifyPassword, setPendingTwoFactor, readPendingTwoFactor, clearPendingTwoFactor } from './auth.js';
import { labelMap as pnLabelMap, getLabels as getObjectLabels } from './crm/panel-w14.js'; // lane I D-A1-036
import { translator, crewTranslator, identity as i18nIdentity, languageFor } from './i18n.js'; // W1.7 D-A1-101
import { installSecurity, safeRedirect, wantsJson, SCOPES, can, consumeRateLimit, isPublicPath } from './security.js';
import { installLiveEdit } from './live-edit/install.js';
import { validEmail, validPassword, emailAccountToken, twoFactorStatus, startTwoFactor, pendingTwoFactor, confirmTwoFactor, checkSecondFactor, disableTwoFactor } from './accounts.js';
import { withContext } from './context.js';
import { listExports, EXPORT_TTL_HOURS } from './account-export.js';
import { TOOLKITS, SETTINGS_PAGES, findToolkit, findTool, toolPath, canonicalKey, APPS, appOf, appHome, JOB_ENGINE_TOOLKITS } from './ia.js';
import { appsForRequest, fallbackApps, lockedReply, APP_LABELS, APP_KEYS, appRows, temporaryAppAccess, setWorkspaceApps } from './entitlements.js';
import { resolveRosRedirect, resolveProjectBrandKey, BRAND_KEYS } from './ros/d4.js';
import { resolvePlatformSession } from './platform-admin/session.js';
import { appendPlatformAudit } from './platform-admin/audit.js';
import { recordSignInEvent, tempCredentialExpired } from './user-lifecycle.js'; // migration 914: sign-in evidence + reset-credential expiry
import { billingLinks } from './billing.js';
import { brandFor, brandForHost, brandCss } from './agency/core.js'; // lane 15: white-label
import { getTool, placeholder } from './tools/registry.js';
import { PLANS, planFor, monthSpend, withinCap } from './plans.js';
import { LOCATIONS, locationName } from './data/locations.js';
import { makeClient } from './data/dataforseo.js';
import { tick, jobStats, runtimeStatus } from './jobs.js';
import { toCsv } from './util/csv.js';
import { handleToolExport, canShareRole } from './routes/view-exports.js';
import { shareableTool } from './engines/view-share.js';
import { buildInput } from './tools/input.js';
import { runtimeKeyReady, keyToolkitOptions, createKey, createMasterKey, listKeys, ownedWorkspaces, parseSpendLimit, keysEnabled, composeKeyScopes, presetScopes, keyTemplate, updateKeyHarness } from './api/keys.js';
import './tools/index.js';
import { fmtLocal } from './time.js';
import { sanitizeHtml } from './crm/email-builder.js'; // W1.5: cleanHtml for rich text fields
import { isNative } from './native.js'; // 262: the RankHub iPhone app (user agent RankHubApp/x)
import { showPrices, priceHint, priceText, plainPrices, scrubPrices, fmtUsd } from './simple/prices.js';
import { fieldMoneyNet } from './field/money-scrub.js';
import { photoAlbumsPage } from './field/photo-albums.js';
import { jobParamGate, canSeeJob } from './field/job-access.js'; // BUG-002: assigned-only roles
import * as booksAlerts from './books/alerts.js'; // Books Alerts badge on the Books nav (2026-10-08)
import { mountRankHubBigDeployPacks } from './wire-in/mount-all-packs.js'; // One-Big-Deploy bundle (owner-approved Dec 8, 2026): canvassing UI, Clay Final 20 hub, Beattyville forms
import { mountNextWave5Pack } from './next-wave/mount-5pack.js'; // Next-Wave 5-Pack (migrations 642-645): diligence room, pricebook GBB, PM owner statements + ship-dark screening, Clay facility pack, iOS Build 5 bootstrap
import { mountPackD, renderVerticalLanding } from './launch/mount-pack-d.js'; // Pack D (migrations 680-689): Vertical Agent launch buildables, ship dark
import { mountPackF } from './proposals/mount-pack-f.js'; // Pack F (migrations 695-699): Proposal Covers system, owner settings left empty
import { mountV1GrandFinale } from './v1/mount-grand-finale.js'; // Grand Finale (migrations 646-649): onboarding, ship-dark integration hub, domain cutover, iOS build 5 spec, owner morning brief
import { mountPackE } from './stack/mount-pack-e.js'; // Pack E (migration 690): HTMX partials + offline sync outbox, ship dark
import { mountPackG } from './facility/mount-pack-g.js'; // Pack G (migration 700): facility pages for any building, two-key rule in code
import { mountPackH } from './crr2048/mount-pack-h.js'; // Pack H (migration 705): CRR 2048 concepts, CRR_2048_LIVE_ENABLED=false
import { mountPackI } from './ops/mount-pack-i.js'; // Pack I (migrations 710-712): SEO action queue, link repository, EOS scorecards
import { mountPackB } from './future/mount-pack-b.js'; // Pack B (migrations 660-662): Future Register lanes, "Can't make" parked-row guard, ship dark
import { mountPackA } from './parity/mount-pack-a.js'; // Pack A (migrations 650-653): Bluebeam takeoff, Jobber hub, GHL/JN/Cotality parity lanes, ship dark
import { createMariaDBPackAStore } from './parity/pack-a-store.js';
import { mountPackC } from './seo/mount-pack-c.js'; // Pack C (migrations 670-672): AI SEO real-data engine, baseline-before-build, ship dark
import { mountRankHubFlows } from './routes/flows-plugin.js'; // RankHub Flows (PR #788, migration 725): n8n-parity workflow engine, ship dark behind RANKHUB_FLOWS
import { mountAgentLibrary } from './routes/agent-library-plugin.js'; // Agent Library v1 (migration 830): saveable agent packages + hires, ship dark behind AGENT_LIBRARY
import { createRankHubSpineAdapters } from './flows/rankhub-adapters.js'; // Flows spine adapters: rankhub.* nodes execute on the real CRM/Field spines instead of draft_simulated
import { mountCompanyCamPro } from './routes/companycam-pro-plugin.js'; // CompanyCam Pro (migrations 734-735): field photo system, ship dark behind COMPANYCAM_PRO
import { companyCamPlusPlugin } from './routes/companycam-plus-plugin.js'; // CompanyCam Plus: ship dark behind FIELD_COMPANYCAM_PLUS (was never registered — crawl batch 6, Dec 20, 2026)
import { platformOperator } from './launch/platform-operator.js';
import { mountPhoneRunbook } from './launch/phone-runbook.js';
import { directOwner, mountFeaturePanel, shellForProject } from './launch/feature-panel.js';
import { registerGuardedRosShellHooks } from './ros/ros-shell-guarded.js';
import { ownerDirectory } from './ros/strategy-navigation.js';
import { resolveLearnLinks } from './ros/learn-links.js';
import { learningTools } from './learn/navigation.js';
import { mountLearn } from './learn/routes.js';
import { mountJourney } from './ros/business-journey-routes.js';
import { mountLaunchStudio } from './ros/launch-routes.js';
import { mountOneWaveClosure } from './closure/mount-one-wave-closure.js';
import { closureAccess } from './closure/request-scope.js';
import { registerStrategyResourceRoutes } from './ros/strategy-resources-plugin.js';
import { registerEmailWizardRoutes } from './ros/email-wizard-plugin.js';
import { registerHarnessPackagingRoutes } from './ros/harness-packaging-plugin.js';
import { registerReferralRosRoutes } from './ros/referral-plugin.js';
import { registerFieldSeo2029RosRoutes } from './ros/field-seo-2029-plugin.js';
import { registerProsProfileRoutes } from './ros/pros-profiles-plugin.js';
import { registerApiMcpSettingsRoutes } from './ros/api-mcp-settings-plugin.js';
import { listWorkspaceProfiles, saveProjectProfile } from './profiles.js';
import { planCatalog as harnessPlanCatalog, entitlementsFor as harnessEntitlementsFor } from './harness/entitlements.js';
import { workspaceActivity as harnessWorkspaceActivity } from './harness/activity.js';
import { registerHarnessSettingsRoutes, registerHarnessSettingsClassicRoutes } from './ros/harness-settings-plugin.js';
import { registerHarnessCustodyRosRoutes, registerHarnessCustodyClassicRoutes } from './ros/harness-custody-plugin.js'; // Harness Stage 9 (HARNESS_CUSTODY_EXPORT, default off)
import { registerHarnessWorklogRosRoutes, registerHarnessWorklogClassicRoutes } from './ros/harness-worklog-plugin.js'; // Harness Wave 2 (HARNESS_WORKLOG, default off)
import { registerHarnessSpineRosRoutes, registerHarnessSpineClassicRoutes } from './ros/harness-spine-plugin.js'; // G-09 (HARNESS_SPINE, default off)
import { registerHarnessPolicyRosRoutes, registerHarnessPolicyClassicRoutes } from './ros/harness-policy-plugin.js'; // Harness Wave 3 (HARNESS_POLICY, default off)
import { registerHarnessSopsRosRoutes, registerHarnessSopsClassicRoutes } from './ros/harness-sops-plugin.js'; // Harness Wave 5 (HARNESS_SOPS, default off)
import { registerHarnessBrainRosRoutes, registerHarnessBrainClassicRoutes } from './ros/harness-brain-plugin.js'; // Harness Wave 6 (HARNESS_BRAIN, default off)
import { registerHarnessCustomToolsRosRoutes, registerHarnessCustomToolsClassicRoutes } from './ros/harness-custom-tools-plugin.js'; // Harness Wave 8a (HARNESS_CUSTOM_TOOLS, default off)
import { registerHarnessTabRosRoutes, registerHarnessTabClassicRoutes } from './ros/harness-tab-plugin.js'; // Harness Tab (HARNESS_TAB, default off)
import { registerHarnessSeatsRosRoutes, registerHarnessSeatsClassicRoutes } from './ros/harness-seats-plugin.js'; // Harness Wave 8c (HARNESS_SEATS, default off)
import { registerHarnessBridgeRosRoutes, registerHarnessBridgeClassicRoutes } from './ros/harness-bridge-plugin.js'; // Portable Agent Bridge & BYO-AI Connection Kit (HARNESS_BRIEF, default off)
import { registerNetLifeRosRoutes, registerNetLifeClassicRoutes } from './ros/net-life-plugin.js'; // Net Life Stage NL-A (NET_LIFE, default off)
import { registerSitesRosRoutes, registerSitesClassicRoutes } from './ros/sites-plugin.js'; // Website Builder WB-2 (WEBSITE_BUILDER, default off)
import { registerMerchRoutes } from './ros/merch-plugin.js';
import { registerShelfRoutes } from './ros/shelf-plugin.js';
import { readStrategyResources } from "./ros/strategy-resources.js";
import { mountCompanies } from './ros/company-routes.js';
import { mountTerritoryBoard } from './ros/territory-routes.js';
import { mountMarketBenchmark } from './ros/market-benchmark.js';
import { registerRosAllRoutes } from './ros/index.js'; // ROS v11 full suite (Drive v11 drop): 58 endpoints, ship dark behind ROS_FULL_SUITE
import { registerRealtySales } from './ros/realty-routes.js';
import { mountInstall } from './routes/install.js';
import { mountInstallments } from './pm/installment-routes.js';
import { mountRentComparison } from './pm/rent-comparison-routes.js';
import { mountTrust } from './pm/trust-routes.js';
import { mountSanctions } from './pm/sanctions.js';
import { mountApplications } from './pm/applications-routes.js';
import { mountAssociation } from './pm/association-routes.js';
import { mountAmenities } from './pm/amenities-routes.js';
import { mountRecoveries } from './pm/recoveries-routes.js';
import { mountBeds } from './pm/beds-routes.js';
import { mountLeasingDesk } from './pm/leasing-desk.js';
import { mountRepairDesk } from './pm/repair-desk.js';
import { mountResidentInbox } from './pm/resident-inbox-routes.js';
import { mountDistributions } from './pm/distributions-routes.js';
import { mountFeePlans } from './pm/fee-plans-routes.js';
import { mountEquipment } from './pm/equipment-routes.js';
import { mountLeaseFolders } from './pm/lease-folders-routes.js';
import { mountOrganizer } from './pm/organizer-routes.js';
import { mountForecast } from './pm/forecast-routes.js';
import { mountPackets } from './pm/packets-routes.js';
import { mountRenewalDesk } from './pm/renewal-desk-routes.js';
import { mountVendors } from './pm/vendors-routes.js';
import { mountMoves } from './pm/moves-routes.js';
import { mountCollections } from './pm/collections-routes.js';
import { mountListings } from './pm/listings.js';
import { mountSignatures } from './pm/signatures-routes.js';
import { mountPropertyLedger } from './pm/property-ledger.js';
import { mountBankFeed } from './pm/bank-feed-routes.js';
import { mountYearEnd } from './pm/year-end-routes.js';
import { mountFieldNotes } from './pm/field-notes-routes.js';
import { mountLeasingCalls } from './pm/leasing-calls-routes.js';
import { mountIntegrations } from './pm/integrations.js';
import { mountPmOperations } from './pm/operations-routes.js';
import { mountRentReview } from './pm/rent-review-routes.js';
import { mountWebsiteHealth } from './ros/website-health-routes.js';
import { mountProductionReview } from './field/production-review-routes.js';
import { mountFence } from './field/fence-routes.js';
import { mountHiring } from './ros/hiring-routes.js';
import { mountConciergeReferrals } from './ros/concierge-referral-routes.js';
import { mountOffice } from './ros/office-routes.js';
import { createRosStoreAdapter } from './ros/ros-store-adapter.js'; // ROS v11 store adapter (PR #798): the store.* bridge the suite plugins call
import { mountWeekly } from './ros/weekly-routes.js';
import { installRosRequestScope } from './ros/ros-request-scope.js';
import { rosLinkKeeperHook } from './ros/ros-native-links.js'; // native ROS screens never link into a Classic twin
import { areaDecision } from './crm/pay-perm-w61.js';
import { createMariaDBPackCStore } from './seo/pack-c-store.js';
import { createMariaDBPackBStore } from './future/pack-b-store.js'; // Pack B MariaDB store (migrations 660-662 tables)
import { buildIntegrationReadinessMatrix } from './integrations/adapter-hub.js';
import { auditDomainCutover, guestHome } from './platform/domain-cutover.js';
import { ownedProject } from './connections.js';
import { can as teamCan, permissionsFor } from './field/team.js'; // team permission check (security.js already owns the name `can` here)

// Request-log URL redactor: drops the query string and masks every bearer token that sits in a public path, so a log line
// never carries a working link. Covers magic links, list/map-rank/report shares and every public token family:
// /g /s /r (photo shares), /sign (doc signing), /p (proposals), /c (change orders), /ics (calendar feed), /b (booking),
// /d (documents), /f (forms), /u (unsubscribe), /w (widgets), /o (open pixel), /hooks/in (inbound webhooks, JN-223) and
// /l (trigger links). Any other path segment of 32+ hex characters (the shape of every token we mint) is masked too, so
// a token route added later cannot leak through a missed prefix.
const PUBLIC_TOKEN_PATH = /(\/auth\/magic\/|\/devices\/open\/|\/share\/(?:list|map-rank|site-audit|view|bid|tour|owner|tenant|showing|vacancy|application|vendor|lease-sign|rental-feed)\/|\/settings\/export\/download\/|\/reports\/share\/|\/hooks\/(?:in|social)\/|\/api\/v1\/field\/upload\/|^\/(?:[abcdfgloqprsuw]|sign|ics|estimate|wc|cd|affiliate|prefs|vs|resub|dl)\/)[^/]+/;
const HEX_TOKEN_SEGMENT = /\/[A-Fa-f0-9]{32,}(?=[/.]|$)/g;
export function redactUrl(url) {
  return url == null ? url : String(url).split('?')[0].split('#')[0].replace(PUBLIC_TOKEN_PATH, '$1[redacted]').replace(HEX_TOKEN_SEGMENT, '/[redacted]');
}

export function homepageHeadCode(origin = config.appUrl) {
  const base = String(origin || '').replace(/\/$/, '');
  const description = 'RankHub — the open-source business operating system for jobs, CRM and books. AGPL-3.0, free to self-host, or hosted for $37/mo.';
  const title = 'RankHub — Turn your files into your own brain';
  const escAttr = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const schema = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'RankHub',
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    url: `${base}/`,
    license: 'https://www.gnu.org/licenses/agpl-3.0.html',
    description,
    offers: [
      { '@type': 'Offer', price: '0', priceCurrency: 'USD', description: 'Self-hosted under AGPL-3.0' },
      { '@type': 'Offer', price: '37', priceCurrency: 'USD', description: 'Hosted, per workspace per month' },
    ],
  }).replace(/</g, '\\u003c');
  return [
    `<meta name="description" content="${escAttr(description)}">`,
    `<meta property="og:title" content="${escAttr(title)}">`,
    `<meta property="og:description" content="${escAttr(description)}">`,
    '<meta property="og:type" content="website">',
    `<meta property="og:url" content="${escAttr(`${base}/`)}">`,
    `<script type="application/ld+json">${schema}</script>`,
  ].join('\n');
}

export async function buildApp({ logger = true } = {}) {
  if (config.crm.twilioEnabled && config.crm.voiceBridge) (await import('./ai/twilio-voice.js')).registerTwilioVoiceBridge();
  const logging = logger === false ? false : { ...(typeof logger === 'object' ? logger : {}), serializers: { req: req => ({ method: req.method, url: redactUrl(req.url), remoteAddress: req.ip }) } };
  const app = Fastify({ logger: logging, trustProxy: config.trustProxy || false, bodyLimit: 2 * 1024 * 1024, maxParamLength: 400 /* plan upload link: a signed token is about 160 characters */ });
  registerHarnessSettingsClassicRoutes(app); // Harness Wave 1 (HARNESS_BRIEF, default off): Classic /harness/constitution (404s while off)
  registerHarnessCustodyClassicRoutes(app); // Harness Stage 9 (HARNESS_CUSTODY_EXPORT, default off): Classic /harness/custody-export (404s while off)
  registerHarnessWorklogClassicRoutes(app); // Harness Wave 2 (HARNESS_WORKLOG, default off): Classic /harness/work-log (404s while off)
  registerHarnessSpineClassicRoutes(app); // G-09 (HARNESS_SPINE, default off): Classic /harness/spine (404s while off)
  registerHarnessPolicyClassicRoutes(app); // Harness Wave 3 (HARNESS_POLICY, default off): Classic /harness/ai-permissions + /harness/approvals (404s while off)
  registerHarnessSopsClassicRoutes(app); // Harness Wave 5 (HARNESS_SOPS, default off): Classic /harness/sops (404s while off)
  registerHarnessBrainClassicRoutes(app); // Harness Wave 6 (HARNESS_BRAIN, default off): Classic /harness/brain (404s while off)
  registerHarnessCustomToolsClassicRoutes(app); // Harness Wave 8a (HARNESS_CUSTOM_TOOLS, default off): Classic /harness/custom-tools (404s while off)
  registerHarnessTabClassicRoutes(app); // Harness Tab (HARNESS_TAB, default off): Classic /harness — the unified Harness home (404s while off)
  registerHarnessSeatsClassicRoutes(app); // Harness Wave 8c (HARNESS_SEATS, default off): Classic /harness/seat — the seat's own settings page (404s while off)
  registerHarnessBridgeClassicRoutes(app); // Portable Agent Bridge & BYO-AI Kit (HARNESS_BRIEF, default off): Classic /harness/bridge (404s while off)
  registerNetLifeClassicRoutes(app); // Net Life NL-A (NET_LIFE, default off): Classic /net-life — the seat's own personal layer (404s while off)
  registerSitesClassicRoutes(app); // Website Builder WB-2 (WEBSITE_BUILDER, default off): Classic /sites + public /site/<slug> (404s while off)
  app.addHook('onRoute', route => {
    const original = route.handler;
    // withContext is async, so the wrapper always returns a promise. A sync handler that sends later (e.g.
    // @fastify/static streaming a file) returns undefined; resolve with `reply` so Fastify waits for its send
    // instead of answering 200 with an empty body.
    const sendsLater = original.constructor.name !== 'AsyncFunction';
    route.handler = async function (req, reply) {
      // Reconciled scoping semantics (Dec 19): only a well-formed digit id is
      // pre-resolved into the request context. A malformed project value
      // (decimal, signed, non-numeric) is NOT resolved here — passing it to
      // ownedProject would throw a bare 404 before dispatch can refuse it
      // with the contract's 400 invalid_project_parameter. Malformed values
      // fall through with a null context project and dispatch classifies
      // them; a well-formed id that is not in this workspace still 404s from
      // ownedProject, exactly like an unknown project= id at dispatch.
      // Dec 23, 2026: that 404 rule is for EXPLICIT ids. A project id that
      // comes only from the rh_project cookie is a remembered preference, not
      // a request: when it has gone stale (the project was deleted from
      // another session or device; the cookie lives a year) it must not 404
      // the whole request in hydrateScope — drop it here and let the context
      // fall back to the workspace's first owned project, the same heal
      // syncLoginProjectCookie applies at login and resolvePackProject
      // applies to the pack scope below.
      const explicitProject = req.body?.project || req.query?.project;
      const rawProject = explicitProject || req.cookies?.rh_project;
      let contextProjectId = /^\d+$/.test(String(rawProject ?? '')) ? Number(rawProject) : null;
      if (contextProjectId != null && !explicitProject && req.auth?.workspace?.id) {
        const own = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [contextProjectId, req.auth.workspace.id]).catch(() => null);
        if (!own) contextProjectId = null;
      }
      return withContext({ workspaceId: req.auth?.workspace.id, projectId: contextProjectId, allowPaid: req.method === 'POST' && can(req.auth, 'run') && req.query.share_view !== '1', priceAuth: req.auth }, () => original.call(this, req, reply))
        .then((r) => (r === undefined && sendsLater ? reply : r))
        .catch((e) => {
          // B5 (CEO audit F13): the pre-resolution above throws ownedProject's
          // bare 404 for a well-formed id outside this workspace, and Fastify's
          // default handler rendered it as the raw {statusCode, error:
          // 'Not Found'} body — the leak the audit captured on the MCP/REST
          // surface. API and MCP callers get the one structured scoping shape,
          // identical to dispatch's own unknown_project; page routes keep the
          // ordinary 404 behavior.
          if (e?.statusCode === 404 && e?.message === 'Project not found' && contextProjectId != null
            && (req.url.startsWith('/api/') || req.url.startsWith('/mcp'))) {
            return reply.code(404).send({ error: 'unknown_project', message: `Project ${contextProjectId} is not in this workspace.` });
          }
          throw e;
        });
    };
  });

  // Every route as registered (method + url pattern). The API lists the POST form actions from it.
  const routeTable = [];
  app.addHook('onRoute', (r) => { for (const m of [].concat(r.method)) routeTable.push({ method: m, url: r.url }); });
  app.decorate('routeTable', routeTable);

  await app.register(fastifyCookie, { secret: config.sessionSecret || 'dev-cookie-secret' });
  await app.register(fastifyFormbody);
  (await import('./routes/sites-public.js')).installHostRouting(app); // GHL lane 11: a verified custom domain serves its site before any app route or session hook
  (await import('./routes/facility-public.js')).installBeattyvilleHostRouting(app); // Beattyville pilot: facility.example.com serves the two-key facility page before any app route or session hook
  // ---- documents lane (2026-10-04): multipart uploads become plain fields + { upload, filename, mimetype, buffer } on req.body ----
  // Integration 2026-10-04: ONE root registration, plain parser (a second registration in a child scope throws
  // FST_ERR_DEC_ALREADY_PRESENT). A preValidation hook, which runs before the CSRF/auth preHandler, buffers the parts
  // into req.body exactly as attachFieldsToBody did; the photo upload streams instead (route config rawMultipart).
  const multipartFiles = await import('./field/files.js');
  const planUploadLink = await import('./routes/plan-upload-link.js'); // plan-api-access: /api/v1/field/upload/<token>, gate + routes
  await app.register(fastifyMultipart, multipartFiles.multipartRootOptions());
  // repair-11 (2026-10-07): this hook ran before the login preHandler, so an anonymous POST to a Field path made the
  // server read up to 10 x 25 MB into memory before answering 401. A multipart body on a non-public path is now read
  // only for a signed-in session; otherwise the request is drained and refused first. (The photo route streams
  // itself, behind the same login check; its project/permission pre-check is in src/routes/field-photos.js.)
  app.addHook('preValidation', async (req, reply) => {
    // plan-api-access: the signed upload link is a public path; its token is checked (signature, expiry, rate, issuing user) before a
    // body byte is read. A refused link is drained and answered here.
    if (await planUploadLink.planUploadGate(req, reply, multipartFiles.drainRequest)) return reply;
    // GHL parity W5.6 (D-A1-056): the share-link upload is checked (address, token, length, rate) before any body byte is read. CRM_MEDIA_LIBRARY only.
    if (config.crm.mediaLibrary && (await (await import('./routes/media-library.js')).mediaUploadGate(req, reply, multipartFiles.drainRequest))) return reply;
    if (typeof req.isMultipart === 'function' && req.isMultipart() && !req.routeOptions?.config?.rawMultipart && !isPublicPath(String(req.url || '').split('?')[0])) {
      req.auth = req.auth || await currentUser(req).catch(() => null);
      if (!req.auth) {
        multipartFiles.drainRequest(req);
        if (wantsJson(req)) return reply.code(401).send({ error: 'authentication_required' });
        return reply.redirect(`/login?next=${encodeURIComponent(safeRedirect(req.url))}`);
      }
      // plan-api-access: the REST plan upload needs a key with the write scope (the preHandler would say so only after the file was read).
      if (/^\/api\/v1\/field\/jobs\/\d+\/documents$/.test(String(req.url || '').split('?')[0]) && !can(req.auth, 'write')) {
        multipartFiles.drainRequest(req);
        return reply.code(403).send({ error: 'permission_denied' });
      }
    }
    if (req.planUpload) { // the signed upload link: a refusal while reading the body is the link's own page or JSON, not Fastify's error
      try { return await multipartFiles.bufferMultipart(req); } catch (e) { if (Number(e?.statusCode) >= 400 && Number(e.statusCode) < 500) return planUploadLink.refuseBuffered(req, reply, e); throw e; }
    }
    return multipartFiles.bufferMultipart(req);
  });
  // ---- end documents lane ----
  await app.register(fastifyStatic, { root: path.join(config.root, 'public'), prefix: '/static/', maxAge: '1d',
    // The Field service worker lives in /static/ but controls /field/.
    // fix-static-cachebust (2026-10-06): pages ask for /static/x?v=<ASSET_VERSION> (src/assets.js), so a versioned URL
    // never changes and may be cached for a week, immutable. An unversioned one (an ES module's relative import, a page
    // cached before this fix) is revalidated every time (ETag/Last-Modified, a cheap 304) instead of running a day-old copy.
    setHeaders: (res, filePath) => {
      // Immutable only for THIS process's version: a ?v=<other> URL (a page from the previous or next deploy, mid-rollout)
      // must not pin today's bytes under another deploy's URL for a week.
      res.header('Cache-Control', String(res.request?.query?.v ?? '') === ASSET_VERSION ? 'public, max-age=604800, immutable' : 'no-cache');
      if (filePath.endsWith('.webmanifest')) res.header('Content-Type', 'application/manifest+json; charset=utf-8');
      if (filePath.endsWith('sw.js')) { res.header('Service-Worker-Allowed', '/field/'); res.header('Cache-Control', 'no-cache'); }
    } });
  await app.register(fastifyView, {
    engine: { ejs },
    root: path.join(config.root, 'views'),
    defaultContext: {
      appName: config.appName,
      // Public chrome flip (Dec 23, 2026): layout-public presents productName
      // (the launched brand) whenever appName is still internalAppName (the
      // internal default). Signed-in layouts keep appName untouched.
      productName: PRODUCT_NAME,
      internalAppName: config.appName,
      appUrl: config.appUrl,
      toolkits: TOOLKITS,
      settingsPages: SETTINGS_PAGES,
      locations: LOCATIONS,
      locationName,
      toolPath,
      fmt,
      fmtLocal,
      showPrices,
      priceHint,
      priceText,
      plainPrices,
      icon,
      toolkitIcons: TOOLKIT_ICONS,
      appHome,
      mobileNav,
      classicToolVisible,
      classicToolkits,
      classicWorkflows,
      automationsTab,
      harnessTab,
      flowsEnabled: config.flows.enabled,
      companycamProEnabled: !!config.companycamPro?.enabled,
      canUseNotes,
      APPS,
      cleanHtml: (v) => sanitizeHtml(v, { maxLength: 20000 }), // W1.5 D-A1-071: a rich text field is cleaned again every time it is shown
      asset, // fix-static-cachebust: <script src="<%= asset('/static/x.js') %>">
      assetVersion: ASSET_VERSION,
      tr: i18nIdentity, lang: 'en', // W1.7 D-A1-101: reply.page swaps in the person's language
      i18nEs: !!config.i18nEs, // I18N_ES: the language switcher renders only while the flag is on
    },
  });

  // ---------- helpers ----------
  // App pages use the shell layout; public pages pass layout-public explicitly.
  // `app` picks the skin (seo / crm / field). Toolkit pages set it; other pages (settings, billing, account)
  // keep the last one from the rh_app cookie. Unknown or tampered values fall back to seo.
  function appForRequest(req) {
    const currentPath = String(req.url || '').split('?')[0];
    const remembered = APPS.includes(req.cookies?.rh_app) ? req.cookies.rh_app : 'seo';
    return { currentPath, remembered, current: appOf(currentPath, remembered) };
  }
  app.decorateReply('page', async function (view, data) {
    const { currentPath, remembered, current } = appForRequest(this.request);
    const first = currentPath.split('/').filter(Boolean)[0]?.toLowerCase();
    if (first && findToolkit(first) && current !== remembered) this.setCookie('rh_app', current, { path: '/', sameSite: 'lax', maxAge: 365 * 86400 });
    const uiMode = this.request.auth?.user?.ui_mode === 'advanced' ? 'advanced' : 'simple';
    // currentUrl keeps the query string so the Simple | Advanced switch returns to the same view (tab, project, filters).
    const currentUrl = String(this.request.url || currentPath);
    const lang = this.request.lang || 'en';
    // Lane I (D-A1-036, flag crm.labelsEverywhere): a handler may pass labelMap (standard word -> the workspace's word); it is applied before translating.
    const baseTr = translator(lang); const lmap = data && data.labelMap && Object.keys(data.labelMap).length ? data.labelMap : null;
    const trL = lmap ? (s, ...rest) => baseTr(Object.prototype.hasOwnProperty.call(lmap, s) ? lmap[s] : s, ...rest) : baseTr;
    // Eligible people open non-embed pages (including internal Notes) inside the ROS app shell.
    const libView = resolveUiView(this.request.uiPrefs, this.request.uiLibraryMode);
    const inAppShell = libView === 'app' && !(data && data.embed);
    const isInternal = this.request.auth?.workspace?.plan === 'internal';
    const library = inAppShell ? libraryModel({ prefs: this.request.uiPrefs, entitledApps: this.request.apps, access: this.request.ros?.access, isInternal }) : null;
    // ux-55yo Defect #4 (same remap as routes/library.js shell()): on tool pages in the app
    // shell the dock Today/Jobs must point at the ROS app pages, not Classic /field/home —
    // without this, Today from e.g. /field/estimates bounced to Classic (Dec 8 live recheck).
    if (library) {
      const dockFix = normalizeRosDockLinks(library.dock.map((a) => ({ label: a.name, href: a.route })));
      library.dock = library.dock.map((a, i) => {
        const base = { ...a, route: dockFix[i]?.href || a.route };
        return base.id === 'field' ? base : swapNativeApp(base);
      });
    }
    const libraryApp = library && toolForPath(currentPath, library.allApps);
    const home = libraryApp && destinationById(destinationOf(libraryApp).destination);
    const libraryArea = home && { id: home.id, title: home.name, route: '/library/app/' + home.id };
    const relatedWorkflows = libraryApp
      ? library.workflows.filter((workflow) => workflow.actions.some((item) => item.id === libraryApp.id))
      : [];
    let classicContext = {};
    if (!data?.embed && this.request.auth?.workspace) {
      const projects = Array.isArray(data?.projects) && data.projects.length
        ? data.projects : await projectsFor(this.request).catch(() => []);
      const project = data?.project ?? pickProject(this.request, projects);
      const trainingTools = inAppShell || !project?.id ? []
        : learningTools(await resolveLearnLinks(this.request,project.id));
      const ownerTools = trainingTools.length && !this.request.packScope ? ownerDirectory(this.request,project.id) : [];
      classicContext = { trainingTools, ownerTools, classicProjects: projects, classicProject: project, classicBrand: resolveProjectBrandKey(project) };
    }
    return this.view(view, {
      auth: this.request.auth, ...data, ...classicContext, lang, tr: trL, native: isNative(this.request),
      currentPath, currentUrl, app: current, apps: this.request.apps || new Set(), appLabels: APP_LABELS,
      appAvailable: (k) => !!findToolkit(k), uiMode, sendOn: !!config.crm?.sendEnabled,
      booksAlerts: booksAlerts.cachedCount, libView, libDock: library?.dock, libraryArea,
      rosAccess: this.request.ros?.access, relatedWorkflows, i18nEs: !!config.i18nEs,
    }, { layout: inAppShell ? 'layout-app.ejs' : 'layout.ejs' });
  });
  app.decorateRequest('auth', null);
  app.decorateRequest('uiLibraryMode', null);
  app.decorateRequest('uiPrefs', null);
  app.decorateRequest('ros', null);
  app.decorateRequest('lang', 'en'); // W1.7 D-A1-101: the language of the signed-in person (src/i18n.js)
  // Work-log actor for the route hooks below, shaped exactly like the dispatch
  // actor (src/api/tools.js): api_key_id is stored so the redactor blanks it to
  // [redacted] (the field name reads as a credential), and its readable twin
  // key_id carries the attribution the key-activity reads group by. Page reads
  // used to log only key_id, so an export showed no api_key_id for them at all.
  const routeActor = (req) => ({ workspace_id: req.auth.workspace?.id ?? null, user_id: req.auth.user?.id ?? null,
    api_key_id: req.auth.apiKeyId ?? null, kind: req.auth.kind || null,
    ...(req.auth.apiKeyId ? { key_id: req.auth.apiKeyId } : {}) });
  // Never include page parameters, response bodies or URLs in the audit log.
  app.addHook('onSend', async (req, reply, payload) => {
    // Directory pages use /:toolkit/:slug. Record the registered tool name
    // supplied by toolPage, never the raw path or the search string.
    const route = req.harnessDirectoryPage?.route || req.routeOptions?.url;
    // Battery Fail 1 (type 199): this hook used to fire only under the strict
    // runtime (HARNESS_RUNTIME, dark in production), so page-route reads wrote
    // zero work-log entries while dispatch reads logged. It now fires whenever
    // the work log itself is on — page reads log consistently with dispatch
    // reads, same redaction (registered route pattern only, never the query).
    if (!(config.harness.runtime || config.harness.worklog) || !req.auth?.workspace || req.method !== 'GET' ||
        !/^\/(?:(?:ros\/)?harness(?:[/-]|$)|ros\/(?:settings\/(?:custom-tools|brain|harness|ai-permissions|sops|plan)|work-log\/ai-activity)$)/.test(route || '') ||
        req.harnessPageLogged) return payload;
    req.harnessPageLogged = true;
    try {
      const project = Number(req.harnessDirectoryPage?.projectId ?? req.query?.project);
      const selected = Number.isSafeInteger(project) && project > 0
        ? await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',[req.auth.workspace.id,project]) : null;
      await writeRouteEntry({workspaceId:req.auth.workspace.id,projectId:selected?.id ?? null,tool:'harness/page',
        actor:routeActor(req),
        request:{route},response:{status:reply.statusCode},state:reply.statusCode >= 400 ? 'refused' : 'read',
        summary:'Harness page request',verified:{verified:[],not_checked:['Page delivery']}});
    } catch {
      // The strict runtime keeps its fail-closed posture (audit unavailable =
      // refuse). Under the plain work log the log is evidence about the read,
      // not a gate on it — exactly like dispatch, whose meter/log write never
      // breaks the caller's call — so the page is served and the failure is
      // reported in the server log instead of taking the page down.
      if (config.harness.runtime) {
        reply.code(503).type('text/plain').removeHeader('content-length');
        return 'Harness audit unavailable';
      }
      req.log?.warn('harness page work-log write failed; page served unlogged');
    }
    return payload;
  });
  app.addHook('preHandler', async (req, reply) => {
    req.auth = await currentUser(req).catch(() => null);
    if (config.harness.runtime && req.auth?.kind === 'api-key') {
      // Record discovery, MCP handshakes and refusals before HTTP/MCP processing.
      // Only a registered route pattern is safe here. A path can contain a credential.
      const route=req.routeOptions.url;
      const allowed=agentRoute(route);
      const ready=config.harness.keys && runtimeKeyReady(req.auth.apiKey) && !req.auth.master && !req.auth.oauth;
      if (!config.harness.worklog) return reply.code(503).send({error:'audit_unavailable'});
      try {
        await writeRouteEntry({workspaceId:req.auth.workspace.id,tool:'harness/transport',
          actor:routeActor(req),
          request:{method:req.method,route:allowed?route:'outside_runtime',internal:!!req.auth.internal},
          state:allowed&&ready?'intent':'refused',callCount:0,summary:'Authenticated AI request',
          verified:{verified:[],not_checked:['Tool outcome recorded separately']}});
      } catch {
        return reply.code(503).send({error:'audit_unavailable'});
      }
      if (!allowed) return reply.code(404).send({error:'unknown_route'});
      if (!ready) return reply.code(403).send({error:'runtime_key_required',
        message:'Create a workspace key in Harness with explicit tools and a monthly budget. Use zero for free operations.'});
    }
    // W1.7 D-A1-101: the language this person sees the app in (their own choice, else the workspace's, else English).
    req.lang = req.auth ? await q('SELECT u.language AS ul, w.language AS wl FROM users u JOIN workspaces w ON w.id = u.workspace_id WHERE u.id = ? AND u.workspace_id = ?', [req.auth.user.id, req.auth.workspace.id]).then((r) => languageFor(r[0]?.ul, r[0]?.wl)).catch(() => 'en') : 'en';
    if (req.auth && (config.crm?.i18nPageBodies || config.i18nEs) && req.url.startsWith('/ros/')) {
      reply.locals = { ...reply.locals, crewTr: crewTranslator(req.lang), crewSpanish: req.lang === 'es' };
    }
    // program P1: the enabled apps, once per request. A DB error here logs and falls back to the legacy / internal
    // bundle for this request instead of a 500.
    req.apps = req.auth ? await appsForRequest(req).catch((err) => {
      if (config.platformAdminUserIds.length) {
        // A plan fallback could bypass an active support suspension.
        req.log.warn({ err }, 'entitlements lookup failed; denying app access');
        return (req._rhApps = new Set());
      }
      req.log.warn({ err }, 'entitlements lookup failed; using the fallback bundle');
      return (req._rhApps = fallbackApps(req.auth.workspace?.plan));
    }) : new Set();
    req.uiLibraryMode = libraryMode(req.auth);
    req.uiPrefs = (req.uiLibraryMode && req.auth)
      ? await getUiPrefs(req.auth.workspace.id, req.auth.user.id).catch(() => null)
      : null;
    const session = req.auth?.kind === 'session' && !req.auth.internal && !req.auth.support && !req.auth.impersonator;
    const usesRos = req.url.split('?')[0].startsWith('/library') || resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app';
    if (req.uiLibraryMode && session && usesRos && !req.url.startsWith('/static/')) {
      req.ros = await rosContext(req.auth, { optionalAssignment: req.uiLibraryMode === 'global' });
    }
  });
  app.addHook('preHandler', async (req, reply) => {
    if (!req.ros || resolveUiView(req.uiPrefs, req.uiLibraryMode) !== 'app') return;
    const tool = toolForPath(req.url.split('?')[0]);
    const decision = toolGate({ access: req.ros.access, app: tool, method: req.method });
    if (decision === 'not-found') return reply.code(404).send('Not found');
    if (decision === 'view-only') return reply.code(403).send('View only');
  });
  // Platform IT Dashboard (migration 898): resolve the operator's platform session after
  // auth, and enforce L1 read-only at the server. While an L1 session is live the operator
  // may not write anywhere (exit the session to work) — the guard is a pre-handler hook, so
  // UI posts, /api/v1 calls and raw replays all hit the same 403. Flag off = never runs.
  app.addHook('preHandler', async (req, reply) => {
    if (!config.platformAdmin || !config.platformAdminUserIds.length) return;
    if (!req.cookies?.rh_platform) return;
    req.platformSession = await resolvePlatformSession(req).catch(() => null);
    if (!req.platformSession || Number(req.platformSession.level) !== 1) return;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const path = req.url.split('?')[0];
    if (/^\/platform-admin\/sessions\/\d+\/end$/.test(path) || path === '/platform-admin/kill-switch') return;
    await appendPlatformAudit({
      sessionId: req.platformSession.id, adminUserId: req.platformSession.admin_user_id,
      targetWorkspaceId: req.platformSession.target_workspace_id,
      action: 'write.blocked_read_only', detail: { method: req.method, route: req.routeOptions?.url || path },
    }).catch(() => {});
    return reply.code(403).send({ error: 'platform_read_only' });
  });
  // Two-console admin layer (migration 914): the forced-change wall. A person
  // whose password was reset (or who was flagged must-change) keeps a working
  // session ONLY for the change-password surface until they choose their own
  // password — enforced here, in middleware, for every route and both shells,
  // never as a login-page redirect a deep link could skip. API keys, device
  // tokens, impersonators and support visitors are not walled: the flag
  // belongs to the person's own browser sign-in, and borrowed access already
  // refuses the account surfaces (src/acting-as.js ACTING_BLOCKED).
  app.addHook('preHandler', async (req, reply) => {
    const auth = req.auth;
    if (!auth || auth.kind !== 'session' || auth.internal || auth.impersonator || auth.support) return;
    if (!auth.user?.must_change_at) return;
    const path = req.url.split('?')[0];
    if (path === '/account' || path === '/account/password' || path === '/account/two-factor' || path.startsWith('/account/two-factor/')
      || path === '/logout' || path === '/login' || path.startsWith('/static/')) return;
    if (wantsJson(req)) return reply.code(403).send({ error: 'password_change_required' });
    return reply.redirect('/account?must_change=1', 303);
  });
  // Persistent, server-rendered banner on every HTML page a platform session can reach.
  app.addHook('onSend', async (req, reply, payload) => {
    const s = req.platformSession;
    if (!s || typeof payload !== 'string') return payload;
    if (!String(reply.getHeader('content-type') || '').includes('text/html')) return payload;
    if (!payload.includes('</body>')) return payload;
    const banner = `<div style="position:sticky;top:0;z-index:9999;background:#b91c1c;color:#fff;padding:10px 14px;font:600 14px/1.4 system-ui">PLATFORM SESSION — operator in workspace ${s.target_workspace_id} — Level ${s.level} — reason: ${s.reason_code} — expires ${new Date(s.expires_at).toISOString()} — <a style="color:#fff;text-decoration:underline" href="/platform-admin">Exit via IT Dashboard</a></div>`;
    return payload.replace('</body>', banner + '</body>');
  });
  // lane 15 (304): white-label. A sub-account (or the agency itself) shows the agency's name and colours; a logged-out page on a
  // verified agency domain shows that agency's. The values were validated when saved (hex colours, https logo, plain text); the
  // lookup is cached for a minute and a failure just leaves the default look.
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.startsWith('/static/')) return;
    try {
      const b = req.auth ? await brandFor(req.auth.workspace.id) : await brandForHost(req.headers.host);
      if (b) reply.locals = { ...(reply.locals || {}), appName: b.brand_name || config.appName, brandStyle: brandCss(b), brand: b };
    } catch { /* default look */ }
  });
  // repair-04 (2026-10-07): a page opened with ?project=N, or a form posting project=N, makes N the remembered project
  // (rh_project), so a later link or redirect without the id (e.g. /seo/position-tracking after a keyword delete,
  // a report row link) stays on that business instead of falling back to the cookie's older choice. One query, only
  // when the two differ; an id outside the workspace is ignored.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.auth || (req.method === 'POST' && req.url.split('?')[0] === '/projects/select')) return;
    const want = Number(req.query?.project || req.body?.project || 0);
    if (!Number.isSafeInteger(want) || want <= 0 || Number(req.cookies?.rh_project || 0) === want) return;
    const own = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [want, req.auth.workspace.id]).catch(() => null);
    if (own) reply.setCookie('rh_project', String(want), { path: '/', sameSite: 'lax', maxAge: 365 * 86400 });
  });
  // ROS D4 (2026-12-07): the canonical 301 redirects from the D1 registry.
  // Runs before routing so retired URLs land on their canonical destination
  // (which then applies its own auth). /field/job?job=<id> stays live.
  // GUARD: 27 of the 29 registry sources are still live IA tool pages in the
  // shipped catalog (Account Register, Payments, Job, Photo, ...). The
  // registry read them as empty-state pickers; redirecting them away broke
  // 53 test files and would break the working product, so a redirect only
  // fires when no live tool owns the path. Today that leaves the genuine
  // fixes: /field/owner-approvals (was 404) and /settings (already shipped
  // as this same redirect). Retiring a live tool is a catalog decision, not
  // a wiring step — see the D4 mount report.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'GET') return;
    const pathname = req.url.split('?')[0];
    const target = resolveRosRedirect(pathname, req.query || {});
    if (!target) return;
    const [tk, slug] = pathname.split('/').filter(Boolean);
    if (tk && slug && findTool(tk, slug)) return;
    return reply.redirect(target, 301);
  });
  // D4 above already accounts for live tools and preserves the two existing aliases.
  registerGuardedRosShellHooks(app, {
    enabled: config.rosFullSuite.enabled && config.rosFullSuite.guardedShell,
    redirects: false,
    shouldRender: (req) => req.method === 'GET' && req.auth?.kind === 'session' && !!req.ros &&
      config.rosFullSuite.enabled && config.rosFullSuite.guardedShell &&
      resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app' && shellForProject(req),
  });
  installSecurity(app);
  installLiveEdit(app); // LIVE_EDIT: serves saved overrides to every visitor + the panel to owner sessions (no-op with the flag off)
  // 262 (iOS app, Ruling R9): pages for the RankHub app (user agent RankHubApp/x) render data-native and never a plan,
  // billing or buy link or page (App Review 3.1.1). reply.locals reaches reply.view() pages too (login, public layout).
  app.addHook('preHandler', async (req, reply) => {
    if (!isNative(req)) return;
    reply.locals = { ...(reply.locals || {}), native: true };
    const p = req.url.split('?')[0];
    if (p === '/signup') return reply.redirect('/login');
    if (req.method === 'GET' && (/^\/billing(\/|$)/.test(p) || p === '/settings/plan')) {
      return reply.page('errors/native-plan.ejs', { title: 'Plan', auth: req.auth, projects: [], project: null, embed: false });
    }
  });
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string' || !isNative(req) || !String(reply.getHeader('content-type') || '').includes('text/html')) return payload;
    return payload.replace(/<a\b[^>]*\bhref="\/(?:billing|settings\/plan)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi, '<span>$1</span>');
  });

  // ROS link keeper: native /ros/* HTML keeps every link that has a native twin inside ROS.
  app.addHook('onSend', rosLinkKeeperHook(() => Boolean(config.rosFullSuite?.enabled)));

  const requireAuth = async (req, reply) => {
    if (!req.auth) {
      if (wantsJson(req)) return reply.code(401).send({ error: 'authentication_required' });
      const next = encodeURIComponent(req.url);
      return reply.redirect(`/login?next=${next}`);
    }
  };

  // Migration 926: a hidden project leaves every business list (switchers, pickers, settings
  // surfaces) but stays addressable by id. Callers that RESOLVE an explicitly named project
  // (tool pages, field actions, keyword writes) pass includeHidden so a hidden project keeps
  // working exactly as before; list/display callers get the visible businesses only.
  async function projectsFor(req, { includeHidden = false } = {}) {
    return q(`SELECT id, name, domain, location_code, location_name, brand_key, hidden FROM projects WHERE workspace_id = ?${includeHidden ? '' : ' AND hidden = 0'} ORDER BY id`, [req.auth.workspace.id]);
  }

  function pickProject(req, projects) {
    const wanted = Number(req.query.project || req.cookies.rh_project || 0);
    return projects.find((p) => p.id === wanted) || projects[0] || null;
  }

  function embed(req) {
    return req.query.embed === '1' || req.cookies.rh_embed === '1';
  }

  // ---------- public ----------
  // BUG-072: the root manifest is the same public file as /static/manifest.webmanifest, with the manifest media type.
  // Answered at onRequest (before the session/CSRF hooks) because it is a static, public asset like /static/.
  app.addHook('onRequest', async (req, reply) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.url.split('?')[0] === '/manifest.webmanifest') {
      const body = await fs.promises.readFile(path.join(config.root, 'public', 'manifest.webmanifest'), 'utf8');
      return reply.header('Content-Type', 'application/manifest+json; charset=utf-8').header('Cache-Control', 'public, max-age=86400').header('X-Content-Type-Options', 'nosniff').send(body);
    }
  });
  // BUG-064: GET /reports/export/:id?format=html answered CSV; html now means the printable report view (format=pdf).
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET' && req.query?.format === 'html' && /^\/reports\/export\/\d+(?:\?|$)/.test(req.url)) return reply.redirect(req.url.replace(/([?&])format=html\b/, '$1format=pdf'));
  });
  app.get('/favicon.ico', async (req, reply) => reply.redirect('/static/favicon.svg'));

  mountInstall(app);
  app.get('/healthz', async (req, reply) => {
    let db = false;
    let migrations = null;
    let dbVersion = null;
    try {
      db = await ping();
      const r = await one('SELECT COUNT(*) AS n FROM schema_migrations');
      migrations = Number(r?.n ?? 0);
      dbVersion = await dbServerVersion();
    } catch (e) {
      db = false;
    }
    reply.code(db ? 200 : 503);
    const worker = db ? await runtimeStatus().catch(() => ({ healthy: false })) : null;
    const healthy = db && (process.env.REQUIRE_WORKER_HEALTH !== '1' || worker?.healthy);
    reply.code(healthy ? 200 : 503);
    const { commit, deployedAt } = buildInfo();
    // B2: `tools` is the canonical catalog count from toolCounts() (src/api/tools.js);
    // tool_counts carries the full breakdown so no surface invents its own number.
    const counts = toolCounts();
    // G-13: mcp_named is the advertised EXTERNAL surface — what a Bearer
    // api-key MCP client's tools/list actually returns under the current
    // flags (mcpNamedCount, src/api/mcp-catalog.js) — not the session
    // maximum, which is reported separately as mcp_named_session.
    return { ok: !!healthy, app: config.appName, version: process.env.npm_package_version || '0.1.0', commit, deployedAt, db, dbVersion, migrations, node: process.version, time: new Date().toISOString(), worker, jobs: db ? await jobStats().catch(() => null) : null, tools: counts.catalog, tool_counts: { ...counts, mcp_named: mcpNamedCount(), mcp_named_session: mcpNamedSessionCount() } };
  });

  app.get('/', async (req, reply) => {
    // App Library Phase 1: in App View the home is the library; Classic keeps /overview.
    if (req.auth) return reply.redirect(resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app' ? '/library' : '/overview');
    const home = await guestHome(req, config, isNative(req));
    if (home === 'landing') return renderVerticalLanding(req, reply);
    if (home === 'redirect') return reply.header('Cache-Control', 'private, no-store')
      .header('Vary', 'Cookie, Authorization, User-Agent').redirect('https://verticalagent.app/', 301);
    return reply.view('public/landing.ejs', { title: PRODUCT_NAME, pageHeadCode: homepageHeadCode(config.appUrl) }, { layout: 'layout-public.ejs' });
  });

  app.get('/login', async (req, reply) => {
    if (req.auth) return reply.redirect(resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app' ? '/library' : '/overview');
    return reply.view('public/login.ejs', { title: 'Sign in', error: null, next: safeRedirect(req.query.next, ''), sso: await (await import('./sso.js')).loginOptions() }, { layout: 'layout-public.ejs' });
  });

  async function syncLoginProjectCookie(req, reply, workspaceId) {
    const raw = req.cookies?.rh_project;
    if (raw == null || raw === '') return;
    const cookiePid = Number(raw);
    const own = Number.isSafeInteger(cookiePid) && cookiePid > 0
      ? await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [cookiePid, workspaceId]).catch(() => null)
      : null;
    if (!own) reply.setCookie('rh_project', '', { path: '/', sameSite: 'lax', maxAge: 0 });
  }

  // Day 1 (Dec 20, 2026): a brand-new tenant's first sign-in goes to the setup
  // wizard instead of a blank home. Narrow on purpose: owner/admin only, only
  // when the sign-in named no destination, and only when the workspace looks
  // untouched (no project at all, or one project with no jobs and no customers
  // and an unfinished wizard). Any doubt returns null -- the normal home -- so
  // established workspaces are never rerouted.
  async function firstRunSetupDest(user, req) {
    try {
      if (!['owner', 'admin'].includes(user.role)) return null;
      const wid = user.workspace_id;
      const projects = await q('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id', [wid]);
      if (projects.length > 1) return null;
      const base = resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app' ? '/ros/setup' : '/setup';
      if (!projects.length) return base + '/business';
      const pid = projects[0].id;
      const wiz = await one('SELECT completed_at, dismissed_at FROM onboarding_wizard WHERE workspace_id = ? AND project_id = ?', [wid, pid]);
      if (wiz && (wiz.completed_at || wiz.dismissed_at)) return null;
      const jobs = await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id = ? AND project_id = ?', [wid, pid]);
      const contacts = await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id = ? AND project_id = ?', [wid, pid]);
      if (Number(jobs?.n || 0) || Number(contacts?.n || 0)) return null;
      return base + '?project=' + pid;
    } catch { return null; }
  }

  app.post('/login', async (req, reply) => {
    // BQ-06 step two: the password was right and this account has two-factor on. The pending marker names the user;
    // the code (or a one-time recovery code) finishes the sign-in. Five minutes, ten tries per user per 15 minutes.
    if (req.body?.step === '2fa') {
      const pending = readPendingTwoFactor(req);
      const view2 = (code, error) => { reply.code(code); return reply.view('public/login.ejs', { title: 'Sign in', error, next: '', twoFactor: true }, { layout: 'layout-public.ejs' }); };
      if (!pending) return view2(401, 'That sign-in expired. Enter your email and password again.');
      if (!(await consumeRateLimit(`2fa:${pending.uid}`, { limit: 10, seconds: 900 }))) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Too many codes. Wait 15 minutes.' });
      const user = await one('SELECT * FROM users WHERE id = ?', [pending.uid]);
      if (!user || user.deactivated_at || Number(user.session_version || 0) !== Number(pending.sv) || Number(user.workspace_id) !== Number(pending.wid)) { clearPendingTwoFactor(reply); return view2(401, 'That sign-in expired. Enter your email and password again.'); }
      const res = await checkSecondFactor(user.id, String(req.body?.code || '').slice(0, 40));
      if (!res.ok) return view2(401, 'That code did not work. Use the newest code from your app, or a recovery code.');
      clearPendingTwoFactor(reply);
      await q('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
      setSessionCookie(reply, user, { mfa: true });
      await syncLoginProjectCookie(req, reply, user.workspace_id);
      if (!pending.next) { const dest = await firstRunSetupDest(user, req); if (dest) return reply.redirect(dest); }
      return reply.redirect(safeRedirect(pending.next));
    }
    const { email = '', password = '', next = '' } = req.body || {};
    const user = validEmail(String(email).trim()) ? await findUserByEmail(String(email).trim()) : null;
    if (!user || String(password).length > 1024 || !verifyPassword(String(password), user.password_hash)) {
      // migration 914: a failed sign-in is evidence an owner can read ("my tech
      // is locked out — why"), never a record of the password attempted.
      await recordSignInEvent({ email: String(email).trim(), userId: user?.id ?? null, workspaceId: user?.workspace_id ?? null, outcome: 'failed', reason: 'bad-credentials', ip: req.ip });
      reply.code(401);
      return reply.view('public/login.ejs', { title: 'Sign in', error: 'That email and password do not match.', next }, { layout: 'layout-public.ejs' });
    }
    // field-users-roles (096): a deactivated login is refused here and by every session check in src/auth.js.
    if (user.deactivated_at) {
      await recordSignInEvent({ email: user.email, userId: user.id, workspaceId: user.workspace_id, outcome: 'refused', reason: user.deleted_at ? 'account deleted' : 'account deactivated', ip: req.ip });
      reply.code(403);
      return reply.view('public/login.ejs', { title: 'Sign in', error: 'This login is deactivated. Ask the workspace owner to reactivate it.', next }, { layout: 'layout-public.ejs' });
    }
    // migration 914: a one-time reset credential lives for about an hour. Past
    // that it is refused even though it still matches, so a credential that was
    // never handed over cannot be used later.
    if (tempCredentialExpired(user)) {
      await recordSignInEvent({ email: user.email, userId: user.id, workspaceId: user.workspace_id, outcome: 'refused', reason: 'temporary credential expired', ip: req.ip });
      reply.code(403);
      return reply.view('public/login.ejs', { title: 'Sign in', error: 'That temporary password has expired. Ask the person who reset it for a new one.', next }, { layout: 'layout-public.ejs' });
    }
    if (user.totp_enabled_at) {
      setPendingTwoFactor(reply, user, next);
      return reply.view('public/login.ejs', { title: 'Sign in', error: null, next: '', twoFactor: true }, { layout: 'layout-public.ejs' });
    }
    await q('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
    setSessionCookie(reply, user);
    await syncLoginProjectCookie(req, reply, user.workspace_id);
    let dest = safeRedirect(next);
    if (!next) dest = (await firstRunSetupDest(user, req)) || dest;
    return reply.redirect(dest);
  });

  app.get('/signup', async (req, reply) => {
    if (req.auth) return reply.redirect(resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app' ? '/library' : '/overview');
    if (config.paidSignup) {
      const { signupStripeSettings } = await import('./signup-billing.js');
      if (signupStripeSettings()) {
        return reply.view('public/paid-signup.ejs', { title: 'Start hosted — $37/month', error: null, canceled: req.query.checkout === 'canceled', ref: String(req.query.ref || '').slice(0, 32) || null }, { layout: 'layout-public.ejs' });
      }
    }
    if (config.signupEnabled === false) {
      // Dec 20, 2026 (website Phase 0.4): while enrollment is by application,
      // /signup IS the hosted application — a working capture that stores
      // the lead, not the invitation-only dead end the site audit found.
      return reply.view('public/founding-apply.ejs', { title: 'Apply for hosted — $37/mo', error: null, sent: req.query.applied === '1', values: {} }, { layout: 'layout-public.ejs' });
    }
    return reply.view('public/signup.ejs', { title: 'Create account', closed: false, error: null }, { layout: 'layout-public.ejs' });
  });

  // Hosted application capture (Dec 20, 2026; copy updated Dec 22, 2026): stores the application as a
  // CRM contact + activity note on Project 28 (AI My Pros, the prospecting
  // project) with source 'founding-application'. No payment is taken and no
  // account is created — enrollment stays a human-reviewed application while
  // PAID_SIGNUP is dark.
  app.post('/founding/apply', async (req, reply) => {
    const view = (code, model) => { reply.code(code); return reply.view('public/founding-apply.ejs', { title: 'Apply for hosted — $37/mo', sent: false, values: {}, ...model }, { layout: 'layout-public.ejs' }); };
    if (!(await consumeRateLimit(`founding-apply:${req.ip}`, { limit: 5, seconds: 3600 }))) {
      return view(429, { error: 'Too many applications from this connection. Try again in an hour.' });
    }
    const b = req.body || {};
    const clean = (v, n) => String(v || '').trim().slice(0, n);
    const values = {
      name: clean(b.name, 120), business: clean(b.business, 160), email: clean(b.email, 200).toLowerCase(),
      phone: clean(b.phone, 40), trade: clean(b.trade, 80), area: clean(b.area, 120),
      tier: ['hosted', 'either'].includes(b.tier) ? b.tier : 'self', notes: clean(b.notes, 1000),
    };
    if (!values.name || !values.business || !validEmail(values.email) || !values.trade || !values.area) {
      return view(400, { error: 'Your name, business, a valid email, your trade and the area you serve are all required.', values });
    }
    const project = await one('SELECT id, workspace_id FROM projects WHERE id = 28').catch(() => null);
    if (!project) return view(503, { error: 'Applications are temporarily unavailable. Email support@verticalagent.app and we will take your application by hand.', values });
    const ins = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, source) VALUES (?,?,?,?,?,?,?)',
      // crm_contacts.phone is NOT NULL DEFAULT '' (migration 051): a phoneless
      // contact stores '' like every other CRM create path. `|| null` here made
      // the form's optional phone field a 500 (ER_BAD_NULL_ERROR) that lost the
      // application — fixed Dec 20, 2026; test/founding-apply.db.test.js pins it.
      [project.workspace_id, project.id, values.name, values.email, values.phone, values.business, 'founding-application']);
    const detail = [`Trade: ${values.trade}`, `Area: ${values.area}`, `Tier: ${values.tier}`, values.notes ? `Notes: ${values.notes}` : null].filter(Boolean).join(' · ').slice(0, 500);
    await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,?,?,?)',
      [project.workspace_id, project.id, 'founding.application', ins.insertId, detail]).catch(() => null);
    return reply.redirect('/signup?applied=1', 303);
  });

  app.post('/signup', async (req, reply) => {
    // Paid front door (Dec 20, 2026): while PAID_SIGNUP is on, /signup is the rental
    // checkout only -- a post without a tier never falls through to a free account.
    // (Dec 22, 2026: the paid tier is hosted $37/mo; self-hosting is free/open source.)
    if (config.paidSignup && !(typeof req.body?.tier === 'string' && req.body.tier)) {
      const { signupStripeSettings } = await import('./signup-billing.js');
      const ready = !!signupStripeSettings();
      reply.code(ready ? 400 : 503);
      return reply.view('public/paid-signup.ejs', { title: 'Start hosted — $37/month', error: ready ? 'Pick the hosted tier to start.' : 'Paid signup is not available yet.', canceled: false, ref: String(req.body?.ref || '').slice(0, 32) || null }, { layout: 'layout-public.ejs' });
    }
    if (config.paidSignup && req.body && typeof req.body.tier === 'string' && req.body.tier) {
      const { createSignupCheckout, signupStripeSettings } = await import('./signup-billing.js');
      const { BillingError } = await import('./stripe-billing.js');
      const settings = signupStripeSettings();
      if (!settings) { reply.code(503); return reply.view('public/paid-signup.ejs', { title: 'Start hosted — $37/month', error: 'Paid signup is not available yet.', canceled: false, ref: String(req.body?.ref || '').slice(0, 32) || null }, { layout: 'layout-public.ejs' }); }
      try {
        const result = await createSignupCheckout(req.body, settings);
        if (result.waitlist) return reply.view('public/paid-signup.ejs', { title: 'Start hosted — $37/month', error: null, waitlist: true, canceled: false, ref: String(req.body?.ref || '').slice(0, 32) || null }, { layout: 'layout-public.ejs' });
        return reply.redirect(result.url, 303);
      } catch (e) {
        if (!(e instanceof BillingError)) throw e;
        reply.code(e.status);
        return reply.view('public/paid-signup.ejs', { title: 'Start hosted — $37/month', error: e.message, canceled: false, ref: String(req.body?.ref || '').slice(0, 32) || null }, { layout: 'layout-public.ejs' });
      }
    }
    if (config.signupEnabled === false) return reply.code(403).send({ error: 'signup_closed', message: 'New accounts are currently invitation only.' });
    const { email = '', password = '', name = '', workspace = '' } = req.body || {};
    const e = String(email).trim().toLowerCase();
    if (!validEmail(e) || !validPassword(password)) {
      reply.code(400);
      return reply.view('public/signup.ejs', { title: 'Create account', error: 'Use a valid email and a password between 12 and 1,024 characters.' }, { layout: 'layout-public.ejs' });
    }
    if (await findUserByEmail(e)) {
      reply.code(409);
      return reply.view('public/signup.ejs', { title: 'Create account', error: 'An account with that email already exists. Sign in instead.' }, { layout: 'layout-public.ejs' });
    }
    const { userId } = await createWorkspaceWithOwner({ workspaceName: String(workspace).trim() || null, email: e, password: String(password), name: String(name).trim() || null, plan: 'free' });
    const user = await one('SELECT * FROM users WHERE id = ?', [userId]);
    setSessionCookie(reply, user);
    reply.setCookie('rh_project', '', { path: '/', sameSite: 'lax', maxAge: 0 });
    await emailAccountToken(user, 'verify');
    // Day 1 (Dec 20, 2026): a new owner goes to the setup wizard, not the legacy
    // SEO onboarding page. /onboarding stays for adding additional projects.
    return reply.redirect('/setup');
  });

  app.post('/logout', async (req, reply) => {
    // W1.6: signing out while acting ends the act-as session; it must not sign the person acted as out of their own devices.
    if (req.auth?.impersonator) { const { stopActing } = await import('./access-w16.js'); await stopActing(req.auth).catch(() => {}); }
    else if (req.auth?.kind === 'session') await q('UPDATE users SET session_version = session_version + 1 WHERE id = ?', [req.auth.user.id]);
    clearSessionCookie(reply);
    return reply.redirect('/login');
  });

  // ---------- jobs tick (external cron backstop) ----------
  app.get('/jobs/tick', async (req, reply) => {
    if (!config.jobsKey || req.query.key !== config.jobsKey) {
      reply.code(403);
      return { ok: false, error: 'bad key' };
    }
    const summary = await tick({ budgetMs: 20000, log: (lvl, msg) => app.log[lvl === 'error' ? 'error' : 'info'](msg) });
    return { ok: true, ...summary, at: new Date().toISOString() };
  });

  // ---------- search bar smart route ----------
  app.get('/go', { preHandler: requireAuth }, async (req, reply) => {
    const raw = String(req.query.q || '').trim();
    if (!raw) return reply.redirect('/seo/dashboard');
    const domainLike = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/.*)?$/i.test(raw);
    if (domainLike) {
      const host = raw.replace(/^https?:\/\//i, '').split('/')[0].replace(/^www\./i, '').toLowerCase();
      return reply.redirect(`/seo/domain-overview?domain=${encodeURIComponent(host)}`);
    }
    return reply.redirect(`/seo/keyword-overview?keyword=${encodeURIComponent(raw)}`);
  });

  // ---------- projects ----------
  app.post('/projects/select', { preHandler: requireAuth }, async (req, reply) => {
    const id = Number(req.body?.project || 0);
    const project = Number.isSafeInteger(id) && id > 0 && await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]);
    if (!project) return reply.code(404).send('Project not found in this workspace.');
    reply.setCookie('rh_project', String(id), { path: '/', sameSite: 'lax', maxAge: 365 * 86400 });
    const back = new URL(safeRedirect(req.body?.back, '/seo/dashboard'), 'https://rankhub.invalid');
    if (back.searchParams.has('project')) back.searchParams.set('project', String(id));
    back.searchParams.delete('d');
    return reply.redirect(back.pathname + back.search + back.hash);
  });

  app.get('/projects/new', { preHandler: requireAuth }, async (req, reply) => {
    return reply.page('projects/new.ejs', { title: 'New project', auth: req.auth, projects: await projectsFor(req), project: null, error: null, embed: embed(req) });
  });

  app.post('/projects/new', { preHandler: requireAuth }, async (req, reply) => {
    const projects = await projectsFor(req, { includeHidden: true }); // the plan cap counts every project, hidden ones included
    const cap = withinCap(planFor(req.auth.workspace), 'projects', projects.length);
    const domain = String(req.body?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    const name = String(req.body?.name || '').trim() || domain;
    const locationCode = Number(req.body?.location_code || 2840);
    if (!cap.ok || !domain) {
      reply.code(400);
      return reply.page('projects/new.ejs', { title: 'New project', auth: req.auth, projects, project: null, error: cap.ok ? 'Enter a domain.' : cap.reason, embed: embed(req) });
    }
    const loc = LOCATIONS.find((l) => l.code === locationCode);
    const conn = await getPool().getConnection();
    let r;
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT * FROM workspaces WHERE id = ? FOR UPDATE', [req.auth.workspace.id]);
      const [counts] = await conn.query('SELECT COUNT(*) n FROM projects WHERE workspace_id = ?', [req.auth.workspace.id]);
      const lockedCap = withinCap(planFor(rows[0]), 'projects', Number(counts[0].n));
      if (!lockedCap.ok) {
        await conn.rollback();
        return reply.code(400).page('projects/new.ejs', { title: 'New project', auth: req.auth, projects, project: null, error: lockedCap.reason, embed: embed(req) });
      }
      [r] = await conn.query('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, ?, ?, ?, ?)', [req.auth.workspace.id, name.slice(0, 191), domain.slice(0, 191), locationCode, loc?.name || null]);
      await conn.commit();
    } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
    reply.setCookie('rh_project', String(r.insertId), { path: '/', sameSite: 'lax', maxAge: 365 * 86400 });
    return reply.redirect('/seo/dashboard');
  });

  // ---------- keywords (position tracking list) ----------
  app.post('/projects/:id/keywords', { preHandler: requireAuth }, async (req, reply) => {
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [Number(req.params.id), req.auth.workspace.id]);
    if (!project) return reply.code(404).send('Project not found');
    const lines = String(req.body?.keywords || '').split(/\r?\n|,/).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 500);
    const locationCode = Number(req.body?.location_code || project.location_code);
    const device = req.body?.device === 'mobile' ? 'mobile' : 'desktop';
    const tags = String(req.body?.tags || '').trim() || null;
    const plan = planFor(req.auth.workspace);
    const cnt = await one('SELECT COUNT(*) AS n FROM keywords k JOIN projects p ON p.id = k.project_id WHERE p.workspace_id = ?', [req.auth.workspace.id]);
    let current = Number(cnt.n);
    let added = 0;
    for (const kw of lines) {
      if (!withinCap(plan, 'keywords', current).ok) break;
      const r = await q('INSERT IGNORE INTO keywords (project_id, keyword, location_code, device, tags) VALUES (?, ?, ?, ?, ?)', [project.id, kw, locationCode, device, tags]);
      if (r.affectedRows) { added++; current++; }
    }
    const back = safeRedirect(req.body?.back, '/seo/position-tracking');
    return reply.redirect(`${back}${back.includes('?') ? '&' : '?'}added=${added}`);
  });

  app.post('/projects/:id/keywords/:kid/delete', { preHandler: requireAuth }, async (req, reply) => {
    await q('DELETE k FROM keywords k JOIN projects p ON p.id = k.project_id WHERE k.id = ? AND p.id = ? AND p.workspace_id = ?', [Number(req.params.kid), Number(req.params.id), req.auth.workspace.id]);
    return reply.redirect(`/seo/position-tracking?project=${Number(req.params.id)}`); // repair-04: keep the business
  });

  // PR #780: the same scoped delete on the Position Tracking path — the shipped
  // views/tools/partials/pt-keyword-actions.ejs form posts here with project_id in the body.
  // The project lookup is workspace-scoped like the add route above (foreign project -> 404),
  // and the DELETE re-checks project + workspace in the JOIN, so a foreign keyword id is a no-op.
  app.post('/seo/position-tracking/keywords/:id/delete', { preHandler: requireAuth }, async (req, reply) => {
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [Number(req.body?.project_id), req.auth.workspace.id]);
    if (!project) return reply.code(404).send('Project not found');
    await q('DELETE k FROM keywords k JOIN projects p ON p.id = k.project_id WHERE k.id = ? AND p.id = ? AND p.workspace_id = ?', [Number(req.params.id), project.id, req.auth.workspace.id]);
    return reply.redirect(`/seo/position-tracking?project=${project.id}&removed=1`);
  });

  // ---------- settings ----------
  app.get('/settings', { preHandler: requireAuth }, async (req, reply) => reply.redirect('/settings/workspace'));
  if (config.telephonyRunbook) mountPhoneRunbook(app, requireAuth);
  // The feature panel is owner tooling, not a business list: it keeps resolving hidden projects
  // (a hidden sandbox still needs its flags flipped), so it gets the unfiltered list by default.
  if (config.featureTogglePanel) mountFeaturePanel(app, { requireAuth, projectsFor: (req, opts) => projectsFor(req, { includeHidden: true, ...opts }) });
  app.get('/settings/:page', { preHandler: requireAuth }, async (req, reply) => {
    const page = SETTINGS_PAGES.find((p) => p.slug === req.params.page && !p.href); // pages with an href have their own routes (lane 15)
    if (!page) return reply.code(404).page('errors/404.ejs', { title: 'Not found', auth: req.auth, projects: [], project: null, embed: embed(req) });
    const projects = await projectsFor(req);
    const workspace = req.auth.workspace;
    const plan = planFor(workspace);
    const data = { title: page.title, auth: req.auth, projects, project: pickProject(req, projects), page, plan, PLANS, embed: embed(req) };
    if (page.slug === 'workspace') {
      // ROS D4: per-project brand keys (projects.brand_key, migration 636) are
      // maintained here in Workspace Settings (D3 section 4).
      data.projectBrands = await q('SELECT id, name, brand_key FROM projects WHERE workspace_id = ? ORDER BY id', [workspace.id]).catch(() => []);
      data.brandKeys = BRAND_KEYS;
      data.profile = (await one('SELECT phone, job_title, bio, photo_url FROM user_profiles WHERE workspace_id=? AND user_id=?', [workspace.id, req.auth.user.id])) || { phone: '', job_title: '', bio: '', photo_url: '' };
      data.profileMessage = String(req.query.message || '');
      data.profileError = String(req.query.error || '');
    }
    if (page.slug === 'plan') {
      data.spent = await monthSpend(workspace.id);
      data.ledger = await q('SELECT endpoint, COUNT(*) AS calls, SUM(cached) AS cached, SUM(cost_usd) AS cost FROM usage_ledger WHERE workspace_id = ? AND ts >= DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY endpoint ORDER BY cost DESC LIMIT 50', [workspace.id]);
      // Harness packaging (HARNESS_PACKAGING, default off): the tier overlay — new labels, the brain row,
      // this plan's harness entitlements and the transparency meter. Absent entirely while the flag is off.
      if (config.harnessPackagingEnabled) {
        data.packaging = { catalog: harnessPlanCatalog(), entitlements: harnessEntitlementsFor(workspace.plan), activity: await harnessWorkspaceActivity(workspace.id) };
      }
      const kw = await one('SELECT COUNT(*) AS n FROM keywords k JOIN projects p ON p.id = k.project_id WHERE p.workspace_id = ?', [workspace.id]);
      data.counts = { projects: projects.length, keywords: Number(kw.n) };
    }
    if (page.slug === 'apps') { // program P1
      data.showPhoneRunbook = config.telephonyRunbook && platformOperator(req.auth);
      data.showFeaturePanel = config.featureTogglePanel && directOwner(req.auth) && !!data.project;
      const rows = await appRows(workspace.id);
      const temporary = await temporaryAppAccess(workspace.id);
      const links = billingLinks().apps;
      data.cards = APP_KEYS.map((key) => { const row = rows.find((r) => r.app === key) || null; return { key, temporary: row?.billing_lock ? null : temporary.find(r => r.app === key), label: APP_LABELS[key], status: row?.billing_lock || row?.status || 'off', source: row?.source || null, since: row?.started_at || null, subscription: row?.subscription_id || null, link: links[key] || null, built: !!findToolkit(key) }; });
      data.canToggle = workspace.plan === 'internal' && can(req.auth, 'admin') && req.auth.kind === 'session';
      data.saved = String(req.query.saved || ''); data.error = String(req.query.error || '');
      data.appLabels = APP_LABELS;
      data.canSeeBilling = can(req.auth, 'admin'); // members read status only; subscription ids and checkout links are for owner/admin
    }
    if (page.slug === 'connectors') {
      data.env = connectorStatus();
      data.rows = await q('SELECT kind, status, updated_at FROM connectors WHERE workspace_id = ?', [workspace.id]);
      // Grand Finale panels (ship dark): the integration readiness matrix reads env presence
      // only (no credential values), and the cutover audit runs on defaults — both honest
      // "not configured yet" states until the owner connects things.
      try { data.integrationAdapters = buildIntegrationReadinessMatrix(process.env); } catch { data.integrationAdapters = []; }
      try { data.domainCutoverAudit = auditDomainCutover({}); } catch { data.domainCutoverAudit = null; }
    }
    if (page.slug === 'members') {
      // W1.6 F-254: filter the list by role (owner, admin, member, viewer) and by a word in the name or email.
      const wantRole = ['owner', 'admin', 'member', 'viewer'].includes(req.query.role) ? String(req.query.role) : '';
      const word = String(req.query.search || '').trim().slice(0, 100);
      data.members = await q(`SELECT id, email, name, role, email_verified_at, created_at, last_login_at, totp_enabled_at, deactivated_at FROM users WHERE workspace_id = ?${wantRole ? ' AND role = ?' : ''}${word ? ' AND (email LIKE ? OR name LIKE ?)' : ''} ORDER BY id`,
        [workspace.id, ...(wantRole ? [wantRole] : []), ...(word ? Array(2).fill(`%${word.replace(/[\\%_]/g, '\\$&')}%`) : [])]);
      data.roleFilter = wantRole; data.searchFilter = word;
      data.roleCounts = Object.fromEntries((await q('SELECT role, COUNT(*) AS n FROM users WHERE workspace_id = ? GROUP BY role', [workspace.id])).map((r) => [r.role, Number(r.n)]));
      data.invitations = await q('SELECT id, email, role, expires_at FROM workspace_invitations WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() ORDER BY id DESC', [workspace.id]);
      data.message = String(req.query.message || ''); data.error = String(req.query.error || '');
    }
    if (page.slug === 'api-keys') { // Settings > API & MCP: keys + the owner master key + MCP connect panel
      data.keys = await listKeys(workspace.id);
      data.isOwnerSession = req.auth.kind === 'session' && req.auth.user.role === 'owner';
      data.ownedWorkspaces = data.isOwnerSession ? await ownedWorkspaces(req.auth.user) : [];
      // Harness Wave 4: the key screen's harness fields (allowlist, preset, profile, label).
      data.harnessKeys = keysEnabled();
      data.toolkitOptions = keyToolkitOptions();
    }
    if (page.slug === 'projects') data.purgeRows = await purgeRowsFor(req);
    if (page.slug === 'profile') { // public business profiles (migration 813): every project + its profile row
      data.profiles = await listWorkspaceProfiles(workspace.id).catch(() => []);
      data.isOwner = req.auth.kind === 'session' && req.auth.user.role === 'owner';
      data.savedProfile = String(req.query.saved || '');
      data.appUrl = config.appUrl;
    }
    if (page.slug === 'export') { // R5b (261): owner-only whole-account data export; src/routes/account-export.js does the work
      const isOwner = req.auth.kind === 'session' && req.auth.user.role === 'owner';
      data.isOwner = isOwner; data.exports = isOwner ? await listExports(workspace.id) : [];
      data.message = String(req.query.message || ''); data.error = String(req.query.error || ''); data.ttlHours = EXPORT_TTL_HOURS;
    }
    return reply.page(`settings/${page.slug}.ejs`, data);
  });

  // program P1: an internal workspace's owner/admin switches an app by hand (source 'owner'). Every other workspace
  // changes only through billing; an API key is refused (can() never grants admin to a key, src/security.js).
  app.post('/settings/apps', { preHandler: requireAuth }, async (req, reply) => {
    if (req.auth.workspace.plan !== 'internal' || !can(req.auth, 'admin') || req.auth.kind !== 'session') {
      if (wantsJson(req)) return reply.code(403).send({ error: 'forbidden', message: 'Only the owner of an internal workspace can switch apps by hand; other workspaces change through billing.' });
      return reply.code(403).page('errors/locked-app.ejs', { title: 'Apps', auth: req.auth, projects: [], project: null, embed: false, lockedApp: 'settings', lockedLabel: 'Switching apps by hand' });
    }
    const key = String(req.body?.toggle || '').trim().toLowerCase();
    if (!APP_KEYS.includes(key)) { if (wantsJson(req)) return reply.code(400).send({ error: 'bad_request', message: `Unknown app "${key}".` }); return reply.code(400).page('errors/404.ejs', { title: 'Unknown app', auth: req.auth, projects: [], project: null, embed: embed(req) }); }
    const on = String(req.body?.on || '') === '1';
    await setWorkspaceApps(req.auth.workspace.id, [key], { status: on ? 'active' : 'canceled', source: 'owner' });
    if (wantsJson(req)) return { ok: true, app: key, status: on ? 'active' : 'canceled' };
    return reply.redirect(`/settings/apps?${new URLSearchParams({ saved: key })}`);
  });

  // BUG-057: owner-only Delete test project (src/project-purge.js). Typed name confirm; refused while sheet sync or
  // Drive mirroring is on; an API key never deletes a project.
  async function purgeRowsFor(req) {
    const all = await q('SELECT * FROM projects WHERE workspace_id = ? ORDER BY id', [req.auth.workspace.id]);
    const out = [];
    for (const p of all) out.push({ id: p.id, name: p.name, domain: p.domain, hidden: Number(p.hidden) === 1, rows: (await purge.purgePreview(p.id)).reduce((n, c) => n + c.rows, 0), blockers: await purge.purgeBlockers(p) });
    return out;
  }
  app.post('/settings/projects/:id/purge', { preHandler: requireAuth }, async (req, reply) => {
    const result = await purge.purgeProject({ auth: req.auth, projectId: Number(req.params.id), confirmName: req.body?.confirm_name });
    if (wantsJson(req)) return reply.code(result.ok ? 200 : result.status || 400).send(result);
    const projects = await projectsFor(req);
    if (!result.ok) reply.code(result.status || 400);
    return reply.page('settings/projects.ejs', { title: 'Projects', auth: req.auth, projects, project: projects[0] || null, page: SETTINGS_PAGES.find((p) => p.slug === 'projects'), plan: planFor(req.auth.workspace), PLANS, purgeRows: await purgeRowsFor(req), result, embed: embed(req) });
  });

  // Migration 926: Hide/Unhide a project (owner, browser session — the same bar as the purge it
  // sits next to). Hiding only removes the project from the business lists; nothing is deleted
  // and the project stays addressable by id. The body names the target state (hidden=1|0), so a
  // double submit can never flip it twice.
  app.post('/settings/projects/:id/visibility', { preHandler: requireAuth }, async (req, reply) => {
    const fail = (status, error) => wantsJson(req)
      ? reply.code(status).send({ ok: false, error })
      : reply.code(status).page('settings/projects.ejs', { title: 'Projects', auth: req.auth, projects: [], project: null, page: SETTINGS_PAGES.find((p) => p.slug === 'projects'), plan: planFor(req.auth.workspace), PLANS, purgeRows: [], visibility: { ok: false, error }, embed: embed(req) });
    if (req.auth.kind !== 'session' || req.auth.user.role !== 'owner') return fail(403, 'Only the workspace owner can hide or unhide a project.');
    const raw = req.body?.hidden;
    if (!['1', '0', 1, 0, true, false].includes(raw)) return fail(400, 'Send hidden=1 to hide the project or hidden=0 to show it again.');
    const hidden = raw === '1' || raw === 1 || raw === true ? 1 : 0;
    const project = await one('SELECT id, name FROM projects WHERE id = ? AND workspace_id = ?', [Number(req.params.id), req.auth.workspace.id]);
    if (!project) return fail(404, 'Project not found in this workspace.');
    await q('UPDATE projects SET hidden = ? WHERE id = ? AND workspace_id = ?', [hidden, project.id, req.auth.workspace.id]);
    if (wantsJson(req)) return { ok: true, project: project.id, hidden: !!hidden };
    const projects = await projectsFor(req);
    return reply.page('settings/projects.ejs', { title: 'Projects', auth: req.auth, projects, project: projects[0] || null, page: SETTINGS_PAGES.find((p) => p.slug === 'projects'), plan: planFor(req.auth.workspace), PLANS, purgeRows: await purgeRowsFor(req), visibility: { ok: true, project, hidden: !!hidden }, embed: embed(req) });
  });

  // Public business profile save (migration 813, src/profiles.js): owner-only, session-only — the same
  // gate as project purge. The project must belong to the caller's workspace or the answer is a plain 404.
  app.post('/settings/profile/:id', { preHandler: requireAuth }, async (req, reply) => {
    if (req.auth.kind !== 'session' || req.auth.user.role !== 'owner') {
      if (wantsJson(req)) return reply.code(403).send({ error: 'owner_only' });
      return reply.code(403).page('errors/404.ejs', { title: 'Owner only', auth: req.auth, projects: [], project: null, embed: embed(req) });
    }
    const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(req.params.id) || 0, req.auth.workspace.id]);
    if (!project) return reply.code(404).page('errors/404.ejs', { title: 'Not found', auth: req.auth, projects: [], project: null, embed: embed(req) });
    await saveProjectProfile(req.auth.workspace.id, project.id, req.body || {});
    if (wantsJson(req)) return { ok: true };
    return reply.redirect(`/settings/profile?saved=${project.id}`);
  });

  // ---------- BQ-06: two-factor sign-in (TOTP) ----------
  // Browser sessions only: an API key (or the in-process header it rides on) never reaches these pages, so a key can
  // neither enrol, read a secret, nor switch 2FA off. Enabling or disabling ends every other session (session_version).
  const browserOnly = (req, reply) => { if (req.auth?.kind !== 'session' || req.auth?.internal) { reply.code(403).send({ error: 'browser_session_required' }); return false; } return true; };
  const twoFactorPage = async (req, reply, extra = {}) => {
    const projects = await projectsFor(req);
    const status = await twoFactorStatus(req.auth.user.id);
    const pending = status.enabled ? null : await pendingTwoFactor(req.auth.user);
    return reply.page('settings/two-factor.ejs', { title: 'Two-factor sign-in', auth: req.auth, projects, project: projects[0] || null, status, pending, codes: null, error: null, message: null, embed: embed(req), ...extra });
  };
  app.get('/account/two-factor', { preHandler: requireAuth }, async (req, reply) => { if (!browserOnly(req, reply)) return reply; return twoFactorPage(req, reply); });
  app.post('/account/two-factor/start', { preHandler: requireAuth }, async (req, reply) => {
    if (!browserOnly(req, reply)) return reply;
    if ((await twoFactorStatus(req.auth.user.id)).enabled) return twoFactorPage(req, reply.code(409), { error: 'Two-factor is already on. Turn it off first to enrol a new phone.' });
    await startTwoFactor(req.auth.user);
    return twoFactorPage(req, reply);
  });
  app.post('/account/two-factor/confirm', { preHandler: requireAuth }, async (req, reply) => {
    if (!browserOnly(req, reply)) return reply;
    if (!(await consumeRateLimit(`2fa-enrol:${req.auth.user.id}`, { limit: 10, seconds: 900 }))) return reply.code(429).send({ error: 'rate_limited' });
    const r = await confirmTwoFactor(req.auth.user, String(req.body?.code || '').slice(0, 20));
    if (!r.ok) return twoFactorPage(req, reply.code(400), { error: r.error });
    // Every other session ended (session_version moved); this browser keeps a fresh one.
    setSessionCookie(reply, await one('SELECT * FROM users WHERE id = ?', [req.auth.user.id]), { mfa: true });
    return twoFactorPage(req, reply, { codes: r.codes, message: 'Two-factor sign-in is on. Save these recovery codes now; they are shown once.' });
  });
  app.post('/account/two-factor/disable', { preHandler: requireAuth }, async (req, reply) => {
    if (!browserOnly(req, reply)) return reply;
    const user = await one('SELECT * FROM users WHERE id = ?', [req.auth.user.id]);
    if (!(await consumeRateLimit(`2fa-off:${user.id}`, { limit: 10, seconds: 900 }))) return reply.code(429).send({ error: 'rate_limited' });
    const pwOk = verifyPassword(String(req.body?.password || ''), user.password_hash);
    const codeOk = pwOk && (await checkSecondFactor(user.id, String(req.body?.code || '').slice(0, 40))).ok;
    if (!codeOk) return twoFactorPage(req, reply.code(400), { error: 'Enter your password and a current code (or a recovery code) to turn two-factor off.' });
    await disableTwoFactor(user.id);
    setSessionCookie(reply, await one('SELECT * FROM users WHERE id = ?', [user.id]));
    return twoFactorPage(req, reply, { message: 'Two-factor sign-in is off.' });
  });
  // The owner resets a member who lost their phone: 2FA off, recovery codes gone, the member's sessions ended.
  app.post('/settings/members/:id/reset-2fa', { preHandler: requireAuth }, async (req, reply) => {
    if (!browserOnly(req, reply)) return reply;
    if (req.auth.user.role !== 'owner') return reply.code(403).send({ error: 'owner_only' });
    const member = await one('SELECT id FROM users WHERE id = ? AND workspace_id = ?', [Number(req.params.id), req.auth.workspace.id]);
    if (!member) return reply.code(404).send({ error: 'member_not_found' });
    if (member.id === req.auth.user.id) return reply.code(400).send({ error: 'use_account_page', message: 'Turn your own two-factor off on Your account > Two-factor (password and a code).' });
    await disableTwoFactor(member.id);
    return reply.redirect('/settings/members?message=Two-factor%20reset.%20The%20member%20signs%20in%20with%20their%20password%20and%20can%20enrol%20again.');
  });

  app.post('/settings/workspace', { preHandler: requireAuth }, async (req, reply) => {
    const name = String(req.body?.name || '').trim().slice(0, 191);
    const settings = { brandColor: String(req.body?.brand_color || '').slice(0, 16), logoUrl: String(req.body?.logo_url || '').slice(0, 500) };
    if (name) await q('UPDATE workspaces SET name = ?, settings = ? WHERE id = ?', [name, JSON.stringify(settings), req.auth.workspace.id]);
    return reply.redirect('/settings/workspace');
  });

  // ROS D4: save per-project brand keys from Workspace Settings. Only the
  // approved palette keys are accepted; anything else is ignored, and the
  // render path never takes a brand key from a caller (src/ros/d4.js).
  app.post('/settings/workspace/brands', { preHandler: requireAuth }, async (req, reply) => {
    const wid = req.auth.workspace.id;
    const body = req.body || {};
    const projects = await q('SELECT id FROM projects WHERE workspace_id = ?', [wid]);
    for (const p of projects) {
      const key = String(body[`brand_key_${p.id}`] || '');
      if (!BRAND_KEYS.includes(key)) continue;
      await q('UPDATE projects SET brand_key = ? WHERE id = ? AND workspace_id = ?', [key, p.id, wid]);
    }
    return reply.redirect('/settings/workspace');
  });

  // API keys (one system, src/api/keys.js): created for the signed-in user (the key acts as them, capped by
  // their role), with explicit scopes and an expiry; shown once; revoke keeps the audit row.
  const apiKeysPage = async (req, reply, justCreated = null) => {
    const projects = await projectsFor(req);
    const isOwnerSession = req.auth.kind === 'session' && req.auth.user.role === 'owner';
    return reply.page('settings/api-keys.ejs', { title: 'API & MCP', auth: req.auth, projects, project: pickProject(req, projects), page: SETTINGS_PAGES.find((p) => p.slug === 'api-keys'), plan: planFor(req.auth.workspace), PLANS, keys: await listKeys(req.auth.workspace.id), justCreated, isOwnerSession, ownedWorkspaces: isOwnerSession ? await ownedWorkspaces(req.auth.user) : [], embed: embed(req), harnessKeys: keysEnabled(), toolkitOptions: keyToolkitOptions() });
  };
  // The MASTER key (migration 840): one per owner, every scope, acting in any workspace the owner
  // owns. Owner SESSION only — an API key can never mint keys, and a member cannot mint a master.
  app.post('/settings/api-keys/master', { preHandler: requireAuth }, async (req, reply) => {
    if (req.auth.kind !== 'session' || req.auth.user.role !== 'owner') return reply.code(403).send({ error: 'forbidden', message: 'Only the workspace owner can create a master key.' });
    let maxSpend;
    try { maxSpend = parseSpendLimit(req.body?.max_spend_usd_month); } catch (e) { return reply.code(400).send({ error: e.code, message: e.message }); }
    const k = await createMasterKey({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id, name: String(req.body?.name || '').trim() || 'Master key', maxSpendUsdMonth: maxSpend });
    return apiKeysPage(req, reply, k.raw);
  });
  app.post('/settings/api-keys', { preHandler: requireAuth }, async (req, reply) => {
    if (req.auth.kind === 'api-key') return reply.code(403).send({ error: 'forbidden', message: 'An API key cannot mint keys.' });
    // Harness Wave 4: the read-only AI preset replaces the scope checkboxes when chosen.
    // G-24: a per-agent key template (src/api/keys.js KEY_TEMPLATES) is a preset that also
    // prefills the key name and agent label when the owner left them blank.
    const template = keysEnabled() ? keyTemplate(String(req.body?.preset || '')) : null;
    const preset = template ? template.scopes : null;
    const requested = preset || [].concat(req.body?.scopes || 'read');
    const scopes = [...new Set(requested.filter(scope => SCOPES.includes(scope)))];
    if (!scopes.length || requested.some(scope => !SCOPES.includes(scope) || !can(req.auth, scope))) return reply.code(400).send({ error: 'invalid_scopes' });
    const days = Number(req.body?.expires_days || 90);
    if (!Number.isInteger(days) || days < 1 || days > 365) return reply.code(400).send({ error: 'invalid_expiry' });
    let maxSpend;
    try { maxSpend = parseSpendLimit(req.body?.max_spend_usd_month); } catch (e) { return reply.code(400).send({ error: e.code, message: e.message }); }
    // Harness Wave 4: profile override, agent label and toolkit allowlist ride the scopes
    // JSON (src/api/keys.js). With the flag off the form fields are ignored entirely.
    let finalScopes = scopes;
    if (keysEnabled()) {
      try {
        finalScopes = composeKeyScopes({
          scopes,
          profile: req.body?.profile ? String(req.body.profile) : null,
          label: req.body?.agent_label ? String(req.body.agent_label) : (template ? template.label : null),
          toolkits: req.body?.toolkits ? [].concat(req.body.toolkits).map(String) : null,
          // Phase 6.2: the project allowlist rides the same form (checkboxes
          // named `projects`); none ticked = the key touches every project.
          projects: req.body?.projects ? [].concat(req.body.projects).map(Number) : null,
        });
      } catch (e) { return reply.code(400).send({ error: e.code || 'invalid_key_settings', message: e.message }); }
    }
    const k = await createKey({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id, name: String(req.body?.name || '').trim() || (template ? template.keyName : undefined), scopes: finalScopes, expiresDays: days, maxSpendUsdMonth: maxSpend });
    return apiKeysPage(req, reply, k.raw);
  });
  // Harness Wave 4: owner edit of an existing key's harness entries (label / profile /
  // toolkit allowlist). Session only; the update is workspace-scoped in keys.js, so a key
  // id from another workspace is a plain 404.
  app.post('/settings/api-keys/:id/harness', { preHandler: requireAuth }, async (req, reply) => {
    if (!keysEnabled()) return reply.code(404).send({ error: 'not_found' });
    if (req.auth.kind === 'api-key') return reply.code(403).send({ error: 'forbidden', message: 'An API key cannot edit keys.' });
    let updated;
    try {
      updated = await updateKeyHarness(req.auth.workspace.id, req.params.id, {
        label: req.body?.agent_label != null ? String(req.body.agent_label) : undefined,
        profile: req.body?.profile != null ? String(req.body.profile) || null : undefined,
        toolkits: req.body?.toolkits_present ? [].concat(req.body.toolkits || []).map(String) : undefined,
        // Phase 6.2: projects_present mirrors toolkits_present — the fieldset
        // was submitted, so an empty tick set clears the confinement.
        projects: req.body?.projects_present ? [].concat(req.body.projects || []).map(Number) : undefined,
      });
    } catch (e) { return reply.code(400).send({ error: e.code || 'invalid_key_settings', message: e.message }); }
    if (!updated) return reply.code(404).send({ error: 'not_found', message: 'No such key in this workspace.' });
    return apiKeysPage(req, reply);
  });
  // Revoke: src/routes/accounts.js (POST /settings/api-keys/:id/revoke, keeps the row).

  // ---------- embed mode (GoHighLevel custom menu link) ----------
  app.get('/embed', { preHandler: requireAuth }, async (req, reply) => {
    reply.setCookie('rh_embed', '1', { path: '/', sameSite: 'none', secure: true, maxAge: 86400 });
    return reply.redirect('/seo/dashboard?embed=1');
  });

  mountRentReview(app);
  mountRentComparison(app);
  mountInstallments(app);
  mountTrust(app);
  mountSanctions(app);
  mountApplications(app);
  mountAssociation(app);
  mountAmenities(app);
  mountRecoveries(app);
  mountBeds(app);
  mountLeasingDesk(app);
  mountRepairDesk(app);
  mountResidentInbox(app);
  mountDistributions(app);
  mountFeePlans(app);
  mountEquipment(app);
  mountLeaseFolders(app);
  mountOrganizer(app);
  mountForecast(app);
  mountPackets(app);
  mountRenewalDesk(app);
  mountVendors(app);
  mountMoves(app);
  mountCollections(app);
  mountListings(app);
  mountSignatures(app);
  mountPropertyLedger(app);
  mountBankFeed(app);
  mountYearEnd(app);
  mountFieldNotes(app);
  mountLeasingCalls(app);
  mountIntegrations(app);
  mountPmOperations(app,{requireAuth,projectsFor,pickProject});
  // ---------- generic tool pages ----------
  app.get('/:toolkit', { preHandler: requireAuth }, async (req, reply) => {
    { const tk0 = findToolkit(req.params.toolkit); if (tk0 && !req.apps.has(tk0.app)) return lockedReply(req, reply, tk0.app); } // program P1
    // Simple mode: /seo is the SEO Simple home (setup first when the project has no profile). Spec 2026-10-04 §1, §5.
    if (req.params.toolkit === 'seo' && req.auth.user?.ui_mode !== 'advanced' && req.auth.kind === 'session') {
      const { renderSeoHome } = await import('./routes/simple.js');
      return renderSeoHome(req, reply);
    }
    // Simple mode: /crm is the CRM Today home. Spec 2026-10-04-one-journey §5. With no project yet it falls through to
    // the old redirect (ruling 17), so the CRM app and its rail still open.
    if (req.params.toolkit === 'crm' && req.auth.user?.ui_mode !== 'advanced' && req.auth.kind === 'session') {
      const { ctx } = await import('./routes/simple.js');
      if ((await ctx(req)).project) {
        const { renderCrmToday } = await import('./routes/crm-today.js');
        return renderCrmToday(req, reply);
      }
    }
    const tk = findToolkit(req.params.toolkit);
    if (!tk) return reply.code(404).page('errors/404.ejs', { title: 'Not found', auth: req.auth, projects: [], project: null, embed: embed(req) });
    return reply.redirect(toolPath(tk.key, tk.sections[0].tools[0].slug));
  });

  // One handler for GET and POST: a POST form body is merged over the query so the same
  // handler code serves both (drafts, list saves, bulk keyword pastes arrive by POST).
  const toolPage = async (req, reply) => {
    // Old slug (before the Semrush / GHL naming pass), or a page that moved app (Property Management, 2026-10-12:
    // /field/<page> -> /pm/<page>, src/ia.js PM_MOVED): a browser GET moves to the new URL first, so the app gate below is
    // the new page's own; JSON, CSV and POST keep answering on the old URL so API-style clients and saved forms do not break.
    const asked = `${req.params.toolkit}/${req.params.slug}`;
    const canon = canonicalKey(asked);
    if (req.method === 'GET' && canon !== asked && !['json', 'csv'].includes(String(req.query.format || '')) && !wantsJson(req)) {
      const qs = String(req.url).includes('?') ? String(req.url).slice(String(req.url).indexOf('?')) : '';
      return reply.redirect(`/${canon}${qs}`, 301);
    }
    const tk0 = findToolkit(canon.split('/')[0]); // program P1: a locked app answers 403 before any read or write (the page's own app, after any move)
    if (tk0 && !req.apps.has(tk0.app)) return lockedReply(req, reply, tk0.app);
    const found = findTool(req.params.toolkit, req.params.slug);
    if (!found) return reply.code(404).page('errors/404.ejs', { title: 'Not found', auth: req.auth, projects: [], project: null, embed: embed(req) });
    const { toolkit, section, tool } = found;
    if (req.method === 'POST' && req.body && typeof req.body === 'object') req.query = { ...req.query, ...req.body };
    delete req.query._csrf;
    if (req.method !== 'POST') {
      // Legacy links remain navigable but cannot execute actions or spend on GET.
      // Field quick wins: a tool may declare read-only actions (registerTool meta.readActions, e.g. crm/payments
      // item-search); a GET naming one keeps it as `read_action`. Anything else is dropped as before, and a typed
      // read_action is always dropped first, so only the declared list can set it.
      const askedAction = String(req.query.action || '');
      const readAction = (getTool(`${toolkit.key}/${tool.slug}`)?.meta?.readActions || []).includes(askedAction) ? askedAction : '';
      req.query = { ...req.query, run: '0' };
      for (const field of ['action', 'wa_action', 'save', 'read_action']) delete req.query[field];
      if (readAction) req.query.read_action = readAction;
    }
    // The current project resolves against EVERY project (a hidden one addressed by id, cookie or
    // ?d= deep link still opens); the list handed to views is the visible businesses only, while
    // handlers keep the full list they have always resolved against.
    const allProjects = await projectsFor(req, { includeHidden: true });
    const projects = allProjects.filter((p) => !Number(p.hidden));
    let project = pickProject(req, allProjects);
    // ?d=<domain> deep-links straight into another project of the same workspace.
    if (req.query.d) {
      const d = String(req.query.d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
      const byDomain = allProjects.find((p) => p.domain === d);
      if (byDomain) { project = byDomain; reply.setCookie('rh_project', String(byDomain.id), { path: '/', sameSite: 'lax', maxAge: 365 * 86400 }); }
    }
    const workspace = req.auth.workspace;
    const plan = planFor(workspace);

    const input = buildInput(req.query, project);
    input.run = req.method === 'POST' && input.run && req.query.share_view !== '1'; // a GET never spends (SaaS rule); a share-link request never runs anything paid

    const key = `${toolkit.key}/${tool.slug}`;
    if (toolkit.key === 'harness') {
      // Tool-directory links are also opened by browser prefetch and HEAD.
      // Some handlers are commands even without an action or a run flag.
      const pid = Number(project?.id);
      req.harnessDirectoryPage = {route: '/' + key};
      if (!pid || (req.query.project != null && String(pid) !== String(req.query.project)) ||
          Object.keys(req.query).some(k => /^project/i.test(k) && k !== 'project')) {
        return reply.code(404).send({ error: 'project_not_found' });
      }
      req.harnessDirectoryPage.projectId = pid;
      if (req.method !== 'POST') {
        const command = new Map([
          ['chain-anchor', 'work-log'], ['verify-outcomes', 'work-log'], ['memory-update', 'memory-list'], ['memory-restore', 'memory-list'],
          ['sop-propose', 'sops'], ['brain-connect', 'brain'], ['brain-learn', 'brain'], ['brain-constitution', 'brain'],
        ]).get(tool.slug);
        const emptyLookup = new Map([
          ['memory-get', !req.query.note_id && !req.query.id && 'memory-list'],
          ['sop-get', !req.query.slug && 'sops'],
          ['brain-get', !req.query.document_id && !req.query.id && !req.query.slug && 'brain'],
          ['brain-ingest', !req.query.source_id && 'brain'],
          ['delegate-progress', !req.query.run_id && !req.query.id && 'delegate'],
          ['delegate-evaluate', !req.query.run_id && !req.query.id && 'delegate'],
        ]).get(tool.slug);
        if ((command || emptyLookup) && !wantsJson(req) && !req.query.format) {
          return reply.redirect('/harness/' + (command || emptyLookup) + '?project=' + pid);
        }
        if (command) return reply.header('Allow', 'POST').code(405).send({ error: 'post_required' });
      }
    }
    const usePhotoAlbums = key === 'field/photos' && req.method === 'GET' && !embed(req) && !wantsJson(req)
      && !req.query.format && !req.query.trash && req.query.tools !== '1'
      && resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app';
    const handler = usePhotoAlbums ? photoAlbumsPage : getTool(key)?.handler;
    let vm;
    const t0 = Date.now();
    try {
      // BUG-002: a Jobs page or action naming a job this login may not see (assigned-only role) is a 404 before the handler runs.
      const jobGate = JOB_ENGINE_TOOLKITS.has(toolkit.key) && project ? await jobParamGate({ workspaceId: workspace.id, projectId: project.id, userId: req.auth.user.id }, { ...(req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {}), ...(req.query || {}) }) : null; // r11: form posts too
      vm = jobGate || (handler ? await withContext({ workspaceId: workspace.id, projectId: project?.id || null, allowPaid: req.method === 'POST' && can(req.auth, 'run') && req.query.share_view !== '1', priceAuth: req.auth }, () => handler({ req, user: req.auth.user, workspace, plan, project, projects: allProjects, input, dfs: makeClient({ workspaceId: workspace.id, workspace, plan, cacheOnly: !input.run }), log: app.log })) : placeholder(tool, toolkit));
    } catch (e) {
      app.log.error({ err: e, tool: key }, 'tool handler failed');
      vm = e.code === 'needs_run' ? { state: 'empty', message: e.message } : { state: 'error', message: e.code === 'needs_credentials' ? e.message : `This tool hit an error: ${e.message}`, needs: e.code === 'needs_credentials' ? { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } : undefined, ...(e.crm && e.detail ? { detail: e.detail } : {}) }; // only a CrmError (e.crm) may hand its detail to the browser
    }
    vm = vm || placeholder(tool, toolkit);
    vm.elapsedMs = Date.now() - t0;
    // Simple mode: no per-click price or data spend for a viewer who may not see prices (one gate, src/simple/prices.js).
    // CRM and Field money is governed by the money.view permission (#83) instead, so those toolkits are left alone.
    if (toolkit.key !== 'crm' && !JOB_ENGINE_TOOLKITS.has(toolkit.key) && toolkit.key !== 'books') vm = scrubPrices(vm, req.auth); // Books: money.view governs amounts (moneyGate), as for CRM, Field and Property Management
    // Field JSON/CSV money net (#83, PR #101): a role without money.view gets no amount in a machine-readable reply,
    // and Simple mode (not the owner) gets no API cost, whatever a handler forgot. HTML views gate at the source.
    if (JOB_ENGINE_TOOLKITS.has(toolkit.key) && (['json', 'csv', 'pdf', 'xlsx'].includes(String(req.query.format || '')) || wantsJson(req))) vm = await fieldMoneyNet(vm, req.auth, { workspaceId: workspace.id, projectId: project?.id || null });
    // A handler may report a client error (CRM: 400/403/404/409) or ask a browser form post to redirect.
    if (Number.isInteger(vm.statusCode) && vm.statusCode >= 400 && vm.statusCode < 600) reply.code(vm.statusCode);
    if (vm.redirect && req.query.format !== 'json' && !wantsJson(req)) return reply.redirect(vm.redirect);

    if (vm.canExport === false && ['csv', 'xlsx', 'pdf', 'html', 'print'].includes(String(req.query.format || ''))) {
      return reply.code(403).send('You do not have permission to export this view.');
    }
    if (req.query.format === 'csv' && req.query.table !== 'all') { // table=all (every table, one file) is handled by handleToolExport
      const idx = Number(req.query.table || 0);
      const table = vm.tables?.[idx];
      if (!table) return reply.code(404).send('No table to export');
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="${toolkit.key}-${tool.slug}-${idx}.csv"`);
      return toCsv(table.columns, table.rows);
    }
    if (req.query.format === 'json') return vm;
    // SEO lane S4: server-made PDF / Excel of this page, and a public read-only link to a stored copy of it.
    const exported = await handleToolExport({ req, reply, toolkit, tool, project, vm, workspace, plan });
    if (exported?.flash) vm = { ...vm, flash: exported.flash };
    else if (exported) return exported;

    const view = vm.view ? `tools/${vm.view}.ejs` : 'tool.ejs';
    const labelMap = config.crm?.labelsEverywhere && toolkit.key === 'crm' && project ? pnLabelMap(await getObjectLabels({ workspaceId: workspace.id, projectId: project.id })) : null; // lane I
    const data = { labelMap, title: tool.title, auth: req.auth, projects, project, toolkit, section, tool, input, vm, plan, embed: embed(req), query: req.query, canShare: shareableTool(key) && canShareRole(req.auth.user) };
    // ux-55yo Defect #5: the Classic board, payments and calendar pages always offer the way
    // back to ROS (views/partials/classic-ros-escape-bar.ejs renders from these locals; no dead
    // ends). Only in Classic view — in the ROS app shell the banner must not appear (Dec 8
    // live recheck: it leaked onto /field/board while ROS was active).
    if (resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'classic' && !data.embed && !['print', 'html'].includes(req.query.format) && (key === 'field/board' || key === 'field/payments' || key === 'crm/payments' || key === 'field/calendar')) Object.assign(data, ensureModeToggleLocals({}, `/${key}`));
    // Print / PDF export: the same page without the shell, print styles, auto-print.
    // BUG-064: format=html is the same printable HTML view (it used to fall through to the page or CSV).
    if (req.query.format === 'print' || req.query.format === 'html') return reply.view(view, { ...data, printMode: true, app: appForRequest(req).current },{ layout: 'layout-print.ejs' });
    return reply.page(view, data);
  };
  // Use the standard Field tool runner for app access, scope, CSRF, permissions and HTML/JSON replies.
  const fieldAction = (slug, action) => async (req, reply) => {
    const { jobId, blockerId } = req.params;
    const body = req.body || {};
    const requested = body.project ?? req.query.project;
    if (requested != null && !(await projectsFor(req, { includeHidden: true })).some(p => Number(p.id) === Number(requested))) {
      return reply.code(404).send({ error: 'Project not found' });
    }
    req.params = { toolkit: 'field', slug };
    const wantsApi = wantsJson(req) || req.headers['content-type']?.includes('application/json');
    req.body = { ...body, ...(wantsApi ? { format: 'json' } : {}),
      ...(action === 'bulk' ? { bulk_action: body.bulk_action || body.action } : {}),
      ...(jobId ? { job: jobId, job_id: jobId } : {}), ...(blockerId ? { blocker_id: blockerId } : {}), action };
    return toolPage(req, reply);
  };
  app.post('/field/board/bulk', { preHandler: requireAuth }, fieldAction('board', 'bulk'));
  app.post('/field/calendar/bulk', { preHandler: requireAuth }, fieldAction('calendar', 'bulk'));
  app.post('/field/jobs/:jobId/blockers', { preHandler: requireAuth }, fieldAction('job', 'add-blocker'));
  app.post('/field/jobs/:jobId/blockers/:blockerId/done', { preHandler: requireAuth }, fieldAction('job', 'complete-blocker'));
  app.post('/field/jobs/:jobId/blockers/:blockerId/waive', { preHandler: requireAuth }, fieldAction('job', 'waive-blocker'));
  app.get('/:toolkit/:slug', { preHandler: requireAuth }, toolPage);
  app.post('/:toolkit/:slug', { preHandler: requireAuth }, toolPage);

  // ---------- row / bulk actions shared by every table ----------
  const splitList = (v) => [].concat(v || []).flatMap((x) => String(x).split(/\r?\n/)).map((x) => x.trim()).filter(Boolean);

  // Send keywords to Position Tracking.
  app.post('/x/keywords/track', { preHandler: requireAuth }, async (req, reply) => {
    const projects = await projectsFor(req, { includeHidden: true }); // a write naming a hidden project (an SEO shell) still lands
    const project = projects.find((p) => p.id === Number(req.body?.project)) || pickProject(req, projects);
    if (!project) return reply.code(400).send('No project');
    const list = splitList(req.body?.keywords).flatMap((x) => x.split(',')).map((x) => x.trim().toLowerCase().split('|')[0].trim()).filter(Boolean).slice(0, 500);
    const locationCode = Number(req.body?.location_code || project.location_code);
    const device = req.body?.device === 'mobile' ? 'mobile' : 'desktop';
    const plan = planFor(req.auth.workspace);
    const cnt = await one('SELECT COUNT(*) AS n FROM keywords k JOIN projects p ON p.id = k.project_id WHERE p.workspace_id = ?', [req.auth.workspace.id]);
    let current = Number(cnt.n);
    let added = 0;
    for (const kw of list) {
      if (!withinCap(plan, 'keywords', current).ok) break;
      const r = await q('INSERT IGNORE INTO keywords (project_id, keyword, location_code, device, tags) VALUES (?, ?, ?, ?, ?)', [project.id, kw, locationCode, device, String(req.body?.tags || '').trim() || null]);
      if (r.affectedRows) { added++; current++; }
    }
    const back = safeRedirect(req.body?.back, '/seo/position-tracking');
    return reply.redirect(`${back}${back.includes('?') ? '&' : '?'}tracked=${added}`);
  });

  // Add keywords to a keyword list (existing list_id, or a new list by name). Items may carry
  // "keyword|volume|kd|intent" so a table can send its metrics along.
  app.post('/x/lists/add', { preHandler: requireAuth }, async (req, reply) => {
    const projects = await projectsFor(req, { includeHidden: true }); // same: list writes resolve hidden projects too
    const project = projects.find((p) => p.id === Number(req.body?.project)) || pickProject(req, projects);
    const wsId = req.auth.workspace.id;
    const items = splitList(req.body?.keywords).slice(0, 1000);
    let listId = Number(req.body?.list_id || 0);
    if (listId) {
      const owned = await one('SELECT id FROM keyword_lists WHERE id = ? AND workspace_id = ?', [listId, wsId]);
      if (!owned) listId = 0;
    }
    if (!listId) {
      const name = String(req.body?.name || 'My keywords').trim().slice(0, 190) || 'My keywords';
      const existing = await one('SELECT id FROM keyword_lists WHERE workspace_id = ? AND (project_id <=> ?) AND name = ?', [wsId, project?.id ?? null, name]);
      if (existing) listId = existing.id;
      else {
        const ins = await q('INSERT INTO keyword_lists (workspace_id, project_id, name, seed, location_code, source) VALUES (?, ?, ?, ?, ?, "manual")', [wsId, project?.id ?? null, name, String(req.body?.seed || name).slice(0, 250), Number(req.body?.location_code || project?.location_code || 2840)]);
        listId = ins.insertId;
      }
    }
    let added = 0;
    for (const raw of items) {
      const [kw, vol, kd, intent] = raw.split('|').map((x) => x.trim());
      const kwLower = (kw || '').toLowerCase().slice(0, 250);
      if (!kwLower) continue;
      const dup = await one('SELECT id FROM keyword_list_items WHERE list_id = ? AND keyword = ?', [listId, kwLower]);
      if (dup) continue;
      const isQ = /^(who|what|when|where|why|how|which|can|does|is|are|should)\b/.test(kwLower) ? 1 : 0;
      await q('INSERT INTO keyword_list_items (list_id, keyword, cluster, role, volume, difficulty, intent, is_question) VALUES (?, ?, "manual", "subpage", ?, ?, ?, ?)', [listId, kwLower, vol ? Number(vol) : null, kd ? Number(kd) : null, intent || null, isQ]);
      added++;
    }
    await q('UPDATE keyword_lists SET items_count = (SELECT COUNT(*) FROM keyword_list_items WHERE list_id = ?) WHERE id = ?', [listId, listId]);
    const back = safeRedirect(req.body?.back, '/seo/keyword-strategy');
    return reply.redirect(`${back}${back.includes('?') ? '&' : '?'}listed=${added}&list=${listId}`);
  });

  // Delete a keyword list (Strategy Builder).
  app.post('/x/lists/:id/delete', { preHandler: requireAuth }, async (req, reply) => {
    const id = Number(req.params.id);
    const owned = await one('SELECT id FROM keyword_lists WHERE id = ? AND workspace_id = ?', [id, req.auth.workspace.id]);
    if (owned) { await q('DELETE FROM keyword_list_items WHERE list_id = ?', [id]); await q('DELETE FROM keyword_lists WHERE id = ?', [id]); }
    return reply.redirect('/seo/keyword-strategy');
  });

  // Phase H: publish gate hook for the Social form handlers (registered before extra.js so its hook applies there).
  await app.register((await import('./routes/harvest.js')).default);

  // Phase E routes: Google OAuth connect, GHL webhook + magic link, report share links, POST form handlers.
  await app.register((await import('./routes/extra.js')).default);
  await app.register((await import('./routes/laneb.js')).default);
  // Security hardening plugin (Dec 11 suite): self-gates on SECURITY_HARDENING_GUARD — registers
  // nothing and adds no hooks while the flag is off, so this register is inert until the flip.
  await app.register((await import('./routes/security-hardening-plugin.js')).default);
  await app.register((await import('./routes/gaps1.js')).default);
  await app.register((await import('./routes/gaps2.js')).default);
  await app.register((await import('./routes/site-audit-x.js')).default); // lane S1: Site Audit PDF and public share link
  await app.register((await import('./routes/seo-logs.js')).default); // lane S5: Log File Analysis streaming upload
  await app.register((await import('./routes/seo-research.js')).default); // research desk writes + public robots.txt and sitemap.xml
  await app.register((await import('./routes/seo-fix-pack-plugin.js')).default); // SEO Parity Fix-Pack (SEO_FIX_PACK, default off): /api/seo/fix-pack/*
  await app.register((await import('./routes/seo-fix-engine-plugin.js')).default); // SEO Fix Engine (SEO_FIX_ENGINE, default off): /api/seo/fix-plans/*
  await app.register((await import('./routes/sketch-pro-plugin.js')).default); // Sketch Pro (SKETCH_PRO, default off): GET/POST /field/estimate/:id/sketch + POST /field/estimate/:id/lines/from-sketch
  await app.register((await import('./routes/seo-fix-engine-wave2-plugin.js')).default); // SEO Fix Engine Wave 2 (PR #783): /api/seo/fix-engine/v2/* — ship dark: WP push requires SEO_WP_PUSH_ENABLED=1 AND the project's seo_site_connections.push_enabled=1
  await app.register((await import('./routes/gaps3.js')).default);
  await app.register((await import('./routes/gaps4.js')).default);
  await app.register((await import('./routes/gaps7.js')).default);
  await app.register((await import('./routes/accounts.js')).default);
  await app.register((await import('./routes/push.js')).default); // push notifications (127): /account/push/*
  await app.register((await import('./routes/devices.js')).default); // 262: iPhone app devices
  await app.register((await import('./routes/demo-workspace.js')).default); // operator: App Review demo workspace (one-time)
  await app.register((await import('./routes/saas.js')).default);
  await app.register((await import('./routes/setup-wizard.js')).default); // Setup wizard: Classic /setup + ROS /ros/setup, skippable steps, seats/accounts (migration 808)
  await app.register((await import('./routes/brand-kit.js')).default); // Brand Kit: Classic /settings/brand + ROS /ros/settings/brand (migration 903, BRAND_KIT)
  await app.register((await import('./routes/video-editor.js')).default); // Video Editor: Classic /apps/video-editor + ROS /ros/apps/video-editor (migration 942, VIDEO_EDITOR)
  await app.register((await import('./routes/library.js')).default);
  await app.register((await import('./routes/ios-public.js')).default); // ROS Apple layer: public /privacy + /support (App Store review)
  await app.register((await import('./routes/marketing-pages.js')).default); // Ad-matched landing pages: /features/*, /for/*, /pricing, /es/* mirrors + /llms.txt (src/marketing/catalog.js)
  await app.register((await import('./routes/connect-ai.js')).default); // G-24: public "Connect your AI" page (/connect-ai) — key templates + per-client MCP configs + paste-the-brief fallback
  await app.register((await import('./routes/agent-directory.js')).default); // G-04: agent-directory listings — server card + directory package + Copilot manifest/plugin + /directories status page, AGENT_DIRECTORY flag-gated, never in catalog/sitemap
  await app.register((await import('./routes/a2a.js')).default); // G-03: A2A agent card (/.well-known/agent-card.json) + /a2a-agent status page + POST /a2a delegation endpoint, A2A flag-gated, never in catalog/sitemap
  await app.register((await import('./routes/founding-presale.js')).default); // Founding pre-sell page ($37 launch, Lane j): /founding-presale + checkout, FOUNDING_PRESALE flag-gated, noindex, never in catalog/sitemap
  await app.register((await import('./routes/pros-public.js')).default); // public business profiles: /pros/<domain>/ (migration 813)
  await app.register((await import('./routes/billing.js')).default);
  await app.register((await import('./routes/paid-signup.js')).default); // Paid public signup: /signup/complete landing (Dec 19, 2026)
  if (config.aiWorkspaceCaps) await app.register((await import('./routes/ai-usage.js')).default);
  await app.register((await import('./routes/partials.js')).default);
  await app.register((await import('./routes/crm.js')).default);
  await app.register((await import('./routes/lsa.js')).default); // Google LSA leads: /crm/lsa settings + import (owner/admin)
  await app.register((await import('./routes/booking.js')).default);
  await app.register((await import('./routes/ics.js')).default); // 105: /ics/<token>.ics
  await app.register((await import('./routes/crm-calls-export.js')).default); // wave 2 lane 18: /crm/export/calls.csv
  await app.register((await import('./routes/email-dashboard-export.js')).default); // W2.4 GHL-302: /crm/export/email-dashboard.csv
  await app.register((await import('./routes/crm-dashboard-export.js')).default); // W7.1 D-A1-099: /crm/export/dashboard.csv
  await app.register((await import('./routes/testimonials.js')).default); // wave 2 lane 18: /q/<token> testimonial collector
  await app.register((await import('./routes/rentals.js')).default); // wave 2 lane 18: /r/<token> public rental page
  await app.register((await import('./routes/calendar-connect.js')).default); // wave 2 lane 18: /connect/microsoft (Outlook calendar)
  await app.register((await import('./routes/live-edit-plugin.js')).default); // Live Edit + Annotate (LIVE_EDIT, migration 941): /api/live-edit/* owner-session panel API
  await app.register((await import('./routes/hooks.js')).default); // 106: public inbound webhooks /hooks/in/<token>
  await app.register((await import('./routes/public-intake.js')).default); // public form intake POST /api/public/intake (HMAC, migration 376)
  await app.register((await import('./routes/social-hooks.js')).default); // wave 2 lane 13: /hooks/social/<token> (Meta comments + leads, Google lead forms)
  await app.register((await import('./routes/phone-hooks.js')).default); // lane 16: signed carrier webhooks /hooks/phone/<token>/<kind>
  await app.register((await import('./routes/field-voice-hooks.js')).default); // RX-w7-03: AI Receptionist carrier webhooks /hooks/voice/<token>/<kind>
  await app.register((await import('./routes/shopify-hooks.js')).default); // W4.1 GHL-496: Shopify order webhook /hooks/shopify/<token> (CRM_SHOPIFY_ENABLED)
  await app.register((await import('./routes/whatsapp-hooks.js')).default); // 2026-10-31: Meta WhatsApp Cloud API webhooks /hooks/whatsapp/<token>
  await app.register((await import('./routes/documents.js')).default);
  await app.register((await import('./routes/pay-files-w61.js')).default); // W6.1: staff files on documents and product pictures
  await app.register((await import('./routes/contract-sign-w63.js')).default); // W6.3: /ct/<token> the signer's page for a contract; staff files on contracts
  await app.register((await import('./routes/pay-public.js')).default); // wave 2 lane 17: /pay/<token>, /d/<token>/pay, /hooks/pay/<token>
  await app.register((await import('./routes/pay-staff.js')).default); // wave 2 lane 17: /crm/export/payments.csv
  await app.register((await import('./routes/invoice-export.js')).default); // roofr-k (333): /crm/export/invoices.csv
  await app.register((await import('./routes/proposals.js')).default);
  await app.register((await import('./routes/jn-parity.js')).default); // PR #772: JN-072/140/170 + loan tracker form endpoints
  await app.register((await import('./routes/pm-photos.js')).default); // 2026-11-01: Listing photos bytes (images, upload, queue, zip) proxied to lux-photo
  await app.register((await import('./field/doc-signing.js')).signingRoutes); // doc-signing (2026-10-04): /s/<token> public signing page + signature image
  await app.register((await import('./routes/links.js')).default);
  await app.register((await import('./routes/widgets.js')).default);
  await app.register((await import('./routes/social-approve.js')).default); // Batch S D-A5-005: public social approval links
  await app.register((await import('./routes/social-login.js')).default); // Batch S GHL-264/265/267: social OAuth login flow
  await app.register((await import('./routes/mailbox-login.js')).default); // Batch R2 D-A2-020: one-click Gmail / Outlook mailbox sign-in
  await app.register((await import('./routes/email-wizard-login.js')).default); // Connect Email wizard: OAuth callbacks for sending connections (EMAIL_WIZARD)
  await app.register((await import('./routes/shell.js')).default);
  await app.register((await import('./routes/jn109.js')).default); // 109: /status, workspace switch, settings shortcuts
  await app.register((await import('./routes/sites-public.js')).default); // GHL lane 11: native sites /site/<slug>
  await app.register((await import('./routes/sites-staff.js')).default); // GHL lane 11: builder draft preview
  await app.register((await import('./routes/agency.js')).default); // lane 15 (304-305): /agency, snapshots, SaaS plans, rebilling, affiliates, white-label
  await app.register((await import('./routes/ad-preview.js')).default); // Batch T D-A5-043: /share/ad-preview/<token> public ad preview
  await app.register((await import('./routes/settings-extra.js')).default); // lane 15 (307): domains, lead scoring, tracking script, labs, WhatsApp
  await app.register((await import('./routes/settings-i.js')).default); // lane I (331): company profile, preferences, own profile, catalog CSV
  await app.register((await import('./routes/settings-w16.js')).default); // W1.6: own email signature, in-app feedback
  await app.register((await import('./routes/access-w16.js')).default); // W1.6: log in as another user, ownership transfer, support access, team across workspaces
  await app.register((await import('./routes/sso.js')).default); // W1.7: Sign in with Google and single sign-on (both off by flag)
  await app.register((await import('./routes/language.js')).default); // W1.7 D-A1-101: platform and outbound language
  await app.register((await import('./routes/oauth.js')).default); // lane 15 (306): OAuth provider, developer apps, marketplace
  await app.register((await import('./routes/chat-widget.js')).default); // GHL lane 2: public website chat /wc/<token>/...
  await app.register((await import('./routes/phone-dni.js')).default); // W9.3 GHL-750: pool-number script and visit endpoint (CRM_PHONE_DNI=1)
  if (config.crm.mediaLibrary) await app.register((await import('./routes/media-library.js')).default); // GHL parity W5.6 (GHL-744, D-A1-056): /crm/media-library/file/:id and the share link /m/<token> (CRM_MEDIA_LIBRARY)
  if (config.crm.qrCardPage) await app.register((await import('./routes/card-page.js')).default); // lane L (D-A4-088): public business card page /card/<token> (CRM_QR_CARD_PAGE)
  if (config.crm.events) await app.register((await import('./routes/event-public.js')).default); // GHL parity W8.6 D-A5-103: public event page /ev/<token> (CRM_EVENTS)
  if (config.crm.fieldRequests && config.crm.fieldRequestPage) await app.register((await import('./routes/field-requests.js')).default); // lane B D-A2-048: public job request page /jr/<token> (CRM_FIELD_REQUESTS + CRM_FIELD_REQUEST_PAGE)
  await app.register((await import('./routes/conversation-files.js')).default); // W2.1: message attachments, signed file links, signed upload link
  await app.register((await import('./routes/communication.js')).default); // jn107: pixel, unsubscribe, notifications, email settings
  await app.register((await import('./routes/email-w23.js')).default); // W2.3: signed provider events, sender verification link, topic preferences page
  await app.register((await import('./routes/lane12.js')).default); // GHL lane 12: public countdown timers /cd, affiliate links /a and portal /affiliate
  // ---- r13-crm ----
  await app.register((await import('./routes/r13-crm.js')).default); // BQ-19 click redirect /k/<token>/<n> + contract PDFs
  // ---- end r13-crm ----
  await app.register((await import('./routes/field-report-builder.js')).default); // jn108: report .xlsx + full data export zip
  await app.register((await import('./routes/books.js')).default); // Books: /books/accounts/:id, /books/journal/new|:id, /books/reports/:key -> tool pages, requireApp('books')
  await app.register((await import('./routes/measure.js')).default); // Field measure: KyFromAbove imagery proxy + report PDF
  await app.register((await import('./routes/measure-gate.js')).default); // owner-only measure accuracy gate (upload + run in the app)
  await app.register((await import('./routes/estimating.js')).default); // estimating lane: GET /field/estimate/:id.xml (Cotality import vocabulary)
  await app.register((await import('./routes/simple.js')).default);
  await app.register((await import('./routes/crm-today.js')).default); // journey: /crm/today/* actions
  await app.register((await import('./routes/mobile-k.js')).default); // lane K: phone screens /crm/mobile/* (flags CRM_MOBILE_*, default off)
  await app.register((await import('./routes/concierge.js')).default); // Concierge Plan A: GET /concierge/moves/new (spec URL) behind requireApp('concierge')
  // ---- documents lane (2026-10-04): authenticated download of job/project documents (never served from public/) ----
  await app.register((await import('./field/documents.js')).documentRoutes);
  // ---- end documents lane ----
  await app.register(planUploadLink.default); // plan-api-access: public plan upload link /api/v1/field/upload/<token> (GET form, POST file)
  await app.register((await import('./routes/notes.js')).default, { projectsFor, pickProject });
  await app.register((await import('./routes/field-photos.js')).default); // field photos upload + REST + public JSON (lane 1)
  await app.register((await import('./routes/field-share.js')).default); // public share pages, showcase, report pages, widgets (lane 5)
  await app.register((await import('./routes/view-exports.js')).default); // SEO lane S4: report/tool share links, PDF and Excel (migration 252)
  await app.register((await import('./routes/field-sub-bids.js')).default); // public sub-bid portal /share/bid/<token> (migration 246)
  await app.register((await import('./routes/field-work-order-share.js')).default); // Roofr lane C: crew lead's work order /share/work-order/<token> + staff PDF (migration 324)
  await app.register((await import('./routes/pm-tour-share.js')).default); // realty lane 248: /share/tour/<token> and the tour PDF
  await app.register((await import('./routes/account-export.js')).default); // R5b (261): owner-only whole-account data export
  await app.register((await import('./routes/address-suggest.js')).default); // address boxes: signed-in lookup /address/suggest (the public one is /estimate/<token>/address)
  await app.register((await import('./routes/estimator.js')).default); // Roofr parity lane 3: the public Instant Estimator /estimate/<token> (migration 258)
  await app.register((await import('./api/ai-booking.js')).default); // G-01: machine-readable availability/book/quote surface for AI answer engines (AI_BOOKING, default off)
  await app.register((await import('./routes/pm-share.js')).default); // realty field RF3: the owner portal /share/owner/<token>
  await app.register((await import('./routes/pm-facility-links.js')).default); // PM Facility Links (895): owner-financial + per-worker links, dark behind PM_FACILITY_LINKS=1
  await app.register((await import('./routes/member-share.js')).default); // GHL wave 2 lane 10: member portal /share/member/<token> and /share/verify/<code>

  // API v1 (REST, OpenAPI, docs) and the remote MCP endpoint. Bearer rh_ keys; see docs/API.md, docs/MCP.md.
  // Pack scope project resolution (Dec 23, 2026): an explicit body/query
  // project outside the workspace still 404s from ownedProject, exactly like
  // dispatch. A project id that comes ONLY from the rh_project cookie is a
  // remembered preference, not a request: when it has gone stale (the project
  // was deleted from another session or device; the cookie lives a year) it
  // heals to the workspace's first owned project instead of 404ing every
  // pack-scoped page — the same tolerance pickProject gives Classic pages and
  // syncLoginProjectCookie applies at login. Bare ROS links (the destination
  // tiles) rely on the cookie, so a stale one killed ROS while Classic worked.
  const resolvePackProject = async (workspaceId, req) => {
    const explicit = req.body?.project || req.query?.project;
    const wanted = Number(explicit || req.cookies?.rh_project) || null;
    if (explicit || !wanted) return ownedProject(workspaceId, wanted);
    return ownedProject(workspaceId, wanted).catch(() => ownedProject(workspaceId, null));
  };

  // Next-Wave 5-Pack (migrations 642-645, ship dark: outbound off, screening draft-only).
  // The mounter's getScope is synchronous, so the tenant scope is resolved once per request
  // in this preHandler from the session (workspace + owned project, never a client-supplied
  // workspace) plus the money.view permission, and handed over on req.nwScope.
  await app.register(async (nwApp) => {
    nwApp.addHook('preHandler', async (req) => {
      req.nwScope = { workspaceId: 0, projectId: 0, userId: null, canViewMoney: false };
      const workspaceId = req.auth?.workspace?.id;
      if (!workspaceId) return;
      const project = await resolvePackProject(workspaceId, req);
      const scope = { workspaceId, projectId: project.id, userId: req.auth.user?.id ?? null };
      req.nwScope = { ...scope, canViewMoney: await teamCan(scope, 'money.view') };
    });
    nwApp.setErrorHandler((err, req, reply) => {
      const code = Number(err?.statusCode || err?.status || 500);
      return reply.code(code).send({ error: code >= 500 ? 'internal_error' : String(err.message || 'error') });
    });
    mountNextWave5Pack(nwApp, { getScope: (req) => req.nwScope || { workspaceId: 0, projectId: 0, userId: null, canViewMoney: false } });
  });

  // Pack D (migrations 680-689) + Pack F (migrations 695-699), ship dark: every outbound
  // surface behind a flag defaulting OFF, owner settings (margin, terms, catalog costs)
  // left NULL. Same session-scope pattern as the 5-Pack: the tenant scope is resolved
  // once per request from the session (workspace + owned project only) plus money.view.
  await app.register(async (packApp) => {
    packApp.addHook('preHandler', async (req, reply) => {
      req.packScope = { workspaceId: 0, projectId: 0, userId: null, canMoney: false, planCode: 'free' };
      const workspaceId = req.auth?.workspace?.id;
      if (!workspaceId) return;
      // Trust reads a verified host. Client provisioning checks a direct agency owner and
      // a saved plan independently. Neither route grants a Pack D project scope.
      if (req.routeOptions.url === '/trust' || req.routeOptions.url === '/api/launch/agency/child-workspaces') return;
      // The public launch brief also works before the first project. Never use a stale
      // selection from another business or expose an authenticated pack scope here.
      if (config.publicTrustCenter && ['/trust', '/trust/terms', '/trust/dpa'].includes(req.routeOptions.url)) return;
      if (config.verticalAgentLanding && req.routeOptions.url === '/verticalagent') {
        req.landingHasProjects = !!await ownedProject(workspaceId, null);
        return;
      }
      const project = await resolvePackProject(workspaceId, req);
      if (!project) {
        const explicit = req.body?.project || req.query?.project || req.body?.project_id || req.query?.project_id;
        const urlPath = String(req.url || '').split('?')[0];
        if (!explicit && req.method === 'GET' && urlPath.startsWith('/ros/') && !urlPath.startsWith('/ros/api/')) {
          const anyProject = await ownedProject(workspaceId, null);
          if (!anyProject) return reply.redirect('/setup');
        }
        throw Object.assign(new Error('Project not found'), { statusCode: 404 });
      }
      const scope = { workspaceId, projectId: project.id, userId: req.auth.user?.id ?? null };
      req.packScope = { ...scope, canMoney: await teamCan(scope, 'money.view'), planCode: req.auth.workspace?.plan || 'free' };
    });
    packApp.setErrorHandler((err, req, reply) => {
      const code = Number(err?.statusCode || err?.status || 500);
      return reply.code(code).send({ error: code >= 500 ? 'internal_error' : String(err.message || 'error') });
    });
    const getScope = (req) => req.packScope || { workspaceId: 0, projectId: 0, userId: null, canMoney: false, planCode: 'free' };
    mountPackD(packApp, { getScope, getHealthState: async () => { try { await one('SELECT 1 AS ok'); return { ok: true, db_connected: true }; } catch { return { ok: false, db_connected: false }; } } });
    mountPackF(packApp, { getScope });
    // Grand Finale (646-649) shares this context; its mounter names the money flag canViewMoney.
    mountV1GrandFinale(packApp, { getScope: (req) => { const s = getScope(req); return { ...s, canViewMoney: s.canMoney }; } });
    mountPackE(packApp, { getScope });
    mountPackG(packApp, { getScope });
    mountPackH(packApp, { getScope });
    mountPackI(packApp, { getScope });
    if (config.oneWaveClosure) {
      await packApp.register(async (closureApp) => {
        closureApp.addHook('preHandler', closureAccess);
        const pool = getPool();
        if (!pool) throw new Error('One-Wave Closure requires MariaDB');
        mountOneWaveClosure(closureApp, {
          pool,
          getScope(req) {
            const s = getScope(req);
            return { ...s, planKey: s.planCode };
          },
          flags: { CRR_2048_LIVE_ENABLED: false, PROPOSAL_NUDGE_SEND_ENABLED: false },
        });
      });
    }
    mountPackB(packApp, { getScope, store: createMariaDBPackBStore() });
    mountPackA(packApp, { getScope, store: createMariaDBPackAStore() });
    mountPackC(packApp, { getScope, store: createMariaDBPackCStore() });
    // RankHub Flows (PR #788): mounted only when RANKHUB_FLOWS=1; otherwise never invoked (0 routes, ship dark).
    if (config.flows?.enabled) {
      mountRankHubFlows(packApp, {
        getScope,
        pool: getPool(),
        // Real spine adapters (2026-12-14): without these, rankhub.* nodes
        // ran draft_simulated in production. Email/SMS nodes are draft
        // nodes by construction and stay approval-gated either way.
        spineAdapters: createRankHubSpineAdapters({ pool: getPool() }),
        env: process.env,
        enabled: true,
      });
    }
    // Agent Library v1 (migration 830): mounted only when AGENT_LIBRARY=1; otherwise never invoked (0 routes, ship dark).
    if (config.agentLibrary) {
      mountAgentLibrary(packApp, { getScope, pool: getPool(), enabled: true });
    }
    // CompanyCam Pro: mounted only when COMPANYCAM_PRO=1; otherwise never invoked (0 routes, ship dark).
    if (config.companycamPro?.enabled) {
      mountCompanyCamPro(packApp, {
        getScope,
        getShellContext: (req, scope) => {
          const inRos = resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app';
          const qs = scope?.project_id ? `?project=${encodeURIComponent(String(scope.project_id))}` : '';
          return {
            inRos,
            backHref: inRos ? `/ros/capture${qs}` : `/field/photos${qs}`,
            backLabel: inRos ? 'Capture' : 'Field Photos',
            libDock: inRos && req.auth ? buildRosDock(req) : null,
            currentPath: '/cam',
            icon,
          };
        },
        pool: getPool(),
        env: process.env,
        enabled: true,
        requireCsrf: true,
      });
    }
    // CompanyCam Plus: mounted only when FIELD_COMPANYCAM_PLUS=1; otherwise never invoked (0 routes, ship dark).
    // Before Dec 20, 2026 the plugin was not registered anywhere, so the flag could never take effect.
    if (config.companycamPlus) {
      await companyCamPlusPlugin(packApp, { getScope, enabled: true });
    }
    // Keep ROS-specific permission checks out of the other packs. Each request
    // supplies its own verified identity to the shared adapter.
    if (config.rosFullSuite?.enabled) {
      await packApp.register(async (rosApp) => {
        const resolveScope = installRosRequestScope(rosApp, {
          permissionsFor, can, rosContext, gateDecision, areaDecision, canSeeJob, one,
        });
        mountLearn(rosApp);
        mountJourney(rosApp);
        mountLaunchStudio(rosApp);
        mountWebsiteHealth(rosApp);
        mountProductionReview(rosApp);
        mountFence(rosApp);
        mountHiring(rosApp);
        mountConciergeReferrals(rosApp);
        mountOffice(rosApp);
        registerRealtySales(rosApp);
        const store = createRosStoreAdapter(resolveScope);
        registerRosAllRoutes(rosApp, { enabled: true, store });
        registerStrategyResourceRoutes(rosApp, store);
        registerEmailWizardRoutes(rosApp, store);
        registerHarnessPackagingRoutes(rosApp, store); // Harness packaging (HARNESS_PACKAGING, default off): /ros/settings/plan
        registerReferralRosRoutes(rosApp, store); // Referral pilot (REFERRALS, default off): /ros/settings/referrals
        registerFieldSeo2029RosRoutes(rosApp, store); // 2029 Field-to-Search & Agentic Hub (SEO_FIELD_2029, default off): /ros/grow/field-2029
        registerProsProfileRoutes(rosApp, store); // Public business profile editor: /ros/settings/profile (owner only; page itself gated by the per-project public toggle)
        registerApiMcpSettingsRoutes(rosApp, store); // Settings > API & MCP: /ros/settings/api-mcp (the Classic /settings/api-keys twin; master key owner-only)
        registerHarnessSettingsRoutes(rosApp, store); // Harness Wave 1 (HARNESS_BRIEF, default off): /ros/settings/harness, the owner's constitution editor
        registerHarnessCustodyRosRoutes(rosApp); // Harness Stage 9 (HARNESS_CUSTODY_EXPORT, default off): /ros/settings/harness/custody + custody-export download (404s while off)
        registerHarnessWorklogRosRoutes(rosApp); // Harness Wave 2 (HARNESS_WORKLOG, default off): /ros/work-log/ai-activity
        registerHarnessSpineRosRoutes(rosApp); // G-09 (HARNESS_SPINE, default off): /ros/spine/job-context
        registerHarnessPolicyRosRoutes(rosApp, store); // Harness Wave 3 (HARNESS_POLICY, default off): /ros/settings/ai-permissions
        registerHarnessSopsRosRoutes(rosApp, store); // Harness Wave 5 (HARNESS_SOPS, default off): /ros/settings/sops
        registerHarnessBrainRosRoutes(rosApp, store); // Harness Wave 6 (HARNESS_BRAIN, default off): /ros/settings/brain
        registerHarnessCustomToolsRosRoutes(rosApp, store); // Harness Wave 8a (HARNESS_CUSTOM_TOOLS, default off): /ros/settings/custom-tools
        registerHarnessTabRosRoutes(rosApp, store); // Harness Tab (HARNESS_TAB, default off): /ros/harness — the unified Harness home (404s while off)
        registerHarnessSeatsRosRoutes(rosApp, store); // Harness Wave 8c (HARNESS_SEATS, default off): /ros/settings/seat — the seat's own settings page (404s while off)
        registerHarnessBridgeRosRoutes(rosApp, store); // Portable Agent Bridge & BYO-AI Kit (HARNESS_BRIEF, default off): /ros/settings/agent-bridge (404s while off)
        registerNetLifeRosRoutes(rosApp, store); // Net Life NL-A (NET_LIFE, default off): /ros/net-life — the seat's own personal layer (404s while off)
        registerSitesRosRoutes(rosApp, store); // Website Builder WB-2 (WEBSITE_BUILDER, default off): /ros/sites — catalog + Agentic Editor (404s while off)
        registerMerchRoutes(rosApp, store); // Merch Wave 1 (MERCH, default off): /ros/merch* over the shared inventory engine
        registerShelfRoutes(rosApp, store); // Shelf v1 (MERCH, default off): /ros/shelf* store-owner layer over the same engine (migration 892)
        mountCompanies(rosApp);
        mountTerritoryBoard(rosApp, { readResources: readStrategyResources });
        mountMarketBenchmark(rosApp);
        mountWeekly(rosApp);
      });
    }
  });

  mountRankHubBigDeployPacks(app);

  await app.register((await import('./api/v1.js')).default);
  await app.register((await import('./api/mcp.js')).default);

  app.setErrorHandler((err, req, reply) => {
    const raw = Number(err?.statusCode || err?.status || (err?.validation ? 400 : 500));
    const code = Number.isInteger(raw) && raw >= 400 && raw < 600 ? raw : 500;
    if (code >= 500) {
      req.log.error({ err }, 'unhandled request error');
      if (reply.sent) return;
      if (req.headers.accept?.includes('text/html')) {
        return reply.code(code).type('text/plain; charset=utf-8').send('Internal Server Error');
      }
      return reply.code(code).send({ error: 'internal_error' });
    }
    if (reply.sent) return;
    return reply.code(code).send({
      statusCode: code,
      ...(err?.code ? { code: String(err.code) } : {}),
      error: String(err?.name || 'Error'),
      message: String(err?.message || 'Bad request'),
    });
  });

  app.setNotFoundHandler(async (req, reply) => {
    reply.code(404);
    if (req.headers.accept?.includes('text/html')) return reply.page('errors/404.ejs', { title: 'Not found', auth: req.auth, projects: [], project: null, embed: false });
    return { error: 'not found' };
  });

  return app;
}

// Small formatter for views.
export function fmt(v, kind = 'num') {
  if (v == null || v === '' || Number.isNaN(v)) return '—';
  // Under $1: at most 4 decimals, trailing zeros trimmed to a floor of 2 ($0.02, $0.018, $0.0036); $1 and up: cents.
  if (kind === 'usd') return Math.abs(Number(v)) < 1 ? fmtUsd(v) : `$${Number(v).toFixed(2)}`;
  if (kind === 'pct') return `${Number(v).toFixed(1)}%`;
  if (kind === 'int') return Math.round(Number(v)).toLocaleString('en-US');
  if (kind === 'compact') {
    // 33.1K, 1.3K, 2.4M: whole numbers for tables (the exact value goes in a title attribute).
    const n = Number(v); const a = Math.abs(n);
    if (a < 1000) return Math.round(n).toLocaleString('en-US');
    const [div, unit] = a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : [1e3, 'K'];
    const x = n / div;
    return `${Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 10) / 10}${unit}`;
  }
  // "Oct 4, 2026": the same UTC calendar day the ISO slice gave, in words. Unparseable input reads '—'.
  if (kind === 'date') return fmtLocal(v, 'UTC', 'date');
  if (kind === 'datetime') return new Date(v).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  if (typeof v === 'number') return v >= 1000 ? Math.round(v).toLocaleString('en-US') : String(Math.round(v * 100) / 100);
  return String(v);
}
