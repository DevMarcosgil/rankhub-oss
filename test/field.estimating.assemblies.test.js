// Assemblies can be saved, edited and deleted. A drop still adds unpriced lines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-assemblies-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

test('an assembly can be edited and deleted, and another company is refused', async () => {
  const t = await H.tenant('assemblies-edit@example.com');
  const made = await t.must('catalog', { action: 'assembly-save', name: 'Tear off', prompt: 'How many squares?', line: 'Tear off shingles', line_question: '0' });
  assert.equal(made.questions, 1);
  assert.equal(made.lines, 1);
  const page = await t.html(`/field/catalog?project=${t.projectId}&assembly=${made.id}`);
  assert.match(page, /Edit assembly/);
  assert.match(page, /Confirm delete/);
  assert.match(page, /Delete assembly/);
  const edited = await t.must('catalog', { action: 'assembly-save', id: made.id, name: 'Tear off v2', prompt: ['How many squares?', 'Ridge feet?'], line: ['Tear off shingles', 'Ridge cap'], line_question: ['0', '1'] });
  assert.equal(edited.name, 'Tear off v2');
  assert.equal(edited.questions, 2);
  assert.equal(edited.lines, 2);
  const stored = await q('SELECT name FROM field_assemblies WHERE id=?', [made.id]);
  assert.equal(stored[0].name, 'Tear off v2');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_assembly_questions WHERE assembly_id=?', [made.id]))[0].n), 2);
  const noConfirm = await t.b.post(`/field/catalog?project=${t.projectId}`, { action: 'assembly-delete', id: made.id });
  assert.equal(noConfirm.statusCode, 400);
  const other = await H.tenant('assemblies-edit-other@example.com');
  const denied = await other.b.post(`/field/catalog?project=${other.projectId}`, { action: 'assembly-delete', id: made.id, confirm: '1' });
  assert.equal(denied.statusCode, 404);
  const gone = await t.must('catalog', { action: 'assembly-delete', id: made.id, confirm: '1' });
  assert.equal(gone.deleted, true);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_assemblies WHERE id=?', [made.id]))[0].n), 0);
  assert.ok(toRestCall('field_assembly_delete', { id: made.id }).local?.isError);
});
