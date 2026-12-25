// Read only operational fields. Wages, account numbers, prices, contact details and raw user
// records must never travel to the board or a territory summary.
import { fmtQty } from '../field/stock-core.js';

async function peopleFor(db, scope, crews) {
  const [workspaceId, projectId] = scope;
  const members = await db.all(`SELECT u.id, u.name FROM workspace_members m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=? AND u.deactivated_at IS NULL ORDER BY u.id`, [workspaceId]);
  const workers = await db.all(`SELECT w.id, w.name, w.user_id, w.active,
    EXISTS (SELECT 1 FROM field_time_entries t WHERE t.workspace_id=w.workspace_id AND t.project_id=w.project_id
      AND t.worker_id=w.id AND t.ended_at IS NULL) AS running
    FROM field_workers w WHERE w.workspace_id=? AND w.project_id=? ORDER BY w.id`, [workspaceId, projectId]);
  const crew = await db.all(`SELECT m.id, m.name, m.user_id, m.crew_id, c.name AS crew, m.kind FROM field_crew_members m
    JOIN field_crews c ON c.workspace_id=m.workspace_id AND c.project_id=m.project_id AND c.id=m.crew_id
    WHERE m.workspace_id=? AND m.project_id=? AND c.active=1 ORDER BY m.id`, scope);

  // A login can be both a timer worker and a member of multiple crews. Keep the
  // same planning key when that person gains or loses a crew assignment.
  const entries = new Map(members.map(m => ['member:'+m.id, {
    key:'member:'+m.id, name:m.name || 'Member #'+m.id, source:'Team account', crews:[],
  }]));
  const inactive = new Set(workers.filter(w=>!w.active && w.user_id).map(w=>w.user_id));
  for (const w of workers) {
    if (!w.active) continue;
    const key = w.user_id ? 'member:'+w.user_id : 'worker:'+w.id;
    const existing = entries.get(key);
    const blocked = existing?.blocked || (w.running ? 'Clocked in' : w.user_id && !existing ? 'Check account' : '');
    entries.set(key, { key, name:w.name, source:'Worker', blocked, crews:[] });
  }
  for (const id of inactive) {
    if (entries.get('member:'+id)?.source === 'Team account') entries.delete('member:'+id);
  }
  for (const m of crew) {
    const key = m.user_id ? 'member:'+m.user_id : 'crew:'+m.id;
    const person = entries.get(key) || { key, name:m.name, source:m.kind, crews:[], blocked:m.user_id ? 'Check account' : '' };
    if (crews.has(m.crew_id) && !person.blocked) person.blocked = 'On work order';
    person.crews.push(m.crew);
    entries.set(key,person);
  }
  return [...entries.values()].map(p=>({ ...p, group:'people', unit:'person', onHandMilli:'1000' }));
}

async function equipmentFor(db, scope, books, assigned) {
  const assets = await db.all(`SELECT id, name, category, location FROM field_facility_assets
    WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name,id`, scope);
  const vehicles = await db.all(`SELECT id, name, number, status, insurance_expires_on < CURRENT_DATE AS expiredInsurance,
    registration_expires_on < CURRENT_DATE AS expiredRegistration FROM field_vehicles
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name,id`, scope);
  const capital = books ? await db.all(`SELECT a.id, a.name FROM books_fixed_assets a
    WHERE a.workspace_id=? AND a.project_id=? AND a.disposed_on IS NULL AND a.placed_in_service_on <= CURRENT_DATE
    AND NOT EXISTS (SELECT 1 FROM field_vehicles v WHERE v.workspace_id=a.workspace_id AND v.project_id=a.project_id
      AND v.fixed_asset_id=a.id) ORDER BY a.name,a.id`, scope) : [];
  const items = [
    ...assets.map(a=>({ key:'asset:'+a.id, name:a.name, source:a.category || 'Equipment', location:a.location })),
    ...vehicles.map(v=>({ key:'vehicle:'+v.id, name:v.name, source:('Vehicle '+v.number).trim(),
      blocked:assigned.has(v.id) ? 'On work order' : v.status!=='active' ? 'Vehicle '+v.status : v.expiredInsurance ? 'Insurance expired' : v.expiredRegistration ? 'Registration expired' : '' })),
    ...capital.map(a=>({ key:'capital:'+a.id, name:a.name, source:'Books fixed asset' })),
  ];
  return items.map(a=>({ ...a, group:'equipment', unit:'item', onHandMilli:'1000' }));
}

async function stockFor(db, scope, books) {
  const local = await db.all(`SELECT id, name, sku, unit, on_hand_milli, minimum_milli FROM ros_supply_items
    WHERE workspace_id=? AND project_id=? ORDER BY name,id`, scope);
  const items = books ? await db.all(`SELECT id, name, sku, unit, on_hand_milli, reorder_at_milli AS minimum_milli
    FROM books_inventory_items WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name,id`, scope) : [];
  const locations = books && items.length ? await db.all(`SELECT l.item_id, s.name, l.on_hand_milli FROM field_stock_levels l
    JOIN field_stock_locations s ON s.workspace_id=l.workspace_id AND s.project_id=l.project_id AND s.id=l.location_id
    WHERE l.workspace_id=? AND l.project_id=? AND s.active=1 ORDER BY s.name`, scope) : [];
  const counts = new Map();
  for (const l of locations) {
    if (!counts.has(l.item_id)) counts.set(l.item_id, []);
    counts.get(l.item_id).push({ name:l.name, quantity:fmtQty(l.on_hand_milli) });
  }
  const item = (row, local) => ({
    key:(local ? 'stock:' : 'books:')+row.id, group:'inventory', name:row.name, sku:row.sku, unit:row.unit,
    onHandMilli:String(row.on_hand_milli), minimum:fmtQty(row.minimum_milli), local,
    source:local ? 'Supply' : 'Books inventory', locations:local ? [] : counts.get(row.id) || [],
  });
  return [...local.map(r=>item(r,true)), ...items.map(r=>item(r,false))];
}

export async function strategySources(db, scope, books) {
  // Match the Field calendar's two-hour default when an end time wasn't provided.
  const busy = await db.all(`SELECT crew_id, vehicle_id FROM field_work_orders WHERE workspace_id=? AND project_id=?
    AND (status='in_progress' OR (status IN ('dispatched','viewed','accepted')
      AND scheduled_start<=UTC_TIMESTAMP() AND COALESCE(scheduled_end, scheduled_start+INTERVAL 2 HOUR)>UTC_TIMESTAMP()))`,scope);
  const crews = new Set(busy.map(w=>w.crew_id).filter(Boolean));
  const fleet = new Set(busy.map(w=>w.vehicle_id).filter(Boolean));
  return [
    ...await peopleFor(db, scope, crews),
    ...await equipmentFor(db, scope, books, fleet),
    ...await stockFor(db, scope, books),
  ];
}
