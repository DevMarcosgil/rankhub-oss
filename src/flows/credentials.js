// Sealed Credentials Store for RankHub Flows (Migration 725: va_flow_credentials)
// Encrypts credential JSON payloads at rest with AES-256-GCM using a derived key from env.FLOWS_VAULT_KEY
// (or ephemeral per-process test key when inMemory: true). Never returns plaintext secrets to list/get APIs.

import crypto from 'node:crypto';
import { maskSecretValue } from './crm-bridge.js';

function deriveKey(env = process.env, fallbackSeed = 'rankhub-flows-ephemeral-dev-key') {
  const raw = String(env?.FLOWS_VAULT_KEY || env?.VAULT_MASTER_KEY || fallbackSeed);
  return crypto.createHash('sha256').update(raw).digest();
}

export function sealCredentialPayload(payloadObj, env = process.env) {
  const key = deriveKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(payloadObj ?? {});
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

export function unsealCredentialPayload(sealedBase64, env = process.env) {
  const buf = Buffer.from(String(sealedBase64 || ''), 'base64');
  if (buf.length < 28) throw new Error('invalid_sealed_credential');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const key = deriveKey(env);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

function extractPreviewHint(payloadObj) {
  if (!payloadObj || typeof payloadObj !== 'object') return null;
  const candidate = payloadObj.api_key || payloadObj.token || payloadObj.secret || payloadObj.password || Object.values(payloadObj)[0];
  return maskSecretValue(candidate);
}

export function createCredentialStore({ pool = null, inMemory = false, env = process.env } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('credential_store_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'CREDENTIAL_STORE_POOL_REQUIRED';
    throw err;
  }

  if (!pool && inMemory) {
    let seq = 1;
    const creds = new Map();

    return {
      isInMemory: true,

      async listCredentials(scope) {
        return Array.from(creds.values())
          .filter((c) => c.workspace_id === scope.workspaceId && c.project_id === scope.projectId && !c.revoked_at)
          .map(({ sealed_payload, ...safe }) => safe)
          .sort((a, b) => b.id - a.id);
      },

      async createCredential(scope, { name, provider_kind = 'http_bearer', payload = {} }) {
        const id = seq++;
        const sealed = sealCredentialPayload(payload, env);
        const rec = {
          id,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          name: String(name || 'Unnamed Credential').slice(0, 160),
          provider_kind: String(provider_kind || 'http_bearer').slice(0, 64),
          masked_preview: extractPreviewHint(payload),
          sealed_payload: sealed,
          created_by_user_id: scope.userId ?? null,
          revoked_at: null,
          created_at: new Date().toISOString(),
        };
        creds.set(id, rec);
        const { sealed_payload: _hidden, ...safe } = rec;
        return safe;
      },

      async revokeCredential(scope, id) {
        const c = creds.get(Number(id));
        if (!c || c.workspace_id !== scope.workspaceId || c.project_id !== scope.projectId) return false;
        c.revoked_at = new Date().toISOString();
        return true;
      },

      async resolveForRuntime(scope, nameOrId) {
        for (const c of creds.values()) {
          if (c.workspace_id !== scope.workspaceId || c.project_id !== scope.projectId || c.revoked_at) continue;
          if (String(c.id) === String(nameOrId) || c.name === String(nameOrId)) {
            return {
              id: c.id,
              name: c.name,
              provider_kind: c.provider_kind,
              masked_preview: c.masked_preview,
              payload: unsealCredentialPayload(c.sealed_payload, env),
            };
          }
        }
        return null;
      },
    };
  }

  return {
    isInMemory: false,

    async listCredentials(scope) {
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, name, provider_kind, token_hint AS masked_preview, created_at
         FROM va_flow_credentials
         WHERE workspace_id = ? AND project_id = ? AND status = 'active'
         ORDER BY id DESC`,
        [scope.workspaceId, scope.projectId]
      );
      return rows;
    },

    async createCredential(scope, { name, provider_kind = 'http_bearer', payload = {} }) {
      const sealed = sealCredentialPayload(payload, env);
      const hint = String(extractPreviewHint(payload) || '******').slice(-6);
      const [res] = await pool.query(
        `INSERT INTO va_flow_credentials
           (workspace_id, project_id, name, provider_kind, token_hint, encrypted_payload, status, created_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
        [scope.workspaceId, scope.projectId, String(name || 'Unnamed Credential').slice(0, 160), String(provider_kind).slice(0, 64), hint, sealed, scope.userId ?? null]
      );
      return {
        id: res?.insertId ?? null,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        name: String(name || 'Unnamed Credential').slice(0, 160),
        provider_kind: String(provider_kind).slice(0, 64),
        masked_preview: extractPreviewHint(payload),
      };
    },

    async revokeCredential(scope, id) {
      const [res] = await pool.query(
        `UPDATE va_flow_credentials SET status = 'revoked' WHERE id = ? AND workspace_id = ? AND project_id = ?`,
        [Number(id), scope.workspaceId, scope.projectId]
      );
      return Boolean(res?.affectedRows);
    },

    async resolveForRuntime(scope, nameOrId) {
      const [rows] = await pool.query(
        `SELECT id, name, provider_kind, token_hint, encrypted_payload
         FROM va_flow_credentials
         WHERE workspace_id = ? AND project_id = ? AND status = 'active' AND (id = ? OR name = ?)
         LIMIT 1`,
        [scope.workspaceId, scope.projectId, Number(nameOrId) || 0, String(nameOrId)]
      );
      const row = rows?.[0];
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        provider_kind: row.provider_kind,
        masked_preview: row.token_hint,
        payload: unsealCredentialPayload(row.encrypted_payload, env),
      };
    },
  };
}
