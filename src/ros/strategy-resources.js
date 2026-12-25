// Private owner planning. No changes to dispatch, payroll, stock transfers or accounting.
import { txRetry, fail, str, idOf } from '../crm/store.js';
import { appsFor } from '../entitlements.js';
import { permissionsFor } from '../field/team.js';
import { qtyMilli, fmtQty } from '../field/stock-core.js';
import { readFleetReadiness } from './fleet-care.js';
import { strategySources } from './strategy-sources.js';

const params = s => [s.workspaceId, s.projectId];
const required = (value, max, label) => str(value, { min:1, max, label });
const normalized = value => value.trim().normalize('NFC').toLowerCase();
function amount(value, zero = false) {
  const text = required(value, 24, 'Quantity');
  if (!/^\d+(?:\.\d{1,3})?$/.test(text)) fail(400,'Use up to three decimal places.');
  const n = qtyMilli(text);
  if (n === 0n && !zero) fail(400,'Enter a positive quantity.');
  return n;
}

const allocationsSql=`SELECT a.id,a.resource_key,a.name,a.territory,a.unit,a.quantity_milli,a.note,a.status,a.created_at,a.closed_at,
    l.equipment_id,l.property_id,p.id AS live_property_id
  FROM ros_resource_allocations a LEFT JOIN pm_equipment_parts l
    ON l.workspace_id=a.workspace_id AND l.project_id=a.project_id AND l.allocation_id=a.id
  LEFT JOIN pm_properties p ON p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.id=l.property_id
    AND p.archived_at IS NULL AND p.status<>'inactive'
  WHERE a.workspace_id=? AND a.project_id=?`;

function allocation(row,scope,apps,authorizedPartId=null) {
  const result={ id:Number(row.id), key:row.resource_key, territory:row.territory, name:row.name, unit:row.unit,
    note:row.note, status:row.status, quantity:fmtQty(row.quantity_milli), createdAt:row.created_at, closedAt:row.closed_at };
  // Only the equipment workflow supplies this ID after locking the asset and
  // validating the work order. Never accept it from either generic form.
  if(row.equipment_id && result.id!==authorizedPartId){
    result.equipmentOnly=true;
    if(apps.has('pm') && row.live_property_id && scope.canMoney!==false)
      result.equipmentHref='/pm/equipment?project='+scope.projectId+'&property='+row.property_id+'&asset='+row.equipment_id;
  }
  return result;
}

function summarize(items, allocations, profiles) {
  const held = new Map();
  const demand = new Map();
  for (const a of allocations) {
    const totals = a.status==='active' ? held : demand;
    totals.set(a.key, (totals.get(a.key) || 0n) + qtyMilli(a.quantity));
  }
  const board = { people:[], equipment:[], inventory:[], allocations, shortages:[] };
  const source = new Map();
  for (const item of items) {
    const p = profiles.get(item.key);
    item.skills = p?.skills || '';
    item.paused = !!p?.paused;
    item.blocked = item.blocked || (item.paused ? 'Paused' : '');
    const waiting = demand.get(item.key) || 0n;
    const taken = held.get(item.key) || 0n;
    const remaining = BigInt(item.onHandMilli) - taken;
    item.availableMilli = item.blocked || remaining < 0n ? '0' : String(remaining);
    item.available = fmtQty(item.availableMilli);
    item.onHand = fmtQty(item.onHandMilli);
    item.held = fmtQty(taken);
    item.needed = fmtQty(waiting);
    item.overbooked = remaining < 0n;
    if (item.group === 'inventory') {
      const target = qtyMilli(item.minimum);
      item.low = remaining <= target;
      const gap = target + waiting - remaining;
      item.restock = fmtQty(gap > 0n ? gap : 0n);
      if (item.low || gap > 0n) board.shortages.push({ key:item.key, name:item.name, reason:
        gap > 0n ? 'Restock to cover requests and minimum ('+item.unit+') · '+item.restock : 'At reorder point' });
    }
    board[item.group].push(item);
    source.set(item.key,item);
  }
  // Each territory counts distinct covered resources, never sums unlike stock units.
  const areas = new Map();
  for (const a of allocations) {
    const resource = source.get(a.key);
    const id = normalized(a.territory);
    if (!areas.has(id)) areas.set(id,{ name:a.territory, people:new Set(), equipment:new Set(), inventory:new Set(), shortages:0 });
    const area = areas.get(id);
    const waiting = a.status==='needed';
    a.canFill = !!(!a.equipmentOnly && waiting && resource && BigInt(resource.availableMilli)>=qtyMilli(a.quantity));
    a.canUse = !!(!a.equipmentOnly && !waiting && resource?.local && !resource.overbooked && !resource.blocked);
    a.issue = !resource ? 'Source unavailable' : resource.blocked || (waiting ? 'Requested' : resource.overbooked ? 'Stock below holds' : '');
    if (a.issue) {
      area.shortages++;
      board.shortages.push({key:a.key, name:a.name, reason:a.issue, territory:a.territory, id:a.id});
    } else area[resource.group].add(a.key);
  }
  board.territories = [...areas.values()].map(t=>({
    name:t.name, people:t.people.size, equipment:t.equipment.size, inventory:t.inventory.size, shortages:t.shortages,
  }));
  return board;
}

async function access(db, scope, apps, lock) {
  const ids = params(scope);
  const project = await db.get('SELECT id,name FROM projects WHERE workspace_id=? AND id=?'+(lock?' FOR UPDATE':''), ids);
  if (!project) fail(404,'Project not found.');
  const owner = await db.get("SELECT id FROM users WHERE workspace_id=? AND id=? AND role='owner' AND deactivated_at IS NULL",
    [scope.workspaceId,scope.userId]);
  if (!owner || (scope.role && scope.role!=='owner')) fail(403,'Owner access required.');
  const grants = await permissionsFor(scope,db);
  if (!apps.has('field') || !grants.has('admin')) fail(403,'Field access required.');
  const books = apps.has('books') && grants.has('money.view') && grants.has('books.view') && scope.canMoney!==false;
  const latest = await db.get('SELECT revision FROM ros_resource_changes WHERE workspace_id=? AND project_id=? ORDER BY revision DESC LIMIT 1', ids);
  return { project, latest, books, grants };
}

async function load(db, scope, apps, lock) {
  const ids = params(scope);
  const {project, latest, books} = await access(db,scope,apps,lock);
  const items = await strategySources(db, ids, books);
  const equipment = items.filter(i => i.group === 'equipment');
  if (equipment.length) {
    // Use the same transaction and project lock as both reservation and fleet writes.
    const readiness = await readFleetReadiness(scope,db,apps);
    for (const item of equipment) {
      const record = readiness[item.key];
      if (!record) continue;
      item.blocked ||= record.blocked;
      item.serviceStatus = record.status;
      item.serviceDue = record.nextDueOn;
    }
  }
  const profiles = await db.all('SELECT resource_key,skills,paused FROM ros_resource_profiles WHERE workspace_id=? AND project_id=?', ids);
  const sql = allocationsSql + (books ? '' : " AND a.resource_key NOT LIKE 'books:%' AND a.resource_key NOT LIKE 'capital:%'");
  const rows = await db.all(sql+' AND a.closed_at IS NULL ORDER BY a.id',ids);
  const board = summarize(items,rows.map(row=>allocation(row,scope,apps)),new Map(profiles.map(p=>[p.resource_key,p])));
  if (!lock) {
    const suggestions = await db.all("SELECT name FROM field_territories WHERE workspace_id=? AND project_id=? AND status='active' ORDER BY name",ids);
    board.suggestions = [...new Set([...board.territories,...suggestions].map(t=>t.name.trim()).filter(t=>t && t.length<=80))];
    board.history = (await db.all(sql+' AND a.closed_at IS NOT NULL ORDER BY a.closed_at DESC,a.id DESC LIMIT 30',ids))
      .map(row=>allocation(row,scope,apps));
    board.changes = await db.all(`SELECT revision, resource_key, delta_milli, action, created_at FROM ros_resource_changes
      WHERE workspace_id=? AND project_id=? AND delta_milli IS NOT NULL ORDER BY revision DESC LIMIT 30`,ids);
    const local = new Map(board.inventory.filter(i=>i.local).map(i=>[i.key,i]));
    board.changes = board.changes.map(c=>({name:local.get(c.resource_key)?.name, unit:local.get(c.resource_key)?.unit,
      action:c.action, delta:fmtQty(c.delta_milli), createdAt:c.created_at}));
  }
  return { ...board, books, name:project.name, revision:Number(latest?.revision || 0) };
}

export async function readStrategyResources(scope) {
  const apps = await appsFor(scope.workspaceId);
  return txRetry(db=>load(db,scope,apps,false));
}

async function createSupply(db, ids, input, board) {
  const sku = required(input.sku,64,'SKU');
  const name = required(input.name,120,'Supply name');
  const unit = required(input.unit,24,'Unit');
  const delta = amount(input.quantity,true);
  const minimum = amount(input.minimum ?? 0,true);
  if (board.inventory.some(i=>normalized(i.sku)===normalized(sku))) fail(409,'That SKU is already in inventory.');
  try {
    const row = await db.run(`INSERT INTO ros_supply_items
      (workspace_id,project_id,sku,name,unit,on_hand_milli,minimum_milli) VALUES (?,?,?,?,?,?,?)`,
      [...ids,sku,name,unit,String(delta),String(minimum)]);
    return {key:'stock:'+row.insertId,delta};
  } catch(err) {
    if (err.errno===1062) fail(409,'That SKU is already in inventory.');
    throw err;
  }
}

async function updateSupply(db,ids,item,delta,minimum) {
  if (!item.local) fail(400,'Manage this item in its source ledger.');
  const next = BigInt(item.onHandMilli)+delta;
  if (next<0n || next>100000000000000n) fail(400,'Invalid stock level.');
  await db.run('UPDATE ros_supply_items SET on_hand_milli=?, minimum_milli=? WHERE workspace_id=? AND project_id=? AND id=?',
    [String(next),String(minimum ?? qtyMilli(item.minimum)),...ids,item.key.split(':')[1]]);
}

async function edit(db, scope, board, input, action) {
  const ids = params(scope);
  if (action==='create') return createSupply(db, ids, input, board);
  const closing = ['release','fill','use'].includes(action);
  const rawId = closing ? required(input.id,18,'Allocation') : null;
  if (closing && !/^[1-9]\d*$/.test(rawId)) fail(400,'Invalid allocation.');
  const id = closing ? idOf(rawId) : null;
  const existing = closing && board.allocations.find(a=>a.id===id);
  if (closing && !existing) fail(404,'Allocation not found.');
  if (existing?.equipmentOnly) fail(409,'Manage this part from Equipment and parts on its property.');
  const key = closing ? existing.key : required(input.key,48,'Resource');
  const item = [...board.people,...board.equipment,...board.inventory].find(r=>r.key===key);
  if (!item && action!=='release') fail(404,'Resource not found.');
  if (key.startsWith('books:') && ['reserve','fill'].includes(action)) {
    // Never take a range lock over the entire Books catalog. Only a new hold
    // on this specific SKU needs to serialize with a concurrent stock move.
    const latest = await db.get(`SELECT on_hand_milli,unit FROM books_inventory_items
      WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL FOR UPDATE`,
      [...ids,key.split(':')[1]]);
    if (!latest || String(latest.on_hand_milli)!==item.onHandMilli || latest.unit!==item.unit) {
      fail(409,'Books stock changed. Review the updated count.');
    }
  }
  if (action==='profile') {
    const skills = str(input.skills,{max:240,label:'Skills or capabilities'});
    const paused = String(input.paused ?? '0');
    if (!['0','1'].includes(paused)) fail(400,'Invalid availability.');
    await db.run(`INSERT INTO ros_resource_profiles (workspace_id,project_id,resource_key,skills,paused)
      VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE skills=VALUES(skills),paused=VALUES(paused)`, [...ids,key,skills,Number(paused)]);
    return {key};
  }
  if (action==='restock' || action==='count') {
    const count = action==='count';
    const quantity = amount(input.quantity,count);
    const delta = count ? quantity-BigInt(item.onHandMilli) : quantity;
    await updateSupply(db, ids, item, delta, count ? amount(input.minimum,true) : null);
    return {key,delta};
  }
  if (closing) {
    if (action==='fill' && !existing.canFill) fail(409,'The full quantity is not available.');
    if (action==='use' && !existing.canUse) fail(409,'Only a covered supply reservation can be used.');
    const status = action==='fill' ? 'active' : action==='use' ? 'used' : existing.status==='needed' ? 'cancelled' : 'released';
    const delta = action==='use' ? -qtyMilli(existing.quantity) : null;
    if (delta!==null) await updateSupply(db,ids,item,delta);
    await db.run(`UPDATE ros_resource_allocations SET status=?, closed_at=IF(?='active',NULL,CURRENT_TIMESTAMP(3))
      WHERE workspace_id=? AND project_id=? AND id=? AND closed_at IS NULL`,[status,status,...ids,id]);
    return {key,id,delta};
  }
  if (!['reserve','need'].includes(action)) fail(400,'Unknown planning action.');
  const quantity = amount(input.quantity ?? '1');
  if (item.group!=='inventory' && quantity!==1000n) fail(400,'Reserve a single person or tool.');
  if (action==='reserve' && quantity>BigInt(item.availableMilli)) fail(409,'Insufficient availability. Save a request instead.');
  const territory = required(input.territory,80,'Territory');
  if (/[\u0000-\u001f]/.test(territory)) fail(400,'Enter a single territory.');
  const note = str(input.note,{max:240,label:'Purpose'});
  const row = await db.run(`INSERT INTO ros_resource_allocations
    (workspace_id,project_id,resource_key,territory,name,unit,quantity_milli,status,note,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,[...ids,key,territory,item.name,item.unit,String(quantity),
    action==='reserve'?'active':'needed',note,scope.userId]);
  return {key,id:row.insertId};
}

function stepsForVisit(board, input) {
  // At most one item of each type. A key can never be submitted twice
  // against the same availability snapshot.
  const steps = [];
  for (const group of ['people','equipment','inventory']) {
    if (input[group] == null || input[group]==='') continue;
    const key = required(input[group],48,'Resource');
    if (!board[group].some(item=>item.key===key)) fail(400,'Select a resource from the matching group.');
    const quantity = group==='inventory' ? required(input.quantity,24,'Quantity') : '1';
    steps.push({action:'reserve', territory:input.territory, note:input.note, key, quantity});
  }
  if (!steps.length) fail(400,'Choose at least one resource.');
  if (!input.inventory && input.quantity) fail(400,'Select a stock item for this quantity.');
  return steps;
}

export async function changeStrategyResources(scope,input) {
  const apps = await appsFor(scope.workspaceId);
  const action = required(input?.action,16,'Action');
  return txRetry(async db=>{
    // Lock project before the first snapshot read. Two racing forms can never
    // both consume the same revision, even on the project's first allocation.
    const board = await load(db,scope,apps,true);
    if (required(input.revision,18,'Revision')!==String(board.revision)) fail(409,'The board changed. Review the latest counts and try again.');
    const steps = action==='visit' ? stepsForVisit(board,input) : [input];
    let revision = board.revision;
    let lastKey;
    for (const step of steps) {
      const {key,id,delta} = await edit(db,scope,board,step,step.action);
      lastKey = key;
      revision++;
      await db.run(`INSERT INTO ros_resource_changes
        (workspace_id,project_id,revision,actor_id,action,resource_key,allocation_id,delta_milli) VALUES (?,?,?,?,?,?,?,?)`,
        [...params(scope),revision,scope.userId,action,key,id ?? null,delta==null?null:String(delta)]);
    }
    return {revision,key:lastKey,action};
  });
}

// The stock room uses the same project lock, revision journal and allocation
// rules without reading employee, equipment or accounting records for each SKU.
export async function loadSupplyBoard(db, scope, apps, lock, authorizedPartId=null) {
  const {project,latest,grants,books} = await access(db,scope,apps,lock);
  if (!grants.has('money.view') || scope.canMoney===false) fail(403,'Cost access required.');
  const ids=params(scope);
  const rows=await db.all(`SELECT i.id,i.name,i.sku,i.unit,i.on_hand_milli,i.minimum_milli,p.paused
    FROM ros_supply_items i LEFT JOIN ros_resource_profiles p ON p.workspace_id=i.workspace_id AND p.project_id=i.project_id
      AND p.resource_key=CONCAT('stock:',i.id)
    WHERE i.workspace_id=? AND i.project_id=? ORDER BY i.name,i.id`,ids);
  const allocations=await db.all(allocationsSql+" AND a.resource_key LIKE 'stock:%' AND a.closed_at IS NULL ORDER BY a.id",ids);
  const items=rows.map(r=>({id:Number(r.id),key:'stock:'+r.id,name:r.name,sku:r.sku,unit:r.unit,group:'inventory',
    local:true,onHandMilli:String(r.on_hand_milli),minimum:fmtQty(r.minimum_milli)}));
  const board=summarize(items,allocations.map(row=>allocation(row,scope,apps,authorizedPartId)),new Map(rows.map(r=>['stock:'+r.id,r])));
  return {...board,books,name:project.name,revision:Number(latest?.revision || 0)};
}

export async function applySupplyChange(db,scope,board,input) {
  if (!['create','reserve','need','use','fill','release','count'].includes(input.action)) fail(400,'Unknown stock action.');
  if (input.action==='create' && board.books) {
    const duplicate=await db.get(`SELECT id FROM books_inventory_items WHERE workspace_id=? AND project_id=?
      AND sku=? AND archived_at IS NULL LIMIT 1`,[...params(scope),required(input.sku,64,'SKU')]);
    if (duplicate) fail(409,'That SKU is already in inventory.');
  }
  return edit(db,scope,board,input,input.action);
}

export { amount as supplyQuantity, updateSupply as adjustSupply };
