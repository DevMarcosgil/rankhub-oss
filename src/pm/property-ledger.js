import {createHash} from 'node:crypto';
import {activity,fail,str,txRetry} from '../crm/store.js';
import {businessDay,fmtDate} from '../field/store.js';
import {settingsOf} from '../books/ledger.js';
import {seal,unseal} from '../vault.js';
import {validId} from './operations-access.js';
import {orgDate} from './organizer.js';
import {mountWorkspace} from './workspace.js';
import {groupEntries,dimensions,totalLines,ledgerCsv} from './property-ledger-model.js';

const ids=s=>[s.workspaceId,s.projectId];
const hash=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
const stale=()=>fail(409,'These details changed. Open the entry and preview the allocation again.');
const canUse=({rights,grants,financial,req})=>rights.admin&&financial&&rights.saveStatement&&req.auth.user.role==='owner'&&
  ['books.view','books.edit','books.close'].every(key=>grants.has(key))&&!grants.has('properties.assigned_only');
function bookKey(value){
  if(value==='0'||validId(value)) return Number(value);
  fail(400,'Choose a book for every line.');
}
function range(input){
  const today=businessDay().date;
  const from=orgDate(input.from??today.slice(0,4)+'-01-01');
  const to=orgDate(input.to??today);
  if(from>to||Date.parse(to)-Date.parse(from)>366*86400000)fail(400,'Choose dates in order within one year.');
  const basis=input.basis??'cash';
  if(!['cash','accrual'].includes(basis))fail(400,'Choose cash or accrual.');
  const book=input.book==='unassigned'?null:input.book===undefined||input.book==='all'?'all':bookKey(input.book);
  const journal=input.journal===undefined?null:validId(input.journal)?Number(input.journal):fail(404,'Entry not found.');
  const page=input.page===undefined?1:validId(input.page)&&Number(input.page)<=10000?Number(input.page):fail(400,'Choose a valid page.');
  return {from,to,basis,book,journal,page};
}

const lines=`SELECT j.id,j.reversal_of_id original,DATE_FORMAT(j.entry_date,'%Y-%m-%d') day,j.source_kind kind,
  l.id line,l.account_id account,l.debit_cents debit,l.credit_cents credit,l.basis,a.name,a.number,
  h.revision,d.property_id
  FROM books_journal j
  LEFT JOIN books_journal_lines l ON l.workspace_id=j.workspace_id AND l.project_id=j.project_id AND l.journal_id=j.id
  LEFT JOIN books_accounts a ON a.workspace_id=j.workspace_id AND a.project_id=j.project_id AND a.id=l.account_id
  LEFT JOIN pm_ledger_reviews h ON h.workspace_id=j.workspace_id AND h.project_id=j.project_id AND h.journal_id=j.id
    AND h.revision=(SELECT MAX(rev.revision) FROM pm_ledger_reviews rev
      WHERE rev.workspace_id=j.workspace_id AND rev.project_id=j.project_id AND rev.journal_id=j.id)
  LEFT JOIN pm_ledger_dimensions d ON d.workspace_id=j.workspace_id AND d.project_id=j.project_id AND d.review_id=h.id AND d.line_id=l.id
  WHERE j.workspace_id=? AND j.project_id=?`;

async function readReport(db,s,r,names){
  const rows=await db.all(lines+' AND j.entry_date BETWEEN ? AND ? ORDER BY j.entry_date DESC,j.id DESC,l.id LIMIT 20001',
    [...ids(s),r.from,r.to]);
  if(rows.length>20000)fail(422,'Over 20,000 lines in this period. Select a shorter date range.');
  const entries=groupEntries(rows);
  const missing=[...new Set([...entries.values()].filter(e=>e.original&&!entries.has(e.original)).map(e=>e.original))];
  const outside=missing.length?groupEntries(await db.all(lines+' AND j.id IN (?) ORDER BY j.id,l.id',[...ids(s),missing])):new Map();
  const results=[],queue=[];
  let unassigned=0;
  for(const item of entries.values()){
    const original=item.original?(entries.get(item.original)||outside.get(item.original)):null;
    const resolved=dimensions(item,r.basis,names,original);
    if(!resolved.length)continue;
    const revision=original?.revision??item.revision;
    if(!revision)unassigned++;
    const visible=resolved.filter(row=>r.book==='all'?!row.generated:row.book===r.book);
    if(!visible.length)continue;
    const summary=totalLines(visible);
    queue.push({id:item.id,root:item.root,sourceDay:original?.day||item.day,day:item.day,kind:item.kind,
      original:item.original,revision,amount:summary.debit});
    results.push(...visible);
  }
  return {...totalLines(results),unassigned,count:queue.length,rows:results,queue:queue.slice((r.page-1)*40,r.page*40)};
}

async function review(db,s,input,journal,closing,props,names,post){
  const key=[...ids(s),journal];
  if(post){
    if(!['preview','approve'].includes(input.action))fail(400,'Choose a review action.');
    // Serialize approvals on the source. A correction always appends a review.
    const exists=await db.get('SELECT id FROM books_journal WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',key);
    if(!exists)fail(404,'Entry not found.');
  }
  const data=await db.all(lines+' AND j.id=? ORDER BY l.id'+(post?' FOR UPDATE':''),key);
  const entry=groupEntries(data).get(journal);
  if(!entry||entry.original)fail(404,'Choose the original entry.');
  const history=await db.all(`SELECT id,revision,reason,assigned_by,created_at FROM pm_ledger_reviews
    WHERE workspace_id=? AND project_id=? AND journal_id=? ORDER BY revision DESC LIMIT 25`,key);
  const closed=!!closing&&entry.day<=closing;
  const canEdit=!closed&&entry.lines.length<=150;
  const stamp=hash([key,entry,closing]);
  const result={entry,history,closed,canEdit,stamp,preview:null};
  if(!post)return result;
  if(!canEdit)fail(409,closed?'This accounting period is closed.':'This entry is too large for manual assignment.');
  if(input.stamp!==stamp)stale();
  const reason=str(input.reason,{min:3,max:220,label:'Reason'});
  const active=new Set([0,...props.filter(p=>!p.archived_at).map(p=>p.id)]);
  if(Object.keys(input).filter(k=>k.startsWith('line_')).length!==entry.lines.length)stale();
  const proposed=entry.lines.map(line=>{
    const book=bookKey(input['line_'+line.line]);
    if(!active.has(book)&&line.book!==book)fail(404,'Property not found.');
    return {...line,book};
  });
  const revision=entry.revision+1;
  const next={...entry,lines:proposed,revision};
  const digest=hash([stamp,reason,proposed,[...names]]);
  const binding='pm-ledger:'+key.join(':')+':'+s.userId;
  const previews=['cash','accrual'].map(basis=>{
    const items=dimensions(next,basis,names);
    const groups=[...new Set(items.map(row=>row.book))].map(book=>{
      const rows=items.filter(row=>row.book===book);
      return {name:names.get(book),rows,...totalLines(rows)};
    });
    return {basis,groups};
  });
  if(input.action==='preview'){
    const token=JSON.stringify(seal({digest,end:Date.now()+900000},binding));
    return {...result,preview:{proposed,previews,token,reason}};
  }
  if(input.confirm!=='yes')fail(400,'Confirm the allocation before saving.');
  let ticket;
  try{ticket=unseal(input.token,binding);}catch{stale();}
  if(!ticket||ticket.digest!==digest||ticket.end<Date.now())stale();
  if(proposed.every((v,i)=>v.book===entry.lines[i].book))fail(409,'No changes to save.');
  const row=await db.run(`INSERT INTO pm_ledger_reviews (workspace_id,project_id,journal_id,revision,reason,assigned_by)
    VALUES (?,?,?,?,?,?)`,[...key,revision,reason,s.userId]);
  await db.run(`INSERT INTO pm_ledger_dimensions (workspace_id,project_id,review_id,line_id,property_id)
    VALUES ?`,[proposed.map(l=>[...ids(s),row.insertId,l.line,l.book])]);
  await activity(db,s,'pm.ledger.assigned',row.insertId,'Journal classification version '+revision);
  return {saved:true};
}

export function mountPropertyLedger(app){
  mountWorkspace(app,{slug:'property-ledger',title:'Property and company books',access:canUse,
    async run({req,post,scope:s,input,base}){
      if(!req.apps.has('books')){
        if(post||input.export||input.journal)fail(403,'Enable Books first.');
        return {ready:false};
      }
      const r=range(req.query);
      if(post&&(!validId(input.journal)||(r.journal&&r.journal!==Number(input.journal))))fail(400,'Choose a single journal entry.');
      const journal=post?Number(input.journal):r.journal;
      const link=base+'&from='+r.from+'&to='+r.to+'&basis='+r.basis+'&book='+(r.book??'unassigned');
      return txRetry(async db=>{
        const cfg=await settingsOf(db,s,{share:post});
        if(!cfg?.backfill_from){
          if(post||input.export||journal)fail(409,'Set up your Books ledger first.');
          return {ready:false};
        }
        const closing=fmtDate(cfg.closing_date);
        const properties=await db.all('SELECT id,name,archived_at FROM pm_properties WHERE workspace_id=? AND project_id=? ORDER BY id'+
          (post?' LOCK IN SHARE MODE':''),ids(s));
        const names=new Map([[null,'Unassigned'],[0,'Management company'],...properties.map(p=>[p.id,p.name+' #'+p.id])]);
        if(r.book!=='all'&&!names.has(r.book))fail(404,'Property not found.');
        const common={ready:true,r,closing,link,properties,names};
        if(journal){
          const detail=await review(db,s,input,journal,closing,properties,names,post);
          return detail.saved?{redirect:link+'&journal='+journal+'#history'}:{...common,detail};
        }
        const report=await readReport(db,s,r,names);
        if(input.export==='csv')return {csv:ledgerCsv(report.rows,r.basis),filename:'property-ledger-'+r.basis+'-'+r.from+'-'+r.to+'.csv'};
        return {...common,detail:null,report};
      });
    }
  });
}
