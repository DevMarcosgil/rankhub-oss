import {randomUUID} from 'node:crypto';
import {q} from '../db.js';
import {txRetry,activity,fail} from '../crm/store.js';
import {writeLog,businessDay,centsOf,fmtDate} from '../field/store.js';
import {validId} from './operations-access.js';
import {requirePropertyAccess,propertyFilterSql} from './access.js';
import {newRentalContact,rentalContact} from './contacts.js';
import {roles,kinds,choices,stages,rollCall,isFinancial,hasLot,required,duesDates} from './association-rules.js';

const scoped='workspace_id=? AND project_id=? AND property_id=?';
const live="workspace_id=? AND project_id=? AND kind='association' AND archived_at IS NULL AND status<>'inactive'";
const scopeKeys=(scope,pid)=>[scope.workspaceId,scope.projectId,pid];
const id=value=>{
  if(!validId(value)) fail(400,'Choose a record from the list.');
  return Number(value);
};
const option=(value,list)=>{
  if(typeof value!=='string'||!Object.hasOwn(list,value)) fail(400,'Choose one of the available options.');
  return value;
};
const dollars=value=>{
  const amount=centsOf(required(value,'Amount',20));
  if(!amount||amount>1000000000) fail(400,'Choose an amount from $0.01 to $10 million.');
  return amount;
};
const activeOwners=members=>members.filter(m=>m.panel==='owners'&&!m.ended_at);
const event=async({db,keys,actor},caseId,name,note)=>db.run(`INSERT INTO pm_association_events
  (workspace_id,project_id,property_id,case_id,actor_id,event_name,note,created_at)
  VALUES (?,?,?,?,?,?,?,NOW(3))`,[...keys,caseId,actor,name,note]);

export async function associations(scope){
  const vis=await propertyFilterSql(scope,'id');
  return q(`SELECT id,name FROM pm_properties WHERE ${live}${vis.sql} ORDER BY name,id`,[scope.workspaceId,scope.projectId,...vis.args]);
}

async function changeMember(ctx,input){
  const {db,scope,keys,actor}=ctx;
  if(input.action==='retire'){
    if(input.confirm!=='1') fail(400,'Confirm the end of this assignment.');
    const result=await db.run(`UPDATE pm_association_members SET active_slot=-id,ended_at=NOW(3),ended_by=?
      WHERE ${scoped} AND id=? AND ended_at IS NULL`,[actor,...keys,id(input.member)]);
    if(!result.affectedRows) fail(404,'Active member not found.');
    return {tab:'members'};
  }
  const role=option(input.role,roles);
  const panel=role==='owner'?'owners':role==='reviewer'?'committee':'board';
  const unit=role==='owner'?id(input.unit):null;
  if(unit&&!await db.get(`SELECT id FROM pm_units WHERE ${scoped} AND id=? FOR UPDATE`,[...keys,unit])) fail(404,'Lot not found.');
  if(input.contact&&input.new_contact_name) fail(400,'Choose an existing contact or enter a new name.');
  const person=input.contact?await rentalContact(db,scope,id(input.contact)):await newRentalContact(db,scope,input);
  if(!person) fail(400,'Choose a person or enter their name.');
  await db.run(`INSERT INTO pm_association_members
    (workspace_id,project_id,property_id,unit_id,contact_id,member_name,member_role,panel,active_slot,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,NOW(3))`,[...keys,unit,person.id,person.name,role,panel,unit??person.id,actor]);
  return {tab:'members'};
}

// Freeze the panel as voting opens. Replacements cannot inherit a former member's vote.
async function seatPanel(ctx,item,panel){
  const {db,keys,members}=ctx;
  const voters=members.filter(m=>m.panel===panel&&!m.ended_at);
  if(!voters.length) fail(409,'Add voters to this panel in Members before starting a review.');
  await db.run(`INSERT INTO pm_association_ballots (workspace_id,project_id,property_id,case_id,member_id) VALUES ?`,
    [voters.map(m=>[...keys,item,m.id])]);
}

async function openCase(ctx,input){
  const {db,keys,members,actor}=ctx;
  const kind=option(input.kind,kinds);
  const token=required(input.token,'Form',36);
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)) fail(400,'Reload the form and try again.');
  const panel=kind==='architecture'?option(input.panel??'board',{board:1,committee:1}):'board';
  const dates=duesDates(input.due,kind==='dues'?input.cycles:1);
  const amount=isFinancial(kind)?dollars(input.amount):null;
  let owners=[];
  if(hasLot(kind)){
    const owner=activeOwners(members).find(m=>m.id===id(input.member));
    if(!owner) fail(404,'Active owner not found.');
    owners=[owner.id];
  }
  if(amount){
    owners=activeOwners(members).map(m=>m.id);
    if(!owners.length) fail(409,'Add billing owners before proposing charges.');
  }
  const status=kind==='violation'?'reported':'review';
  const result=await db.run(`INSERT INTO pm_association_cases
    (workspace_id,project_id,property_id,token,kind,title,description,due_on,amount_cents,cycles,owner_ids,panel,status,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW(3))`,
    [...keys,token,kind,required(input.title,'Title',160),required(input.description,'Details',3000),dates[0],amount,
      dates.length,JSON.stringify(owners),panel,status,actor]);
  const item=result.insertId;
  if(status==='review') await seatPanel(ctx,item,panel);
  await event(ctx,item,'Opened',kinds[kind]);
  return {item};
}

async function schedule(ctx,row){
  const {db,keys,members}=ctx;
  const owners=activeOwners(members);
  if(JSON.stringify(owners.map(m=>m.id))!==row.owner_ids)
    fail(409,'The owner list changed. Withdraw this proposal and start another with the current roster.');
  const dates=duesDates(fmtDate(row.due_on),row.cycles);
  // Dues can only cover one charge per lot per calendar month. Different approved special assessments may overlap.
  const slot=row.kind==='dues'?0:row.id;
  await db.run(`INSERT INTO pm_association_charges
    (workspace_id,project_id,property_id,unit_id,member_id,case_id,billing_slot,period_key,due_on,amount_cents)
    VALUES ?`,[owners.flatMap(m=>dates.map(date=>[...keys,m.unit_id,m.id,row.id,slot,date.slice(0,7),date,row.amount_cents]))]);
}

async function review(ctx,input){
  const {db,keys,actor,members}=ctx;
  const item=id(input.item);
  const row=await db.get(`SELECT * FROM pm_association_cases WHERE ${scoped} AND id=? FOR UPDATE`,[...keys,item]);
  if(!row) fail(404,'Case not found.');
  const action=input.action;
  const note=required(input.note,'Record or reason');
  let next;
  if(action==='reopen'&&row.status==='no_quorum'){
    const renewed=await db.run(`INSERT INTO pm_association_cases
      (workspace_id,project_id,property_id,token,kind,title,description,due_on,amount_cents,cycles,owner_ids,panel,status,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW(3))`,
      [...keys,randomUUID(),row.kind,row.title,row.description,fmtDate(row.due_on),row.amount_cents,row.cycles,row.owner_ids,row.panel,'review',actor]);
    const newItem=renewed.insertId;
    await seatPanel(ctx,newItem,row.panel);
    await db.run(`UPDATE pm_association_cases SET status='reopened' WHERE ${scoped} AND id=?`,[...keys,item]);
    await event(ctx,item,'Rescheduled','New roll call in Case #'+newItem+' · '+note);
    await event(ctx,newItem,'Second hearing','Case #'+item+' lacked quorum · '+note);
    return {item:newItem};
  }
  if(row.status==='review'&&action==='vote'){
    const voter=id(input.voter);
    const member=members.find(m=>m.id===voter);
    const choice=option(input.choice,choices);
    if(!member) fail(404,'Voter not found.');
    if(member.ended_at&&choice!=='absent') fail(409,'A former voter can only be marked absent.');
    const result=await db.run(`UPDATE pm_association_ballots SET choice=?,recorded_by=?,recorded_at=NOW(3)
      WHERE ${scoped} AND case_id=? AND member_id=? AND choice IS NULL`,[choice,actor,...keys,item,voter]);
    if(!result.affectedRows){
      if(member.panel!==row.panel) fail(404,'Voter not found.');
      fail(409,'This seat is unavailable or its vote was recorded. Reload the review.');
    }
    await event(ctx,item,'Vote recorded',member.member_name+' · '+choices[choice]+' · '+note);
    return {item};
  }
  if(row.status==='review'&&action==='close'){
    if(input.confirm!=='1') fail(400,'Verify the minutes and decision before closing.');
    const ballots=await db.all(`SELECT choice FROM pm_association_ballots WHERE ${scoped} AND case_id=? FOR UPDATE`,[...keys,item]);
    next=rollCall(ballots).outcome;
    if(!next) fail(409,'Record every seat, including absences, before closing.');
    if(row.kind==='violation'&&next!=='no_quorum') next=next==='approved'?'upheld':'dismissed';
    if(next==='approved'&&isFinancial(row.kind)) await schedule(ctx,row);
  } else if(action==='withdraw'&&['review','reported','notified','no_quorum'].includes(row.status)) next='withdrawn';
  else if(row.kind==='violation'){
    if(action==='notice'&&row.status==='reported') next='notified';
    if(action==='hearing'&&row.status==='notified'){
      await seatPanel(ctx,item,row.panel);
      next='review';
    }
    if(action==='cure'&&['reported','notified','upheld'].includes(row.status)) next='cured';
  }
  if(!next) fail(409,'This step is unavailable. Reload the current status.');
  await db.run(`UPDATE pm_association_cases SET status=? WHERE ${scoped} AND id=?`,[next,...keys,item]);
  await event(ctx,item,stages[next],note);
  return {item};
}

async function receipts(ctx,input){
  const {db,keys,actor}=ctx;
  if(input.action==='reverse'){
    const receipt=id(input.receipt);
    const note=required(input.note,'Reason for reversal');
    const result=await db.run(`UPDATE pm_association_receipts SET reversed_at=NOW(3),reversed_by=?,reversal_reason=?
      WHERE ${scoped} AND id=? AND reversed_at IS NULL`,[actor,note,...keys,receipt]);
    if(!result.affectedRows) fail(409,'This receipt is unavailable or has already been reversed.');
  } else {
    const charge=id(input.charge);
    const current=await db.get(`SELECT amount_cents FROM pm_association_charges WHERE ${scoped} AND id=? FOR UPDATE`,[...keys,charge]);
    if(!current) fail(404,'Charge not found.');
    const paid=await db.get(`SELECT SUM(amount_cents) total FROM pm_association_receipts
      WHERE ${scoped} AND charge_id=? AND reversed_at IS NULL`,[...keys,charge]);
    const amount=dollars(input.amount);
    const received=duesDates(input.received,1)[0];
    if(received>businessDay().date) fail(400,'A receipt cannot be in the future.');
    if(amount>current.amount_cents-Number(paid.total)) fail(409,'This amount exceeds the remaining balance. Refresh to check recent receipts.');
    await db.run(`INSERT INTO pm_association_receipts
      (workspace_id,project_id,property_id,charge_id,receipt_ref,received_on,amount_cents,recorded_by,recorded_at)
      VALUES (?,?,?,?,?,?,?,?,NOW(3))`,[...keys,charge,required(input.reference,'Unique receipt reference',100),received,amount,actor]);
  }
  return {tab:'balances'};
}

export async function updateAssociation(scope,input){
  const pid=id(input.property);
  await requirePropertyAccess(scope,pid);
  const keys=scopeKeys(scope,pid);
  const action=option(input.action,{add:1,retire:1,open:1,reopen:1,withdraw:1,notice:1,hearing:1,cure:1,vote:1,close:1,pay:1,reverse:1});
  try{
    return await txRetry(async db=>{
      const property=await db.get(`SELECT id FROM pm_properties WHERE ${live} AND id=? FOR UPDATE`,keys);
      if(!property) fail(404,'Association not found.');
      const members=await db.all(`SELECT * FROM pm_association_members WHERE ${scoped} ORDER BY id FOR UPDATE`,keys);
      const ctx={db,keys,scope,members,actor:scope.userId};
      const execute=action==='add'||action==='retire'?changeMember:action==='open'?openCase:
        action==='pay'||action==='reverse'?receipts:review;
      const result=await execute(ctx,input);
      await writeLog(db,scope,null,'property','Association record updated.');
      await activity(db,scope,'pm.association.'+action,pid,'Association record updated.');
      return result;
    });
  }catch(e){
    if(e.errno!==1062) throw e;
    const messages={add:'That lot or panel seat is already assigned.',open:'This proposal has already been saved.',
      pay:'This receipt reference is already recorded.',close:'Monthly dues have already been approved for one of these lots and months.'};
    fail(409,messages[action]||'Already recorded. Reload this page.');
  }
}

// Read owners, ballots, cases and balances from one snapshot, including during a concurrent board decision.
export async function associationData(scope,pid,input){
  await requirePropertyAccess(scope,pid);
  return txRetry(db=>readSnapshot(db,scopeKeys(scope,pid),input));
}

async function readSnapshot(db,keys,input){
  const active=await db.get(`SELECT id FROM pm_properties WHERE ${live} AND id=?`,keys);
  if(!active) fail(404,'Association not found.');
  const today=businessDay().date;
  const units=await db.all(`SELECT id,label FROM pm_units WHERE ${scoped} ORDER BY label,id`,keys);
  const labels=new Map(units.map(u=>[u.id,u.label]));
  const people=await db.all(`SELECT * FROM pm_association_members WHERE ${scoped} ORDER BY id`,keys);
  const members=new Map(people.map(m=>[m.id,{...m,lot:labels.get(m.unit_id)}]));
  const owners=activeOwners([...members.values()]);
  const data={today,units,members,owners,seats:[...members.values()].filter(m=>!m.ended_at&&m.panel!=='owners')};
  if(input.item!==undefined){
    const key=[...keys,id(input.item)];
    const row=await db.all(`SELECT * FROM pm_association_cases WHERE ${scoped} AND id=?`,key);
    const item=row[0];
    if(!item) fail(404,'Case not found.');
    item.due=fmtDate(item.due_on);
    item.owners=JSON.parse(item.owner_ids).map(n=>members.get(n));
    item.dates=duesDates(item.due,item.cycles);
    const ballots=await db.all(`SELECT * FROM pm_association_ballots WHERE ${scoped} AND case_id=? ORDER BY id`,key);
    const events=await db.all(`SELECT * FROM pm_association_events WHERE ${scoped} AND case_id=? ORDER BY id`,key);
    return {...data,tab:'detail',item,events,ballots,tally:rollCall(ballots),letter:input.letter==='1'&&item.kind==='violation'};
  }
  const tab=option(input.tab??'cases',{members:1,cases:1,balances:1});
  if(tab==='members') return {...data,tab};
  if(tab==='balances'){
    const charges=await db.all(`SELECT * FROM pm_association_charges WHERE ${scoped} ORDER BY due_on,id`,keys);
    const receipts=await db.all(`SELECT * FROM pm_association_receipts WHERE ${scoped} ORDER BY id`,keys);
    const byCharge=new Map(charges.map(c=>[c.id,c]));
    let outstanding=0,late=0;
    for(const c of charges){
      c.receipts=[];
      c.balance=Number(c.amount_cents);
      c.due=fmtDate(c.due_on);
    }
    for(const r of receipts){
      const c=byCharge.get(r.charge_id);
      c.receipts.push(r);
      if(!r.reversed_at) c.balance-=Number(r.amount_cents);
    }
    for(const c of charges){
      outstanding+=c.balance;
      if(c.due<today) late+=c.balance;
    }
    const lot=input.lot?id(input.lot):null;
    const filter=option(input.filter??'all',{all:1,unpaid:1,late:1,paid:1});
    const pageNumber=id(input.page??1);
    const selected=charges.filter(c=>(!lot||c.unit_id===lot)&&(filter==='all'||(filter==='paid'?!c.balance:c.balance&&(filter==='unpaid'||c.due<today))));
    return {...data,tab,charges,outstanding,late,lot,filter,pageNumber,matches:selected.length,visible:selected.slice((pageNumber-1)*40,pageNumber*40)};
  }
  const rows=await db.all(`SELECT id,kind,title,status,due_on,owner_ids FROM pm_association_cases WHERE ${scoped}
    ORDER BY due_on,id`,keys);
  const open=[],closed=[];
  for(const row of rows){
    row.due=fmtDate(row.due_on);
    row.member=hasLot(row.kind)?members.get(JSON.parse(row.owner_ids)[0]):null;
    (['review','reported','notified','upheld','no_quorum'].includes(row.status)?open:closed).push(row);
  }
  return {...data,tab,open,closed:closed.reverse()};
}
