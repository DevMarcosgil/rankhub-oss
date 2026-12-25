// I18N_ES on: the app-wide Spanish catalog (ES_APP) and the page-body catalog join the translator, so the core
// surfaces (ROS shell + Today/Jobs/Money/Customers/Schedule/Flows/Settings, Classic shell + board + job pages,
// customer documents) resolve in Spanish. A missing Spanish string still falls back to the English text itself —
// never a raw key. Env is set before any app module loads; each test file is its own process.
process.env.I18N_ES = '1';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { translator, crewTranslator, missingFor } = await import('../src/i18n.js');
const { config } = await import('../src/config.js');

// The core-surface contract: every string here must have a Spanish entry once I18N_ES is on.
const CORE = [
  // shell / switcher surroundings (both shells)
  'Account', 'Active project', 'All apps', 'App navigation', 'App tools', 'Classic', 'Close search', 'Command palette',
  'Expand menu', 'Games', 'Games and training', 'How to use', 'Interface mode', 'Notifications', 'Open this menu to load notifications.',
  'Project', 'Search RankHub', 'Search tools, jobs, contacts or projects', 'Select Business', 'Sign in', 'Simple', 'Advanced',
  'Skip to content', 'Skip to work area', 'Switch project', 'Workspace Settings', 'Workspace navigation', 'Workspace settings',
  'Your dock', '(current)', 'Account menu',
  // ROS nav + dock apps
  'Today', 'Jobs', 'Money', 'Customers', 'Schedule', 'Automations', 'Settings',
  // Today
  'Call Back', 'Unpaid', 'Approved', 'Call Now', 'Open Calls', 'Collect Payment', 'Open Job', 'Schedule Job', 'New Job',
  'Unpaid Invoices', 'Scheduled Today', 'Calls to Return', 'Photos Waiting', 'All caught up', 'Tap to call back',
  'All attached to jobs', 'Attach to a job', 'Log a Call', 'Take Photo', 'Get Paid',
  '{n} invoice open', '{n} invoices open', '{n} stop on your calendar', '{n} stops on your calendar',
  // Jobs (stages + board words)
  'Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress', 'Completed', 'Invoiced', 'Paid', 'Canceled',
  'Incoming', 'Appt scheduled', 'Follow-up', 'Pre-production', 'Post-production', 'Unqualified',
  'No jobs in {stage}.', 'See all jobs', 'No description on this job yet.', 'Type: ', 'Address: ', 'Phone: ', 'Scheduled: ',
  'Status', 'Move', 'Peek', 'Name, job number, address, type or description',
  // Money
  'Payments In', 'Job Costs', 'Books & Profit', 'Money Collected', 'Job Profit',
  // Customers
  'All Customers', 'Owes Money', 'Open Jobs', '+ Add Customer', 'Edit contact record',
  // Schedule
  'Day', 'Week', 'Needs a Date', 'Morning pulse', 'Check in', 'Due today', 'Past due', 'Work log', 'Show more',
  'No job check-ins due today.', 'Crew timecards', 'Related tasks', 'Workflow shortcuts',
  // Flows / Automations
  'Flows', 'On', 'Draft', 'Paused', 'Archived', 'Event', 'Webhook', 'Form', 'Manual', 'Never run', 'Last run: ',
  'Open the full editor', 'Open in editor', 'Waiting approval',
  'Automations for this business. Drafts wait for your 1-tap approval — nothing sends on its own.',
  'External sends are OFF (dark). Email and text steps build drafts for approval only.',
  // Settings groups + unified tabs
  'Settings & Admin', 'Business Profile & Branding', 'Company Name, Logo & Proposal Header', 'Business Hours & Service Area',
  'Team & Permissions', 'Crew & Office Users', 'Owner Approvals', 'Phone & Messaging', 'Phone Numbers & Call Routing',
  'Email & Text Templates', 'Billing & Books', 'Payments & Invoices Setup', 'Books & Categories', '1099 Contractors',
  'Website & Domains', 'Web Domains', 'Advanced & System', 'Integrations & Connections', 'System Diagnostics',
  'Repeat visits and reminders', '1099 subcontractors and payouts', 'Books, deposits, and tax reports',
  'Calls and customer messages', 'Customers and repeat visits', 'Schedule and dispatch tools', 'Photos and measurements',
  'Business settings and branding', 'Search and local market reports', 'All Plans & Follow-Ups', 'Recurring Service Plans',
  'Post-Job Check-Ins', 'Payouts & W-9 Roster', 'Annual 1099 Totals', 'Money & Costs', 'Daily Bank Deposit', 'CPA Tax Pack',
  'Calls & Callbacks', 'Texts & Emails', 'Quick Call Logger', 'Customers Directory', 'Repeat Visits & Reminders',
  'Schedule & Stops', 'Assign Job Date', 'Morning Dispatch', 'Weather Delay', 'Take Photos & Measure', 'Unattached Drafts',
  'Customer Photo Gallery', 'Settings & Business', 'Company Profile & Logo', 'Search Checkup', 'Competitor Shifts',
  'Monthly Action Plan', 'Books & reports',
  // setup wizard chrome
  'Set up RankHub', 'Classic setup', 'Done', 'Skipped', 'To do', 'Start', 'Review', 'Save & continue', 'Skip for now',
  'Start using RankHub', 'Add your business first', 'Accounts & seats', 'Business name', 'Business phone (optional)',
  'Service areas', 'Website (optional)', 'Which work do you do?',
  // email wizard chrome
  'My Gmail / Google Workspace', 'My Outlook / Microsoft 365', 'RankHub sends for me', 'Turn on email sending',
  'I understand — turn on email sending for this workspace', 'OK', 'needs a look', 'missing',
  // company profile / logo
  'Choose a PNG or JPEG logo image from your device.', 'Current logo is saved. Choose a new image to replace it.',
  'Proposal Logo (PNG or JPEG, Optional)', 'Choose project',
  // Classic board
  'Search & filters', 'All columns', 'Any', 'Starred', 'No address', 'Type', 'Work type', 'No work type', 'Sales Rep',
  'Crew', 'Received from', 'Received through', 'My jobs', 'Location', 'All', 'No location', 'Sort and more filters',
  'Stages', 'Any time', 'Unassigned', 'Manage all sources', 'Created by', 'Job owner', 'Anyone', 'Apply filters',
  'Export these jobs (CSV)', 'Clear filters', 'Keep this view for next time', 'Using your saved view', 'Organize',
  'Job Map', 'Trash', 'Saved filters', 'Save filter', 'Save card fields', 'New job form', 'Customer name', 'Email',
  'Address', 'Company', 'Lead Source', 'Workflow', 'By type / default', 'Repair Price ($)', 'Estimated labor (minutes)',
  'Repair Description', 'Pin (lat, lng)', 'Use my location', 'Create job', 'New job from template', 'Template',
  'Create from template', 'Columns', 'Show selected columns', 'Use default columns', 'Actions', 'No jobs match.',
  'Status columns', 'Swipe to see every job stage.', '+ New job', 'No jobs to show. Use Search & filters to change this view.',
  'Quick look', 'no customer', 'Change status', 'Update status', 'Next step:', 'No jobs in this stage.', 'Job summary',
  'Close', 'Loading…', 'Pick a job', 'No jobs yet.',
  // Classic job page chrome
  'Job board', 'No status', 'In trash', 'Archived', 'Job details', 'Scope of work', 'Estimated labor:', 'Unset',
  'Tracked labor:', 'Tasks:', 'Get directions', 'Job details & actions', 'Edit job', 'Starred', 'Star',
  'Job name, close date and owner', 'Job name', 'Close date', 'Job owner', 'No owner', 'Change customer', 'Add a customer',
  'Bid options', 'Job Costing', 'Documents', 'Estimates & invoices', 'Budget', 'Team', 'Insurance', 'Sub bids',
  'Proposals', 'Photos', 'Notes & activity', 'Job Log', 'Timeline', 'Overview', 'Measure', 'Checklists', 'Time',
  // customer documents (public page + PDF)
  'Invoice', 'Estimate', 'Credit memo', 'Billed to', 'Due Date', 'Balance due', 'Subtotal', 'Discount', 'Tax',
  'Includes tax', 'TOTAL', 'Paid', 'Credits applied', 'Applied', 'LEFT TO APPLY', 'Project', 'Job',
  'Project overview', 'Line items', 'Description', 'Qty', 'Unit', 'Price', 'Amount', 'yes', 'no',
  'Exclusions', 'Payments', 'Memo', 'Terms and conditions', 'Product information', 'Project Location:',
  'Document unavailable', 'This link is not valid.', 'Status', 'Optional items', 'Total', 'Payment options',
  'Accept estimate', 'Decline', 'Gallery', 'Attachments', 'Download PDF', 'Pay online', 'PAY ONLINE',
  'Scan to pay by card or bank', 'Page',
];

test('the I18N_ES flag reads on', () => {
  assert.equal(config.i18nEs, true);
});

test('flag on: every core-surface string has a Spanish entry', () => {
  assert.deepEqual(missingFor('es', CORE), []);
});

test('flag on: contractor Spanish, not word swaps', () => {
  const tr = translator('es');
  assert.equal(tr('Automations'), 'Automatizaciones');
  assert.equal(tr('Estimate'), 'Presupuesto');
  assert.equal(tr('Invoice'), 'Factura');
  assert.equal(tr('Credit memo'), 'Nota de crédito');
  assert.equal(tr('Billed to'), 'Facturar a');
  assert.equal(tr('Balance due'), 'Saldo pendiente');
  assert.equal(tr('Line items'), 'Partidas');
  assert.equal(tr('Terms and conditions'), 'Términos y condiciones');
  assert.equal(tr('Crew'), 'Cuadrilla');
  assert.equal(tr('Money'), 'Dinero');
  assert.equal(tr('Due Date'), 'Fecha de vencimiento');
  assert.equal(tr('Project overview'), 'Resumen del proyecto');
  assert.equal(tr('Scope of work'), 'Alcance del trabajo');
});

test('flag on: placeholders survive translation', () => {
  const tr = translator('es');
  assert.equal(tr('{n} invoices open', { n: 3 }), '3 facturas pendientes');
  assert.equal(tr('No jobs in {stage}.', { stage: 'Facturado' }), 'No hay trabajos en Facturado.');
});

test('flag on: the crew translator translates the app catalog too', () => {
  assert.equal(crewTranslator('es')('Automations'), 'Automatizaciones');
  assert.equal(crewTranslator('es')('Unpaid Invoices'), 'Facturas pendientes');
  assert.equal(crewTranslator('en')('Automations'), 'Automations');
});

test('flag on: English is untouched and unknown strings fall back to the English text, never a key', () => {
  assert.equal(translator('en')('Automations'), 'Automations');
  assert.equal(translator('es')('Some brand new string 12345'), 'Some brand new string 12345');
});
