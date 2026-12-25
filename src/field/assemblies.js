// An assembly is a short questionnaire. Dropping it adds one line per saved description.
// A line's quantity is the number typed as the answer to its question. A blank or non-number stays empty.
// No price is filled in.
import { q } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';

export function quantityFromAnswer(answer) {
  if (answer == null || String(answer).trim() === '') return null;
  const n = Number(String(answer).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

export async function listAssemblies(scope) {
  const rows = await q('SELECT id, name FROM field_assemblies WHERE workspace_id=? AND project_id=? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const questions = await q(`SELECT id, assembly_id, prompt, sort_order FROM field_assembly_questions WHERE workspace_id=? AND project_id=? AND assembly_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order, id`, [scope.workspaceId, scope.projectId, ...ids]);
  const lines = await q(`SELECT id, assembly_id, description, question_id, sort_order FROM field_assembly_lines WHERE workspace_id=? AND project_id=? AND assembly_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order, id`, [scope.workspaceId, scope.projectId, ...ids]);
  return rows.map((r) => ({
    id: Number(r.id), name: r.name,
    questions: questions.filter((q) => Number(q.assembly_id) === Number(r.id)).map((q) => ({ id: Number(q.id), prompt: q.prompt })),
    lines: lines.filter((l) => Number(l.assembly_id) === Number(r.id)).map((l) => ({ id: Number(l.id), description: l.description, question_id: l.question_id == null ? null : Number(l.question_id) })),
  }));
}

const yes = (v) => v === true || v === 1 || v === '1' || v === 'yes';

export async function readAssembly(scope, assemblyId) {
  const all = await listAssemblies(scope);
  return all.find((a) => a.id === idOf(assemblyId, 'Assembly')) || null;
}

async function writeAssemblyParts(db, scope, id, prompts, descriptions, which) {
  await db.run('DELETE FROM field_assembly_lines WHERE assembly_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  await db.run('DELETE FROM field_assembly_questions WHERE assembly_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  const qids = [];
  for (let i = 0; i < prompts.length; i++) {
    const ins = await db.run('INSERT INTO field_assembly_questions (workspace_id, project_id, assembly_id, prompt, sort_order) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, id, prompts[i].slice(0, 200), i]);
    qids.push(Number(ins.insertId));
  }
  for (let i = 0; i < descriptions.length; i++) {
    const idx = which[i];
    const questionId = idx == null || !Number.isInteger(idx) || !qids[idx] ? null : qids[idx];
    await db.run('INSERT INTO field_assembly_lines (workspace_id, project_id, assembly_id, description, question_id, sort_order) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, id, descriptions[i].slice(0, 300), questionId, i]);
  }
  return qids;
}

export async function saveAssembly(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Assembly name' });
  const prompts = [].concat(input.prompt ?? []).map((p) => String(p || '').trim()).filter(Boolean).slice(0, 12);
  const descriptions = [].concat(input.line ?? []).map((p) => String(p || '').trim()).filter(Boolean).slice(0, 40);
  if (!prompts.length) fail(400, 'Type at least one question.');
  if (!descriptions.length) fail(400, 'Type at least one line.');
  const which = [].concat(input.line_question ?? []).map((n) => (n === '' || n == null ? null : Number(n)));
  const editing = input.id != null && input.id !== '';
  if (!editing) {
    return tx(async (db) => {
      const r = await db.run('INSERT INTO field_assemblies (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, scope.userId ?? null]);
      const id = Number(r.insertId);
      await writeAssemblyParts(db, scope, id, prompts, descriptions, which);
      return { id, name, questions: prompts.length, lines: descriptions.length };
    });
  }
  const id = idOf(input.id, 'Assembly');
  return tx(async (db) => {
    const cur = await db.get('SELECT id, name FROM field_assemblies WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Assembly not found');
    await db.run('UPDATE field_assemblies SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, id, scope.workspaceId, scope.projectId]);
    await writeAssemblyParts(db, scope, id, prompts, descriptions, which);
    return { id, name, questions: prompts.length, lines: descriptions.length };
  });
}

export async function deleteAssembly(scope, input = {}) {
  if (!yes(input.confirm)) fail(400, 'Tick confirm to delete this assembly.');
  const id = idOf(input.id, 'Assembly');
  return tx(async (db) => {
    const cur = await db.get('SELECT id, name FROM field_assemblies WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Assembly not found');
    await db.run('DELETE FROM field_assembly_lines WHERE assembly_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_assembly_questions WHERE assembly_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_assemblies WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    return { id, deleted: true, name: cur.name };
  });
}

export async function assemblyLines(scope, assemblyId, answers = {}) {
  const id = idOf(assemblyId, 'Assembly');
  const row = await q('SELECT id FROM field_assemblies WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row.length) return null;
  const lines = await q('SELECT description, question_id FROM field_assembly_lines WHERE assembly_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [id, scope.workspaceId, scope.projectId]);
  return lines.map((l) => {
    const answer = l.question_id == null ? '' : (answers[l.question_id] ?? answers[String(l.question_id)] ?? '');
    return {
      kind: 'item',
      description: l.description,
      quantity: l.question_id == null ? null : quantityFromAnswer(answer),
      quantity_source: 'typed',
      unit_materials_cents: null,
      unit_labor_cents: null,
      unit_equipment_cents: null,
      unit_market_cents: null,
    };
  });
}
