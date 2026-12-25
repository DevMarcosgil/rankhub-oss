// src/security/gdpr-purge-and-export-guard.js
// Defensive guard for src/account-delete.js, src/project-purge.js, and GDPR/account exports.
// Enforces owner-only browser-session purge (BUG-057), protected workspace/project locks,
// safe storage path containment before recursive deletion, post-delete token revocation plans,
// and cross-tenant/secret redaction during data exports. Node 22 ESM, zero external deps.

import crypto from 'node:crypto';
import path from 'node:path';

const DEFAULT_SECRET_FIELDS = new Set([
  'password',
  'password_hash',
  'pass_hash',
  'salt',
  'secret',
  'api_key',
  'api_key_hash',
  'token_hash',
  'refresh_token',
  'access_token',
  'ciphertext',
  'encrypted_value',
  'totp_secret',
  'webhook_secret',
  'session_secret',
]);

function timingSafeEqualNormalized(a, b) {
  const na = Buffer.from(String(a || '').trim().toLowerCase(), 'utf8');
  const nb = Buffer.from(String(b || '').trim().toLowerCase(), 'utf8');
  if (na.length === 0 || na.length !== nb.length) return false;
  return crypto.timingSafeEqual(na, nb);
}

export function assertPurgeAllowed({
  workspaceId,
  projectId = null,
  protectedWorkspaceIds = [],
  protectedProjectIds = [],
  actorRole = '',
  isApiKey = false,
  typedConfirmation = '',
  expectedConfirmation = '',
} = {}) {
  if (isApiKey) {
    return { ok: false, status: 403, error: 'Destructive purge is refused for API keys; an interactive owner browser session is required.' };
  }
  if (String(actorRole || '').toLowerCase() !== 'owner') {
    return { ok: false, status: 403, error: 'Only the workspace owner may request or execute a destructive purge.' };
  }
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    return { ok: false, status: 400, error: 'Invalid workspaceId.' };
  }
  if (protectedWorkspaceIds.map(Number).includes(wid)) {
    return { ok: false, status: 403, error: 'Purge refused: workspace is protected/internal.' };
  }
  if (projectId !== null && projectId !== undefined) {
    const pid = Number(projectId);
    if (!Number.isInteger(pid) || pid <= 0) {
      return { ok: false, status: 400, error: 'Invalid projectId.' };
    }
    if (protectedProjectIds.map(Number).includes(pid)) {
      return { ok: false, status: 403, error: 'Purge refused: project is protected.' };
    }
  }
  if (!expectedConfirmation || !timingSafeEqualNormalized(typedConfirmation, expectedConfirmation)) {
    return { ok: false, status: 400, error: 'Typed confirmation does not match expected target name.' };
  }
  return { ok: true, workspaceId: wid, projectId: projectId ? Number(projectId) : null };
}

export function resolveSafeWorkspaceStorageDir(storageRoot, workspaceId) {
  if (!storageRoot || typeof storageRoot !== 'string') {
    return { ok: false, error: 'Missing storageRoot' };
  }
  const widStr = String(workspaceId ?? '').trim();
  if (!/^[1-9][0-9]{0,11}$/.test(widStr)) {
    return { ok: false, error: 'workspaceId must be a positive integer for storage directory deletion' };
  }
  const resolvedRoot = path.resolve(storageRoot);
  if (resolvedRoot === '/' || resolvedRoot.length < 4) {
    return { ok: false, error: 'Refusing unsafe storageRoot path' };
  }
  const target = path.resolve(resolvedRoot, widStr);
  const expectedPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (!target.startsWith(expectedPrefix) || path.dirname(target) !== resolvedRoot) {
    return { ok: false, error: 'Resolved workspace storage path escaped storageRoot' };
  }
  return { ok: true, dir: target, workspaceId: Number(widStr) };
}

export function buildPostDeleteRevocationPlan({ workspaceId, userId = null, scope = 'workspace' } = {}) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    return { ok: false, error: 'Invalid workspaceId for revocation plan' };
  }
  const uid = userId !== null && userId !== undefined ? Number(userId) : null;
  if (scope === 'user' && (!Number.isInteger(uid) || uid <= 0)) {
    return { ok: false, error: 'Invalid userId for user-scoped revocation plan' };
  }
  const steps = scope === 'workspace'
    ? [
        { target: 'security_session_revocations', action: 'revoke_workspace_sessions', params: { workspaceId: wid } },
        { target: 'login_tokens', action: 'delete_workspace_device_and_login_tokens', params: { workspaceId: wid } },
        { target: 'api_keys', action: 'revoke_workspace_api_keys', params: { workspaceId: wid } },
        { target: 'oauth_tokens', action: 'delete_workspace_oauth_tokens', params: { workspaceId: wid } },
      ]
    : [
        { target: 'security_session_revocations', action: 'revoke_user_sessions', params: { userId: uid, workspaceId: wid } },
        { target: 'login_tokens', action: 'delete_user_device_and_login_tokens', params: { userId: uid } },
        { target: 'api_keys', action: 'revoke_user_api_keys', params: { userId: uid, workspaceId: wid } },
      ];
  return { ok: true, scope, steps };
}

export function redactExportRecord(record, { allowedWorkspaceId, extraSecretFields = [] } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, error: 'Export record must be a plain object' };
  }
  const expectedWid = Number(allowedWorkspaceId);
  if (!Number.isInteger(expectedWid) || expectedWid <= 0) {
    return { ok: false, error: 'allowedWorkspaceId must be a positive integer' };
  }
  if ('workspace_id' in record && Number(record.workspace_id) !== expectedWid) {
    return { ok: false, error: 'Cross-tenant workspace_id mismatch in export record' };
  }
  if ('workspaceId' in record && Number(record.workspaceId) !== expectedWid) {
    return { ok: false, error: 'Cross-tenant workspaceId mismatch in export record' };
  }
  const secretSet = new Set([...DEFAULT_SECRET_FIELDS, ...extraSecretFields.map((f) => String(f).toLowerCase())]);
  const sanitized = {};
  for (const [key, val] of Object.entries(record)) {
    if (secretSet.has(key.toLowerCase())) continue;
    sanitized[key] = val;
  }
  return { ok: true, record: sanitized };
}
