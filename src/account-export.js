// src/account-export.js - the whole-account data export (migration 261, Roofr parity row 8 "data export").
// The workspace OWNER asks for it (Settings > Data export); a background job (job type account_export, src/jobs/account_export.js)
// builds one ZIP of the workspace's data; the owner is emailed a link that expires and sees a notification. What goes in:
//   <table>.csv            one per table that belongs to this workspace (workspace_id), or to one of its projects (project_id)
//   files/manifest.csv     photos and documents: name, size, checksum, the Drive link and the in-app path
//   files/<...>            files of 256 KB or less, copied (25 MB in all); larger ones are listed in the manifest only
//   manifest.json, README.txt   what was exported, row counts, columns and tables left out, and why
// What never goes in (the same rules for every table, decided here and nowhere else):
//   - each learner’s private training journal, answers and bookmarks. Personal reports are available inside Play & Learn.
//   - tables that hold credentials or sessions (DENY_TABLES), and every webhook table (they carry signing secrets);
//   - any column whose name says password, hash, token, secret, api key, cipher, encrypt, credential, salt, totp or recovery
//     code (SECRET_COLUMN): password hashes, API keys, raw share tokens, sign-in codes;
//   - binary columns (thumbnails and similar); the original files are in the manifest instead;
//   - users: only id, name, email, role and dates; the password hash, session version and 2FA columns are not read at all;
//   - other workspaces: every query is scoped to this workspace_id, or to project ids that belong to it.
// A table with neither key (a child table keyed only by its parent) is not exported and is listed under "skipped".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { q, one, getPool } from './db.js';
import { config } from './config.js';
import { zipStream } from './util/zip.js';
import { csvCell } from './util/csv.js';
import { hashToken, tokenHint, newUrlToken } from './util/token-hash.js';
import { enqueue } from './jobs.js';
import { activity } from './crm/store.js';
import { notify } from './crm/notifications.js';
import * as mail from './integrations/mail.js';

export const EXPORT_TTL_HOURS = 48;
export const MAX_ROWS_PER_TABLE = 200000;
export const MAX_TOTAL_BYTES = 400 * 1024 * 1024; // of uncompressed table text; beyond it the remaining tables are listed as skipped
export const SMALL_FILE_BYTES = 256 * 1024;
export const MAX_COPIED_BYTES = 25 * 1024 * 1024;
const PAGE = 2000;

export const DENY_TABLES = /^(account_tokens|api_keys|connectors|project_connections|crm_ics_tokens|login_tokens|public_link_tokens|jobs|security_rate_limits|workspace_invitations|crawl_queue|account_exports|crm_webchat_sessions|users|workspaces|schema_migrations|migrations)$|webhook|push_|vapid|oauth|credential|secret/i;
export const SECRET_COLUMN = /(^|_)(pass|passwd|password|passcode)(_|$)|hash|token|secret|api_?key|cipher|encrypt|credential|salt|totp|recovery_?code|bearer|signature_png/i;
const BINARY_TYPES = new Set(['blob', 'tinyblob', 'mediumblob', 'longblob', 'binary', 'varbinary']);
const USER_COLUMNS = ['id', 'email', 'name', 'role', 'created_at', 'last_login_at', 'deactivated_at', 'email_verified_at'];
const WORKSPACE_COLUMNS = ['id', 'name', 'slug', 'plan', 'created_at'];
const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;

// Tests swap the mailer so no socket is opened, shorten the lock wait, or substitute the connection.
export const deps = { mail: undefined, lockWaitSeconds: 20, getConnection: undefined, restoreLockWait: undefined };

function lockWaitSeconds() {
  const n = Math.floor(Number(deps.lockWaitSeconds));
  if (!Number.isInteger(n) || n < 1 || n > 86400) throw new Error('lock wait must be 1 to 86400 seconds');
  return n;
}

const iso = (v) => (v instanceof Date ? v.toISOString() : v);
// Defense in depth for JSON kept in text columns: a value under a key that names a secret is replaced, whatever the table.
const SECRET_JSON_VALUE = /("[^"\\]*(?:password|passwd|secret|token|api_?key|authorization|bearer|cipher|credential)[^"\\]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
export const scrubText = (v) => (typeof v === 'string' && v.length < 262144 && /^\s*[{[]/.test(v) ? v.replace(SECRET_JSON_VALUE, '$1"[left out]"') : v);
const cell = (v) => csvCell(Buffer.isBuffer(v) ? '' : scrubText(iso(v)));
const db = { run: q };
const logActivity = (workspaceId, userId, action, id, detail) => activity(db, { workspaceId, projectId: 0, userId }, action, id, detail).catch(() => {});

// One connection for a build, always released. lock_wait_timeout is a day by default: a metadata lock
// (the old information_schema.TABLES join took one on every table) made the next test's DELETE wait
// until the suite cap. Twenty seconds fails that export instead of parking the process.
async function withConn(fn) {
  const conn = await (deps.getConnection || (() => getPool().getConnection()))();
  const run = async (sql, params = []) => (await conn.query(sql, params))[0];
  const oneRow = async (sql, params = []) => (await run(sql, params))[0] || null;
  // The read is inside the try: a failure here used to skip the finally and leave the checkout held.
  let previous;
  try {
    const [prior] = await run('SELECT @@SESSION.lock_wait_timeout AS n');
    previous = Number(prior?.n);
    await run(`SET SESSION lock_wait_timeout = ${lockWaitSeconds()}`);
    return await fn({ run, one: oneRow });
  } finally {
    // Back to this session's own value, not the global one: another checkout may have set a different wait.
    // A failed restore must not return the connection with the short wait still on it.
    try {
      if (!Number.isInteger(previous)) throw new Error('lock wait was not read');
      if (deps.restoreLockWait) await deps.restoreLockWait(conn, previous);
      else await conn.query(`SET SESSION lock_wait_timeout = ${previous}`);
      conn.release();
    } catch { conn.destroy(); }
  }
}

// ---------- schema discovery ----------
// SHOW FULL TABLES plus COLUMNS, not COLUMNS joined to TABLES. On MariaDB that join opens every
// table to fill the TABLES view, so one export of this schema took many minutes and, while it held
// those metadata locks, the next test never got past its first DELETE.
export async function schemaTables(db = { run: q }) {
  const listed = await db.run("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
  const base = new Set(listed.map((r) => { for (const [k, v] of Object.entries(r)) if (k !== 'Table_type') return String(v); return ''; }));
  const rows = await db.run(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, DATA_TYPE AS d, COLUMN_KEY AS k
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`);
  const by = new Map();
  for (const r of rows) {
    const t = String(r.t);
    if (!base.has(t)) continue;
    if (!by.has(t)) by.set(t, []);
    by.get(t).push({ name: String(r.c), type: String(r.d).toLowerCase(), key: String(r.k) });
  }
  return by;
}

// What to do with one table: { skip: reason } or { columns, excluded, where, special }.
export function planTable(name, cols) {
  if (String(name).toLowerCase() === 'ros_learning_records') return { skip: 'personal training records' };
  if (!SAFE_NAME.test(name)) return { skip: 'unsafe table name' };
  const names = new Set(cols.map((c) => c.name));
  if (name === 'users') return { columns: USER_COLUMNS.filter((c) => names.has(c)), excluded: cols.filter((c) => !USER_COLUMNS.includes(c.name)).map((c) => c.name), where: 'workspace_id=?', special: true };
  if (name === 'workspaces') return { columns: WORKSPACE_COLUMNS.filter((c) => names.has(c)), excluded: cols.filter((c) => !WORKSPACE_COLUMNS.includes(c.name)).map((c) => c.name), where: 'id=?', special: true };
  if (DENY_TABLES.test(name)) return { skip: 'holds credentials, sessions or signing secrets' };
  let where;
  if (names.has('workspace_id')) where = 'workspace_id=?';
  else if (names.has('project_id')) where = 'project_id IN (SELECT id FROM projects WHERE workspace_id=?)';
  else return { skip: 'no workspace or project key' };
  const excluded = []; const columns = [];
  for (const c of cols) {
    if (SECRET_COLUMN.test(c.name)) excluded.push(`${c.name} (secret)`);
    else if (BINARY_TYPES.has(c.type)) excluded.push(`${c.name} (binary)`);
    else columns.push(c.name);
  }
  if (!columns.length) return { skip: 'no exportable columns' };
  return { columns, excluded, where, paged: names.has('id') && cols.find((c) => c.name === 'id')?.key === 'PRI' };
}

// Exported for src/workspace-restore.js: the restore verifies a restored workspace by re-running this
// exact read on the target database, so export and verification share one formatting code path.
export async function tableCsv(workspaceId, name, plan, db = { run: q }) {
  const list = plan.columns.map((c) => `\`${c}\``).join(', ');
  const head = plan.columns.map(csvCell).join(',');
  const lines = [head]; const rowLines = []; let rows = 0; let bytes = head.length; let last = 0;
  const flush = () => { const text = `${lines.join('\r\n')}\r\n`; lines.length = 0; return text; };
  let truncated = false;
  for (;;) {
    const page = plan.paged
      ? await db.run(`SELECT ${list} FROM \`${name}\` WHERE ${plan.where} AND id > ? ORDER BY id LIMIT ${PAGE}`, [workspaceId, last])
      : await db.run(`SELECT ${list} FROM \`${name}\` WHERE ${plan.where} LIMIT ${MAX_ROWS_PER_TABLE}`, [workspaceId]);
    for (const r of page) {
      if (rows >= MAX_ROWS_PER_TABLE) { truncated = true; break; }
      const line = plan.columns.map((c) => cell(r[c])).join(',');
      lines.push(line); rowLines.push(line); rows += 1; bytes += line.length + 2;
    }
    if (!plan.paged || truncated || page.length < PAGE) break;
    last = Number(page[page.length - 1].id);
    if (!Number.isFinite(last)) break;
  }
  // The exit-test anchor (G-19): a checksum over the data lines, sorted so the physical row order of a
  // restored copy cannot change it. The restore verifies a restored workspace by re-running this same
  // function on the target database and comparing checksums, so the two sides must stay one code path.
  const checksum = crypto.createHash('sha256').update([...rowLines].sort().join('\r\n')).digest('hex');
  return { text: flush(), rows, bytes, truncated, checksum };
}

// ---------- files manifest ----------
const inside = (p) => {
  const root = path.resolve(config.fileStorageDir);
  const full = path.resolve(p);
  return full.startsWith(root + path.sep) ? full : null; // a stored path never leaves the storage folder
};
const abs = (rel) => inside(path.resolve(config.fileStorageDir, ...String(rel).split('/').filter(Boolean)));
async function readSmall(rel, size) {
  if (!rel || !(size > 0) || size > SMALL_FILE_BYTES) return null;
  const p = abs(rel);
  if (!p) return null;
  try { const b = await fs.promises.readFile(p); return b.length <= SMALL_FILE_BYTES ? b : null; } catch { return null; }
}
const safePart = (s) => String(s || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'file';

async function* fileEntries(workspaceId, state, db = { run: q }) {
  const header = ['kind', 'id', 'job_id', 'name', 'mime', 'bytes', 'sha256', 'in_zip', 'drive_url', 'app_path'];
  const lines = [header.join(',')]; let copied = 0; let listed = 0; let inZip = 0;
  const photos = await db.run("SELECT id, job_id, original_name, mime, bytes, sha256, storage_path, drive_url FROM field_photos WHERE workspace_id=? AND deleted_at IS NULL ORDER BY id LIMIT 100000", [workspaceId]);
  const docs = await db.run('SELECT id, job_id, name, mime, size_bytes, sha256, storage_key, drive_file_id FROM field_documents WHERE workspace_id=? AND archived_at IS NULL ORDER BY id LIMIT 100000', [workspaceId]);
  const items = [
    ...photos.map((p) => ({ kind: 'photo', id: p.id, job: p.job_id, name: p.original_name || `photo-${p.id}`, mime: p.mime, bytes: Number(p.bytes || 0), sha: p.sha256, rel: p.storage_path, drive: p.drive_url || '', app: `/api/v1/field/photos/${p.id}/original` })),
    ...docs.map((d) => ({ kind: 'document', id: d.id, job: d.job_id, name: d.name, mime: d.mime, bytes: Number(d.size_bytes || 0), sha: d.sha256, rel: d.storage_key, drive: d.drive_file_id ? `https://drive.google.com/file/d/${d.drive_file_id}/view` : '', app: '' })),
  ];
  for (const it of items) {
    let zipName = '';
    if (copied + it.bytes <= MAX_COPIED_BYTES) {
      const data = await readSmall(it.rel, it.bytes);
      if (data) { zipName = `files/${it.kind}s/${it.id}-${safePart(it.name)}`; copied += data.length; inZip += 1; yield { name: zipName, data }; }
    }
    lines.push([it.kind, it.id, it.job ?? '', it.name, it.mime || '', it.bytes, it.sha || '', zipName, it.drive, it.app].map(cell).join(','));
    listed += 1;
  }
  state.files = { listed, copied_in_zip: inZip, copied_bytes: copied, copy_limit_bytes_each: SMALL_FILE_BYTES };
  yield { name: 'files/manifest.csv', data: `${lines.join('\r\n')}\r\n` };
}

const README = (ws, when) => `RankHub data export for workspace "${ws.name}"\nBuilt ${when}\n\n`
  + 'Each .csv file is one table of your workspace data (UTF-8, comma separated, one header row). manifest.json lists every table,\n'
  + 'its row count, and what was left out. workspace.md is the same index in Markdown, with the restore instructions.\n'
  + 'files/manifest.csv lists your photos and documents with their checksums and links;\n'
  + 'files of 256 KB or less are copied under files/, larger ones are listed there only.\n\n'
  + 'Left out on purpose: passwords and password hashes, API keys, sign-in and share-link tokens, 2FA secrets, webhook signing\n'
  + 'secrets, connection credentials, binary thumbnails, and every other workspace\'s data.\n'
  + 'Text that starts with = + - or @ has a leading apostrophe so spreadsheets do not run it as a formula.\n';

// The Markdown twin of manifest.json (G-19): the human-readable index of the export, and the page the
// restore instructions live on, so a self-hoster who unzips the archive finds them without tooling.
const workspaceMarkdown = (ws, projects, summary) => [
  `# RankHub data export — ${ws.name}`,
  '',
  `Built ${summary.built_at}`,
  `Workspace id: ${ws.id}`,
  '',
  '## Projects',
  ...(projects.length ? projects.map((p) => `- ${p.name} (id ${Number(p.id)})`) : ['- none']),
  '',
  '## Tables',
  '| table | rows |',
  '| --- | --- |',
  ...summary.tables.map((t) => `| ${t.table} | ${t.rows} |`),
  '',
  '## Left out',
  ...(summary.skipped.length ? summary.skipped.map((s) => `- ${s.table}: ${s.reason}`) : ['- nothing']),
  '',
  '## Restoring this export',
  'This archive restores into a fresh, empty RankHub database (a new self-host install):',
  '',
  '1. Install RankHub and run its migrations against the empty target database.',
  '2. Run `node scripts/exit-test.mjs` with `SOURCE_DATABASE_URL` set to any database this export',
  '   was built from (or use `restoreWorkspaceExport` from `src/workspace-restore.js` directly)',
  '   — or restore by hand from the CSVs: one CSV per table, in this archive.',
  '3. The restore refuses a target that already holds this workspace id.',
  '',
  'Credentials are never part of an export: restored users are locked (their password column holds',
  'a placeholder that authenticates nothing) until each person sets a new password through the',
  'forgot-password flow. Text values that were scrubbed of secrets on export stay scrubbed.',
  'Photos and documents listed in files/manifest.csv are inventoried, not re-imported; files of',
  '256 KB or less are in this archive under files/ and can be copied back to the file storage folder.',
  '',
].join('\n');

// ---------- build ----------
export async function buildZip(workspaceId, outPath) {
  return withConn(async (db) => {
    const ws = await db.one('SELECT id, name FROM workspaces WHERE id=?', [workspaceId]);
    if (!ws) throw new Error('Workspace not found');
    const projects = await db.run('SELECT id, name FROM projects WHERE workspace_id=? ORDER BY id', [workspaceId]);
    const tables = await schemaTables(db);
    const summary = { tables: [], skipped: [], files: null, truncated: [], built_at: new Date().toISOString() };
    let total = 0;
    async function* entries() {
      yield { name: 'README.txt', data: README(ws, summary.built_at) };
      for (const [name, cols] of [...tables.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const plan = planTable(name, cols);
        if (plan.skip) { summary.skipped.push({ table: name, reason: plan.skip }); continue; }
        if (total >= MAX_TOTAL_BYTES) { summary.skipped.push({ table: name, reason: 'the export size limit was reached' }); continue; }
        const out = await tableCsv(workspaceId, name, plan, db);
        if (!out.rows) { summary.tables.push({ table: name, rows: 0, columns_left_out: plan.excluded }); continue; }
        total += out.bytes;
        summary.tables.push({ table: name, rows: out.rows, columns_left_out: plan.excluded, csv_sha256: out.checksum, ...(out.truncated ? { truncated_at_rows: MAX_ROWS_PER_TABLE } : {}) });
        if (out.truncated) summary.truncated.push(name);
        yield { name: `${name}.csv`, data: out.text };
      }
      yield* fileEntries(workspaceId, summary, db);
      yield { name: 'workspace.md', data: workspaceMarkdown(ws, projects, summary) };
      yield { name: 'manifest.json', data: JSON.stringify(summary, null, 2) };
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // pipeline destroys both streams when the write fails; the file is removed here so a partial ZIP is not left behind.
    try { await pipeline(zipStream(entries()), fs.createWriteStream(outPath)); }
    catch (e) { await fs.promises.rm(outPath, { force: true }).catch(() => {}); throw e; }
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(outPath), hash);
    const stat = fs.statSync(outPath);
    return { bytes: stat.size, sha256: hash.digest('hex'), summary };
  });
}

// ---------- requests, links, expiry ----------
const dirOf = (workspaceId) => path.join(config.fileStorageDir, 'exports', String(workspaceId));
const brief = (r) => ({ id: Number(r.id), status: r.status, created_at: r.created_at, finished_at: r.finished_at, expires_at: r.expires_at, bytes: r.file_bytes == null ? null : Number(r.file_bytes), error: r.error || null, hint: r.token_hint || null, tables: summaryOf(r)?.tables?.length ?? null });
const summaryOf = (r) => { try { return typeof r.summary === 'string' ? JSON.parse(r.summary) : r.summary; } catch { return null; } };

// Removes the file and the link of every export of this workspace (or all, with no id) whose time is up.
export async function purgeExpired(workspaceId = null) {
  const rows = await q(`SELECT id, workspace_id, file_path FROM account_exports WHERE status='ready' AND expires_at IS NOT NULL AND expires_at <= NOW()${workspaceId ? ' AND workspace_id=?' : ''} LIMIT 200`, workspaceId ? [workspaceId] : []);
  for (const r of rows) {
    if (r.file_path) { const p = inside(r.file_path); if (p) await fs.promises.rm(p, { force: true }).catch(() => {}); }
    await q("UPDATE account_exports SET status='expired', token_hash=NULL, token_hint=NULL, file_path=NULL WHERE id=? AND workspace_id=?", [r.id, r.workspace_id]);
  }
  return rows.length;
}

export async function listExports(workspaceId) {
  await purgeExpired(workspaceId);
  return (await q('SELECT * FROM account_exports WHERE workspace_id=? ORDER BY id DESC LIMIT 20', [workspaceId])).map(brief);
}

// The owner asks. One export at a time per workspace.
export async function requestExport({ workspaceId, userId }) {
  const busy = await one("SELECT id FROM account_exports WHERE workspace_id=? AND status IN ('queued','running') AND created_at > DATE_SUB(NOW(), INTERVAL 2 HOUR) LIMIT 1", [workspaceId]);
  if (busy) return { id: Number(busy.id), already: true };
  const r = await q("INSERT INTO account_exports (workspace_id, requested_by, status) VALUES (?,?, 'queued')", [workspaceId, userId]);
  const id = Number(r.insertId);
  const jobId = await enqueue('account_export', { key: `export:${id}`, exportId: id }, { workspaceId, dedupe: true });
  await q('UPDATE account_exports SET queue_id=? WHERE id=? AND workspace_id=?', [jobId, id, workspaceId]);
  await logActivity(workspaceId, userId, 'account.export.requested', id, 'Whole-account data export requested');
  return { id, already: false };
}

export const downloadUrl = (token) => `${config.appUrl}/settings/export/download/${token}`;

// The row a download may serve: ready, not expired, the file still there. byToken (emailed link) or byId (the owner's button).
export async function readyExport(workspaceId, { token = null, id = null }) {
  let row = null;
  if (token != null) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(token))) return null;
    row = await one("SELECT * FROM account_exports WHERE workspace_id=? AND token_hash=? AND status='ready' AND expires_at > NOW()", [workspaceId, hashToken(token)]);
  } else row = await one("SELECT * FROM account_exports WHERE workspace_id=? AND id=? AND status='ready' AND expires_at > NOW()", [workspaceId, Number(id) || 0]);
  if (!row || !row.file_path) return null;
  const p = inside(row.file_path);
  if (!p || !fs.existsSync(p)) return null;
  return { row, file: p };
}

export async function recordDownload(workspaceId, userId, id, how) {
  await logActivity(workspaceId, userId, 'account.export.downloaded', id, `Data export downloaded (${how})`);
}

// ---------- the job ----------
export async function runExport(exportId, workspaceId) {
  const row = await one('SELECT * FROM account_exports WHERE id=? AND workspace_id=?', [exportId, workspaceId]);
  if (!row || !['queued', 'running'].includes(row.status)) return { skipped: true };
  await q("UPDATE account_exports SET status='running' WHERE id=? AND workspace_id=?", [row.id, row.workspace_id]);
  await purgeExpired(row.workspace_id).catch(() => {});
  const file = path.join(dirOf(row.workspace_id), `export-${row.id}.zip`);
  const owner = await one('SELECT id, email FROM users WHERE id=? AND workspace_id=?', [row.requested_by, row.workspace_id]);
  const scope = { workspaceId: row.workspace_id, projectId: null };
  let built;
  try { built = await buildZip(row.workspace_id, file); } catch (e) {
    await fs.promises.rm(file, { force: true }).catch(() => {});
    await q("UPDATE account_exports SET status='failed', error=?, finished_at=NOW(3) WHERE id=? AND workspace_id=?", ['The export could not be built. Try again; if it keeps failing, contact support.', row.id, row.workspace_id]);
    await logActivity(row.workspace_id, row.requested_by, 'account.export.failed', row.id, String(e.message).slice(0, 300));
    if (owner) await notify(scope, [owner.id], { kind: 'workflow_notification', title: 'Your data export could not be built', body: 'Open Settings > Data export and try again.', url: '/settings/export' }).catch(() => {});
    return { error: e.message };
  }
  const token = newUrlToken();
  await q("UPDATE account_exports SET status='ready', file_path=?, file_bytes=?, file_sha256=?, summary=?, token_hash=?, token_hint=?, expires_at=DATE_ADD(NOW(3), INTERVAL ? HOUR), finished_at=NOW(3), error=NULL WHERE id=? AND workspace_id=?",
    [file, built.bytes, built.sha256, JSON.stringify(built.summary), hashToken(token), tokenHint(token), EXPORT_TTL_HOURS, row.id, row.workspace_id]);
  await logActivity(row.workspace_id, row.requested_by, 'account.export.ready', row.id, `Data export built: ${built.summary.tables.length} tables, ${built.bytes} bytes`);
  let emailed = false;
  if (owner) {
    await notify(scope, [owner.id], { kind: 'workflow_notification', title: 'Your data export is ready', body: `Open Settings > Data export to download it. It is kept for ${EXPORT_TTL_HOURS} hours.`, url: '/settings/export' }).catch(() => {});
    const sender = deps.mail || mail;
    if (owner.email && sender.isConfigured()) {
      const r = await sender.sendMail({ to: owner.email, subject: 'Your RankHub data export is ready', text: `Your data export is ready.\n\nDownload it (you must be signed in as the workspace owner): ${downloadUrl(token)}\n\nThe link and the file expire in ${EXPORT_TTL_HOURS} hours. If you did not ask for this export, change your password and review Settings > Members.` }).catch((e) => ({ sent: false, reason: e.message }));
      emailed = !!r?.sent;
    }
  }
  return { ready: true, bytes: built.bytes, emailed };
}
