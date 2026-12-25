// n8n 3.x Wait-for-Webhook Resume Token Store
// Issues one-time signed resume tokens (SHA-256 hashed at rest) so a workflow paused
// at a Wait-for-Webhook node can be resumed deterministically when an external callback arrives.

import crypto from 'node:crypto';

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

export function createWaitResumeStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createWaitResumeStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const mem = new Map();
  let nextId = 1;

  async function issueResumeToken(scope, { workflow_id, execution_id, node_name, ttlSeconds = 86400 }) {
    const rawToken = 'rhw_' + crypto.randomBytes(24).toString('hex');
    const tokenHash = sha256(rawToken);
    const expiresAt = new Date(Date.now() + Math.max(60, Number(ttlSeconds) || 86400) * 1000).toISOString();

    if (inMemory) {
      const id = nextId++;
      const rec = {
        id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        workflow_id: Number(workflow_id),
        execution_id: Number(execution_id),
        node_name: String(node_name),
        token_hash: tokenHash,
        status: 'waiting',
        expires_at: expiresAt,
        resumed_at: null,
        created_at: new Date().toISOString(),
      };
      mem.set(tokenHash, rec);
      return { id, resume_token: rawToken, resume_path: `/webhooks/flows/resume/${rawToken}`, expires_at: expiresAt };
    }

    const [res] = await pool.query(
      `INSERT INTO va_flow_wait_tokens (workspace_id, project_id, workflow_id, execution_id, node_name, token_hash, status, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)`,
      [scope.workspaceId, scope.projectId, Number(workflow_id), Number(execution_id), String(node_name), tokenHash, expiresAt.slice(0, 19).replace('T', ' ')]
    );
    return { id: res.insertId, resume_token: rawToken, resume_path: `/webhooks/flows/resume/${rawToken}`, expires_at: expiresAt };
  }

  async function consumeResumeToken(rawToken) {
    const tokenHash = sha256(rawToken);
    const nowMs = Date.now();

    if (inMemory) {
      const rec = mem.get(tokenHash);
      if (!rec || rec.status !== 'waiting') return null;
      if (rec.expires_at && new Date(rec.expires_at).getTime() < nowMs) {
        rec.status = 'expired';
        return null;
      }
      rec.status = 'resumed';
      rec.resumed_at = new Date().toISOString();
      return { ...rec };
    }

    const [rows] = await pool.query(
      `SELECT * FROM va_flow_wait_tokens WHERE token_hash = ? AND status = 'waiting' LIMIT 1`,
      [tokenHash]
    );
    const rec = rows[0];
    if (!rec) return null;
    if (rec.expires_at && new Date(rec.expires_at).getTime() < nowMs) {
      await pool.query(`UPDATE va_flow_wait_tokens SET status = 'expired' WHERE id = ?`, [rec.id]);
      return null;
    }
    await pool.query(`UPDATE va_flow_wait_tokens SET status = 'resumed', resumed_at = NOW() WHERE id = ?`, [rec.id]);
    return { ...rec, status: 'resumed' };
  }

  return {
    issueResumeToken,
    consumeResumeToken,
  };
}
