// This local scratchpad has no form submission, analytics or persistent storage.
// USD inputs parse into integer cents. Percentage inputs parse into basis points.
export const exercises = {
  runway: {
    title:'Can recurring work cover the bills?',
    fields:[['Monthly receipts ($)','4200'],['Delivery and tax reserves ($)','1400'],['Monthly essentials ($)','3200'],['Cash today ($)','4400'],['Protected cash ($)','1200']],
    results:['Monthly balance','Time above the cash floor'],
    explanation:'Subtract delivery, tax reserves and bills. Divide spendable cash by any monthly shortfall. A covered budget can still have payment delays.',
  },
  roof: {
    title:'What price protects your margin?',
    fields:[['All job costs ($)','4500'],['Target margin (%)','25']],
    results:['Minimum price','Job profit at that price'],
    explanation:'Divide costs by one minus the target margin. Round up to a cent. Include permit, labor, disposal, overhead and change costs before testing a price.',
  },
  studio: {
    title:'Will a hire pay for the added capacity?',
    fields:[['Monthly employment cost ($)','5400'],['Contribution per visit ($)','320'],['Extra visits per month','20','count']],
    results:['Visits to cover the hire','Monthly gain or loss'],
    explanation:'Use loaded pay and benefits. Count only additional visits you can sell and deliver. Subtract variable costs from the price per visit before entering contribution.',
  },
  realty: {
    title:'How much activity does each office see?',
    fields:[['Homes','1000','count'],['Sales last year','55','count'],['Sales last quarter','15','count'],['Active offices last quarter','5','count']],
    results:['Annual turnover','Quarterly sales'],
    explanation:'Divide annual sales by the number of homes and quarterly sales by active offices. The average can hide a dominant office. Use aggregate counts that you have permission to use.',
  },
  shop: {
    title:'How many downloads will cover design costs?',
    fields:[['Sale price ($)','8'],['Combined percentage fees (%)','9.5'],['Flat fees per order ($)','0.45'],['Design and launch cost ($)','55']],
    results:['Proceeds per order','Orders to break even'],
    explanation:'Subtract a single blended percentage and flat fees from price. Round up the break-even quantity. A provider may round individual fees separately. Check taxes, refunds and support costs.',
  },
  agency: {
    title:'Does local search cover its cost?',
    fields:[
      ['Organic visits','700','count'],['Qualified leads','28','count'],['Paid jobs','7','count'],
      ['Contribution per job ($)','260'],['Search investment ($)','1200'],
    ],
    results:['Visits yielding a qualified lead','Qualified leads that paid','Jobs to break even','Contribution after search cost'],
    explanation:'Track the same group of visitors through follow-up. Count at most one qualified lead per visit and one first paid job per lead. Subtract delivery costs from each sale before entering contribution. Include site and content labor in search investment. A source tag alone cannot establish what would have happened without the campaign.',
  },
  dispatch: {
    title:'How many appointments can this crew cover?',
    fields:[
      ['Requested jobs','8','count'],['Qualified crew slots','9','count'],['Van slots before downtime','10','count'],
      ['Van slots lost to downtime','4','count'],['Unreserved kits on hand','8','count'],['Desired kits after all jobs','2','count'],
    ],
    results:['Maximum jobs with current resources','Jobs without coverage','Kits needed to supply the full request and end balance'],
    explanation:'Each job uses one qualified crew slot, one available van slot and one kit. The smallest count sets the ceiling. Check that slots actually overlap and approvals are current. Kits needed assume every request will eventually be filled. Check open orders, delivery dates and pack sizes before buying.',
  },
  districts: {
    title:'Is a trial in this district affordable?',
    fields:[
      ['Observed jobs','60','count'],['Jobs credited to one rival','12','count'],['Jobs with no company identified','9','count'],
      ['Expected new jobs','8','count'],['Available job slots','5','count'],['Contribution per job after travel ($)','160'],
      ['Trial cost ($)','500'],
    ],
    results:['Rival share of observed jobs','New work within capacity','Contribution after trial cost'],
    explanation:'The range gives the rival none or all of the unattributed jobs, rounded to one decimal. The sample may omit work in the wider district. Estimate new demand independently. Only count jobs you have room to deliver. Deduct supplies, labor and travel before entering contribution.',
  },
};
const usd = new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const money = cents => usd.format(cents/100);
const percent = (part,total) => (100*part/total).toFixed(1)+'%';
const count = (n, unit) => n+' '+unit+(n===1?'':'s');
function parse(v,whole) {
  if (typeof v!=='string'||!(whole?/^[0-9]{1,6}$/:/^[0-9]{1,7}(?:\.[0-9]{1,2})?$/).test(v.trim()))
    throw Error(whole?'Enter whole counts up to 999999.':'Enter amounts from 0 to 9999999.99 with at most two decimal places. Omit commas and currency symbols.');
  const [a,b='']=v.trim().split('.');
  return whole ? Number(a) : Number(a)*100+Number(b.padEnd(2,'0'));
}
export function calculate(id,values) {
  if(typeof id!=='string'||!Object.hasOwn(exercises,id)||!Array.isArray(values)||values.length!==exercises[id].fields.length)
    throw Error('Check the fields for this exercise.');
  const parsed=exercises[id].fields.map((field,i)=>parse(values[i],field[2]==='count'));
  const [a,b,c,d,e]=parsed;
  switch(id) {
    case 'agency': {
      const [visits,leads,paid,contribution,spend]=parsed;
      if(leads>visits||paid>leads) throw Error('Qualified leads cannot exceed visits. Paid jobs cannot exceed qualified leads.');
      const breakEven=contribution ? count(Math.ceil(spend/contribution),'job') : 'No positive contribution';
      return [
        visits ? percent(leads,visits) : 'No visits',
        leads ? percent(paid,leads) : 'No qualified leads',
        breakEven,money(paid*contribution-spend),
      ];
    }
    case 'dispatch': {
      const [requests,crew,vans,downtime,kits,buffer]=parsed;
      if(downtime>vans) throw Error('Lost van slots cannot exceed scheduled van slots.');
      const covered=Math.min(requests,crew,vans-downtime,kits);
      return [count(covered,'job'),count(requests-covered,'job'),count(Math.max(0,requests+buffer-kits),'kit')];
    }
    case 'districts': {
      const [observed,rival,unknown,demand,slots,contribution,spend]=parsed;
      if(rival+unknown>observed) throw Error('Rival and unidentified jobs together cannot exceed observed jobs.');
      let share='No observations';
      if(observed) {
        share=percent(rival,observed);
        if(unknown) share+=' to '+percent(rival+unknown,observed);
      }
      const covered=Math.min(demand,slots);
      return [share,count(covered,'job'),money(covered*contribution-spend)];
    }
    case 'runway': {
      const net=a-b-c;
      return [money(net),net<0?count(Math.floor(Math.max(0,d-e)/-net),'full month'):'Covered at this rate'];
    }
    case 'roof': {
      if(!a||b>=10000) throw Error('Use a positive job cost and a margin below 100%.');
      const price=Math.ceil(a*10000/(10000-b));
      return [money(price),money(price-a)];
    }
    case 'studio':
      if(!b) throw Error('Contribution per visit must be positive.');
      return [count(Math.ceil(a/b),'visit'),money(c*b-a)];
    case 'realty':
      if(!a||!d) throw Error('Enter at least one home and one active office.');
      return [(100*b/a).toFixed(1)+'%',(c/d).toFixed(1)+' per office'];
    case 'shop': {
      if(!a||b>10000) throw Error('Enter a positive price and a fee of 0–100%.');
      const unit=a-Math.round(a*b/10000)-c;
      return [money(unit),unit<=0?'No positive proceeds':count(Math.ceil(d/unit),'order')];
    }
  }
}

function setup(root) {
  const id=root.dataset.practice;
  const ex=exercises[id];
  function append(parent,tag,content='') {
    const el=document.createElement(tag);
    el.textContent=content;
    parent.append(el);
    return el;
  }
  const panel=append(root,'details');
  append(panel,'summary','Calculator · '+ex.title);
  append(panel,'p','Change the example to test another assumption. This calculator runs on your device. RankHub does not save these entries.');
  const fields=append(panel,'div');
  fields.className='pl-actions';
  const inputs=ex.fields.map(([label,value,kind])=>{
    const input=append(append(fields,'label',label),'input');
    input.inputMode=kind==='count'?'numeric':'decimal';
    input.autocomplete='off';
    input.value=value;
    return input;
  });
  const result=append(panel,'div');
  result.className='pl-example';
  result.setAttribute('role','status');
  const refresh=()=>{
    result.replaceChildren();
    try {
      calculate(id,inputs.map(input=>input.value)).forEach((value,i)=>{
        const line=append(result,'p',ex.results[i]+' · ');
        append(line,'strong',value);
      });
    } catch(e) {result.textContent=e.message;}
  };
  fields.addEventListener('input',refresh);
  refresh();
  append(panel,'p',ex.explanation);
  const reset=append(panel,'button','Restore example');
  reset.type='button';
  reset.className='pl-btn alt';
  reset.addEventListener('click',()=>{
    inputs.forEach((input,i)=>{input.value=ex.fields[i][1];});
    refresh();
  });
}
if(typeof document!=='undefined') document.querySelectorAll('.pl [data-practice]').forEach(setup);
