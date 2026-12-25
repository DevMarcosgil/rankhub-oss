// Brain sources (Harness Wave 6, spec §3.9): a connected source is the workspace's own
// — its connector credential, its approved scope, its mode. Connecting is an owner act:
// the consent record names who consented and when, the credential is sealed at rest
// (brain/crypto.js), and the connector is read-only. Revoking consent disables the
// connector immediately; what happens to the knowledge copies is the owner's rule,
// chosen at connect time (on_revoke: retain | purge).
//
// Brain quotas + settings live on workspaces.settings (settings.harness_brain),
// mirroring the policy/SOP settings records — plan defaults by tier, owner-overridable.
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { planFor } from '../../plans.js';
import { sealCredential, openCredential } from './crypto.js';

export const brainEnabled = () => !!config.harness?.brain;
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

// V122: a sync is shown as an age, not a bare timestamp — 'never_synced',
// 'fresh' (< 24h) or 'stale' — so a Brain quietly drifting out of date is
// visible on the source record itself.
const syncAgeOf = (lastSyncAt, now = Date.now()) => {
  if (!lastSyncAt) return { sync_age_seconds: null, sync_state: 'never_synced' };
  const age = Math.max(0, Math.floor((now - new Date(lastSyncAt).getTime()) / 1000));
  return { sync_age_seconds: age, sync_state: age < 86400 ? 'fresh' : 'stale' };
};

const sourceOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id),
  project_id: r.project_id == null ? null : Number(r.project_id),
  type: r.type, name: r.name, scope: parseJson(r.scope_json) || {},
  mode: r.mode, status: r.status, consent: parseJson(r.consent_json),
  on_revoke: r.on_revoke || 'retain', has_credential: !!r.credential_cipher,
  last_sync_at: r.last_sync_at || null, ...syncAgeOf(r.last_sync_at),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

// ---------------------------------------------------------------- settings/quotas
// Plan-level Brain quotas (documents / indexed tokens) — the runaway-ingest brake, the
// same shape as the data spend caps. Internal/unlimited plans carry nulls (no cap).
export const PLAN_BRAIN_QUOTAS = {
  free: { max_documents: 25, max_indexed_tokens: 50000 },
  pro: { max_documents: 250, max_indexed_tokens: 500000 },
  agency: { max_documents: 2500, max_indexed_tokens: 5000000 },
  brain: { max_documents: 10000, max_indexed_tokens: 25000000 },
  internal: { max_documents: null, max_indexed_tokens: null },
};

async function workspaceRow(workspaceId) {
  const ws = await one('SELECT * FROM workspaces WHERE id = ?', [Number(workspaceId)]);
  if (!ws) throw Object.assign(new Error('workspace not found'), { code: 'not_found' });
  return ws;
}

export async function getBrainSettings(workspaceId) {
  const ws = await workspaceRow(workspaceId);
  const settings = parseJson(ws.settings) || {};
  const stored = settings.harness_brain || {};
  const plan = planFor(ws);
  const defaults = PLAN_BRAIN_QUOTAS[plan.id] || PLAN_BRAIN_QUOTAS.agency;
  const pick = (v, dflt) => (v === null ? null : Number(v) > 0 ? Number(v) : dflt);
  return {
    max_documents: stored.max_documents !== undefined ? pick(stored.max_documents, defaults.max_documents) : defaults.max_documents,
    max_indexed_tokens: stored.max_indexed_tokens !== undefined ? pick(stored.max_indexed_tokens, defaults.max_indexed_tokens) : defaults.max_indexed_tokens,
    plan: plan.id,
  };
}

export async function saveBrainSettings(workspaceId, patch = {}, { userId = null } = {}) {
  const ws = await workspaceRow(workspaceId);
  const settings = parseJson(ws.settings) || {};
  const current = await getBrainSettings(workspaceId);
  const next = {
    max_documents: patch.max_documents !== undefined ? (patch.max_documents === null ? null : Number(patch.max_documents)) : current.max_documents,
    max_indexed_tokens: patch.max_indexed_tokens !== undefined ? (patch.max_indexed_tokens === null ? null : Number(patch.max_indexed_tokens)) : current.max_indexed_tokens,
  };
  settings.harness_brain = { ...next, updated_at: new Date().toISOString(), updated_by: userId };
  await q('UPDATE workspaces SET settings = ? WHERE id = ?', [JSON.stringify(settings), Number(workspaceId)]);
  return { ...next, plan: current.plan };
}

// Current usage against the quota: current documents + their indexed chunk tokens.
export async function brainUsage(workspaceId) {
  const { documents, indexed_tokens } = await brainCounts(workspaceId);
  return { documents, indexed_tokens };
}

// THE counting source of truth for the whole Brain (Dec 20, 2026 conformance
// fix): every number any surface reports — status, usage, screens, the brief,
// the MCP tools — comes out of this one function, computed from the ground-truth
// tables (brain_documents / brain_chunks / brain_collisions) in ONE scope, so
// the numbers agree by construction. Before this, brainStatus counted documents
// per-caller-project while usage counted workspace-wide, and one payload could
// say "empty, 0 documents" and "78 documents, 6,767,427 tokens" at once; the
// open-conflict count was a list length that saturated at 100. The default scope
// is the workspace (the Brain is a workspace asset; documents carry project
// tags, they are not project-owned). A seat's collection visibility narrows the
// scope to its collections — still one scope for all four numbers.
export async function brainCounts(workspaceId, { collections = null } = {}) {
  const ws = Number(workspaceId);
  const scoped = collections != null;
  if (scoped && !collections.length) return { documents: 0, chunks: 0, indexed_tokens: 0, open_conflicts: 0 };
  const inList = scoped ? ` AND d.collection IN (${collections.map(() => '?').join(',')})` : '';
  const collArgs = scoped ? collections.map(String) : [];
  const docs = await one(`SELECT COUNT(*) AS n FROM brain_documents d WHERE d.workspace_id = ? AND d.status = 'current'${inList}`, [ws, ...collArgs]);
  const ch = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(c.token_count), 0) AS t FROM brain_chunks c
    JOIN brain_documents d ON d.id = c.document_id AND d.workspace_id = c.workspace_id
    WHERE c.workspace_id = ? AND d.status = 'current'${inList}`, [ws, ...collArgs]);
  const conf = scoped
    ? await one(`SELECT COUNT(*) AS n FROM brain_collisions x
        JOIN brain_documents d ON d.id = x.document_a_id AND d.workspace_id = x.workspace_id
        WHERE x.workspace_id = ? AND x.status = 'open'${inList}`, [ws, ...collArgs])
    : await one("SELECT COUNT(*) AS n FROM brain_collisions WHERE workspace_id = ? AND status = 'open'", [ws]);
  return {
    documents: Number(docs?.n || 0),
    chunks: Number(ch?.n || 0),
    indexed_tokens: Number(ch?.t || 0),
    open_conflicts: Number(conf?.n || 0),
  };
}

export async function quotaFor(workspaceId) {
  const [settings, usage] = await Promise.all([getBrainSettings(workspaceId), brainUsage(workspaceId)]);
  return { ...settings, usage };
}

// ---------------------------------------------------------------- sources
// The owner connect action. consentBy is the consenting identity (the owner session, or
// an approval execution carrying the owner's decision) — it is recorded verbatim because
// "the owner performed the OAuth consent" is part of the source's provenance.
export async function connectSource(workspaceId, {
  projectId = null, type, name = '', scope = {}, mode = 'snapshot',
  onRevoke = 'retain', credential = null, consentBy = {},
} = {}) {
  const ws = Number(workspaceId);
  if (!type) throw Object.assign(new Error('a source needs a type'), { code: 'source_type_required' });
  const consent = {
    granted_by: consentBy || {},
    granted_at: new Date().toISOString(),
    read_only: true,
  };
  const r = await q(`INSERT INTO brain_sources (workspace_id, project_id, type, name, scope_json, mode, status, consent_json, credential_cipher, on_revoke)
    VALUES (?,?,?,?,?,?, 'active', ?, ?, ?)`,
    [ws, projectId ?? null, String(type).slice(0, 40), String(name || '').slice(0, 200),
     JSON.stringify(scope || {}), mode === 'scheduled_sync' ? 'scheduled_sync' : 'snapshot',
     JSON.stringify(consent), sealCredential(ws, credential), onRevoke === 'purge' ? 'purge' : 'retain']);
  return getSource(ws, Number(r.insertId));
}

export async function getSource(workspaceId, id) {
  if (!id) return null;
  const row = await one('SELECT * FROM brain_sources WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  return sourceOut(row);
}

export async function listSources(workspaceId, { projectId = undefined, status = null } = {}) {
  const args = [Number(workspaceId)];
  let where = 'workspace_id = ?';
  if (projectId !== undefined) { where += ' AND project_id <=> ?'; args.push(projectId); }
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  const rows = await q(`SELECT * FROM brain_sources WHERE ${where} ORDER BY id`, args);
  return rows.map(sourceOut);
}

// The decrypted credential, for the connector's own use and the owner's read path only.
export function readCredential(workspaceId, sourceOrId) {
  const cipher = typeof sourceOrId === 'object' ? sourceOrId?.credential_cipher : null;
  if (cipher) return openCredential(workspaceId, cipher);
  return null;
}
export async function readSourceCredential(workspaceId, id) {
  const row = await one('SELECT credential_cipher FROM brain_sources WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  return row ? openCredential(workspaceId, row.credential_cipher) : null;
}

// Changing sync settings is an owner act (Tier 3 at the gateway): snapshot stays the
// default; scheduled sync is the explicit per-source opt-in.
export async function updateSourceMode(workspaceId, id, mode, { projectId, by = {} } = {}) {
  const src = await getSource(workspaceId, id);
  if (!src || (projectId !== undefined && src.project_id !== projectId)) return null;
  if (src.status !== 'active') throw Object.assign(new Error('this source is not active'), { code: 'source_not_active' });
  await q('UPDATE brain_sources SET mode = ? WHERE id = ? AND workspace_id = ?',
    [mode === 'scheduled_sync' ? 'scheduled_sync' : 'snapshot', src.id, Number(workspaceId)]);
  return getSource(workspaceId, id);
}

// Revocation disables the connector immediately — the credential is wiped in the same
// write, so nothing can authenticate as this source again. The knowledge copies follow
// the owner's connect-time rule: retain keeps serving them; purge stops them being
// served as current in the same transaction-shaped step.
export async function revokeSource(workspaceId, id, { projectId, by = {} } = {}) {
  const ws = Number(workspaceId);
  const src = await getSource(ws, id);
  if (!src || (projectId !== undefined && src.project_id !== projectId)) return null;
  await q("UPDATE brain_sources SET status = 'revoked', credential_cipher = NULL WHERE id = ? AND workspace_id = ?", [src.id, ws]);
  if (src.on_revoke === 'purge') {
    await q("UPDATE brain_documents SET status = 'superseded' WHERE workspace_id = ? AND source_id = ? AND status = 'current'", [ws, src.id]);
  }
  return getSource(ws, id);
}

export async function markSourceSynced(workspaceId, id) {
  await q('UPDATE brain_sources SET last_sync_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
}
