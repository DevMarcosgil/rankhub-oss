// src/field/photo-automations.js — Assistant Automations (CompanyCam completion, 2026-11-29; migration 523).
// A minimal photo-event automation rules engine, per workspace+project:
//   WHEN  photo_uploaded (photos.insertPhoto, after the insert commits) or photo_tagged (photos.tagPhotos)
//   IF    every condition the rule sets matches: condition_stage = the photo's stage,
//         condition_tag = a tag name present on the photo, condition_work_type = the job's work_type
//   THEN  ONE internal action: apply_tag (a tag by name), set_stage, create_task (a job task via
//         crm/tasks-extra createTaskFull, internal when the job has no contact), create_note (a field_log line).
// INTERNAL actions only — there is deliberately no email/SMS/webhook action; sending stays off platform-wide.
// Actions write directly (never through tagPhotos/updatePhoto), so an automation can never re-trigger itself.
// A firing never breaks the upload/tag that caused it: firePhotoAutomations catches everything, and each
// matched rule's outcome lands in field_photo_automation_runs (status fired | error, with a short detail).
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';

export const AUTOMATION_TRIGGERS = ['photo_uploaded', 'photo_tagged'];
export const AUTOMATION_ACTIONS = ['apply_tag', 'set_stage', 'create_task', 'create_note'];
// Same list as photos.STAGES (src/field/photos.js); duplicated to avoid an import cycle (photos.js hooks in here).
export const AUTOMATION_STAGES = ['before', 'during', 'after', 'damage', 'materials', 'other'];
const scoped = scope => [scope.workspaceId, scope.projectId];

function pick(v, list, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}
const optStr = (v, max, label) => { const s = str(v, { max, label: label || 'Value' }); return s ? s : null; };
const optStage = v => (v == null || String(v).trim() === '' ? null : pick(v, AUTOMATION_STAGES, 'Stage'));

// ---------- pure matching (unit-tested without a DB) ----------
// event: { trigger, stage, tags: [names], work_type }. A rule matches when it is enabled, the trigger
// is the same, and every condition the rule actually sets holds. Tag compare is case-insensitive.
export function ruleMatches(rule, event) {
  if (!rule || !event) return false;
  if (rule.enabled != null && !Number(rule.enabled)) return false;
  if (rule.trigger_event !== event.trigger) return false;
  if (rule.condition_stage && rule.condition_stage !== (event.stage || null)) return false;
  if (rule.condition_tag) {
    const want = String(rule.condition_tag).toLowerCase();
    if (![].concat(event.tags || []).some(t => String(t).toLowerCase() === want)) return false;
  }
  if (rule.condition_work_type && rule.condition_work_type !== (event.work_type || null)) return false;
  return true;
}

// ---------- rule CRUD ----------
export function ruleOut(row) {
  if (!row) return row;
  return { ...row, id: Number(row.id), enabled: !!Number(row.enabled) };
}
export async function listRules(scope) {
  const rows = await q('SELECT * FROM field_photo_automation_rules WHERE workspace_id=? AND project_id=? ORDER BY id', scoped(scope));
  return rows.map(ruleOut);
}
function ruleFields(input) {
  const trigger = pick(input.trigger_event ?? input.trigger, AUTOMATION_TRIGGERS, 'Trigger');
  const action = pick(input.action_type ?? input.action, AUTOMATION_ACTIONS, 'Action');
  const f = {
    name: str(input.name, { max: 120, min: 1, label: 'Rule name' }),
    trigger_event: trigger,
    condition_stage: optStage(input.condition_stage),
    condition_tag: optStr(input.condition_tag, 60, 'Condition tag'),
    condition_work_type: optStr(input.condition_work_type, 80, 'Job type'),
    action_type: action,
    action_tag: optStr(input.action_tag, 60, 'Tag to apply'),
    action_stage: optStage(input.action_stage),
    action_title: optStr(input.action_title, 255, 'Task / note text'),
  };
  if (action === 'apply_tag' && !f.action_tag) fail(400, 'An apply_tag rule needs action_tag (the tag name to apply)');
  if (action === 'set_stage' && !f.action_stage) fail(400, 'A set_stage rule needs action_stage');
  if ((action === 'create_task' || action === 'create_note') && !f.action_title) fail(400, `A ${action} rule needs action_title (the text to create)`);
  return f;
}
const enabledOf = v => (v === undefined ? undefined : (v === true || v === 1 || ['1', 'true', 'on', 'yes'].includes(String(v).toLowerCase()) ? 1 : 0));
export async function createRule(scope, input = {}) {
  const f = ruleFields(input);
  const enabled = enabledOf(input.enabled) ?? 1;
  const r = await q(`INSERT INTO field_photo_automation_rules (workspace_id, project_id, name, enabled, trigger_event, condition_stage, condition_tag, condition_work_type, action_type, action_tag, action_stage, action_title, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...scoped(scope), f.name, enabled, f.trigger_event, f.condition_stage, f.condition_tag, f.condition_work_type, f.action_type, f.action_tag, f.action_stage, f.action_title, scope.userId ?? null]);
  return ruleOut(await one('SELECT * FROM field_photo_automation_rules WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, ...scoped(scope)]));
}
export async function updateRule(scope, input = {}) {
  const id = idOf(input.id, 'Rule');
  const row = await one('SELECT * FROM field_photo_automation_rules WHERE id=? AND workspace_id=? AND project_id=?', [id, ...scoped(scope)]);
  if (!row) fail(404, 'Automation rule not found');
  // Partial update: any field not sent keeps its stored value; the merged rule is re-validated whole.
  const merged = { ...row, ...Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && !['id', 'project', 'project_id'].includes(k))) };
  const f = ruleFields(merged);
  const enabled = enabledOf(input.enabled) ?? Number(row.enabled);
  await q(`UPDATE field_photo_automation_rules SET name=?, enabled=?, trigger_event=?, condition_stage=?, condition_tag=?, condition_work_type=?, action_type=?, action_tag=?, action_stage=?, action_title=? WHERE id=? AND workspace_id=? AND project_id=?`,
    [f.name, enabled, f.trigger_event, f.condition_stage, f.condition_tag, f.condition_work_type, f.action_type, f.action_tag, f.action_stage, f.action_title, id, ...scoped(scope)]);
  return ruleOut(await one('SELECT * FROM field_photo_automation_rules WHERE id=? AND workspace_id=? AND project_id=?', [id, ...scoped(scope)]));
}
export async function deleteRule(scope, { id } = {}) {
  const rid = idOf(id, 'Rule');
  const r = await q('DELETE FROM field_photo_automation_rules WHERE id=? AND workspace_id=? AND project_id=?', [rid, ...scoped(scope)]);
  if (!r.affectedRows) fail(404, 'Automation rule not found');
  return { id: rid, deleted: true };
}
export async function listExecutions(scope, { limit = 50 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = await q(`SELECT r.*, ru.name AS rule_name FROM field_photo_automation_runs r LEFT JOIN field_photo_automation_rules ru ON ru.id=r.rule_id
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.id DESC LIMIT ?`, [...scoped(scope), n]);
  return rows.map(x => ({ ...x, id: Number(x.id), rule_id: Number(x.rule_id), photo_id: Number(x.photo_id), job_id: x.job_id == null ? null : Number(x.job_id) }));
}

// ---------- action executors (internal only; direct writes, no re-trigger) ----------
async function execAction(scope, rule, photo) {
  if (rule.action_type === 'apply_tag') {
    await q('INSERT IGNORE INTO field_tags (workspace_id, project_id, name) VALUES (?,?,?)', [...scoped(scope), rule.action_tag]);
    const tag = await one('SELECT id FROM field_tags WHERE workspace_id=? AND project_id=? AND name=?', [...scoped(scope), rule.action_tag]);
    const r = await q('INSERT IGNORE INTO field_photo_tags (photo_id, tag_id) VALUES (?,?)', [photo.id, tag.id]);
    return Number(r.affectedRows) ? `tagged "${rule.action_tag}"` : `already tagged "${rule.action_tag}"`;
  }
  if (rule.action_type === 'set_stage') {
    await q('UPDATE field_photos SET stage=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [rule.action_stage, photo.id, ...scoped(scope)]);
    return `stage set to ${rule.action_stage}`;
  }
  if (rule.action_type === 'create_task') {
    if (!photo.job_id) fail(400, 'Photo has no job; a task belongs to a job');
    const tk = await import('../crm/tasks-extra.js');
    const t = await tk.createTaskFull(scope, { job_id: photo.job_id, title: rule.action_title, internal: 1 });
    return `task ${t.id} created on job ${photo.job_id}`;
  }
  if (rule.action_type === 'create_note') {
    if (!photo.job_id) fail(400, 'Photo has no job; a note belongs to a job');
    const { writeLog } = await import('./store.js');
    await writeLog({ run: (sql, args) => q(sql, args) }, scope, photo.job_id, 'automation', `Automation "${rule.name}": ${rule.action_title} (photo ${photo.id})`, { source: 'automation' });
    return `note added to job ${photo.job_id}`;
  }
  fail(400, `Unknown action ${rule.action_type}`);
}

// ---------- the hook ----------
// Called AFTER the causing write commits (insertPhoto / tagPhotos in src/field/photos.js). Never throws:
// a broken rule must not break an upload or a tag. Returns the runs it logged (tests + callers may inspect).
export async function firePhotoAutomations(scope, trigger, photo) {
  const logged = [];
  try {
    if (!photo?.id || !AUTOMATION_TRIGGERS.includes(trigger)) return logged;
    const rules = await q('SELECT * FROM field_photo_automation_rules WHERE workspace_id=? AND project_id=? AND trigger_event=? AND enabled=1 ORDER BY id', [...scoped(scope), trigger]);
    if (!rules.length) return logged;
    const tagRows = await q('SELECT t.name FROM field_photo_tags pt JOIN field_tags t ON t.id=pt.tag_id WHERE pt.photo_id=? AND t.workspace_id=? AND t.project_id=?', [photo.id, ...scoped(scope)]);
    let workType = null;
    if (photo.job_id) {
      const job = await one('SELECT work_type FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [photo.job_id, ...scoped(scope)]);
      workType = job?.work_type || null;
    }
    const event = { trigger, stage: photo.stage || null, tags: tagRows.map(t => t.name), work_type: workType };
    for (const rule of rules) {
      if (!ruleMatches(rule, event)) continue;
      let status = 'fired'; let detail = '';
      try { detail = await execAction(scope, rule, photo); }
      catch (e) { status = 'error'; detail = String(e?.message || e).slice(0, 480); }
      try {
        const r = await q('INSERT INTO field_photo_automation_runs (workspace_id, project_id, rule_id, trigger_event, photo_id, job_id, status, detail) VALUES (?,?,?,?,?,?,?,?)',
          [...scoped(scope), rule.id, trigger, photo.id, photo.job_id ?? null, status, detail.slice(0, 500)]);
        logged.push({ id: Number(r.insertId), rule_id: Number(rule.id), status, detail });
      } catch { /* logging itself must never throw into the caller */ }
    }
  } catch { /* automations are best-effort by design */ }
  return logged;
}
