// Common strategy mechanics translated into independent operating decisions.
// Each branch has two starting choices, two specializations and a capstone.
// The leading sign determines the target direction. It is never a score.
export const paths={
  growth:'Market reach', resilience:'Reliable delivery', trust:'Trust and retention',
  freedom:'Owner independence', transfer:'Transfer readiness',
};
const definitions=[
 ['reach','Local discovery','Marketing lead','growth','territories',[
  ['Exploration','Map a starting market','Repeat a service grid around your home base. Exclude failed observations.','+matched points'],
  ['Fog of war','Close a blind spot','Verify three competitor signals from dated sources in an unmeasured area.','+verified signals'],
  ['Border pressure','Regain a close result','Improve a relevant page where you rank second or third. Repeat the same grid.','+first positions'],
  ['Scouting reports','Check a rival’s movement','Match exact keywords and coordinates between months. Review new leaders separately.','+verified changes'],
  ['Territorial control','Defend a second service','Prove two leads and reliable delivery across a second service area.','+qualified areas']]],
 ['brand','Brand and website','Creative lead','growth','launch',[
  ['Founding identity','Name a clear offer','Test the offer with customers and ask them to explain it back.','+correct summaries'],
  ['Starting location','Check the contact path','Complete a phone and form inquiry on a small screen. Time the slower path.','-seconds to inquire'],
  ['Cultural output','Publish useful proof','Prepare a permissioned project story. Measure interested readers through a dedicated form.','+qualified inquiries'],
  ['Infrastructure upgrades','Remove a mobile obstacle','Repair a broken link, a missing field or a slow page. Retest the full journey.','-failed checks'],
  ['Landmarks','Build a flagship guide','Turn a frequent question into a useful guide and track resulting consultations.','+consultations']]],
 ['prospect','Prospecting','Business development','growth','campaigns',[
  ['Scouts','Interview the market','Ask consenting prospects what triggered their last purchase. Record patterns without identities.','+completed interviews'],
  ['Emissaries','Open a referral channel','Find willing partners with complementary services and document referral rules.','+active partners'],
  ['Resource discovery','Qualify real demand','Test one segment against budget, decision timing and a service you can deliver.','+qualified requests'],
  ['Trade missions','Test a partner introduction','Measure appointments from approved introductions, including any referral cost.','+kept appointments'],
  ['Expansion','Repeat a profitable channel','Compare two different markets using the same offer and contribution definition.','+profitable markets']]],
 ['sales','Conversion','Sales lead','growth','scorecard',[
  ['Initiative','Shorten first response','Measure median minutes from a qualified inquiry to a human response.','-response minutes'],
  ['Negotiation','Test a clearer proposal','Explain inclusions, options and exclusions before discussing price.','+accepted proposals'],
  ['Movement points','Protect appointment time','Reserve response and follow-up blocks. Compare unanswered qualified requests.','-missed requests'],
  ['Policy choices','Protect the price floor','Review exceptions before approval and compare quoted with actual delivery cost.','-below-floor quotes'],
  ['Economic victory','Win on contribution','Keep a cohort fixed and include follow-up cost when measuring contribution per sale.','+USD per win']]],
 ['promote','Advertising and content','Demand generation','growth','market',[
  ['Resource allocation','Cap one channel','Compare spend per attributable qualified request using a dedicated landing page.','-USD per qualified lead'],
  ['Rival intelligence','Compare public offers','Verify dated ad appearances, pages and service claims. Keep unknown spend blank.','+matched observations'],
  ['Research boost','Test a single creative change','Compare qualified conversions from matched audiences without using sensitive traits.','+qualified conversions'],
  ['Counterplay','Fill a useful content gap','Answer an overlooked customer question with verifiable local examples.','+search inquiries'],
  ['Influence','Diversify acquisition','Reduce dependence on the largest channel while checking total contribution.','-top channel percent']]],
 ['partners','Alliances and suppliers','Partnership lead','trust','companies',[
  ['Independent communities','Support a local program','Offer relevant training or service with permission. Record fulfilled commitments.','+commitments kept'],
  ['Diplomacy','Verify a service partner','Review coverage, insurance and quality references without sharing competitive pricing.','+qualified partners'],
  ['Alliances','Coordinate a joint project','Assign each provider a distinct deliverable and record accepted handoffs.','+accepted handoffs'],
  ['Trade agreements','Create a backup source','Confirm independent supplier terms, lead times and a tested alternative for key items.','+dual-sourced items'],
  ['Shared projects','Review partner dependability','Compare missed delivery dates and defects under the same service standard.','-failed handoffs']]],
 ['service','Reputation and retention','Customer success','trust','report',[
  ['Happiness','Resolve a recurring complaint','Categorize service issues. Correct the most common cause and check recurrence.','-repeat complaints'],
  ['Loyalty','Measure a returning cohort','Review repeat orders over a fixed window with canceled work removed.','+repeat customers'],
  ['Stability','Recover a difficult job','Agree on an owner, a remedy and a date. Follow through and verify acceptance.','-open escalations'],
  ['Cultural exchange','Request unbiased reviews','Apply the same invitation rule to all eligible customers. Respect consent and opt-outs.','+eligible invitations'],
  ['Legacy','Retain customers through handoff','Let a trained backup own follow-up for a cohort. Review completed commitments.','+retained accounts']]],
 ['supply','Inventory','Stock manager','resilience','resources',[
  ['Strategic resources','Reconcile usable stock','Count on-hand units by location and investigate discrepancies against holds.','-unresolved discrepancies'],
  ['Warehouses','Set reorder points','Estimate usage during lead time plus safety stock for one critical SKU.','+items with reorder rules'],
  ['Production queues','Prioritize shortages','Protect confirmed work first. Review unmet allocations before new reservations.','-shortage lines'],
  ['Trade routes','Compare delivered supply','Record supplier delays and partial deliveries including the cost of transport.','-late deliveries'],
  ['Supply networks','Run a shortage drill','Test a supplier delay and verify alternate capacity without promising unavailable work.','-jobs blocked']]],
 ['fleet','Fleet and equipment','Fleet manager','resilience','resources',[
  ['Mobility','Check road readiness','Review inspection, registration, insurance and out-of-service status before allocation.','-unresolved vehicle holds'],
  ['Upkeep','Schedule preventive care','Review odometers and usage hours against service intervals. Account for downtime.','-overdue services'],
  ['Terrain costs','Consolidate travel','Cluster nearby calls while preserving response commitments. Compare nonbillable travel.','-travel minutes per visit'],
  ['Equipment upgrades','Compare repair and replacement','Review repair spend and lost work against an equivalent rental or replacement.','-downtime hours'],
  ['Transport capacity','Rehearse a vehicle outage','Replan the day around an unavailable vehicle. Verify backup drivers and equipment.','-uncovered stops']]],
 ['skills','Training and certification','Training lead','freedom','hiring',[
  ['Experience','Observe a real work sample','Score a task against written criteria. Require independent review before sign-off.','+demonstrated skills'],
  ['Prerequisites','Check required credentials','Match roles to current certificates, scope and expiry dates with the issuing authority.','-missing credentials'],
  ['Promotion','Train a backup','Observe the backup completing the full task including customer handoff.','+independent backups'],
  ['Specialists','Protect qualified capacity','Reserve an appropriately qualified worker and confirm credential coverage through completion.','+covered assignments'],
  ['Mastery','Prepare another trainer','Have the new trainer run a supervised class and independently assess its results.','+verified trainers']]],
 ['staff','Hiring and delegation','People lead','freedom','hiring',[
  ['Population growth','Confirm recurring demand','Separate sustained workload from a short surge. Test the downside hiring forecast.','+covered payroll weeks'],
  ['Specialization','Specify a repeatable role','Write scoreable outcomes, boundaries and a paid work sample for one role.','+approved role briefs'],
  ['Growth limits','Compare a hire with a subcontractor','Stress-test cash remaining after training, supervision and lower utilization.','+USD reserve'],
  ['Mentorship','Review the first 90 days','Check observed skill, quality and independent delivery with the employee.','+goals demonstrated'],
  ['Governors','Delegate an operating decision','Set an approval boundary, backup and escalation path. Audit reversals and quality.','-routine owner interventions']]],
 ['systems','Research and automation','Process lead','freedom','scorecard',[
  ['Research tree','Measure a bottleneck','Time a repeated handoff and identify rework before buying a tool.','-rework minutes'],
  ['Civic policies','Write one decision rule','Document an approval threshold with exceptions and a fallback owner.','+tested policies'],
  ['Technology unlock','Trial a reversible automation','Use test records to compare time saved and false actions with manual review.','-manual minutes'],
  ['Government reform','Test decision rights','Run ambiguous cases through the actual approval path. Remove conflicting instructions.','-conflicting decisions'],
  ['Age transition','Run independently for a week','Record exceptions during a planned absence and change the process before retrying.','-owner callbacks']]],
 ['finance','Cash and profitability','Finance lead','transfer','board',[
  ['Treasury','Build a cash floor','Reconcile unrestricted cash and mandatory outflows against the next payroll date.','+weeks of coverage'],
  ['Yields','Measure contribution by offer','Subtract variable delivery costs and channel spend from attributed receipts.','+USD per delivery'],
  ['Budget policy','Collect aging receivables','Confirm the balance, dispute status and next contact date for each overdue invoice.','-USD overdue'],
  ['Opportunity cost','Compare two uses of time','Choose the higher contribution per constrained hour after a downside check.','+USD per hour'],
  ['Prosperity','Reduce customer concentration','Grow other accounts while preserving service and margin for the largest one.','-largest customer percent']]],
 ['risk','Resilience and compliance','Risk lead','resilience','licenses',[
  ['Disaster preparation','Check coverage dates','Verify insurance, licenses and filing dates for every place you operate.','-overdue requirements'],
  ['Defensive planning','Remove single points of failure','Identify essential accounts, assets and vendors without a tested backup.','-uncovered dependencies'],
  ['Emergency response','Run a cancellation drill','Replan around a weather disruption and verify approved customer communications.','-unresolved exceptions'],
  ['Recovery','Test a restore','Use an isolated copy to verify that business records can be restored.','-recovery minutes'],
  ['Crisis resolution','Close corrective actions','Rehearse the failure again. Require evidence that the original problem is resolved.','-repeat failures']]],
 ['council','Board and governance','Director','transfer','board',[
  ['Council','Assign board decisions','Record one accountable person and a review date for every open decision.','-unassigned decisions'],
  ['Advisors','Invite a dissenting review','Ask a reviewer to document alternatives, risks and conflicts before commitment.','+reviewed alternatives'],
  ['Policy slots','Limit competing priorities','Stop or defer low-return initiatives so the team can complete a smaller set.','-overdue actions'],
  ['Resolutions','Verify a board outcome','Compare the original expectation to results and minute the next decision.','+decisions reviewed'],
  ['Institutional memory','Transfer governance records','Confirm that an authorized backup can retrieve minutes and follow obligations.','+verified records']]],
 ['transfer','Succession and sale','Owner','transfer','journey',[
  ['Legacy planning','Organize buyer evidence','Assign a reviewer and expiry date to each diligence category. Keep sensitive files private.','-unverified items'],
  ['Succession','Hand over relationships','Test a backup for customer, supplier and bank workflows with appropriate permission.','+verified handoffs'],
  ['Negotiated outcomes','Compare net offers','Separate cash at close, financing, holdbacks and contingent payments. Review with advisers.','+USD cash at close'],
  ['Continuity','Rehearse transition','Record remaining obligations, access owners and a customer continuity plan.','-unassigned obligations'],
  ['Endgame','Verify closing and follow-through','Reconcile signed terms, receipts and remaining deadlines before recording a transition.','-open closing exceptions']]],
 ['field','Field operations','Field supervisor','resilience','resources',[
  ['Work orders','Prepare tomorrow’s jobs','Verify scope, permit, qualified crew, equipment and stock before scheduling.','-unready jobs'],
  ['Districts','Zone the dispatch day','Define dispatch zones and a fallback crew. Track late arrivals after travel.','-late arrivals'],
  ['Building improvements','Verify quality at completion','Check the scope, closeout evidence and customer acceptance before invoicing.','-return visits'],
  ['Adjacency','Link neighboring jobs','Share travel and staging between nearby projects without double-booking assets.','-idle hours'],
  ['Regional network','Prove a second service hub','Test a backup team in a neighboring market with real cost and lead data.','+profitable crew days']],'services'],
 ['property','Residential sales','Broker or agent','growth','realty',[
  ['Cartography','Verify market coverage','Check authorized statuses, time window and housing stock for comparable geographies.','+verified markets'],
  ['Market intelligence','Test an opening','Compare turnover, supply and office concentration using complete authorized months.','+validated openings'],
  ['Trade specialization','Compare representation sides','Choose buyer or listing capacity. Compare net commissions with hours and acquisition spend.','+USD per hour'],
  ['Public works','Host a market education session','Use broker-approved material and inclusive outreach. Count consented consultations.','+consultations'],
  ['Regional influence','Verify representation growth','Review closed sides in comparable markets with appropriate attribution rights.','+closed sides']],'realty'],
 ['quality','Data and access','Systems administrator','trust','report',[
  ['Information networks','Confirm source freshness','Check dates and owners for search, customer, operational and financial inputs.','-stale sources'],
  ['Stewardship','Audit business access','Review active permissions, departed accounts and key owners. Never copy credentials.','-unreviewed accounts'],
  ['Signal quality','Repeat a source check','Verify duplicate identities and confirm a missing source is not counted as zero.','-unverified records'],
  ['Boundary rules','Test limited access','Confirm a test crew member can access assigned work without unrelated customer data.','+permission checks passed'],
  ['Preservation','Rehearse a provider change','Validate exports, consent, deletion duties and a fallback process before switching.','+verified recovery paths']]],
 ['product','New offers','Product lead','growth','launch',[
  ['Unique capability','Validate a differentiator','Show a sample outcome and compare buyer willingness to book with the current offer.','+requests for a quote'],
  ['Natural advantages','Check local fit','Compare service conditions, seasonality and available partners in a reachable market.','+qualified opportunities'],
  ['Innovation','Run a limited pilot','Cap the pilot, track defects and measure actual delivery time against the plan.','-minutes over plan'],
  ['Resource conversion','Bundle complementary work','Test an optional bundle with separate prices. Compare contribution after delivery.','+USD per order'],
  ['Special project','Decide whether to scale','Document a repeatable offer and check return rates with another delivery lead.','+repeatable orders']]],
];
export function strategyCatalog(vertical) {
  return definitions.filter(row=>!row[6]||row[6]===vertical).map(([key,name,role,aim,tool,rows])=>({
    key,name,role,aim,tool,plays:rows.map(([mechanic,title,description,metric],i)=>({
      id:key+'-'+(i+1),mechanic,title,description,metric:metric.slice(1),whole:!/(USD|percent|minutes|hours|seconds|weeks)/.test(metric),direction:metric[0]==='+'?'up':'down',
      needs:[[],[],[1],[2],[3,4]][i].map(n=>key+'-'+n),
    }))
  }));
}
