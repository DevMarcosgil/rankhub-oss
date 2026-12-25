import {fail} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {publicVacancySite} from './vacancy-sites.js';

const pageSize=12;
const bad=()=>fail(400,'Choose a valid search, budget, bedroom count and sort order.');
const areaOf=home=>home.city&&home.state?home.city+', '+home.state:'';
const fold=text=>text.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().trim();

// Parse the two USD components as integers so an exact budget stays inclusive.
function monthlyLimit(value){
  if(!value)return null;
  if(!/^\d{1,7}(?:\.\d{1,2})?$/.test(value))bad();
  const [whole,fraction='']=value.split('.');
  const cents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(cents<1||cents>100000000)bad();
  return cents;
}

// Match only values actually approved for this web page. A hidden field must
// never affect ordering, filter choices, match counts or pagination.
export function vacancyPage(site,base,query){
  const keys=['q','area','max','total','beds','sort','page'];
  if(Object.keys(query).some(k=>!keys.includes(k)||typeof query[k]!=='string'))bad();
  const {q='',area='',max='',total='',beds='',sort='featured',page='1'}=query;
  const cap=monthlyLimit(total);
  if(q.length>100||area.length>90||/[\u0000-\u001f\u007f]/.test(q+area)||
    (max&&(!/^[1-9]\d{0,6}$/.test(max)||Number(max)>1000000))||
    (beds&&!/^[0-4]$/.test(beds))||!['featured','rent-asc','rent-desc','total-asc','total-desc'].includes(sort)||
    !/^[1-9]\d{0,3}$/.test(page))bad();
  const areas=[...new Set(site.listings.map(areaOf).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'en'));
  const terms=fold(q).split(/\s+/);
  const rows=site.listings.filter(home=>{
    if((area&&areaOf(home)!==area)||(max&&home.rent_cents>Number(max)*100))return false;
    if(cap!==null&&(home.monthly_total_cents==null||home.monthly_total_cents>cap))return false;
    if(beds&&(home.bedrooms==null||(beds==='0'?home.bedrooms!==0:home.bedrooms<Number(beds))))return false;
    const text=fold([home.headline,home.description,areaOf(home)].join(' '));
    return terms.every(word=>text.includes(word));
  });
  if(sort!=='featured'){
    const field=sort.startsWith('total-')?'monthly_total_cents':'rent_cents';
    const direction=sort.endsWith('-asc')?1:-1;
    rows.sort((a,b)=>{
      if(a[field]==null||b[field]==null)return Number(a[field]==null)-Number(b[field]==null);
      return direction*(a[field]-b[field]);
    });
  }
  const filters={q:q.trim(),area,max,total,beds,sort};
  const link=n=>{
    const search=new URLSearchParams();
    for(const [k,v] of Object.entries(filters))if(v)search.set(k,v);
    if(n>1)search.set('page',String(n));
    return base+'?'+search.toString()+'#results';
  };
  // An expired vacancy may have made the requested page disappear.
  const current=Math.min(Number(page),Math.max(1,Math.ceil(rows.length/pageSize)));
  const offset=(current-1)*pageSize;
  return {title:site.title,intro:site.intro,expires_at:site.expires_at,base,filters,areas,
    available:site.listings.length,total:rows.length,page:current,pages:Math.ceil(rows.length/pageSize),items:rows.slice(offset,offset+pageSize),
    prev:current>1?link(current-1):null,next:offset+pageSize<rows.length?link(current+1):null};
}

export function mountVacancyPages(app){
  app.get('/share/rental-feed/:token/homes',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer')
      .header('X-Robots-Tag','noindex, nofollow').header('X-Frame-Options','DENY')
      .header('X-Content-Type-Options','nosniff')
      .header('Content-Security-Policy',"default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if(!await consumeRateLimit('rental-homes:'+req.ip,{limit:240,seconds:900}))
      return reply.header('Retry-After','900').code(429).view('pm/vacancy-unavailable.ejs',
        {title:'Please wait before searching again',base:null,limited:true});
    const {token}=req.params;
    const site=/^s[a-f0-9]{32}$/.test(token)?await publicVacancySite(token):null;
    const base=site?'/share/rental-feed/'+token+'/homes':null;
    if(!site)return reply.code(404).view('pm/vacancy-unavailable.ejs',{title:'This rental website is unavailable',base});
    try{
      const data=vacancyPage(site,base,req.query||{});
      return reply.view('pm/vacancy-site.ejs',data);
    }catch(e){
      if(!e.crm||e.statusCode!==400)throw e;
      return reply.code(400).view('pm/vacancy-unavailable.ejs',{title:'Check your search filters',base});
    }
  });
}
