#!/usr/bin/env node
// Operator-only retention sweep. Review the dry-run count before scheduling --apply.
import { closePool, q } from '../src/db.js';
import { purgeExpiredSpark } from '../src/ros/realty-retention.js';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--apply')) throw Error('Usage: node scripts/realty-expiry.mjs [--apply]');
const apply = args[0] === '--apply';
let count = 0, workspaceId = 0, projectId = 0;
try {
  for (; ;) {
    const batch = await q(`SELECT s.workspace_id,s.project_id FROM ros_realty_sources s
      JOIN ros_realty_feed f ON f.workspace_id=s.workspace_id AND f.project_id=s.project_id
      WHERE s.expires_on<UTC_DATE() AND f.last_success IS NOT NULL
      AND (s.workspace_id>? OR (s.workspace_id=? AND s.project_id>?))
      ORDER BY s.workspace_id,s.project_id LIMIT 100`, [workspaceId, workspaceId, projectId]);
    if (!batch.length) break;
    for (const row of batch) {
      workspaceId = row.workspace_id;
      projectId = row.project_id;
      if (await purgeExpiredSpark({ workspaceId, projectId }, apply)) count++;
    }
  }
  console.log(JSON.stringify({ mode: apply ? 'purged' : 'dry-run', expiredSparkProjects: count }));
} finally { await closePool(); }
