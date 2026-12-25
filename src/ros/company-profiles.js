import { one, q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { monthlyCompanies } from '../seo/company-trends.js';
import { observed, safeSource, measured, metricFile, permitFile, cityCenters, profileMonth } from '../seo/company-observations.js';
import { txRetry, fail, idOf, str } from '../crm/store.js';
import { marketDomain } from '../seo/market-evidence.js';
import { readCompanyEvidence } from '../seo/company-evidence.js';
import { readCompanySiteSignals } from '../seo/market-history.js';
import { fetchPermitEvidence } from '../seo/permit-evidence.js';

export const profileServices={permits:fetchPermitEvidence};
export const categories={
  identity:'Legal identity and status',offices:'Office markets',team:'Public leadership',organic:'Search reach',
  maps:'Local visibility',ads:'Advertising',social:'Social channels',reviews:'Reviews and reputation',
  backlinks:'Referring sites',permits:'Permits and licenses',content:'Site changes',other:'Other evidence',
};
const parse=v=>typeof v==='string'?JSON.parse(v):v;
const ids=s=>[s.workspaceId,s.projectId];
const today=()=>new Date().toISOString().slice(0,10);
const text=(v,label,max=120)=>str(v,{label,min:1,max});
function host(raw){
  const domain=marketDomain(text(raw,'Company domain',191));
  if(!domain) fail(400,'Enter a public company domain without a path.');
  return domain;
}
async function validate(s) {
  if(!await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',ids(s))) fail(404,'Business not found.');
}
// Called from owner-authorized territory views. No personal role data in this response.
export async function companyBoard(s,month) {
  await validate(s);
  if(!(await appsFor(s.workspaceId)).has('seo')) fail(403,'Enable SEO for this workspace.');
  return monthlyCompanies(s,month);
}

async function savePermits(db,args,batch,userId,replace) {
  const {city,month,company,rows}=batch;
  if(!replace && await db.get(`SELECT id FROM company_permit_imports
    WHERE workspace_id=? AND project_id=? AND domain=? AND city=? AND report_month=?`,[...args,city,month])) {
    fail(409,'A city and month already have counts. Review the file and explicitly approve replacement.');
  }
  await db.run(`INSERT INTO company_permit_imports (workspace_id,project_id,domain,company,city,report_month,imported_by,rows_json)
    VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE rows_json=VALUES(rows_json),company=VALUES(company),
    imported_at=UTC_TIMESTAMP(3),imported_by=VALUES(imported_by)`,[...args,company,city,month,userId,JSON.stringify(rows)]);
}

export async function changeProfile(s,input) {
  const domain=host(input.domain);
  const args=[...ids(s),domain];
  await validate(s);
  let batches,observations;
  if(input.action==='permitFile'||input.action==='previewPermits') {
    batches=permitFile(input);
    if(input.action==='previewPermits') return {domain,batches};
  } else if(input.action==='measureFile'||input.action==='previewMetrics') {
    observations=metricFile(input);
    if(input.action==='previewMetrics') return {domain,observations};
  } else if(input.action==='measure') {
    observations=[measured(input)];
  } else if(input.action==='add') {
    observations=[observed(input,domain,categories)];
  } else if(input.action==='permits') {
    if(input.confirm!=='yes') fail(400,'Verify the registered name and authorize the city lookup first.');
    const company=text(input.company,'Registered company name');
    const rows=await profileServices.permits({company,city:input.city,month:input.month});
    batches=[{company,city:input.city,month:input.month,rows}];
  }
  return txRetry(async db=>{
    if(!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',ids(s))) fail(404,'Business not found.');
    if(batches) {
      for(const batch of batches) await savePermits(db,args,batch,s.userId,input.action==='permits'||input.replace==='yes');
      return {domain,groups:batches.reduce((n,b)=>n+b.rows.length,0),imported:batches.length,
        month:batches.map(b=>b.month).sort().at(-1)};
    }
    if(input.action==='remove'||input.action==='forget'){
      const id=idOf(input.id);
      const r=input.action==='remove'?
        await db.run('DELETE FROM company_observations WHERE workspace_id=? AND project_id=? AND domain=? AND id=?',[...args,id]):
        await db.run('DELETE FROM company_permit_imports WHERE workspace_id=? AND project_id=? AND domain=? AND id=?',[...args,id]);
      if(!r.affectedRows) fail(404,'Evidence not found.');
      return {domain};
    }
    if(!observations) fail(400,'Choose a profile action.');
    let id,imported=0;
    for(const row of observations) {
      const fields=[...args,row.kind,row.observedOn,JSON.stringify(row)];
      // Project lock also serializes retries of the same file.
      const existing=await db.get(`SELECT id FROM company_observations WHERE workspace_id=? AND project_id=?
        AND domain=? AND kind=? AND observed_on=? AND BINARY facts_json=BINARY ? LIMIT 1`,fields);
      if(existing){id=existing.id; continue;}
      const added=await db.run(`INSERT INTO company_observations (workspace_id,project_id,domain,kind,observed_on,facts_json,created_by)
        VALUES (?,?,?,?,?,?,?)`,[...fields,s.userId]);
      id=added.insertId;
      imported++;
    }
    return {domain,id,imported,month:observations.map(o=>o.observedOn.slice(0,7)).sort().at(-1)};
  });
}

export async function readProfile(s,raw,options={}) {
  const month=profileMonth(options.month??today().slice(0,7));
  await validate(s);
  const a=ids(s);
  const known=await q(`SELECT w.domain FROM competitor_watch w JOIN projects p ON w.project_id=p.id WHERE p.workspace_id=? AND p.id=?
    UNION SELECT domain FROM company_observations WHERE workspace_id=? AND project_id=?
    UNION SELECT domain FROM company_permit_imports WHERE workspace_id=? AND project_id=?
    ORDER BY domain LIMIT 250`,[...a,...a,...a]);
  const choices=[...new Set(known.map(r=>marketDomain(r.domain)).filter(Boolean))];
  if(!raw) return {domain:null,month,choices,facts:[],batches:[],coverage:0};
  const domain=host(raw);
  const args=[...a,domain];
  const peer=options.peer?host(options.peer):null;
  if(peer===domain) fail(400,'Choose a different website for comparison.');
  const [manual,imports,seo,web,history,roleRows]=await Promise.all([
    q(`SELECT id,facts_json FROM company_observations WHERE workspace_id=? AND project_id=? AND domain=?
      ORDER BY observed_on DESC,id DESC LIMIT 300`,args),
    q(`SELECT id,city,company,report_month,DATE_FORMAT(imported_at,'%Y-%m-%d') AS checked,rows_json FROM company_permit_imports
      WHERE workspace_id=? AND project_id=? AND domain=? ORDER BY report_month DESC,city LIMIT 150`,args),
    readCompanyEvidence(s,domain),readCompanySiteSignals(s,domain),
    monthlyCompanies(s,month,[domain,...(peer?[peer]:[])]),
    q(`SELECT id,facts_json FROM company_observations WHERE workspace_id=? AND project_id=? AND domain=?
      AND kind='team' AND observed_on<=LAST_DAY(?) AND JSON_EXTRACT(facts_json,'$.metric') IS NULL
      ORDER BY observed_on DESC,id DESC LIMIT 150`,[...args,month+'-01']),
  ]);
  const batches=imports.map(r=>({id:r.id,city:cityCenters[r.city]?.[0]||'Chicago, IL',company:r.company,month:r.report_month,checked:r.checked,rows:parse(r.rows_json)}));
  const facts=[...manual.map(r=>({...parse(r.facts_json),id:r.id,manual:true})),
    ...seo,...web,...batches.flatMap(b=>b.rows)].map(row=>({...row,
      url:safeSource(row.url)?.href||'',stale:!(row.observedOn && Date.parse(today())-Date.parse(row.observedOn)<=90*86400000)
    })).sort((a,b)=>String(b.observedOn).localeCompare(String(a.observedOn)));
  // One card per published position. Same-day co-holders can share a position.
  const latest=new Map(),roles=[];
  for(const r of roleRows) {
    const f=parse(r.facts_json),u=safeSource(f.url);
    if(!u||marketDomain(u.hostname)!==domain||u.search) continue;
    const department=f.department||'Leadership';
    const key=JSON.stringify([department,f.label.toLowerCase()]);
    const prior=latest.get(key);
    if(prior && prior!==f.observedOn) continue;
    latest.set(key,f.observedOn);
    if(roles.some(x=>x.value===f.value&&x.label===f.label&&x.department===department)) continue;
    roles.push({...f,id:r.id,url:u.href,department,stale:Date.parse(today())-Date.parse(f.observedOn)>90*86400000});
  }
  return {domain,month,peer,roles,current:history.companies[0],previousMonth:history.previousMonth,limited:history.limited,
    choices,facts,batches,coverage:new Set(facts.filter(f=>!f.stale&&Object.hasOwn(categories,f.kind)).map(f=>f.kind)).size};
}

export async function profileMap(s,month) {
  const args=ids(s);
  const [markets,groups]=await Promise.all([
    q(`SELECT domain,facts_json FROM company_observations WHERE workspace_id=? AND project_id=? AND kind='offices'
      AND observed_on<=LAST_DAY(?) ORDER BY observed_on DESC,id DESC LIMIT 300`,[...args,month+'-01']),
    q(`SELECT domain,company,rows_json FROM company_permit_imports WHERE workspace_id=? AND project_id=? AND report_month=?
      ORDER BY domain LIMIT 100`,[...args,month]),
  ]);
  const offices=markets.map(r=>({...parse(r.facts_json),domain:r.domain})).filter(r=>Number.isFinite(r.lat));
  const permits=groups.flatMap(g=>parse(g.rows_json).filter(r=>Number.isFinite(r.lat)&&r.count>0).map(r=>({...r,domain:g.domain,company:g.company})));
  return {offices,permits};
}
