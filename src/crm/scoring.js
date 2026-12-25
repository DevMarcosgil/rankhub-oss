// Lead scoring (REA-003, migration 307): the project's enabled rules add points to a contact; the total is kept in
// crm_contacts.lead_score. Rules read only facts RankHub already holds about the contact (tags, source, details filled in,
// a custom field, open stage, a won job, a booked appointment). Scoring is recalculated on demand and when rules change;
// it never sends anything and never changes any other field.
import { q, one } from '../db.js';

export const KINDS = {
  tag: { label: 'Has the tag', value: 'Tag name' },
  source: { label: 'Came from', value: 'Source, as shown on the contact' },
  field: { label: 'Custom field equals', key: 'Field key', value: 'Value (empty = any value filled in)' },
  stage: { label: 'Has an open opportunity in the stage', value: 'Stage name' },
  has_email: { label: 'Has an email address' },
  has_phone: { label: 'Has a phone number' },
  has_company: { label: 'Has a company' },
  appointment: { label: 'Has booked an appointment' },
  won: { label: 'Has a won opportunity' },
};
export const MAX_POINTS = 100;
const MAX_TOTAL = 1000;
const MAX_RULES = 50;
const MAX_CONTACTS = 20000;

const fail = (status, message) => { throw Object.assign(new Error(message), { status, scoring: true }); };

export function ruleInput(input) {
  const kind = String(input.kind || '');
  const spec = KINDS[kind];
  if (!spec) fail(400, `Kind must be one of ${Object.keys(KINDS).join(', ')}.`);
  const name = String(input.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  if (!name) fail(400, 'Give the rule a name.');
  const points = Number(input.points);
  if (!Number.isInteger(points) || points === 0 || Math.abs(points) > MAX_POINTS) fail(400, `Points must be a whole number from -${MAX_POINTS} to ${MAX_POINTS}, not zero.`);
  const key = String(input.match_key ?? '').trim().toLowerCase().slice(0, 40);
  const value = String(input.match_value ?? '').trim().slice(0, 120);
  if (spec.key && !/^[a-z0-9_]{1,40}$/.test(key)) fail(400, 'The field key uses letters, numbers and underscores.');
  if (spec.value && !spec.key && !value) fail(400, `${spec.value} is required.`);
  return { name, kind, match_key: spec.key ? key : '', match_value: spec.value ? value : '', points, enabled: input.enabled === false || input.enabled === '0' ? 0 : 1 };
}

/** Pure. facts: { tags:Set(lowercase), source, email, phone, company, fields:Map(key -> value), openStages:Set(lowercase), won, appointments } */
export function scoreContact(facts, rules) {
  let total = 0;
  const lc = (v) => String(v ?? '').trim().toLowerCase();
  for (const r of rules) {
    if (!Number(r.enabled ?? 1)) continue;
    let hit = false;
    switch (r.kind) {
      case 'tag': hit = facts.tags.has(lc(r.match_value)); break;
      case 'source': hit = lc(facts.source) === lc(r.match_value); break;
      case 'field': { const v = facts.fields.get(lc(r.match_key)); hit = v !== undefined && (lc(r.match_value) === '' ? lc(v) !== '' : lc(v) === lc(r.match_value)); break; }
      case 'stage': hit = facts.openStages.has(lc(r.match_value)); break;
      case 'has_email': hit = lc(facts.email) !== ''; break;
      case 'has_phone': hit = lc(facts.phone) !== ''; break;
      case 'has_company': hit = lc(facts.company) !== ''; break;
      case 'appointment': hit = Number(facts.appointments) > 0; break;
      case 'won': hit = !!facts.won; break;
      default: hit = false;
    }
    if (hit) total += Number(r.points) || 0;
  }
  return Math.max(-MAX_TOTAL, Math.min(MAX_TOTAL, total));
}

export async function listRules(scope) {
  return q('SELECT id, name, kind, match_key, match_value, points, enabled FROM crm_scoring_rules WHERE workspace_id = ? AND project_id = ? ORDER BY id LIMIT 100', [scope.workspaceId, scope.projectId]);
}
export async function saveRule(scope, input) {
  const v = ruleInput(input);
  if (input.rule_id) {
    const r = await q('UPDATE crm_scoring_rules SET name = ?, kind = ?, match_key = ?, match_value = ?, points = ?, enabled = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [v.name, v.kind, v.match_key, v.match_value, v.points, v.enabled, Number(input.rule_id) || 0, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Rule not found.');
    return { id: Number(input.rule_id) };
  }
  const n = Number((await one('SELECT COUNT(*) AS n FROM crm_scoring_rules WHERE workspace_id = ? AND project_id = ?', [scope.workspaceId, scope.projectId]))?.n || 0);
  if (n >= MAX_RULES) fail(409, `A project can have ${MAX_RULES} rules.`);
  const r = await q('INSERT INTO crm_scoring_rules (workspace_id, project_id, name, kind, match_key, match_value, points, enabled) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.name, v.kind, v.match_key, v.match_value, v.points, v.enabled]);
  return { id: r.insertId };
}
export async function deleteRule(scope, id) {
  const r = await q('DELETE FROM crm_scoring_rules WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Rule not found.');
  return { ok: true };
}

/** Recalculates every active contact of the project. Returns how many scores changed. */
export async function rescore(scope) {
  const rules = (await listRules(scope)).filter((r) => Number(r.enabled));
  const W = scope.workspaceId; const P = scope.projectId;
  let last = 0; let seen = 0; let changed = 0;
  for (;;) {
    const contacts = await q('SELECT id, source, email, phone, company, lead_score FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND id > ? AND deleted_at IS NULL AND archived_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 500', [W, P, last]);
    if (!contacts.length) break;
    const ids = contacts.map((c) => c.id);
    const by = (rows, f) => { const m = new Map(); for (const r of rows) { const k = Number(r.contact_id ?? r.record_id); (m.get(k) || m.set(k, []).get(k)).push(f ? f(r) : r); } return m; };
    const tags = by(await q('SELECT contact_id, tag FROM crm_contact_tags WHERE workspace_id = ? AND contact_id IN (?)', [W, ids]));
    const fields = by(await q("SELECT v.record_id, f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id = v.field_id AND f.workspace_id = v.workspace_id WHERE v.workspace_id = ? AND v.project_id = ? AND f.object_type = 'contact' AND v.record_id IN (?)", [W, P, ids]));
    const opps = by(await q('SELECT o.contact_id, s.name, s.kind FROM crm_opportunities o JOIN crm_stages s ON s.id = o.stage_id AND s.workspace_id = o.workspace_id WHERE o.workspace_id = ? AND o.project_id = ? AND o.archived_at IS NULL AND o.contact_id IN (?)', [W, P, ids]));
    const appts = new Map((await q("SELECT contact_id, COUNT(*) AS n FROM crm_appointments WHERE workspace_id = ? AND project_id = ? AND status <> 'cancelled' AND contact_id IN (?) GROUP BY contact_id", [W, P, ids])).map((r) => [Number(r.contact_id), Number(r.n)]));
    for (const c of contacts) {
      const o = opps.get(Number(c.id)) || [];
      const facts = {
        tags: new Set((tags.get(Number(c.id)) || []).map((t) => String(t.tag).toLowerCase())), source: c.source, email: c.email, phone: c.phone, company: c.company,
        fields: new Map((fields.get(Number(c.id)) || []).map((f) => [String(f.field_key).toLowerCase(), f.value_text])),
        openStages: new Set(o.filter((x) => x.kind === 'open').map((x) => String(x.name).toLowerCase())), won: o.some((x) => x.kind === 'won'), appointments: appts.get(Number(c.id)) || 0,
      };
      const score = scoreContact(facts, rules);
      if (score !== Number(c.lead_score)) {
        await q('UPDATE crm_contacts SET lead_score = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [score, c.id, W, P]);
        changed++;
      }
    }
    seen += contacts.length; last = contacts[contacts.length - 1].id;
    if (seen >= MAX_CONTACTS) break;
  }
  return { contacts: seen, changed, capped: seen >= MAX_CONTACTS };
}

export async function topScored(scope, limit = 20) {
  return q('SELECT id, name, company, lead_score FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND lead_score <> 0 AND deleted_at IS NULL AND archived_at IS NULL AND merged_into_id IS NULL ORDER BY lead_score DESC, id LIMIT ?', [scope.workspaceId, scope.projectId, Math.max(1, Math.min(100, Number(limit) || 20))]);
}
