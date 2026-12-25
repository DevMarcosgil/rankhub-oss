// All rankings are measured samples, never inferred revenue or market share.
import { summarizeSignals } from './territory-signals.js';
const fold = t => t.trim().normalize('NFC').toLowerCase();
const point = p => p.lat + ',' + p.lon;
const key = p => point(p) + '|' + fold(p.keyword);
const rad = n => n * Math.PI / 180;
export function distanceKm(a,b) {
  const h=Math.sin(rad(a.lat-b.lat)/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(a.lon-b.lon)/2)**2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1,h)));
}
export function priorMonth(m) {
  const d=new Date(m+'-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth()-1);
  return d.toISOString().slice(0,7);
}
function compare(now,previous) {
  const prev=new Map(previous.map(x=>[key(x),x.ours]));
  let count=0,first=0,before=0;
  for(const p of now) {
    const k=key(p);
    if(!prev.has(k)) continue;
    count++;
    if(p.ours===1) first++;
    if(prev.get(k)===1) before++;
  }
  return {count,first,before,delta:count?Math.round((first-before)*1000/count)/10:null};
}
export function mapPoints(rows) {
  const dict=new Map();
  for(const p of rows) {
    const k=point(p);
    if(!dict.has(k)) dict.set(k,{lat:p.lat,lon:p.lon,samples:[]});
    const {keyword,day,ours,rivals}=p;
    dict.get(k).samples.push({keyword,day,ours,rivals:rivals.map(({name,domain,position})=>({name,domain,position}))});
  }
  return [...dict.values()];
}
export function evaluateArea(area,rows,previous,work,resources) {
  const inside=p=>distanceKm(p,area)<=area.radiusKm;
  const now=[...new Map(rows.filter(inside).map(x=>[key(x),x])).values()];
  const summary=summarizeSignals(now);
  const terms=new Map();
  for(const p of now) {
    const k=fold(p.keyword);
    if(!terms.has(k)) terms.set(k,{name:p.keyword,points:0,first:0});
    const t=terms.get(k);
    t.points++;
    if(p.ours===1) t.first++;
  }
  const services=[...terms.values()].map(t=>({...t,won:t.points>=5 && t.first*2>t.points}))
    .sort((a,b)=>Number(b.won)-Number(a.won)||b.first-a.first||a.name.localeCompare(b.name));
  const leads=services.filter(t=>t.won).length;
  const jobs=work ? work.filter(inside).reduce((sum,j)=>sum+j.count,0) : null;
  const ready=!!resources?.people && resources.shortages===0;
  const tier=!now.length?'unknown':!services.some(t=>t.points>=5)?'scout':
    !leads?'contested':leads>=2 && jobs>=3 && ready?'cross':'lead';
  const next = !now.length || tier==='scout' ? ['Map the opportunity','Check a grid with five or more points for a service you actually offer. Review any provider cost first.','/local/map-rank'] :
    resources?.shortages>0 ? ['Resolve shortages','Check which reservations are blocked before taking on new jobs.','/ros/grow/resources'] :
    !leads ? ['Study the leading listing', 'Compare your hours, categories and service pages with '+(summary.bestRival || 'the local results')+'. Test one change and repeat this grid.','/ros/grow/report'] :
    leads<2 ? ['Test another service','Find a second relevant search term. Repeat the same grid to compare coverage.','/local/map-rank'] :
    jobs===null ? ['Check service capacity','See which locations can support new demand before planning a new territory.','/ros/grow/report'] :
    jobs<3 ? ['Check the sales funnel','Verify completed job dates and map pins. Follow up on qualified requests in this area.','/ros/jobs'] :
    !ready ? ['Plan allocation','Reserve people for '+area.name+' and check equipment and stock. Use this exact territory name.','/ros/grow/resources'] :
    ['Review expansion','Compare margin, service time and available crew hours before testing a neighboring area.','/ros/grow/hiring'];
  return {...area,...summary,rivals:summary.rivals.slice(0,30),rivalCount:summary.rivals.length,
    services,leads,jobs,ready,resources:resources||null,tier,movement:compare(now,previous.filter(inside)),next};
}
