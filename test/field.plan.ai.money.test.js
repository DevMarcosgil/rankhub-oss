// test/field.plan.ai.money.test.js - the money paths of the plan AI engine, through the REAL photo AI client (createClient with an injected fetch) and
// the real spend ledger (reserveSpend / settleSpend / markSpendUncertain), so a refusal, a 529, a spend cap and a max_tokens cut are exercised the way
// production sees them. Nothing here reaches the network: fetch is a fake. Also: job exhaustion, partial raster enqueue, honesty check, continue.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-ai-money-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { withContext } = await import('../src/context.js');
const { config } = await import('../src/config.js');
const field = await import('../src/field/store.js');
const documents = await import('../src/field/documents.js');
const P = await import('../src/field/plan.js');
const AI = await import('../src/field/plan-ai.js');
const { createClient } = await import('../src/field/photo-ai-client.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');
const { runPlanAnalyze } = await import('../src/jobs/plan-analyze.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
const savedKey = config.anthropicKey;
before(() => { assert.ok(ok, 'test database must be available'); config.anthropicKey = 'test-key-not-real'; });
after(async () => { config.anthropicKey = savedKey; await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); AI.deps.client = null; });

async function tenant(email, plan = 'internal') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await q('UPDATE workspaces SET plan=? WHERE id=?', [plan, workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Money Job' });
  const up = await documents.uploadDocument(scope, { job_id: job.id, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(scope, { job_id: job.id, document_id: up.ids[0] });
  return { workspaceId, userId, projectId: p.insertId, scope, job, measure_id: o.measure_id };
}
const rasterJob = t => ({ id: 1, payload: { measure_id: t.measure_id, workspace_id: t.workspaceId, project_id: t.projectId } });
const draw = (t, o) => runPlanRaster(rasterJob(t), o);
const jobOf = (t, analysis_id, failures = 0) => ({ id: 1, failures, type: AI.JOB_TYPE, payload: { analysis_id, workspace_id: t.workspaceId, project_id: t.projectId, key: `plan-analyze:${analysis_id}` } });
// The job engine wraps every run in this context (src/jobs.js tick): workspace + allowPaid, so the metered client reserves spend.
const run = (t, id, opts, failures) => withContext({ workspaceId: t.workspaceId, projectId: t.projectId, allowPaid: true }, () => runPlanAnalyze(jobOf(t, id, failures), opts));
const J = v => (typeof v === 'string' ? JSON.parse(v) : v);
const row = id => one('SELECT * FROM field_plan_analyses WHERE id=?', [id]);
const reservations = () => q('SELECT state, estimated_usd, actual_usd FROM spend_reservations ORDER BY created_at');

const sheetJson = n => ({ sheet_number: `A-${n}`, sheet_title: 't', printed_scale: null, items: [{ kind: 'roof', text: 'TPO membrane over polyiso', where: 'notes' }, { kind: 'dimension', text: 'Parapet height 18"', where: 'detail 3' }], questions: [] });
const mergeJson = (over = {}) => ({ overview: 'A TPO roof is printed.', scope_items: [{ text: 'TPO membrane over polyiso', sheets: [1, 2] }], materials: [], printed_dimensions: [{ text: 'Parapet height 18"', sheet: 1 }], questions: [], ...over });
const okReply = (obj, extra = {}) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 1000, output_tokens: 200 }, model: 'claude-sonnet-5-5', stop_reason: 'end_turn', ...extra }) });
// A fake fetch: script(body, n) returns a Response-like object (or throws). Records every request body.
function fakeFetch(script) {
  const calls = [];
  const f = async (url, init) => { const body = JSON.parse(init.body); calls.push(body); return script(body, calls.length); };
  f.calls = calls;
  return f;
}
// Prompt caching (#567) sends a long system prompt as text blocks ({ type, text, cache_control }), not a string.
// RegExp.test on that array is always false, so a merge call would be read as a sheet call.
const systemText = (system) => (typeof system === 'string' ? system
  : Array.isArray(system) ? system.map((b) => (typeof b === 'string' ? b : (b && b.text) || '')).join('\n')
  : '');
const isMerge = body => /combine notes/i.test(systemText(body.system));
const sheetNoOf = body => Number(/sheet (\d+) of the PDF/.exec(body.messages[0].content[0].text)[1]);
const use = f => { AI.deps.client = createClient({ fetch: f }); return f; };

test('refusal: billed once, the sheet is failed with the tokens counted, and it is never sent again', async () => {
  const t = await tenant('m1@example.com');
  await draw(t);
  const f = use(fakeFetch(() => ({ ok: true, status: 200, json: async () => ({ content: [], usage: { input_tokens: 900, output_tokens: 5 }, model: 'claude-sonnet-5-5', stop_reason: 'refusal' }) })));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const out = await run(t, s.analysis_id);
  assert.equal(out.done, true);
  assert.equal(f.calls.length, 2, 'each sheet is sent exactly once');
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'failed'); assert.match(r.error, /No sheet could be read/);
  assert.equal(r.input_tokens, 1800); assert.equal(r.output_tokens, 10); assert.ok(Number(r.cost_micro) > 0, 'the refusal cost is counted');
  const sheets = J(r.sheet_results).sheets;
  assert.match(sheets['1'].error, /declined/);
  assert.deepEqual((await reservations()).map(x => x.state), ['settled', 'settled']);
  assert.equal((await run(t, s.analysis_id)).done, true); assert.equal(f.calls.length, 2, 'a repeat run sends nothing');
});

test('a 529 is not retried: the ledger holds it as uncertain, the sheet is failed in plain words, two in a row stop the run', async () => {
  const t = await tenant('m2@example.com');
  await draw(t);
  const f = use(fakeFetch(() => ({ ok: false, status: 529, json: async () => ({ error: { message: 'Overloaded' } }) })));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const out = await run(t, s.analysis_id);
  assert.equal(out.done, true);
  assert.equal(f.calls.length, 2);
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /not answering/); assert.match(r.error, /may have been charged/); assert.doesNotMatch(r.error, /reconcile-spend/);
  assert.deepEqual((await reservations()).map(x => x.state), ['uncertain', 'uncertain']);
  assert.match(J(r.sheet_results).sheets['1'].error, /new analysis charges again for every sheet/);
  // the ledger refuses the identical request: a crash before the sheet was saved cannot pay for it again
  const sheets = J(r.sheet_results); delete sheets.sheets['1'];
  await q("UPDATE field_plan_analyses SET status='running', sheet_results=? WHERE id=?", [JSON.stringify(sheets), s.analysis_id]);
  await run(t, s.analysis_id);
  assert.equal(f.calls.length, 2, 'the held request was not sent again');
  assert.match(J((await row(s.analysis_id)).sheet_results).sheets['1'].error, /already on record/);
  // a different question is a different request: it goes out (and may be charged again, as the message says)
  await q("UPDATE field_plan_analyses SET status='failed'");
  const f2 = use(fakeFetch(() => okReply(sheetJson(1))));
  const again = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, question: 'Anything else?' });
  await run(t, again.analysis_id);
  assert.ok(f2.calls.length >= 1, 'a different request is not blocked');
});

test('a timeout (network failure) is handled the same way: failed sheet, nothing resent', async () => {
  const t = await tenant('m2b@example.com');
  await draw(t);
  const f = use(fakeFetch(() => { throw Object.assign(new Error('socket hang up'), { name: 'TypeError' }); }));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  assert.equal((await run(t, s.analysis_id)).done, true);
  assert.equal(f.calls.length, 2);
  assert.deepEqual((await reservations()).map(x => x.state), ['uncertain', 'uncertain']);
  assert.match((await row(s.analysis_id)).error, /not answering/);
});

test('spend cap reached: the run ends as failed with a plain message, nothing is sent', async () => {
  const t = await tenant('m3@example.com', 'free');
  await draw(t);
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached, ts) VALUES (?,?,?,0,NOW())', [t.workspaceId, 'test', 0.99]);
  const f = use(fakeFetch(() => okReply(sheetJson(1))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const out = await run(t, s.analysis_id);
  assert.equal(out.done, true); assert.equal(f.calls.length, 0);
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'failed'); assert.match(r.error, /spend limit was reached/); assert.doesNotMatch(r.error, /\$/);
});

test('max_tokens: the limits are raised, the reservation follows them, a cut-off answer is reported as cut off', async () => {
  const t = await tenant('m4@example.com');
  await draw(t);
  const f = use(fakeFetch((body) => (isMerge(body) ? okReply(mergeJson({ scope_items: [{ text: 'TPO membrane over polyiso', sheets: [2] }], printed_dimensions: [{ text: 'Parapet height 18"', sheet: 2 }] })) : okReply(sheetJson(sheetNoOf(body)), sheetNoOf(body) === 1 ? { stop_reason: 'max_tokens' } : {}))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await run(t, s.analysis_id);
  const sent = f.calls.filter(b => !isMerge(b));
  assert.equal(sent[0].max_tokens, AI.SHEET_TOKENS); assert.equal(AI.SHEET_TOKENS, 8000);
  assert.equal(f.calls.find(isMerge).max_tokens, AI.MERGE_TOKENS); assert.equal(AI.MERGE_TOKENS, 12000);
  const rs = await reservations();
  const price = { in: 2, out: 10 };
  assert.ok(Number(rs[0].estimated_usd) >= (AI.SHEET_TOKENS * price.out) / 1e6, 'the reservation holds back the full output limit');
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'done');
  assert.deepEqual(r.sheets.map(x => x.status), ['failed', 'read']);
  assert.match(r.sheets[0].error, /cut off at the length limit/);
  assert.deepEqual(r.summary.analyzed_sheets, [2]);
});

test('a cut-off summary fails the analysis as truncated, keeps the sheets, and Continue makes the summary without reading the sheets again', async () => {
  const t = await tenant('m5@example.com');
  await draw(t);
  let mergeTries = 0;
  const f = use(fakeFetch((body) => {
    if (!isMerge(body)) return okReply(sheetJson(sheetNoOf(body)));
    return ++mergeTries === 1 ? okReply(mergeJson(), { stop_reason: 'max_tokens' }) : okReply(mergeJson({ overview: 'Second try.' }));
  }));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await run(t, s.analysis_id);
  let r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'failed'); assert.match(r.error, /summary was cut off/); assert.equal(r.can_continue, true);
  assert.deepEqual(r.sheets.map(x => x.status), ['read', 'read']);
  const paid = f.calls.length;
  // the same role gate and 409 rule as a new analysis
  const c = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: s.analysis_id });
  assert.equal(c.analysis_id, s.analysis_id); assert.equal(c.continued, true);
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id }), e => e.statusCode === 409);
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: s.analysis_id }), e => e.statusCode === 409);
  await run(t, s.analysis_id);
  assert.equal(f.calls.length, paid + 1, 'only the merge call is paid again');
  r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'done'); assert.equal(r.summary.overview, 'Second try.');
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: s.analysis_id }), e => e.statusCode === 409 && /failed before it had a summary/.test(e.message));
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: 99999 }), e => e.statusCode === 404);
  // nothing read = nothing to continue
  const none = await q("INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, status, sheet_results, error) VALUES (?,?,?,'failed',?,'x')", [t.workspaceId, t.projectId, t.measure_id, JSON.stringify({ requested: [1, 2], over_cap: [], sheets: {} })]);
  await assert.rejects(AI.startAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: none.insertId }), e => e.statusCode === 400 && /nothing to continue/.test(e.message));
});

test('job exhaustion: on the last attempt the analysis ends failed; earlier attempts rethrow for the engine to retry', async () => {
  const t = await tenant('m6@example.com');
  await draw(t);
  AI.deps.client = { async messages() { throw new Error('connection to the database was lost'); } };
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await assert.rejects(run(t, s.analysis_id, undefined, 3), /database was lost/);
  assert.equal((await row(s.analysis_id)).status, 'running', 'attempt 4 of 5 stays retryable');
  const out = await run(t, s.analysis_id, undefined, 4); // the engine fails a job for good at its fifth failure
  assert.equal(out.done, true);
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'failed'); assert.match(r.error, /repeated errors/); assert.match(r.error, /database was lost/);
});

test('a dead analysis reads as failed after 30 minutes with no progress, and the page stops refreshing', async () => {
  const t = await tenant('m7@example.com');
  AI.deps.client = { async messages() { throw new Error('unused'); } };
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id }); // sheets still queued: nothing is queued, as if the raster job died
  await q('UPDATE field_plan_analyses SET updated_at = NOW(3) - INTERVAL 31 MINUTE WHERE id=?', [s.analysis_id]);
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'failed'); assert.match(r.error, /no progress for 30 minutes/);
  assert.equal((await row(s.analysis_id)).status, 'failed');
  // a run that finds its sheets still queued after 30 quiet minutes ends the analysis as well
  const s2 = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await q('UPDATE field_plan_analyses SET updated_at = NOW(3) - INTERVAL 31 MINUTE WHERE id=?', [s2.analysis_id]);
  const out = await run(t, s2.analysis_id);
  assert.equal(out.done, true); assert.equal((await row(s2.analysis_id)).status, 'failed');
});

test('partial raster enqueue: an analysis of sheet 1 starts once sheet 1 is drawn, exactly once, while sheet 2 is still queued', async () => {
  const t = await tenant('m8@example.com');
  AI.deps.client = { async messages() { throw new Error('unused'); } };
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, pages: [1] });
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-analyze'")).length, 0);
  const a = await draw(t, { budgetMs: 0 }); // draws sheet 1 only and requeues itself
  assert.equal(a.done, false);
  assert.deepEqual((await q('SELECT status FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [t.measure_id])).map(x => x.status), ['ready', 'queued']);
  const jobs = await q("SELECT payload FROM jobs WHERE type='field/plan-analyze'");
  assert.equal(jobs.length, 1, 'queued on the requeue path, before the whole PDF is drawn');
  assert.equal(J(jobs[0].payload).analysis_id, s.analysis_id);
  await draw(t, { budgetMs: 0 });
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-analyze'")).length, 1, 'still exactly one');
});

test('honesty check: a dimension, scope or material the sheet does not print is dropped and counted; the figure never reaches the summary', async () => {
  const t = await tenant('m9@example.com');
  await draw(t);
  await q('UPDATE field_measures SET totals=? WHERE id=?', [JSON.stringify({ plan: { by_subject: [{ subject: 'Roof', length_ft: 0, area_sqft: 12000, count: 0 }], length_ft: 0, area_sqft: 12000, count: 0, pages: 1 } }), t.measure_id]);
  use(fakeFetch((body) => (isMerge(body) ? okReply(mergeJson({
    scope_items: [{ text: 'TPO membrane over polyiso', sheets: [1, 2] }, { text: 'Replace all flashing', sheets: [1] }],
    materials: [{ text: '  tpo MEMBRANE   over polyiso ', sheets: [2] }],
    printed_dimensions: [{ text: 'Parapet height 18"', sheet: 1 }, { text: 'approx 12,000 sq ft', sheet: 1 }],
    questions: ['Is the roof about 12,000 sq ft?'] })) : okReply(sheetJson(sheetNoOf(body))))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await run(t, s.analysis_id);
  const sm = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis.summary;
  assert.deepEqual(sm.scope_items.map(x => x.text), ['TPO membrane over polyiso']);
  assert.deepEqual(sm.materials.map(x => x.sheets), [[2]], 'case and spacing are ignored');
  assert.deepEqual(sm.printed_dimensions, [{ text: 'Parapet height 18"', sheet: 1 }]);
  assert.deepEqual(sm.dropped, { scope_items: 1, materials: 0, printed_dimensions: 1 });
  assert.doesNotMatch(JSON.stringify([sm.scope_items, sm.materials, sm.printed_dimensions]), /12,000/);
});

test('verifySummary: a sheet named without the text loses that sheet; no sheet left drops the entry', () => {
  const state = { sheets: { 1: { ok: true, result: { items: [{ kind: 'note', text: 'Use 60 mil TPO', where: '' }] } }, 2: { ok: true, result: { items: [] } } } };
  const v = AI.verifySummary({ overview: 'x', scope_items: [{ text: '60 mil tpo', sheets: [1, 2] }, { text: '80 mil', sheets: [1] }], materials: [], printed_dimensions: [], questions: [] }, state);
  assert.deepEqual(v.scope_items, [{ text: '60 mil tpo', sheets: [1] }]);
  assert.equal(v.dropped.scope_items, 1);
});

// ---------------- fix round 2 ----------------
test('N1: the Claude client waits long enough for the 12000 token merge (about 280 s), well past the old 90 s', () => {
  assert.equal(AI.CALL_TIMEOUT_MS, 280000);
  const c = AI.clientOf();
  assert.ok(c.timeoutMs >= 270000 && c.timeoutMs <= 290000, String(c.timeoutMs));
});

test('N1: a run stops starting new sheets once the tick deadline is reached, but always reads at least one', async () => {
  const t = await tenant('n1b@example.com');
  await draw(t);
  const f = use(fakeFetch((body) => okReply(isMerge(body) ? mergeJson() : sheetJson(sheetNoOf(body)))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const out = await run(t, s.analysis_id, { deadline: Date.now() - 1000 });
  assert.equal(out.done, false, 'the deadline of the tick has passed: carry on in the next run');
  assert.equal(f.calls.length, 1, 'one sheet');
  const out2 = await run(t, s.analysis_id, { deadline: Date.now() + 60000 });
  assert.equal(out2.done, true);
});

test('N2: a marker is saved before each call; a sheet with a marker and no result is failed and never resent', async () => {
  const t = await tenant('n2@example.com');
  await draw(t);
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const seen = [];
  const noOf = req => Number(/sheet (\d+) of the PDF/.exec(req.messages[0].content[0].text)[1]);
  // the marker must already be in the database when the call is made
  AI.deps.client = { async messages(req) {
    const merge = req.system === AI.MERGE_SYSTEM;
    const st = J((await row(s.analysis_id)).sheet_results);
    seen.push(merge ? { merge: st.merge_attempted === true } : { sheet: noOf(req), marker: Object.values(st.sheets).some(x => x.attempted === true) });
    return { content: [], text: JSON.stringify(merge ? mergeJson() : sheetJson(noOf(req))), usage: { input: 10, output: 5 }, model: 'claude-sonnet-5-5', stopReason: 'end_turn' };
  } };
  await run(t, s.analysis_id);
  assert.deepEqual(seen, [{ sheet: 1, marker: true }, { sheet: 2, marker: true }, { merge: true }]);
  // a crash after the provider settled but before the save: marker, no result
  const t2 = await tenant('n2b@example.com');
  await draw(t2);
  const s2 = await AI.startAnalysis(t2.scope, { measure_id: t2.measure_id });
  await q('UPDATE field_plan_analyses SET status=?, sheet_results=? WHERE id=?', ['running', JSON.stringify({ requested: [1, 2], over_cap: [], sheets: { 1: { attempted: true } } }), s2.analysis_id]);
  const f = use(fakeFetch((body) => okReply(isMerge(body) ? mergeJson({ scope_items: [{ text: 'TPO membrane over polyiso', sheets: [2] }], printed_dimensions: [{ text: 'Parapet height 18"', sheet: 2 }] }) : sheetJson(sheetNoOf(body)))));
  await run(t2, s2.analysis_id);
  assert.deepEqual(f.calls.filter(b => !isMerge(b)).map(sheetNoOf), [2], 'sheet 1 is not sent again');
  const r = (await AI.readAnalysis(t2.scope, { measure_id: t2.measure_id })).analysis;
  assert.equal(r.sheets[0].status, 'failed'); assert.match(r.sheets[0].error, /may have been charged/); assert.match(r.sheets[0].error, /not sent again/);
  assert.equal(r.status, 'done');
});

test('N2: a merge with a marker and no summary ends the run failed; Continue (a person) sends it once', async () => {
  const t = await tenant('n2c@example.com');
  await draw(t);
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const sheets = { 1: { ok: true, result: sheetJson(1) }, 2: { ok: true, result: sheetJson(2) } };
  await q('UPDATE field_plan_analyses SET status=?, sheet_results=? WHERE id=?', ['running', JSON.stringify({ requested: [1, 2], over_cap: [], sheets, merge_attempted: true }), s.analysis_id]);
  const f = use(fakeFetch(() => okReply(mergeJson())));
  const out = await run(t, s.analysis_id);
  assert.equal(out.done, true); assert.equal(f.calls.length, 0, 'the merge was not sent again unasked');
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'failed'); assert.match(r.error, /may have been charged/);
  const c = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, analysis_id: s.analysis_id });
  assert.equal(c.continued, true);
  await run(t, s.analysis_id);
  assert.equal(f.calls.length, 1); assert.equal((await row(s.analysis_id)).status, 'done');
});

test('N3: matching respects token boundaries, folds quotes and dashes, and rejects a negated figure', () => {
  const mk = text => ({ sheets: { 1: { ok: true, result: { items: [{ kind: 'note', text, where: '' }] } } } });
  const keeps = (itemText, entry) => AI.verifySummary({ overview: 'x', scope_items: [], materials: [], printed_dimensions: [{ text: entry, sheet: 1 }], questions: [] }, mk(itemText)).printed_dimensions.length === 1;
  assert.equal(keeps('Roof area 112,000 sq ft', '12,000 sq ft'), false, '12,000 is not inside 112,000');
  assert.equal(keeps('Roof area 112,000 sq ft', '112,000 sq ft'), true);
  assert.equal(keeps('Parapet 40 ft high', '40 ft'), true);
  assert.equal(keeps('Parapet 140 ft', '40 ft'), false);
  assert.equal(keeps('Setback is not 40 ft', '40 ft'), false, 'a figure that the sheet negates is not kept');
  assert.equal(keeps('Setback is not 40 ft', 'not 40 ft'), true, 'copying the negation whole is fine');
  assert.equal(keeps('No 40 ft setback required', '40 ft'), false);
  assert.equal(keeps('Parapet height 18”', 'Parapet height 18"'), true, 'curly quote');
  assert.equal(keeps('Min. 60–mil TPO', '60-mil TPO'), true, 'en dash');
  assert.equal(keeps('Wall ‘A’ height 8′', "Wall 'A' height 8'"), true, 'curly single quotes and prime');
  assert.equal(keeps('Note: 40 ft here, not 40 ft there', '40 ft'), true, 'one clean occurrence is enough');
});

test('N5b: a failed summary says the summary was not made, not that a sheet was not read', async () => {
  const t = await tenant('n5c@example.com');
  await draw(t);
  use(fakeFetch((body) => isMerge(body) ? ({ ok: false, status: 529, json: async () => ({ error: { message: 'Overloaded' } }) }) : okReply(sheetJson(sheetNoOf(body)))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await run(t, s.analysis_id);
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /The summary was not made and may have been charged/); assert.match(r.error, /Whoever runs the server can release the hold/);
  assert.match(r.error, /Make the summary again/);
  assert.doesNotMatch(r.error, /sheet was not read|owner can release|node scripts|reconcile-spend/);
});

test('N4b: a bare number equal to a read sheet number is checked unless it follows the word sheet or sheets', () => {
  const sheets = {}; for (let n = 1; n <= 20; n++) sheets[n] = { ok: true, result: { items: [{ kind: 'note', text: 'General note', where: '' }] } };
  const out = overview => AI.verifySummary({ overview, scope_items: [], materials: [], printed_dimensions: [], questions: [] }, { sheets }).unverified_numbers.map(x => x.value);
  assert.deepEqual(out('The roof is about 15 squares.'), ['15'], '15 is a read sheet number but not a sheet reference');
  assert.deepEqual(out('See sheet 15 for the details.'), [], 'after the word sheet');
  assert.deepEqual(out('Sheets 3, 4 and 15 show the flashing.'), [], 'a list of sheets after the word sheets');
  assert.deepEqual(out('Sheet 3 shows about 15 squares.'), ['15'], 'a figure later in the sentence is still checked');
});

test('N4: a number in the overview or the questions that no saved item holds is flagged', async () => {
  const t = await tenant('n4@example.com');
  await draw(t);
  use(fakeFetch((body) => okReply(isMerge(body) ? mergeJson({ overview: 'Roughly 12,000 sq ft of TPO membrane over polyiso, 18 inch parapet.', questions: ['Is it 40 ft?', 'Parapet height 18" ok?'] }) : sheetJson(sheetNoOf(body)))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, question: 'Is it 40 ft?' });
  await run(t, s.analysis_id);
  const sm = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis.summary;
  assert.deepEqual(sm.unverified_numbers.map(x => `${x.in}:${x.value}`), ['overview:12,000']);
});

test('N5: the held-sheet message says what happened and what to do, without a server command or dollars', async () => {
  const t = await tenant('n5@example.com');
  await draw(t);
  use(fakeFetch(() => ({ ok: false, status: 529, json: async () => ({ error: { message: 'Overloaded' } }) })));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await run(t, s.analysis_id);
  const r = await row(s.analysis_id);
  const text = J(r.sheet_results).sheets['1'].error;
  assert.match(text, /was not read/); assert.match(text, /may have been charged/); assert.match(text, /not sent again/);
  assert.match(text, /Whoever runs the server can release the hold/); assert.doesNotMatch(text, /owner can release/); assert.match(text, /new analysis charges again for every sheet/);
  assert.doesNotMatch(r.error + text, /node scripts|reconcile-spend/);
  const t2 = await tenant('n5b@example.com', 'free');
  await draw(t2);
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached, ts) VALUES (?,?,?,0,NOW())', [t2.workspaceId, 'test', 0.99]);
  use(fakeFetch(() => okReply(sheetJson(1))));
  const s2 = await AI.startAnalysis(t2.scope, { measure_id: t2.measure_id });
  await run(t2, s2.analysis_id);
  const e2 = (await row(s2.analysis_id)).error;
  assert.match(e2, /limit was reached/); assert.doesNotMatch(e2, /\$/);
});

test('N10: the job receives the shutdown signal and starts no new sheet once it is aborted', async () => {
  const t = await tenant('n10@example.com');
  await draw(t);
  const f = use(fakeFetch((body) => okReply(isMerge(body) ? mergeJson() : sheetJson(sheetNoOf(body)))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  const stop = new AbortController(); stop.abort();
  const out = await run(t, s.analysis_id, { shutdown: stop.signal });
  assert.equal(out.done, false); assert.equal(f.calls.length, 1, 'one sheet at most, then it yields so a deploy does not hit a call in flight');
});

test('N8: raster progress keeps an analysis that waits for later sheets alive', async () => {
  const t = await tenant('n8@example.com');
  AI.deps.client = { async messages() { throw new Error('unused'); } };
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id, pages: [2] }); // sheet 2 is drawn after sheet 1
  await q('UPDATE field_plan_analyses SET updated_at = NOW(3) - INTERVAL 29 MINUTE WHERE id=?', [s.analysis_id]);
  await draw(t, { budgetMs: 0 }); // draws sheet 1 only
  const age = await one('SELECT TIMESTAMPDIFF(SECOND, updated_at, NOW(3)) AS s FROM field_plan_analyses WHERE id=?', [s.analysis_id]);
  assert.ok(Number(age.s) < 60, `raster progress bumps updated_at (age ${age.s} s)`);
  const r = (await AI.readAnalysis(t.scope, { measure_id: t.measure_id })).analysis;
  assert.equal(r.status, 'queued');
});

test('findings 7: the raster job honours the tick deadline (one page when it has passed) and the shutdown signal', async () => {
  const t = await tenant('n7d@example.com');
  AI.deps.client = { async messages() { throw new Error('unused'); } };
  const a = await draw(t, { deadline: Date.now() - 1000 });
  assert.equal(a.done, false);
  assert.deepEqual((await q('SELECT status FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [t.measure_id])).map(x => x.status), ['ready', 'queued']);
  const stop = new AbortController(); stop.abort();
  const b = await draw(t, { shutdown: stop.signal });
  assert.equal(b.done, true, 'one page was left and it was drawn (at least one per run)');
  const c = await draw(t, { deadline: Date.now() + 60000 });
  assert.equal(c.done, true);
});

test('two writers: a run whose save is beaten stops, changes nothing and pays for no further sheet', async () => {
  const t = await tenant('m-race1@example.com');
  await draw(t);
  let id;
  const f = use(fakeFetch(async () => {
    // another run takes over while this call is in flight
    const cur = J((await row(id)).sheet_results);
    cur.rev += 1; cur.sheets['1'] = { ok: false, error: 'saved by the other run' };
    await q('UPDATE field_plan_analyses SET sheet_results=? WHERE id=?', [JSON.stringify(cur), id]);
    return okReply(sheetJson(1));
  }));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id }); id = s.analysis_id;
  const out = await run(t, id);
  assert.equal(out.done, false, 'requeued, not failed');
  assert.equal(f.calls.length, 1, 'no further sheet was sent');
  assert.equal(J((await row(id)).sheet_results).sheets['1'].error, 'saved by the other run');
});

test('two runs at once: each sheet is sent once and the job does not fail', async () => {
  const t = await tenant('m-race2@example.com');
  await draw(t);
  const f = use(fakeFetch(body => okReply(isMerge(body) ? mergeJson() : sheetJson(sheetNoOf(body)))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await Promise.all([run(t, s.analysis_id), run(t, s.analysis_id)]);
  for (let i = 0; i < 5 && (await row(s.analysis_id)).status === 'running'; i++) await run(t, s.analysis_id);
  const sent = f.calls.filter(b => !isMerge(b)).map(sheetNoOf).sort();
  assert.equal(new Set(sent).size, sent.length, `a sheet was sent twice: ${sent}`);
  assert.equal(f.calls.filter(isMerge).length <= 1, true, 'the summary was sent at most once');
});

test('every request asks for structured output with its schema, and inch marks in drawing text come through intact', async () => {
  const t = await tenant('m-schema@example.com');
  await draw(t);
  const scale = 'Level 02 HVAC 1/8" = 1\'-0"; 30"x30" EA';
  const f = use(fakeFetch(body => (isMerge(body) ? okReply(mergeJson()) : okReply({ ...sheetJson(sheetNoOf(body)), printed_scale: scale }))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  assert.equal((await run(t, s.analysis_id)).done, true);
  assert.equal(f.calls.length, 3, 'two sheets and one summary');
  for (const b of f.calls) {
    assert.deepEqual(b.output_config, { format: { type: 'json_schema', schema: isMerge(b) ? AI.SUMMARY_SCHEMA : AI.SHEET_SCHEMA } });
    assert.equal(b.tool_choice, undefined, 'no forced tool: current models reject it with a 400');
  }
  const r = await row(s.analysis_id);
  assert.equal(r.status, 'done');
  assert.equal(J(r.sheet_results).sheets['1'].result.printed_scale, scale);
});

test('the sheet schema matches what validateSheet accepts', () => {
  assert.deepEqual(AI.SHEET_SCHEMA.required, ['sheet_number', 'sheet_title', 'printed_scale', 'items', 'questions']);
  assert.deepEqual(AI.SHEET_SCHEMA.properties.items.items.properties.kind.enum, AI.ITEM_KINDS);
  assert.deepEqual(AI.SUMMARY_SCHEMA.required, ['overview', 'scope_items', 'materials', 'printed_dimensions', 'questions']);
});

test('a sheet sent while the run is live shows as being read, not as failed', async () => {
  const t = await tenant('m-reading@example.com');
  await draw(t);
  use(fakeFetch(() => okReply(sheetJson(1))));
  const s = await AI.startAnalysis(t.scope, { measure_id: t.measure_id });
  await q('UPDATE field_plan_analyses SET status=?, sheet_results=? WHERE id=?', ['running', JSON.stringify({ requested: [1, 2], over_cap: [], sheets: { 1: { attempted: true } } }), s.analysis_id]);
  assert.deepEqual(AI.analysisOut(await row(s.analysis_id)).sheets[0], { sheet: 1, status: 'reading' });
  await q("UPDATE field_plan_analyses SET status='failed' WHERE id=?", [s.analysis_id]);
  const gone = AI.analysisOut(await row(s.analysis_id)).sheets[0];
  assert.equal(gone.status, 'failed'); assert.equal(gone.error, AI.SENT_UNSAVED);
});
