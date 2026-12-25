// Harness Wave 5 — SOPs, the loadable binder (spec §3.5). An SOP is a Brain document
// (§3.9) in the `procedures` collection, Agent Skills-shaped: name + description
// metadata, a Markdown body, and bundled references. Disclosure is progressive — the
// brief and harness/sop-list expose only name/description; harness/sop-get loads the
// body when a task matches, and bundled references load only when the body points to
// them ([[key]] markers).
//
// The durable-write gate: an AI may draft a new SOP or propose a revision, but a draft
// does NOT become live on the AI's own write — it files a proposal in the Wave 3
// approval queue (payload kind 'tool', so owner approval re-enters the same dispatch
// and publishes through the sop-propose handler under the approval marker). The owner
// publishes directly from the editor; that is the owner's own write, not an AI's.
//
// The curator lifecycle (Hermes addendum B #4–#6): every SOP carries a load counter +
// last-used stamp (recorded by the Brain store on sop-get); untouched past the
// workspace's stale threshold (default 14d) or archive threshold (default 30d) it
// surfaces as a CURATION PROPOSAL in the editor — never silently archived or deleted,
// because a seasonal procedure can look dead for months and still be load-bearing.
// Archiving is always an owner action.
import { q, one } from '../db.js';
import { config } from '../config.js';
import * as BRAIN from './brain/documents.js';
import { queueApproval } from './policy.js';

export const sopsEnabled = () => !!config.harness?.sops;
export const COLLECTION = 'procedures';
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

export function slugify(text) {
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
  return s || 'sop';
}

// ---------------------------------------------------------------- settings
// Curation thresholds live on workspaces.settings (settings.harness_sops), mirroring
// the Wave 3 policy record's home — no migration for a settings record.
export const DEFAULT_SOP_SETTINGS = { stale_days: 14, archive_days: 30 };

async function workspaceSettings(workspaceId) {
  const ws = await one('SELECT settings FROM workspaces WHERE id = ?', [Number(workspaceId)]);
  if (!ws) throw Object.assign(new Error('workspace not found'), { code: 'not_found' });
  return parseJson(ws.settings) || {};
}

export async function getSopSettings(workspaceId) {
  const settings = await workspaceSettings(workspaceId);
  const stored = settings.harness_sops || {};
  return {
    stale_days: Number(stored.stale_days) > 0 ? Number(stored.stale_days) : DEFAULT_SOP_SETTINGS.stale_days,
    archive_days: Number(stored.archive_days) > 0 ? Number(stored.archive_days) : DEFAULT_SOP_SETTINGS.archive_days,
  };
}

export async function saveSopSettings(workspaceId, patch = {}, { userId = null } = {}) {
  const settings = await workspaceSettings(workspaceId);
  const current = await getSopSettings(workspaceId);
  const next = {
    stale_days: patch.stale_days != null && Number(patch.stale_days) > 0 ? Number(patch.stale_days) : current.stale_days,
    archive_days: patch.archive_days != null && Number(patch.archive_days) > 0 ? Number(patch.archive_days) : current.archive_days,
  };
  settings.harness_sops = { ...next, updated_at: new Date().toISOString(), updated_by: userId };
  await q('UPDATE workspaces SET settings = ? WHERE id = ?', [JSON.stringify(settings), Number(workspaceId)]);
  return next;
}

// ---------------------------------------------------------------- drafts
// One draft shape everywhere (tool handler, shift-review, delegation completion):
// { slug?, title, description, body_md, references: [{ key, title, body_md }] }.
export function normalizeDraft(draft = {}) {
  const references = (() => {
    const raw = draft.references ?? draft.references_json;
    const arr = typeof raw === 'string' ? parseJson(raw) : raw;
    if (!Array.isArray(arr)) return [];
    return arr.filter((r) => r && (r.key || r.title)).map((r) => ({
      key: slugify(r.key || r.title), title: String(r.title || r.key || 'Reference').slice(0, 300),
      body_md: String(r.body_md ?? r.body ?? ''),
    }));
  })();
  const title = String(draft.title || 'Untitled procedure').slice(0, 300);
  return {
    slug: slugify(draft.slug || title),
    title,
    description: String(draft.description || '').slice(0, 2000),
    body_md: String(draft.body_md ?? draft.body ?? ''),
    references,
  };
}

// ---------------------------------------------------------------- the binder
// Owner-side publish (the editor, and the approval execution path): create the SOP or
// revise it in place — a revision is a new version of the same Brain document.
export async function publishSop(workspaceId, projectId, draft, { updatedBy = null, via = 'owner' } = {}) {
  const ws = Number(workspaceId);
  const d = normalizeDraft(draft);
  const existing = await BRAIN.getDocument(ws, { slug: d.slug, projectId: Number(projectId), collection: COLLECTION });
  const provenance = { via, at: new Date().toISOString(), by: updatedBy };
  if (existing && existing.status !== 'archived') {
    return BRAIN.updateDocument(ws, existing.id, {
      title: d.title, description: d.description, bodyMd: d.body_md,
      references: d.references, provenance, updatedBy,
    });
  }
  return BRAIN.createDocument(ws, {
    projectId: Number(projectId), collection: COLLECTION, slug: d.slug, title: d.title,
    description: d.description, bodyMd: d.body_md, references: d.references,
    provenance, sourceType: 'sop', updatedBy,
  });
}

const curationOf = (doc, settings, now = new Date()) => {
  const basis = doc.last_used_at || doc.created_at;
  if (!basis) return { curation: null, days_idle: 0 };
  const days = Math.floor((now.getTime() - new Date(basis).getTime()) / 86400000);
  if (days >= settings.archive_days) return { curation: 'archive_due', days_idle: days };
  if (days >= settings.stale_days) return { curation: 'stale', days_idle: days };
  return { curation: null, days_idle: days };
};

const metaOut = (doc, settings) => {
  const { curation, days_idle } = curationOf(doc, settings);
  return {
    slug: doc.slug, name: doc.title, title: doc.title, description: doc.description,
    status: doc.status, version: doc.version, load_count: doc.load_count,
    last_used_at: doc.last_used_at, created_at: doc.created_at, updated_at: doc.updated_at,
    updated_by: doc.updated_by, curation, days_idle,
  };
};

// Metadata only — no body, no references. This is the list/brief disclosure shape.
// Harness Wave 8c: `collections` is a seat's allowed-collection set (null =
// unrestricted); SOPs live in the procedures collection, so a seat whose set
// excludes it reads an empty binder — absence, never an existence leak.
export async function listSops(workspaceId, projectId, { includeArchived = false, collections = null } = {}) {
  if (collections != null && !collections.includes(COLLECTION)) return [];
  const settings = await getSopSettings(workspaceId);
  const docs = await BRAIN.listDocuments(workspaceId, { projectId: Number(projectId), collection: COLLECTION, status: includeArchived ? null : 'current', limit: 200 });
  return docs.map((d) => metaOut(d, settings));
}

// The brief's SOP index (§3.1): names/descriptions of the project's procedures; bodies
// load on demand through sop-get.
export async function sopIndexForBrief(workspaceId, projectId, limit = 20, { collections = null } = {}) {
  const sops = await listSops(workspaceId, projectId, { collections });
  return sops.slice(0, limit).map((s) => ({ slug: s.slug, title: s.title, description: s.description }));
}

// The governed load: returns the body, counts the load, stamps last-used, and includes
// ONLY the bundled references the body actually points to ([[key]] markers) — a
// reference the body never mentions stays unloaded (§3.5 progressive disclosure).
export async function getSop(workspaceId, projectId, slug, { collections = null } = {}) {
  // Wave 8c: a seat that may not see the procedures collection gets the same
  // null as a SOP that does not exist.
  if (collections != null && !collections.includes(COLLECTION)) return null;
  const ws = Number(workspaceId);
  const doc = await BRAIN.getDocument(ws, { slug: slugify(slug), projectId: Number(projectId), collection: COLLECTION });
  if (!doc || doc.status === 'archived') return null;
  const loaded = await BRAIN.recordLoad(ws, doc.id);
  const pointed = new Set([...String(loaded.body_md || '').matchAll(/\[\[([a-z0-9-]+)\]\]/gi)].map((m) => slugify(m[1])));
  const references = (loaded.references || []).filter((r) => pointed.has(slugify(r.key || r.title)));
  const settings = await getSopSettings(ws);
  return { sop: { ...metaOut(loaded, settings), body_md: loaded.body_md }, references };
}

export async function curationProposals(workspaceId, projectId) {
  const sops = await listSops(workspaceId, projectId);
  return sops.filter((s) => s.curation).map((s) => ({
    slug: s.slug, title: s.title, days_idle: s.days_idle, last_used_at: s.last_used_at,
    proposal: s.curation === 'archive_due' ? 'archive' : 'review',
  }));
}

// The owner's archive tap — the ONLY path that archives. A curation proposal never
// changes a record by itself.
export async function archiveSop(workspaceId, projectId, slug, { updatedBy = null } = {}) {
  const doc = await BRAIN.getDocument(Number(workspaceId), { slug: slugify(slug), projectId: Number(projectId), collection: COLLECTION });
  if (!doc) return null;
  return BRAIN.setDocumentStatus(Number(workspaceId), doc.id, 'archived', { updatedBy });
}

// ---------------------------------------------------------------- proposals
// The durable-write gate. Files the draft in the Wave 3 approval queue with the same
// payload shape the gateway itself queues (kind 'tool'), so the owner's approval
// executes it through the same dispatch: sop-propose re-enters under the approval
// marker and publishes. Nothing about the draft is live until then.
export async function proposeSop(workspaceId, projectId, draft, { requester = {}, source = 'ai' } = {}) {
  const ws = Number(workspaceId);
  const d = normalizeDraft(draft);
  const existing = await BRAIN.getDocument(ws, { slug: d.slug, projectId: Number(projectId), collection: COLLECTION });
  return queueApproval(ws, {
    projectId: Number(projectId),
    tool: 'harness/sop-propose',
    action: 'propose',
    entityRef: `sop:${d.slug}`,
    payload: {
      kind: 'tool', toolkit: 'harness', slug: 'sop-propose',
      args: { project: Number(projectId), run: true, action: 'propose', params: { slug: d.slug, title: d.title, description: d.description, body_md: d.body_md, references: d.references } },
    },
    requester: { ...requester, source },
    tier: 3,
    reason: existing ? `AI-proposed revision of SOP '${d.slug}' — a durable procedure changes only on the owner's approval` : `AI-drafted SOP '${d.slug}' — a durable procedure goes live only on the owner's approval`,
    facts: [
      `${existing ? 'Revise' : 'New'} SOP: ${d.title} (${d.slug})`,
      d.description || 'No description supplied',
      existing ? `Currently v${existing.version}, loaded ${existing.load_count} time(s)` : 'Not yet in the binder',
      `Source: ${source}`,
    ],
  });
}
