// Contextual ROS workflow tiles rendered inside /library/app/:id so every
// ROS feature has a direct 1-tap tile and stays inside native ROS screens.
import { config } from '../config.js';

export function buildRosDestinationTiles(destinationId, projectId, {
  apps = new Set(),
  ros = null,
  isOwner = false,
  canEditJobs = true,
  canLaunchSite = true,
  appendProjectQuery = true,
} = {}) {
  if (!projectId) return [];
  const pid = encodeURIComponent(String(projectId));
  const hasApp = (key) => typeof apps?.has === 'function' && apps.has(key);
  const accessOf = (dest) => ros?.access?.[dest] || 'full';
  const tile = (href, label, description, allowed = true) =>
    allowed ? { href: appendProjectQuery ? `${href}${href.includes('?') ? '&' : '?'}project=${pid}` : href, label, description } : null;

  const canJobs = hasApp('field') && accessOf('jobs') !== 'hidden';
  const canSchedule = hasApp('field') && accessOf('schedule') !== 'hidden';
  const canCustomers = hasApp('crm') && accessOf('customers') !== 'hidden';
  const canCalls = hasApp('crm') && accessOf('calls') !== 'hidden';
  const canCapture = hasApp('field') && accessOf('capture') !== 'hidden';
  const canMoney = hasApp('crm') && accessOf('money') !== 'hidden';
  const canBooks = hasApp('books') && accessOf('money') !== 'hidden';
  const canPm = hasApp('pm') && accessOf('jobs') !== 'hidden';
  const canGrow = hasApp('seo') && accessOf('grow') !== 'hidden';
  const canWorkLog = isOwner && hasApp('field') && hasApp('crm');
  const canConcierge = hasApp('concierge') && accessOf('grow') !== 'hidden'; // F1/B9

  const map = {
    today: [
      tile('/ros/today', 'Today Command Center', 'Morning priorities, schedule, approvals, and unpaid balances.', canJobs && canCustomers),
      tile('/ros/schedule/dispatch', 'Morning Dispatch Sheet', 'Printable crew stops, directions, and On-My-Way texts.', canSchedule),
      tile('/ros/work-log', 'Owner Morning Briefs', 'Review open job briefs and recent field progress.', canWorkLog),
      tile('/ros/tasks', 'Tasks', 'Every open task across jobs and contacts, with due dates.', canJobs), // F1/B9
      tile('/ros/notes', 'Notes', 'Your notebook: personal notes and the notes saved on jobs.', canJobs), // F1/B9
      tile('/ros/operations', 'Operations & Shelf Hub', 'Fleet, equipment, stock room, Shelf merchandising, hiring, and licenses.', canJobs),
      tile('/ros/office-ai', 'Office, Flows & AI Hub', 'Document library, automations, agents, Harness controls, and Net Life.', canJobs),
      tile('/ros/apps', 'All ROS Workflows', 'Plain-English directory of every field and office action.', true),
    ],
    jobs: [
      tile('/ros/jobs', 'Jobs Board', 'All active jobs by stage with one-tap details and next steps.', canJobs),
      tile('/ros/leads/new', '+ Start New Job / Lead', '15-second homeowner intake straight into Needs Bid.', canJobs && canCustomers && canEditJobs),
      tile('/ros/estimates', 'Estimates & Proposals', 'Price work, send Good-Better-Best proposals, or finish drafts.', canJobs && canCustomers),
      tile('/ros/follow-ups', 'Bid Follow-Ups', 'Call, text, or log a follow-up note on pending quotes.', canJobs),
      tile('/ros/pipeline', 'Sales Pipeline', 'Track open deals by stage and turn leads into estimates.', canCustomers),
      tile('/ros/service-plans', 'Repeat Visits & Reminders', 'Seasonal maintenance plans, post-job check-ins, and change orders.', canJobs && canCustomers),
      tile('/ros/grow/fence', 'Fence Estimator', 'Linear-foot, gate, and fence takeoff estimator.', canJobs && isOwner),
      tile('/ros/approvals', 'Owner Work Approvals', 'Approve or decline property maintenance work orders.', canPm),
      tile('/ros/tasks', 'Tasks', 'Every open task across jobs and contacts, with due dates.', canJobs), // F1/B9
    ],
    schedule: [
      tile('/ros/schedule', 'Schedule & Unscheduled Jobs', 'Today, week view, and approved jobs waiting for a date.', canSchedule),
      tile('/ros/schedule/dispatch', 'Morning Dispatch Sheet', 'Printable crew stop list with directions and On-My-Way texts.', canSchedule),
      tile('/ros/schedule/weather', 'Weather Delay Rescheduler', 'Move a rain-out day and text every affected homeowner.', canSchedule && canEditJobs),
      tile('/ros/timecards', 'Crew Timecards', 'Clock shifts in or out and review weekly crew hours.', canJobs),
      tile('/ros/service-plans', 'Repeat Visits & Reminders', 'Upcoming seasonal tune-ups and customer check-in visits.', canSchedule && canCustomers),
    ],
    customers: [
      tile('/ros/customers', 'Customers Directory', 'Find or add customers, check balances, call/text, or start a job.', canCustomers),
      tile('/ros/service-plans', 'Repeat Visits & Reminders', 'Recurring maintenance agreements and 6/12/24-month check-in texts.', canJobs && canCustomers),
      tile('/ros/properties', 'Managed Properties & Units', 'Property profiles, tenants, and quick maintenance work orders.', canPm),
    ],
    calls: [
      tile('/ros/calls', 'Calls & Callbacks', 'Return missed calls, log a caller, or convert a call into a job.', canCalls),
      tile('/ros/messages', 'Customer Texts & Emails', 'Read open threads and call, text, email, or start a job.', canCalls),
      tile('/ros/reminders', 'Post-Job Check-Ins', 'Send friendly 6, 12, or 24-month check-in texts to past customers.', canJobs && canCustomers),
    ],
    capture: [
      tile('/cam', 'FieldCam Pro', 'Live photo feed, annotations, before/after, shot-lists, walkthroughs, and offline queue.', canCapture && Boolean(config.companycamPro?.enabled)),
      tile('/ros/capture', 'Take Photos & Measure', 'Snap jobsite photos, run Sketch Pro takeoffs, and view recent shots.', canCapture),
      tile('/ros/capture/drafts', 'Unattached Photo Inbox', 'File loose roof or truck photos onto the right job.', canCapture),
      tile('/ros/capture/gallery', 'Customer Photo Gallery', 'Browse and print before, during, and after photos by customer.', canCapture && canCustomers),
      tile('/ros/properties', 'Property Inspection Sites', 'Managed buildings, units, and open maintenance work orders.', canPm),
    ],
    money: [
      tile('/ros/money', 'Money & Job Costs', 'Collected payments, job expenses, and profit at a glance.', canMoney),
      tile('/ros/money/invoices', 'Unpaid Invoices & A/R', 'See who owes money and record check, cash, or card payments.', canMoney),
      tile('/ros/money/eod', 'Daily Bank Deposit (EOD)', 'Today cash, check, and card receipts ready to print for the bank.', canMoney),
      tile('/ros/money/books', 'Books & CPA Tax Pack', 'One-click Books setup, profit summary, and downloadable CPA CSV.', canBooks),
      tile('/ros/money/subcontractors', '1099 Subcontractors & Payouts', 'Record crew checks, track W-9s, and print annual 1099 totals.', canBooks),
      tile('/ros/money/mileage', 'Truck Mileage Log', 'Record business trips and track tax-deductible miles.', canBooks),
    ],
    grow: [
      tile('/ros/grow', 'Grow Your Business Hub', 'Google Business checkup, reviews, website fixes, and local visibility.', canGrow),
      tile('/ros/grow/launch', 'Build or Improve Website', 'Research your market and draft pages that win homeowner calls.', canGrow && canLaunchSite),
      tile('/ros/grow/website-health', 'Website Health', 'Live site checks, speed, and technical fixes.', canGrow && isOwner),
      tile('/ros/grow/report', 'Search & Competitor Report', 'Rankings, local competitor shifts, and printable monthly action plan.', canGrow && canLaunchSite),
      tile('/ros/grow/territories', 'Neighborhood Territory Map', 'See which neighborhoods rank and where competitors win jobs.', canGrow && isOwner && accessOf('grow') === 'full'),
      tile('/ros/grow/licenses', 'Licenses & Permit Renewals', 'State and city contractor licensing offices and renewal dates.', canGrow && canLaunchSite),
      tile('/ros/grow/scorecard', 'Weekly Owner Scorecard', '13-week lead, sales, crew, and cash-flow goal tracker.', canGrow && isOwner && accessOf('grow') === 'full' && hasApp('field') && hasApp('crm') && !['assigned', 'own'].includes(ros?.role?.jobScope) && ros?.role?.costData !== false),
      tile('/ros/concierge/referrals', 'Concierge Referrals', 'Partner referrals and move requests from your Concierge app.', canConcierge), // F1/B9
    ],
  };

  return (map[destinationId] || []).filter(Boolean);
}

export function buildNativeWorkflowDirectory(qs, canOpen = () => true) {
  const groups = [
    {
      id: 'jobs',
      title: 'Jobs & Estimates',
      items: [
        { routePath: '/ros/jobs', label: 'Jobs Board', subtitle: 'Active jobs grouped by stage' },
        { routePath: '/ros/leads/new', label: '+ Quick Lead', subtitle: 'Fast 3-field homeowner intake' },
        { routePath: '/ros/estimates', label: 'Estimates & Proposals', subtitle: 'Create or track quotes and drafts' },
        { routePath: '/ros/grow/fence', label: 'Fence Estimator', subtitle: 'Linear-foot, gate, and fence takeoff estimator' },
        { routePath: '/ros/pipeline', label: 'Sales Pipeline', subtitle: 'Opportunities across stages' },
        { routePath: '/ros/approvals', label: 'Owner Approvals', subtitle: 'Pending work-order authorization requests' },
        { routePath: '/ros/follow-ups', label: 'Job Follow-Ups', subtitle: 'Due tasks and callbacks on jobs' },
        { routePath: '/ros/work-log', label: 'Owner Work Log', subtitle: 'Daily briefs and job pulse' },
        { routePath: '/ros/tasks', label: 'Tasks', subtitle: 'Open tasks across jobs and contacts' },
        { routePath: '/ros/notes', label: 'Notes', subtitle: 'Your notebook and job notes' },
        { routePath: '/ros/equipment', label: 'Equipment & Fleet Assets', subtitle: 'Track crew gear and tools' },
      ],
    },
    {
      id: 'schedule',
      title: 'Schedule & Field Ops',
      items: [
        { routePath: '/ros/schedule', label: 'Schedule & Stops', subtitle: 'Day/week calendar and unscheduled queue' },
        { routePath: '/ros/schedule/assign', label: 'Assign Job Date', subtitle: 'Schedule an approved job in 2 taps' },
        { routePath: '/ros/schedule/dispatch', label: 'Morning Dispatch', subtitle: 'Today route sheet for crews' },
        { routePath: '/ros/schedule/weather', label: 'Weather Delay Rescheduler', subtitle: 'Move a rain-out day and notify customers' },
        { routePath: '/ros/service-plans', label: 'Service Plans & Visits', subtitle: 'Maintenance agreements and change orders' },
        { routePath: '/ros/timecards', label: 'Crew Timecards', subtitle: 'Clock in/out and view hours' },
      ],
    },
    {
      id: 'customers',
      title: 'Customers & Calls',
      items: [
        { routePath: '/ros/customers', label: 'Customers Directory', subtitle: 'Contacts, balances, and job history' },
        { routePath: '/ros/customers/new', label: '+ Add Customer', subtitle: 'Create a customer contact card' },
        { routePath: '/ros/recurring-plans', label: 'Recurring Plans', subtitle: 'Annual or seasonal maintenance plans' },
        { routePath: '/ros/reminders', label: 'Check-In Reminders', subtitle: '6/12/24-month customer check-in list' },
        { routePath: '/ros/calls', label: 'Calls & Texts', subtitle: 'Call callbacks and logged inbound inquiries' },
        { routePath: '/ros/calls/log', label: '+ Log a Call', subtitle: 'Save caller details or convert to job' },
        { routePath: '/ros/messages', label: 'Customer Messages', subtitle: 'SMS and email conversation inbox' },
      ],
    },
    {
      id: 'capture',
      title: 'Capture & Properties',
      items: [
        { routePath: '/cam', label: 'FieldCam Pro', subtitle: 'Live feed, annotations, before/after, shot-lists, and offline queue' },
        { routePath: '/ros/capture', label: 'Capture & Measure', subtitle: 'Job photos, Sketch Pro, and drafts' },
        { routePath: '/ros/capture/drafts', label: 'Unattached Photo Drafts', subtitle: 'Match stray uploads to a job' },
        { routePath: '/ros/capture/gallery', label: 'Customer Photo Gallery', subtitle: 'All job photos organized cleanly' },
        { routePath: '/ros/properties', label: 'Managed Properties', subtitle: 'Property profiles and work orders' },
      ],
    },
    {
      id: 'money',
      title: 'Money & Books',
      items: [
        { routePath: '/ros/money', label: 'Money Hub', subtitle: 'Unpaid invoices, payments, and job costs' },
        { routePath: '/ros/money/invoices', label: 'Invoices & A/R', subtitle: 'Open balances and payment status' },
        { routePath: '/ros/money/eod', label: 'Daily Receipts (EOD)', subtitle: 'Payments collected by date and method' },
        { routePath: '/ros/money/tax-pack', label: 'Year-End Tax Pack', subtitle: 'Cash-basis summary and CPA CSV export' },
        { routePath: '/ros/money/1099', label: '1099 Vendors', subtitle: 'Contractor totals and W-9 readiness' },
        { routePath: '/ros/money/subcontractors', label: 'Subcontractor Payouts', subtitle: 'Log sub checks and payouts' },
        { routePath: '/ros/money/mileage', label: 'Mileage Log', subtitle: 'Business trips and mileage records' },
        { routePath: '/ros/money/books', label: 'Books Setup & Ledger', subtitle: 'Start or manage your Books accounts' },
      ],
    },
    {
      id: 'operations',
      title: 'Operations & Shelf',
      items: [
        { routePath: '/ros/operations', label: 'Operations Hub', subtitle: 'Fleet, gear, stock room, Shelf POS, hiring, and licenses' },
        { routePath: '/ros/grow/fleet', label: 'Fleet Readiness', subtitle: 'Vehicles, renewals, and downtime' },
        { routePath: '/ros/grow/stock', label: 'Stock Room', subtitle: 'Inventory reorder forecasts' },
        { routePath: '/ros/merch', label: 'Shelf Merchandising', subtitle: 'Inventory, pricing, and POS for goods you sell' },
        { routePath: '/ros/shelf/scan', label: 'Shelf Barcode Scan', subtitle: 'Phone-camera scan for counts and checkout' },
        { routePath: '/ros/shelf/checkout', label: 'Shelf POS Checkout', subtitle: 'Ring up counter sales with live margin' },
        { routePath: '/ros/shelf/orders', label: 'Shelf Purchase Orders', subtitle: 'Draft vendor POs with manager approval' },
        { routePath: '/ros/shelf/labels', label: 'Shelf Barcode Labels', subtitle: 'Print item barcode and shelf-edge labels' },
        { routePath: '/ros/shelf/counts', label: 'Shelf Count Sessions', subtitle: 'Cycle counts with variance tracking' },
        { routePath: '/ros/grow/resources', label: 'Resource Board', subtitle: 'Crew, gear, and supply coverage' },
        { routePath: '/ros/grow/production', label: 'Production Efficiency', subtitle: 'Crew pace and production reviews' },
        { routePath: '/ros/grow/hiring', label: 'Hiring Forecast & Training', subtitle: 'Crew staffing vs cash flow and certificates' },
        { routePath: '/ros/grow/licenses', label: 'Licenses & Permits', subtitle: 'Renewals and compliance deadlines' },
      ],
    },
    {
      id: 'grow',
      title: 'Grow & Strategy',
      items: [
        { routePath: '/ros/grow', label: 'Grow Hub', subtitle: 'Google profile, website checkup, and strategy' },
        { routePath: '/ros/grow/launch', label: 'Launch Studio', subtitle: 'Build your website with AI' },
        { routePath: '/ros/grow/website-health', label: 'Website Health', subtitle: 'Technical website health and fix queue' },
        { routePath: '/ros/grow/report', label: 'Search Performance Report', subtitle: 'Rankings, competitors, and fixes' },
        { routePath: '/ros/grow/market', label: 'Competitor Changes', subtitle: 'Monthly local rank movements' },
        { routePath: '/ros/grow/market-review', label: 'Monthly Market Review', subtitle: 'Territory and campaign owner review' },
        { routePath: '/ros/grow/territories', label: 'Territory Board', subtitle: 'Map rankings and neighborhoods' },
        { routePath: '/ros/grow/companies', label: 'Company Profiles', subtitle: 'Competitor permits and offices' },
        { routePath: '/ros/grow/realty', label: 'Real Estate Sales', subtitle: 'MLS neighborhood activity' },
        { routePath: '/ros/grow/strategy', label: 'Strategy Turns', subtitle: 'Step-by-step market growth moves' },
        { routePath: '/ros/grow/campaigns', label: 'Growth Campaigns', subtitle: 'Track budget, hours, and wins' },
        { routePath: '/ros/grow/scorecard', label: 'Weekly Scorecard', subtitle: '13-week goal tracking' },
        { routePath: '/ros/grow/board', label: 'Business Health Board', subtitle: 'Owner filings, decisions, and value' },
        { routePath: '/ros/grow/journey', label: 'Business Journey', subtitle: 'Long-term growth and exit readiness' },
        { routePath: '/ros/grow/twin', label: 'AI Twin Studio', subtitle: 'Narrated business video studio' },
        { routePath: '/ros/concierge/referrals', label: 'Concierge Referrals', subtitle: 'Partner referrals and move requests' },
      ],
    },
    {
      id: 'office_ai',
      title: 'Office, Flows & AI',
      items: [
        { routePath: '/ros/office-ai', label: 'Office & AI Hub', subtitle: 'Documents, automations, agents, Harness, and Net Life' },
        { routePath: '/ros/office', label: 'Office Document Library', subtitle: 'Write docs, manage templates, and print PDFs' },
        { routePath: '/ros/flows', label: 'Flows & Automations', subtitle: 'Visual workflows, reminders, and drafts' },
        { routePath: '/ros/agents', label: 'Agent Library', subtitle: 'Save and hire reusable AI roles' },
        { routePath: '/ros/harness', label: 'Harness Control Center', subtitle: 'AI brief, approvals, work log, Brain, and SOPs' },
        { routePath: '/ros/work-log/ai-activity', label: 'AI Activity Log', subtitle: 'Full audit trail of AI calls and approvals' },
        { routePath: '/ros/net-life', label: 'Net Life (Personal)', subtitle: 'Private net worth, debt board, goals, and habits' },
      ],
    },
    {
      id: 'system',
      title: 'Today, Search & Settings',
      items: [
        { routePath: '/ros/today', label: 'Today Command Center', subtitle: 'Daily priorities and KPIs' },
        { routePath: '/ros/ask', label: 'Ask & Search', subtitle: 'Find jobs, customers, invoices, and tools' },
        { routePath: '/ros/settings', label: 'Settings & Admin', subtitle: 'Business controls and switching' },
        { routePath: '/ros/settings/company', label: 'Business Profile & Logo', subtitle: 'Company info, colors, and PDF logo' },
        { routePath: '/ros/settings/brand', label: 'Brand Kit', subtitle: 'One approved kit: logo, colors, fonts, voice' },
        { routePath: '/ros/settings/email-wizard', label: 'Guided Email Connect Wizard', subtitle: 'Connect Gmail, Outlook, or SMTP' },
        { routePath: '/ros/settings/profile', label: 'Public Business Profile', subtitle: 'Manage your public /pros profile page' },
        { routePath: '/ros/settings/api-mcp', label: 'API Keys & MCP', subtitle: 'Scoped API keys and MCP server access' },
        { routePath: '/ros/settings/plan', label: 'Plan & AI Usage', subtitle: 'Plan entitlements and AI activity summary' },
        { routePath: '/ros/setup', label: 'Guided Setup Wizard', subtitle: 'Step-by-step workspace setup checklist' },
      ],
    },
  ];

  const isItemEnabled = (routePath) => {
    switch (routePath) {
      case '/cam':
        return Boolean(config.companycamPro?.enabled);
      case '/ros/merch':
      case '/ros/shelf/scan':
      case '/ros/shelf/checkout':
      case '/ros/shelf/orders':
      case '/ros/shelf/labels':
      case '/ros/shelf/counts':
        return Boolean(config.merchEnabled || config.merch?.enabled || process.env.MERCH === '1');
      case '/ros/grow/twin':
        return Boolean(config.rosFullSuite?.twin);
      case '/ros/flows':
        return config.flows?.enabled !== false;
      case '/ros/agents':
        return Boolean(config.agentLibrary || config.agents?.library || process.env.AGENT_LIBRARY === '1');
      case '/ros/harness':
        return Boolean(config.harness?.tab || process.env.HARNESS_TAB === '1');
      case '/ros/work-log/ai-activity':
        return Boolean(config.harness?.worklog || process.env.HARNESS_WORKLOG === '1');
      case '/ros/net-life':
        return Boolean(config.netlife?.enabled || config.netLife?.enabled || process.env.NET_LIFE === '1');
      case '/ros/settings/brand':
        return Boolean(config.brandKit);
      case '/ros/settings/email-wizard':
        return Boolean(config.emailWizardEnabled || process.env.EMAIL_WIZARD === '1');
      case '/ros/settings/plan':
        return Boolean(config.harnessPackagingEnabled || process.env.HARNESS_PACKAGING === '1');
      default:
        return true;
    }
  };

  return groups
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => isItemEnabled(item.routePath) && canOpen(item.routePath))
        .map((item) => ({
          ...item,
          href: `${item.routePath}${qs}`,
        })),
    }))
    .filter((group) => group.items.length > 0);
}
