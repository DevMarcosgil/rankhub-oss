// Match the observations before grouping by location. Top listings are never
// extrapolated to intervening streets, customer demand or competitor sales.
const fold=s=>String(s||'').normalize('NFC').trim().toLocaleLowerCase('en-US');
const key=r=>JSON.stringify([r.lat,r.lon,fold(r.keyword)]);
const identity=r=>JSON.stringify([fold(r.name),fold(r.domain)]);
function leader(r) {
  if(!r) return null;
  if(r.ours===1) return {key:'own',name:'Your business',domain:null};
  const first=r.rivals.filter(x=>x.position===1);
  if(first.length!==1) return null;
  const item=first[0];
  return {key:identity(item),name:item.name,domain:item.domain};
}
function aggregate(entries) {
  const states=new Set(entries.map(e=>e.state));
  if(states.has('taken')&&states.has('lost')) return 'mixed';
  return ['lost','taken','changed','defended','held','new','unknown'].find(k=>states.has(k));
}
export function marketMovement(current,previous) {
  const before=new Map(previous.map(r=>[key(r),r]));
  const groups=new Map(), rivals=new Map(), gaps=new Map();
  const summary={matched:0,taken:0,lost:0,defended:0,changed:0,newPoints:0,ambiguous:0};
  function competitor(item) {
    if(!rivals.has(item.key)) rivals.set(item.key,{name:item.name,domain:item.domain,first:0,gained:0,lost:0,close:0});
    return rivals.get(item.key);
  }
  for(const r of new Map(current.map(row=>[key(row),row])).values()){
    const id=r.lat+','+r.lon;
    if(!groups.has(id)) groups.set(id,{lat:r.lat,lon:r.lon,entries:[],close:0});
    const cell=groups.get(id);
    const old=before.get(key(r)),prior=leader(old),next=leader(r);
    let state;
    if(!next||(old&&!prior)) {
      state='unknown';
      summary.ambiguous++;
    } else if(!prior) {
      state='new';
      summary.newPoints++;
    } else {
      summary.matched++;
      if(prior.key===next.key) state=next.key==='own'?'defended':'held';
      else {
        state=next.key==='own'?'taken':prior.key==='own'?'lost':'changed';
        if(prior.key!=='own') competitor(prior).lost++;
        if(next.key!=='own') competitor(next).gained++;
      }
      if(state!=='held') summary[state]++;
    }
    if(next&&next.key!=='own') {
      const rival=competitor(next);
      rival.first++;
      if(r.ours===2||r.ours===3) {
        rival.close++;
        cell.close++;
        const gapKey=JSON.stringify([fold(r.keyword),next.key]);
        if(!gaps.has(gapKey)) gaps.set(gapKey,{term:r.keyword,name:next.name,domain:next.domain,close:0,second:0,losses:0});
        const item=gaps.get(gapKey);
        item.close++;
        if(r.ours===2) item.second++;
        if(state==='lost') item.losses++;
      }
    }
    cell.entries.push({term:r.keyword,state,prior:prior?.name??null,current:next?.name??null,position:r.ours});
  }
  const companies=[...rivals.values()].filter(x=>x.first||x.gained||x.lost)
    .sort((a,b)=>b.first-a.first||b.gained-a.gained||b.close-a.close||a.name.localeCompare(b.name));
  const plays=[...gaps.values()].sort((a,b)=>b.losses-a.losses||b.second-a.second||b.close-a.close||a.term.localeCompare(b.term));
  return {summary,cells:[...groups.values()].map(c=>({...c,state:aggregate(c.entries)})),companies:companies.slice(0,30),
    plays:plays.slice(0,36),totalCompanies:companies.length};
}
