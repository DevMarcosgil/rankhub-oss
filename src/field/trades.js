// Trades for insurance estimates (migration 382). A trade is a name and an hourly rate in cents.
// The rate stays null until someone types one. Nothing here is seeded, and nothing copies a price onto a line.
// Every query filters by workspace_id and project_id.
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { laborOffer } from './estimating-math.js';

export const MAX_RATE_CENTS = 1000000; // $10,000 an hour, the most a trade rate may be
export const MAX_HOURS_PER_UNIT = 10000; // labor hours per unit, the most a line may carry
export const MAX_LABOR_CENTS = 2000000000; // a labor unit price, the most a line stores

const out = (r) => ({
  id: Number(r.id),
  name: r.name,
  hourly_rate_cents: r.hourly_rate_cents == null ? null : Number(r.hourly_rate_cents),
});

function dollarsToCents(raw) {
  const t = String(raw ?? '').trim().replace(/[$,\s]/g, '');
  if (t === '') return null;
  if (!/^(\d+)(\.\d{1,2})?$/.test(t)) fail(400, 'Hourly rate must be a dollar amount like 45 or 45.50, or blank.');
  const [d, c = ''] = t.split('.');
  const n = Number(d) * 100 + Number((c + '00').slice(0, 2));
  if (!Number.isSafeInteger(n) || n > MAX_RATE_CENTS) fail(400, 'Hourly rate must be $10,000 an hour or less.');
  return n;
}

function centsOf(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_RATE_CENTS) fail(400, 'Hourly rate must be whole cents from 0 to 1000000, or blank.');
  return n;
}

// undefined = leave the stored rate alone. null = clear it. A number = store it.
export function rateFromInput(input = {}) {
  if (Object.prototype.hasOwnProperty.call(input, 'rate')) return dollarsToCents(input.rate);
  const clear = input.clear_rate === true || input.clear_rate === 1 || input.clear_rate === '1';
  if (clear) return null;
  if (Object.prototype.hasOwnProperty.call(input, 'hourly_rate_cents') && input.hourly_rate_cents !== undefined && input.hourly_rate_cents !== '') return centsOf(input.hourly_rate_cents);
  return undefined;
}

export async function listTrades(scope) {
  const rows = await q('SELECT id, name, hourly_rate_cents FROM field_trades WHERE workspace_id=? AND project_id=? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  return rows.map(out);
}

export async function readTrade(scope, id) {
  const row = await one('SELECT id, name, hourly_rate_cents FROM field_trades WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Trade'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Trade not found');
  return out(row);
}

async function nameTaken(db, scope, name, exceptId) {
  const row = await db.get('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=? AND LOWER(name)=LOWER(?) AND id<>?', [scope.workspaceId, scope.projectId, name, exceptId || 0]);
  if (row) fail(409, `A trade named "${name}" is already in this project.`);
}

export async function saveTrade(scope, input = {}) {
  const name = str(input.name, { max: 60, min: 1, label: 'Trade name' });
  const rate = rateFromInput(input);
  return tx(async (db) => {
    if (input.id) {
      const id = idOf(input.id, 'Trade');
      const cur = await db.get('SELECT id, name, hourly_rate_cents FROM field_trades WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Trade not found');
      await nameTaken(db, scope, name, id);
      const next = rate === undefined ? (cur.hourly_rate_cents == null ? null : Number(cur.hourly_rate_cents)) : rate;
      try {
        await db.run('UPDATE field_trades SET name=?, hourly_rate_cents=? WHERE id=? AND workspace_id=? AND project_id=?', [name, next, id, scope.workspaceId, scope.projectId]);
      } catch (e) { if (e.code === 'ER_DUP_ENTRY' || e.errno === 1062) fail(409, `A trade named "${name}" is already in this project.`); throw e; }
      return out({ id, name, hourly_rate_cents: next });
    }
    await nameTaken(db, scope, name, 0);
    const next = rate === undefined ? null : rate;
    try {
      const r = await db.run('INSERT INTO field_trades (workspace_id, project_id, name, hourly_rate_cents) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, next]);
      return out({ id: r.insertId, name, hourly_rate_cents: next });
    } catch (e) { if (e.code === 'ER_DUP_ENTRY' || e.errno === 1062) fail(409, `A trade named "${name}" is already in this project.`); throw e; }
  });
}

export async function deleteTrade(scope, input = {}) {
  const yes = input.confirm === true || input.confirm === 1 || input.confirm === '1';
  if (!yes) fail(400, 'Tick confirm to delete this trade.');
  return tx(async (db) => {
    const id = idOf(input.id, 'Trade');
    const cur = await db.get('SELECT id, name FROM field_trades WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Trade not found');
    // Lines that pointed at this trade lose the link (their labor price stays). Scoped like every other write.
    await db.run('UPDATE field_estimate_items SET trade_id=NULL WHERE trade_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_trades WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    return { id, name: cur.name, deleted: true };
  });
}

// The suggestion for one estimate line. The line links to its trade by trade_id (a column, never the name text).
// trades is the project's list with rates (the caller passes it only to a money.view user). No link, no hours,
// or no rate above 0 gives null: nothing is offered.
export function offerForLine(line, trades) {
  if (!line || line.kind !== 'item') return null;
  if (line.trade_id == null) return null;
  const trade = (trades || []).find((t) => Number(t.id) === Number(line.trade_id)) || null;
  return laborOffer(line.labor_hours_per_unit, trade);
}

// The trade ids a line may point at: this project's trades only. A null is "no trade". Anything else is 404.
export async function tradeLinkFor(db, scope, raw) {
  if (raw.trade_id === undefined) return undefined;
  if (raw.trade_id === null || raw.trade_id === '') return null;
  const id = idOf(raw.trade_id, 'Trade');
  const row = await db.get('SELECT id FROM field_trades WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Trade not found');
  return Number(row.id);
}
