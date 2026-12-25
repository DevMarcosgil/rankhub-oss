// Review and evidence only. Owner gross receipts, allocations, draws and trust
// outflows have different meanings. Never infer a tax amount from any of them.
import {createHash} from 'node:crypto';
import {q} from '../db.js';
import {txRetry,fail,activity} from '../crm/store.js';
import {businessDay,fmtDate} from '../field/store.js';
import {summary,yearIn} from '../books/form1099.js';
import {sums} from '../books/reports.js';
import {toCsv} from '../util/csv.js';
import {dollars} from './rent-review-model.js';
import {apportion,parseAmount} from './distributions-model.js';

export const states={review:'Reviewed',submitted:'Submitted externally',accepted:'Accepted',rejected:'Rejected',
  correction:'Correction submitted',exempt:'No filing required'};
export const forms={rent:'1099-MISC · rents',nec:'1099-NEC',misc:'1099-MISC · other',none:'No filing'};
const actions={new:['review','exempt'],review:['review','submitted','exempt'],submitted:['accepted','rejected','correction'],
  rejected:['correction'],accepted:['correction'],correction:['accepted','rejected','correction'],exempt:['review','exempt']};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function cents(value){
  const n=Number(value);
  if(value==null || !Number.isSafeInteger(n)) fail(422,'Check the annual amounts in Books before reviewing.');
  return n;
}
const add=(a,b)=>cents(cents(a)+cents(b));
const sum=(rows,key)=>rows.reduce((n,r)=>add(n,r[key]),0);
const rowTotals=()=>({recorded:0,manual:0,allocated:0,prior:0,draws:0,contributions:0,incoming:0,outgoing:0,unconfirmed:0});


// Statement coverage and imported activity answer different questions.
// Include inactive accounts for historical periods and keep the current
// all-year queue separate from the selected year's dated statement lines.
async function bankCoverage(scope,year){
  const today=businessDay().date;
  const cutoff=year+'-12-31'<today?year+'-12-31':today;
  const ids=[scope.workspaceId,scope.projectId];
  const rows=await q(`SELECT b.id,b.name,b.kind,b.active,b.opening_on,
      (SELECT MAX(i.created_at) FROM books_bank_imports i WHERE i.workspace_id=b.workspace_id AND i.project_id=b.project_id
        AND i.bank_account_id=b.id) last_import,
      (SELECT MAX(r.statement_end_on) FROM books_reconciliations r WHERE r.workspace_id=b.workspace_id AND r.project_id=b.project_id
        AND r.bank_account_id=b.id AND r.status='finished' AND r.difference_cents=0 AND r.statement_end_on<=?) reconciled,
      (SELECT MAX(r.statement_end_on) FROM books_reconciliations r WHERE r.workspace_id=b.workspace_id AND r.project_id=b.project_id
        AND r.bank_account_id=b.id AND r.status='open') opened,
      (SELECT COUNT(*) FROM books_bank_lines z WHERE z.workspace_id=b.workspace_id AND z.project_id=b.project_id
        AND z.bank_account_id=b.id AND z.status='new') outstanding,
      y.first_on,y.last_on,y.months,y.pending,y.total
    FROM books_bank_accounts b
    LEFT JOIN (SELECT workspace_id,project_id,bank_account_id,MIN(posted_on) first_on,MAX(posted_on) last_on,
        COUNT(DISTINCT MONTH(posted_on)) months,SUM(status='new') pending,COUNT(*) total
      FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND posted_on BETWEEN ? AND ?
      GROUP BY workspace_id,project_id,bank_account_id) y
      ON y.workspace_id=b.workspace_id AND y.project_id=b.project_id AND y.bank_account_id=b.id
    WHERE b.workspace_id=? AND b.project_id=? ORDER BY b.active DESC,b.name,b.id`,
    [today,...ids,year+'-01-01',cutoff,...ids]);
  const accounts=rows.map(r=>({
    id:r.id,name:r.name,kind:r.kind,active:!!r.active,opening:fmtDate(r.opening_on),
    imported:fmtDate(r.last_import),last:fmtDate(r.last_on),first:fmtDate(r.first_on),months:Number(r.months||0),
    reconciled:fmtDate(r.reconciled),open:fmtDate(r.opened),outstanding:Number(r.outstanding),pending:Number(r.pending||0),
    total:Number(r.total||0),
  }));
  return {cutoff,accounts,pending:sum(accounts,'pending'),outstanding:sum(accounts,'outstanding')};
}

async function annualSources(scope,year){
  const ids=[scope.workspaceId,scope.projectId],from=year+'-01-01',to=year+'-12-31';
  const range=[...ids,from,to];
  const [vendors,holdings,properties,worksheets,events,trust,cash,accrual,history]=await Promise.all([
    summary(scope,{year}),
    q(`SELECT o.id,o.property_id,o.contact_id,o.company_id,COALESCE(c.name,co.name) name
      FROM pm_ownerships o LEFT JOIN crm_contacts c ON c.workspace_id=o.workspace_id AND c.project_id=o.project_id AND c.id=o.contact_id
      LEFT JOIN crm_companies co ON co.workspace_id=o.workspace_id AND co.project_id=o.project_id AND co.id=o.company_id
      WHERE o.workspace_id=? AND o.project_id=? ORDER BY o.id`,ids),
    q('SELECT id,name,archived_at FROM pm_properties WHERE workspace_id=? AND project_id=? ORDER BY name,id',ids),
    q(`SELECT s.id,s.property_id,s.rent_collected_cents,s.statement_json,s.period_start,s.period_end,d.allocation_json
      FROM pm_owner_statements s LEFT JOIN pm_owner_distributions d ON d.workspace_id=s.workspace_id AND d.project_id=s.project_id
        AND d.property_id=s.property_id AND d.statement_id=s.id
      WHERE s.workspace_id=? AND s.project_id=? AND s.period_end BETWEEN ? AND ? ORDER BY s.id`,range),
    q(`SELECT e.id,e.statement_id,e.property_id,e.kind,e.ownership_id,e.amount_cents,e.journal_id,
        j.id verified,j.entry_date FROM pm_distribution_events e
      LEFT JOIN books_journal j ON j.workspace_id=e.workspace_id AND j.project_id=e.project_id AND j.id=e.journal_id
        AND j.reversal_of_id=0 AND j.locked=0 AND NOT EXISTS (SELECT 1 FROM books_journal r WHERE
          r.workspace_id=j.workspace_id AND r.project_id=j.project_id AND r.reversal_of_id=j.id)
      WHERE e.workspace_id=? AND e.project_id=? AND e.occurred_on BETWEEN ? AND ? AND e.reversal_of=0
        AND NOT EXISTS (SELECT 1 FROM pm_distribution_events x WHERE x.workspace_id=e.workspace_id AND x.project_id=e.project_id
          AND x.statement_id=e.statement_id AND x.property_id=e.property_id AND x.reversal_of=e.id)
      ORDER BY e.id`,range),
    q(`SELECT t.id,t.property_id,t.beneficiary,t.amount_cents,r.id cleared FROM pm_trust_allocations t
      LEFT JOIN books_bank_accounts b ON b.workspace_id=t.workspace_id AND b.project_id=t.project_id AND b.id=t.bank_account_id
      LEFT JOIN books_journal_lines l ON l.workspace_id=t.workspace_id AND l.project_id=t.project_id
        AND l.account_id=b.account_id AND l.id=t.line_id AND l.basis IN ('cash','both')
      LEFT JOIN books_journal j ON j.workspace_id=t.workspace_id AND j.project_id=t.project_id AND j.id=l.journal_id
        AND j.entry_date=t.effective_on
      LEFT JOIN books_reconciliations r ON r.workspace_id=t.workspace_id AND r.project_id=t.project_id AND r.bank_account_id=b.id
        AND r.id=l.cleared_reconciliation_id AND r.status='finished' AND j.id IS NOT NULL AND r.difference_cents=0
      WHERE t.workspace_id=? AND t.project_id=? AND t.effective_on BETWEEN ? AND ? AND t.line_id>0 AND t.reversal_of=0
        AND NOT EXISTS (SELECT 1 FROM pm_trust_allocations x WHERE x.workspace_id=t.workspace_id AND x.project_id=t.project_id
          AND x.bank_account_id=t.bank_account_id AND x.reversal_of=t.id)
      ORDER BY t.id`,range),
    sums(scope,{basis:'cash',from,to}),sums(scope,{basis:'accrual',from,to}),
    q(`SELECT id,recipient_key,state,form_kind,amount_cents,office_reference,source_digest,created_by,created_at FROM pm_year_end_reviews
      WHERE workspace_id=? AND project_id=? AND report_year=? ORDER BY id DESC`,[...ids,year]),
  ]);
  return {vendors,holdings,properties,worksheets,events,trust,cash,accrual,history};
}

function portfolio(sources){
  const properties=new Map(sources.properties.map(p=>[p.id,{id:p.id,name:p.name,archived:!!p.archived_at,...rowTotals(),
    months:0,unapproved:0,fees:0,linked:0,unknown:0,deposits:0}]));
  const owners=new Map(),holdings=new Map(sources.holdings.map(o=>[o.id,o]));
  const addTo=(property,ownership,field,amount,source)=>{
    property[field]=add(property[field],amount);
    const o=holdings.get(ownership);
    if(!o || o.property_id!==property.id || !o.name){property.unknown++;return;}
    const key=o.contact_id?'owner-'+o.contact_id:'company-'+o.company_id;
    if(!owners.has(key)) owners.set(key,{key,name:o.name,...rowTotals(),properties:new Set(),sources:[]});
    const owner=owners.get(key);
    owner.properties.add(property.name);
    owner.sources.push(source);
    owner[field]=add(owner[field],amount);
  };
  const fees=new Map(sources.events.filter(e=>e.kind==='link').map(e=>[e.statement_id,e]));
  for(const s of sources.worksheets){
    const p=properties.get(s.property_id);
    if(!p) continue;
    if(!s.allocation_json){p.unapproved++; continue;}
    const plan=JSON.parse(s.allocation_json);
    const field=JSON.parse(s.statement_json).rent_source==='recorded'?'recorded':'manual';
    const link=fees.get(s.id);
    p.months++;
    p.fees=add(p.fees,plan.fees);
    // Links are created only after the two posted lines pass verifyJournal.
    // The journal itself is immutable. A subsequent reversal removes the tie.
    if(link?.verified && link.amount_cents===plan.fees && link.property_id===p.id &&
        fmtDate(link.entry_date)>=fmtDate(s.period_start) && fmtDate(link.entry_date)<=fmtDate(s.period_end))
      p.linked=add(p.linked,plan.fees);
    for(const o of apportion(cents(s.rent_collected_cents),plan.owners)) addTo(p,o.id,field,o.share,'rent-'+s.id);
    for(const o of plan.owners){
      addTo(p,o.id,'allocated',o.share,'allocation-'+s.id);
      addTo(p,o.id,'prior',o.paid,'prior-'+s.id);
    }
  }
  for(const e of sources.events){
    const p=properties.get(e.property_id);
    if(p && (e.kind==='draw'||e.kind==='contribution')) addTo(p,e.ownership_id,e.kind==='draw'?'draws':'contributions',e.amount_cents,'event-'+e.id);
  }
  for(const t of sources.trust){
    const p=properties.get(t.property_id);
    if(!p) continue;
    const owner=/^owner-([1-9]\d*)$/.exec(t.beneficiary);
    if(!owner){
      p.deposits=add(p.deposits,t.amount_cents);
      if(!t.cleared) p.unconfirmed++;
    } else {
      const field=t.amount_cents<0?'outgoing':'incoming';
      addTo(p,Number(owner[1]),field,Math.abs(t.amount_cents),'trust-'+t.id);
      if(!t.cleared) addTo(p,Number(owner[1]),'unconfirmed',1,'unconfirmed-'+t.id);
    }
  }
  const attention=row=>[
    row.manual?'Check manual rent':null,row.unconfirmed?'Check uncleared trust items':null,
    row.outgoing!==add(row.draws,row.prior)?'Compare outflows with draws':null,
  ].filter(Boolean);
  const list=[...properties.values()];
  for(const p of list) p.flags=[...attention(p),!p.months?'No approved months':null,
    p.unapproved?'Review remaining worksheets':null,p.fees!==p.linked?'Check fee evidence':null,p.unknown?'Missing ownership record':null].filter(Boolean);
  const recipients=[...owners.values()].map(o=>({...o,kind:'owner',properties:[...o.properties],flags:attention(o)}));
  return {properties:list,owners:recipients};
}

export async function yearEnd(scope,value){
  const current=Number(businessDay().date.slice(0,4));
  if(value!==undefined && (typeof value!=='string'||!/^\d{4}$/.test(value))) fail(400,'Choose a reporting year.');
  const year=value?yearIn(value):current;
  if(year>current) fail(400,'Choose this year or an earlier year.');
  const [sources,coverage]=await Promise.all([annualSources(scope,year),bankCoverage(scope,year)]);
  const {owners,properties}=portfolio(sources);
  const {threshold,live}=sources.vendors;
  const vendors=[...sources.vendors.rows,...sources.vendors.untracked].map(v=>{
    const tracked=Object.hasOwn(v,'w9');
    return {key:'vendor-'+v.vendor_id,kind:'vendor',id:v.vendor_id,name:v.name,paid:cents(v.paid_cents),card:cents(v.card_cents),
      payments:v.payments,tracked,threshold:threshold.cents,confirmed:threshold.confirmed,reportable:v.reportable,
      flags:[!tracked?'Check tracking':null,tracked && !v.w9?'Check W-9':null,!threshold.confirmed?'Verify threshold':null].filter(Boolean)};
  });
  const recipients=[...owners,...vendors];
  // Keep prior office decisions accessible when a previously tracked record drops out.
  for(const row of sources.history) if(!recipients.some(r=>r.key===row.recipient_key))
    recipients.push({kind:'missing',key:row.recipient_key,name:'Source no longer listed',flags:['Check source records']});
  for(const row of recipients){
    const evidence={...row};
    const hash=digest(evidence);
    const history=sources.history.filter(r=>r.recipient_key===row.key).map(h=>({...h,date:fmtDate(h.created_at)}));
    const last=history[0];
    const changed=!!last && last.source_digest!==hash;
    const permitted=actions[last?.state||'new'].filter(a=>!changed || ['review','correction','exempt'].includes(a));
    const stamp=digest([scope.workspaceId,scope.projectId,scope.userId,year,row.key,hash,last?.id||0]);
    Object.assign(row,{hash,stamp,evidence,history,last,changed,permitted});
  }
  const books=['cash','accrual'].map(basis=>({basis,debit:sum(sources[basis],'dr'),credit:sum(sources[basis],'cr')}));
  return {year,current,properties,owners,vendors,recipients,threshold,live,books,coverage,
    fees:sum(properties,'fees'),linked:sum(properties,'linked'),missing:recipients.filter(r=>r.kind==='missing')};
}

export async function recordYearEnd(scope,report,input){
  const row=report.recipients.find(r=>r.key===input.recipient);
  if(!row) fail(404,'Recipient not found.');
  if(input.stamp!==row.stamp) fail(409,'Figures or status changed. Review the latest record.');
  if(!row.permitted.includes(input.action)) fail(409,'Choose a valid next step for this record.');
  if(input.confirm!=='1') fail(400,'Verify the amount and external evidence first.');
  if(typeof input.reference!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{2,35}$/.test(input.reference)||
      input.reference.replace(/\D/g,'').length>6) fail(400,'Use a short office code starting with a letter and containing at most six digits. Leave out tax identifiers.');
  const decision=['review','correction','exempt'].includes(input.action);
  const form=input.action==='exempt'?'none':decision?input.form:row.last.form_kind;
  const amount=input.action==='exempt'?0:decision?parseAmount(input.amount,'the externally verified amount'):cents(row.last.amount_cents);
  if(typeof form!=='string' || !Object.hasOwn(forms,form) || (form==='none' && input.action!=='exempt'))
    fail(400,'Choose the verified form type.');
  const args=[scope.workspaceId,scope.projectId,report.year,row.key];
  return txRetry(async db=>{
    let result;
    try{
      result=await db.run(`INSERT INTO pm_year_end_reviews
        (workspace_id,project_id,report_year,recipient_key,previous_id,state,form_kind,amount_cents,office_reference,source_digest,evidence_json,created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [...args,row.last?.id||0,input.action,form,amount,input.reference,row.hash,JSON.stringify(row.evidence),scope.userId]);
    }catch(e){
      if(e.code==='ER_DUP_ENTRY') fail(409,'Another reviewer updated this recipient. Review the current status.');
      throw e;
    }
    await activity(db,scope,'pm.yearend.'+input.action,result.insertId,'External tax review milestone recorded');
  });
}

export function yearEndCsv(report){
  const labels=['Year','Type','Name','Recorded rent USD','Manual rent USD','Prior payments USD','Later draws USD','Contributions USD',
    'Trust receipts USD','Trust outflows USD','Planned fees USD','Linked fees USD','Vendor paid USD','Card excluded USD',
    'Review status','Office reference','Form','Verified amount USD','Exceptions'];
  const rows=[...report.properties.map(p=>({...p,kind:'property'})),...report.recipients].map(r=>
    [report.year,r.kind,r.name,dollars(r.recorded),dollars(r.manual),dollars(r.prior),dollars(r.draws),dollars(r.contributions),
      dollars(r.incoming),dollars(r.outgoing),dollars(r.fees),dollars(r.linked),dollars(r.paid),dollars(r.card),
      r.last?states[r.last.state]:'',r.last?.office_reference,r.last?forms[r.last.form_kind]:'',dollars(r.last?.amount_cents),
      [...r.flags,...(r.changed?['Figures changed']:[])].join(' / ')]);
  rows.unshift([report.year,'book','Business book','','','','','','','',dollars(report.fees),dollars(report.linked)]);
  return toCsv(labels.map((label,key)=>({key,label})),rows);
}
