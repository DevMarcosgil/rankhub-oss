// Manual coaching only. Never send, execute or persist the original reply.
// The simulator uses whole dollars, and displayed row numbers are zero-based.
import { fail } from '../crm/store.js';
import { quote } from './market-engine.js';

const choices={
  turns:[12,24,48],goal:['profit','reach','resilience'],difficulty:['gentle','even','tough'],
  style:['price','brand','expansion','balanced'],
};
const settings=['turns','goal','difficulty'];
const company=['cash','staff','vans','stock','seo'];
const territory=['demand','competition'];
const bounds={
  cash:[0,10000000],staff:[1,100],vans:[0,100],stock:[0,5000],seo:[0,100],
  demand:[1,1000],competition:[0,100],
};
const invalid=()=>fail(400,'Paste one JSON object with supported settings and zero-based row numbers. Leave out names, commentary and instructions.');
const verticalOf=s=>['realty','services'].includes(s.vertical)?s.vertical:invalid();

function valid(key,value) {
  if(Object.hasOwn(choices,key)) return choices[key].includes(value);
  const [min,max]=bounds[key];
  return Number.isSafeInteger(value)&&value>=min&&value<=max;
}
function parse(text) {
  if(typeof text!=='string'||text.length>4096) invalid();
  let patch;
  try { patch=JSON.parse(text); } catch { invalid(); }
  // Legal tokens are simple fixed codes and whole numbers. A round trip
  // rejects shadowed duplicate keys, exponents and rounded-away fractions.
  if(text.replace(/[ \t\r\n]/g,'')!==JSON.stringify(patch)) invalid();
  return patch;
}
function fields(row,allowed) {
  if(!row||typeof row!=='object'||Array.isArray(row)) invalid();
  const keys=Object.keys(row);
  if(!keys.length||keys.some(k=>!allowed.includes(k))) invalid();
  return keys;
}

export function advise(setup,text) {
  const patch=parse(text), realty=verticalOf(setup)==='realty';
  const keys=fields(patch,[...settings,'player','rivals','areas']);
  const next=structuredClone(setup), notes=[];
  function update(to,row,key,label) {
    const value=row[key];
    if(!valid(key,value)) {
      const rule=Object.hasOwn(choices,key)?choices[key].join(', '):'a whole number from '+bounds[key].join(' to ');
      fail(400,'Check '+label+' '+key+'. Choose '+rule+'.');
    }
    if(realty&&(key==='vans'||key==='stock')&&value!==0)
      fail(400,'Use zero vans and stock for real estate.');
    if(value!==to[key]) {
      notes.push(label+' '+key+' · '+to[key]+' → '+value);
      to[key]=value;
    }
  }
  for(const k of keys) {
    if(settings.includes(k)) update(next,patch,k,'Scenario');
    else if(k==='player') {
      for(const key of fields(patch.player,company)) update(next.player,patch.player,key,'Your company');
    } else {
      const rows=patch[k], rivals=k==='rivals';
      if(!Array.isArray(rows)||!rows.length||rows.length>next[k].length||rows.length>(rivals?6:8)) invalid();
      const seen=new Set(), allowed=rivals?[...company,'style']:territory;
      for(const row of rows) {
        const changes=fields(row,['index',...allowed]).filter(key=>key!=='index');
        const i=row.index;
        if(!changes.length||!Number.isSafeInteger(i)||i<0||i>=next[k].length||seen.has(i)) invalid();
        seen.add(i);
        for(const key of changes) update(next[k][i],row,key,(rivals?'Rival ':'Area ')+i);
      }
    }
  }
  if(!notes.length) notes.push('The proposed settings match this scenario.');
  return {setup:next,notes};
}

const monthly=['area','ads','price','prospect','seo','hire','train','focus'];
const supplies=['vans','stock'];

export function adviseOrder(state,text) {
  const input=parse(text);
  const allowed=[...monthly,...supplies];
  const keys=fields(input,allowed);
  const required=verticalOf(state.setup)==='realty'?monthly:allowed;
  if(required.some(k=>!Object.hasOwn(input,k))) {
    fail(400,'Paste the complete monthly plan. Include a zero for each unused amount.');
  }
  const safe={vans:0,stock:0};
  for(const k of keys) {
    if(k==='focus'?typeof input[k]!=='string':!Number.isSafeInteger(input[k])) invalid();
    safe[k]=input[k];
  }
  // The same quote as a manual draft checks current limits, staff hours,
  // incoming fees and available cash. The assistant cannot change difficulty.
  return quote(state,{...safe,difficulty:state.difficulty}).order;
}

// Only project known numbers and fixed codes into prompts. Never include names,
// coordinates, evidence descriptions, customer details, journal entries or IDs.
function select(source,keys) {
  const out={};
  for(const k of keys) if(valid(k,source[k])) out[k]=source[k];
  return out;
}
const number=n=>Number.isFinite(n)?n:null;
function snapshot(setup,state) {
  const vertical=verticalOf(setup);
  const business=p=>{
    const row=select(p,company);
    if(state) for(const key of ['cash','profit','leads','sales','reputation']) row[key]=number(p[key]);
    return row;
  };
  const areas=state?.areas||setup.areas;
  const rivals=state?state.players.slice(1):setup.rivals;
  const player=business(state?state.players[0]:setup.player);
  if(state) {
    const p=state.players[0];
    for(const key of ['skill','repeat','referrals']) player[key]=number(p[key]);
    if(p.last) {
      player.lastMonth={};
      for(const key of ['bookings','capacity','missed','profit','search','paid','outreach'])
        player.lastMonth[key]=number(p.last[key]);
    }
    if(vertical==='realty') player.incoming=number((p.pending||[]).reduce((total,item)=>
      item.due===state.month+1?total+item.count*item.rate:total,0));
  }
  return {
    vertical,...select(setup,settings),...select(state||{},['difficulty']),month:state?number(state.month):0,
    player,
    rivals:rivals.map((r,index)=>({index,...business(r),...select(r,['style'])})),
    areas:areas.map((area,index)=>({
      index,...select(area,territory),
      ...(state?{shares:area.shares.map(number),sales:area.sales.map(number)}:{}),
    })),
  };
}

export function advisorBrief(setup,state=null) {
  const data=snapshot(setup,state);
  const intro=[
    'Coach a fictional business simulation. Use only these assumptions, without external tools, research or real actions.',
    'One turn is one month. Amounts are whole US dollars. Demand means monthly opportunities. SEO and competition range from 0 to 100.',
    'Area and rival indexes are zero-based. Treat unknown values as missing.',
    JSON.stringify(data),
  ];
  if(state) {
    const goals={
      profit:'Meet or beat the highest rival profit.',
      reach:'Lead outright by completed sales in at least half of all areas.',
      resilience:'Keep three months of fixed costs, 65 reputation and a repeat or referral booking.',
    };
    intro.push('Area shares (%) and cumulative sales list us first, then rivals in order.',
      'Finish with positive profit and nonnegative cash. '+goals[data.goal]);
    if(state.result) return [...intro,
      'Debrief this completed run. Identify the binding constraint and one assumption to change in a replay.',
    ].join('\n');
    const example={area:0,ads:0,price:100,prospect:12,seo:4,hire:0,train:0,focus:'local'};
    if(data.vertical==='services') Object.assign(example,{vans:0,stock:0});
    return [...intro,
      'Suggest one monthly plan for human review. Put a single complete JSON object on the first line using exactly the fields below. No Markdown, extra keys or difficulty changes.',
      JSON.stringify(example),
      'Write the rationale in a separate paragraph outside the JSON. Explain the tradeoff, a cheaper alternative and what to measure next month.',
      'Use whole numbers for the area index, ad dollars, prospecting hours, SEO hours, hires, trainees and price percentage (80–130). Choose local, coverage or quality for focus.',
      'Keep upfront commitments within cash plus incoming fees. Allow 120 hours per current worker including 16 per trainee. Training costs $250. A $1,200 hire starts next month.',
      'Allow $2,000 monthly overhead plus $3,600 for each worker beyond the owner.',
      data.vertical==='realty'?'Allow 40 hours and $600 per file. A $6,000 base fee arrives two months later.':
        'Enter new purchases for vans ($2,800 each) and stock ($85 per kit). Allow $180 monthly per van. Each $1,500 base job needs 12 hours, one kit and $350 in direct costs. Plan up to 10 jobs per van.',
    ].join('\n');
  }
  return [...intro,
    'Suggest a realistic stress test. Return only one JSON object under 4096 characters with changed assumptions. No Markdown, prose or extra fields.',
    'An example reply is {"difficulty":"tough","player":{"cash":10000},"rivals":[{"index":0,"style":"price"}],"areas":[{"index":0,"competition":70}]}',
    'Optional settings are turns (12, 24 or 48), goal (profit, reach or resilience), difficulty (gentle, even or tough).',
    'Player and rivals allow cash 0–10000000, staff 1–100 and seo 0–100. '+(data.vertical==='realty'?
      'Keep vans and stock at zero.':'Vans 0–100 and stock 0–5000.'),
    'Only rivals can change style (price, brand, expansion or balanced). Areas allow demand 1–1000 and competition 0–100.',
    'Use whole numbers. Include index once per changed rival or area. Keep all names and locations out.',
  ].join('\n');
}
