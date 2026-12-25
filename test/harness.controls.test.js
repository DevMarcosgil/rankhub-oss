import test from 'node:test';
import assert from 'node:assert/strict';
import { controlTarget, enforceControls, requireControlOwner, assertHarnessActive } from '../src/harness/controls.js';
const owner = { kind: 'session', user: { id: 12, role: 'owner' }, workspace: { id: 1 } };
const context = { workspaceId: 1, projectId: 23, apiKeyId: 7, roleId: 'sales', runId: 17, tool: 'field/board' };
const denied = { code: 'harness_paused', statusCode: 423 };
test('controls require a direct human owner', () => {
  requireControlOwner(owner);
  for (const changes of [{ kind:'api-key' }, { apiKeyId: 1 }, { kind:'delegated' }, { user:{id:2, role:'admin'} }, { support:true }, { impersonator:{} }, { internal:true }, { harnessApproval: { id:1 } }]) {
    assert.throws(() => requireControlOwner({ ...owner, ...changes }), { statusCode:403 });
  }
});
test('reject ambiguous identifiers and empty targeted stops', () => {
  for (const [kind, target] of [['key', 0], ['key','07'], ['role',''], ['run','17.1'], ['tool','field/board/extra'], ['wrong','2'], ['all','3']]) {
    assert.throws(() => controlTarget(kind,target), { statusCode:400 });
  }
});
test('approved email channel can be stopped independently of the tool catalog', () => {
  assert.equal(controlTarget('tool','crm/email-out'),'crm/email-out');
});
test('each independent pause wins, no spill across projects or tenants', () => {
  for (const [kind,target] of [['all',''], ['key','7'], ['run','17'], ['role','sales'], ['tool','field/board']]) {
    const rule = {workspace_id:1, project_id:kind==='run'?23:0, kind, target, mode:'pause'};
    assert.throws(() => enforceControls(context,[rule]), denied);
    enforceControls({...context,workspaceId:2},[rule]);
    if (kind==='run') enforceControls({...context,projectId:24},[rule]);
    if (kind!=='all') enforceControls({workspaceId:1,projectId:23},[rule]);
    assert.throws(() => enforceControls(context,[{ ...rule,mode:'resume' },{ ...rule,kind:'all',target:'',project_id:0 }]), denied);
  }
});
test('emergency stop invalidates old operations even after resuming', () => {
  const resumed = [{ workspace_id:1,project_id:0,kind:'all',target:'',mode:'resume',stop_ms:'1750000000000' }];
  assert.throws(() => enforceControls({...context,startedAt:new Date(1750000000000)},resumed), denied);
  assert.throws(() => enforceControls({...context,startedAt:'invalid'},resumed), denied);
  enforceControls({...context,startedAt:new Date(1750000000001)},resumed);
  enforceControls(context,resumed);
});
test('gate rejects missing authorization scope before accessing DB', async () => {
  await assert.rejects(assertHarnessActive({}), {statusCode:400});
});
test('same owner controls in Classic and ROS, stale resumes carry the observed revision', async () => {
  const { renderControls } = await import('../src/ros/harness-tab-plugin.js');
  for (const tabBase of ['/harness','/ros/harness']) {
    const ctx = {tabBase,projectId:23};
    assert.equal(renderControls(ctx), '');
    const html = renderControls({...ctx,controls:[{kind:'run',target:'17',mode:'stop',revision:4}],choices:[
      {kind:'key',target:'7',label:'Job assistant <x>'}, {kind:'role',target:'estimator',label:'Estimator'}
    ]});
    assert.ok(html.includes('action="'+tabBase+'/controls?project=23"'));
    assert.match(html,/name="revision" value="4"/);
    assert.match(html,/Emergency stop/);
    assert.match(html,/Resume/);
    assert.match(html,/value="key:7">Job assistant &lt;x&gt;/);
    assert.match(html,/value="role:estimator">Estimator/);
    assert.doesNotMatch(html,/name="target" type="text"/);
    assert.doesNotMatch(renderControls({...ctx,controls:null}),/No active/);
  }
});
test('recent work distinguishes verified receipts, pending approval, stopped and reported work', async () => {
  const { renderRecentRuns } = await import('../src/ros/harness-tab-plugin.js');
  const { summarizeRuns } = await import('../src/harness/run-panel.js');
  const r = {id:16,title:'Estimate <b>',managed:1,status:'running',request:'hidden-request',body:'secret-body',args:'private-args'};
  const rows = [
    {...r,item_id:1,item_status:'done',verified:'true',resource_id:75,operation:'crm/tasks.create'},
    {...r,item_id:2,item_status:'in_progress',approval_id:91,approval_status:'pending'},
    {...r,item_id:3,item_status:'pending'},
    {...r,id:15,managed:0,status:'completed',item_id:4,item_status:'done',verified:'true',resource_id:88,approval_id:93,approval_status:'pending'},
    {...r,id:13,status:'failed',code:'outcome_uncertain',item_id:5,item_status:'in_progress',approval_id:92,approval_status:'expired'},
    {...r,id:12,status:'completed',item_id:6,item_status:'done',verified:'false',resource_id:23},
  ];
  const html = renderRecentRuns(summarizeRuns(rows));
  assert.match(html,/Estimate &lt;b&gt;/);
  assert.match(html,/1 of 3 verified/);
  assert.match(html,/Approval #91 pending/);
  assert.match(html,/Task #75/);
  assert.match(html,/Reported by caller/);
  assert.match(html,/1 of 1 reported/);
  assert.match(html,/Outcome uncertain/);
  assert.match(html,/Missing verification/);
  assert.doesNotMatch(html,/secret-body|private-args|hidden-request|#88|#92 pending|#93|#23|Verified complete/);
  assert.equal(renderRecentRuns(undefined),'');
  assert.match(renderRecentRuns(null),/unavailable/);
  assert.match(renderRecentRuns([]),/No delegated/);
});
