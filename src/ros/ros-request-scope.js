import { AsyncLocalStorage } from 'node:async_hooks';

// Match Fastify's registered templates, never the raw URL. Each policy names
// a ROS destination, the enabled apps it uses, and the field-team grants.
// A new endpoint stays closed until its data and required grants are known.
const policies = new Map();
function allow(method, paths, destination, apps, grants) {
  for (const path of paths.split(' ')) {
    policies.set(method + ' ' + path, { destination, apps: apps.split(' '), grants: grants.split(' ').filter(Boolean) });
  }
}
allow('GET', '/api/ros/v2/health /api/ros/v2/manifest', 'today', 'field', '');
allow('GET', '/api/ros/v2/today', 'today', 'field crm', 'jobs.view money.view documents.view');
allow('GET', '/api/ros/v2/ask', 'ask', 'field crm', 'jobs.view money.view');
allow('GET', '/ros/grow/board /ros/grow/board/calendar.ics', 'grow', 'field crm', 'admin money.view jobs.view');
allow('GET', '/ros/grow/ceo', 'grow', 'field crm', 'admin money.view jobs.view');
allow('GET', '/ros/grow/exit-readiness', 'grow', 'field crm', 'admin money.view jobs.view');
allow('POST', '/ros/grow/board /ros/grow/board/items /ros/grow/board/items/:id', 'grow', 'field crm', 'admin money.view jobs.view');
allow('GET', '/api/ros/v2/grow', 'grow', 'seo', '');
// Practice uses only the signed-in learner's simulated business.
allow('GET', '/ros/grow/learn', 'grow', 'seo', '');
allow('POST', '/ros/grow/learn', 'grow', 'seo', '');
allow('GET', '/ros/learn', 'today', 'field', '');
allow('POST', '/ros/learn', 'today', 'field', '');
allow('GET', '/ros/grow/realty', 'grow', 'seo', 'admin');
allow('POST', '/ros/grow/realty', 'grow', 'seo', 'admin');
allow('GET', '/ros/grow/market', 'grow', 'seo', '');
allow('POST', '/ros/grow/market', 'grow', 'seo', '');
allow('GET', '/api/ros/v2/settings', 'all-tools', 'field', '');
allow('POST', '/api/ros/businesses/rename', 'all-tools', 'field', 'admin');
allow('POST', '/api/ros/v1/audit/markup', 'all-tools', 'field', 'admin');

allow('GET', '/ros/work-log /ros/work-log/ai-activity', 'today', 'field crm', 'admin jobs.view money.view');
allow('GET', '/ros/jobs/:id/brief', 'jobs', 'field', 'jobs.view');
allow('POST', '/ros/jobs/:id/brief', 'jobs', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/jobs', 'jobs', 'field', 'jobs.view');
allow('GET', '/ros/jobs/:id /api/ros/v2/jobs/:id', 'jobs', 'field', 'jobs.view documents.view');
allow('GET', '/api/ros/v2/jobs/:id/change-orders /api/ros/v2/jobs/follow-ups /api/ros/v2/portal/job/:id', 'jobs', 'field', 'jobs.view money.view');
allow('GET', '/api/ros/v1/jobs/:id/completion-record /api/ros/v2/jobs/:id/photo-report', 'jobs', 'field', 'jobs.view documents.view');
allow('GET', '/api/ros/v2/equipment /api/ros/v2/timecards/summary', 'jobs', 'field', 'jobs.view');
allow('POST', '/api/ros/jobs/:id/next-step /api/ros/v2/jobs/:id/notes /api/ros/v2/jobs/:id/star /api/ros/v2/jobs/:id/status /api/ros/v2/jobs/:id/checklist', 'jobs', 'field', 'jobs.view jobs.edit');
// Job trash / archive / change customer (Dec 20, 2026): parity with the Classic job page —
// same jobs.edit grant as the other job writes above; the customer picker read mirrors the
// job detail read.
allow('POST', '/api/ros/v2/jobs/:id/trash /api/ros/v2/jobs/:id/archive /api/ros/v2/jobs/:id/unarchive /api/ros/v2/jobs/:id/customer', 'jobs', 'field', 'jobs.view jobs.edit');
allow('GET', '/api/ros/v2/jobs/:id/customers', 'jobs', 'field', 'jobs.view');
allow('POST', '/api/ros/v2/equipment /api/ros/v2/jobs/:id/materials /api/ros/v2/jobs/:id/materials/order-text', 'jobs', 'field', 'jobs.view jobs.edit');
allow('POST', '/api/ros/v2/jobs/:id/change-orders', 'jobs', 'field', 'jobs.view jobs.edit money.view money.edit');
allow('POST', '/api/ros/v2/approvals/sign', 'jobs', 'field', 'jobs.view documents.edit money.edit');
allow('POST', '/api/ros/v2/jobs/insurance-summary /api/ros/v2/proposals/share-message', 'jobs', 'field', 'jobs.view money.view');
allow('POST', '/api/ros/v2/timecards/clock', 'jobs', 'field', 'jobs.view time.edit');
allow('GET', '/api/ros/v2/pm/properties', 'jobs', 'pm', 'properties.view jobs.view money.view');
allow('GET', '/pm/owner-approvals', 'jobs', 'pm', 'properties.view money.view');
allow('POST', '/api/ros/v2/pm/work-orders/quick', 'jobs', 'pm field', 'properties.view properties.edit jobs.view jobs.edit money.view');
allow('GET', '/ros/capture /api/ros/v2/capture', 'capture', 'field', 'jobs.view documents.view');
allow('POST', '/api/ros/v2/capture/attach', 'capture', 'field', 'jobs.view documents.edit');

allow('GET', '/ros/schedule /api/ros/v2/schedule /api/ros/v2/schedule/dispatch-sheet', 'schedule', 'field', 'jobs.view');
allow('POST', '/api/ros/v2/schedule/assign /api/ros/v2/schedule/weather-delay /api/ros/v2/schedule/on-my-way', 'schedule', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/service-plans /api/ros/v2/recurring/due /api/ros/v2/recurring/plans /api/ros/v2/customers/maintenance-reminders', 'schedule', 'field crm', 'jobs.view');
allow('POST', '/api/ros/v2/recurring/plans /api/ros/v2/customers/maintenance-reminder', 'schedule', 'field crm', 'jobs.view jobs.edit');
allow('GET', '/ros/pipeline', 'jobs', 'crm', 'jobs.view money.view');
allow('POST', '/ros/pipeline/move /ros/pipeline/add-deal /ros/pipeline/add-person', 'jobs', 'crm', 'jobs.view jobs.edit money.view');
allow('GET', '/ros/capture/gallery', 'capture', 'field crm', 'jobs.view documents.view');
allow('POST', '/ros/estimates/instant/:id/status', 'jobs', 'field crm', 'jobs.view money.view money.edit documents.view');
allow('GET', '/ros/estimates', 'jobs', 'field crm', 'jobs.view money.view documents.view');
allow('GET', '/ros/grow/scorecard', 'grow', 'field crm', 'jobs.view money.view admin');
allow('POST', '/ros/grow/scorecard', 'grow', 'field crm', 'jobs.view money.view admin');
allow('POST', '/ros/estimates/start', 'jobs', 'field', 'jobs.view money.edit');
allow('GET', '/ros/approvals', 'jobs', 'pm', 'properties.view money.view');
allow('POST', '/ros/approvals/:id/decide', 'jobs', 'pm', 'properties.view properties.edit money.view');
allow('GET', '/ros/money/tax-pack /ros/money/1099', 'money', 'books', 'money.view books.view');
allow('GET', '/ros/money/eod', 'money', 'crm', 'money.view');
allow('GET', '/ros/customers /ros/customers/:id /api/ros/v2/customers', 'customers', 'crm', 'jobs.view money.view');
allow('POST', '/api/ros/v2/customers /api/ros/v2/leads/quick /api/ros/v2/reviews/message', 'customers', 'crm', 'jobs.view jobs.edit');
allow('GET', '/ros/calls /ros/messages /api/ros/v2/calls', 'calls', 'crm', 'jobs.view');
allow('POST', '/api/ros/calls/manual', 'calls', 'crm', 'jobs.view jobs.edit');
allow('POST', '/api/ros/v2/calls/:id/to-job', 'calls', 'crm field', 'jobs.view jobs.edit');

allow('GET', '/ros/grow/production', 'grow', 'field crm', 'jobs.view money.view admin');
allow('GET', '/ros/grow/fence', 'grow', 'field', 'jobs.view money.view admin');
allow('POST', '/ros/grow/fence', 'grow', 'field', 'jobs.view money.view admin');
allow('GET', '/ros/grow/website-health', 'grow', 'seo', 'admin');
allow('POST', '/ros/grow/website-health', 'grow', 'seo', 'admin');
allow('GET', '/ros/grow/field-2029', 'grow', 'seo field', 'admin jobs.view money.view');
allow('POST', '/ros/grow/field-2029', 'grow', 'seo field', 'admin jobs.view money.view');
allow('GET', '/ros/grow/hiring', 'grow', 'field crm', 'jobs.view money.view admin');
allow('POST', '/ros/grow/hiring', 'grow', 'field crm', 'jobs.view money.view admin');
allow('GET', '/ros/concierge/referrals /ros/concierge/referrals/new /ros/concierge/referrals/detail', 'grow', 'concierge', 'jobs.view');
allow('POST', '/ros/concierge/referrals/new /ros/concierge/referrals/detail', 'grow', 'concierge', 'jobs.view jobs.edit');
// Office v1 (2026-12-18): the document library + Docs editor pages (src/ros/office-routes.js),
// grants mirror the job document reads/writes above.
allow('GET', '/ros/office /ros/office/document /ros/office/document-view', 'jobs', 'field', 'jobs.view documents.view');
allow('POST', '/ros/office /ros/office/document', 'jobs', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/money /ros/money/invoices /api/ros/v2/money /api/ros/v2/money/eod-summary', 'money', 'crm', 'money.view');
allow('POST', '/api/ros/v2/payments/record /api/ros/v2/invoices/reminder-message', 'money', 'crm', 'money.view money.edit');
allow('POST', '/api/ros/v2/expenses/quick', 'money', 'field', 'money.view money.edit');
allow('GET', '/api/ros/v2/books/1099 /api/ros/v1/money/tax-pack /api/ros/v1/money/tax-pack.csv', 'money', 'books', 'money.view books.view');
allow('POST', '/api/ros/v2/books/1099/payout', 'money', 'books', 'money.view money.edit books.edit');
allow('POST', '/api/ros/v2/mileage', 'money', 'books', 'books.edit');
allow('POST', '/api/ros/books/quick-setup', 'money', 'books', 'books.close');

// Gemini Waves 2-5 native pages (gate addition, 2026-12-12): these routes
// mounted without policies, and a route with no policy is closed (404) by
// design. Each entry mirrors the grants of its closest API sibling above.
allow('GET', '/ros/properties', 'jobs', 'pm', 'properties.view jobs.view money.view');
allow('POST', '/ros/properties/work-order', 'jobs', 'pm field', 'properties.view properties.edit jobs.view jobs.edit money.view');
allow('GET', '/ros/follow-ups', 'jobs', 'field', 'jobs.view');
allow('GET', '/ros/timecards', 'jobs', 'field', 'jobs.view');
allow('POST', '/ros/timecards/clock', 'jobs', 'field', 'jobs.view time.edit');
allow('GET', '/ros/grow/stock', 'grow', 'field', 'admin money.view');
allow('POST', '/ros/grow/stock', 'grow', 'field', 'admin money.view');
allow('GET', '/ros/grow/resources', 'grow', 'field', 'admin');
allow('POST', '/ros/grow/resources', 'grow', 'field', 'admin');
allow('GET', '/ros/grow/fleet', 'grow', 'field', 'admin');
allow('POST', '/ros/grow/fleet', 'grow', 'field', 'admin');
// Merch Wave 1 (MERCH flag, default off): native merchandising pages over the
// shared inventory engine. Costs and margins ride along, so money.view joins
// admin; the plugin owner-gates on top of these policies.
allow('GET', '/ros/merch /ros/merch/items /ros/merch/item /ros/merch/receive /ros/merch/count', 'grow', 'field', 'admin money.view');
allow('POST', '/ros/merch', 'grow', 'field', 'admin money.view');
// Shelf v1 (MERCH flag, default off): the store-owner layer over the same engine —
// scan, orders, checkout, reports, labels, count sessions. The plugin gates on top
// (owner, or a member with an assigned Shelf role; actions are role-gated in the store).
allow('GET', '/ros/shelf /ros/shelf/scan /ros/shelf/orders /ros/shelf/checkout /ros/shelf/reports /ros/shelf/labels /ros/shelf/counts', 'grow', 'field', 'admin money.view');
allow('POST', '/ros/shelf', 'grow', 'field', 'admin money.view');
allow('GET', '/ros/equipment', 'jobs', 'field', 'jobs.view');
allow('POST', '/ros/equipment', 'jobs', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/jobs/:id/photo-report /ros/jobs/:id/completion', 'jobs', 'field', 'jobs.view documents.view');
allow('GET', '/ros/today', 'today', 'field crm', 'jobs.view money.view documents.view');
// Tasks overhaul (2026-12-18): the ROS Tasks app over the Classic task engine. Destination 'today'
// (the work queue home); crm app + jobs.view, writes need the scope hook's write check on top.
allow('GET', '/ros/tasks /ros/tasks/:id /ros/tasks-deleted', 'today', 'crm', 'jobs.view');
allow('GET', '/ros/notes', 'jobs', 'field', 'jobs.view'); // F1/B9
allow('POST', '/ros/tasks /ros/tasks/:id', 'today', 'crm', 'jobs.view jobs.edit');
allow('GET', '/ros/settings /ros/settings/company /ros/apps', 'all-tools', 'field', '');
allow('GET', '/ros/operations', 'today', 'field', 'jobs.view');
allow('GET', '/ros/office-ai', 'today', 'field', '');
allow('POST', '/ros/settings/business /ros/settings/business-visibility /ros/settings/company', 'all-tools', 'field', 'admin');
allow('GET', '/ros/settings/email-wizard /ros/settings/email-wizard/connect/:kind', 'all-tools', 'field', '');
allow('POST', '/ros/settings/email-wizard', 'all-tools', 'field', 'admin');
// Harness packaging (HARNESS_PACKAGING flag, default off): the plan & harness page. The plugin flag-gates
// and owner-gates on top of this policy, exactly like the email wizard above.
allow('GET', '/ros/settings/plan', 'all-tools', 'field', '');
// Referral pilot (REFERRALS flag, default off): the referral panel. The plugin
// flag-gates and owner-gates on top of this policy, like the plan page above.
allow('GET', '/ros/settings/referrals', 'all-tools', 'field', '');
// Public business profiles (migration 813): the /pros/<domain>/ profile editor. The plugin owner-gates
// on top of this policy, exactly like the plan page above.
allow('GET', '/ros/settings/profile', 'all-tools', 'field', '');
allow('POST', '/ros/settings/profile', 'all-tools', 'field', 'admin');
// Settings > API & MCP (no flag): the ROS twin of Classic /settings/api-keys over src/api/keys.js.
// The plugin session-gates on top of this policy and owner-gates the master key, like the profile above.
allow('GET', '/ros/settings/api-mcp', 'all-tools', 'field', '');
allow('POST', '/ros/settings/api-mcp/keys /ros/settings/api-mcp/keys/:id/revoke /ros/settings/api-mcp/master', 'all-tools', 'field', 'admin');
allow('GET', '/ros/settings/harness /ros/settings/harness/custody /ros/settings/harness/custody-export', 'all-tools', 'field', '');
allow('POST', '/ros/settings/harness', 'all-tools', 'field', 'admin');
// Harness Tab (HARNESS_TAB flag, default off): the unified Harness home. The plugin
// flag-gates and owner-gates on top of these policies, exactly like the settings
// pages above.
allow('GET', '/ros/harness /ros/harness/export /ros/settings/custom-tools', 'all-tools', 'field', '');
allow('POST', '/ros/harness/plan', 'all-tools', 'field crm', 'admin');
allow('POST', '/ros/settings/custom-tools /ros/harness/controls /ros/harness/goal /ros/harness/chat /ros/harness/decide /ros/harness/routines /ros/harness/takeover /ros/harness/ops /ros/harness/keys /ros/harness/keys/:id/revoke /ros/harness/keys/:id/harness /ros/harness/keys/master /ros/harness/seats /ros/harness/seats/bind /ros/harness/seats/:userId', 'all-tools', 'field', 'admin');
// Harness Waves 3/5/6 settings pages (HARNESS_POLICY / HARNESS_SOPS / HARNESS_BRAIN, each default
// off): the ROS twins of Classic /harness/ai-permissions, /harness/sops and /harness/brain. Each
// plugin flag-gates and owner-gates on top of this policy, exactly like the harness page above.
allow('GET', '/ros/settings/ai-permissions /ros/settings/sops /ros/settings/brain /ros/settings/brain/starter-report.pdf /ros/settings/agent-bridge', 'all-tools', 'field', '');
allow('POST', '/ros/settings/ai-permissions /ros/settings/sops /ros/settings/brain /ros/settings/agent-bridge', 'all-tools', 'field', 'admin');
// Harness Wave 8c seat settings (HARNESS_SEATS flag, default off): the seat's OWN
// page — a member saving their own profile is the normal case, so POST carries no
// admin grant here (the /ros/learn precedent); the plugin resolves the seat and
// src/harness/seats.js enforces the permission matrix + narrow-only ceiling.
allow('GET', '/ros/settings/seat', 'all-tools', 'field', '');
allow('POST', '/ros/settings/seat', 'all-tools', 'field', '');
// Agent Library + W7 Stage 2/3 + Agent Detail in ROS (flag-gated by agent-library-plugin.js).
allow('GET', '/ros/agents /ros/agents/:id', 'all-tools', 'field', '');
// Net Life Stage NL-A (NET_LIFE flag, default off): the seat's OWN personal
// layer — a member reading/writing their own Net Life is the only case, so
// GET and POST carry no admin grant (the /ros/settings/seat precedent). The
// plugin flag-gates on top of this policy and keys every row by the
// credential's own user id; there is no cross-seat path at any layer.
allow('GET', '/ros/sites /ros/sites/:id/edit /ros/sites/:id/preview /ros/sites/:id/state', 'grow', 'seo', '');
allow('POST', '/ros/sites/create /ros/sites/:id/chat /ros/sites/:id/undo /ros/sites/:id/redo /ros/sites/:id/publish /ros/sites/:id/checkpoint /ros/sites/:id/restore /ros/sites/:id/delete /ros/sites/:id/advanced /ros/sites/:id/section', 'grow', 'seo', '');
allow('GET', '/ros/net-life /ros/net-life/accounts /ros/net-life/debt /ros/net-life/goals /ros/net-life/budget /ros/net-life/habits /ros/net-life/wheel /ros/net-life/health /ros/net-life/subscriptions /ros/net-life/documents /ros/net-life/contacts', 'all-tools', 'field', '');
allow('POST', '/ros/net-life/onboard /ros/net-life/accounts/save /ros/net-life/accounts/archive /ros/net-life/debt/save /ros/net-life/goals/save /ros/net-life/budget/save /ros/net-life/budget/tx /ros/net-life/habits/save /ros/net-life/habits/log /ros/net-life/todos/save /ros/net-life/todos/complete /ros/net-life/commitments/save /ros/net-life/wheel/rate /ros/net-life/health/log /ros/net-life/subscriptions/save /ros/net-life/subscriptions/cancel /ros/net-life/subscriptions/snowball /ros/net-life/documents/save /ros/net-life/contacts/save /ros/net-life/export /ros/net-life/purge', 'all-tools', 'field', '');allow('GET', '/ros/ask', 'ask', 'field crm', 'jobs.view money.view');
allow('GET', '/ros/grow', 'grow', 'seo', '');
allow('GET', '/ros/grow/journey /ros/grow/journey/summary.json', 'grow', 'field crm', 'admin jobs.view money.view documents.view');
allow('POST', '/ros/grow/journey', 'grow', 'field crm', 'admin jobs.view money.view documents.view');
allow('GET', '/ros/grow/launch /ros/grow/launch/preview /ros/grow/launch/site.zip', 'grow', 'seo', 'admin');
allow('POST', '/ros/grow/launch', 'grow', 'seo', 'admin');
allow('GET', '/ros/grow/licenses /ros/grow/licenses/calendar.ics /ros/grow/licenses/register.csv', 'grow', 'seo', '');
allow('POST', '/ros/grow/licenses', 'grow', 'seo', '');
allow('GET', '/ros/grow/report', 'grow', 'seo', '');
allow('GET', '/ros/grow/twin /ros/grow/twin/brief /ros/grow/twin/:id/:asset', 'grow', 'seo crm', 'admin');
allow('POST', '/ros/grow/twin /ros/grow/twin/upload', 'grow', 'seo crm', 'admin');
allow('GET', '/ros/grow/territories /ros/grow/companies /ros/grow/campaigns /ros/grow/campaigns-live /ros/grow/rival-movement /ros/grow/experiments /ros/grow/strategy /ros/grow/strategy-coach /ros/grow/strategy-tasks /ros/grow/market-review /ros/grow/gtm-harness', 'grow', 'seo', 'admin');
allow('POST', '/ros/grow/territories /ros/grow/companies /ros/grow/campaigns /ros/grow/experiments /ros/grow/strategy /ros/grow/strategy-tasks /ros/grow/gtm-harness', 'grow', 'seo', 'admin');
allow('POST', '/ros/grow/benchmark', 'grow', 'seo', 'admin');
allow('GET', '/ros/jobs/:id/portal', 'jobs', 'field', 'jobs.view documents.view');
allow('GET', '/ros/schedule/dispatch', 'schedule', 'field', 'jobs.view');
allow('GET', '/ros/leads/new', 'customers', 'crm', 'jobs.view');
allow('POST', '/ros/leads/new', 'customers', 'crm', 'jobs.view jobs.edit');
allow('GET', '/ros/schedule/weather', 'schedule', 'field', 'jobs.view');
allow('POST', '/ros/schedule/weather', 'schedule', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/money/mileage', 'money', 'books', 'money.view books.view');
allow('POST', '/ros/money/mileage', 'money', 'books', 'books.edit');
allow('GET', '/ros/jobs/:id/materials /ros/jobs/:id/checklist', 'jobs', 'field', 'jobs.view');
allow('POST', '/ros/jobs/:id/materials /ros/jobs/:id/checklist', 'jobs', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/jobs/:id/costing', 'jobs', 'field', 'jobs.view money.view');
allow('POST', '/ros/jobs/:id/costing', 'jobs', 'field', 'jobs.view jobs.edit money.view money.edit');
allow('GET', '/ros/jobs/:id/proposal', 'jobs', 'field', 'jobs.view money.view documents.view');
allow('GET', '/ros/jobs/:id/invoice', 'jobs', 'field', 'jobs.view money.view');
allow('POST', '/ros/jobs/:id/invoice/start', 'jobs', 'field crm', 'jobs.view documents.view documents.edit money.view money.edit');
allow('POST', '/ros/jobs/:id/invoice/line', 'jobs', 'field crm', 'jobs.view documents.view documents.edit money.view money.edit');
allow('POST', '/ros/jobs/:id/invoice/issue', 'jobs', 'field crm', 'jobs.view documents.view documents.edit money.view money.edit');
allow('POST', '/ros/jobs/:id/payment', 'money', 'crm', 'money.view money.edit');
allow('GET', '/ros/jobs/:id/review', 'customers', 'crm', 'jobs.view');
allow('GET', '/ros/jobs/:id/insurance', 'jobs', 'field', 'jobs.view money.view');
allow('GET', '/ros/jobs/:id/sign', 'jobs', 'field', 'jobs.view documents.view');
allow('POST', '/ros/jobs/:id/sign', 'jobs', 'field', 'jobs.view documents.edit money.edit');
allow('GET', '/ros/calls/log', 'calls', 'crm', 'jobs.view');
allow('POST', '/ros/calls/log', 'calls', 'crm', 'jobs.view jobs.edit');
allow('POST', '/ros/calls/convert', 'calls', 'crm field', 'jobs.view jobs.edit');
allow('GET', '/ros/jobs/:id/hub', 'jobs', 'field', 'jobs.view');
allow('POST', '/ros/jobs/:id/advance /ros/jobs/:id/star /ros/jobs/:id/notes', 'jobs', 'field', 'jobs.view jobs.edit');
allow('GET', '/ros/jobs/:id/change-orders', 'jobs', 'field', 'jobs.view money.view');
allow('POST', '/ros/jobs/:id/change-orders /ros/jobs/:id/change-orders/:coId/status', 'jobs', 'field', 'jobs.view jobs.edit money.view money.edit');
allow('GET', '/ros/capture/drafts', 'capture', 'field', 'jobs.view documents.view');
allow('POST', '/ros/capture/drafts/attach', 'capture', 'field', 'jobs.view documents.edit');
allow('GET', '/ros/money/subcontractors /ros/money/books', 'money', 'books', 'money.view books.view');
allow('POST', '/ros/money/subcontractors/payout', 'money', 'books', 'money.view money.edit books.edit');
allow('POST', '/ros/money/books/setup', 'money', 'books', 'books.close');
allow('GET', '/ros/money/tax-pack.csv', 'money', 'books', 'money.view books.view');
allow('GET', '/ros/customers/new', 'customers', 'crm', 'jobs.view');
allow('POST', '/ros/customers/new', 'customers', 'crm', 'jobs.view jobs.edit');
allow('GET', '/ros/recurring-plans /ros/reminders', 'schedule', 'field crm', 'jobs.view');
allow('POST', '/ros/recurring-plans /ros/reminders', 'schedule', 'field crm', 'jobs.view jobs.edit');
allow('GET', '/ros/schedule/assign', 'schedule', 'field', 'jobs.view');
allow('POST', '/ros/schedule/assign', 'schedule', 'field', 'jobs.view jobs.edit');

// These store queries filter individual assignments before returning rows.
const serviceRecords = new Set([
  '/ros/service-plans', '/api/ros/v2/recurring/due', '/api/ros/v2/recurring/plans',
  '/api/ros/v2/customers/maintenance-reminders', '/api/ros/v2/customers/maintenance-reminder',
]);
const filteredReads = new Set([
  '/ros/jobs', '/api/ros/v2/jobs/follow-ups', '/ros/schedule', '/api/ros/v2/schedule',
  '/api/ros/v2/schedule/dispatch-sheet', '/ros/capture', '/ros/capture/gallery', '/api/ros/v2/capture', '/api/ros/v2/timecards/summary',
]);

function validId(value) {
  return (typeof value === 'number' || typeof value === 'string') &&
    /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

function matchesProject(value, projectId) {
  return value === undefined || (validId(value) && Number(value) === projectId);
}

// Install on the ROS child plugin only. The parent pack has already called
// ownedProject with the authenticated workspace and selected business.
// The Library has no native page hook. Use the same guards for its shortcut
// targets as for links within a ROS screen. Destinations still authorize reads.
// SEO-only owners can open setup instructions. The tab skips the full
// business reads and every POST keeps its independent Field policy.
function pagePolicy(method, path, apps) {
  const policy = policies.get(method + ' ' + path);
  if (method === 'GET' && path === '/ros/harness' && !apps?.has('field') && apps?.has('seo'))
    return { ...policy, apps: ['seo'], grants: ['admin'] };
  return policy;
}
export function canOpenRosPage(url, { apps, seat, grants, canMoney, gateDecision, areaDecision }) {
  const restricted = grants.has('jobs.assigned_only');
  const p = pagePolicy('GET', url, apps);
  return !!p && (!restricted || url === '/ros/capture/gallery') && !grants.has('crm.assigned_only') &&
    !(p.apps.includes('pm') && grants.has('properties.assigned_only')) &&
    p.apps.every((key) => apps?.has(key)) && p.grants.every((key) => grants.has(key)) &&
    (!p.grants.includes('money.view') || canMoney) &&
    ((p.destination !== 'money' && !['/ros/grow/board', '/ros/grow/scorecard', '/ros/grow/stock', '/ros/grow/hiring', '/ros/grow/fence', '/ros/grow/production'].includes(url)) || areaDecision(grants, 'transactions') !== false) &&
    (!seat || gateDecision({ level: seat.access?.[p.destination], method: 'GET' }) === 'allow');
}

export function installRosRequestScope(app, { permissionsFor, can, rosContext, gateDecision, areaDecision, canSeeJob, one }) {
  const requests = new AsyncLocalStorage();
  // Quick assign is a private calendar entry. There are no invitations or sends.
  app.addHook('onRoute', (route) => {
    if (route.method === 'POST' && route.url === '/api/ros/v2/schedule/assign') {
      route.config = { ...route.config, permission: 'write' };
    }
  });
  app.addHook('preHandler', async (req, reply) => {
    const reject = (code, error) => reply.code(code).send({ error });
    const auth = req.auth;
    const scope = req.packScope;
    if (!auth?.user?.role || !auth.workspace?.id) return reject(401, 'authentication_required');
    if (!validId(scope?.userId) || scope.userId !== auth.user.id || scope.workspaceId !== auth.workspace.id) {
      return reject(403, 'permission_denied');
    }
    const projectId = Number(scope.projectId);
    if (!validId(projectId)) return reject(404, 'project_not_found');
    for (const source of [req.body, req.query]) {
      if (![source?.project, source?.project_id, source?.projectId].every((id) => matchesProject(id, projectId))) {
        return reject(404, 'project_not_found');
      }
    }
    req.activeProject = { id: projectId };
    const path = req.routeOptions.url;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const policy = pagePolicy(method, path, req.apps);
    if (!policy) return reject(404, 'not_found');
    if (!policy.apps.every((key) => req.apps?.has(key))) return reject(403, 'app_not_enabled');
    // /api/ros and native pages may be entered without visiting the library.
    const seat = req.ros ?? await rosContext(auth, { optionalAssignment: req.uiLibraryMode !== 'preview' });
    req.ros = seat;
    const decision = (verb) => seat ? gateDecision({ level: seat.access?.[policy.destination], method: verb }) : 'allow';
    if (decision(method) === 'not-found') return reject(404, 'not_found');
    const writable = can(auth, 'write') && decision('POST') === 'allow';
    if (!can(auth, method === 'GET' ? 'read' : 'write') || (method === 'POST' && !writable)) return reject(403, 'permission_denied');
    if (path === '/api/ros/businesses/rename' && (auth.user.role !== 'owner' || auth.kind !== 'session' || auth.impersonator || auth.support)) {
      return reject(403, 'owner_only');
    }

    // permissionsFor returns the same grants as team.can, with the assignment
    // restrictions, payment-area overrides and managers-only costing applied.
    const grants = await permissionsFor(scope);
    const canMoney = scope.canMoney === true && grants.has('money.view') && (seat == null || seat.role?.costData !== false);
    const canEditMoney = canMoney && writable && grants.has('money.edit');
    const canEditJobs = writable && grants.has('jobs.edit');
    const canAttachDraft = writable && grants.has('documents.edit');
    if (path === '/ros/grow/scorecard' && areaDecision(grants, 'transactions') === false) return reject(403, 'permission_denied');
    const canManageTeam = writable && grants.has('admin') && can(auth, 'admin');
    if (path === '/api/ros/v2/timecards/clock' && !canManageTeam && req.body?.worker_name &&
        req.body.worker_name !== auth.user.name) return reject(403, 'permission_denied');
    if (!policy.grants.every((key) => grants.has(key)) ||
        (policy.grants.includes('money.view') && !canMoney) ||
        (policy.grants.includes('money.edit') && !canEditMoney) ||
        (policy.grants.includes('admin') && !can(auth, 'admin'))) return reject(403, 'permission_denied');
    if (path === '/api/ros/v2/recurring/plans' && req.body?.price_cents != null && req.body.price_cents !== '' && !canEditMoney) {
      return reject(403, 'permission_denied');
    }
    if ((policy.destination === 'money' || ['/ros/grow/stock','/ros/grow/hiring','/ros/grow/fence','/ros/grow/production'].includes(path) || path.startsWith('/ros/grow/board')) && areaDecision(grants, 'transactions') === false) return reject(403, 'permission_denied');
    if (seat && path === '/api/ros/v2/calls/:id/to-job' && seat.access?.jobs !== 'full') return reject(403, 'permission_denied');
    if (seat && (path === '/api/ros/v2/payments/record' || path === '/ros/jobs/:id/payment') && !seat.approvals?.payments) return reject(403, 'permission_denied');
    if (seat && path === '/api/ros/v2/approvals/sign' && !seat.approvals?.estimateApproval) return reject(403, 'permission_denied');

    // Explicit job writes in the adapter include plain SQL as well as store
    // calls. Verify the target before either path, including job_id in forms.
    const routeJob = path.includes('/jobs/:id') || path.includes('/portal/job/:id');
    const target = routeJob ? req.params.id : req.body?.job_id;
    if (target != null && target !== '') {
      if (!validId(target) || (routeJob && req.body?.job_id != null && Number(req.body.job_id) !== Number(target)) ||
          !await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL',
            [Number(target), scope.workspaceId, projectId]) || !await canSeeJob(scope, Number(target))) {
        return reject(404, 'job_not_found');
      }
    }
    // Unfiltered aggregate queries cannot safely serve a restricted seat.
    // A job ID in a body cannot turn a bulk operation into a single-job one.
    const restricted = grants.has('jobs.assigned_only');
    // fieldStore.listJobs has its own jobFilterSql. The assigned-job check
    // above covers the detail and paths with an explicit job parameter.
    const filtered = routeJob || serviceRecords.has(path) || (method === 'GET' && filteredReads.has(path)) ||
      (['/api/ros/v2/timecards/clock', '/api/ros/v2/capture/attach', '/ros/capture/drafts/attach'].includes(path) && validId(target));
    if (policy.grants.length && (
      (restricted && !filtered) || (grants.has('crm.assigned_only') && !serviceRecords.has(path)) ||
      (grants.has('properties.assigned_only') && policy.apps.includes('pm')) ||
      (seat?.role?.jobScope === 'assigned' && !restricted) ||
      seat?.role?.jobScope === 'own'
    )) return reject(403, 'restricted_records');

    // Only offer linked reads supported by the current apps, roles and grants.
    // The target route independently enforces all checks on each request.
    req.canOpenRelated = (url) => canOpenRosPage(url, {
      apps:req.apps, seat, grants, canMoney, gateDecision, areaDecision,
    });
    const canRecordPayment = canEditMoney && req.apps?.has('crm') && !restricted &&
      areaDecision(grants, 'transactions') !== false && (!seat || (seat.access?.money === 'full' && !!seat.approvals?.payments));
    const canStartInvoice = canRecordPayment && req.apps?.has('field') && grants.has('jobs.view') &&
      grants.has('documents.view') && grants.has('documents.edit') && (!seat || seat.access?.jobs === 'full') &&
      auth.kind === 'session' && !auth.impersonator && !auth.support && !auth.internal;
    if (path === '/ros/jobs/:id/invoice/start' && !canStartInvoice) return reject(403, 'permission_denied');
    if ((path === '/ros/jobs/:id/invoice/line' || path === '/ros/jobs/:id/invoice/issue') && !canStartInvoice) return reject(403, 'permission_denied'); // F1/B8
    const canStartBooks = writable && grants.has('books.close') && req.apps?.has('books') === true &&
      (!seat || seat.access?.money === 'full') && !restricted && !grants.has('crm.assigned_only') &&
      areaDecision(grants, 'transactions') !== false;
    const canDecideApproval = writable && canMoney && auth.kind === 'session' && !auth.impersonator && !auth.support &&
      req.apps?.has('pm') === true && grants.has('properties.view') && grants.has('properties.edit') &&
      (!seat || seat.approvals?.estimateApproval === true);
    if (path === '/ros/approvals/:id/decide' && !canDecideApproval) return reject(403, 'permission_denied');
    const canSchedule = canEditJobs && !restricted && (!seat || seat.access?.schedule === 'full');
    const serviceJobContactsOnly = !!seat && !['full', 'view'].includes(seat.access?.customers);
    const canDraftMaintenance = canEditJobs && canMoney && !restricted &&
      req.apps?.has('field') === true && req.apps?.has('pm') === true && grants.has('jobs.view') &&
      grants.has('properties.view') && grants.has('properties.edit') && !grants.has('properties.assigned_only');
    const canPriceMaintenance = canDraftMaintenance && canEditMoney &&
      areaDecision(grants, 'transactions') !== false && (!seat || seat.access?.money === 'full');
    if (['/api/ros/v2/pm/work-orders/quick', '/ros/properties/work-order'].includes(path) &&
        (!canDraftMaintenance || (!canPriceMaintenance && req.body?.nte != null && req.body.nte !== ''))) {
      return reject(403, 'permission_denied');
    }
    const canReadBriefs = req.canOpenRelated('/ros/jobs/:id/brief');
    req.packScope = { ...scope, projectId, canStartInvoice, canReadBriefs, role: auth.user.role, serviceJobContactsOnly, canMoney, canEditMoney, canEditJobs, canAttachDraft, canManageTeam, canRecordPayment, canStartBooks, canSchedule, canDecideApproval, canDraftMaintenance, canPriceMaintenance };
  });

  // Run Fastify's continuation inside the request's async context. One adapter
  // can now safely serve overlapping requests without retaining user state.
  app.addHook('preHandler', (req, _reply, done) => requests.run(req.packScope, done));
  return function resolveRosScope(input) {
    const scope = requests.getStore();
    if (!scope) throw Object.assign(new Error('ROS request required'), { statusCode: 403 });
    const id = input && typeof input === 'object' ? input.projectId ?? input.project : input;
    if (id != null && !matchesProject(id, scope.projectId)) {
      throw Object.assign(new Error('Project not found'), { statusCode: 404 });
    }
    return scope;
  };
}
