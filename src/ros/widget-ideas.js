// A shortcut describes a decision and opens its source page. Resolve the
// current project, learning aliases and route permissions at request time.
// Keep these IDs stable so a renamed widget stays on a person's home screen.
const groups = {
  work: [
    ['next-visit', 'Next visit', 'Check the next appointment and leave enough travel time.', '/ros/schedule'],
    ['crew-route', 'Crew route', 'Review today’s stops in order before the crew leaves.', '/ros/schedule/dispatch'],
    ['rain-delay', 'Rain delay', 'Find visits affected by bad weather and choose a new date.', '/ros/schedule/weather'],
    ['job-stages', 'Job stages', 'Compare job counts by stage to find where work is piling up.', '/ros/jobs'],
    ['crew-hours', 'Crew hours', 'Check open shifts and recorded hours before payroll.', '/ros/timecards'],
    ['equipment', 'Tools and vehicles', 'Check the equipment roster before assigning a truck or tool.', '/ros/equipment'],
    ['stock-gaps', 'Stock gaps', 'Check shortages and late deliveries before promising a start date.', '/ros/grow/stock'],
    ['site-photos', 'Site photos', 'Find the latest job photos and spot missing proof of work.', '/ros/capture/gallery'],
  ],
  customers: [
    ['missed-calls', 'Missed calls', 'Pick the next call to return from the recent call log.', '/ros/calls'],
    ['open-chats', 'Open conversations', 'Read the latest message before replying to a customer.', '/ros/messages'],
    ['new-lead', 'New lead', 'Capture a homeowner or seller inquiry while the details are fresh.', '/ros/leads/new'],
    ['customer-search', 'Customer lookup', 'Find an existing contact before adding a new record.', '/ros/customers'],
    ['open-deals', 'Open deals', 'Find a stalled opportunity and choose its next step.', '/ros/pipeline'],
    ['estimates', 'Estimate review', 'Compare proposal amounts and check which drafts need work.', '/ros/estimates'],
    ['bid-follow-up', 'Bid follow-ups', 'Choose which outstanding bid to follow up on today.', '/ros/follow-ups'],
    ['return-visits', 'Return visits', 'Check maintenance reminders for customers due for service.', '/ros/service-plans'],
  ],
  money: [
    ['cash-activity', 'Cash activity', 'Compare recent payments with expenses before making a purchase.', '/ros/money'],
    ['invoice-review', 'Unpaid invoices', 'Check due dates and balances to prioritize collections.', '/ros/money/invoices'],
    ['daily-deposit', 'Daily deposit', 'Match receipts by payment method to the day’s deposit.', '/ros/money/eod'],
    ['business-miles', 'Business miles', 'Log mileage after a service call or property showing.', '/ros/money/mileage'],
    ['vendor-payments', '1099 review', 'Check yearly vendor payments for missing tax information.', '/ros/money/1099'],
    ['year-end', 'Year-end summary', 'Review the annual figures before meeting your accountant.', '/ros/money/tax-pack'],
    ['weekly-margin', 'Weekly margin', 'Compare last week’s job margin with your target.', '/ros/grow/scorecard'],
    ['board-review', 'Board review', 'Check overdue obligations and choose the next board decision.', '/ros/grow/board'],
  ],
  growth: [
    ['launch', 'Launch checklist', 'Check your offer, service area and contact path before going live.', '/ros/grow/launch'],
    ['renewals', 'License renewals', 'Find expiring licenses and verify the next filing deadline.', '/ros/grow/licenses'],
    ['search-fixes', 'SEO priorities', 'Pick one website fix from the latest search report.', '/ros/grow/report'],
    ['rival-watch', 'Competitor changes', 'Compare rival search visibility with last month’s results.', '/ros/grow/market'],
    ['local-reach', 'Territory map', 'Find a neighborhood where local search rankings slipped.', '/ros/grow/territories'],
    ['listing-turnover', 'Listing turnover', 'Compare neighborhood closings and inventory in your licensed report.', '/ros/grow/realty'],
    ['next-hire', 'Next hire', 'Compare hiring, contracting and waiting against booked work.', '/ros/grow/hiring'],
    ['exit-readiness', 'Business milestones', 'Check the next milestone from solo operation through a sale.', '/ros/grow/journey'],
  ],
  games: [
    ['market-turn', 'Market campaign', 'Plan a month of expansion and test the cost before taking a turn.', '@market'],
    ['cash-practice', 'Cover the Draw', 'Build a maintenance route that covers bills in a slow month.', '@learn?track=runway'],
    ['search-practice', 'Local search studio', 'Trace a practice search campaign from first click to paid job.', '@learn?track=agency'],
    ['roof-practice', 'Roofing challenge', 'Protect a roofing job’s margin through a storm and scope change.', '@learn?track=roof'],
    ['dispatch-practice', 'Dispatch week', 'Keep six appointments on track when a van breaks down.', '@learn?track=dispatch'],
    ['listing-practice', 'Your first listing', 'Win a seller’s trust and try to close within 90 days.', '@learn?track=realty'],
    ['sale-practice', 'Second Shift', 'Grow a one-van repair shop and weigh a buyer’s offer.', '@learn?track=studio'],
    ['shop-practice', 'The printable shop', 'Test a digital product and calculate what each sale earns.', '@learn?track=shop'],
  ],
};

export const widgetIdeas = Object.entries(groups).flatMap(([group, rows]) =>
  rows.map(([id, title, detail, route]) => ({ id, group, title, detail, route })));
