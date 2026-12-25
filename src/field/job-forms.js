// Blank forms a person builds and fills on a job. Field kinds are text, date, yes/no, and note.
// Nothing is prefilled from a carrier. An answer left blank stays blank.
import { q } from '../db.js';
import { tx, txRetry, fail, str, idOf } from '../crm/store.js';
import { readFileSync } from 'node:fs';
import { requireJobAccess } from './job-access.js';

export const STARTERS = JSON.parse(readFileSync(new URL('../../data/job-form-starters.json', import.meta.url), 'utf8'));
export const FIELD_KINDS = ['text', 'date', 'yesno', 'note', 'whole', 'decimal'];

export function cleanAnswer(kind, raw) {
  const s = raw == null ? '' : String(raw).trim();
  if (!s) return '';
  if (kind === 'whole' || kind === 'decimal') {
    const valid = kind === 'whole' ? /^[-+]?\d+$/.test(s) : /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s);
    if (!valid || s.length > 50) fail(400, kind === 'whole' ? 'Enter a whole number.' : 'Enter a decimal number.');
    return s;
  }
  if (kind === 'yesno') return s === 'yes' || s === 'no' ? s : '';
  if (kind === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    const day = new Date(s + 'T00:00:00Z');
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === s ? s : '';
  }
  return s.slice(0, kind === 'note' ? 4000 : 500);
}

export async function listForms(scope) {
  const rows = await q('SELECT id, name FROM field_form_templates WHERE workspace_id=? AND project_id=? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const fields = await q(`SELECT id, template_id, label, kind, sort_order, question_hidden FROM field_form_fields WHERE workspace_id=? AND project_id=? AND template_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order, id`, [scope.workspaceId, scope.projectId, ...ids]);
  return rows.map((r) => ({
    id: Number(r.id), name: r.name,
    fields: fields.filter((f) => Number(f.template_id) === Number(r.id)).map((f) => ({ id: Number(f.id), label: f.label, kind: f.kind, question_hidden: !!Number(f.question_hidden) })),
  }));
}

async function insertTemplate(db, scope, name, fields) {
  const scoped = [scope.workspaceId, scope.projectId];
  const row = await db.run('INSERT INTO field_form_templates (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [...scoped, name, scope.userId ?? null]);
  const id = Number(row.insertId);
  for (const [index, field] of fields.entries()) {
    await db.run('INSERT INTO field_form_fields (workspace_id, project_id, template_id, label, kind, sort_order, question_hidden) VALUES (?,?,?,?,?,?,?)',
      [...scoped, id, field.label, field.kind, index, field.question_hidden ? 1 : 0]);
  }
  return { id, name, fields: fields.length };
}

export async function setQuestionVisibility(scope, input) {
  const fieldId = idOf(input.field_id, 'Question');
  if (!['visible', 'hidden'].includes(input.visibility)) fail(400, 'Choose how to show this question.');
  const result = await q('UPDATE field_form_fields SET question_hidden=? WHERE id=? AND workspace_id=? AND project_id=?', [input.visibility === 'hidden' ? 1 : 0, fieldId, scope.workspaceId, scope.projectId]);
  if (!result.affectedRows) fail(404, 'Question not found.');
  return { field_id: fieldId, visibility: input.visibility };
}

export async function saveForm(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Form name' });
  const kinds = [].concat(input.kind ?? []);
  const visibility = [].concat(input.question_visibility ?? []);
  const fields = [].concat(input.label ?? []).map((raw, index) => ({
    label: String(raw || '').trim().slice(0, 120),
    kind: FIELD_KINDS.includes(kinds[index]) ? kinds[index] : 'text',
    question_hidden: visibility[index] === 'hidden',
  })).filter(f => f.label).slice(0, 40);
  if (!fields.length) fail(400, 'Add at least one field.');
  return tx(db => insertTemplate(db, scope, name, fields));
}

export async function duplicateForm(scope, input = {}) {
  const sourceId = idOf(input.template_id, 'Form');
  const scoped = [scope.workspaceId, scope.projectId];
  return tx(async (db) => {
    // The existing name index is non-unique. Serialize copy names within this project.
    await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const source = await db.get('SELECT name FROM field_form_templates WHERE workspace_id=? AND project_id=? AND id=?', [...scoped, sourceId]);
    if (!source) fail(404, 'Form not found');
    const title = Array.from(source.name);
    let copyNumber = 1;
    let name;
    do {
      const suffix = copyNumber === 1 ? ' (copy)' : ` (copy ${copyNumber})`;
      name = title.slice(0, 120 - suffix.length).join('').trimEnd() + suffix;
      copyNumber += 1;
    } while (await db.get('SELECT id FROM field_form_templates WHERE workspace_id=? AND project_id=? AND name=? LIMIT 1', [...scoped, name]));
    const row = await db.run('INSERT INTO field_form_templates (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [...scoped, name, scope.userId ?? null]);
    const id = Number(row.insertId);
    const fields = await db.run(`INSERT INTO field_form_fields (workspace_id, project_id, template_id, label, kind, sort_order, question_hidden)
      SELECT workspace_id, project_id, ?, label, kind, sort_order, question_hidden FROM field_form_fields
      WHERE workspace_id=? AND project_id=? AND template_id=? ORDER BY sort_order, id`, [id, ...scoped, sourceId]);
    return { id, name, fields: fields.affectedRows };
  });
}

const orderedFields = `SELECT id, label, kind FROM field_form_fields
  WHERE template_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id`;

async function projectStarter(db, scope, starter) {
  const scoped = [scope.workspaceId, scope.projectId];
  const matches = await db.all('SELECT id FROM field_form_templates WHERE workspace_id=? AND project_id=? AND name=? ORDER BY id', [...scoped, starter.name]);
  for (const row of matches) {
    const fields = await db.all(orderedFields, [row.id, ...scoped]);
    if (fields.length === starter.fields.length && fields.every((f, i) => f.label === starter.fields[i].label && f.kind === starter.fields[i].kind)) {
      return { id: Number(row.id), fields };
    }
  }
  const template = await insertTemplate(db, scope, starter.name, starter.fields);
  return { id: template.id, fields: await db.all(orderedFields, [template.id, ...scoped]) };
}

// Referencing one question selects its list. All visible questions in that list are offered, plus
// hidden questions explicitly referenced by the author. One query covers all displayed templates.
export async function documentQuestions(scope, templates, db = null) {
  const refs = new Map(templates.map(t => [t.id, new Set([...String(t.body_markdown).matchAll(/\{\{\s*question\.(\d+)\s*\}\}/g)].map(m => Number(m[1])))]));
  const ids = [...new Set([...refs.values()].flatMap(set => [...set]))];
  if (!ids.length) return new Map();
  if (ids.length > 4000) fail(400, 'Too many document questions in the template list.');
  const read = db ? (sql, args) => db.all(sql, args) : q;
  const args = [scope.workspaceId, scope.projectId];
  const fields = await read(`SELECT f.id, f.template_id, f.label, f.kind, f.question_hidden
    FROM field_form_fields f WHERE f.workspace_id=? AND f.project_id=?
    AND f.template_id IN (SELECT r.template_id FROM field_form_fields r
      WHERE r.workspace_id=? AND r.project_id=? AND r.id IN (${ids.map(() => '?').join(',')}))
    ORDER BY f.template_id, f.sort_order, f.id`, [...args, ...args, ...ids]);
  const byId = new Map(fields.map(f => [Number(f.id), Number(f.template_id)]));
  return new Map([...refs].map(([id, values]) => {
    const lists = new Set([...values].map(n => byId.get(n)));
    return [id, fields.filter(f => lists.has(Number(f.template_id)) && (!Number(f.question_hidden) || values.has(Number(f.id))))];
  }));
}

export function questionAnswers(template, fields, input) {
  const data = {};
  for (const f of fields) {
    const raw = input[`answer_${template.id}_${f.id}`] ?? '';
    const answer = cleanAnswer(f.kind, raw);
    if (String(raw).trim() && !answer) fail(400, `Enter a valid answer for ${f.label}.`);
    data[`question.${f.id}`] = answer;
  }
  for (const ref of template.body_markdown.matchAll(/\{\{\s*(question\.\d+)\s*\}\}/g)) {
    if (!Object.hasOwn(data, ref[1])) fail(400, 'This template references a question unavailable in this project.');
  }
  return data;
}

export async function fillForm(scope, input = {}) {
  const jobId = idOf(input.job_id, 'Job');
  if (input.job != null && idOf(input.job, 'Job') !== jobId) fail(400, 'The selected job changed. Choose the job again before saving.');
  const starter = input.starter ? STARTERS.find(f => f.key === input.starter) : null;
  if (input.starter && !starter) fail(404, 'Starter form not found.');
  return txRetry(async db => {
    // The first read owns the project lock. Concurrent first uses share a definition.
    if (starter) await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    const job = await db.get('SELECT id, archived_at, deleted_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [jobId, scope.workspaceId, scope.projectId]);
    if (!job) fail(404, 'Job not found');
    await requireJobAccess(scope, jobId, 'Job not found', db);
    if (job.archived_at || job.deleted_at) fail(409, 'Restore the job before saving a form.');
    const scoped = [scope.workspaceId, scope.projectId];
    let template;
    if (starter) template = await projectStarter(db, scope, starter);
    else {
      const id = idOf(input.template_id, 'Form');
      template = { id, fields: await db.all(orderedFields, [id, ...scoped]) };
    }
    if (!template.fields.length) fail(404, 'Form not found');
    let bag = input.answers;
    if (typeof bag === 'string') { try { bag = JSON.parse(bag); } catch { fail(400, 'The answers could not be read.'); } }
    const answers = {};
    for (const [index, field] of template.fields.entries()) {
      const raw = starter ? input[`s_${index}`] : input[`f_${field.id}`] ?? bag?.[field.id];
      answers[field.id] = cleanAnswer(field.kind, raw);
      if (String(raw ?? '').trim() && !answers[field.id]) fail(400, `Enter a valid answer for ${field.label}.`);
    }
    const row = await db.run('INSERT INTO field_form_fills (workspace_id, project_id, job_id, template_id, answers, created_by) VALUES (?,?,?,?,?,?)',
      [...scoped, jobId, template.id, JSON.stringify(answers), scope.userId ?? null]);
    return { id: Number(row.insertId), job_id: Number(jobId), template_id: template.id, answers };
  });
}

export async function listFills(scope, jobId) {
  await requireJobAccess(scope, jobId);
  const rows = await q(`SELECT f.id, f.template_id, f.answers, f.created_at, t.name
    FROM field_form_fills f JOIN field_form_templates t ON t.id=f.template_id AND t.workspace_id=f.workspace_id AND t.project_id=f.project_id
    WHERE f.job_id=? AND f.workspace_id=? AND f.project_id=? ORDER BY f.id DESC`, [jobId, scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), template_id: Number(r.template_id), name: r.name, created_at: r.created_at, answers: typeof r.answers === 'string' ? JSON.parse(r.answers) : r.answers }));
}
