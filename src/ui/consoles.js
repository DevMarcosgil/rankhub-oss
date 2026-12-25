// ROS role consoles (role layer, 2026-12-03): each role's Today is a console -
// at most five attention items, and an EOS-style scorecard where every number
// carries a weekly goal slot and an accountable seat ("owner" in the EOS
// sense: who answers for the number).
//
// DATA HONESTY (owner rule): a console item renders only what a real source
// backs. A source is either { type: 'screen', route, label } - a RankHub page
// that exists today and holds the live data - or { type: 'gap', needs } - a
// named gap stating exactly what source the number needs before it may show.
// Goals are null until the owner sets them in the admin screen's policy; no
// number, goal or count is invented here.
const screen = (route, label) => ({ type: 'screen', route, label });
const gap = (needs) => ({ type: 'gap', needs });
const M = (label, owner, source) => ({ label, goal: null, owner, source });
const A = (label, owner, source) => ({ label, owner, source });

export const CONSOLES = {
  owner: {
    title: 'Owner console',
    attention: [
      A('Approvals waiting on you', 'Owner', gap('An approvals queue over estimates, discounts and payments: needs an approval state on estimates/discounts and a queue read model.')),
      A('Jobs in Needs Bid', 'Owner', screen('/field/board', 'Jobs board')),
      A('Money owed to you', 'Accountant', screen('/books/ar-aging', 'A/R Aging')),
      A('Reviews waiting for a reply', 'CMO', screen('/local/reviews', 'Reviews')),
      A('Unread customer messages', 'Office Manager', screen('/crm/conversations', 'Messages')),
    ],
    scorecard: [
      M('Revenue booked', 'Owner', gap('Booked-revenue rollup: needs signed contracts/estimates summed per week from the CRM + field estimates.')),
      M('Gross margin %', 'CFO', gap('Needs job costing (estimated vs actual cost per job) rolled up weekly; the per-job source is Job Costing.')),
      M('Cash position', 'CFO', screen('/books/bank', 'Bank Accounts')),
      M('AR aging', 'Accountant', screen('/books/ar-aging', 'A/R Aging')),
      M('Jobs sold', 'Sales Manager', gap('Needs a weekly count of opportunities moved to won/signed in the pipeline.')),
      M('Jobs completed', 'Production Manager', gap('Needs a weekly count of jobs moved to completed on the field board.')),
      M('Contract to completion cycle time', 'Production Manager', gap('Needs contract-signed and completed timestamps per job, averaged weekly.')),
      M('% five-star reviews', 'CMO', screen('/local/reviews', 'Reviews')),
      M('Leads', 'CMO', screen('/crm/leads', 'Lead Tracking')),
      M('Close rate', 'Sales Manager', gap('Needs won / (won + lost) per week from pipeline stage history.')),
    ],
    statements: [
      { label: 'Profit & Loss', route: '/books/profit-loss' },
      { label: 'Balance Sheet', route: '/books/balance-sheet' },
      { label: 'Cash Flow', route: '/books/cash-flow' },
    ],
  },
  ceo: {
    title: 'CEO console - run the week',
    attention: [
      A('Pipeline needs a decision', 'CEO', screen('/crm/opportunities', 'Pipeline')),
      A('This week\u2019s schedule', 'Production Manager', screen('/field/calendar', 'Schedule')),
      A('Jobs in Needs Bid', 'CEO', screen('/field/board', 'Jobs board')),
      A('Approvals waiting', 'CEO', gap('The approvals queue (see Owner console) filtered to CEO rights.')),
    ],
    scorecard: [
      M('Revenue booked', 'CEO', gap('Same booked-revenue rollup as the Owner scorecard.')),
      M('Jobs sold', 'Sales Manager', gap('Weekly won count from pipeline stage history.')),
      M('Schedule capacity used %', 'Production Manager', gap('Needs crew capacity (available hours) vs booked hours per week from the field calendar.')),
      M('Leads', 'CMO', screen('/crm/leads', 'Lead Tracking')),
      M('Close rate', 'Sales Manager', gap('Needs won / (won + lost) per week from pipeline stage history.')),
      M('Cash position', 'CFO', screen('/books/bank', 'Bank Accounts')),
    ],
  },
  cfo: {
    title: 'CFO console',
    attention: [
      A('Bills due this week', 'CFO', screen('/books/payables', 'Accounts Payable')),
      A('Money owed to you', 'Accountant', screen('/books/ar-aging', 'A/R Aging')),
      A('Bank needs review', 'CFO', screen('/books/bank-review', 'Bank Review')),
    ],
    scorecard: [
      M('Cash position', 'CFO', screen('/books/bank', 'Bank Accounts')),
      M('13-week cash forecast', 'CFO', gap('Needs a 13-week rollup over the Cash Forecast data (recurring entries + AR/AP due dates) - the forecast tool exists, the 13-week console rollup does not.')),
      M('AR aging', 'Accountant', screen('/books/ar-aging', 'A/R Aging')),
      M('AP aging', 'CFO', screen('/books/ap-aging', 'A/P Aging')),
      M('Job-cost variance', 'CFO', gap('Needs estimated vs actual margin per job compared weekly; per-job source is Job Costing (/field/profit).')),
      M('Overhead vs plan', 'CFO', gap('Needs actual overhead accounts vs the budget in Budgets (/books/budgets), rolled up monthly.')),
    ],
  },
  cmo: {
    title: 'CMO console',
    attention: [
      A('This week\u2019s fixes', 'CMO', screen('/seo/optimizer', 'SEO Optimizer')),
      A('Reviews waiting for a reply', 'CMO', screen('/local/reviews', 'Reviews')),
      A('New leads', 'CMO', screen('/crm/leads', 'Lead Tracking')),
    ],
    scorecard: [
      M('Lead flow by source', 'CMO', screen('/crm/attribution', 'Where leads come from')),
      M('Cost per lead', 'CMO', gap('Needs ad spend by source divided by leads by source for the same week.')),
      M('Close rate by source', 'CMO', gap('Needs leads joined to pipeline outcomes, grouped by source.')),
      M('Review velocity', 'CMO', gap('Needs a weekly count of new reviews; the reviews themselves live in Reviews (/local/reviews).')),
      M('Spend vs booked revenue', 'CMO', gap('Needs marketing spend (ads + tools) against booked revenue for the same period.')),
    ],
  },
  accountant: {
    title: 'Accountant / Office Manager console',
    attention: [
      A('Completed jobs not yet invoiced', 'Accountant', gap('Needs field jobs in a completed state with no linked invoice - a jobs x invoices join that does not exist yet.')),
      A('AR follow-up queue', 'Accountant', screen('/books/receivables', 'Accounts Receivable')),
      A('Bills due', 'Accountant', screen('/books/payables', 'Accounts Payable')),
      A('Payroll readiness', 'Accountant', gap('Needs timesheet totals approved for the pay period; the hours live in Crew & Timesheets (/field/timesheets).')),
    ],
    scorecard: [
      M('AR aging', 'Accountant', screen('/books/ar-aging', 'A/R Aging')),
      M('Invoices sent this week', 'Accountant', gap('Needs a weekly count + total of invoices issued from the payments ledger.')),
      M('Bills due in 7 days', 'Accountant', screen('/books/ap-aging', 'A/P Aging')),
      M('Uninvoiced completed jobs', 'Accountant', gap('Same jobs x invoices join as the attention item.')),
    ],
  },
  foreman: {
    title: 'Foreman console',
    attention: [
      A('Today\u2019s jobs', 'Foreman', screen('/field/home', 'Field home')),
      A('Your crew today', 'Foreman', screen('/field/timesheets', 'Crew & Timesheets')),
      A('End-of-day report', 'Foreman', gap('Needs an end-of-day report (photos, hours, issues) per job: photos and hours exist on the job; the combined report does not.')),
    ],
    scorecard: [
      M('Jobs done today', 'Foreman', gap('Needs a per-crew daily completion count from the field board.')),
      M('Photos per job', 'Foreman', screen('/field/photos', 'Photos')),
      M('Hours logged', 'Foreman', screen('/field/timesheets', 'Crew & Timesheets')),
      M('Issues raised', 'Foreman', gap('Needs an issues list on the job record (none exists yet).')),
    ],
  },
  salesman: {
    title: 'Salesman console',
    attention: [
      A('Leads assigned to you', 'Salesman', gap('Needs lead assignment (an owner per lead) in Lead Tracking; unassigned leads live in Lead Tracking (/crm/leads).')),
      A('Your appointments', 'Salesman', screen('/crm/calendars', 'Calendar')),
      A('Follow-ups due', 'Salesman', screen('/crm/tasks', 'Tasks')),
    ],
    scorecard: [
      M('Own close rate', 'Salesman', gap('Needs won / (won + lost) over the salesman\u2019s own opportunities.')),
      M('Own average ticket', 'Salesman', gap('Needs the salesman\u2019s signed estimates averaged per period.')),
      M('Appointments this week', 'Salesman', gap('Needs appointments filtered to the signed-in salesman.')),
    ],
  },
  'sales-manager': {
    title: 'Sales Manager console',
    attention: [
      A('Estimate & discount approvals', 'Sales Manager', gap('The approvals queue (see Owner console) filtered to sales approvals.')),
      A('Aging leads', 'Sales Manager', gap('Needs leads by age with no follow-up logged, from Lead Tracking + Tasks.')),
      A('Pipeline by rep', 'Sales Manager', screen('/crm/opportunities', 'Pipeline')),
    ],
    scorecard: [
      M('Funnel by rep', 'Sales Manager', gap('Needs pipeline stages grouped by opportunity owner.')),
      M('Team close rate', 'Sales Manager', gap('Needs won / (won + lost) per week across the team.')),
      M('Average ticket', 'Sales Manager', gap('Needs signed estimates averaged per period across the team.')),
      M('Leads assigned', 'Sales Manager', screen('/crm/leads', 'Lead Tracking')),
    ],
  },
  'production-manager': {
    title: 'Production Manager console',
    attention: [
      A('Problem jobs', 'Production Manager', gap('Needs a problem flag / days-in-stage alert on the field board.')),
      A('Jobs by stage', 'Production Manager', screen('/field/board', 'Jobs board')),
      A('This week\u2019s schedule', 'Production Manager', screen('/field/calendar', 'Schedule')),
    ],
    scorecard: [
      M('Jobs by stage, days in stage', 'Production Manager', gap('Needs stage-entry timestamps per job to age each stage.')),
      M('Completions this week', 'Production Manager', gap('Needs a weekly completion count from the field board.')),
      M('Labor vs budget per job', 'Production Manager', gap('Needs timesheet hours costed against the job\u2019s estimated labor; per-job source is Job Costing (/field/profit).')),
      M('Crews booked', 'Production Manager', screen('/field/calendar', 'Schedule')),
    ],
  },
};
