// Shared metadata for launcher, web, REST and MCP. Only the server imports the simulation engines.
export const challenges = [
  {
    id:'freeze', title:'Before the Freeze', vertical:'services', category:'Scheduling',
    role:'Heating service manager', minutes:8,
    mechanic:'A cold front moves up a day. Reserve slots for emergency calls or fill them with tune-ups as each forecast comes in.',
    success:'Restore heat for every urgent caller and keep at least eight of ten booked visits.',
  },
  {
    id:'offers', title:'Offer Night', vertical:'realty', category:'Negotiation',
    role:'Listing agent', minutes:10,
    mechanic:'Three offers arrive at once. Compare credits, financing and contingencies, then counter one buyer before the seller’s moving date.',
    success:'Close by day 30 with at least $320,000 in net proceeds for the seller.',
  },
  {
    id:'hire', title:'The First Hire', vertical:'both', category:'Hiring',
    role:'Solo founder', minutes:12,
    mechanic:'Your inbox is costing you sales. Choose a start date, compare help by the hour with a full-time hire and make room for training.',
    success:'Recover ten hours a week by month three with two payrolls still in reserve.',
  },
  {
    id:'bids', title:'Sealed Bids', vertical:'services', category:'Pricing',
    role:'Commercial estimator', minutes:9,
    mechanic:'Bid against unseen rivals for three roofing contracts. Buy a site survey to narrow your cost range or keep the cash for materials.',
    success:'Win two contracts and finish each with at least a 20% gross margin.',
  },
  {
    id:'comps', title:'The Missing Comp', vertical:'realty', category:'Valuation',
    role:'Buyer’s agent', minutes:7,
    mechanic:'Pick three comparable sales from a crowded map. Spend limited research credits to uncover renovations and seller concessions.',
    success:'Predict the hidden sale price within 5% on three of four homes.',
  },
  {
    id:'clicks', title:'Who Won the Sale?', vertical:'both', category:'Marketing',
    role:'Marketing lead', minutes:10,
    mechanic:'Search ads, email and referrals all claim the same customer. Match leads to receipts, then pause one channel to test its impact.',
    success:'Remove every duplicate and earn more gross profit per ad dollar in the second round.',
  },
  {
    id:'permits', title:'Permit Queue', vertical:'services', category:'Compliance',
    role:'Project coordinator', minutes:8,
    mechanic:'Sequence applications and inspections for four remodels. A rejected drawing sends one job back into the queue.',
    success:'Pass all required inspections in six weeks without starting any work before approval.',
  },
  {
    id:'chain', title:'Chain Reaction', vertical:'realty', category:'Closings',
    role:'Transaction coordinator', minutes:12,
    mechanic:'Three families need the proceeds from one sale to fund the next. Reorder signings and negotiate extensions after an appraisal delay.',
    success:'Close all three linked sales without a missed deadline or uncovered deposit.',
  },
  {
    id:'board', title:'The Deciding Vote', vertical:'both', category:'Strategy',
    role:'Board chair', minutes:15,
    mechanic:'Two directors want a second office. Two want to pay down debt. Request evidence, amend the budget and cast the deciding vote.',
    success:'Keep the board’s quarterly sales target and stay above the cash reserve through a downturn.',
  },
  {
    id:'shelf', title:'The Last Part', vertical:'services', category:'Inventory',
    role:'Parts buyer', minutes:7,
    mechanic:'Split scarce stock between two repair depots. Reorder before the supplier cutoff and decide when a rush shipment is worth the cost.',
    success:'Fill 19 of 20 repair orders on time with less than $500 in leftover parts.',
  },
  {
    id:'staging', title:'Ready for Photos', vertical:'realty', category:'Listing prep',
    role:'Listing producer', minutes:6,
    mechanic:'With two days and $1,500, choose repairs, staging and photo slots for a vacant home. Each vendor changes the schedule.',
    success:'Launch the listing on time, within budget, and book six showings in its first week.',
  },
  {
    id:'rescue', title:'The Second Chance', vertical:'both', category:'Customer care',
    role:'Customer service lead', minutes:6,
    mechanic:'Investigate five complaints from call notes and invoices. Choose a remedy, assign follow-up and fix the cause before it happens again.',
    success:'Resolve four cases within 48 hours and prevent a repeat complaint in the next round.',
  },
  {
    id:'renewals', title:'Renewal Season', vertical:'services', category:'Retention',
    role:'Maintenance plan manager', minutes:10,
    mechanic:'Set service tiers, renewal prices and visit limits for 100 households. Every plan sold takes hours off next season’s calendar.',
    success:'Keep 80 members, cover every promised visit and earn a positive service margin.',
  },
  {
    id:'vacancy', title:'Vacancy Clock', vertical:'realty', category:'Leasing',
    role:'Property manager', minutes:9,
    mechanic:'Set asking rents and choose repair windows for six empty units. Compare lost rent with the cost of a faster turnaround.',
    success:'Lease five units within 30 days while meeting the building’s net income target.',
  },
  {
    id:'exit', title:'Keys to the Company', vertical:'both', category:'Business sale',
    role:'Selling founder', minutes:18,
    mechanic:'A buyer has ten questions and you have five days. Reconcile the books, document handoffs and weigh cash today against an earnout.',
    success:'Clear every diligence request and secure $500,000 at closing with no more than 60 days of transition work.',
  },
];
