// Database health (KW Wave 1, F1): the database side of health-rules.js.
// Loads the fields the rules read for a project's active contacts, scores
// them, and either reports the roll-up or stamps the cached score
// (crm_contacts.health_score, migration 933) that the contacts list sorts
// and filters on. The cache is refreshed by the nightly job
// (src/jobs/crm_health_recompute.js) and by the contacts page recompute
// action; a single contact's health is always computed live.
import { q, one } from '../db.js';
import { scoreContact, rollUpHealth } from './health-rules.js';
import { fail, tx } from './store.js';

const CONTACT_COLS = 'id, name, email, phone, phone_mobile, phone_work, phone_other, extra_emails, extra_phones, address_line1, city, state, postal, source';
const ACTIVE = 'archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL';

// Every active contact in the project with the two side inputs the rules
// need: its tags, and whether anything is queued for it (an open task, a
// future appointment, or an open opportunity).
export async function loadHealthInputs(scope, onlyId = null) {
  const W = scope.workspaceId; const P = scope.projectId;
  const rows = await q(`SELECT ${CONTACT_COLS} FROM crm_contacts WHERE workspace_id=? AND project_id=? AND ${ACTIVE}${onlyId ? ' AND id=?' : ''} ORDER BY id`,
    onlyId ? [W, P, Number(onlyId)] : [W, P]);
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  const ph = ids.map(() => '?').join(',');
  const tagRows = await q(`SELECT contact_id, tag FROM crm_contact_tags WHERE workspace_id=? AND contact_id IN (${ph})`, [W, ...ids]);
  const tagMap = new Map();
  for (const t of tagRows) {
    const k = Number(t.contact_id);
    if (!tagMap.has(k)) tagMap.set(k, []);
    tagMap.get(k).push(t.tag);
  }
  const next = new Set();
  const [tasks, appts, deals] = await Promise.all([
    q(`SELECT DISTINCT contact_id FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL AND skipped_at IS NULL AND contact_id IN (${ph})`, [W, P, ...ids]),
    q(`SELECT DISTINCT contact_id FROM crm_appointments WHERE workspace_id=? AND project_id=? AND start_ms>=? AND status NOT IN ('cancelled','canceled') AND contact_id IN (${ph})`, [W, P, Date.now(), ...ids]),
    q(`SELECT DISTINCT contact_id FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND status='open' AND contact_id IN (${ph})`, [W, P, ...ids]),
  ]);
  for (const r of [...tasks, ...appts, ...deals]) next.add(Number(r.contact_id));
  return rows.map((r) => ({ ...r, id: Number(r.id), tags: tagMap.get(Number(r.id)) || [], has_next_action: next.has(Number(r.id)) }));
}

// One contact, computed live: its score, what it has, what it is missing,
// and when the cached score was last stamped.
export async function contactHealth(scope, contactId) {
  const row = await one('SELECT health_computed_at FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL',
    [Number(contactId), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Contact not found');
  const [input] = await loadHealthInputs(scope, contactId);
  if (!input) fail(404, 'Contact not found');
  const s = scoreContact(input);
  return { contact_id: Number(contactId), score: s.score, present: s.present, missing: s.missing, computed_at: row.health_computed_at ?? null };
}

// The project roll-up over live values (the dashboard widget and the
// `health` tool action read this; it does not touch the cache).
export async function projectHealth(scope) {
  const inputs = await loadHealthInputs(scope);
  return rollUpHealth(inputs.map(scoreContact));
}

// Recompute and stamp the cached score for every active contact in the
// project. Returns the same roll-up projectHealth reports.
export async function recomputeProjectHealth(scope) {
  const inputs = await loadHealthInputs(scope);
  const scored = inputs.map((input) => ({ id: input.id, ...scoreContact(input) }));
  await tx(async (db) => {
    for (const s of scored) {
      await db.run('UPDATE crm_contacts SET health_score=?, health_computed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?',
        [s.score, s.id, scope.workspaceId, scope.projectId]);
    }
  });
  return rollUpHealth(scored);
}
