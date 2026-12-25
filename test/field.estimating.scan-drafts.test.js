// Architectural recovery drafts are not rooms and never contribute to estimates.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { q, one, closePool } from '../src/db.js';
import { createWorkspaceWithOwner } from '../src/auth.js';
import { createJobTx } from '../src/field/store.js';
import * as est from '../src/field/estimating.js';
import { readGla } from '../src/field/estimate-gla.js';
const ok = await dbAvailable();
before(() => assert.ok(ok, 'private test database must be available'));
beforeEach(resetTables);
after(closePool);
const wall = id => ({ id, dims: [4, 2.5, 0.1], t: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 1.25, 0, 1] });
const draft = (id='draft-a') => ({ id, name: 'Kitchen incomplete', scan: { units: 'meters', walls: [wall('north')], doors: [], windows: [], openings: [], objects: [{ category: 'sofa' }] }, status: 'complete' });
async function setup(email='draft@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'long-enough-local-only', workspaceName: 'Draft test' });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId,'Local draft','draft.example']);
  const scope = { workspaceId, userId, projectId: Number(p.insertId), role: 'owner' };
  const job = await createJobTx(scope, { customer_name: 'Synthetic', address: '1 Test Road' });
  const estimate = await est.createEstimate(scope, { job_id: job.id, name: 'Draft', kind: 'structure' });
  return { scope, estimate };
}
async function snapshot(id) {
  return { estimate: await one('SELECT totals,audit,xml_sha256 FROM field_estimates WHERE id=?', [id]), areas: await q('SELECT id,geometry,quantities FROM field_estimate_areas WHERE estimate_id=?', [id]), items: await q('SELECT id,totals FROM field_estimate_items WHERE estimate_id=?', [id]) };
}
const rejects = (fn,status) => assert.rejects(fn,e=>e.statusCode===status);

test('partial scan persists architecture only, stays out of quantities, and normal Save cannot erase or inject drafts', async () => {
  const {scope,estimate:e}=await setup(); const before=await snapshot(e.id);
  const saved=await est.saveScanDraft(scope,{id:e.id,revision:e.revision,draft:draft()});
  assert.equal(saved.revision,e.revision+1); assert.ok(saved.plan_id);
  assert.equal(saved.sketch.data.markups.length,0);
  assert.equal(saved.drafts[0].status,'incomplete');
  assert.deepEqual(saved.drafts[0].scan.walls,[wall('north')]);
  assert.equal(saved.drafts[0].scan.objects,undefined);
  assert.deepEqual(await snapshot(e.id),before,'draft write never recomputes quantities or money');
  assert.equal((await readGla(scope,e.id)).report.total_sf,0,'partial captures contribute no GLA');
  const read=await est.getSketch(scope,{id:e.id,kind:'floor',plan_id:saved.plan_id});
  assert.deepEqual(read.sketch.data.scan_drafts,saved.drafts);
  const normal=await est.saveSketch(scope,{id:e.id,revision:saved.revision,kind:'floor',plan_id:saved.plan_id,data:{markups:[],scan_drafts:[draft('forged')]}});
  assert.deepEqual(normal.sketch.data.scan_drafts,saved.drafts,'only dedicated action mutates draft list');
  const renamed=await est.saveScanDraft(scope,{id:e.id,revision:normal.revision,plan_id:saved.plan_id,draft:{...draft(),name:'Renamed kitchen'}});
  assert.equal(renamed.drafts.length,1); assert.equal(renamed.drafts[0].name,'Renamed kitchen');
  const deleted=await est.deleteScanDraft(scope,{id:e.id,revision:renamed.revision,plan_id:saved.plan_id,draft_id:'draft-a'});
  assert.deepEqual(deleted.drafts,[]);
});

test('stale, locked, read-only and foreign scopes cannot overwrite or remove saved drafts', async () => {
  const {scope,estimate:e}=await setup();const saved=await est.saveScanDraft(scope,{id:e.id,revision:e.revision,draft:draft()});
  await rejects(()=>est.saveScanDraft(scope,{id:e.id,revision:e.revision,plan_id:saved.plan_id,draft:draft('b')}),409);
  await rejects(()=>est.deleteScanDraft(scope,{id:e.id,revision:e.revision,plan_id:saved.plan_id,draft_id:'draft-a'}),409);
  const foreign=await setup('foreign@example.com');
  await rejects(()=>est.saveScanDraft(foreign.scope,{id:e.id,revision:saved.revision,plan_id:saved.plan_id,draft:draft('b')}),404);
  await rejects(()=>est.deleteScanDraft(foreign.scope,{id:e.id,revision:saved.revision,plan_id:saved.plan_id,draft_id:'draft-a'}),404);
  await rejects(()=>est.getSketch(foreign.scope,{id:e.id,kind:'floor',plan_id:saved.plan_id}),404);
  const p=await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[scope.workspaceId,'Other project','other.example']);
  await rejects(()=>est.saveScanDraft({...scope,projectId:Number(p.insertId)},{id:e.id,revision:saved.revision,plan_id:saved.plan_id,draft:draft('b')}),404);
  await q('UPDATE users SET role=? WHERE id=? AND workspace_id=?',['viewer',scope.userId,scope.workspaceId]);
  await rejects(()=>est.saveScanDraft(scope,{id:e.id,revision:saved.revision,draft:draft('b')}),403);
  await rejects(()=>est.deleteScanDraft(scope,{id:e.id,revision:saved.revision,plan_id:saved.plan_id,draft_id:'draft-a'}),403);
  await q('UPDATE users SET role=? WHERE id=? AND workspace_id=?',['owner',scope.userId,scope.workspaceId]);
  await est.setLocked(scope,{id:e.id,revision:saved.revision},true);
  await rejects(()=>est.deleteScanDraft(scope,{id:e.id,revision:saved.revision+1,plan_id:saved.plan_id,draft_id:'draft-a'}),409);
  const read=await est.getSketch(scope,{id:e.id,kind:'floor',plan_id:saved.plan_id});assert.deepEqual(read.sketch.data.scan_drafts,saved.drafts);
});

test('bounded drafts fail atomically without truncating earlier captures or accepting a roof plan', async () => {
  const {scope,estimate:e}=await setup();let revision=e.revision,plan_id;let previous;
  const large={units:'meters',walls:Array.from({length:256},(_,i)=>wall('wall-'+i)),doors:Array.from({length:1024},(_,i)=>wall('door-'+i)),windows:[],openings:[]};
  let rejected=false;
  for(let i=0;i<21;i++){
    try{const r=await est.saveScanDraft(scope,{id:e.id,revision,plan_id,draft:{id:'part-'+i,name:'Separate segment '+i,scan:large}});revision=r.revision;plan_id=r.plan_id;previous=r.sketch.data;}
    catch(error){assert.equal(error.statusCode,400);rejected=true;break;}
  }
  assert.ok(rejected);assert.ok(previous,'valid captures saved before aggregate cap');
  const read=await est.getSketch(scope,{id:e.id,kind:'floor',plan_id});assert.deepEqual(read.sketch.data,previous);
  const roof=await est.addPlan(scope,{id:e.id,revision,kind:'roof',name:'Roof'});
  await rejects(()=>est.saveScanDraft(scope,{id:e.id,revision:roof.revision,plan_id:roof.plan.id,draft:draft()}),400);
});

test('concurrent draft writes cannot lose captures, and drawings/annotations remain independent', async () => {
  const {scope,estimate:e}=await setup();
  const room={id:'existing-room',type:'area',vertices_pt:[[0,0],[12,0],[12,10],[0,10]],appearance:{closed:true,seg_tags:[null,null,null,null],attrs:{kind:'room',name:'Existing room',ceiling_ft:8,ceiling_type:'flat'}}};
  const plan=await est.saveSketch(scope,{id:e.id,revision:e.revision,kind:'floor',data:{markups:[room]}});
  const before=await snapshot(e.id);
  const responses=await Promise.allSettled(['a','b'].map(id=>est.saveScanDraft(scope,{id:e.id,revision:plan.revision,plan_id:plan.sketch.id,draft:draft(id)})));
  const saved=responses.filter(x=>x.status==='fulfilled');const refused=responses.filter(x=>x.status==='rejected');
  assert.equal(saved.length,1);assert.equal(refused.length,1);assert.equal(refused[0].reason.statusCode,409);
  assert.deepEqual(await snapshot(e.id),before,'existing room quantities and quote cache untouched');
  const kept=saved[0].value;const missing=kept.drafts[0].id==='a'?'b':'a';
  const retry=await est.saveScanDraft(scope,{id:e.id,revision:kept.revision,plan_id:kept.plan_id,draft:draft(missing)});
  assert.deepEqual(retry.drafts.map(x=>x.id).sort(),['a','b']);
  assert.deepEqual(retry.sketch.data.markups,plan.sketch.data.markups);
  const annotations=await est.saveAnnotations(scope,{id:e.id,revision:retry.revision,kind:'floor',plan_id:retry.plan_id,annotations:[]});
  assert.deepEqual(annotations.sketch.data.scan_drafts,retry.drafts);
});
