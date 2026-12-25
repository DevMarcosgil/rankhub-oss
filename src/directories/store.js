// Directory Tracker storage (migration 528; Citations fields migration 814). Thin MySQL layer
// over the pure catalog/logic in src/seo/directories.js: every read/write is scoped by
// workspace_id + project_id, status moves are checked against TRACKER_TRANSITIONS there, and
// 'blocked'/'live' carry their required proof (reason / listing URL) via validateTrackerUpdate.
// One table serves both pages: the Directory Tracker browses the catalog over these rows, the
// Citations tool works the same rows as citation targets — a target is never tracked twice.
import { q, one } from '../db.js';
import { VERIFIED_TARGETS, directoryEntry, validateTrackerUpdate, validateCitationTarget } from '../seo/directories.js';

export async function listTracker(workspaceId, projectId) {
  return q('SELECT * FROM directory_tracker WHERE workspace_id = ? AND project_id = ? ORDER BY domain', [workspaceId, projectId]);
}

export async function getEntry(workspaceId, projectId, domain) {
  return one('SELECT * FROM directory_tracker WHERE workspace_id = ? AND project_id = ? AND domain = ?', [workspaceId, projectId, domain]);
}

// Seed a project's tracker with the 17 verified link-gap targets at not_started. Only fires when
// the project has no tracker rows at all (an emptied tracker is never silently refilled), and
// INSERT IGNORE keeps a re-run a no-op. Returns how many rows were inserted.
export async function ensureSeeded(workspaceId, projectId) {
  const existing = await one('SELECT COUNT(*) AS n FROM directory_tracker WHERE project_id = ?', [projectId]);
  if (Number(existing?.n || 0) > 0) return 0;
  let inserted = 0;
  for (const t of VERIFIED_TARGETS) {
    const r = await q('INSERT IGNORE INTO directory_tracker (workspace_id, project_id, domain, status) VALUES (?, ?, ?, ?)', [workspaceId, projectId, t.domain, 'not_started']);
    if (r.affectedRows) inserted += 1;
  }
  return inserted;
}

// Add one catalog directory to the tracker at not_started (no-op if already tracked).
export async function trackDomain(workspaceId, projectId, domain) {
  const entry = directoryEntry(domain);
  if (!entry) throw new Error(`"${domain}" is not in the directory catalog.`);
  await q('INSERT IGNORE INTO directory_tracker (workspace_id, project_id, domain, status) VALUES (?, ?, ?, ?)', [workspaceId, projectId, entry.domain, 'not_started']);
  return getEntry(workspaceId, projectId, entry.domain);
}

// Add a custom citation target (migration 814): a niche index/directory the closed catalog
// cannot hold. The domain is derived from the target URL; the row carries the name, the target
// URL and the type. Idempotent — re-adding a tracked domain returns the existing row (a domain
// that is also in the catalog is fine: the catalog identity wins at read time, the row is the
// one tracked record either way).
export async function addCustomTarget(workspaceId, projectId, input = {}) {
  const { ok, errors, value } = validateCitationTarget(input);
  if (!ok) throw new Error(errors.join(' '));
  await q('INSERT IGNORE INTO directory_tracker (workspace_id, project_id, domain, status, display_name, target_url, target_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [workspaceId, projectId, value.domain, 'not_started', value.name, value.url, value.type, String(input.notes || '').slice(0, 2000) || null]);
  return getEntry(workspaceId, projectId, value.domain);
}

// Apply a patch ({ status?, listingUrl?, blockedReason?, notes?, targetType?, copyPacket?,
// submittedAt? }) to one tracked target. Works for catalog directories and for custom targets
// (a tracked row with no catalog entry validates against its own domain). Validation
// (transition, blocked reason, live URL on the target's domain, type, date) lives in the pure
// layer; an invalid patch throws with every problem listed and writes nothing. Entering
// 'submitted' stamps submitted_at unless a date was given; returning to 'not_started' clears it.
export async function updateEntry(workspaceId, projectId, domain, patch = {}) {
  const cleanDomain = String(domain || '').replace(/^www\./, '');
  const current = await getEntry(workspaceId, projectId, cleanDomain);
  const entry = directoryEntry(cleanDomain) || (current ? { domain: current.domain } : null);
  if (!entry) throw new Error(`"${cleanDomain}" is not in the directory catalog.`);
  const { ok, errors, value } = validateTrackerUpdate(entry, current, patch);
  if (!ok) throw new Error(errors.join(' '));
  const statusChanged = value.status !== (current?.status || 'not_started');
  let submittedAt = value.submittedAt;
  if (value.status === 'submitted' && statusChanged && !submittedAt) submittedAt = new Date();
  if (value.status === 'not_started') submittedAt = null;
  await q(`INSERT INTO directory_tracker (workspace_id, project_id, domain, status, listing_url, blocked_reason, notes, target_type, copy_packet, submitted_at, status_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${statusChanged ? 'NOW()' : 'NULL'})
      ON DUPLICATE KEY UPDATE status = VALUES(status), listing_url = VALUES(listing_url), blocked_reason = VALUES(blocked_reason), notes = VALUES(notes),
        target_type = VALUES(target_type), copy_packet = VALUES(copy_packet), submitted_at = VALUES(submitted_at),
        status_at = ${statusChanged ? 'NOW()' : 'status_at'}, updated_at = NOW()`,
  [workspaceId, projectId, entry.domain, value.status, value.listingUrl, value.blockedReason, value.notes || null, value.targetType, value.copyPacket || null, submittedAt]);
  return getEntry(workspaceId, projectId, entry.domain);
}
