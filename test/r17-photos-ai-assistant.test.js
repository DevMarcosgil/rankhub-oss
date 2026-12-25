// test/r17-photos-ai-assistant.test.js — CompanyCam completion (2026-11-29): the Photo AI
// assistant close-out. Two register partials:
//  1. "Checklist templates built with the Assistant" — confirming an AI checklist can now also
//     save the kept items as a reusable checklist template (source 'ai').
//  2. "AI credits" + "AI Tracking" — runs.aiUsage rolls the workspace plan/cap (src/ai/llm.js)
//     and the field lane's own run tables into one month view: runs, tokens, cost, cap remaining.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const runs = await import('../src/field/photo-ai-runs.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function tenant(email = 'ai@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'brand.example']);
  return { scope: { workspaceId, projectId: p.insertId, userId }, pid: p.insertId };
}
const okTool = async () => ({ status: 200, body: {} });

test('confirming an AI checklist with save_template also creates an AI-sourced checklist template', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Tpl Tara', address: '3 List Ln' });
  const ins = await q('INSERT INTO field_ai_proposals (workspace_id, project_id, job_id, kind, items, photo_ids, created_by) VALUES (?,?,?,?,?,?,?)',
    [t.scope.workspaceId, t.pid, job.id, 'checklist', JSON.stringify(['Photo the ridge', 'Photo the valleys']), JSON.stringify([]), t.scope.userId]);
  const out = await runs.confirmProposal(t.scope, { id: Number(ins.insertId), checklist_name: 'Ridge standard', save_template: '1', auth: { user: { id: t.scope.userId }, workspace: { id: t.scope.workspaceId } } }, { runTool: okTool });
  assert.equal(out.failed.length, 0);
  assert.ok(out.template && out.template.id, 'a template was created');
  const tpl = await one('SELECT name, source FROM field_checklist_templates WHERE id=?', [out.template.id]);
  assert.equal(tpl.name, 'Ridge standard');
  assert.equal(tpl.source, 'ai');
  const items = await q('SELECT text FROM field_checklist_template_items WHERE template_id=? ORDER BY position', [out.template.id]);
  assert.deepEqual(items.map(i => i.text), ['Photo the ridge', 'Photo the valleys']);
});

test('confirming without save_template creates no template (unchanged behavior)', async () => {
  const t = await tenant('notpl@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Plain Paul', address: '4 List Ln' });
  const ins = await q('INSERT INTO field_ai_proposals (workspace_id, project_id, job_id, kind, items, photo_ids, created_by) VALUES (?,?,?,?,?,?,?)',
    [t.scope.workspaceId, t.pid, job.id, 'checklist', JSON.stringify(['One item']), JSON.stringify([]), t.scope.userId]);
  const out = await runs.confirmProposal(t.scope, { id: Number(ins.insertId), auth: { user: { id: t.scope.userId }, workspace: { id: t.scope.workspaceId } } }, { runTool: okTool });
  assert.equal(out.template, null);
  assert.equal((await q('SELECT id FROM field_checklist_templates WHERE workspace_id=?', [t.scope.workspaceId])).length, 0);
});

test('aiUsage rolls up the field run tables and the workspace cap for the month', async () => {
  const t = await tenant('usage@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Usage Uma', address: '5 Meter Rd' });
  await q("INSERT INTO crm_ai_settings (workspace_id, enabled, plan, monthly_cap_cents) VALUES (?,?,?,?)", [t.scope.workspaceId, 1, 'capped', 5000]);
  await q("INSERT INTO field_proposal_ai_runs (workspace_id, project_id, job_id, status, cost_usd, input_tokens, output_tokens, created_by) VALUES (?,?,?, 'done', 1.25, 1000, 500, ?)", [t.scope.workspaceId, t.pid, job.id, t.scope.userId]);
  await q('INSERT INTO field_ai_proposals (workspace_id, project_id, job_id, kind, items, photo_ids, ai_input_tokens, ai_output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.scope.workspaceId, t.pid, job.id, 'checklist', JSON.stringify(['x']), JSON.stringify([]), 200, 100, t.scope.userId]);
  await q('INSERT INTO field_ai_translations (workspace_id, project_id, source_kind, source_id, lang, source_text, body, ai_model, ai_input_tokens, ai_output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [t.scope.workspaceId, t.pid, 'text', null, 'es', 'hello', 'hola', 'test-model', 10, 5, t.scope.userId]);
  const u = await runs.aiUsage(t.scope);
  assert.equal(u.plan, 'capped');
  assert.equal(u.cap.cap_cents, 5000);
  assert.equal(u.cap.remaining_cents, 5000); // no crm_ai_usage rows yet, so nothing against the cap
  const byKind = Object.fromEntries(u.field.map(r => [r.kind, r]));
  assert.equal(byKind['proposal drafts'].runs, 1);
  assert.equal(byKind['proposal drafts'].cost_usd, 1.25);
  assert.equal(byKind['checklist / to-do suggestions'].input_tokens, 200);
  assert.equal(byKind['translations'].runs, 1);
  assert.equal(u.field_totals.runs, 3);
});
