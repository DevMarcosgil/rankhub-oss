// src/workspace-restore.js - the way back in (G-19 exit test). src/account-export.js takes a whole
// workspace out as one ZIP of per-table CSVs; this module puts that ZIP into a FRESH, EMPTY database
// (a new self-host install) and then proves the copy: every table is re-read through the export's own
// tableCsv and compared with the row count and csv_sha256 recorded in manifest.json at build time.
//
// Why from the CSVs and not a SQL dump: the CSVs are what every export ever built already contains
// (a restore.sql would only exist in exports built after it shipped), zipEntries already reads an
// archive back, and parameterized INSERTs keep every restored value a bound parameter instead of
// SQL text carried inside a ZIP.
//
// Safety shape:
//   - The target must not already hold the workspace id; the restore refuses, it never merges.
//   - One connection, FOREIGN_KEY_CHECKS off only for the load, back on in a finally.
//   - A target column that is NOT NULL, has no default and is not in the export aborts the restore
//     with the column named - the module never invents values. One deliberate exception below.
//
// What a restore cannot bring back (the export format itself cannot express these; they are losses
// of the format, stated here rather than discovered later):
//   - Credentials: password hashes, API keys, tokens and webhook secrets never leave in an export.
//     users.password_hash is the one required column with no exportable value, so restored users get
//     RESTORED_PASSWORD_HASH - a string verifyPassword always rejects - and each person sets a new
//     password through the forgot-password flow.
//   - NULL vs empty string: the CSV writes both as an empty cell. The way back uses the target
//     column's nullability: an empty cell in a NULLABLE column is NULL (nullable columns with
//     unique keys - crm_contacts' external id pair - cannot be restored any other way), and in a
//     NOT NULL text column it is ''. The one loss that remains: a genuine empty string stored in
//     a nullable column restores as NULL. Secret-scrubbed JSON text stays scrubbed, as exported.
//   - A text value that begins with an apostrophe followed by a formula trigger (=, +, -, @) is
//     indistinguishable from the export's formula-guard output and restores without the apostrophe.
//   - File bytes: photos/documents are inventoried in files/manifest.csv, not re-imported.
import fs from 'node:fs';
import { zipEntries } from './util/zip.js';
import { parseCsv, formulaSafe } from './util/csv.js';
import { schemaTables, planTable, tableCsv } from './account-export.js';

export const RESTORED_PASSWORD_HASH = '!restored-no-password-set';
// Columns a restore fills because the table cannot be inserted without them and the export can
// never carry their values. A missing workspace_id is filled with the export's own workspace id
// (every exported row belongs to it; the users allowlist filters by it but does not carry it).
// Anything else missing aborts the restore (see the header).
const FILL = { users: { password_hash: RESTORED_PASSWORD_HASH } };
const TEXT_TYPES = new Set(['varchar', 'char', 'text', 'tinytext', 'mediumtext', 'longtext', 'enum', 'set']);
const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;
const BATCH = 500;

// The export writes Dates as ISO strings and the pool reads DATETIME in UTC; the same shape on the
// way in keeps the value identical. '' follows the nullability rule in the header.
function coerce(value, type, nullable) {
  if (value === '') return nullable ? null : (TEXT_TYPES.has(type) ? '' : null);
  if (type === 'date') return value.slice(0, 10);
  if (type === 'datetime' || type === 'timestamp') return value.replace('T', ' ').replace(/Z$/, '');
  return value;
}
// The export's formula guard prepends one apostrophe to a text cell a spreadsheet would run.
// That apostrophe is formatting, not data: take it back off when the cell is exactly the guard's output.
function unguard(value, type) {
  if (!TEXT_TYPES.has(type) || !value.startsWith("'")) return value;
  const rest = value.slice(1);
  return formulaSafe(rest) === value ? rest : value;
}

function parseTableCsv(text, name) {
  const rows = parseCsv(text, { maxBytes: Buffer.byteLength(text, 'utf8') + 1 });
  if (!rows.length) throw new Error(`${name}.csv is empty`);
  const [header, ...data] = rows;
  for (const h of header) if (!SAFE_NAME.test(h)) throw new Error(`${name}.csv has an unsafe column name: ${h}`);
  return { header, data };
}

async function columnMeta(conn) {
  const [rows] = await conn.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, EXTRA AS e
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`);
  const by = new Map();
  for (const r of rows) {
    if (!by.has(String(r.t))) by.set(String(r.t), new Map());
    by.get(String(r.t)).set(String(r.c), { nullable: String(r.n) === 'YES', def: r.d, extra: String(r.e || '') });
  }
  return by;
}

async function insertTable(conn, name, text, targetTables, meta, workspaceId) {
  const cols = targetTables.get(name);
  if (!cols) throw new Error(`Table ${name} is not in the target schema`);
  const typeOf = new Map(cols.map((c) => [c.name, c.type]));
  const { header, data } = parseTableCsv(text, name);
  for (const h of header) if (!typeOf.has(h)) throw new Error(`${name}.csv names a column the target does not have: ${h}`);
  const insertCols = [...header];
  const fills = [];
  for (const [col, m] of meta.get(name) || []) {
    if (m.nullable || m.def !== null || /auto_increment/i.test(m.extra) || header.includes(col)) continue;
    const fill = col === 'workspace_id' ? workspaceId : FILL[name]?.[col];
    if (fill === undefined) throw new Error(`Cannot restore ${name}: column ${col} is required, has no default, and is not in the export`);
    insertCols.push(col); fills.push(fill);
  }
  const colList = insertCols.map((c) => `\`${c}\``).join(', ');
  const nullableOf = (col) => meta.get(name)?.get(col)?.nullable !== false;
  for (let i = 0; i < data.length; i += BATCH) {
    const batch = data.slice(i, i + BATCH);
    const values = [];
    const tuples = batch.map((row) => {
      const cells = header.map((h, j) => coerce(unguard(String(row[j] ?? ''), typeOf.get(h)), typeOf.get(h), nullableOf(h)));
      for (const f of fills) cells.push(f);
      values.push(...cells);
      return `(${cells.map(() => '?').join(',')})`;
    });
    await conn.query(`INSERT INTO \`${name}\` (${colList}) VALUES ${tuples.join(',')}`, values);
  }
  return data.length;
}

async function verifyTable(db, workspaceId, entry, targetTables) {
  const base = { table: entry.table, rows: 0, expectedRows: entry.rows, checksumOk: null, ok: false };
  const cols = targetTables.get(entry.table);
  if (!cols) return { ...base, reason: 'table is not in the target schema' };
  const plan = planTable(entry.table, cols);
  if (plan.skip) return { ...base, reason: `target plan skips it: ${plan.skip}` };
  const out = await tableCsv(workspaceId, entry.table, plan, db);
  const checksumOk = entry.csv_sha256 ? out.checksum === entry.csv_sha256 : null;
  return { ...base, rows: out.rows, checksumOk, ok: out.rows === entry.rows && checksumOk !== false };
}

// target: a mysql2 promise Pool for the TARGET database (never the source pool). The database must
// already be migrated and must not hold this workspace. Returns the verification report.
export async function restoreWorkspaceExport({ path: zipPath, buffer, target }) {
  const data = buffer ?? fs.readFileSync(zipPath);
  const entries = new Map(zipEntries(data).map((e) => [e.name, e.data]));
  if (!entries.has('manifest.json')) throw new Error('Not a RankHub account export: manifest.json is missing');
  const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  if (!entries.has('workspaces.csv')) throw new Error('Not a RankHub account export: workspaces.csv is missing');
  const wsCsv = parseTableCsv(entries.get('workspaces.csv').toString('utf8'), 'workspaces');
  if (!wsCsv.data.length) throw new Error('The export holds no workspace row');
  const workspaceId = Number(wsCsv.data[0][wsCsv.header.indexOf('id')]);
  if (!Number.isInteger(workspaceId) || workspaceId < 1) throw new Error('The export workspace id is unreadable');

  const conn = await target.getConnection();
  try {
    const run = async (sql, params = []) => (await conn.query(sql, params))[0];
    const db = { run };
    const held = await run('SELECT id FROM workspaces WHERE id=?', [workspaceId]);
    if (held.length) throw new Error(`Target already holds workspace ${workspaceId}; restore into an empty database`);
    const targetTables = await schemaTables(db);
    const meta = await columnMeta(conn);
    await run("SET time_zone = '+00:00'");
    await run('SET FOREIGN_KEY_CHECKS=0');
    try {
      const names = manifest.tables.map((t) => t.table);
      const ordered = ['workspaces', 'users', ...names.filter((n) => n !== 'workspaces' && n !== 'users').sort()];
      for (const name of ordered) {
        const entry = manifest.tables.find((t) => t.table === name);
        if (!entry) continue;
        const csv = entries.get(`${name}.csv`);
        if (!csv) { if (entry.rows > 0) throw new Error(`Export is missing ${name}.csv`); continue; }
        const n = await insertTable(conn, name, csv.toString('utf8'), targetTables, meta, workspaceId);
        if (n !== entry.rows) throw new Error(`${name}: restored ${n} of ${entry.rows} rows`);
      }
    } finally {
      await run('SET FOREIGN_KEY_CHECKS=1').catch(() => {});
    }
    const tables = [];
    for (const entry of manifest.tables) tables.push(await verifyTable(db, workspaceId, entry, targetTables));
    return { workspaceId, tables, ok: tables.every((t) => t.ok), filesRestored: false };
  } finally {
    conn.release();
  }
}
