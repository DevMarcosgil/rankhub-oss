import {marketOverhead,quote,step} from '../../src/learn/market-engine.js';
import {marketMilestones} from '../../src/learn/market-milestones.js';
import {planNextMonth} from '../../src/learn/market-strategy.js';
import {scenario,replay,saveRun,loadRun,ledgerCsv} from './journal.js';
import {drawMap} from './map.js';
import {decisionLab,money,item} from './lab.js';

const $=id=>document.getElementById(id);
const text=(id,content)=>{$(id).textContent=content;};
const input=(form,key)=>form.elements.namedItem(key);
const form=$('orders'),setup=$('setup'),settings=$('settings'),root=document.documentElement;
function read(form){
  return Object.fromEntries([...new FormData(form)].map(([name,value])=>
    [name,['difficulty','focus','vertical','goal'].includes(name)?value:value===''?NaN:Number(value)]));
}
function fill(form,values){
  for(const [key,value] of Object.entries(values)){
    const field=input(form,key);
    if(field)field.value=String(value);
  }
}
function note(content){
  text('notice',content);
  $('notice').hidden=!content;
}
function show(title){
  const body=$('body'),panel=$('panel');
  text('heading',title);
  body.replaceChildren();
  panel.showModal();
  panel.scrollTop=0;
  return {body,panel};
}
for(const close of document.querySelectorAll('[data-close]'))close.onclick=()=>close.closest('dialog').close();

const goals={
  profit:'Earn at least as much total profit as the strongest rival.',
  reach:'Lead at least three districts by completed sales.',
  resilience:'Keep three months of overhead, a reputation of 65 and at least one repeat or referral booking.',
};
let {state,orders}=replay(scenario(),[]);
let firstDraft,track;
const realty=()=>state.setup.vertical==='realty';
const leads=(a,i)=>a.sales[i]>Math.max(...a.sales.filter((_,j)=>i!==j));
function review(){
  const {body}=show(state.last.headline);
  const earned=track.items.filter(m=>m.month===state.month);
  if(earned.length)item('p','Unlocked · '+earned.map(m=>m.title).join(' + '),body,'award');
  for(const line of state.last.lines)item('p',line,body);
  const p=state.players[0];
  const hint=p.cash<0?'Cut discretionary spending and examine the payroll gap.':
    p.last.missed?'You turned away '+p.last.missed+' requests. Compare a hire with reducing marketing hours.':
    p.last.bookings<p.last.capacity?'Test a channel shift or price change to fill unused capacity.':
    'You filled every slot. Compare your district lead with the cost of expanding.';
  item('h3','Decision for next month',body);
  item('p',hint,body);
  item('button','Return to board',body,'primary').onclick=()=>$('panel').close();
}
function selectArea(index,restoreFocus=false){
  $('area').value=String(index);
  const district=state.areas[index],a=district.sales;
  const gap=Math.max(0,1+Math.max(...a.slice(1))-a[0]);
  const share=district.shares[0];
  text('district',district.name);
  text('demand',district.demand+' base opportunities · Competition '+district.competition+'/100');
  text('status',state.month?
    'Your sales '+a[0]+' ('+share+'%). Apex '+a[1]+', Juniper '+a[2]+'. '+
    (gap?gap+' more completed sales to move ahead.':'You lead this district.'):
    'Select a district to focus your effort. Local visibility starts at '+district.presence[0]+' of 40 here.');
  drawMap($('map'),state,index,i=>{
    selectArea(i,true);
    if(!state.result){
      if(input(form,'focus').value==='coverage')input(form,'focus').value='local';
      estimate();
    }
  });
  if(restoreFocus)$('map').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
}
function estimate(){
  const box=$('quote');
  box.replaceChildren();
  let invalid=false;
  try{
    const q=quote(state,read(form));
    const after=state.players[0].cash+q.incoming-q.fixed-q.upfront;
    item('strong',q.capacity+(realty()?' file slots':' job slots')+' · '+q.hours+' hours free',box);
    item('div',money(q.upfront)+' upfront + '+money(q.fixed)+' overhead',box);
    item('small',money(after)+' before delivery costs'+(realty()?' including '+money(q.incoming)+' clearing.':' and sales receipts.'),box,after<0?'negative':'');
    if(q.order.focus==='coverage')item('small','All districts share the effort equally. Select a map region to return to local focus.',box);
    if(realty()&&state.setup.turns-state.month<=2)item('small','New signings will close after the campaign ends.',box,'negative');
  }catch(error){
    invalid=true;
    box.textContent=error.message;
  }
  box.classList.toggle('error',invalid);
  $('play').disabled=invalid;
  for(const b of document.querySelectorAll('[data-test]'))b.disabled=invalid;
}
function loadDraft(draft){
  fill(form,draft);
  selectArea(draft.area);
  estimate();
}
function tradeFields(container,isRealty){
  for(const field of container.querySelectorAll('.trade'))field.hidden=isRealty;
}
function render(){
  const {month,players,areas,setup:s,result}=state;
  const p=players[0];
  Object.assign(root.dataset,{month,vertical:s.vertical});
  text('industry',realty()?'Real estate':'Home services');
  text('period',result?'Complete':'Month '+(month+1)+' of '+s.turns);
  text('target',state.goals.find(g=>g.id===s.goal).label);
  text('objective',goals[s.goal]);
  text('cash',money(p.cash));
  text('profit',money(p.profit));
  for(const key of ['cash','profit'])$(key).classList.toggle('negative',p[key]<0);
  text('commitments',money(marketOverhead(p.staff,p.vans))+' monthly overhead');
  text('income',money(p.revenue)+' revenue');
  text('unit',realty()?'Closed sales':'Jobs completed');
  text('completed',p.sales);
  text('pipeline',realty()?money(p.pendingCash)+' pending':p.leads+' inquiries');
  text('reach',areas.filter(a=>leads(a,0)).length+' / 6');
  text('position','Reputation '+p.reputation+' / 100');
  track=marketMilestones(state,orders.map(order=>({order})));
  text('unlocks',track.earned+' of '+track.total+' milestones');
  text('next',track.next?'Next up · '+track.next.title:'All milestones unlocked');
  $('timeline').disabled=$('review').disabled=$('undo').disabled=$('ledger').disabled=!month;
  $('planning').hidden=!!result;
  $('final').hidden=!result;
  $('area').replaceChildren(...areas.map((a,i)=>new Option(a.name,String(i))));
  if(result){
    selectArea(orders.at(-1).area);
    text('result',result.headline);
    $('summary').replaceChildren();
    for(const line of result.lines)item('p',line,$('summary'));
    return;
  }
  text('month',month+1);
  text('team',p.staff+' on team'+(realty()?'':' · '+p.stock+' kits'));
  text('operation','Search '+p.seo+'/100 · Skill '+p.skill+'/100. '+(realty()?
    'A file takes 40 hours and $600 now. The base $6,000 fee arrives in two months.':
    p.vans+' vans. Each job takes 12 hours, a kit and $350. Base price is $1,500. Up to two jobs can be subcontracted for $1,100 each.')+
    ' Hires start next month at $3,600 per month. Training takes 16 hours per person.');
  tradeFields(form,realty());
  const opening={ads:Math.min(300,p.cash),seo:8,prospect:12,hire:0,stock:0,vans:0,train:0,price:100,area:0,difficulty:s.difficulty,focus:'local'};
  firstDraft=month?planNextMonth(state,orders.at(-1)).order:opening;
  loadDraft(firstDraft);
}
function switchRun(next,message){
  state=next.state;
  orders=next.orders;
  note(message);
  render();
  scrollTo(0,0);
}
$('area').onchange=()=>{
  if(input(form,'focus').value==='coverage')input(form,'focus').value='local';
  selectArea(Number($('area').value));
  estimate();
};
form.oninput=estimate;
form.onchange=estimate;
$('reset').onclick=()=>loadDraft(firstDraft);
form.onsubmit=event=>{
  event.preventDefault();
  if(state.result)return;
  try{
    const order=quote(state,read(form)).order;
    const next=step(state,order);
    switchRun({state:next,orders:[...orders,order]},'');
    if(next.result)$('final').scrollIntoView({block:'center'});
    else review();
  }catch(error){text('quote',error.message);}
};
$('review').onclick=review;
$('undo').onclick=()=>{
  const previous=orders.at(-1);
  switchRun(replay(state.setup,orders.slice(0,-1)),'Month undone. Your original plan is ready to edit.');
  loadDraft(previous);
};
$('replay').onclick=()=>{
  if(confirm('Replay the same market? Save the completed game first if you want to keep it.'))
    switchRun(replay(state.setup,[]),'Same conditions. Try a different plan.');
};
$('new').onclick=()=>{
  fill(setup,{...state.setup,...state.setup.player});
  if(realty())fill(setup,{stock:12,vans:1});
  tradeFields(setup,realty());
  settings.showModal();
};
setup.onchange=()=>tradeFields(setup,input(setup,'vertical').value==='realty');
setup.onsubmit=e=>{
  e.preventDefault();
  const next=replay(scenario(read(setup)),[]);
  settings.close();
  switchRun(next,'');
};
$('standings').onclick=()=>{
  const {body}=show('Market standings');
  item('p','Districts require an outright lead in completed sales. Shares include only the three simulated firms.',body);
  for(const [i,p] of state.players.entries()){
    item('h3',p.name+' · '+state.areas.filter(a=>leads(a,i)).length+' districts led',body);
    item('p',money(p.profit)+' profit · '+money(p.cash)+' cash · '+p.sales+' sales · '+p.staff+' on team · SEO '+p.seo+' · Reputation '+p.reputation,body);
  }
  for(const g of state.goals){
    item('h3',g.label+(g.met?' ✓':''),body);
    item('p',g.detail,body);
  }
  item('p','All goals require positive cumulative profit and a nonnegative closing balance.',body);
};
$('milestones').onclick=()=>{
  const {body}=show('Business milestones');
  item('p','Milestones record the first month you earn them on this timeline. Undoing a month or taking another path recalculates your progress.',body);
  const cards=item('div',null,body,'cards');
  for(const m of track.items){
    const card=item('article',null,cards,m.earned?'best':'');
    item('h3',m.title,card);
    item('p',m.detail,card);
    item('small',m.earned?'Unlocked in month '+m.month:
      m.progress+' of '+m.target+' '+m.unit+' · '+m.next,card);
  }
};
$('timeline').onclick=()=>{
  const {body,panel}=show('Campaign history');
  const select=item('select',null,item('label','Review a completed month',body));
  for(let i=state.month;i>=0;i--)select.add(new Option(i?'Month '+i:'Opening position',String(i)));
  const info=item('div',null,body);
  function inspect(){
    const month=Number(select.value);
    const prior=replay(state.setup,orders.slice(0,month)),s=prior.state;
    info.replaceChildren();
    if(s.last){
      item('h3',s.last.headline,info);
      const o=orders[month-1];
      item('p',s.areas[o.area].name+' · '+o.focus+' · '+money(o.ads)+' ads · '+o.seo+' SEO hours · '+o.prospect+' prospecting hours. '+o.hire+' hired, '+o.train+' trained.',info);
      for(const line of s.last.lines)item('p',line,info);
    }else item('p','Starting team of '+s.players[0].staff+' with '+money(s.players[0].cash)+'.',info);
    const board=item('div',null,info,'history-map');
    const detail=item('p',null,info);
    function look(index){
      drawMap(board,s,index,look);
      const a=s.areas[index];
      detail.textContent=a.name+' · Completed sales by company · You '+a.sales[0]+', Apex '+a.sales[1]+', Juniper '+a.sales[2]+'.';
    }
    look(orders[month-1]?.area??0);
    if(month<state.month){
      item('button','Save current run',info).onclick=()=>$('save').click();
      item('button','Try another path from here',info,'primary').onclick=()=>{
        if(!confirm('Replace all decisions after month '+month+'? Save the current run first to keep both paths.'))return;
        panel.close();
        switchRun(prior,'Returned to the end of month '+month+'. The same market conditions will replay.');
      };
    }
  }
  select.onchange=inspect;
  inspect();
};
$('guide').onclick=()=>{
  const {body}=show('How to play');
  item('p','You run a solo business against two larger rivals. To change your starting team, industry, goal or scenario, choose New game.',body);
  const list=item('ol',null,body);
  for(const line of [
    'Pick a district. A local focus directs 80% of your effort there. Quality uses 60% and improves conversion. All districts splits effort evenly.',
    'Set ads, SEO hours, prospecting hours and price. Each person has 120 hours a month. Time spent finding work leaves less time to deliver it.',
    'Open Team & resources to hire, train and equip people. Test decisions before playing. Forecasts are alternate markets and never advance the game.',
    'Play the month. Check missed work, profit, cash and territory leads. The next draft repeats your marketing where affordable and budgets for restocking. Review it before playing.',
    'Meet your chosen goal with positive profit and no closing cash deficit. Real estate fees settle two months after signing. A deficit is an unfunded gap.',
    'Check Milestones to take the business from a first job to a buyer review. In History, save your run before branching from any completed month.',
    'Save a JSON file to continue later with Open save. Export Ledger CSV to compare completed months in a spreadsheet. Progress stays on this device and never affects your business.',
  ])item('li',line,list);
};
for(const b of document.querySelectorAll('[data-test]')){
  b.onclick=()=>decisionLab(b.dataset.test,state,quote(state,read(form)).order,show,draft=>{
    loadDraft(draft);
    $('resources').open=true;
    form.scrollIntoView({block:'center'});
  });
}
function download(data,type,extension){
  const a=document.createElement('a');
  const src=URL.createObjectURL(new Blob([data],{type}));
  a.href=src;
  a.download='riverbend-'+state.setup.vertical+'-month-'+state.month+'.'+extension;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(src),10000);
}
$('save').onclick=()=>download(saveRun(state.setup,orders),'application/json','json');
$('ledger').onclick=()=>download(ledgerCsv(state.setup,orders),'text/csv;charset=utf-8','csv');
$('open').onclick=()=>$('file').click();
$('file').onchange=async()=>{
  const file=$('file').files[0];
  $('file').value='';
  if(!file)return;
  try{
    if(file.size>200000)throw new Error('Choose a campaign JSON file of at most 200 kB.');
    const next=loadRun(await file.text());
    if(!confirm('Open the saved game at month '+next.state.month+'? This replaces your current run.'))return;
    switchRun(next,'Saved game opened. All completed months were replayed.');
  }catch{
    note('Could not open this save. Choose an unchanged Riverbend JSON file under 200 kB. Your game is intact.');
    $('notice').scrollIntoView({block:'center'});
  }
};
render();
$('loading').hidden=true;
document.querySelector('main').hidden=false;
root.dataset.ready='true';
