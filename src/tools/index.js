// Loads every toolkit's handlers. Each phase owns its own file(s):
//   seo.js (B)  seo-engines.js (C: site-audit, position-tracking, sensor, authority-score, on-page-checker)
//   ai.js (E)   traffic.js (E)   local.js (D)
//   content.js  (D)           ads.js (D)  pr.js (E)        social.js (E)
//   reports.js  (E)           apps.js (E)
// A toolkit file that does not exist yet leaves its tools on the honest placeholder.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const modules = ['seo', 'seo-links', 'seo-domain', 'seo-engines', 'ai', 'traffic', 'local', 'content', 'ads', 'pr', 'social', 'social-planner', 'reports', 'apps', 'harvest', 'gbp-optimizer', 'playbook', 'quick-audit', 'quick-tools', 'crm', 'crm-calendars', 'crm-calendar-setup', 'crm-conversations', 'crm-workflows', 'crm-payments', 'crm-sites', 'crm-sites-builder', 'crm-reputation', 'crm-phone', 'crm-reporting', 'crm-leads', 'crm-objects', 'crm-reporting-extra', 'crm-lane-h', 'crm-dashboard-widgets', 'crm-dashboards', 'crm-launchpad', 'crm-ai', 'seo-optimizer', 'seo-ai-optimizer', 'aiseo-workbench', 'seo-redesign', 'seo-uiux', 'field', 'field-photos', 'field-photo-inbox', 'field-share', 'field-sub-bids', 'field-roofr', 'field-roofr-h', 'field-plan', 'field-plan-ai', 'field-estimator', 'field-estimator-embed', 'field-receptionist', 'field-jn109', 'field-report-builder', 'field-photo-ai', 'field-dispatch', 'field-orders-list', 'field-chat', 'seo-broken-links', 'seo-discovery', 'seo-logs', 'seo-indexnow', 'seo-url-inspection', 'directory-tracker', 'citations', 'field-home', 'concierge', 'concierge-referrals', 'books', 'books-reports', 'books-bank', 'books-payables', 'field-pm', 'field-pm-leases', 'field-pm-listing', 'field-pm-offers', 'pm-photos', 'books-compliance', 'books-planning', 'books-p7b', 'books-realty-sheet', 'books-qbo', 'books-qbo2', 'office', 'grow-hub', 'grow-journey', 'grow-launch', 'grow-territory', 'grow-stock', 'grow-board', 'grow-ops', 'g14-stubs', 'aeo-pack'];
for (const m of modules) {
  if (fs.existsSync(path.join(here, `${m}.js`))) await import(`./${m}.js`);
}
if (fs.existsSync(path.join(here, 'crm-memberships.js'))) await import('./crm-memberships.js'); // GHL wave 2 lane 10: Memberships
// FlexMLS Classic UI (2026-12-20): the /realty/* handlers exist only while FLEXMLS_UI=1 —
// the same flag gates the toolkit in src/ia.js, so flag-off leaves no trace in either.
if (config.flexmlsUi) await import('./realty.js');
// G-06 (2026-12-27): research-query content engine — exists only while CONTENT_ENGINE=1,
// exactly like the ia.js catalog entry, so flag-off leaves no trace in either.
if (config.seo.contentEngine && fs.existsSync(path.join(here, 'content-engine.js'))) await import('./content-engine.js');

// Lane A (Site Audit depth, keyword pages, project home) wraps or replaces handlers registered above,
// so it loads last. local-volume wraps the keyword pages (Volume switch), so it comes after seo-keywords.
// backlink-engine wraps seo/backlinks + seo/referring-domains (seo-links), so it loads in this late pass too.
// field-jn105 wraps field/job (Tasks tab) on top of field.js, so it loads in this pass too.
for (const m of ['seo-audit', 'seo-keywords', 'project-home', 'local-volume', 'backlink-engine', 'field-jn105', 'field-schedule' /* field quick wins (B): Schedule tab, wraps field-jn105 */, 'field-job-work-orders' /* L4 (RX-w1-37): Work orders panel on the job page; wraps field/job */, 'field-visits' /* lane B D-A2-136: arrival window and visit statuses, wraps field-schedule; hands through while CRM_FIELD_VISITS is off */, 'crm-email' /* jn107: Email from a field job */, 'seo-research' /* research desk: stored SERP rows, issue history, work, timeline */]) {
  if (fs.existsSync(path.join(here, `${m}.js`))) await import(`./${m}.js`);
}
// ---- GHL parity lane 12 (2026-10-19): email depth, deliverability, brand boards, countdown timers, affiliate manager. Wraps crm/campaigns, so it loads after crm-email.js above. ----
if (fs.existsSync(path.join(here, 'crm-email-lane12.js'))) await import('./crm-email-lane12.js');
// ---- G-25 Payments Agent (2026-12-27, migration 953): books/payments-agent tool, only while PAYMENTS_AGENT is on ----
if (config.books?.paymentsAgent && fs.existsSync(path.join(here, 'books-payments-agent.js'))) await import('./books-payments-agent.js');
// ---- Brand Kit (2026-12-20, migration 903): field/brand-kit toolset, only while BRAND_KIT is on ----
if (config.brandKit && fs.existsSync(path.join(here, 'brand-kit.js'))) await import('./brand-kit.js');
if (config.crm.events) await import('./crm-events-w86.js'); // GHL parity W8.6 D-A5-103: /crm/events (CRM_EVENTS only)
// GHL parity W5.6 (GHL-744, D-A1-056): /crm/media-library (CRM_MEDIA_LIBRARY only)
if (config.crm.mediaLibrary) await import('./crm-media-library.js');
// GHL parity W7.2 (GHL-334): /crm/messaging-analytics (CRM_MESSAGING_ANALYTICS only)
if (config.crm.messagingAnalytics) await import('./crm-messaging-analytics.js');
// GHL parity W10.9 (D-A1-063): /crm/project-lists (CRM_PROJECT_LISTS only)
if (config.crm.projectLists) await import('./crm-project-lists.js');
// ---- end lane 12 ----
// ---- GHL parity W2.2 (migration 355): own sending providers, unsubscribe style, test and risk check, sequences, email folders, HTML import, template sharing ----
if (fs.existsSync(path.join(here, 'crm-email-w22.js'))) await import('./crm-email-w22.js');
// ---- end W2.2 ----
// ---- GHL parity W2.5 (migration 358): domains, number checks, default phone preferences, port-in and number moves, A2P filing ----
if (fs.existsSync(path.join(here, 'crm-channels-w25.js'))) await import('./crm-channels-w25.js');
// ---- end W2.5 ----
// ---- GHL parity W2.3 (migration 356): email statistics, sender and compliance, system emails and block library, reputation; wraps crm/campaigns and crm/brand-boards ----
if (fs.existsSync(path.join(here, 'crm-email-w23.js'))) await import('./crm-email-w23.js');
// ---- end W2.3 ----
// ---- GHL parity W3.1 (migration 359): calendar tools (workspace settings, messages, embed code, troubleshooter, activity, deleted calendars) ----
if (fs.existsSync(path.join(here, 'crm-calendars-w31.js'))) await import('./crm-calendars-w31.js');
// ---- end W3.1 ----
// ---- lane B (GHL parity, 2026-11-13): Jobs > Requests (D-A2-135, D-A2-048), only with CRM_FIELD_REQUESTS ----
if (config.crm.fieldRequests) await import('./field-requests.js');
// ---- Data Router Phase 1 (2026-12-14): the datarouter toolkit handlers, only with DATA_ROUTER ----
if (config.dataRouter) await import('./data-router.js');
// ---- Shelf v1 (2026-12-18): the field/shelf Classic + harness/MCP handler, only with MERCH ----
if (config.merchEnabled) await import('./shelf.js');
// ---- Net Life Stage NL-A (2026-12-18): the netlife toolkit handlers, only with NET_LIFE ----
if (config.netlife?.enabled) await import('./netlife.js');
// ---- Website Builder WB-2 (2026-12-19): the sites toolkit handlers, only with WEBSITE_BUILDER ----
if (config.websites?.enabled) await import('./sites.js');
// ---- Harness Wave 1 (2026-12-14): the harness toolkit handlers, loaded whenever any harness toolkit flag is on ----
if (config.harness?.brief || config.harness?.worklog || config.harness?.policy || config.harness?.sops || config.harness?.delegate || config.harness?.brain || config.harness?.customTools || config.harness?.seats || config.harness?.verticalPacks || config.harness?.fieldCapture || config.harness?.moneyOut || config.harness?.detectors || config.flows?.routinesEnabled) await import('./harness.js');
// ---- Site Harness (Phase 4): harness/site-* handlers, only with SITE_HARNESS ----
if (config.siteHarness?.enabled) await import('./site-harness.js');
// ---- Lead Builder (2026-12-22): grow/lead-builder handlers, only with LEAD_BUILDER ----
if (config.leadBuilder) await import('./lead-builder.js');
// ---- GTM Harness (2026-12-23): apps/gtm-harness handlers (the App Factory's Launch stage since the Dec 24, 2026 merge; grow/gtm-harness is its alias), only with GTM_HARNESS ----
if (config.gtmHarness) await import('./gtm-harness.js');
// ---- App Factory work records (Phase 6.1, 2026-12-24): apps/factory over the Idea to Launch app's own store ----
if (fs.existsSync(path.join(here, 'apps-factory.js'))) await import('./apps-factory.js');
// ---- Activation Funnel (Referral pilot Phase A, 2026-12-26): harness/activation-funnel, the launch scoreboard read ----
if (fs.existsSync(path.join(here, 'harness-activation.js'))) await import('./harness-activation.js');
// ---- Video Editor (2026-12-25): apps/video-editor handlers + the video/render job registration, only with VIDEO_EDITOR ----
if (config.videoEditor && fs.existsSync(path.join(here, 'apps-video-editor.js'))) await import('./apps-video-editor.js');
// ---- Live Edit + Annotate (2026-12-25): harness/live-edit annotation handlers, only with LIVE_EDIT ----
if (config.liveEdit) await import('./harness-live-edit.js');
// ---- end lane B ----
// ---- doc-signing (2026-10-04): wraps field/job + field/documents for Request signature / Sign as me (src/field/doc-signing.js) ----
{
  const { registerTool, getTool } = await import('./registry.js');
  (await import('../field/doc-signing.js')).installSigningTools({ registerTool, getTool });
}
// ---- end doc-signing ----
// ---- r11-seo ----
// BUG-067: portfolio audit CSV writes Actions as text, not JSON (reports.js wraps the harvest.js handler after it loads).
{
  const { registerTool, getTool } = await import('./registry.js');
  (await import('./reports.js')).installCsvActionFlatten({ registerTool, getTool });
}
// ---- end r11-seo ----
// ---- r12-sales ----
// BQ-05: /field/performance (sales performance dashboards).
if (fs.existsSync(path.join(here, 'field-performance.js'))) await import('./field-performance.js');
// ---- estimating (2026-11-01) ----
// Cotality Estimate parity: field/estimates + field/estimate (src/tools/field-estimating.js), after field-roofr.js whose helpers it shares.
if (fs.existsSync(path.join(here, 'field-estimating.js'))) await import('./field-estimating.js');
if (fs.existsSync(path.join(here, 'field-job-files.js'))) await import('./field-job-files.js');
if (fs.existsSync(path.join(here, 'field-job-forms.js'))) await import('./field-job-forms.js');
if (fs.existsSync(path.join(here, 'field-claim.js'))) await import('./field-claim.js');
// ---- end estimating ----
// ---- end r12-sales ----
// ---- r13-seo ----
// API backlog #9: Subfolder / URL organic reports wrap seo/organic-rankings (seo-domain.js), so this loads after it.
if (fs.existsSync(path.join(here, 'r13-seo.js'))) await import('./r13-seo.js');
// ---- end r13-seo ----
// ---- open-seo gap audit (2026-11-12): Search Opportunities (SEO_OPPORTUNITIES) and GA4 measurement health (SEO_GA4_HEALTH); both off by default ----
if (config.seo.opportunities) await import('./seo-opportunities.js');
if (config.seo.ga4Health) await import('./traffic-ga4-health.js');
if (config.seo.field2029) await import('./seo-field-2029.js'); // 2029 Field-to-Search & Agentic Hub (SEO_FIELD_2029)
// ---- end open-seo gap audit ----
// ---- r13-sales ----
// Roofr sales and estimating (round 13 track 5): wraps field/catalog, field/order, field/measure, field/proposal and
// field/proposals (src/tools/field-r13-sales.js) after field-roofr.js registered them.
{
  const { registerTool, getTool } = await import('./registry.js');
  (await import('./field-r13-sales.js')).installSalesTools({ registerTool, getTool });
  // Roofr lane C (2026-10-30): material orders from any option (RF-09) and work orders sent to a crew lead (RF-10)
  // wrap field/order and field/work-orders after the r13-sales wrappers (src/tools/field-roofr-c.js).
  (await import('./field-roofr-c.js')).installLaneCTools({ registerTool, getTool });
}
// ---- end r13-sales ----
// ---- lane I (settings, roles, catalog) ----
{
  const { registerTool, getTool } = await import('./registry.js');
  (await import('./field-settings-i.js')).installSettingsITools({ registerTool, getTool });
}
// ---- end lane I ----
// ---- roof parts ----
// Every part of a roof job selectable, priced now or later (src/tools/field-roof-parts.js): wraps field/catalog, field/templates
// and field/proposal after lane I's wrappers.
{
  const { registerTool, getTool } = await import('./registry.js');
  (await import('./field-roof-parts.js')).installRoofPartsTools({ registerTool, getTool });
}
// ---- end roof parts ----
// ---- GHL parity W2.4 (migration 357): WhatsApp templates and rich sends, Messenger and Instagram DMs, sender setup, email dashboard ----
for (const f of ['crm-wa-w24.js', 'crm-social-dm-w24.js', 'crm-sender-w24.js', 'crm-email-dash-w24.js']) if (fs.existsSync(path.join(here, f))) await import(`./${f}`);
// ---- end W2.4 ----
