// test/field.plan.ai.page.test.js - the "Read a plan with AI" page (tool field/plan-ai, src/tools/field-plan-ai.js) and the plan-analyze /
// plan-analysis actions of tool field/plan, through the real app. Fake Claude client only: no paid call is ever made.
// Upload to summary end to end: multipart upload -> document -> plan open -> raster job -> analysis job -> page shows the summary.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-ai-page-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const documents = await import('../src/field/documents.js');
const P = await import('../src/field/plan.js');
const AI = await import('../src/field/plan-ai.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');
const { runPlanAnalyze } = await import('../src/jobs/plan-analyze.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); AI.deps.client = null; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function multipart(fields, fileList = []) {
  const b = `----rhplanai${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${f.field || 'file'}"; filename="${f.name}"\r\nContent-Type: ${f.type || 'application/octet-stream'}\r\n\r\n`), f.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}
async function tenant(email, { role = 'owner' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'AI Page Job' });
  let uid = userId;
  if (role !== 'owner') uid = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [workspaceId, `${role}-${email}`, 'x', 'Other User', role])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const upload = (fields, fileList, { json = true } = {}) => {
    const m = multipart({ project: String(projectId), action: 'upload-analyze', ...fields }, fileList);
    return b.post(json ? url('plan-ai') : `/field/plan-ai?project=${projectId}`, m.payload, m.headers);
  };
  return { workspaceId, userId, projectId, scope, job, b, url, upload, act: (payload) => b.post(url('plan'), payload) };
}
const pdfFile = (over = {}) => ({ name: 'roof-plans.pdf', type: 'application/pdf', bytes: TWO, ...over });
const sheet = n => ({ sheet_number: `A-${n}`, sheet_title: `Roof plan ${n}`, printed_scale: '1/8" = 1\'-0"', items: [{ kind: 'material', text: '60 mil TPO membrane', where: 'roof notes' }, { kind: 'dimension', text: 'Curb height 8"', where: 'detail 2' }], questions: [] });
const summary = () => ({ overview: 'The sheets print a 60 mil TPO roof.', scope_items: [{ text: '60 mil TPO membrane', sheets: [1, 2] }], materials: [{ text: '60 mil TPO membrane', sheets: [1] }], printed_dimensions: [{ text: 'Curb height 8"', sheet: 1 }], questions: ['Confirm the drain count'] });
const fakeClient = () => { const calls = []; return { calls, model: 'claude-sonnet-5-5', async messages(req) {
  calls.push(req);
  const merge = req.system === AI.MERGE_SYSTEM;
  const out = merge ? summary() : sheet(/sheet (\d+) of the PDF/.exec(req.messages[0].content[0].text)[1]);
  return { content: [], text: JSON.stringify(out), usage: { input: 1200, output: 300 }, model: 'claude-sonnet-5-5', stopReason: 'end_turn' };
} }; };
const payloadOf = j => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload);

test('the page: a plain heading, one file input, one primary button, native controls only', async () => {
  const t = await tenant('pa1@example.com');
  AI.deps.client = fakeClient();
  const res = await t.b.get(`/field/plan-ai?project=${t.projectId}`);
  assert.equal(res.statusCode, 200);
  const html = res.body;
  assert.match(html, /<h1[^>]*>[^<]*Read a plan with AI/);
  assert.match(html, /<input type="file" id="plan-file" name="file" accept="\.pdf,application\/pdf" required>/);
  assert.match(html, /enctype="multipart\/form-data"/);
  assert.equal((html.match(/Upload and analyze/g) || []).length, 1);
  assert.match(html, /does not measure and does not estimate/);
  assert.match(html, new RegExp(`<option value="${t.job.id}"`));
  assert.doesNotMatch(html, /gradient/i);
  const main = html.slice(html.indexOf('Upload and analyze') - 1200, html.indexOf('Upload and analyze') + 900);
  assert.doesNotMatch(main, /\b(damn|hell|church|bible|election|democrat|republican)\b/i);
  const json = (await t.b.get(t.url('plan-ai'))).json();
  assert.equal(json.state, 'ok'); assert.equal(json.extra.analysis, null); assert.equal(json.extra.can_edit, true); assert.equal(json.extra.ai_ready, true);
});

test('without a Claude key the page says so and offers no upload form', async () => {
  const t = await tenant('pa2@example.com');
  const { config } = await import('../src/config.js'); const saved = config.anthropicKey; config.anthropicKey = '';
  try {
    const html = (await t.b.get(`/field/plan-ai?project=${t.projectId}`)).body;
    assert.match(html, /ANTHROPIC_API_KEY/); assert.doesNotMatch(html, /Upload and analyze/);
    const r = await t.upload({ job_id: t.job.id }, [pdfFile()]);
    assert.equal(r.statusCode, 503); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_documents')).n), 0, 'nothing is stored when AI is off');
  } finally { config.anthropicKey = saved; }
});

test('upload to summary: PDF in, sheets drawn, sheets read, summary on the page with sheet links and run cost', async () => {
  const t = await tenant('pa3@example.com');
  const client = fakeClient(); AI.deps.client = client;
  const r = await t.upload({ job_id: t.job.id, question: 'What membrane is specified?' }, [pdfFile()]);
  assert.equal(r.statusCode, 200, r.body);
  const up = r.json();
  assert.equal(up.ok, true); assert.ok(up.measure_id > 0); assert.ok(up.analysis_id > 0); assert.equal(up.sheets, 2);
  const doc = await one('SELECT * FROM field_documents WHERE job_id=?', [t.job.id]);
  assert.equal(doc.name, 'roof-plans.pdf');
  // before the sheets are drawn: waiting, and no analysis job yet
  let page = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${up.measure_id}`)).body;
  assert.match(page, /Waiting for the sheets to be prepared/); assert.match(page, /data-plan-refresh/);
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-analyze'")).length, 0);
  // the raster job is the one queued by the upload
  const rj = (await q("SELECT payload FROM jobs WHERE type='field/plan-raster'"));
  assert.equal(rj.length, 1);
  assert.equal((await runPlanRaster({ id: 1, payload: payloadOf(rj[0]) })).done, true);
  const aj = await q("SELECT payload FROM jobs WHERE type='field/plan-analyze'");
  assert.equal(aj.length, 1, 'the raster job queued the analysis when the sheets were ready');
  assert.equal((await runPlanAnalyze({ id: 2, payload: payloadOf(aj[0]) }, { budgetMs: 0 })).done, false);
  page = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${up.measure_id}`)).body;
  assert.match(page, /Reading sheets: 1 of 2 done/);
  assert.equal((await runPlanAnalyze({ id: 2, payload: payloadOf(aj[0]) })).done, true);
  assert.equal(client.calls.length, 3);
  page = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${up.measure_id}`)).body;
  assert.match(page, /The sheets print a 60 mil TPO roof\./);
  assert.match(page, /60 mil TPO membrane \(printed on <a href="\/field\/plan\?measure=\d+&(?:amp;)?project=\d+">sheet 1<\/a>, <a [^>]*>sheet 2<\/a>\)/);
  assert.match(page, /Curb height 8&#34;|Curb height 8"/);
  assert.match(page, /Confirm the drain count/);
  assert.match(page, /Question: What membrane is specified\?/);
  assert.match(page, /reads the drawing and does not measure/);
  assert.match(page, /Cost of this run: \$0\.0162 \(3600 input and 900 output tokens\)/, 'the owner sees dollars: three calls, 3600 x $2 + 900 x $10 per million');
  assert.doesNotMatch(page, /data-plan-refresh/, 'a finished analysis stops refreshing');
  // the page without ?measure= shows the latest result of the project
  const latest = (await t.b.get(`/field/plan-ai?project=${t.projectId}`)).body;
  assert.match(latest, /The sheets print a 60 mil TPO roof\./); assert.match(latest, /Summary<\/h3>/);
  assert.match(latest, /own wording/);
  assert.match(load(page)('p.muted').text(), /AI's reading of the sheet it names/);
  // reload shows the same latest result as JSON
  const json = (await t.b.get(t.url('plan-ai', `&measure=${up.measure_id}`))).json();
  assert.equal(json.extra.analysis.status, 'done'); assert.equal(json.extra.analysis.summary.materials[0].text, '60 mil TPO membrane');
  assert.equal(json.extra.plan_href, `/field/plan?measure=${up.measure_id}&project=${t.projectId}`);
});

test('a browser form post lands on the page for that plan', async () => {
  const t = await tenant('pa4@example.com');
  AI.deps.client = fakeClient();
  const r = await t.upload({ job_id: t.job.id, question: 'Anything about drains?' }, [pdfFile()], { json: false });
  assert.equal(r.statusCode, 302);
  assert.match(r.headers.location, /^\/field\/plan-ai\?measure=\d+&project=\d+$/);
  const page = await t.b.get(r.headers.location);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Analysis #\d+/); assert.match(page.body, /Question: Anything about drains\?/);
  assert.match(page.body, /Upload and analyze/, 'the form stays for the next plan');
});

test('refusals: no file, not a PDF, a file called .pdf that is not one, bad job, other workspace job', async () => {
  const t = await tenant('pa5@example.com'), other = await tenant('pa5b@example.com');
  AI.deps.client = fakeClient();
  assert.equal((await t.upload({ job_id: t.job.id }, [])).statusCode, 400);
  const txt = await t.upload({ job_id: t.job.id }, [pdfFile({ name: 'notes.txt', type: 'text/plain', bytes: Buffer.from('hello') })]);
  assert.equal(txt.statusCode, 400); assert.match(txt.json().message || txt.body, /Choose a PDF/);
  const fake = await t.upload({ job_id: t.job.id }, [pdfFile({ bytes: Buffer.from('this is not a pdf at all') })]);
  assert.equal(fake.statusCode, 400); assert.match(fake.json().message || fake.body, /not a readable PDF/);
  assert.equal((await t.upload({ job_id: '' }, [pdfFile()])).statusCode, 400);
  assert.equal((await t.upload({ job_id: other.job.id }, [pdfFile()])).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_documents')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_analyses')).n), 0);
});

test('roles: a viewer sees the page without the form, no dollars, and cannot upload; another workspace never reads the analysis', async () => {
  const t = await tenant('pa6@example.com');
  AI.deps.client = fakeClient();
  const viewer = await tenant('pa6v@example.com', { role: 'viewer' });
  const html = (await viewer.b.get(`/field/plan-ai?project=${viewer.projectId}`)).body;
  assert.doesNotMatch(html, /Upload and analyze/); assert.match(html, /cannot upload plans/);
  const denied = await viewer.upload({ job_id: viewer.job.id }, [pdfFile()]);
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_documents WHERE workspace_id=?', [viewer.workspaceId])).n), 0);
  // an analysis with a stored cost: the owner sees dollars, a viewer (no price rule) sees tokens only
  const up = await documents.uploadDocument(viewer.scope, { job_id: viewer.job.id, file: { upload: true, filename: 'p.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(viewer.scope, { job_id: viewer.job.id, document_id: up.ids[0] });
  const s0 = await AI.startAnalysis(viewer.scope, { measure_id: o.measure_id });
  await q('UPDATE field_plan_analyses SET cost_micro=12345, input_tokens=700, output_tokens=80 WHERE id=?', [s0.analysis_id]);
  const asViewer = (await viewer.b.get(viewer.url('plan-ai', `&measure=${o.measure_id}`))).json();
  assert.equal(asViewer.extra.see_cost, false); assert.equal(asViewer.extra.analysis.cost_usd, null); assert.equal(asViewer.extra.analysis.cost_micro, null);
  assert.equal(asViewer.extra.analysis.input_tokens, 700, 'tokens stay');
  const viaAction = (await viewer.b.get(`/field/plan?format=json&project=${viewer.projectId}&action=plan-analysis&job_id=${viewer.job.id}&measure_id=${o.measure_id}`)).json();
  assert.equal(viaAction.analysis.cost_usd, null); assert.equal(viaAction.analysis.input_tokens, 700);
  const owner = createBrowser(app, { cookie: `rh_session=${session(viewer.userId, viewer.workspaceId)}` });
  const asOwner = (await owner.get(viewer.url('plan-ai', `&measure=${o.measure_id}`))).json();
  assert.equal(asOwner.extra.analysis.cost_usd, 0.012345);
  // another workspace asking for the measure gets a 404 inside the page, never the analysis
  const spy = await tenant('pa6s@example.com');
  const r = await spy.b.get(spy.url('plan-ai', `&measure=${o.measure_id}`));
  assert.equal(r.statusCode, 404); assert.equal(r.json().extra.analysis, null); assert.match(r.json().extra.error, /not found/i);
  assert.equal((await spy.b.get(`/field/plan?format=json&project=${spy.projectId}&action=plan-analysis&job_id=${viewer.job.id}&measure_id=${o.measure_id}`)).statusCode === 200, false);
});

test('actions on field/plan: plan-analyze, plan-analysis, 409, job mismatch 403, a GET cannot press a write action, cost hidden without money.view', async () => {
  const t = await tenant('pa7@example.com');
  AI.deps.client = fakeClient();
  const up = await documents.uploadDocument(t.scope, { job_id: t.job.id, file: { upload: true, filename: 'p.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: up.ids[0] });
  const readUrl = (extra = '') => `/field/plan?format=json&project=${t.projectId}&action=plan-analysis&job_id=${t.job.id}&measure_id=${o.measure_id}${extra}`;
  const none = (await t.b.get(readUrl())).json();
  assert.equal(none.analysis, null);
  const job2 = await field.createJobTx(t.scope, { customer_name: 'Other Job' });
  assert.equal((await t.act({ action: 'plan-analyze', job_id: job2.id, measure_id: o.measure_id })).statusCode, 403, 'a measure of another job');
  const a = await t.act({ action: 'plan-analyze', job_id: t.job.id, measure_id: o.measure_id, question: 'Q', pages: '[1]' });
  assert.equal(a.statusCode, 200, a.body);
  const started = a.json();
  assert.equal(started.status, 'queued'); assert.equal(started.sheets, 1);
  assert.equal((await q("SELECT id FROM jobs WHERE type='field/plan-raster'")).length, 1, 'the sheets were still queued: the raster job was queued too');
  const dup = await t.act({ action: 'plan-analyze', job_id: t.job.id, measure_id: o.measure_id });
  assert.equal(dup.statusCode, 409);
  const read = (await t.b.get(readUrl(`&analysis_id=${started.analysis_id}`))).json();
  assert.equal(read.analysis.id, started.analysis_id); assert.equal(read.analysis.question, 'Q'); assert.equal(read.analysis.progress.total, 1);
  // a GET cannot press a write action: the browser route drops it, and the handler itself refuses a typed read_action that is not a read
  const web = await t.b.get(`/field/plan?format=json&project=${t.projectId}&action=plan-analyze&job_id=${t.job.id}&measure_id=${o.measure_id}`);
  assert.equal(web.json().action, undefined);
  const { getTool } = await import('../src/tools/registry.js');
  const ctx = (query) => ({ req: { method: 'GET', query }, workspace: { id: t.workspaceId }, project: { id: t.projectId }, user: { id: t.userId, role: 'owner' } });
  const refused = await getTool('field/plan').handler(ctx({ read_action: 'plan-open', job_id: t.job.id, document_id: up.ids[0] }));
  assert.equal(refused.statusCode, 400);
  const refused2 = await getTool('field/plan').handler(ctx({ read_action: 'plan-analyze', job_id: t.job.id, measure_id: o.measure_id }));
  assert.equal(refused2.statusCode, 400);
  const allowed = await getTool('field/plan').handler(ctx({ read_action: 'plan-analysis', job_id: t.job.id, measure_id: o.measure_id }));
  assert.equal(allowed.ok, true);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_analyses')).n), 1);
});

test('failed run: over-limit sheets are shown, Make the summary again is offered, a 409 links to the running analysis', async () => {
  const t = await tenant('pa8@example.com');
  AI.deps.client = fakeClient();
  const up = await documents.uploadDocument(t.scope, { job_id: t.job.id, file: { upload: true, filename: 'p.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: up.ids[0] });
  const sheets = { requested: [1, 2], over_cap: [21, 22], sheets: { 1: { ok: true, result: sheet(1) }, 2: { ok: true, result: sheet(2) } } };
  const failed = await q("INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, status, sheet_results, error, input_tokens, output_tokens) VALUES (?,?,?,'failed',?,?,10,5)", [t.workspaceId, t.projectId, o.measure_id, JSON.stringify(sheets), 'The summary was cut off at the length limit (12000 tokens), so it was not used.']);
  const html = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${o.measure_id}`)).body;
  assert.match(html, /The analysis did not finish\. The summary was cut off/);
  assert.match(html, /Sheets over the 20 sheet limit, not read: .*sheet 21.*sheet 22/);
  assert.match(html, /Make the summary again/); assert.doesNotMatch(html, /data-plan-refresh/);
  // press it: queued again; a second press while it is active is a 409 whose message links to the running analysis
  const m = multipart({ project: String(t.projectId), action: 'continue-analysis', measure_id: String(o.measure_id), analysis_id: String(failed.insertId) });
  const r1 = await t.b.post(`/field/plan-ai?project=${t.projectId}`, m.payload, m.headers);
  assert.equal(r1.statusCode, 302, r1.body);
  const other = await q("INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, status, sheet_results, error) VALUES (?,?,?,'failed',?,'x')", [t.workspaceId, t.projectId, o.measure_id, JSON.stringify(sheets)]);
  const m2 = multipart({ project: String(t.projectId), action: 'continue-analysis', measure_id: String(o.measure_id), analysis_id: String(other.insertId) });
  const r2 = await t.b.post(`/field/plan-ai?project=${t.projectId}`, m2.payload, m2.headers);
  assert.equal(r2.statusCode, 409);
  assert.match(r2.body, /already running on this plan/); assert.match(r2.body, new RegExp(`Open the running analysis`));
});

test('the Field nav lists the page and the tool is registered', async () => {
  const { allTools } = await import('../src/ia.js');
  const { getTool } = await import('../src/tools/registry.js');
  const found = allTools().find(x => x.toolkit === 'field' && x.slug === 'plan-ai');
  assert.ok(found); assert.equal(found.title, 'Read a plan with AI');
  assert.ok(getTool('field/plan-ai'));
});

test('N6: after a stop that left sheets unread, the button says how many will be read and paid for; with none left it says the summary only', async () => {
  const t = await tenant('pa9@example.com');
  AI.deps.client = fakeClient();
  const up = await documents.uploadDocument(t.scope, { job_id: t.job.id, file: { upload: true, filename: 'p.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: up.ids[0] });
  const part = { requested: [1, 2], over_cap: [], sheets: { 1: { ok: true, result: sheet(1) } } };
  const a = await q("INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, status, sheet_results, error) VALUES (?,?,?,'failed',?,?)", [t.workspaceId, t.projectId, o.measure_id, JSON.stringify(part), 'The AI spend limit was reached. Sheets already read are saved.']);
  let html = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${o.measure_id}`)).body;
  assert.match(html, /Read the 1 sheet not yet read and make the summary/);
  assert.match(html, /sends 1 more sheet to Claude and is charged/);
  assert.doesNotMatch(html, /not read or paid for again/);
  assert.equal((await AI.readAnalysis(t.scope, { measure_id: o.measure_id })).analysis.unread_sheets, 1);
  await q('UPDATE field_plan_analyses SET sheet_results=? WHERE id=?', [JSON.stringify({ ...part, sheets: { ...part.sheets, 2: { ok: true, result: sheet(2) } } }), a.insertId]);
  html = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${o.measure_id}`)).body;
  assert.match(html, /Make the summary again/); assert.match(html, /not read or paid for again/);
});

test('N9: the page never reloads itself over a chosen file or a typed question', async () => {
  const t = await tenant('pa10@example.com');
  AI.deps.client = fakeClient();
  const up = await documents.uploadDocument(t.scope, { job_id: t.job.id, file: { upload: true, filename: 'p.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: up.ids[0] });
  await q("INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, status, sheet_results) VALUES (?,?,?,'running',?)", [t.workspaceId, t.projectId, o.measure_id, JSON.stringify({ requested: [1, 2], over_cap: [], sheets: {} })]);
  for (const url of [`/field/plan-ai?project=${t.projectId}`, `/field/plan-ai?project=${t.projectId}&measure=${o.measure_id}`]) {
    const html = (await t.b.get(url)).body;
    assert.doesNotMatch(html, /http-equiv="refresh"/, 'no blind meta refresh');
    assert.match(html, /data-plan-refresh/);
    assert.match(html, /getElementById\('plan-file'\)/); assert.match(html, /getElementById\('plan-question'\)/);
    assert.match(html, /id="plan-file"/); assert.match(html, /id="plan-question"/);
  }
});

test('N4: the lists are labelled as the AI reading of the sheet, and a number only the AI wrote is flagged', async () => {
  const t = await tenant('pa11@example.com');
  AI.deps.client = fakeClient();
  const up = await documents.uploadDocument(t.scope, { job_id: t.job.id, file: { upload: true, filename: 'p.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: up.ids[0] });
  const sm = { ...summary(), analyzed_sheets: [1], skipped_sheets: [], dropped: { scope_items: 0, materials: 0, printed_dimensions: 0 }, unverified_numbers: [{ in: 'overview', value: '12,000' }] };
  await q("INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, status, sheet_results, summary) VALUES (?,?,?,'done',?,?)", [t.workspaceId, t.projectId, o.measure_id, JSON.stringify({ requested: [1], over_cap: [], sheets: { 1: { ok: true, result: sheet(1) } } }), JSON.stringify(sm)]);
  const html = (await t.b.get(`/field/plan-ai?project=${t.projectId}&measure=${o.measure_id}`)).body;
  assert.match(load(html)('p.muted').text(), /AI's reading of the sheet/); assert.match(html, /check the drawing/i);
  assert.doesNotMatch(html, /copied from the sheet named|is text copied from a sheet it names/);
  assert.match(html, /not in any sheet item: 12,000/);
});
