// Owner-only operational readiness. No ledger postings, external notifications or automatic dispatch.
import { txRetry, fail } from '../crm/store.js';
import { permissionsFor } from '../field/team.js';
import { appsFor } from '../entitlements.js';
import { writeFleet } from './fleet-service.js';

const day = value => value ? value.toISOString().slice(0, 10) : null;
const hours = tenths => tenths == null ? null : Number(tenths) / 10;
const rank = ['blocked', 'overdue', 'due', 'unconfigured', 'ready'];
const daysBetween = (first, second) => Math.round((Date.parse(second) - Date.parse(first)) / 86400000);

function plan(row) {
  return {
    id: Number(row.id), title: row.title, everyDays: row.every_days, everyMiles: row.every_miles, everyHours: hours(row.every_tenths),
    dueOn: day(row.due_on), dueMiles: row.due_miles, dueHours: hours(row.due_tenths), lastServiceOn: day(row.last_service_on)
  };
}

function summarize(item, today) {
  const alerts = [];
  const dates = [];
  let overdue = false;
  let due = false;
  let blocked = item.reason ? 'Out of service' : item.vehicleStatus && item.vehicleStatus !== 'active' ? 'Vehicle unavailable' : '';
  if (blocked) alerts.push(blocked);
  for (const [label, value] of [['Insurance', item.insurance], ['Registration', item.registration]]) {
    if (!value) continue;
    dates.push(value);
    if (today > value) {
      alerts.push(label + ' expired ' + value);
      blocked ||= label + ' expired';
      overdue = true;
    } else if (daysBetween(today, value) <= 30) {
      alerts.push(label + ' expires ' + value);
      due = true;
    }
  }
  for (const task of item.plans) {
    const warnings = [];
    const limits = [];
    let past = false;
    if (task.dueOn) {
      dates.push(task.dueOn);
      limits.push(task.dueOn);
      if (task.dueOn < today) past = true;
      if (daysBetween(today, task.dueOn) <= 30) warnings.push(task.dueOn);
    }
    for (const [target, current, interval, unit] of [
      [task.dueMiles, item.miles, task.everyMiles, 'mi'], [task.dueHours, item.hours, task.everyHours, 'hr']
    ]) {
      if (target == null) continue;
      limits.push(target + ' ' + unit);
      if (current == null) { warnings.push('record ' + unit); continue; }
      const left = Math.round((target - current) * 10) / 10;
      if (left < 0) past = true;
      if (left <= interval / 10) warnings.push(Math.abs(left) + ' ' + unit + (left < 0 ? ' over' : ' left'));
    }
    task.limit = limits.join(' or ');
    task.status = past ? 'overdue' : warnings.length ? 'due' : 'ready';
    if (warnings.length) {
      overdue ||= past;
      due = true;
      alerts.push(task.title + (past ? ' overdue · ' : ' due · ') + warnings.join(' · '));
    }
  }
  if (blocked && item.holds) alerts.push('Review ' + item.holds + ' active hold(s)');
  if (blocked && item.orders) alerts.push('Review ' + item.orders + ' open work order(s)');
  const status = blocked ? 'blocked' : overdue ? 'overdue' : due ? 'due' : item.plans.length ? 'ready' : 'unconfigured';
  return { ...item, alerts, blocked, status, nextDueOn: dates.sort()[0] || null };
}

// Keep the same source boundaries as strategy-sources equipmentFor. Do not expose
// stock, tax basis, contact info, VIN or vehicle notes when checking readiness.
async function resources(db, ids, books) {
  const vehicles = await db.all(`SELECT v.id,v.name,v.number,v.revision,v.odometer,v.status,v.insurance_expires_on,v.registration_expires_on,
 (SELECT COUNT(*) FROM field_work_orders w WHERE w.workspace_id=v.workspace_id AND w.project_id=v.project_id AND w.vehicle_id=v.id
 AND w.status IN ('draft','dispatched','viewed','accepted','in_progress')) AS orders
 FROM field_vehicles v WHERE v.workspace_id=? AND v.project_id=? AND v.archived_at IS NULL`, ids);
  const assets = await db.all('SELECT id,name,category FROM field_facility_assets WHERE workspace_id=? AND project_id=? AND active=1', ids);
  const capital = books ? await db.all(`SELECT a.id,a.name FROM books_fixed_assets a WHERE a.workspace_id=? AND a.project_id=?
 AND a.disposed_on IS NULL AND a.placed_in_service_on<=CURRENT_DATE AND NOT EXISTS
 (SELECT 1 FROM field_vehicles v WHERE v.workspace_id=a.workspace_id AND v.project_id=a.project_id AND v.fixed_asset_id=a.id)`, ids) : [];
  return [
    ...vehicles.map(v => ({
      key: 'vehicle:' + v.id, name: v.name, source: ('Vehicle ' + v.number).trim(), miles: v.odometer, vehicleRevision: v.revision, vehicleStatus: v.status,
      insurance: day(v.insurance_expires_on), registration: day(v.registration_expires_on), orders: Number(v.orders)
    })),
    ...assets.map(a => ({ key: 'asset:' + a.id, name: a.name, source: a.category || 'Equipment' })),
    ...capital.map(c => ({ key: 'capital:' + c.id, name: c.name, source: 'Books fixed asset' }))
  ];
}

async function current(db, scope, apps, write) {
  const ids = [scope.workspaceId, scope.projectId];
  const project = await db.get('SELECT id,name,UTC_DATE() AS today FROM projects WHERE workspace_id=? AND id=?' + (write ? ' FOR UPDATE' : ''), ids);
  if (!project) fail(404, 'Project not found.');
  const owner = await db.get("SELECT id FROM users WHERE workspace_id=? AND id=? AND role='owner' AND deactivated_at IS NULL", [scope.workspaceId, scope.userId]);
  const grants = await permissionsFor(scope, db);
  if (!owner || (scope.role && scope.role !== 'owner') || !apps.has('field') || !grants.has('admin')) fail(403, 'Field owner access required.');
  const money = grants.has('money.view') && scope.canMoney !== false;
  const canCost = money && grants.has('money.edit') && scope.canEditMoney !== false;
  const books = money && apps.has('books') && grants.has('books.view');
  const today = day(project.today);
  const records = await db.all(`SELECT l.resource_key,l.revision,l.miles,l.hours_tenths,l.last_read_on,l.out_reason,l.insurance,l.registration
 FROM ros_fleet_log l JOIN (SELECT resource_key,MAX(revision) AS rev FROM ros_fleet_log
 WHERE workspace_id=? AND project_id=? GROUP BY resource_key) r ON r.rev=l.revision AND r.resource_key=l.resource_key
 WHERE l.workspace_id=? AND l.project_id=?`, [...ids, ...ids]);
  const state = new Map(records.map(r => [r.resource_key, r]));
  const revision = records.reduce((max, r) => Math.max(max, Number(r.revision)), 0);
  const counts = await db.all(`SELECT resource_key,COUNT(*) AS n FROM ros_resource_allocations
 WHERE workspace_id=? AND project_id=? AND closed_at IS NULL AND status='active' GROUP BY resource_key`, ids);
  const holds = new Map(counts.map(r => [r.resource_key, Number(r.n)]));
  const plans = new Map();
  for (const r of await db.all(`SELECT id,resource_key,title,every_days,every_miles,every_tenths,due_on,due_miles,due_tenths,last_service_on
 FROM ros_fleet_plans WHERE workspace_id=? AND project_id=? AND closed_at IS NULL ORDER BY due_on,id`, ids)) {
    if (!plans.has(r.resource_key)) plans.set(r.resource_key, []);
    plans.get(r.resource_key).push(plan(r));
  }
  const items = (await resources(db, ids, books)).map(resource => {
    const r = state.get(resource.key);
    return summarize({
      miles: r?.miles ?? null, hours: hours(r?.hours_tenths), insurance: day(r?.insurance), registration: day(r?.registration),
      ...resource, reason: r?.out_reason || '', lastReadOn: day(r?.last_read_on), plans: plans.get(resource.key) || [], holds: holds.get(resource.key) || 0
    }, today);
  }).sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status) || (a.nextDueOn || '~').localeCompare(b.nextDueOn || '~') || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  return { name: project.name, revision, today, items, money, canCost };
}

export async function readFleetReadiness(scope, db = null, apps = null) {
  apps ||= await appsFor(scope.workspaceId);
  const get = async conn => {
    const { items } = await current(conn, scope, apps, false);
    return Object.fromEntries(items.map(({ key, name, blocked, status, alerts, nextDueOn, plans }) => [key, { key, name, blocked, status, alerts, nextDueOn, hasPlan:plans.length>0 }]));
  };
  return db ? get(db) : txRetry(get);
}

function textYear(value, today) {
  if (typeof value !== 'string' || !/^[0-9]{4}$/.test(value) || value < '1900' || value > today.slice(0, 4)) fail(400, 'Choose a calendar year through this year.');
  return value;
}

export async function readFleet(scope, key = null, exportYear = null) {
  const apps = await appsFor(scope.workspaceId);
  return txRetry(async db => {
    const view = await current(db, scope, apps, false);
    const selected = key ? view.items.find(i => i.key === key) : view.items[0] || null;
    if (key && !selected) fail(404, 'Equipment not found.');
    const ids = [scope.workspaceId, scope.projectId, selected?.key];
    const exporting = exportYear !== null;
    const year = textYear(exportYear || view.today.slice(0, 4), view.today);
    if (exporting && !selected) fail(404, 'Equipment not found.');
    const yearToDate = selected && view.money && !exporting ? await db.get(`SELECT
      COALESCE(SUM(cost_cents),0) AS knownCents,COUNT(*)-COUNT(cost_cents) AS missingCosts,COUNT(*) AS workCount
      FROM ros_fleet_log WHERE workspace_id=? AND project_id=? AND resource_key=? AND action IN ('service','repair')
      AND occurred_on BETWEEN ? AND ?`, [...ids, year + '-01-01', view.today]) : null;
    if (yearToDate) yearToDate.knownCents = Number(yearToDate.knownCents);
    const history = selected ? await db.all(`SELECT action,occurred_on,miles,hours_tenths,title,note,vendor,cost_cents,insurance,registration
    FROM ros_fleet_log WHERE workspace_id=? AND project_id=? AND resource_key=?`+
      (exporting ? ' AND occurred_on BETWEEN ? AND ? ORDER BY revision LIMIT 10001' : ' ORDER BY revision DESC LIMIT 60'),
      exporting ? [...ids, year + '-01-01', year + '-12-31'] : ids) : [];
    if (history.length > 10000) fail(413, 'This year has more than 10,000 entries. No partial report was downloaded.');
    return {
      ...view, selected, year, yearToDate, history: history.map(r => ({
        action: r.action, on: day(r.occurred_on), miles: r.miles, hours: hours(r.hours_tenths), title: r.title,
        note: r.note, vendor: r.vendor, costCents: view.money ? r.cost_cents : null, insurance: day(r.insurance), registration: day(r.registration)
      }))
    };
  });
}

export async function changeFleet(scope, input) {
  const apps = await appsFor(scope.workspaceId);
  return txRetry(async db => {
    const view = await current(db, scope, apps, true);
    if (String(input?.revision) !== String(view.revision)) fail(409, 'Fleet records changed. Check the latest readings and try again.');
    return writeFleet(db, scope, view, input);
  });
}
