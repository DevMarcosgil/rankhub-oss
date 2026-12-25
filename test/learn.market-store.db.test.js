import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { getMarket, saveMarket } = await import('../src/learn/market-store.js');

async function owner(name) {
  const actor = await createWorkspaceWithOwner({
    workspaceName: name, email: name + '@example.org', password: 'temporary-test-password', plan: 'internal',
  });
  const project = async title => (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,'')",
    [actor.workspaceId, title])).insertId;
  return { ...actor, role: 'owner', canManageTeam: true, projectId: await project(name), sibling: await project(name + ' Branch') };
}
let founder, other;
before(async () => {
  await resetTables();
  founder = await owner('market-founder');
  other = await owner('market-other');
});
after(async () => { await closePool(); });

test('the market store rechecks the owner, selected business and active membership', async () => {
  assert.equal((await getMarket(founder)).revision, 0);
  assert.equal((await one("SELECT COUNT(*) n FROM ros_learning_records WHERE track='market'")).n, 0);
  await assert.rejects(getMarket({...founder, projectId: other.projectId}), {statusCode: 404});
  await assert.rejects(getMarket({...founder, userId: other.userId}), {statusCode: 403});
  await assert.rejects(getMarket({...founder, role: 'member'}), {statusCode: 403});
  await assert.rejects(getMarket({...founder, canManageTeam: false}), {statusCode: 403});
  const member = await q("INSERT INTO users (workspace_id, email, password_hash, role) VALUES (?,?,'disabled','member')",
    [founder.workspaceId, 'market-member@example.org']);
  const forged = {...founder, userId:member.insertId};
  await assert.rejects(getMarket(forged), {statusCode: 403});
  await assert.rejects(saveMarket(forged, 0, 'start', setup()), {statusCode: 403});
  await q("UPDATE users SET role='owner',deactivated_at=NOW() WHERE id=? AND workspace_id=?", [member.insertId, founder.workspaceId]);
  await assert.rejects(getMarket(forged), {statusCode: 403});
});

function setup(vertical='services', turns=12) {
  const base = {cash:12000, staff:1, vans:vertical==='services'?1:0, stock:vertical==='services'?8:0, seo:25};
  return {
    vertical, turns, seed:17, goal:'profit', difficulty:'even', player:{...base,name:'Willow'},
    rivals:[{...base,name:'First Ridge',style:'price'},{...base,name:'Cedar',style:'brand'}],
    areas:['North','Town','East'].map((name,i)=>({name,lat:39+i/10,lng:-83-i/10,demand:45,competition:30+i})),
    evidence:[{label:'Practice data',detail:'Fictional market snapshot'}],asOf:'2026-12-12',
  };
}
const move = {area:0,ads:0,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
const start = (scope, config=setup()) => saveMarket(scope, 0, 'start', config);
const advance = (scope, view, order=move) => saveMarket(scope, view.revision, 'step', order);
const invalid = {crm:true, statusCode:400};
const conflict = {crm:true, statusCode:409};

test('only the private owner record changes and malformed requests leave it intact', async () => {
  const scope = await owner('market-private');
  const blank = {revision:0,state:null,history:[],archive:[]};
  assert.deepEqual(await getMarket(scope), blank);
  for (const revision of [false, undefined, '0.0', '0 ', -1, [0], '99999999999']) {
    await assert.rejects(saveMarket(scope, revision, 'start', setup()), invalid);
  }
  for (const action of ['step','replay','rewind']) await assert.rejects(saveMarket(scope, 0, action, move), conflict);
  for (const action of ['share','assign','constructor',null]) await assert.rejects(saveMarket(scope, 0, action, {}), invalid);
  await assert.rejects(start(scope, {...setup(), turns:240}), invalid);
  assert.deepEqual(await getMarket(scope), blank);
  const view = await start(scope);
  assert.equal(view.revision, 1);
  assert.equal(view.state.month, 0);
  assert.deepEqual(await getMarket(scope), view);
  for (const bad of [{...move,area:3},{...move,focus:'unknown'},null,{...move,ads:-1}]) {
    await assert.rejects(advance(scope, view, bad), invalid);
  }
  assert.deepEqual(await getMarket(scope), view);
  assert.deepEqual(await getMarket({...scope,projectId:scope.sibling}), blank);
  assert.deepEqual(await getMarket(other), blank);
  const second = (await q("INSERT INTO users (workspace_id,email,password_hash,role) VALUES (?,?,'disabled','owner')",
    [scope.workspaceId, 'market-partner@example.org'])).insertId;
  assert.deepEqual(await getMarket({...scope,userId:second}), blank);
  const flags = await one("SELECT sharing,target_day FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=? AND track='market'",
    [scope.workspaceId,scope.projectId,scope.userId]);
  assert.equal(flags.sharing, 0);
  assert.equal(flags.target_day,null);
  const { personal, cohort } = await import('../src/learn/session.js');
  assert.ok((await personal(scope)).every(item=>item.track!=='market'));
  assert.deepEqual(await cohort(scope), []);
  assert.equal((await one('SELECT COUNT(*) n FROM field_jobs WHERE workspace_id=? AND project_id=?', [scope.workspaceId,scope.projectId])).n,0);
});

test('concurrent starts, orders and rewind requests each commit only once against a given revision', async () => {
  const scope = await owner('market-race');
  async function race(make) {
    const settled = await Promise.allSettled([make(),make()]);
    assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(settled.find(x=>x.status==='rejected').reason.statusCode,409);
    return settled.find(x=>x.status==='fulfilled').value;
  }
  const opened = await race(()=>start(scope));
  const step = await race(()=>saveMarket(scope, String(opened.revision),'step',move));
  assert.equal(step.state.month,1);
  assert.equal(step.history.length,1);
  const reset = await race(()=>saveMarket(scope,step.revision,'rewind',0));
  assert.equal(reset.revision,3);
  assert.equal(reset.archive.length,1);
  assert.deepEqual(reset.state,opened.state);
  await assert.rejects(advance(scope,step),conflict);
  assert.deepEqual(await getMarket(scope),reset);
});

test('rewind uses the frozen source data and saved inputs, including changes of difficulty, and keeps the old line playable', async () => {
  const scope = await owner('market-rewind');
  const opened = await start(scope,setup('realty',24));
  const first = await advance(scope,opened);
  const second = await advance(scope,first,{...move,area:1,focus:'coverage',difficulty:'tough'});
  const third = await advance(scope,second,{...move,area:2,focus:'quality'});
  assert.equal(third.history.length,3);
  assert.equal(third.history[1].order.difficulty,'tough');
  for(const invalidMonth of [null, -1, 0.5, 3, 4, '2',{}, [1]]) {
    await assert.rejects(saveMarket(scope,third.revision,'rewind',invalidMonth),invalid);
  }
  const branch = await saveMarket(scope,third.revision,'rewind',2);
  assert.deepEqual(branch.state,second.state);
  assert.deepEqual(branch.history,second.history);
  const old = branch.archive[0];
  assert.equal(old.sameSetup,true);
  assert.equal(old.month,3);
  assert.equal(old.won,null);
  assert.equal(old.profit,third.state.players[0].profit);
  assert.equal(old.sales,third.state.players[0].sales);
  assert.ok(!('orders' in old || 'setup' in old));
  const alternative = await advance(scope,branch,{...move,difficulty:'gentle'});
  assert.notDeepEqual(alternative.history,third.history);
  assert.equal(old.firstChange,null);
  assert.equal(alternative.archive[0].firstChange.month,3);
  assert.ok(alternative.archive[0].firstChange.fields.some(x=>x.key==='difficulty'&&x.before==='tough'&&x.after==='gentle'));
  const recovered = await saveMarket(scope,alternative.revision,'fork',{id:old.id,month:3});
  assert.deepEqual(recovered.state,third.state);
  assert.deepEqual(recovered.history,third.history);
  await assert.rejects(saveMarket(scope,recovered.revision,'fork',{id:old.id, month:4}),invalid);
  const newRun = await saveMarket(scope,recovered.revision,'start',setup('services'));
  const alternateVertical = await saveMarket(scope,newRun.revision,'fork',{id:old.id,month:1});
  assert.deepEqual(alternateVertical.state, first.state);
  const replay = await saveMarket(scope,alternateVertical.revision,'replay',null);
  assert.deepEqual(replay.state, opened.state);
  assert.deepEqual(replay.history,[]);
});

test('a 48 month run survives reloads, includes the final summary, and limits retained branches to five', async () => {
  const scope = await owner('market-complete');
  let run = await start(scope,setup('services',48));
  for(let i=1;i<=48;i++){
    run = await advance(scope,run);
    const last = run.history.at(-1);
    assert.equal(last.month,i);
    for (const key of ['cash','profit','leads','sales']) assert.equal(last[key],run.state.players[0][key]);
    assert.ok(last.headline && Array.isArray(last.lines));
    assert.deepEqual(await getMarket(scope),run);
  }
  assert.equal(typeof run.state.result.won,'boolean');
  await assert.rejects(advance(scope,run),conflict);
  let replay = await saveMarket(scope,run.revision,'replay',null);
  const first = replay.archive[0];
  assert.equal(first.won,run.state.result.won);
  assert.equal(first.month,48);
  assert.equal(first.turns,48);
  for(let i=0;i<6;i++){
    replay = await advance(scope,replay);
    replay = await saveMarket(scope,replay.revision,'replay',null);
  }
  assert.equal(replay.archive.length,5);
  assert.equal(new Set(replay.archive.map(a=>a.id)).size,5);
  assert.ok(replay.archive.every(a=>a.id!==first.id));
  await assert.rejects(saveMarket(scope,replay.revision,'fork',{id:first.id,month:0}),{statusCode:404});
  assert.deepEqual(await getMarket(scope),replay);
});

test('stored decisions exclude request metadata and evidence-heavy replays remain playable within the archive budget', async () => {
  const scope = await owner('market-bounded');
  const config = setup();
  config.evidence = Array.from({length: 90}, (_, i) => ({label:'Signal '+i, detail:'市場'.repeat(750)}));
  let view = await start(scope,config);
  for(let i=0;i<8;i++){
    view = await advance(scope,view,{...move,token:'SYNTHETIC_PRIVATE_REQUEST_KEY',profit:999999999});
    assert.ok(!('token' in view.history[0].order));
    assert.ok(!('profit' in view.history[0].order));
    view = await saveMarket(scope,view.revision,'replay',null);
  }
  assert.ok(view.archive.length>0 && view.archive.length<5);
  const row = await one("SELECT OCTET_LENGTH(progress) size_bytes,progress FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=? AND track='market'",
    [scope.workspaceId,scope.projectId,scope.userId]);
  assert.ok(row.size_bytes <= 2*1024*1024);
  assert.doesNotMatch(JSON.stringify(row.progress),/SYNTHETIC_PRIVATE_REQUEST_KEY/);
});
