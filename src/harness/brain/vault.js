// Brain Vault Sync, phase 1 (flag BRAIN_VAULT_SYNC, default off; needs
// HARNESS_BRAIN): the server-side .md vault. The Brain's knowledge lives as
// body_md rows in brain_documents (documents.js); this module materialises
// one project's current documents as a vault of .md files — front matter
// (id, slug, title, collection, version, stored content_hash) over the
// verbatim body — plus a hash manifest a device copy can verify itself
// against: every file entry carries the sha256 of its exact bytes, and the
// vault_hash is the sha256 of the sorted "path:sha256" lines, so a holder
// can prove what it holds without trusting the server.
//
// Scoping mirrors the Brain itself: workspace_id + project_id with the same
// null-safe <=> match the retrieval paths use, and only status='current'
// documents ship — superseded is stale, archived is retired, and a
// quarantined document (a screening record, never indexed) NEVER leaves.
// Phase 1 is pull-only: no device push, no conflict handling (phase 2).
import crypto from 'node:crypto';
import { mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { q } from '../../db.js';
import { config } from '../../config.js';

export const BRAIN_VAULT_PULL_DAILY_LIMIT = 10; // per workspace per day — the Starter Brain Report precedent
export const BRAIN_VAULT_RATE_WINDOW_SECONDS = 24 * 60 * 60;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const stamp = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
  return String(v).slice(0, 19);
};
// A vault path segment can never escape the vault: anything outside
// [a-zA-Z0-9._-] folds to '-', and leading dots are stripped.
const segment = (v, fallback) => {
  const s = String(v ?? '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^\.+/, '').replace(/-+$/, '');
  return s || fallback;
};

export function vaultRoot() {
  return process.env.BRAIN_VAULT_DIR
    ? path.resolve(process.env.BRAIN_VAULT_DIR)
    : path.join(config.fileStorageDir, 'brain-vault');
}

function fileContent(doc) {
  const fm = [
    '---',
    `id: ${doc.id}`,
    `slug: ${doc.slug ? JSON.stringify(doc.slug) : 'null'}`,
    `title: ${JSON.stringify(doc.title ?? '')}`,
    `collection: ${JSON.stringify(doc.collection || 'knowledge')}`,
    `version: ${doc.version}`,
    `content_hash: ${JSON.stringify(doc.content_hash || sha(doc.body_md || ''))}`,
    `updated_at: ${doc.updated_at ? JSON.stringify(stamp(doc.updated_at)) : 'null'}`,
    '---',
    '',
  ].join('\n');
  return fm + String(doc.body_md || '');
}

// Parse a vault file back into its front matter + verbatim body (phase 2:
// devices hold, edit and push these files, so the format must round-trip).
// Lenient by design — a device-edited file may carry bare or JSON-quoted
// values; anything unparseable degrades to a plain string, and a file with
// no front matter is all body.
export function parseVaultFile(content) {
  const text = String(content ?? '');
  if (!text.startsWith('---\n')) return { meta: {}, body_md: text };
  const end = text.indexOf('\n---\n', 4);
  if (end === -1) return { meta: {}, body_md: text };
  const meta = {};
  for (const line of text.slice(4, end).split('\n')) {
    const m = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    try { v = JSON.parse(v); } catch { /* bare value stays a string */ }
    meta[m[1]] = v;
  }
  if (meta.id != null) meta.id = Number(meta.id);
  if (meta.version != null) meta.version = Number(meta.version);
  return { meta, body_md: text.slice(end + 5) };
}

// Build the vault in memory: { manifest, files }. files carry the exact
// bytes (as utf8 strings) the materialised vault writes and the pull
// endpoint returns; manifest is the verifiable index over them.
export async function buildVault(workspaceId, { projectId = null, collections = null } = {}) {
  const ws = Number(workspaceId);
  const pid = projectId == null ? null : Number(projectId);
  const rows = await q(
    `SELECT id, slug, title, collection, version, status, content_hash, body_md, updated_at
       FROM brain_documents
      WHERE workspace_id = ? AND project_id <=> ? AND status = 'current'
      ORDER BY collection, slug, id`,
    [ws, pid]);
  const visible = Array.isArray(collections) ? rows.filter((r) => collections.includes(r.collection)) : rows;
  const used = new Set();
  const files = visible.map((r) => {
    const doc = { ...r, id: Number(r.id), version: Number(r.version || 1) };
    const base = segment(doc.slug, `doc-${doc.id}`);
    let rel = `${segment(doc.collection, 'knowledge')}/${base}.md`;
    if (used.has(rel)) rel = `${segment(doc.collection, 'knowledge')}/${base}-${doc.id}.md`;
    used.add(rel);
    const content = fileContent(doc);
    return {
      path: rel, document_id: doc.id, slug: doc.slug || null,
      collection: doc.collection || 'knowledge', version: doc.version,
      content_hash: doc.content_hash || sha(doc.body_md || ''),
      sha256: sha(content), bytes: Buffer.byteLength(content), content,
    };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const vaultHash = sha(files.map((f) => `${f.path}:${f.sha256}`).join('\n'));
  const manifest = {
    format: 'rankhub-brain-vault', version: 1,
    workspace_id: ws, project_id: pid,
    generated_at: new Date().toISOString(),
    file_count: files.length,
    total_bytes: files.reduce((n, f) => n + f.bytes, 0),
    vault_hash: vaultHash,
    files: files.map(({ content, ...entry }) => entry),
  };
  return { manifest, files };
}

// Materialise the vault on disk under <root>/<workspace>/<project>/ and
// prune any .md file the current document set no longer produces, so the
// on-disk copy is exactly the manifest — nothing more, nothing stale.
export async function materializeVault(workspaceId, { projectId = null, collections = null, rootDir = null } = {}) {
  const { manifest, files } = await buildVault(workspaceId, { projectId, collections });
  const dir = path.join(rootDir ? path.resolve(rootDir) : vaultRoot(), String(manifest.workspace_id), String(manifest.project_id ?? 'workspace'));
  await mkdir(dir, { recursive: true });
  const wanted = new Set(files.map((f) => f.path));
  for (const f of files) {
    const target = path.join(dir, f.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, f.content, 'utf8');
  }
  const prune = async (sub) => {
    const abs = path.join(dir, sub);
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) await prune(rel);
      else if (e.name.endsWith('.md') && !wanted.has(rel)) await rm(path.join(dir, rel), { force: true });
    }
  };
  await prune('');
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { dir, manifest };
}
