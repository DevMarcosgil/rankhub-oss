// All five games use invented transactions, calendar days and integer USD cents.
// Draw the scenario at start. Persist only serializable facts and decisions.
const dollar = n=>n*100;
const format = new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const usd = n=>format.format(n/100).replace(/\.00$/,'');
const day = n=>'day '+n;
const metric = (label,value)=>({label,value:String(value)});
const option = (id,label,detail,apply)=>({id,label,detail,apply});
const result = (won,points,summary,lesson)=>({
  won,score:Math.max(0,Math.min(won?100:69,Math.round(points))),summary,lesson
});
function dice(seed){
  let x=seed;
  return (lo,hi)=>{
    x=(Math.imul(x,1664525)+1013904223)>>>0;
    return lo+Math.floor((hi-lo+1)*x/4294967296);
  };
}
function shuffle(rows,roll){
  for(let i=rows.length-1;i>0;i--){
    const j=roll(0,i);
    [rows[i],rows[j]]=[rows[j],rows[i]];
  }
  return rows;
}
// A choice handler works on a private clone. The API receives only the
// public decision, never a closure, unrevealed price or future event.
function game(total,deal,describe,finish){
  return {
    start(seed){
      if(!Number.isInteger(seed)||seed<0||seed>0xffffffff)throw new RangeError('Choose a valid scenario number.');
      return {turn:0,feedback:'',...deal(dice(seed))};
    },
    view(s){
      if(s.turn===total){
        const {title,metrics,evidence,result}=finish(s);
        return {round:total,total,title,brief:result.summary,metrics,evidence,choices:[],result};
      }
      const {title,brief,metrics,evidence,choices}=describe(s);
      return {round:s.turn+1,total,title,brief,metrics,evidence,
        choices:choices.map(({id,label,detail})=>({id,label,detail})),result:null};
    },
    step(s,id){
      if(s.turn>=total)throw new RangeError('The game is complete.');
      const pick=describe(s).choices.find(c=>c.id===id);
      if(!pick)throw new RangeError('Choose an available action.');
      const next=structuredClone(s);
      next.feedback=pick.apply(next);
      next.turn++;
      return next;
    },
  };
}

// Offer Night. The strongest bid on price can carry a financing delay.
// The written bids remain open during the one allowed counter in this case.
const minimum=dollar(320000);
const net=s=>s.gross-s.fees-s.credits-s.repair-s.rush;
const sheet=s=>[metric('Seller net',usd(net(s))),metric('Close',day(s.close)),metric('Room above floor',usd(net(s)-minimum))];
const offers=game(4,roll=>{
  const fees=dollar(roll(90,110)*100);
  const floor=fees+minimum;
  return {fees,repair:0,rush:0,repairBid:dollar(roll(22,29)*100),
    bids:shuffle([
      {id:'cash',name:'Birch · verified cash',gross:floor+dollar(roll(12,23)*100),credits:0,close:roll(15,19),ceiling:dollar(2500),term:'Funds confirmed. Inspection required.'},
      {id:'loan',name:'Maple · preapproved loan',gross:floor+dollar(roll(104,136)*100),credits:dollar(8000),close:roll(25,29),ceiling:dollar(1500),term:'Appraisal booked. The lender can save one day.'},
      {id:'linked',name:'Willow · sale contingency',gross:floor+dollar(roll(177,205)*100),credits:dollar(9500),close:roll(32,36),ceiling:0,term:'The buyer needs a prior sale to fund this purchase.'},
    ],roll)};
},s=>{
  const metrics=s.turn?sheet(s):[metric('Costs',usd(s.fees)),metric('Minimum net',usd(minimum)),metric('Deadline','Day 30')];
  if(!s.turn)return {title:'Which bid gets the counter?',brief:'The seller has no mortgage balance. Subtract closing costs, buyer credits and inspection costs before promising proceeds.',
    metrics,evidence:['All three offers include an inspection. Reserve about $3,000.', 'The seller needs $320,000 by day 30. A missed date loses the move.'],
    choices:s.bids.map(b=>option(b.id,b.name,
      usd(b.gross)+' offer · '+usd(b.credits)+' credit · '+day(b.close)+'. '+b.term,
      n=>{Object.assign(n,b);return b.name+' leaves '+usd(net(n))+' before the inspection, with '+(30-b.close)+' days of schedule margin.';}))};
  if(s.turn===1){
    const reduction=Math.min(s.credits,dollar(1500));
    const faster=s.id==='linked'?4:s.id==='loan'?1:2;
    const terms=[['price','Ask for $2,500 more',dollar(2500),0,0],['speed','Lock an earlier closing',0,0,faster]];
    if(reduction)terms.push(['credit','Trim the buyer credit',0,reduction,0]);
    terms.push(['accept','Keep the written terms',0,0,0]);
    return {title:'One counter before expiry',brief:'The buyer can absorb up to '+usd(s.ceiling)+' in extra cost. A refused counter keeps the original bid open but adds two days.',
      metrics,evidence:[s.term,'The buyer can bring closing forward by '+faster+' days with a date-only counter.'],
      choices:terms.map(([id,name,price,credit,days])=>option(id,name,
        days?'Get a signed commitment for '+day(s.close-days)+'.':credit?'Reduce the credit to '+usd(s.credits-credit)+'.':price?'Request a new price of '+usd(s.gross+price)+'.':'Protect the current price and date.',
        n=>{
          if(price+credit>s.ceiling){n.close+=2;return 'The buyer refused. The original bid resumes with closing on '+day(n.close)+'.';}
          n.gross+=price;n.credits-=credit;n.close-=days;
          return 'Signed terms leave '+usd(net(n))+' before repairs and target '+day(n.close)+'.';
        }))};
  }
  if(s.turn===2)return {title:'A leak in the inspection report',brief:'The buyer wants a remedy. All options include written disclosure and buyer approval. Costs hit the seller’s net.',
    metrics,evidence:['A contractor quotes '+usd(s.repairBid)+' and four extra days.', 'The buyer will split the bill if a second inspection confirms the scope.'],
    choices:[['repair','Complete the work',s.repairBid,4],['allowance','Agree on a closing credit',s.repairBid+dollar(450),0],
      ['split','Split the work after inspection',Math.round(s.repairBid/2)+dollar(250),2]].map(([id,name,cost,days])=>
      option(id,name,usd(cost)+' from the seller · '+days+' added days.',n=>{
        n.repair=cost;n.close+=days;return 'The signed remedy costs '+usd(cost)+'. The revised net is '+usd(net(n))+' on '+day(n.close)+'.';
      }))};
  return {title:'Book the final signing',brief:'The settlement office has three openings. A faster appointment costs money. A later appointment earns a fee rebate.',
    metrics,evidence:['The seller still needs '+usd(minimum)+' by day 30.','Settlement fees are already included in the net. Apply only the change shown.'],
    choices:[['normal','Reserved appointment',0,0],['express','Priority processing',dollar(1050),-2],['later','Flex appointment',-dollar(600),3]].map(
      ([id,name,cost,delta])=>option(id,name,day(s.close+delta)+' · '+(cost<0?usd(-cost)+' rebate':usd(cost)+' extra cost'),n=>{
        n.rush=cost;n.close+=delta;return 'The sale closed on '+day(n.close)+' and the seller received '+usd(net(n))+'.';
      }))};
},s=>{
  const gap=net(s)-minimum,late=Math.max(0,s.close-30);
  return {title:'Seller settlement',metrics:sheet(s),evidence:[
    usd(s.gross)+' sale less '+usd(s.fees+s.rush)+' settlement costs, '+usd(s.credits)+' initial credits and '+usd(s.repair)+' inspection costs.'],
    result:result(gap>=0&&!late,80-10*late+Math.min(15,gap/dollar(400))+Math.min(5,(30-s.close)/2),
      (gap>=0?'The seller cleared the floor by '+usd(gap):'Proceeds fell short by '+usd(-gap))+(late?' and closed '+late+' days late.':' and closed on time.'),
      'Compare proceeds after every credit. Keep enough days for an inspection remedy and final funding.')};
});

// The Missing Comp. The three sales selected determine the price opinions
// available for each address. A known limitation is visible even before picking.
const rate=dollar(150);
function comparableHome(roll,index){
  const size=roll(13,21)*100;
  const price=dollar(roll(260,475)*1000);
  const names=['Ash','Bay','Coral','Dune','Elm','Fir'];
  const sites=['north · 0.1 mi','east · 0.2 mi','south · 0.3 mi','west · 0.4 mi','northeast · 0.5 mi','southwest · 0.6 mi'];
  const sales=shuffle([
    ['match','Same plan and condition',roll(-3,-1),0],
    ['match','Similar plan and finish',roll(1,3),0],
    ['file','New kitchen in photos',roll(-2,2),dollar(roll(33,49)*1000)],
    ['file','Closing credit in remarks',roll(-2,2),dollar(roll(30,47)*1000)],
    ['edge','Fronts a loading entrance',-roll(8,12),0],
    ['edge','Private water frontage',roll(9,13),0],
  ],roll).map(([kind,note,bias,premium],i)=>{
    const difference=roll(-4,4)*50;
    const sold=Math.round(price*(100+bias)/100)+difference*rate+premium;
    return {kind,note,premium,sold,id:names[i].toLowerCase(),name:names[i],site:sites[i],size:size+difference};
  });
  return {price,size,sales,name:['Alder Court','Beacon Way','Clover Place','Drift Lane'][index]};
}
const valuation=(home,row)=>row.sold+(home.size-row.size)*rate-row.premium;
const compMetrics=s=>[metric('Valued',s.index+'/4 homes'),metric('Within 5%',s.hits+'/4 homes'),metric('File credits',s.credits)];
const comps=game(16,roll=>({homes:Array.from({length:4},(_,i)=>comparableHome(roll,i)),credits:6,index:0,selected:[],hits:0,errors:[],history:[]}),s=>{
  const home=s.homes[s.index];
  const picks=s.selected.map(id=>home.sales.find(row=>row.id===id));
  const evidence=['Subject · '+home.name+' · '+home.size+' sq ft · standard finish, interior lot.',
    'Adjust $150 per sq ft of size difference. File checks subtract verified improvements or concessions. Site differences remain.'];
  for(const row of picks)evidence.push(row.name+' · '+usd(row.sold)+' sale · '+row.size+' sq ft · '+usd(row.premium)+' file adjustment · '+usd(valuation(home,row))+' indication. '+row.note+'.');
  if(picks.length<3)return {title:home.name+' · pick sale '+(picks.length+1)+' of 3',metrics:compMetrics(s),evidence,
    brief:'Map the nearest closed sales. Files cost one of six credits shared across four homes. At zero credits only public records remain.',
    choices:home.sales.filter(row=>!s.selected.includes(row.id)&&(!row.premium||s.credits>0)).map(row=>
      option(row.id,row.name+' · '+row.site,usd(row.sold)+' · '+row.size+' sq ft · '+row.note+(row.premium?' · 1 credit':' · Free'),n=>{
        n.selected.push(row.id);
        if(row.premium)n.credits--;
        return row.name+' indicates '+usd(valuation(home,row))+' after adjusting for size'+(row.premium?' and subtracting '+usd(row.premium)+' from the verified file.':'.');
      }))};
  const avg=Math.round(picks.reduce((sum,row)=>sum+valuation(home,row),0)/3);
  const submit=(id,label,amount,why)=>option(id,label+' · '+usd(amount),why,n=>{
    const error=Math.abs(amount-home.price);
    const hit=error*100<=home.price*5;
    const pct=(100*error/home.price).toFixed(2)+'%';
    if(hit)n.hits++;
    n.errors.push(Math.round(error*10000/home.price));
    n.selected=[];n.index++;
    const feedback=home.name+' closed at '+usd(home.price)+'. Your '+usd(amount)+' estimate was '+pct+' away. '+(hit?'Within range.':'Outside the 5% band.');
    n.history.push(feedback);return feedback;
  });
  return {title:'Submit a price for '+home.name,metrics:compMetrics(s),evidence,
    brief:'Pick the evidence that best matches this home or weight all three equally. The sale price is sealed until you decide.',
    choices:[submit('blend','Equal weights',avg,'Average all three indications, including any site differences.'),
      ...picks.map(row=>submit('use-'+row.id,'Weight '+row.name+' alone',valuation(home,row),row.note+'.'))]};
},s=>({title:'Valuation review',metrics:compMetrics(s),evidence:s.history,
  result:result(s.hits>=3,20*s.hits+Math.max(0,20-s.errors.reduce((sum,bps)=>sum+bps,0)/100),s.hits+' of four opinions fell within 5% of the closed price.',
    'Start with similar sites. Verify improvements and seller credits before adjusting for size. A close address can still be a poor comparison.')}));

// Chain Reaction. Documents can be signed before incoming funds clear.
// Each sale still needs a signed packet, a funded deposit and a timely close.
const names={oak:'Oak',pine:'Pine',elm:'Elm'};
function titleDay(s,id){
  const signing=8+s.order.indexOf(id);
  return signing+2+Number(id==='oak'&&signing===10);
}
function schedule(s,lag){
  const titleReady=id=>titleDay(s,id);
  const oak=Math.max(s.appraisal,titleReady('oak'));
  const pine=Math.max(oak+lag,titleReady('pine'));
  const elm=Math.max(pine+lag,titleReady('elm'));
  return {oak,pine,elm};
}
const chainMetrics=s=>[metric('Appraisal ready',day(s.appraisal)),metric('Deposit cash',usd(s.reserve)),
  metric('Extensions',s.extended.length),metric('Coordination costs',usd(s.fees))];
const chain=game(5,roll=>({
  appraisal:roll(11,12),order:[],extended:[],fees:0,
  due:{oak:12,pine:10,elm:12},reserve:dollar(12000),
  deposits:{pine:dollar(roll(56,64)*100),elm:dollar(roll(46,53)*100)},
}),s=>{
  const evidence=['Oak funds Pine. Pine funds Elm. Title clears two days after signing. Oak also needs the delayed appraisal. Signing Oak on day 10 misses the review cutoff and adds another day.',
    'Separate deposits · Pine '+usd(s.deposits.pine)+' by day 9 · Elm '+usd(s.deposits.elm)+' by day 10.',
    'Closing deadlines · '+Object.entries(s.due).map(([id,d])=>names[id]+' '+day(d)).join(' · ')+'.',
    ...s.order.map((id,i)=>names[id]+' signs on '+day(8+i)+' and clears title on '+day(titleDay(s,id))+'.')];
  const metrics=chainMetrics(s);
  if(s.turn<2)return {title:'Assign the signing on '+day(8+s.turn),metrics,evidence,
    brief:'One signing per day. The last file takes day 10. Parties may sign early and escrow releases funds only when all conditions clear.',
    choices:Object.keys(names).filter(id=>!s.order.includes(id)).map(id=>
      option(id,'Sign '+names[id],(id==='oak'?'Original buyer has cash.':id==='pine'?'Needs the Oak proceeds.':'Needs the Pine proceeds.')+' Current deadline is '+day(s.due[id])+'.',
        n=>{
          n.order.push(id);
          if(n.order.length===2)n.order.push(Object.keys(names).find(k=>!n.order.includes(k)));
          return 'Signing calendar · '+n.order.map((k,i)=>names[k]+' '+day(8+i)).join(' · ')+'.';
        }))};
  const early=schedule(s,0),regular=schedule(s,2);
  evidence.push('Earliest approved same-day funding · Oak '+day(early.oak)+' · Pine '+day(early.pine)+' · Elm '+day(early.elm)+'.',
    'Standard releases · Oak '+day(regular.oak)+' · Pine '+day(regular.pine)+' · Elm '+day(regular.elm)+'.');
  if(s.turn===2)return {title:'Request written extensions',metrics,evidence,
    brief:'The parties have preapproved these deadline changes. Changes apply only to closing. Deposits have separate due dates.',
    choices:[['both','Extend both buyers',['pine','elm']],['pine','Extend Pine only',['pine']],['none','Keep all deadlines',[]]].map(([id,label,ids])=>
      option(id,label,ids.length?ids.map(k=>names[k]+' through '+day(k==='pine'?14:15)).join(' and ')+'. '+usd(dollar(125)*ids.length)+' paperwork.':'No paperwork costs. No grace period.',
        n=>{
          n.extended=ids;n.fees+=dollar(125)*ids.length;
          for(const k of ids)n.due[k]=k==='pine'?14:15;
          return ids.length?'Signed changes cover '+ids.map(k=>names[k]+' through '+day(n.due[k])).join(' and ')+'.':'Original dates remain binding, including Pine on day 10.';
        }))};
  const need=s.deposits.pine+s.deposits.elm;
  if(s.turn===3)return {title:'Cover the deposits',metrics,evidence,
    brief:'Pine owes '+usd(s.deposits.pine)+' by day 9. Elm owes '+usd(s.deposits.elm)+' by day 10. Each buyer has verified personal reserves for their share. Neither prior sale has closed.',
    choices:[['reserve','Use both buyers’ reserves',need,0,'Fund each deposit from that buyer’s own funds. Both deposits apply at closing.'],
      ['amend','Defer both deposits in writing',0,dollar(400),'Pay for approved amendments to collect both deposits with the incoming wires.'],
      ['wait','Wait for proceeds',0,0,'Propose no deposit changes. Leave reserves untouched.']].map(([id,label,used,cost,detail])=>
      option(id,label,detail+(cost?' Cost '+usd(cost)+'.':''),n=>{
        n.reserve-=used;n.fees+=cost;n.uncovered=id==='wait'?need:0;
        return n.uncovered?usd(need)+' is uncovered at the deposit deadlines. Closing extensions did not move them.':
          used?'Separate deposits totalling '+usd(used)+' are funded.':'Both deposit dates now follow their incoming wires.';
      }))};
  evidence.push(s.uncovered?usd(s.uncovered)+' of missed deposits cannot be cured at closing.':'Both deposit requirements are met.');
  return {title:'Coordinate the releases',metrics,evidence,
    brief:'Use the settlement team’s approved release options. Each ordinary transfer takes two days. Priority transfers settle on the same day.',
    choices:[['same','Two priority releases',early,dollar(480)],['first','Prioritize Oak only',{...early,elm:early.pine+2},dollar(240)],
      ['regular','Ordinary transfers',regular,0]].map(([id,label,plan,cost])=>
      option(id,label,usd(cost)+' · Pine funds on '+day(plan.pine)+' · Elm on '+day(plan.elm)+'.',n=>{
        n.plan=plan;n.fees+=cost;n.late=Object.keys(names).filter(k=>plan[k]>s.due[k]).length;
        return n.late?n.late+' closing deadlines would be missed. Escrow stops the chain at the first failure.':
          n.uncovered?'The wires arrive on time but missed deposits prevent completion.':'All three sales settle. The final sale closes on '+day(plan.elm)+'.';
      }))};
},s=>{
  const valid=!s.late&&!s.uncovered;
  let closed=0;
  const evidence=Object.entries(s.plan).map(([id,d],i)=>{
    const met=d<=s.due[id]&&(i===0||!s.uncovered)&&closed===i;
    if(met)closed++;
    return names[id]+' · funds '+day(d)+' · due '+day(s.due[id])+' · '+(met?'closed':'held')+'.';
  });
  return {title:'Settlement ledger',metrics:chainMetrics(s),evidence,result:result(valid,closed*30+Math.max(0,10-Math.max(0,s.fees-dollar(450))/dollar(60)),
    closed+' of three sales closed. '+usd(s.uncovered)+' in missed deposits and '+s.late+' late funding dates.',
    'Work back from the last release. Secure any change to deposit terms separately from a closing extension.')};
});

// Ready for Photos. Two eight-hour days, all vendor slots on a single clock.
const cap=dollar(1500);
const slot=hour=>'day '+(Math.floor(hour/8)+1)+' at '+String(9+hour%8).padStart(2,'0')+':00';
const prepMetrics=s=>[metric('Unspent',usd(cap-s.spent)),metric('Next opening',slot(s.time)),metric('Showing requests',s.requests)];
const staging=game(4,roll=>({
  time:0,spent:0,requests:1,log:[],
  defect:['a sticking entry door','a broken closet latch','a loose cabinet hinge'][roll(0,2)],
  repairPrice:dollar(roll(29,37)*10),delivery:roll(4,6),clouds:roll(0,1)===1
}),s=>{
  const evidence=['Budget $1,500. Publish by 17:00 on day two. Vendor hours run from 09:00 to 17:00.',
    'Buyers flagged '+s.defect+'. One viewing request is already waiting.',
    'The furniture van arrives '+slot(s.delivery)+'. '+(s.clouds?'Rain is due on the second afternoon.':'Skies are clear for both days.'),...s.log];
  const metrics=prepMetrics(s);
  const book=(id,label,cost,start,hours,gain,reason)=>{
    const end=start+hours;
    const ends=end%8===0?'day '+end/8+' at 17:00':slot(end);
    return option(id,label,usd(cost)+' · '+slot(start)+' to '+ends+' · '+reason,
      n=>{
        n.spent+=cost;n.time=end;n.requests+=gain;
        const line=label+' cost '+usd(cost)+' and added '+gain+' requests. Ready '+ends+'.';
        n.log.push(line);return line;
      });
  };
  if(!s.turn)return {title:'Prepare the vacant home',metrics,evidence,brief:'Prioritize visible maintenance before the furniture van arrives. Every vendor needs exclusive access.',
    choices:[book('priority','Fix the reported issue',s.repairPrice,0,4,2,'Adds two requests.'),
      book('clean','Basic cleaning only',dollar(125),0,2,0,'No additional requests.'),
      book('remodel','Whole-room refresh',dollar(790),0,8,3,'Adds three requests.') ]};
  if(s.turn===1)return {title:'Choose a staging package',metrics,evidence,brief:'A missed van returns at 09:00 tomorrow. A room plan can be prepared on site without a van.',
    choices:[book('light','Furnish the main room',dollar(430),s.time<=s.delivery?s.delivery:8,2,2,'Adds two requests.'),
      book('full','Furnish all rooms',dollar(710),s.time<=s.delivery?s.delivery:8,5,3,'Adds three requests.'),
      book('plan','Measured floor plan',dollar(170),s.time,2,1,'Adds one request.')]};
  if(s.turn===2){
    const period=at=>s.time<=at?at:at+8;
    return {title:'Reserve a photo slot',metrics,evidence,brief:'The schedule already reflects missed appointments. A missed slot moves to the following day.',
      choices:[book('morning','Early light',dollar(450),period(8),3,3,'Adds three requests.'),
        book('afternoon','Afternoon session',dollar(310),period(11),2,s.clouds?1:2,s.clouds?'Overcast light adds one request.':'Adds two requests.'),
        book('dusk','Twilight exterior',dollar(530),period(14),2,3,'Adds three requests.')]};
  }
  return {title:'Publish and confirm showings',metrics,evidence,
    brief:'Publishing takes one working hour. Only confirmed first-week appointments count. Each calendar includes an accuracy check and seller approval.',
    choices:[['open','Two public viewing windows',dollar(100),8,0],['limited','One short viewing window',0,4,0],
      ['boost','Promoted launch',dollar(380),10,3]].map(([id,label,cost,capacity,gain])=>
      option(id,label,usd(cost)+' · '+capacity+' slots · '+gain+' new requests.',n=>{
        n.spent+=cost;n.time++;n.requests+=gain;n.booked=Math.min(n.requests,capacity);
        return n.booked+' first-week appointments confirmed. '+(n.requests-n.booked)+' requests wait for another slot.';
      }))};
},s=>{
  const late=Math.max(0,s.time-16),over=Math.max(0,s.spent-cap);
  return {title:'First-week calendar',metrics:[metric('Spent',usd(s.spent)),metric('Hours late',late),metric('Booked',s.booked)],evidence:s.log,
    result:result(!over&&!late&&s.booked>=6,Math.min(64,8*s.booked)+(late?0:16)+(over?0:12)+Math.min(8,Math.max(0,cap-s.spent)/dollar(50)),
      s.booked+' showings booked. '+(over?usd(over)+' over budget.':'Within budget.')+(late?' Published '+late+' working hours late.':' Published on time.'),
      'Work backward from publication, leave room for missed slots and confirm viewing capacity before buying more exposure.')};
});

// Vacancy Clock. Book six turns on a shared crew calendar or buy parallel
// service. Only days occupied this month earn rent. All repairs are incurred.
const vacancyMetrics=s=>[metric('Leased by day 30',s.leased+'/6'),metric('Net this month',usd(s.net)),
  metric('Target',usd(s.target)),metric('Crew free',day(s.free))];
const vacancy=game(12,roll=>{
  const overhead=dollar(1350);
  const units=['1A','1B','2A','2B','3A','3B'].map((name,i)=>({
    name,market:dollar(roll(18,22)*100),cost:dollar(roll(19,26)*10),
    days:roll(2,3),arrival:16+i*3,search:roll(3,6),premiumDelay:roll(8,13)
  }));
  return {units,ledger:[],overhead,net:-overhead,target:dollar(1900),leased:0,free:1,repair:null};
},s=>{
  const i=Math.floor(s.turn/2),unit=s.units[i],metrics=vacancyMetrics(s);
  const evidence=['The 30-day ledger starts with '+usd(s.overhead)+' operating costs. Repairs reduce net even if a unit stays empty.',
    'Unit '+unit.name+' · market rent '+usd(unit.market)+' per month · '+unit.search+' days to secure a lease at that rate.',
    'The crew needs '+unit.days+' days here. '+(i<5?'Next unit needs '+s.units[i+1].days+' days of crew time.':'This is the last unit.'),
    ...s.ledger.slice(-2).map(row=>row.name+' · occupied '+row.days+' days · '+usd(row.rent)+' rent less '+usd(row.cost)+' repairs.')];
  if(!s.repair)return {title:'Book repairs for unit '+unit.name,brief:'Plan the month in advance. Contractors work in parallel, while your own crew can only turn one unit at a time.',
    metrics,evidence,choices:[
      ['crew','Use the building crew',s.free+unit.days,unit.cost],
      ['rush','Book an express contractor',3,unit.cost+dollar(520)],
      ['defer','Take the bulk discount',unit.arrival,unit.cost-dollar(110)]
    ].map(([id,label,ready,cost])=>option(id,label,usd(cost)+' · ready '+day(ready)+'. '+(id==='crew'?'Moves the next crew slot.':'Preserves the crew slot.'),
      n=>{
        n.repair={cost,ready};n.net-=cost;
        if(id==='crew')n.free=ready;
        return 'Unit '+unit.name+' opens for leasing on '+day(ready)+'. Repairs cost '+usd(cost)+' and the next crew slot is '+day(n.free)+'.';
      }))};
  const {ready,cost}=s.repair;
  return {title:'Set the asking rent for '+unit.name,metrics,evidence,
    brief:'The unit is ready on '+day(ready)+'. Rent starts on move-in day. A rent premium attracts fewer inquiries. The target counts only income in the first 30 days.',
    choices:[['quick','Fast lease',95,1],['market','Market rate',100,unit.search],['reach','Premium rate',108,unit.search+unit.premiumDelay]].map(
      ([id,label,percent,delay])=>{
        const monthly=Math.round(unit.market*percent/100),move=ready+delay;
        const days=Math.max(0,31-move),rent=Math.round(monthly*days/30);
        return option(id,label,usd(monthly)+' monthly · move in '+day(move)+' · '+days+' paid days this month.',n=>{
          n.net+=rent;if(days)n.leased++;
          n.ledger.push({name:unit.name,move,days,monthly,rent,cost});
          n.repair=null;
          return 'Unit '+unit.name+' earns '+usd(rent)+' this month. Repairs leave '+usd(rent-cost)+' before shared costs. Vacancy cost '+usd(monthly-rent)+' at this rate.';
        });
      })};
},s=>{
  const total=s.ledger.reduce((sum,row)=>sum+row.rent,0);
  const cost=s.ledger.reduce((sum,row)=>sum+row.cost,0);
  return {title:'Month-end rent roll',metrics:vacancyMetrics(s),
    evidence:s.ledger.map(row=>row.name+' · '+day(row.move)+' move-in · '+usd(row.monthly)+' asking rent · '+usd(row.rent)+' earned · '+usd(row.cost)+' repairs.'),
    result:result(s.leased>=5&&s.net>=s.target,8*s.leased+Math.min(52,34*Math.max(0,s.net/s.target)),
      s.leased+' units leased this month. '+usd(total)+' rent less '+usd(cost)+' repairs and '+usd(s.overhead)+' operating costs leaves '+usd(s.net)+'.',
      'Compare the extra rent from an earlier move-in with the rush fee. Also review a full lease term before accepting a lasting discount.')};
});

export const realty={offers,comps,chain,staging,vacancy};
