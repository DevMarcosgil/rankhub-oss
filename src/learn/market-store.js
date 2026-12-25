import { isDeepStrictEqual } from 'node:util';
// Private owner simulations use one reserved track in the learning table.
// Only the active run keeps full engine state. An archived branch is a frozen
// starting market plus the owner's orders, independent of later source imports.
import { one } from '../db.js';
import { fail, txRetry } from '../crm/store.js';
import { start, step } from './market-engine.js';

const branchLimit = 5;
const maxBytes = 2 * 1024 * 1024;
const fields = ['area','ads','prospect','seo','hire','train','vans','stock','price','focus','difficulty'];
const actions = new Set(['start','step','replay','rewind','fork']);
const version = 1;
const accessQuery = `SELECT p.id, u.id AS actor, r.revision, r.progress
  FROM projects p
  LEFT JOIN users u ON u.workspace_id=p.workspace_id AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL
  LEFT JOIN ros_learning_records r ON r.workspace_id=p.workspace_id AND r.project_id=p.id
    AND r.user_id=u.id AND r.track='market'
  WHERE p.workspace_id=? AND p.id=?`;

function access(scope) {
  if (scope?.canManageTeam !== true || scope.role !== 'owner') fail(403, 'Owner access required.');
  const values = [scope.userId, scope.workspaceId, scope.projectId];
  if (!values.every(id => Number.isSafeInteger(id) && id > 0)) fail(403, 'Invalid owner scope.');
  return values;
}

function load(row) {
  if (!row) fail(404, 'Business not found.');
  if (!row.actor) fail(403, 'Active owner access required.');
  if (row.revision == null) return {version, state:null, history:[], branches:[]};
  const doc = typeof row.progress === 'string' ? JSON.parse(row.progress) : row.progress;
  if (!doc || doc.version !== version || !doc.state || !Array.isArray(doc.history) ||
      doc.history.length !== doc.state.month || doc.history.length > 48 || !Array.isArray(doc.branches) ||
      doc.branches.length > branchLimit) {
    fail(409, 'This saved market cannot be loaded by the current version.');
  }
  return doc;
}

// Find the first divergent decision, considering only months played on both
// timelines. Older orders may omit intensity when keeping the previous level.
function firstChange(before,after,difficulty) {
  for(let i=0;i<Math.min(before.length,after.length);i++){
    const a={difficulty,...before[i]}, b={difficulty,...after[i].order};
    const changed=fields.filter(key=>a[key]!==b[key]);
    if(changed.length)return {month:i+1,fields:changed.map(key=>({key,before:a[key],after:b[key]}))};
    difficulty=a.difficulty;
  }
  return null;
}

function present(doc, revision) {
  return {revision, state:doc.state, history:doc.history, archive:doc.branches.map(b => {
    const sameSetup=isDeepStrictEqual(b.setup,doc.state?.setup);
    return {...b.summary,sameSetup,firstChange:sameSetup?firstChange(b.orders,doc.history,b.setup.difficulty):null};
  })};
}

export async function getMarket(scope) {
  const row = await one(accessQuery, access(scope));
  return present(load(row), row.revision ?? 0);
}

function totals(state) {
  const {profit,cash,sales,leads} = state.players[0];
  return {profit,cash,sales,leads};
}

function archive(doc, id, reason) {
  const {state, history} = doc;
  if (!state?.month) return;
  const {setup, result} = state;
  const summary = {
    id, day:new Date().toISOString().slice(0,10), reason, name:setup.player.name,
    vertical:setup.vertical, month:state.month, turns:setup.turns, goal:setup.goal,
    difficulty:state.difficulty, ...totals(state), won:result?.won ?? null,
    headline:result?.headline || state.last.headline,
  };
  doc.branches.unshift({summary, setup, orders:history.map(h => h.order)});
  doc.branches = doc.branches.slice(0, branchLimit);
}

function advance(doc, input) {
  const prior = doc.state;
  if (prior.result || prior.month >= prior.setup.turns) fail(409, 'This run is over. Replay it or try another market.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Choose a monthly order.');
  // Never store the full form, client-calculated balances or caller-supplied outcomes.
  const order = Object.fromEntries(fields.filter(k => Object.hasOwn(input,k)).map(k => [k,input[k]]));
  const state = step(prior, order);
  const values = totals(state);
  doc.history.push({
    month:state.month, order, difficulty:state.difficulty, ...values,
    headline:state.last.headline, lines:state.last.lines,
    monthlyProfit:values.profit-prior.players[0].profit,
    monthlySales:values.sales-prior.players[0].sales,
    shares:state.areas.map(area => area.shares[0]),
    areaSales:state.areas.map(area => area.sales.reduce((n,x)=>n+x,0)),
  });
  doc.state = state;
}

function apply(doc, id, action, payload) {
  if (!actions.has(action)) fail(400, 'Unknown market action.');
  if (!doc.state && action !== 'start') fail(409, 'Start a market first.');
  if (action === 'step') return advance(doc,payload);

  let setup = doc.state?.setup;
  let orders = [];
  if (action === 'start') {
    setup = payload;
  } else if (action === 'rewind') {
    if (!Number.isInteger(payload) || payload < 0 || payload >= doc.history.length) fail(400, 'Choose an earlier completed month.');
    orders = doc.history.slice(0,payload).map(h => h.order);
  } else if (action === 'fork') {
    if (!Number.isSafeInteger(payload?.id) || payload.id <= 0) fail(400, 'Choose an archived run.');
    const branch = doc.branches.find(b => b.summary.id === payload.id);
    if (!branch) fail(404, 'This run is no longer available.');
    if (!Number.isInteger(payload.month) || payload.month < 0 || payload.month > branch.orders.length)
      fail(400, 'Choose a month from the archived run.');
    setup = branch.setup;
    orders = branch.orders.slice(0,payload.month);
  }
  // Resolve the branch before inserting the old run. Its position can change
  // and the requested branch may be the one leaving the retention window.
  const opening = start(setup);
  archive(doc, id, action);
  doc.state = opening;
  doc.history = [];
  for (const order of orders) advance(doc,order);
}

export async function saveMarket(scope, revision, action, payload) {
  const ids = access(scope);
  if (!['string','number'].includes(typeof revision) || !/^(0|[1-9]\d{0,9})$/.test(String(revision)) ||
      Number(revision) >= 0xffffffff) fail(400, 'Reload the market before saving.');
  const expected = Number(revision);
  return txRetry(async db => {
    // The project row exists even for the first order. Locking the joined
    // ownership and project records prevents concurrent first-save races.
    const row = await db.get(accessQuery + ' FOR UPDATE', ids);
    const doc = load(row);
    if ((row.revision ?? 0) !== expected) fail(409, 'This market changed in another session. Reload before playing.');
    const next = expected + 1;
    apply(doc, next, action, payload);
    // Prefer the newest forks when large evidence snapshots exhaust the byte
    // budget. Never strip the current run or silently truncate its evidence.
    let json = JSON.stringify(doc);
    while (Buffer.byteLength(json,'utf8') > maxBytes && doc.branches.length > 1) {
      doc.branches.pop();
      json = JSON.stringify(doc);
    }
    if (Buffer.byteLength(json,'utf8') > maxBytes) fail(400, 'The market is too large. Reduce the setup notes.');
    if (row.revision == null) {
      await db.run(`INSERT INTO ros_learning_records(user_id,workspace_id,project_id,track,revision,progress,sharing,target_day)
        VALUES(?,?,?,'market',?,?,0,NULL)`, [...ids,next,json]);
    } else {
      const saved = await db.run(`UPDATE ros_learning_records SET revision=?,progress=?,sharing=0,target_day=NULL
        WHERE user_id=? AND workspace_id=? AND project_id=? AND track='market' AND revision=?`, [next,json,...ids,expected]);
      if (saved.affectedRows !== 1) fail(409, 'Reload the market before saving.');
    }
    return present(JSON.parse(json),next);
  });
}
