// test/field.plan.ai.store.test.js - plan AI engine (src/field/plan-ai.js, job src/jobs/plan-analyze.js, migration 339).
// Every test uses a fake Claude client: no paid call is ever made. Covers the migration, strict validation of model output, the start
// rules (409 while running, 20 sheet cap, pages, cross-workspace 404, owner-only documents), a full run, resume after a crash,
// a bad sheet answer, failed raster sheets, the time budget, a missing key, and the raster job queuing the analysis.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-ai-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadImage } from '@napi-rs/canvas';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { ClaudeError } = await import('../src/integrations/claude.js');
const field = await import('../src/field/store.js');
const documents = await import('../src/field/documents.js');
const files = await import('../src/field/files.js');
const P = await import('../src/field/plan.js');
const AI = await import('../src/field/plan-ai.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');
const { runPlanAnalyze } = await import('../src/jobs/plan-analyze.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); AI.deps.client = null; });

async function tenant(email, { access = 'team' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'AI Job' });
  const up = await documents.uploadDocument(scope, { job_id: job.id, access, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(scope, { job_id: job.id, document_id: up.ids[0] });
  return { workspaceId, userId, projectId: p.insertId, scope, job, measure_id: o.measure_id };
}
// Draws both sheets of the fixture (the raster job; the default budget does both in one run).
const draw = (t) => runPlanRaster({ id: 1, type: 'field/plan-raster', payload: { measure_id: t.measure_id, workspace_id: t.workspaceId, project_id: t.projectId } });
const jobOf = (t, analysis_id) => ({ id: 1, type: AI.JOB_TYPE, payload: { analysis_id, workspace_id: t.workspaceId, project_id: t.projectId, key: `plan-analyze:${analysis_id}` } });
const J = v => (typeof v === 'string' ? JSON.parse(v) : v);
const analysisRow = id => one('SELECT * FROM field_plan_analyses WHERE id=?', [id]);

const sheetReply = (n, over = {}) => ({ sheet_number: `A-10${n}`, sheet_title: `Sheet ${n} title`, printed_scale: '1/4" = 1\'-0"', items: [
  { kind: 'roof', text: 'TPO membrane over polyiso', where: 'general notes' }, { kind: 'dimension', text: 'Parapet height 18"', where: 'detail 3' }], questions: [], ...over });
const mergeReply = (over = {}) => ({ overview: 'Two sheets print a TPO roof.', scope_items: [{ text: 'TPO membrane over polyiso', sheets: [1, 2] }], materials: [{ text: 'TPO membrane over polyiso', sheets: [1] }],
  printed_dimensions: [{ text: 'Parapet height 18"', sheet: 1 }], questions: ['Confirm the drain count'], ...over });
// A fake Claude client. `script(req, n)` returns the reply object (or a string); it may throw to simulate an outage.
function fake(script) {
  const calls = [];
  return { calls, model: 'claude-sonnet-5-5', async messages(req) {
    calls.push(req);
    const merge = req.system === AI.MERGE_SYSTEM;
    const sheetNo = merge ? null : Number(/sheet (\d+) of the PDF/.exec(req.messages[0].content[0].text)[1]);
    const out = await script(req, calls.length, { merge, sheetNo });
    return { content: [], text: typeof out === 'string' ? out : JSON.stringify(out), usage: { input: 1000, output: 200 }, model: 'claude-sonnet-5-5', stopReason: 'end_turn' };
  } };
}
const happy = () => fake((req, n, { merge, sheetNo }) => (merge ? mergeReply() : sheetReply(sheetNo)));

test('migration 341 creates field_plan_analyses with the specified columns', async () => {
  const rows = await q('SELECT column_name AS c, column_type AS ty, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', ['field_plan_analyses']);
  const cols = Object.fromEntries(rows.map(r => [r.c, r]));
  for (const c of ['id', 'workspace_id', 'project_id', 'measure_id', 'question', 'status', 'sheet_results', 'summary', 'model', 'input_tokens', 'output_tokens', 'cost_micro', 'error', 'created_by', 'created_at', 'updated_at']) assert.ok(cols[c], c);
  assert.match(cols.status.ty, /^enum\('queued','running','done','failed'\)$/i);
  assert.match(cols.question.ty, /varchar\(500\)/i); assert.equal(cols.question.n, 'YES');
  assert.match(cols.sheet_results.ty, /json|longtext/i); assert.match(cols.summary.ty, /json|longtext/i);
  const sql = fs.readFileSync(new URL('../migrations/341_field_plan_analyses.sql', import.meta.url), 'utf8');
  assert.match(sql, /^-- resumable/); assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /FOREIGN KEY|CHARACTER SET|COLLATE/i);
});

test('validateSheet keeps a dimension with no digit as a note and does not fail the sheet', () => {
  const v = AI.validateSheet(sheetReply(1, { items: [
    { kind: 'dimension', text: 'height [unreadable]', where: 'section' },
    { kind: 'dimension', text: '12 ft', where: 'section' },
  ] }));
  assert.equal(v.ok, true);
  assert.deepEqual(v.value.items.map(i => i.kind), ['note', 'dimension']);
  assert.equal(v.value.items[0].text, 'height [unreadable]');
});

test('validateSheet accepts the exact shape and rejects everything else', () => {
  assert.equal(AI.validateSheet(sheetReply(1)).ok, true);
  assert.equal(AI.validateSheet({ ...sheetReply(1), sheet_number: null, sheet_title: null, printed_scale: null, items: [] }).ok, true);
  const bad = [null, [], 'text', { ...sheetReply(1), extra: 1 }, { ...sheetReply(1), items: 'x' },
    sheetReply(1, { items: [{ kind: 'price', text: '$5', where: '' }] }),
    sheetReply(1, { items: [{ kind: 'note', text: '', where: '' }] }),
    sheetReply(1, { items: [{ kind: 'note', text: 'x', where: '', extra: 1 }] }),
    sheetReply(1, { questions: [5] }), sheetReply(1, { sheet_number: 12 })];
  for (const b of bad) assert.equal(AI.validateSheet(b).ok, false, JSON.stringify(b).slice(0, 80));
});

test('validateSummary needs known sheets and the exact shape', () => {
  assert.equal(AI.validateSummary(mergeReply(), [1, 2]).ok, true);
  assert.equal(AI.validateSummary(mergeReply(), [1]).ok, false, 'names sheet 2 which was not read');
  assert.equal(AI.validateSummary(mergeReply({ materials: [{ text: 'x', sheets: [] }] }), [1, 2]).ok, false);
  assert.equal(AI.validateSummary(mergeReply({ overview: '' }), [1, 2]).ok, false);
  assert.equal(AI.validateSummary({ ...mergeReply(), total_area: 4000 }, [1, 2]).ok, false);
  assert.equal(AI.validateSummary(mergeReply({ printed_dimensions: [{ text: 'a big roof', sheet: 1 }] }), [1, 2]).ok, false, 'a printed dimension carries a number');
});

test('the sheet prompt forbids estimating and the model name comes from the client', () => {
  assert.match(AI.SHEET_SYSTEM, /Never estimate/i); assert.match(AI.SHEET_SYSTEM, /printed/i);
  assert.match(AI.SHEET_SYSTEM, /price/i); assert.match(AI.MERGE_SYSTEM, /Never estimate/i);
});

test('a full run: both sheets read, merged, saved, tokens and cost counted, images are shrunk to 1568 px', async () => {
  const t = await tenant('ai1@example.com');
  await draw(t);
  const client = happy(); AI.deps.client = client;
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, question: 'What roof is specified?' });
  assert.equal(s.status, 'queued'); assert.equal(s.sheets, 2);
  const queued = await q("SELECT payload FROM jobs WHERE type='field/plan-analyze'");
  assert.equal(queued.length, 1, 'sheets already drawn: the analysis job is queued at once');
  const out = await runPlanAnalyze(jobOf(t, s.analysis_id));
  assert.equal(out.done, true); assert.equal(out.result.status, 'done');
  assert.equal(client.calls.length, 3, 'two sheets and one merge');
  const img = client.calls[0].messages[0].content.find(b => b.type === 'image');
  const dec = await loadImage(Buffer.from(img.source.data, 'base64'));
  assert.equal(Math.max(dec.width, dec.height), 1568);
  assert.match(client.calls[0].messages[0].content[0].text, /What roof is specified/);
  assert.equal(client.calls[2].messages[0].content.find(b => b.type === 'image'), undefined, 'the merge is text only');
  const row = await analysisRow(s.analysis_id);
  assert.equal(row.status, 'done'); assert.equal(row.input_tokens, 3000); assert.equal(row.output_tokens, 600);
  assert.equal(Number(row.cost_micro), AI.costMicro('claude-sonnet-5-5', 3000, 600)); assert.ok(Number(row.cost_micro) > 0);
  assert.equal(row.model, 'claude-sonnet-5-5');
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.deepEqual(r.progress, { done: 2, total: 2 });
  assert.deepEqual(r.sheets.map(x => x.status), ['read', 'read']);
  assert.equal(r.sheets[0].items[1].text, 'Parapet height 18"');
  assert.deepEqual(r.summary.analyzed_sheets, [1, 2]); assert.deepEqual(r.summary.skipped_sheets, []);
  assert.equal(r.summary.materials[0].sheets[0], 1);
  assert.equal(r.cost_usd, Number(row.cost_micro) / 1e6);
});

test('resume after a crash: sheets already saved are not paid for again', async () => {
  const t = await tenant('ai2@example.com');
  await draw(t);
  let crash = true;
  const client = fake((req, n, { merge, sheetNo }) => { if (sheetNo === 2 && crash) throw new Error('socket hang up'); return merge ? mergeReply() : sheetReply(sheetNo); });
  AI.deps.client = client;
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await assert.rejects(runPlanAnalyze(jobOf(t, s.analysis_id)), /socket hang up/);
  let row = await analysisRow(s.analysis_id);
  assert.equal(row.status, 'running');
  assert.deepEqual(Object.keys(J(row.sheet_results).sheets), ['1'], 'sheet 1 was saved before the crash');
  assert.equal(row.input_tokens, 1000);
  crash = false; client.calls.length = 0;
  const out = await runPlanAnalyze(jobOf(t, s.analysis_id));
  assert.equal(out.done, true);
  const asked = client.calls.filter(c => c.system !== AI.MERGE_SYSTEM).map(c => /sheet (\d+) of/.exec(c.messages[0].content[0].text)[1]);
  assert.deepEqual(asked, ['2'], 'only sheet 2 is read again');
  row = await analysisRow(s.analysis_id);
  assert.equal(row.status, 'done'); assert.equal(row.input_tokens, 3000);
});

test('a bad sheet answer marks that sheet failed, the analysis continues and the summary says so', async () => {
  const t = await tenant('ai3@example.com');
  await draw(t);
  AI.deps.client = fake((req, n, { merge, sheetNo }) => {
    if (merge) return mergeReply({ scope_items: [{ text: 'TPO membrane over polyiso', sheets: [2] }], materials: [], printed_dimensions: [] });
    return sheetNo === 1 ? { sheet_number: 'A1', note: 'I guess the roof is 4000 sq ft' } : sheetReply(2);
  });
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const out = await runPlanAnalyze(jobOf(t, s.analysis_id));
  assert.equal(out.result.status, 'done');
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.deepEqual(r.sheets.map(x => x.status), ['failed', 'read']);
  assert.match(r.sheets[0].error, /not accepted/);
  assert.deepEqual(r.summary.analyzed_sheets, [2]);
  assert.equal(r.summary.skipped_sheets.length, 1); assert.equal(r.summary.skipped_sheets[0].sheet, 1);
  assert.doesNotMatch(JSON.stringify(r.summary), /4000/, 'the invented number never reaches the summary');
});

test('every sheet failing fails the analysis without a merge call; garbage text is not parsed into a guess', async () => {
  const t = await tenant('ai4@example.com');
  await draw(t);
  const client = fake(() => 'The roof looks about 3,000 square feet.'); AI.deps.client = client;
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const out = await runPlanAnalyze(jobOf(t, s.analysis_id));
  assert.equal(out.result.status, 'failed');
  assert.equal(client.calls.length, 2, 'no merge call');
  const row = await analysisRow(s.analysis_id);
  assert.equal(row.status, 'failed'); assert.match(row.error, /No sheet could be read/); assert.equal(row.summary, null);
});

test('a bad merge answer fails the analysis but keeps the sheet results', async () => {
  const t = await tenant('ai5@example.com');
  await draw(t);
  AI.deps.client = fake((req, n, { merge, sheetNo }) => (merge ? mergeReply({ scope_items: [{ text: 'x', sheets: [9] }] }) : sheetReply(sheetNo)));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await runPlanAnalyze(jobOf(t, s.analysis_id));
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'failed'); assert.match(r.error, /summary was not accepted/);
  assert.deepEqual(r.sheets.map(x => x.status), ['read', 'read']); assert.equal(r.summary, null);
});

test('failed raster sheets are skipped and reported; a missing Claude key fails the run honestly', async () => {
  const t = await tenant('ai6@example.com');
  await q("UPDATE field_plan_pages SET status='failed', error='boom render' WHERE measure_id=? AND page_no=1", [t.measure_id]);
  await runPlanRaster({ id: 1, payload: { measure_id: t.measure_id, workspace_id: t.workspaceId, project_id: t.projectId } });
  AI.deps.client = fake((req, n, { merge, sheetNo }) => (merge ? mergeReply({ scope_items: [{ text: 'TPO', sheets: [2] }], materials: [], printed_dimensions: [] }) : sheetReply(sheetNo)));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await runPlanAnalyze(jobOf(t, s.analysis_id));
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'done'); assert.deepEqual(r.sheets.map(x => x.status), ['skipped', 'read']);
  assert.match(r.summary.skipped_sheets[0].reason, /boom render/);

  const t2 = await tenant('ai6b@example.com');
  await draw(t2);
  AI.deps.client = fake(() => { throw new ClaudeError('Claude is not configured (ANTHROPIC_API_KEY).', { code: 'needs_credentials' }); });
  const s2 = await AI.startAnalysis(t2.scope, { measure_id: t2.measure_id });
  const out = await runPlanAnalyze(jobOf(t2, s2.analysis_id));
  assert.equal(out.done, true); assert.equal(out.result.status, 'failed');
  assert.match((await analysisRow(s2.analysis_id)).error, /not configured/);
});

test('the 20 sheet cap: the first 20 by sheet number, the rest reported; pages picks sheets; more than 20 picked is 400', async () => {
  const t = await tenant('ai7@example.com');
  await draw(t);
  const base = await one('SELECT * FROM field_plan_pages WHERE measure_id=? AND page_no=1', [t.measure_id]);
  for (let n = 3; n <= 25; n++) {
    await q('INSERT INTO field_plan_pages (workspace_id, project_id, measure_id, document_id, page_no, crop_box, width_pt, height_pt, rotation, raster_key, raster_px_per_pt, thumb_key, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [base.workspace_id, base.project_id, base.measure_id, base.document_id, n, JSON.stringify(base.crop_box), base.width_pt, base.height_pt, 0, base.raster_key, base.raster_px_per_pt, base.thumb_key, 'ready']);
  }
  const client = fake((req, n, { merge, sheetNo }) => (merge ? mergeReply({ scope_items: [{ text: 'TPO', sheets: [1] }], materials: [], printed_dimensions: [] }) : sheetReply(sheetNo))); AI.deps.client = client;
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  assert.equal(s.sheets, 20); assert.equal(s.skipped_over_limit, 5);
  let out;
  do { out = await runPlanAnalyze(jobOf(t, s.analysis_id), { budgetMs: 0 }); } while (!out.done);
  assert.equal(client.calls.filter(c => c.system !== AI.MERGE_SYSTEM).length, 20);
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'done');
  assert.deepEqual(r.summary.skipped_sheets.map(x => x.sheet), [21, 22, 23, 24, 25]);
  assert.match(r.summary.skipped_sheets[0].reason, /20 sheet limit/);
  assert.deepEqual(r.over_limit_sheets, [21, 22, 23, 24, 25]);
  // pages: an exact pick, validated
  const p = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, pages: '[22, 2]' });
  assert.equal(p.sheets, 2); assert.equal(p.skipped_over_limit, 0);
  assert.deepEqual(J((await analysisRow(p.analysis_id)).sheet_results).requested, [2, 22]);
  await q("UPDATE field_plan_analyses SET status='failed' WHERE id=?", [p.analysis_id]);
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, pages: [1, 99] }), e => e.statusCode === 400 && /no sheet 99/.test(e.message));
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, pages: Array.from({ length: 21 }, (_, i) => i + 1) }), e => e.statusCode === 400 && /at most 20/.test(e.message));
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, pages: 'abc' }), e => e.statusCode === 400);
});

test('time budget: the run stops after the budget and the next run carries on', async () => {
  const t = await tenant('ai8@example.com');
  await draw(t);
  const client = happy(); AI.deps.client = client;
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const a = await runPlanAnalyze(jobOf(t, s.analysis_id), { budgetMs: 0 });
  assert.equal(a.done, false); assert.ok(a.next instanceof Date);
  assert.equal(client.calls.length, 1, 'one sheet per run when the budget is spent at once');
  // an injected clock that never advances never trips the budget: the rest finishes in one run
  const b = await runPlanAnalyze(jobOf(t, s.analysis_id), { budgetMs: 10, now: () => 5 });
  assert.equal(b.done, true); assert.equal(client.calls.length, 3);
  const again = await runPlanAnalyze(jobOf(t, s.analysis_id)); // finished: idempotent
  assert.equal(again.done, true); assert.equal(client.calls.length, 3);
});

test('409 while an analysis is running; a stale one is closed so a new one can start; no key = 503 and nothing is stored', async () => {
  const t = await tenant('ai9@example.com');
  await draw(t);
  AI.deps.client = happy();
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id }), e => e.statusCode === 409 && /already running/.test(e.message));
  await q('UPDATE field_plan_analyses SET updated_at = NOW(3) - INTERVAL 31 MINUTE WHERE id=?', [s.analysis_id]);
  const s2 = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  assert.notEqual(s2.analysis_id, s.analysis_id);
  assert.equal((await analysisRow(s.analysis_id)).status, 'failed');
  await q("UPDATE field_plan_analyses SET status='failed'");
  AI.deps.client = null; const key = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY;
  const before = Number((await one('SELECT COUNT(*) AS n FROM field_plan_analyses')).n);
  try {
    const { config } = await import('../src/config.js'); const saved = config.anthropicKey; config.anthropicKey = '';
    try { await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id }), e => e.statusCode === 503 && /ANTHROPIC_API_KEY/.test(e.message)); } finally { config.anthropicKey = saved; }
  } finally { if (key !== undefined) process.env.ANTHROPIC_API_KEY = key; }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_analyses')).n), before);
});

test('another workspace gets 404, an owner-only plan is hidden from a non-owner role, a roof measure is refused', async () => {
  const t = await tenant('ai10@example.com'), other = await tenant('ai10b@example.com');
  await draw(t); AI.deps.client = happy();
  await assert.rejects(AI.startAnalysis(other.scope, { measure_id: t.measure_id }), e => e.statusCode === 404);
  await assert.rejects(AI.readAnalysis(other.scope, { measure_id: t.measure_id }), e => e.statusCode === 404);
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await assert.rejects(AI.readAnalysis(other.scope, { measure_id: t.measure_id, analysis_id: s.analysis_id }), e => e.statusCode === 404);
  await assert.rejects(AI.readAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: s.analysis_id + 99 }), e => e.statusCode === 404);
  const o = await tenant('ai10c@example.com', { access: 'owner' });
  await assert.rejects(AI.startAnalysis({ ...o.scope, role: 'crew' }, { measure_id: o.measure_id }), e => e.statusCode === 404);
  const roof = await q("INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, created_by) VALUES (?,?,?,?,?,?,?,?,?)", [t.workspaceId, t.projectId, t.job.id, 'draw', 'draft', '[]', '[]', '{}', t.userId]);
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: roof.insertId }), e => e.statusCode === 400);
});

test('the raster job queues a waiting analysis when the sheets are done, and an analysis started early waits', async () => {
  const t = await tenant('ai11@example.com');
  AI.deps.client = happy();
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id }); // sheets still queued
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-analyze'")).length, 0, 'not queued while sheets are being drawn');
  const wait = await runPlanAnalyze(jobOf(t, s.analysis_id)); // run anyway (as if queued early): waits for the sheets
  assert.equal(wait.done, false); assert.ok(wait.next.getTime() - Date.now() > 20000);
  assert.equal((await analysisRow(s.analysis_id)).status, 'queued');
  await runPlanRaster({ id: 1, payload: { measure_id: t.measure_id, workspace_id: t.workspaceId, project_id: t.projectId } }, { budgetMs: 0 });
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-analyze'")).length, 0, 'one sheet still queued');
  await runPlanRaster({ id: 1, payload: { measure_id: t.measure_id, workspace_id: t.workspaceId, project_id: t.projectId } }, { budgetMs: 0 });
  const jobs = await q("SELECT payload FROM jobs WHERE type='field/plan-analyze'");
  assert.equal(jobs.length, 1);
  assert.equal((typeof jobs[0].payload === 'string' ? JSON.parse(jobs[0].payload) : jobs[0].payload).analysis_id, s.analysis_id);
  await runPlanRaster({ id: 1, payload: { measure_id: t.measure_id, workspace_id: t.workspaceId, project_id: t.projectId } });
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-analyze'")).length, 1, 'deduped: a repeat run queues no second job');
});

test('measured takeoff totals reach the merge prompt labelled as measured; deleting the measure deletes its analyses', async () => {
  const t = await tenant('ai12@example.com');
  await draw(t);
  await q('UPDATE field_measures SET totals=? WHERE id=?', [JSON.stringify({ plan: { by_subject: [{ subject: 'Roof', length_ft: 0, area_sqft: 1200.5, count: 0 }], length_ft: 0, area_sqft: 1200.5, count: 0, pages: 1 } }), t.measure_id]);
  const client = happy(); AI.deps.client = client;
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await runPlanAnalyze(jobOf(t, s.analysis_id));
  const mergeText = client.calls.at(-1).messages[0].content[0].text;
  assert.match(mergeText, /Measured by a person with scaled markups/); assert.match(mergeText, /Roof: 1200.5 sq ft/);
  assert.doesNotMatch(client.calls[0].messages[0].content.map(b => b.text || '').join(' '), /1200/, 'sheet reads never see measured totals');
  const m = await import('../src/field/measure.js');
  await m.deleteMeasure(t.scope, { id: t.measure_id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_analyses WHERE measure_id=?', [t.measure_id])).n), 0);
});
