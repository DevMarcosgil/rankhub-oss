import { str, fail } from '../crm/store.js';

const text = (value, max, label, min = 0) => str(value, { max, label, min });
const tenths = value => value == null ? null : Math.round(value * 10);

function number(value, label, places = 0, max = 99999999, positive = false) {
  const s = text(value, 20, label);
  if (!s) return null;
  const valid = [/^\d+$/, /^\d+(\.\d)?$/, /^\d+(\.\d{1,2})?$/][places];
  if (!valid.test(s)) fail(400, 'Check ' + label + '.');
  const [whole, fraction = ''] = s.split('.');
  const n = Number(whole) * (10 ** places) + Number(fraction.padEnd(places, '0'));
  if (!Number.isSafeInteger(n) || n > max || (positive && !n)) fail(400, 'Check ' + label + '.');
  return n;
}
function date(value) {
  const s = text(value, 10, 'Date');
  if (!s) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(s) || !Number.isFinite(d.valueOf()) || s < '1900-01-01' || s > '9999-12-31' || d.toISOString().slice(0, 10) !== s) fail(400, 'Use a valid date.');
  return s;
}
function advance(on, days) {
  if (!days) return null;
  const d = new Date(on + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return date(d.toISOString().slice(0, 10));
}
function plus(value, interval, label) {
  if (interval == null) return null;
  if (value == null) fail(400, 'Log ' + label + ' before setting this interval.');
  if (value + interval > 99999999) fail(400, 'The next ' + label + ' reading is too large.');
  return value + interval;
}

async function create(db, ids, userId, view, input, action) {
  const vehicle = action === 'vehicle';
  const name = text(input.name, vehicle ? 80 : 160, 'Name', 1);
  const prefix = vehicle ? 'vehicle:' : 'asset:';
  if (view.items.some(i => i.key.startsWith(prefix) && i.name.toLowerCase() === name.toLowerCase())) fail(409, 'That name is already on the register. Add a unit number to distinguish it.');
  let row;
  if (vehicle) {
    const unit = text(input.number, 20, 'Unit number');
    if (unit && view.items.some(i => i.key.startsWith(prefix) && i.source.toLowerCase() === ('Vehicle ' + unit).toLowerCase())) fail(409, 'That unit number is already in use.');
    const location = await db.run(`INSERT INTO field_stock_locations (workspace_id,project_id,kind,name) VALUES (?,?,'vehicle',?)`, [...ids, name]);
    row = await db.run(`INSERT INTO field_vehicles (workspace_id,project_id,name,number,location_id,created_by) VALUES (?,?,?,?,?,?)`,
      [...ids, name, unit, location.insertId, userId]);
  } else {
    row = await db.run(`INSERT INTO field_facility_assets (workspace_id,project_id,name,category,location) VALUES (?,?,?,?,?)`,
      [...ids, name, text(input.category, 60, 'Category'), text(input.location, 120, 'Location')]);
  }
  return { key: prefix + row.insertId, name, miles: null, hours: null, lastReadOn: null, reason: '', insurance: null, registration: null, vehicleStatus: vehicle ? 'active' : null };
}

function meter(item, input, action, on) {
  const miles = number(input.miles, 'miles');
  const hours = number(input.hours, 'hours', 1);
  if (miles == null && hours == null) {
    if (action === 'meter') fail(400, 'Enter miles, hours or both.');
    return;
  }
  if (on < item.lastReadOn || (miles != null && miles < item.miles) || (hours != null && hours < tenths(item.hours))) fail(400, 'Readings and dates cannot go backwards.');
  if (action === 'meter' && on === item.lastReadOn && (miles == null || miles === item.miles) && (hours == null || hours === tenths(item.hours))) fail(400, 'This reading is already logged.');
  if (miles != null) item.miles = miles;
  if (hours != null) item.hours = hours / 10;
  item.lastReadOn = on;
}

async function plan(db, ids, item, input, today) {
  const title = text(input.title, 120, 'Service name', 1);
  if (item.plans.some(p => p.title.toLowerCase() === title.toLowerCase())) fail(409, 'This service is already scheduled.');
  const days = number(input.days, 'days', 0, 3650, true);
  const miles = number(input.everyMiles, 'miles', 0, 9999999, true);
  const hours = number(input.everyHours, 'hours', 1, 9999999, true);
  const dueOn = date(input.dueOn) || advance(today, days);
  const firstMiles = number(input.firstMiles, 'first mileage');
  const firstHours = number(input.firstHours, 'first hours', 1);
  if ((firstMiles != null && !miles) || (firstHours != null && !hours)) fail(400, 'Enter a repeat interval for each first meter target.');
  const dueMiles = plus(item.miles, miles, 'miles');
  const dueHours = plus(tenths(item.hours), hours, 'hours');
  if (!dueOn && !miles && !hours) fail(400, 'Choose a due date or at least one service interval.');
  const row = await db.run(`INSERT INTO ros_fleet_plans
  (workspace_id,project_id,resource_key,title,every_days,every_miles,every_tenths,due_on,due_miles,due_tenths)
  VALUES (?,?,?,?,?,?,?,?,?,?)`, [...ids, item.key, title, days, miles, hours, dueOn, firstMiles ?? dueMiles, firstHours ?? dueHours]);
  return { id: row.insertId, title };
}

async function service(db, ids, item, input, on, retire) {
  const target = item.plans.find(p => String(p.id) === text(input.planId, 18, 'Plan', 1));
  if (!target) fail(404, 'Open service plan not found.');
  const match = [...ids, item.key, target.id];
  if (!retire) {
    if (on < item.lastReadOn || on < target.lastServiceOn) fail(400, 'Service cannot predate the latest reading or service.');
    if ((target.everyMiles && !String(input.miles ?? '').trim()) || (target.everyHours && !String(input.hours ?? '').trim())) fail(400, 'Confirm the current readings for this service.');
    if (target.everyDays || target.everyMiles || target.everyHours) {
      const dueOn = advance(on, target.everyDays);
      await db.run(`UPDATE ros_fleet_plans SET due_on=?,due_miles=?,due_tenths=?,last_service_on=?
       WHERE workspace_id=? AND project_id=? AND resource_key=? AND id=? AND closed_at IS NULL`,
        [dueOn, plus(item.miles, target.everyMiles, 'miles'), plus(tenths(item.hours), tenths(target.everyHours), 'hours'), on, ...match]);
      return { ...target, next: dueOn };
    }
  }
  await db.run(`UPDATE ros_fleet_plans SET closed_at=UTC_TIMESTAMP(3),last_service_on=IF(?,last_service_on,?)
    WHERE workspace_id=? AND project_id=? AND resource_key=? AND id=? AND closed_at IS NULL`, [retire, on, ...match]);
  return target;
}

// The caller acquires the project lock before reading the snapshot. Fleet and resource
// reservations take that same lock. Each accepted command appends exactly one event.
export async function writeFleet(db, scope, view, input) {
  const ids = [scope.workspaceId, scope.projectId];
  const action = text(input.action, 16, 'Action', 1);
  const creating = ['vehicle', 'asset'].includes(action);
  const item = creating ? await create(db, ids, scope.userId, view, input, action) : view.items.find(i => i.key === input.key);
  if (!item) fail(404, 'Equipment not found.');
  const [kind, resourceId] = item.key.split(':');
  const needsReason = ['stop', 'resume', 'service', 'repair', 'retire', 'undoMeter'].includes(action);
  const note = text(input.note, 240, 'Reason or work performed', needsReason ? 1 : 0);
  const on = date(input.on) || view.today;
  if (on > view.today || (on !== view.today && !['meter', 'service', 'repair'].includes(action))) fail(400, 'Check the date of this record.');
  let work = null, vendor = '', cost = null;
  let status = item.vehicleStatus;
  if (creating || ['meter', 'service', 'repair'].includes(action)) meter(item, input, action, on);
  if (creating) {
    item.insurance = date(input.insurance);
    item.registration = date(input.registration);
  } else if (action === 'undoMeter') {
    // An earlier reading cannot be removed under a later plan, repair or service.
    // Append the correction instead of rewriting the original evidence.
    const [last, previous] = await db.all(`SELECT action,miles,hours_tenths,last_read_on
      FROM ros_fleet_log WHERE workspace_id=? AND project_id=? AND resource_key=?
      ORDER BY revision DESC LIMIT 2`, [...ids, item.key]);
    if (!previous || last.action !== 'meter' || last.miles !== item.miles || last.hours_tenths !== tenths(item.hours)) {
      fail(409, 'Only a new meter entry with a prior record can be reversed. Review the latest history.');
    }
    item.miles = previous.miles;
    item.hours = previous.hours_tenths == null ? null : previous.hours_tenths / 10;
    item.lastReadOn = previous.last_read_on;
  } else if (action === 'documents') {
    const insurance = date(input.insurance) || item.insurance;
    const registration = date(input.registration) || item.registration;
    if (insurance === item.insurance && registration === item.registration) fail(400, 'Enter a new expiration date.');
    item.insurance = insurance;
    item.registration = registration;
  } else if (action === 'stop' || action === 'resume') {
    const stop = action === 'stop';
    if (stop === Boolean(item.reason)) fail(409, 'The service status changed.');
    if (kind === 'vehicle') {
      if (status !== (stop ? 'active' : 'maintenance')) fail(409, 'Vehicle status changed in Field. Check it before proceeding.');
      status = stop ? 'maintenance' : 'active';
    }
    item.reason = stop ? note : '';
  } else if (action === 'plan') {
    work = await plan(db, ids, item, input, view.today);
  } else if (action === 'retire') {
    work = await service(db, ids, item, input, on, true);
  } else if (action === 'service' || action === 'repair') {
    vendor = text(input.vendor, 100, 'Vendor');
    cost = number(input.cost, 'cost', 2, 99999999999);
    if (cost != null && !view.canCost) fail(403, 'Cost access required.');
    work = action === 'service' ? await service(db, ids, item, input, on, false) : { title: 'Repair' };
    if (kind === 'asset') {
      await db.run(`INSERT INTO field_asset_service_records
       (workspace_id,project_id,asset_id,serviced_on,kind,summary,cost_cents,vendor,next_due_on,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [...ids, resourceId, on, action, work.title + ' · ' + note, cost, vendor, work.next || null, scope.userId]);
    }
  } else if (action !== 'meter') fail(400, 'Unknown fleet action.');
  if (kind === 'vehicle' && !['plan', 'retire'].includes(action)) {
    const result = await db.run(`UPDATE field_vehicles SET odometer=?,insurance_expires_on=?,registration_expires_on=?,status=?,revision=revision+1
      WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL AND status=? AND revision=?`,
      [item.miles, item.insurance, item.registration, status, ...ids, resourceId, item.vehicleStatus, item.vehicleRevision ?? 1]);
    if (!result.affectedRows) fail(409, 'Vehicle changed in Field. Reload and check its status.');
  }
  await db.run(`INSERT INTO ros_fleet_log
   (workspace_id,project_id,revision,resource_key,actor_id,action,occurred_on,miles,hours_tenths,last_read_on,insurance,registration,out_reason,
    title,note,vendor,cost_cents,plan_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...ids, view.revision + 1, item.key, scope.userId, action, on, item.miles, tenths(item.hours), item.lastReadOn, item.insurance, item.registration,
    item.reason, work?.title || '', note, vendor, cost, work?.id || null]);
  return { key: item.key, action, revision: view.revision + 1 };
}
