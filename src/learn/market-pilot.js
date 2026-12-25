// Only numeric summaries of the owner's practice turn leave this module.
// A saved pilot needs its own baseline measured in the operating business.
const tools={
  report:'Search performance report', territories:'Territory board',
  campaigns:'Growth campaigns', scorecard:'Weekly scorecard',
  resources:'Resource board', stock:'Stock room',
  realty:'Real estate sales', board:'Business health',
};
const links=(...keys)=>keys.map(key=>({label:tools[key],route:'/ros/grow/'+key}));
const destinations={
  'service-search':['report','territories'],
  'estimate-return':['campaigns','scorecard'],
  'crew-routing':['resources','scorecard'],
  'kit-check':['stock','resources'],
  'seller-search':['report','territories'],
  'seller-return':['campaigns','scorecard'],
  'file-review':['scorecard','board'],
  'listing-prep':['realty','scorecard'],
};
export function pilotTools(id){
  return Object.hasOwn(destinations,id)?links(...destinations[id]):[];
}
const count=n=>Number.isSafeInteger(n)&&n>=0;
const plural=(n,noun,many=noun+'s')=>n+' '+(n===1?noun:many);

function searchSignal(m,work){
  return m.bookings
    ? 'The simulation credited search with '+m.search+' of '+m.bookings+' '+work+'.'
    : 'The simulation produced no bookings. Check whether search brings any relevant inquiries.';
}
function responseSignal(m){
  // A ready request turned away by the capacity limit is a separate signal.
  const undecided=m.leads-m.bookings-m.missed;
  return undecided
    ? 'In the simulation, '+plural(undecided,'inquiry','inquiries')+
      ' fell outside both bookings and capacity refusals.'
    : 'The simulation had no remaining inquiries after bookings and capacity refusals.';
}

function serviceIdeas(m,stock){
  return [
    {
      id:'service-search',title:'Make the service area easier to find',
      why:searchSignal(m,'jobs')+' Test whether a clearer coverage statement brings more requests you can serve.',
      unit:'requests',measure:'Count unique estimate requests from organic search for one service inside the selected area.',
      steps:[
        'Marketing lead · Choose one service page. Count eligible requests from the previous 30 days and clarify the area served.',
        'Test the inquiry form on a phone. Verify that the source and requested service reach the team. Exclude test entries.',
        'Review a sample of incoming requests for service and location fit. Keep advertising and page wording steady.',
        'On day 30, compare the two counts and search visits. Check whether added requests led to viable estimates.',
      ],
      caution:'Use only locations the team actually serves. Keep unmatched sources separate and count repeat contacts once.',
      tools:pilotTools('service-search'),
    },
    {
      id:'estimate-return',title:'Recover stalled estimate requests',
      why:responseSignal(m)+' Test whether a clearer next step helps willing customers book an estimate.',
      unit:'estimates',measure:'Count completed estimates from eligible inquiries reopened after seven days without a booking.',
      steps:[
        'Estimator · Count these estimates in the prior 30 days. Select one service and verify permission for each follow-up.',
        'For eligible requests, offer two available appointment windows in one approved reply. Respect opt-outs immediately.',
        'Check which appointments took place. Separate cancellations and repeat inquiries from completed estimates.',
        'On day 30, compare completed estimates and eligible inquiries in both periods. Retain the script only if it helps.',
      ],
      caution:'A simulated inquiry supplies no contact permission. Use your own approved records and channels. Exclude declined work.',
      tools:pilotTools('estimate-return'),
    },
    {
      id:'crew-routing',title:'Protect the arrival window',
      why:'The simulation filled '+plural(m.bookings,'slot')+' and turned away '+plural(m.missed,'request')+
        ' for lack of capacity. Test whether grouping nearby stops protects arrival times.',
      unit:'visits',measure:'Count scheduled visits in one service area where the crew arrived within the original promised window.',
      steps:[
        'Dispatcher · Pick a route and crew. Count on-time visits from the prior 30 days and mark the longest travel gaps.',
        'Group new stops by location within the same shift. Preserve existing promises and leave the usual emergency buffer.',
        'Compare actual travel time with the plan. Log late arrivals and displaced stops without changing the original windows.',
        'On day 30, compare on-time visits, total scheduled stops and overtime. Keep the grouping only if reliability holds.',
      ],
      caution:'Maintain breaks, qualifications and safe travel times. A simulated shortage alone cannot justify a staffing change.',
      tools:pilotTools('crew-routing'),
    },
    {
      id:'kit-check',title:'Pack the right kit on the first trip',
      why:'The simulation used '+plural(m.consumed,'kit')+' and ended with '+plural(stock,'kit')+
        ' on hand. Test whether a packing check prevents return trips for missing parts.',
      unit:'jobs',measure:'Count eligible one-visit jobs completed on the first trip with all required parts on hand.',
      steps:[
        'Crew lead · Choose a repeatable job type. Count first-trip completions in the prior 30 days and list commonly missed parts.',
        'Check the next day’s kits against a short packing list before dispatch. Flag shortages through the normal approval process.',
        'Compare returned stock with recorded usage. Separate missing parts from delays caused by a change in scope.',
        'On day 30, compare first-trip jobs, total eligible jobs and unused parts. Retain only checks that prevented real delays.',
      ],
      caution:'Check physical counts and approved parts before reordering. Exclude work designed to take multiple visits.',
      tools:pilotTools('kit-check'),
    },
  ];
}

function realtyIdeas(m,pending){
  return [
    {
      id:'seller-search',title:'Answer a seller’s first question',
      why:searchSignal(m,'new files')+' Test whether explaining the listing process brings more seller inquiries.',
      unit:'inquiries',measure:'Count unique seller inquiries attributed to organic search on one approved listing guide.',
      steps:[
        'Marketing lead · Pick a common seller question. Count the guide’s inquiries for the prior 30 days and draft a clear answer.',
        'Obtain broker review before publishing the answer. Test the consultation link on a phone and exclude test inquiries.',
        'Check source tracking and distinguish genuine seller questions from duplicate contacts. Hold other campaign changes steady.',
        'On day 30, compare seller inquiries and visits to the guide. Review how many inquiries led to consultations.',
      ],
      caution:'Follow brokerage and fair housing rules. Use approved public information and avoid claims about guaranteed sale prices.',
      tools:pilotTools('seller-search'),
    },
    {
      id:'seller-return',title:'Restart seller conversations',
      why:responseSignal(m)+' Test whether a written agenda helps interested sellers attend a consultation.',
      unit:'consultations',measure:'Count attended seller consultations from permitted follow-ups on inquiries idle for seven days.',
      steps:[
        'Listing agent · Count eligible consultations from the prior 30 days. Check contact permissions and existing representation.',
        'For eligible inquiries, use one broker-approved invitation outlining preparation, timing and questions for a first meeting.',
        'Compare appointments booked with meetings attended. Record one attendance per seller and honor any decline.',
        'On day 30, compare attended consultations and eligible inquiries across both periods before adopting the invitation.',
      ],
      caution:'Check representation agreements, consent and applicable contact rules. Keep names and property details in the authorized system.',
      tools:pilotTools('seller-return'),
    },
    {
      id:'file-review',title:'Keep transaction deadlines visible',
      why:'The simulation ended with '+plural(pending,'pending file')+' after accepting '+plural(m.bookings,'new file')+
        '. Test whether a named reviewer helps the team meet deadlines.',
      unit:'files',measure:'Count transaction files with a deadline in the period where all required milestones due were completed on time.',
      steps:[
        'Transaction coordinator · Count on-time files from the prior 30 days. Confirm actual deadlines in signed agreements.',
        'Assign a reviewer for each active file and check upcoming milestones at a consistent time every business day.',
        'Verify completion evidence for due items. Escalate missing documents to the broker early and preserve the original due dates.',
        'On day 30, compare on-time files with all files due in each period. Check any increase against changes in caseload.',
      ],
      caution:'Verify the actual closing status with the broker and follow signed agreements. Keep documents out of practice records.',
      tools:pilotTools('file-review'),
    },
    {
      id:'listing-prep',title:'Get listings ready on schedule',
      why:'The simulation recorded '+plural(m.bookings,'new file')+' and '+plural(m.sales,'closing')+
        ' this month. Those can involve different files. Test preparation time separately.',
      unit:'listings',measure:'Count authorized listings ready by their agreed launch date with photos, disclosures and approvals complete.',
      steps:[
        'Listing coordinator · Count ready listings due in the prior 30 days. Review the brokerage checklist and lock agreed dates.',
        'Confirm photography rights, required disclosures and approval owners early for each new listing. Flag missing items.',
        'Check readiness before each planned launch. Log the reason for delays and keep date changes visible in the comparison.',
        'On day 30, compare ready listings and total launches due. Review cancellations separately before keeping the checklist.',
      ],
      caution:'Readiness does not authorize publication. Observe seller instructions, local listing rules and licensed data restrictions.',
      tools:pilotTools('listing-prep'),
    },
  ];
}

export function pilotIdeas(state){
  const vertical=state?.setup?.vertical;
  const player=state?.players?.[0],m=player?.last;
  if(!count(state?.month)||state.month<1||!m||
    ![m.leads,m.search,m.bookings,m.missed].every(count)||
    m.search>m.bookings||m.bookings+m.missed>m.leads)return [];
  if(vertical==='services'&&count(m.consumed)&&count(player.stock))return serviceIdeas(m,player.stock);
  if(vertical==='realty'&&count(m.sales)&&Array.isArray(player.pending)&&player.pending.every(p=>count(p?.count))){
    const pending=player.pending.reduce((sum,p)=>sum+p.count,0);
    if(count(pending))return realtyIdeas(m,pending);
  }
  return [];
}
