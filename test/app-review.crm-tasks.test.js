import test, {before, beforeEach, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {dbAvailable,resetTables} from './helpers.js';

const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {createContactTx}=await import('../src/crm/store.js');
const tw=await import('../src/crm/tasks-w12.js');
const tk=await import('../src/crm/tasks-extra.js');

before(async()=>assert.ok(await dbAvailable()));
beforeEach(resetTables);
after(closePool);

async function fixture() {
  const {workspaceId,userId}=await createWorkspaceWithOwner({
    plan:'pro',workspaceName:'Roof test',email:randomUUID()+'@example.com',password:'fixture-only-password',
  });
  const projectId=Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Test','fixture.example')",[workspaceId])).insertId);
  const scope={workspaceId,userId,projectId};
  const contact=await createContactTx(scope,{name:'Casey',email:'casey@example.com'});
  const rows=()=>q('SELECT * FROM crm_tasks WHERE workspace_id=? AND project_id=? ORDER BY id',[workspaceId,projectId]);
  const input={title:'Check the roof',contact_id:contact.id,due_date:'2030-03-12'};
  return {scope,rows,input};
}

test('invalid board or secondary assignment rolls back task, activity and reminder together',async()=>{
  const {scope,rows,input}=await fixture();
  const before=Number((await one('SELECT COUNT(*) n FROM crm_activity WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId])).n);
  await assert.rejects(tw.createTask(scope,{...input,board_status:'done'}),{statusCode:400});
  assert.equal((await rows()).length,0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_activity WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId])).n),before);
  assert.equal(await one("SELECT id FROM jobs WHERE workspace_id=? AND type='crm_followup_due'",[scope.workspaceId]),null);
  const made=await tw.createTask(scope,{...input,description:'<b>Original</b>',board_status:'doing'});
  assert.equal(made.board_status,'doing');
  const other=await fixture();
  await assert.rejects(tw.updateTask(scope,{task_id:made.id,title:'Changed',description:'Changed',assignee_ids:[scope.userId,other.scope.userId]}),{statusCode:400});
  const [row]=await rows();
  assert.equal(row.title,input.title);
  assert.equal(row.description,'<b>Original</b>');
  assert.equal(row.assignee_id,null);
});

test('Done + next rolls back both the completion and its events when the next task is invalid',async()=>{
  const {scope,rows,input}=await fixture();
  const first=await tw.createTask(scope,input);
  await assert.rejects(tk.completeWithNext(scope,{task_id:first.id,next_due_date:'2030-02-31'}),{statusCode:400});
  assert.equal((await rows())[0].completed_at,null);
  assert.equal(await one("SELECT id FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='task.completed'",[scope.workspaceId,scope.projectId]),null);
  const out=await tk.completeWithNext(scope,{task_id:first.id,next_title:'Ask for photos',next_due_date:'2030-03-16'});
  assert.ok(out.next_id);
  assert.ok((await rows())[0].completed_at);
  assert.equal((await rows())[1].title,'Ask for photos');
});

test('a repeated Done + next request cannot create a second successor',async()=>{
  const {scope,rows,input}=await fixture();
  const first=await tw.createTask(scope,input);
  const args={task_id:first.id,next_title:'Order shingles'};
  const results=await Promise.allSettled([tk.completeWithNext(scope,args),tk.completeWithNext(scope,args)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected')?.reason?.statusCode,409);
  assert.equal((await rows()).length,2);
});

test('bulk completion immediately advances recurring tasks once like a single completion',async()=>{
  const {scope,rows,input}=await fixture();
  const a=await tw.createTask(scope,{...input,recur_freq:'weekly'});
  await tw.bulkTasks(scope,{op:'complete',ids:[a.id]});
  const [first,next]=await rows();
  assert.ok(first.completed_at);
  assert.ok(next);
  assert.equal(next.series_id,a.id);
  assert.equal(next.completed_at,null);
  assert.equal((await tk.runTaskRecurrence()).made,0);
});

test('sweep respects a completed chain, edited due dates, and deliberate series deletion',async()=>{
  const {scope,rows,input}=await fixture();
  const a=await tw.createTask(scope,{...input,recur_freq:'weekly'});
  const b=await tk.completeTaskFull(scope,{task_id:a.id});
  const c=await tk.completeTaskFull(scope,{task_id:b.next_id});
  await tw.updateTask(scope,{task_id:c.next_id,title:'Moved check',due_date:'2030-03-28'});
  assert.equal((await tk.runTaskRecurrence()).made,0);
  assert.equal((await rows()).length,3);
  await tw.deleteSeries(scope,{task_id:c.next_id,confirm:'1'},{manager:true});
  assert.equal((await tk.runTaskRecurrence()).made,0);
  assert.equal((await rows()).length,2);
});

test('identically named internal tasks can recur in different projects without suppressing a successor',async()=>{
  const {scope}=await fixture();
  const second={...scope,projectId:Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'North','north.example')",[scope.workspaceId])).insertId)};
  for(const s of [scope,second]) {
    const a=await tw.createTask(s,{title:'Safety meeting',internal:'1',due_date:'2030-03-12',recur_freq:'weekly'});
    const out=await tk.completeTaskFull(s,{task_id:a.id});
    assert.ok(out.next_id);
  }
});
