// A synthetic, two-month experiment for a new window cleaning business.
// All figures are game assumptions, never live SEO estimates. Each period
// samples its market once, so a replay changes the decision, not the weather.
const rounds = 8;
const currency = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' });
const money = cents => currency.format(cents/100).replace(/\.00$/, '');
const percent = (a,b) => b ? (a*100/b).toFixed(1)+'%' : '—';
const row = (label,value,hint) => ({label,value:String(value),...(hint?{hint}:{})});
const move = (id,label,detail,cost=0) => ({id,label,detail,costCents:cost*100});
const stop = (id,label,detail,disabled) => ({id,label,detail,disabled,costCents:0});

const gaps = {
  prices: 'a complete price example',
  calendar: 'a realistic scheduling window',
  process: 'what the visit includes',
};
const offers = {
  homes: {name:'Elm Window Care',service:'home window cleaning',price:235,direct:92,slots:5,demand:100,close:55},
  detail: {name:'Frame & Pane',service:'window and track detailing',price:385,direct:158,slots:3,demand:76,close:48},
  shops: {name:'Main Street Glass Care',service:'storefront glass cleaning',price:160,direct:67,slots:7,demand:115,close:65},
};
const queries = {
  hire: {term:'near me',volume:100,contacts:1100,unqualified:12},
  cost: {term:'cost',volume:165,contacts:620,unqualified:22},
  tips: {term:'DIY tips',volume:310,contacts:120,unqualified:56},
};
const idAt = (s,index) => s.moves[index]?.id;
const areaOf = s => s.markets.find(m=>m.id===idAt(s,2));
const offerOf = s => offers[idAt(s,0)];
const direct = s => offerOf(s).direct*100+s.supplyCents+(areaOf(s)?.travelCents||0);
const price = s => offerOf(s).price*100+s.priceShiftCents;
const phrase = s => offerOf(s).service+' '+queries[idAt(s,1)].term;
const matched = s => areaOf(s).gap===idAt(s,3);
const balance = s => s.budgetCents-s.spentCents;
const total = (s,key) => s.periods.reduce((n,p)=>n+p[key],0);
const net = s => total(s,'contributionCents')-s.spentCents;

function start(seed) {
  if (!Number.isInteger(seed)||seed<0||seed>0xffffffff) throw new RangeError('Choose an unsigned 32-bit seed.');
  let counter=seed;
  function draw(low,high) {
    counter=(counter+0x9e3779b9)>>>0;
    let x=counter;
    x=Math.imul(x^(x>>>16),0x85ebca6b);
    x=Math.imul(x^(x>>>13),0xc2b2ae35);
    return low+((x^(x>>>16))>>>0)%(high-low+1);
  }
  const profiles=[
    [draw(890,1040),draw(2,3),0],
    [draw(1750,2230),draw(10,14),draw(17,23)],
    [draw(640,800),draw(4,5),draw(3,9)],
  ];
  const missing=Object.keys(gaps);
  const markets=[['willow','Willow Park'],['river','River Square'],['mills','Old Mills']].map(([id,name])=>{
    const [[searches,rivals,travel]]=profiles.splice(draw(0,profiles.length-1),1);
    return {id,name,searches,rivals,travelCents:travel*100,gap:missing.splice(draw(0,missing.length-1),1)[0]};
  });
  return {
    seed, markets, supplyCents:draw(0,8)*100, priceShiftCents:draw(-5,15)*100,
    traffic:[draw(93,108),draw(80,125)], response:[draw(-3,3),draw(-6,6)],
    budgetCents:68500, targetCents:30000, spentCents:0, moves:[], periods:[],
  };
}

// Traffic, intake and service delivery are separate constraints. Count each
// prospective buyer once, then credit only fulfilled and settled jobs.
function simulate(s,month,experiment) {
  const service=offerOf(s), market=areaOf(s), query=queries[idAt(s,1)];
  const page=idAt(s,3), fixes=idAt(s,4), proof=idAt(s,5), intake=idAt(s,6);
  const base=Math.round(market.searches*query.volume*service.demand/10000);
  const searches=Math.round(base*s.traffic[month]/100);
  const profile=proof==='profile'||proof==='both';
  const evidence=proof==='project'||proof==='both';
  const visibility=4/(4+market.rivals)+(profile?0.09:0)+(experiment==='reach'?0.12:0);
  const impressions=Math.round(searches*visibility);
  const visitRate=17+(matched(s)?5:0)+(fixes==='speed'?3:0)+(profile?2:0);
  const visits=Math.round(impressions*visitRate/100);
  const contactRate=query.contacts+(page==='calendar'?90:0)+(fixes==='usability'?130:0)+(evidence?110:0);
  const inquiries=Math.round(visits*contactRate/10000);
  const calls=Math.round(inquiries*(intake==='phone'?0.8:0.55));
  const forms=inquiries-calls;
  const duplicates=Math.round(Math.min(calls,forms)*0.2);
  const outside=Math.round((inquiries-duplicates)*query.unqualified/100);
  const qualified=inquiries-duplicates-outside;
  const handled={phone:64,slots:85,desk:95}[intake];
  const quotes=Math.round(qualified*Math.min(100,handled+(experiment==='response'?22:0))/100);
  const closeRate=service.close+s.response[month]+(evidence?6:0)+(page==='process'?5:0)
    +(page==='prices'&&idAt(s,1)==='cost'?10:0)-(market.rivals>=10?9:0);
  const accepted=Math.round(quotes*closeRate/100);
  const capacity=service.slots+(experiment==='capacity'?2:0);
  const paid=Math.min(capacity,accepted);
  const revenueCents=paid*price(s);
  const directCents=paid*direct(s)+Math.max(0,paid-service.slots)*3500;
  return {
    searches, impressions, visits, inquiries, calls, forms, duplicates, outside, qualified,
    quotes, accepted, capacity, paid, waitlisted:accepted-paid,
    priceCents:price(s), revenueCents, directCents, contributionCents:revenueCents-directCents,
  };
}

function brand(s) {
  return {
    heading:'Choose your first service',
    prompt:'You can deliver window cleaning, but have no brand, website or leads. Choose a real-world trading identity for this fictional launch. Each package includes a domain, hosting and basic brand materials for two months.',
    lesson:'Pick a service you can actually deliver. Compare contribution per visit and available appointments. Check trade name rights, insurance and required licensing before a real launch.',
    choices:Object.entries(offers).map(([id,o])=>{
      const ticket=o.price*100+s.priceShiftCents, cost=o.direct*100+s.supplyCents;
      return move(id,o.name,o.service+' · '+money(ticket)+' per job less '+money(cost)+' direct cost before travel. '+o.slots+' openings per month.',70);
    }),
  };
}

function search(s) {
  const term=offerOf(s).service;
  return {
    heading:'What will a buyer type?',
    prompt:'Your research sample groups searches by intent. Pick the question your first local page should answer. The relative volumes and contact rates are assumptions for this exercise.',
    lesson:'Compare qualified inquiries per visit. A broad educational phrase may attract more readers who have no plans to hire.',
    choices:[
      move('hire','“'+term+' near me”','100 relative searches. Around 11 inquiries per 100 visits, 12% outside scope.'),
      move('cost','“'+term+' cost”','165 relative searches. Around 6.2 inquiries per 100 visits, 22% outside scope. Specific prices help these buyers decide.'),
      move('tips','“'+term+' DIY tips”','310 relative searches. Around 1.2 inquiries per 100 visits, 56% outside scope. Test an educational article.'),
    ],
  };
}

function research(s) {
  const factor=queries[idAt(s,1)].volume*offerOf(s).demand/10000;
  return {
    heading:'Find a gap in local results',
    prompt:'Compare a fictional month of search samples for “'+phrase(s)+'”. You serve all three areas. Review each district’s active competitors, monthly demand and the question missing from their leading pages.',
    lesson:'Divide monthly demand by the number of competitors plus yourself for a rough comparison. Check actual appearance and click data later. An unanswered question is a content opportunity.',
    choices:s.markets.map(m=>move(m.id,m.name,Math.round(m.searches*factor)+' searches · '+m.rivals+' competitors · '+money(m.travelCents)+' extra per job. Leading pages leave out '+gaps[m.gap]+'.')),
  };
}

function website(s) {
  const market=areaOf(s);
  return {
    heading:'Build the page a customer needs',
    prompt:'A single page for '+offerOf(s).name+' will cover '+offerOf(s).service+' in '+market.name+'. Every version includes brand, area, service scope, contact and a clear page title. Competing results leave out '+gaps[market.gap]+'. What gets the most space?',
    lesson:'Use an AI connection only for authorized drafts with non-sensitive inputs. Check the final wording, fees, location and ownership of examples. A useful answer can improve clicks without a promised ranking.',
    choices:[
      move('prices','Show a worked estimate','Draft with your AI, then check the numbers and exclusions. Show a typical '+money(price(s))+' job and its scope. Helps cost searches convert.',90),
      move('calendar','Show booking windows','Publish current availability, response times and rescheduling terms. More visitors start a request.',150),
      move('process','Walk through a visit','Write a step-by-step customer guide with your own illustrations. Clear expectations improve acceptance of quotes.',180),
      stop('copies','Duplicate pages for nearby cities','Swap the town name on identical pages.','Each page needs a distinct purpose and real local value.'),
    ],
  };
}

function validate() {
  return {
    heading:'Inspect the site before release',
    prompt:'The draft still has a noindex tag, a contact field lacks a label and the mobile gallery loads slowly. Every approved path removes the block on the public page, verifies the canonical URL, labels fields and tests keyboard use and confirmation.',
    lesson:'Validate the live response, indexing directives, internal links and sitemap. Test the contact route with a keyboard and a phone. Indexing eligibility never guarantees visibility.',
    choices:[
      move('check','Run the launch checks','Fix the blockers. Check contrast, useful image alternatives, mobile layout and successful submissions.',40),
      move('speed','Add a performance pass','Complete all checks, resize images and retest slower connections. More clicks become usable visits.',150),
      move('usability','Run observed booking trials','Complete all checks, test with assistive technology and simplify confusing errors. More visitors finish the request.',185),
      stop('skip','Publish the preview unchanged','Leave the preview directives and form in place.','The page is excluded from search and the form has an accessibility defect.'),
    ],
  };
}

function trust(s) {
  return {
    heading:'Make the business easy to verify',
    prompt:offerOf(s).name+' travels to customers and has no public storefront. The business is eligible for a service-area Google Business Profile in this case. You also have a demonstration project with permission to share photographs.',
    lesson:'Use one accurate eligible profile for this business. Hide a non-customer-facing address. Ask real customers neutrally for honest feedback without rewards or filtering. Review count alone cannot show profitability.',
    choices:[
      move('profile','Verify one service-area profile','Use the real business name, category, hours and phone. Hide the address and tag the website link for attribution. More local discovery.',45),
      move('project','Document the demonstration','Defer the profile. Publish original, approved photos, the scope and limitations. Identify the work as a demonstration. More visitors request and accept quotes.',85),
      move('both','Do both before launch','Complete the verified listing and approved case study with outside help. Gain both effects while preserving your time.',190),
      stop('fabricate','Buy a bundle of glowing reviews','The vendor promises instant social proof.','Invented or incentivized ratings are excluded. Request honest feedback from actual customers.'),
    ],
  };
}

function intake() {
  return {
    heading:'Turn inquiries into paid work',
    prompt:'Your campaign opens for one month. Use a source question, tagged website links and a single lead ID through quote and paid invoice. Exclude duplicates and out-of-scope inquiries. Choose how to handle the first two months.',
    lesson:'A phone tap does not count as an answered call. Match inquiries to paid invoices using an agreed attribution window, follow privacy rules and avoid counting the same lead twice.',
    choices:[
      move('phone','Handle calls between jobs','Offer a phone line and an accessible form. You can quote about 64% of qualified inquiries.'),
      move('slots','Reserve callback windows','Set a clear response promise and a short intake form. You can quote about 85% of qualified inquiries.',65),
      move('desk','Arrange intake coverage','Use an authorized answering service for incoming requests. Quote about 95% of qualified inquiries.',110),
    ],
  };
}

function experiment(s) {
  const p=s.periods[0];
  return {
    heading:'Test one change next month',
    prompt:'Month one brought '+p.qualified+' qualified leads, '+p.quotes+' quotes and '+p.paid+' paid jobs. '+p.waitlisted+' accepted requests exceeded capacity. Next month’s search activity may change. Compare one intervention to a modeled second month with no change.',
    lesson:'Diagnose the constraint before buying traffic. A hypothetical comparison can isolate one decision in this exercise. A real before-and-after result can reflect seasonality or other causes.',
    choices:[
      move('repeat','Repeat the launch','Hold the current plan steady and measure another month. No extra expense.'),
      move('reach','Improve discovery','Publish an original neighborhood guide with useful internal links. In this exercise exposure rises by 12 percentage points.',125),
      move('response','Improve quote follow-up','Add a backup for requested callbacks. Quote coverage rises by 22 percentage points, capped at 100%.',80),
      move('capacity','Cover two more jobs','Reserve qualified help for two extra openings. Each extra job delivered costs another $35 in addition to normal job costs.',95),
    ],
  };
}

const screens=[brand,search,research,website,validate,trust,intake,experiment];
function screen(s) {
  const current=screens[s.moves.length](s);
  const choices=current.choices.map(c=>c.costCents>balance(s)
    ? {...c,disabled:'The remaining campaign budget is '+money(balance(s))+'.'} : c);
  return {...current, choices};
}

function detail(s) {
  const rows=[];
  if (offerOf(s)) {
    rows.push(row('Base capacity',offerOf(s).name+' · '+offerOf(s).slots+' jobs per month'));
    rows.push(row('Per paid job',money(price(s))+' less '+money(direct(s))+' direct costs = '+money(price(s)-direct(s))));
  }
  if (idAt(s,1)) rows.push(row('Search focus',phrase(s)));
  if (areaOf(s)) rows.push(row('Service area',areaOf(s).name));
  if (s.moves.length===3) {
    rows.push(row('AI drafting exercise','Draft an original page about '+offerOf(s).service+' in '+areaOf(s).name+'. Include '+gaps[areaOf(s).gap]+'. Flag missing facts for the owner. Never invent results, awards or testimonials.'));
  }
  if (s.moves.length>=4 && s.moves.length<7) {
    const copy={
      prices:'A typical appointment costs '+money(price(s))+'. Confirm pane count and access for a written estimate.',
      calendar:'We open '+offerOf(s).slots+' appointments a month. Ask about the next available window and confirm a time before booking.',
      process:'We agree on the panes included, clean the glass and review the results together. Request an estimate.',
    };
    rows.push(row('Page preview',offerOf(s).name+' · '+offerOf(s).service+' in '+areaOf(s).name+'. '+copy[idAt(s,3)]));
  }
  for (const [i,p] of s.periods.entries()) {
    rows.push(row('Month '+(i+1)+' search',p.impressions+' appearances · '+p.visits+' visits'));
    rows.push(row('Inquiries',p.calls+' calls + '+p.forms+' forms − '+p.duplicates+' repeats − '+p.outside+' outside scope = '+p.qualified+' qualified'));
    rows.push(row('Work',p.quotes+' quotes · '+p.accepted+' accepted · '+p.paid+' paid · '+p.waitlisted+' unserved'));
    rows.push(row('Conversion',percent(p.qualified,p.visits)+' visits to qualified inquiries · '+percent(p.paid,p.quotes)+' quotes to paid jobs'));
    rows.push(row('Contribution',money(p.revenueCents)+' revenue − '+money(p.directCents)+' costs = '+money(p.contributionCents)));
  }
  return rows;
}

function view(s) {
  const done=s.moves.length===rounds;
  const card=done ? {heading:'Campaign review',prompt:finish(s).text,lesson:'Reconcile paid invoices and costs before scaling.',choices:[]} : screen(s);
  const goal='Keep at least '+money(s.targetCents)+' after direct costs and campaign spending over two months. Complete at least two paid jobs each month within a '+money(s.budgetCents)+' campaign budget.';
  const metrics=[
    row('Budget left',money(balance(s)),money(s.spentCents)+' committed'),
    row('Paid jobs',total(s,'paid'),total(s,'quotes')+' quotes issued'),
    row('Revenue',money(total(s,'revenueCents')),'Settled invoices only'),
    row('Net contribution',money(net(s)),'After direct costs and campaign spending'),
  ];
  return {
    round:Math.min(rounds,s.moves.length+1),progress:Math.round(100*s.moves.length/rounds),goal,
    metrics,detail:detail(s),heading:card.heading,prompt:card.prompt,lesson:card.lesson,
    choices:card.choices.map(c=>({
      id:c.id,label:c.label,detail:c.detail+(c.costCents?' Budget cost '+money(c.costCents)+'.':''),
      ...(c.disabled?{disabled:c.disabled}:{}),
    })),
  };
}

function effect(s) {
  const i=s.moves.length;
  if (i===1) return money(price(s)-direct(s))+' of contribution per paid job before extra travel and marketing. You have '+offerOf(s).slots+' monthly appointments.';
  if (i===2) return 'Your focus is “'+phrase(s)+'”. Compare local demand and competition for this phrase next.';
  if (i===3) return areaOf(s).name+' leaves '+money(price(s)-direct(s))+' per paid visit. You need '+Math.ceil((s.spentCents+s.targetCents)/(price(s)-direct(s)))+' paid jobs to cover spending so far and your target.';
  if (i===4) return matched(s)?'You answered the gap in the competing pages. Five more visitors per hundred appearances reach the site in this model.':'Your page is useful but the leading local question is still open. Check whether that affects inquiries.';
  if (i===5) return 'The public page is eligible for indexing and the accessible request flow works in the test. Confirm both again after future changes.';
  if (i===6) return idAt(s,5)==='project'?'Your project demonstrates the work. Local discovery relies on the website for both months.':'The verified profile points to the correct service area. Your private address stays hidden.';
  const p=s.periods.at(-1);
  return p.visits+' visits led to '+p.calls+' calls and '+p.forms+' forms. '+p.qualified+' qualified, '+p.quotes+' quoted and '+p.paid+' paid. '+money(p.revenueCents)+' in collections left '+money(p.contributionCents)+' after job costs.';
}

function act(state,id) {
  if(state.moves.length>=rounds) throw new RangeError('This campaign has finished.');
  const card=screen(state);
  const choice=card.choices.find(c=>c.id===id);
  if(!choice||choice.disabled) throw new RangeError(choice?.disabled||'Choose an available decision.');
  const s=structuredClone(state);
  s.moves.push({id,costCents:choice.costCents});
  s.spentCents+=choice.costCents;
  if(s.moves.length===7) s.periods.push(simulate(s,0,'repeat'));
  if(s.moves.length===8) {
    s.baseline=simulate(s,1,'repeat');
    const next=simulate(s,1,id);
    s.periods.push(next);
    s.liftCents=next.contributionCents-s.baseline.contributionCents-choice.costCents;
  }
  return {state:s,feedback:{title:choice.label,text:effect(s),lesson:card.lesson}};
}

// A debrief can compare every affordable intervention with the observed
// second month. Never include actions that the original budget ruled out.
function compare(s) {
  const current=s.moves.at(-1);
  const available=balance(s)+current.costCents;
  const actual=s.periods[1].contributionCents-current.costCents;
  let best=actual, alternative='';
  for(const option of experiment(s).choices) {
    if(option.costCents>available||option.id===current.id) continue;
    const other=simulate(s,1,option.id).contributionCents-option.costCents;
    if(other>best) {
      best=other;
      alternative=option.label;
    }
  }
  return {
    points:best>0?Math.floor(15*Math.max(0,actual)/best):0,
    note:alternative?'With the same simulated demand, “'+alternative+'” would have retained '+money(best-actual)+' more in month two.':
      'No affordable alternative would have retained more in month two under these simulated conditions.',
  };
}

function finish(s) {
  if(s.moves.length!==rounds) throw new RangeError('Complete both months before reviewing the campaign.');
  const value=net(s);
  const jobs=s.periods.map(p=>p.paid);
  const won=value>=s.targetCents&&jobs.every(n=>n>=2);
  const paid=total(s,'paid');
  const comparison=compare(s);
  const earnings=Math.floor(35*Math.max(0,Math.min(1,value/s.targetCents)));
  const reliable=Math.floor(30*jobs.reduce((n,j)=>n+Math.min(2,j),0)/4);
  const utilization=Math.floor(20*paid/total(s,'capacity'));
  const score=earnings+reliable+utilization+comparison.points;
  const repeats=idAt(s,7)==='repeat';
  const bottleneck=total(s,'waitlisted')>0?'Some accepted work went unserved. Price extra capacity before spending on more traffic.':
    total(s,'qualified')>total(s,'quotes')?'Some qualified leads went without quotes. Review response times before expanding.':
    'Review the match between the query, page and offer before buying more visibility.';
  return {
    won,score,title:won?'A campaign that covered its costs':'Rework the acquisition plan',
    text:money(total(s,'revenueCents'))+' paid revenue less '+money(total(s,'directCents'))+' direct costs and '+money(s.spentCents)+' campaign costs left '+money(value)+'. Campaign return '+percent(value,s.spentCents)+'.',
    lessons:[
      jobs[0]+' and '+jobs[1]+' paid jobs across the two months. '+(paid?'Campaign spending averaged '+money(Math.round(s.spentCents/paid))+' per paid job.':'There were no paid jobs to absorb marketing costs.'),
      repeats?'You held the plan steady. Compare both months before assuming one month predicts future demand.':
        'Under the same second-month conditions, no change would deliver '+s.baseline.paid+' jobs. Your test delivered '+jobs[1]+'. The difference after extra spending was '+money(s.liftCents)+'.',
      comparison.note,
      bottleneck,
      'Score · target contribution '+earnings+'/35 · monthly consistency '+reliable+'/30 · booked capacity '+utilization+'/20 · second-month decision '+comparison.points+'/15.',
      'Search exposure and conversion rates here are fictional. This contribution excludes fixed overhead, income taxes and your marketing time. Attribution alone cannot establish the lift caused by SEO.',
    ],
  };
}

export const agency = {
  id:'agency',title:'Local search studio',subtitle:'Build your first search campaign and follow each inquiry to a paid job.',
  skill:'Local SEO and campaign return',unit:'Stage',rounds,start,view,act,finish,
};
