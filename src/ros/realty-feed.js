import { randomUUID } from 'node:crypto';
import { txRetry, fail } from '../crm/store.js';
import { unseal } from '../vault.js';
import { consumeRateLimit } from '../security.js';
import { appsFor } from '../entitlements.js';
import { utcToday } from './realty-import.js';
import { authorizeSnapshot, sparkEnabled, sparkSnapshot } from './realty-spark.js';

const ids = s => [s.workspaceId, s.projectId];
const scopeSql = 'workspace_id=? AND project_id=?';
export const sourceRow = (db, s) => db.get(`SELECT version,source_label,authorized_by,authorized_at,names_licensed,coverage_json,
    DATE_FORMAT(expires_on,'%Y-%m-%d') expiry FROM ros_realty_sources WHERE workspace_id=? AND project_id=?`, ids(s));

export function feedRow(db, scope) {
  return db.get(`SELECT f.*,DATE_FORMAT(f.earliest_sale,'%Y-%m-%d') earliest,
    (f.phase='loading' AND f.started_at>DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 2 MINUTE)) busy,
    (f.last_success>DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 24 HOUR)) fresh,
    (f.credential_digest=SHA2(p.encrypted_config,256)) matching
    FROM ros_realty_feed f LEFT JOIN project_connections p ON p.workspace_id=f.workspace_id AND p.project_id=f.project_id AND p.kind='spark'
    WHERE f.workspace_id=? AND f.project_id=?`, ids(scope));
}

export function feedStatus(feed) {
  if (!feed) return null;
  const reason = !sparkEnabled() ? 'Replication disabled' : feed.busy ? 'Refresh in progress' : feed.phase !== 'ready' ? 'Incomplete refresh' :
    !feed.matching ? 'Project connection changed' : !feed.fresh ? 'Refresh due' : '';
  return {
    zipCodes: feed.zip_codes, busy: !!feed.busy, blocked: !!reason, reason,
    updatedAt: feed.last_success?.toISOString() || null, earliest: feed.earliest,
    count: feed.record_count, pages: feed.page_count, removed: feed.removed, excluded: feed.excluded
  };
}

async function lock(db, scope) {
  const user = await db.get(`SELECT p.id FROM projects p JOIN workspaces w ON w.id=p.workspace_id
    JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=? AND m.role='owner'
    JOIN users u ON u.id=m.user_id AND u.deactivated_at IS NULL AND u.role='owner' AND u.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.id=? AND w.delete_requested_at IS NULL FOR UPDATE`, [scope.userId, ...ids(scope)]);
  if (!user || !sparkEnabled()) fail(403, 'Only an active workspace owner can refresh this project.');
}
async function connection(db, scope) {
  const row = await db.get(`SELECT encrypted_config,SHA2(encrypted_config,256) AS digest FROM project_connections
    WHERE workspace_id=? AND project_id=? AND kind='spark' FOR UPDATE`, ids(scope));
  try {
    if (row) {
      const token = unseal(row.encrypted_config, ids(scope).join(':') + ':spark')?.token?.trim().replace(/^Bearer\s+/i, '');
      if (token && token.length <= 4096 && /^[\x21-\x7e]+$/.test(token)) return { token, digest: row.digest };
    }
  } catch {/* Report connection readiness only. */ }
  fail(409, 'Save a replication-authorized Spark key in this project’s Connections settings.');
}

function verifyScope(source, feed, grant, body) {
  if (body.version !== (source?.version || 'new')) fail(409, 'The source changed. Reload and approve the current version.');
  if (source?.authorized_at && (!feed || source.source_label !== grant.source || !!source.names_licensed !== grant.names ||
    feed.zip_codes !== grant.zips.join(','))) fail(409, 'Disconnect the existing source before changing origin, ZIPs or name permissions.');
  if (source?.expiry && source.expiry < utcToday() && body.renew !== '1') fail(409, 'Confirm renewed replication permission before refreshing expired data.');
}

async function reserve(scope, body, grant) {
  return txRetry(async db => {
    await lock(db, scope);
    const source = await sourceRow(db, scope);
    const feed = await feedRow(db, scope);
    if (feed?.busy) fail(409, 'A refresh is already running for this project.');
    verifyScope(source, feed, grant, body);
    const key = await connection(db, scope);
    const requestId = randomUUID();
    await db.run(`INSERT INTO ros_realty_feed (workspace_id,project_id,zip_codes,request_id,started_at,phase)
      VALUES (?,?,?,?,UTC_TIMESTAMP(3),'loading') ON DUPLICATE KEY UPDATE zip_codes=VALUES(zip_codes),
      request_id=VALUES(request_id),started_at=VALUES(started_at),phase='loading'`,
      [...ids(scope), grant.zips.join(','), requestId]);
    return { ...key, requestId, holds: new Set(JSON.parse(feed?.holds_json || '[]')), initial: !source?.authorized_at };
  });
}

// No transaction or retried DB closure contains a network call. A replacement grant,
// disconnect or owner edit during the fetch invalidates the final compare-and-swap.
export async function refreshRealty(scope, body, writeRows) {
  const grant = authorizeSnapshot(body);
  const params = ids(scope);
  if (!(await appsFor(scope.workspaceId)).has('seo')) fail(403, 'SEO access required.');
  if (!await consumeRateLimit('realty-refresh:' + params.join(':'), { limit: 8, seconds: 600 })) fail(429, 'Wait before requesting another refresh.');
  const lease = await reserve(scope, body, grant);
  try {
    const payload = await sparkSnapshot(scope, grant, lease.token, lease.holds);
    if (!(await appsFor(scope.workspaceId)).has('seo')) fail(403, 'SEO access required.');
    return await txRetry(async db => {
      await lock(db, scope);
      const source = await sourceRow(db, scope);
      const feed = await feedRow(db, scope);
      if (!feed?.busy || feed.request_id !== lease.requestId || (await connection(db, scope)).digest !== lease.digest ||
        grant.asOf !== utcToday() || grant.expiresOn < utcToday()) fail(409, 'Connection, license or refresh window changed. Start again.');
      verifyScope(source, feed, grant, body);
      const keys = payload.rows.map(r => r.key);
      // Delete all months for missing, withdrawn and excluded keys only after exhaustion.
      const absent = keys.length ? ' AND listing_hash NOT IN (?)' : '';
      const args = keys.length ? [...params, keys] : params;
      const removed = await db.get('SELECT COUNT(DISTINCT listing_hash) n FROM ros_realty_observations WHERE workspace_id=? AND project_id=?' + absent, args);
      if (removed.n) await db.run('DELETE FROM ros_realty_observations WHERE workspace_id=? AND project_id=?' + absent, args);
      const saved = await writeRows(db, scope, payload, randomUUID());
      await db.run(`UPDATE ros_realty_feed SET phase='ready',request_id=NULL,credential_digest=?,
        last_success=UTC_TIMESTAMP(3),earliest_sale=?,page_count=?,record_count=?,excluded=?,removed=?
        WHERE workspace_id=? AND project_id=? AND request_id=?`,
        [lease.digest, grant.earliest, payload.pages, saved.count, payload.excluded, removed.n, ...params, lease.requestId]);
      return { ...saved, pages: payload.pages, excluded: payload.excluded, removed: Number(removed.n) };
    });
  } catch (error) {
    // Keep the last successful checkpoint intact but withhold licensed output after any failed attempt.
    await txRetry(db => db.run(lease.initial ?
      'DELETE FROM ros_realty_feed WHERE workspace_id=? AND project_id=? AND request_id=?' :
      "UPDATE ros_realty_feed SET request_id=NULL,phase='blocked' WHERE workspace_id=? AND project_id=? AND request_id=?",
      [...params, lease.requestId]));
    if (error.crm) throw error;
    fail(502, 'Spark refresh could not finish. No partial snapshot was saved.');
  }
}

export async function suppressKey(db, scope, key, feed) {
  if (!feed) return;
  const keys = new Set(JSON.parse(feed.holds_json || '[]'));
  keys.add(key);
  if (keys.size > 50000) fail(409, 'Disconnect the feed to clear the exclusion list.');
  await db.run(`UPDATE ros_realty_feed SET holds_json=? WHERE ${scopeSql}`, [JSON.stringify([...keys]), ...ids(scope)]);
}
