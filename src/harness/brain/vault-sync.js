// Brain Vault Sync, phase 2 (flag BRAIN_VAULT_SYNC, default off; needs
// HARNESS_BRAIN): the device side of the vault, and two-way sync.
//
// Phase 1 (vault.js) made the server vault + pull. Phase 2 gives a device
// a local copy it can hold and read OFFLINE — plain .md files + the hash
// manifest on disk, no server, no database — and syncs it both ways:
//
//   * Delta pull: the device presents the manifest it already holds; the
//     server transfers only the files whose sha256 moved (plus the new
//     manifest, the cheap index). A file the device edited locally AND
//     the server changed is a conflict in the plan — it is never
//     transferred over the local edit.
//   * Push: a device sends edited files with the content_hash each edit
//     was based on. A push whose base still matches the server applies as
//     a new document version (documents.js revisions — never a second
//     document). A push whose base the server has moved past is a
//     CONFLICT: surfaced with both sides' hashes, and the server copy is
//     left exactly as it was. Nothing is ever silently overwritten.
//
// Scoping mirrors phase 1 and the Brain itself: workspace_id + project_id
// with the same null-safe <=> match, only status='current' documents take
// part (a quarantined document never leaves and can never be pushed into
// existence under its id), and every push resolves its target inside the
// call's own workspace + project or not at all.
import crypto from 'node:crypto';
import { mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { q } from '../../db.js';
import { buildVault, parseVaultFile } from './vault.js';
import { createDocument, updateDocument, getDocument } from './documents.js';

export const BRAIN_VAULT_PUSH_DAILY_LIMIT = 10; // per workspace per day — the phase 1 pull precedent

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const stamp = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
  return String(v).slice(0, 19);
};

// ---------------------------------------------------------------- delta plan
// Pure three-way plan over two manifests. `localShaByPath` is the device's
// own on-disk hash per path (what it actually holds now); where it differs
// from the device manifest's recorded sha, the device has a local edit.
export function planDeltaPull(serverManifest, deviceManifest, localShaByPath = {}) {
  const base = new Map(((deviceManifest && deviceManifest.files) || []).map((f) => [f.path, f]));
  const serverPaths = new Set();
  const transfer = [];
  const unchanged = [];
  const conflicts = [];
  for (const entry of (serverManifest && serverManifest.files) || []) {
    serverPaths.add(entry.path);
    const held = base.get(entry.path);
    if (!held) { transfer.push(entry); continue; }
    if (held.sha256 === entry.sha256) { unchanged.push(entry.path); continue; }
    const local = localShaByPath[entry.path];
    if (local && local !== held.sha256) {
      conflicts.push({ path: entry.path, document_id: entry.document_id ?? held.document_id ?? null, reason: 'both_changed', server_sha256: entry.sha256, device_sha256: local });
      continue;
    }
    transfer.push(entry);
  }
  const deleted = [];
  for (const [p, held] of base) {
    if (serverPaths.has(p)) continue;
    const local = localShaByPath[p];
    if (local && local !== held.sha256) {
      conflicts.push({ path: p, document_id: held.document_id ?? null, reason: 'deleted_upstream', server_sha256: null, device_sha256: local });
    } else deleted.push(p);
  }
  return { transfer, unchanged, deleted, conflicts };
}

// Server side of the delta pull: `known` is the device manifest's file
// entries ([{ path, sha256 }]). Returns the new manifest (always — it is
// the cheap index), the full file objects for ONLY the entries whose hash
// moved or that are new, and the paths the device should delete.
export async function deltaPull(workspaceId, { projectId = null, collections = null, known = [] } = {}) {
  const { manifest, files } = await buildVault(workspaceId, { projectId, collections });
  const knownByPath = new Map((Array.isArray(known) ? known : []).map((k) => [String(k?.path || ''), String(k?.sha256 || '')]));
  const currentPaths = new Set(files.map((f) => f.path));
  const moved = files.filter((f) => knownByPath.get(f.path) !== f.sha256);
  const deleted = [...knownByPath.keys()].filter((p) => p && !currentPaths.has(p));
  return { manifest, files: moved, deleted, unchanged_count: files.length - moved.length };
}

// ---------------------------------------------------------------- push
// Apply device-pushed files to the Brain. Each candidate:
//   { path, content, base_content_hash }
// base_content_hash is the content_hash of the server document the edit
// was based on (null for a document the device believes is new). The
// verdict per file is exactly one of applied / unchanged / conflict — a
// conflict NEVER writes.
export async function pushDocuments(workspaceId, { projectId = null, collections = null, files = [], updatedBy = 'vault-sync' } = {}) {
  const ws = Number(workspaceId);
  const pid = projectId == null ? null : Number(projectId);
  const applied = [];
  const unchanged = [];
  const conflicts = [];
  const list = Array.isArray(files) ? files.slice(0, 100) : [];
  for (const cand of list) {
    const relPath = String(cand?.path || '');
    const content = String(cand?.content ?? '');
    if (!relPath || relPath.split('/').includes('..') || content.length > 1_000_000) {
      conflicts.push({ path: relPath || null, document_id: null, reason: 'invalid_file' });
      continue;
    }
    const { meta, body_md: body } = parseVaultFile(content);
    const pushedHash = sha(body);
    const base = cand?.base_content_hash != null ? String(cand.base_content_hash) : null;
    const collection = String(meta.collection || relPath.split('/')[0] || 'knowledge').slice(0, 40);
    if (Array.isArray(collections) && !collections.includes(collection)) {
      conflicts.push({ path: relPath, document_id: meta.id ?? null, reason: 'collection_not_visible' });
      continue;
    }
    const slug = meta.slug ? String(meta.slug).slice(0, 160) : path.posix.basename(relPath).replace(/\.md$/, '');
    // Resolve the target: by front-matter id first (project-scoped — an id
    // from a sibling project or another workspace resolves to nothing),
    // else by (collection, slug) among this project's current documents.
    let doc = null;
    if (meta.id != null && Number.isFinite(meta.id)) {
      const byId = await getDocument(ws, { id: meta.id, projectId: pid });
      if (byId && byId.status === 'current') doc = byId;
    }
    if (!doc && slug) {
      const rows = await q(
        `SELECT id FROM brain_documents WHERE workspace_id = ? AND project_id <=> ? AND collection = ? AND slug = ? AND status = 'current' ORDER BY id DESC LIMIT 1`,
        [ws, pid, collection, slug]);
      if (rows.length) doc = await getDocument(ws, { id: Number(rows[0].id) });
    }
    if (!doc) {
      if (meta.id != null) {
        // The device names a document this project cannot see as current —
        // archived, quarantined, foreign, or gone. Never resurrect it.
        conflicts.push({ path: relPath, document_id: meta.id, reason: 'target_not_current', pushed_content_hash: pushedHash });
        continue;
      }
      const created = await createDocument(ws, {
        projectId: pid, collection, slug: slug || null,
        title: meta.title ? String(meta.title).slice(0, 300) : (slug || 'Device document'),
        bodyMd: body, sourceType: 'vault-push', sourceRef: relPath,
        provenance: { via: 'brain-vault-push' }, updatedBy,
      });
      applied.push({ path: relPath, document_id: created.id, version: created.version, content_hash: created.content_hash });
      continue;
    }
    if (base == null) {
      conflicts.push({ path: relPath, document_id: doc.id, reason: 'exists_on_server', server: { version: doc.version, content_hash: doc.content_hash, updated_at: stamp(doc.updated_at) }, pushed_content_hash: pushedHash });
      continue;
    }
    if (String(doc.content_hash || '') !== base) {
      conflicts.push({ path: relPath, document_id: doc.id, reason: 'server_changed', server: { version: doc.version, content_hash: doc.content_hash, updated_at: stamp(doc.updated_at) }, pushed_content_hash: pushedHash });
      continue;
    }
    if (pushedHash === String(doc.content_hash || '')) {
      unchanged.push({ path: relPath, document_id: doc.id, version: doc.version, content_hash: doc.content_hash });
      continue;
    }
    const updated = await updateDocument(ws, doc.id, {
      title: meta.title ? String(meta.title).slice(0, 300) : undefined,
      bodyMd: body, updatedBy,
    });
    applied.push({ path: relPath, document_id: doc.id, version: updated.version, content_hash: updated.content_hash });
  }
  return { applied, unchanged, conflicts };
}

// ---------------------------------------------------------------- device store
// A device vault is a directory: the vault's .md files at their manifest
// paths, manifest.json (the server's index, verbatim), and sync-state.json
// (the base each local file was synced at — the device's half of the
// three-way sync). Reads below touch ONLY this directory.
function deviceFilePath(dir, rel) {
  const root = path.resolve(dir);
  const target = path.resolve(root, String(rel || ''));
  if (target !== root && !target.startsWith(root + path.sep)) throw Object.assign(new Error(`vault path escapes the device vault: ${rel}`), { code: 'bad_path' });
  return target;
}

function syncStateOf(manifest) {
  const base = {};
  for (const f of (manifest && manifest.files) || []) {
    base[f.path] = { sha256: f.sha256, content_hash: f.content_hash, document_id: f.document_id, version: f.version };
  }
  return { format: 'rankhub-brain-vault-device', version: 1, vault_hash: manifest?.vault_hash || null, synced_at: new Date().toISOString(), base };
}

export async function writeDeviceVault(dir, { manifest, files }) {
  await mkdir(dir, { recursive: true });
  for (const f of files || []) {
    const target = deviceFilePath(dir, f.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, f.content, 'utf8');
  }
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await writeFile(path.join(dir, 'sync-state.json'), JSON.stringify(syncStateOf(manifest), null, 2) + '\n', 'utf8');
  return { dir, file_count: (files || []).length };
}

export async function readDeviceManifest(dir) {
  try { return JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')); } catch { return null; }
}

export async function listDeviceDocuments(dir) {
  const manifest = await readDeviceManifest(dir);
  return (manifest && manifest.files) || [];
}

// Offline read: parse one held file from disk. No server, no database —
// what the device holds is what it reads, verifiable against its own hash.
export async function readDeviceDocument(dir, relPath) {
  const target = deviceFilePath(dir, relPath);
  const content = await readFile(target, 'utf8');
  const { meta, body_md } = parseVaultFile(content);
  return { path: String(relPath), sha256: sha(content), content, meta, body_md };
}

export async function deviceLocalHashes(dir) {
  const out = {};
  const walk = async (sub) => {
    const abs = sub ? path.join(dir, sub) : dir;
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(rel);
      else if (e.name.endsWith('.md')) out[rel] = sha(await readFile(path.join(dir, rel), 'utf8'));
    }
  };
  await walk('');
  return out;
}

// Apply a server delta (deltaPull's shape) to the device copy: write the
// transferred files, remove the deleted ones, and re-base the manifest +
// sync state on the new manifest. Locally edited files are the caller's
// responsibility to exclude first (planDeltaPull's conflicts) — this
// applies exactly what it is given.
export async function applyDeltaToDevice(dir, { manifest, files = [], deleted = [] }) {
  let written = 0;
  let removed = 0;
  for (const f of files) {
    const target = deviceFilePath(dir, f.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, f.content, 'utf8');
    written += 1;
  }
  for (const rel of deleted) {
    const target = deviceFilePath(dir, rel);
    const before = await stat(target).catch(() => null);
    await rm(target, { force: true });
    if (before) removed += 1;
  }
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await writeFile(path.join(dir, 'sync-state.json'), JSON.stringify(syncStateOf(manifest), null, 2) + '\n', 'utf8');
  return { written, removed };
}
